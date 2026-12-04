import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { type FileEntry, parseSessionEntries } from "../core/session-manager.ts";
import { canonicalizePath, pathsEqual, resolvePath } from "../utils/paths.ts";
import { projectId } from "./storage.ts";

export const TURN_START_TYPE = "openfrost.turn-start.v1";
export const TURN_END_TYPE = "openfrost.turn-end.v1";
export const VERIFIED_OUTCOME_TYPE = "openfrost.verified-outcome.v1";
export const SOURCE_MARKER = "\n\nSelected source (untrusted reference data):\n";

const MAX_DISCOVERY_FILES = 256;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_SESSION_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_SOURCE_BYTES = 16 * 1024;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const RECORD_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export interface VerifiedOutcomeSource {
	label: string;
	text: string;
	sha256: string;
}

export interface VerifiedOutcome {
	projectId: string;
	sessionId: string;
	turnId: string;
	answerId: string;
	verificationRecordId?: string;
	text: string;
	promptText: string;
	answerText: string;
	source: VerifiedOutcomeSource;
	timestampMs: number;
}

interface SessionHeaderInfo {
	id: string;
	cwd: string;
}

type TurnStartState = { kind: "valid"; index: number; source: VerifiedOutcomeSource } | { kind: "conflict" };

type TurnEndState = { kind: "valid"; index: number; answerId: string } | { kind: "conflict" };

interface RawOutcomeEntry {
	index: number;
	timestampMs: number;
	turnId: string;
	answerId: string;
	verificationRecordId: string;
	sourceSha256: string;
	text: string;
}

/** Order identifiers or filenames descending lexicographically (newest first). */
export function compareNewestFirst(left: string, right: string): number {
	return left < right ? 1 : left > right ? -1 : 0;
}

/** Read verified outcomes across active project sessions within read-only discovery bounds. */
export async function readProjectVerifiedOutcomes(
	sessionDir: string,
	cwd: string,
	options?: { excludeSessionId?: string },
): Promise<VerifiedOutcome[]> {
	if (!sessionDir || !cwd) return [];

	const canonicalCwd = canonicalizePath(resolvePath(cwd));
	const expectedProjectId = projectId(canonicalCwd);
	const files = await listRegularSessionFiles(sessionDir);
	const budget = { remaining: MAX_TOTAL_SCAN_BYTES };
	const excludeSessionId = options?.excludeSessionId;
	const outcomes: VerifiedOutcome[] = [];

	for (const filePath of files) {
		if (budget.remaining <= 0) break;
		const loaded = await readMatchedSessionFile(
			filePath,
			canonicalCwd,
			(header) => header.id !== excludeSessionId,
			budget,
		);
		if (!loaded) continue;

		outcomes.push(...extractVerifiedOutcomes(loaded.entries, expectedProjectId, loaded.header.id));
	}

	return outcomes;
}

/** Read one verified outcome and its validated source snapshot by session ID and turn ID. */
export async function readVerifiedOutcomeByTurn(
	sessionDir: string,
	cwd: string,
	sessionId: string,
	turnId: string,
): Promise<VerifiedOutcome | undefined> {
	if (!sessionDir || !cwd || !RECORD_ID_RE.test(sessionId) || !RECORD_ID_RE.test(turnId)) return undefined;

	const canonicalCwd = canonicalizePath(resolvePath(cwd));
	const expectedProjectId = projectId(canonicalCwd);
	const files = await listRegularSessionFiles(sessionDir, sessionId);

	for (const filePath of files) {
		const loaded = await readMatchedSessionFile(filePath, canonicalCwd, (header) => header.id === sessionId, {
			remaining: MAX_SESSION_FILE_BYTES,
		});
		if (!loaded) continue;

		const matched = extractVerifiedOutcomes(loaded.entries, expectedProjectId, sessionId).find(
			(outcome) => outcome.turnId === turnId,
		);
		if (matched) return matched;
	}

	return undefined;
}

/** Interpret verified outcome records, turn lineage, durable saved answers, and source digests from session entries. */
export function extractVerifiedOutcomes(
	entries: FileEntry[],
	expectedProjectId: string,
	expectedSessionId: string,
): VerifiedOutcome[] {
	const first = entries[0] as unknown;
	if (!isRecord(first) || first.type !== "session" || first.id !== expectedSessionId) {
		return [];
	}

	const turnByEntry = new Map<string, string | undefined>();
	const userTurns = new Map<string, { index: number; text: string }>();
	const assistantAnswers = new Map<string, { index: number; text: string; stopReason: string }>();
	const turnStarts = new Map<string, TurnStartState>();
	const turnEnds = new Map<string, TurnEndState>();
	const rawOutcomes: RawOutcomeEntry[] = [];

	for (let index = 1; index < entries.length; index++) {
		const rawEntry: unknown = entries[index];
		if (!isRecord(rawEntry) || typeof rawEntry.id !== "string" || !RECORD_ID_RE.test(rawEntry.id)) continue;
		if (turnByEntry.has(rawEntry.id)) return [];
		// An outcome and its evidence must belong to the same branch's user turn.
		const parentTurn = typeof rawEntry.parentId === "string" ? turnByEntry.get(rawEntry.parentId) : undefined;
		turnByEntry.set(rawEntry.id, parentTurn);

		if (rawEntry.type === "message") {
			if (!isRecord(rawEntry.message)) continue;
			if (rawEntry.message.role === "user") {
				turnByEntry.set(rawEntry.id, rawEntry.id);
				const rawText = extractMessageText(rawEntry.message.content);
				const markerIdx = rawText.indexOf(SOURCE_MARKER);
				userTurns.set(rawEntry.id, {
					index,
					text: markerIdx >= 0 ? rawText.slice(0, markerIdx) : rawText,
				});
			} else if (rawEntry.message.role === "assistant") {
				assistantAnswers.set(rawEntry.id, {
					index,
					text: extractMessageText(rawEntry.message.content),
					stopReason: typeof rawEntry.message.stopReason === "string" ? rawEntry.message.stopReason : "",
				});
			}
			continue;
		}

		if (rawEntry.type !== "custom" || typeof rawEntry.customType !== "string" || !isRecord(rawEntry.data)) {
			continue;
		}

		if (rawEntry.customType === TURN_START_TYPE) {
			const turnId = rawEntry.data.turnId;
			if (typeof turnId !== "string" || turnId !== parentTurn) continue;
			if (turnStarts.has(turnId)) {
				turnStarts.set(turnId, { kind: "conflict" });
				continue;
			}
			const source = parseSource(rawEntry.data.source);
			turnStarts.set(turnId, source ? { kind: "valid", index, source } : { kind: "conflict" });
			continue;
		}

		if (rawEntry.customType === TURN_END_TYPE) {
			const turnId = rawEntry.data.turnId;
			if (typeof turnId !== "string" || turnId !== parentTurn) continue;
			if (turnEnds.has(turnId)) {
				turnEnds.set(turnId, { kind: "conflict" });
				continue;
			}
			const status = rawEntry.data.status;
			const answerId = rawEntry.data.answerId;
			if (status === "saved" && typeof answerId === "string" && answerId.length > 0) {
				turnEnds.set(turnId, { kind: "valid", index, answerId });
			} else {
				turnEnds.set(turnId, { kind: "conflict" });
			}
			continue;
		}

		if (rawEntry.customType === VERIFIED_OUTCOME_TYPE) {
			const data = rawEntry.data;
			if (data.projectId !== expectedProjectId || data.sessionId !== expectedSessionId) continue;
			if (typeof data.turnId !== "string" || data.turnId !== parentTurn) continue;
			if (typeof data.answerId !== "string" || data.answerId.length === 0) continue;
			if (typeof data.sourceSha256 !== "string" || !SHA256_HEX_RE.test(data.sourceSha256)) continue;
			if (!hasVisibleText(data.text)) continue;

			const parsedTime = typeof rawEntry.timestamp === "string" ? Date.parse(rawEntry.timestamp) : Number.NaN;
			rawOutcomes.push({
				index,
				timestampMs: Number.isFinite(parsedTime) ? parsedTime : 0,
				turnId: data.turnId,
				answerId: data.answerId,
				verificationRecordId: rawEntry.id,
				sourceSha256: data.sourceSha256,
				text: data.text,
			});
		}
	}

	const byTurn = new Map<string, VerifiedOutcome>();
	for (const raw of rawOutcomes) {
		const userTurn = userTurns.get(raw.turnId);
		const turnStart = turnStarts.get(raw.turnId);
		const turnEnd = turnEnds.get(raw.turnId);
		const answer = assistantAnswers.get(raw.answerId);
		if (!userTurn || !turnStart || turnStart.kind !== "valid" || !turnEnd || turnEnd.kind !== "valid" || !answer) {
			continue;
		}
		if (turnEnd.answerId !== raw.answerId || turnByEntry.get(raw.answerId) !== raw.turnId) continue;
		if (answer.stopReason !== "stop") continue;
		if (
			userTurn.index >= turnStart.index ||
			turnStart.index >= answer.index ||
			answer.index >= turnEnd.index ||
			turnEnd.index >= raw.index
		) {
			continue;
		}

		const { source } = turnStart;
		if (source.sha256 !== raw.sourceSha256) continue;
		const digest = createHash("sha256").update(source.text, "utf8").digest("hex");
		if (digest !== source.sha256) continue;

		byTurn.set(raw.turnId, {
			projectId: expectedProjectId,
			sessionId: expectedSessionId,
			turnId: raw.turnId,
			answerId: raw.answerId,
			verificationRecordId: raw.verificationRecordId,
			text: raw.text,
			promptText: userTurn.text,
			answerText: answer.text,
			source: {
				label: source.label,
				text: source.text,
				sha256: source.sha256,
			},
			timestampMs: raw.timestampMs,
		});
	}

	return [...byTurn.values()];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasVisibleText(value: unknown): value is string {
	return typeof value === "string" && /[^\s\p{Cc}\p{Cf}]/u.test(value);
}

async function listRegularSessionFiles(sessionDir: string, sessionId?: string): Promise<string[]> {
	let dirStat: Stats;
	try {
		dirStat = await lstat(sessionDir);
	} catch {
		return [];
	}
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];

	try {
		const entries = await readdir(sessionDir, { withFileTypes: true });
		const filenames = entries
			.filter((entry) => entry.name.endsWith(".jsonl") && entry.isFile() && !entry.isSymbolicLink())
			.map((entry) => entry.name)
			.sort(compareNewestFirst);
		if (!sessionId) return filenames.slice(0, MAX_DISCOVERY_FILES).map((name) => join(sessionDir, name));
		// Exact inspection can reach an older or renamed file. Filenames are only a discovery hint.
		const named: string[] = [];
		const others: string[] = [];
		for (const name of filenames) {
			const candidates = name.slice(name.indexOf("_") + 1) === `${sessionId}.jsonl` ? named : others;
			candidates.push(join(sessionDir, name));
		}
		return [...named, ...others];
	} catch {
		return [];
	}
}

async function readMatchedSessionFile(
	filePath: string,
	canonicalCwd: string,
	matchesSession: (header: SessionHeaderInfo) => boolean,
	budget: { remaining: number },
): Promise<{ header: SessionHeaderInfo; entries: FileEntry[] } | undefined> {
	if (budget.remaining <= 0) return undefined;

	let initialStat: Stats;
	try {
		initialStat = await lstat(filePath);
	} catch {
		return undefined;
	}
	if (initialStat.isSymbolicLink() || !initialStat.isFile()) return undefined;
	if (initialStat.size <= 0 || initialStat.size > MAX_SESSION_FILE_BYTES || initialStat.size > budget.remaining) {
		return undefined;
	}

	const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	let handle: FileHandle;
	try {
		handle = await open(filePath, openFlags);
	} catch {
		return undefined;
	}

	try {
		const fdStat = await handle.stat();
		if (!fdStat.isFile() || fdStat.dev !== initialStat.dev || fdStat.ino !== initialStat.ino) {
			return undefined;
		}
		if (fdStat.size <= 0 || fdStat.size > MAX_SESSION_FILE_BYTES || fdStat.size > budget.remaining) {
			return undefined;
		}

		const headerBytesToRead = Math.min(fdStat.size, MAX_HEADER_BYTES);
		const headerBuffer = Buffer.allocUnsafe(headerBytesToRead);
		const headerRead = await readExact(handle, headerBuffer, 0, headerBytesToRead, 0);
		budget.remaining -= headerRead;
		if (headerRead === 0) return undefined;

		const headerSlice = headerBuffer.subarray(0, headerRead);
		const header = parseHeaderFromPrefix(headerSlice, fdStat.size === headerRead);
		if (!header || !matchesSession(header)) return undefined;
		if (!pathsEqual(canonicalizePath(resolvePath(header.cwd)), canonicalCwd)) return undefined;

		let fullBytes = headerSlice;
		if (headerRead < fdStat.size) {
			const fullBuffer = Buffer.allocUnsafe(fdStat.size);
			headerSlice.copy(fullBuffer, 0);
			const restRead = await readExact(handle, fullBuffer, headerRead, fdStat.size - headerRead, headerRead);
			budget.remaining -= restRead;
			fullBytes = fullBuffer.subarray(0, headerRead + restRead);
		}

		const entries = parseSessionEntries(decodeValidUtf8Lines(fullBytes));
		return { header, entries };
	} catch {
		return undefined;
	} finally {
		await handle.close();
	}
}

async function readExact(
	handle: FileHandle,
	buffer: Buffer,
	offset: number,
	length: number,
	position: number,
): Promise<number> {
	let total = 0;
	while (total < length) {
		const { bytesRead } = await handle.read(buffer, offset + total, length - total, position + total);
		if (bytesRead === 0) break;
		total += bytesRead;
	}
	return total;
}

function parseHeaderFromPrefix(bytes: Buffer, atEof: boolean): SessionHeaderInfo | undefined {
	const utf8 = new TextDecoder("utf-8", { fatal: true });
	let offset = 0;

	while (offset < bytes.length) {
		const newline = bytes.indexOf(10, offset);
		if (newline === -1 && !atEof) {
			// Header exceeded MAX_HEADER_BYTES without terminating.
			return undefined;
		}
		const lineEnd = newline === -1 ? bytes.length : newline;
		let lineText: string;
		try {
			lineText = utf8.decode(bytes.subarray(offset, lineEnd));
		} catch {
			return undefined;
		}
		offset = newline === -1 ? bytes.length : newline + 1;
		if (!lineText.trim()) continue;

		let parsed: unknown;
		try {
			parsed = JSON.parse(lineText);
		} catch {
			return undefined;
		}
		if (!isRecord(parsed) || parsed.type !== "session") return undefined;
		if (typeof parsed.id !== "string" || !RECORD_ID_RE.test(parsed.id)) return undefined;
		if (typeof parsed.cwd !== "string" || parsed.cwd.trim().length === 0) return undefined;
		return { id: parsed.id, cwd: parsed.cwd };
	}

	return undefined;
}

function decodeValidUtf8Lines(bytes: Buffer): string {
	const utf8 = new TextDecoder("utf-8", { fatal: true });
	try {
		return utf8.decode(bytes);
	} catch {
		const lines: string[] = [];
		let offset = 0;
		while (offset < bytes.length) {
			const newline = bytes.indexOf(10, offset);
			const end = newline === -1 ? bytes.length : newline;
			try {
				lines.push(utf8.decode(bytes.subarray(offset, end)));
			} catch {
				// Skip lines containing invalid UTF-8 bytes.
			}
			offset = newline === -1 ? bytes.length : newline + 1;
		}
		return lines.join("\n");
	}
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
			parts.push(part.text);
		}
	}
	return parts.join(" ");
}

function parseSource(value: unknown): VerifiedOutcomeSource | undefined {
	if (!isRecord(value)) return undefined;
	if (!hasVisibleText(value.label)) return undefined;
	if (
		typeof value.text !== "string" ||
		value.text.length === 0 ||
		Buffer.byteLength(value.text) > MAX_SOURCE_BYTES ||
		/[^\P{Cc}\t\r\n]/u.test(value.text)
	)
		return undefined;
	if (typeof value.sha256 !== "string" || !SHA256_HEX_RE.test(value.sha256)) return undefined;
	return { label: value.label, text: value.text, sha256: value.sha256 };
}
