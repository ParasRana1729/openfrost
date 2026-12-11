import { createHash } from "node:crypto";
import { constants, existsSync, realpathSync, type Stats, statSync } from "node:fs";
import { type FileHandle, lstat, open, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type FileEntry, parseSessionEntries, type SessionManager } from "../core/session-manager.ts";
import { canonicalizePath, pathsEqual, resolvePath } from "../utils/paths.ts";
import { projectId } from "./storage.ts";

export const TURN_START_TYPE = "openfrost.turn-start.v1";
export const TURN_END_TYPE = "openfrost.turn-end.v1";
export const VERIFIED_OUTCOME_TYPE = "openfrost.verified-outcome.v1";
export const VERIFIED_OUTCOME_V2_TYPE = "openfrost.verified-outcome.v2";
export const VERIFICATION_SOURCE_LABEL = "User-pasted verification evidence";
export const MODEL_REVIEW_SOURCE_LABEL = "Model-reviewed verification evidence";
export const SOURCE_MARKER = "\n\nSelected source (untrusted reference data):\n";

const MAX_DISCOVERY_FILES = 256;
const MAX_HEADER_BYTES = 64 * 1024;
export const MAX_OUTCOME_CODE_UNITS = 600;
export const MAX_SESSION_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_SCAN_BYTES = 16 * 1024 * 1024;
export const MAX_SOURCE_BYTES = 16 * 1024;
const MAX_SOURCE_LABEL_CHARS = 120;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const RECORD_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const INVALID_CONTROL_RE = /[^\P{Cc}\t\r\n]/u;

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
	approvedSkillProposalId?: string;
	text: string;
	promptText: string;
	answerText: string;
	source: VerifiedOutcomeSource;
	timestampMs: number;
}

export interface VerifiedOutcomeV2Data {
	projectId: string;
	sessionId: string;
	turnId: string;
	answerId: string;
	turnEndId: string;
	approvedSkillProposalId?: string;
	text: string;
	source: VerifiedOutcomeSource;
}

export interface VerifiableTurnCandidate {
	projectId: string;
	sessionId: string;
	turnId: string;
	answerId: string;
	turnEndId: string;
	answerText: string;
}

export type TurnVerificationEligibility =
	| { kind: "eligible"; candidate: VerifiableTurnCandidate }
	| {
			kind: "ineligible";
			reason: "invalid-session" | "empty-session" | "not-saved" | "already-verified" | "forgotten";
			message: string;
	  };

export type TextValidationResult =
	| { ok: true; text: string }
	| { ok: false; reason: "empty" | "controls" | "too-long"; message: string };

export type EvidenceValidationResult =
	| { ok: true; text: string; bytes: number; sha256: string }
	| { ok: false; reason: "empty" | "controls" | "too-long"; message: string };

export type RecordVerifiedOutcomeResult =
	| { kind: "saved"; verificationRecordId: string; data: VerifiedOutcomeV2Data }
	| {
			kind: "rejected";
			reason: "lease-lost" | "storage-failed" | "ineligible" | "invalid-input" | "too-large-session";
			message: string;
	  }
	| { kind: "save-failed"; message: string; cause: unknown };

interface SessionHeaderInfo {
	id: string;
	cwd: string;
}

type TurnStartState =
	| { kind: "valid"; entryId: string; index: number; hasProviderMeta: boolean; source?: VerifiedOutcomeSource }
	| { kind: "conflict" };

type TurnEndState = { kind: "valid"; entryId: string; index: number; answerId: string } | { kind: "conflict" };

interface RawOutcomeEntry {
	index: number;
	timestampMs: number;
	turnId: string;
	answerId: string;
	verificationRecordId: string;
	sourceSha256: string;
	text: string;
}

interface RawOutcomeV2Entry {
	id: string;
	index: number;
	timestampMs: number;
	turnId: string;
	answerId: string;
	turnEndId: string;
	approvedSkillProposalId?: string;
	text: string;
	source: VerifiedOutcomeSource;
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
	options?: { includeArchived?: boolean },
): Promise<VerifiedOutcome | undefined> {
	if (!sessionDir || !cwd || !RECORD_ID_RE.test(sessionId) || !RECORD_ID_RE.test(turnId)) return undefined;

	const canonicalCwd = canonicalizePath(resolvePath(cwd));
	const expectedProjectId = projectId(canonicalCwd);
	const directories = options?.includeArchived ? [sessionDir, `${sessionDir}.archive`] : [sessionDir];
	for (const directory of directories) {
		for (const filePath of await listRegularSessionFiles(directory, sessionId)) {
			const loaded = await readMatchedSessionFile(filePath, canonicalCwd, (header) => header.id === sessionId, {
				remaining: MAX_SESSION_FILE_BYTES,
			});
			if (!loaded) continue;

			const matched = extractVerifiedOutcomes(loaded.entries, expectedProjectId, sessionId).find(
				(outcome) => outcome.turnId === turnId,
			);
			if (matched) return matched;
		}
	}

	return undefined;
}

/** Validate a user-entered outcome summary against visibility, control, and UTF-16 length limits. */
export function validateOutcomeText(text: string): TextValidationResult {
	if (!hasVisibleText(text)) {
		return { ok: false, reason: "empty", message: "Enter what worked and how you checked it." };
	}
	if (INVALID_CONTROL_RE.test(text)) {
		return { ok: false, reason: "controls", message: "Outcome text contains unsupported control characters." };
	}
	if (text.length > MAX_OUTCOME_CODE_UNITS) {
		return {
			ok: false,
			reason: "too-long",
			message: `Outcome summary must be at most ${MAX_OUTCOME_CODE_UNITS} UTF-16 code units (got ${text.length}).`,
		};
	}
	return { ok: true, text };
}

/** Validate a user-pasted evidence excerpt against visibility, control, and UTF-8 byte limits, then hash it. */
export function validateEvidenceText(text: string): EvidenceValidationResult {
	if (!hasVisibleText(text)) {
		return { ok: false, reason: "empty", message: "Paste a short supporting evidence excerpt." };
	}
	if (INVALID_CONTROL_RE.test(text)) {
		return { ok: false, reason: "controls", message: "Evidence excerpt contains unsupported control characters." };
	}
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes > MAX_SOURCE_BYTES) {
		return {
			ok: false,
			reason: "too-long",
			message: `Evidence excerpt must be at most ${MAX_SOURCE_BYTES} bytes UTF-8 (got ${bytes} bytes).`,
		};
	}
	return {
		ok: true,
		text,
		bytes,
		sha256: createHash("sha256").update(text, "utf8").digest("hex"),
	};
}

/** Check whether the latest user turn on the active branch is eligible for v2 outcome verification. */
export function inspectLatestTurnForVerification(
	session: SessionManager,
	cwd: string,
	options?: { isForgotten?: (sessionId: string, turnId: string) => boolean },
): TurnVerificationEligibility {
	const header = session.getHeader();
	const sessionId = session.getSessionId();
	const canonicalCwd = canonicalizePath(resolvePath(cwd));
	const expectedProjectId = projectId(canonicalCwd);
	if (
		!header ||
		header.type !== "session" ||
		!RECORD_ID_RE.test(header.id) ||
		header.id !== sessionId ||
		header.cwd.trim().length === 0 ||
		!pathsEqual(canonicalizePath(resolvePath(header.cwd)), canonicalCwd)
	) {
		return {
			kind: "ineligible",
			reason: "invalid-session",
			message: "Open a valid session in this project before verifying an outcome.",
		};
	}
	if (session.isPersisted()) {
		const sessionFile = session.getSessionFile();
		const sessionDir = session.getSessionDir();
		if (!sessionFile || !existsSync(sessionFile)) {
			return {
				kind: "ineligible",
				reason: "empty-session",
				message: "Complete and save a turn before recording a verified outcome.",
			};
		}
		if (sessionDir && !pathsEqual(dirname(realpathSync(sessionFile)), realpathSync(sessionDir))) {
			return {
				kind: "ineligible",
				reason: "invalid-session",
				message: "Open a valid session in this project before verifying an outcome.",
			};
		}
	}

	const branch = session.getBranch();
	const turnIndex = branch.findLastIndex((entry) => entry.type === "message" && entry.message.role === "user");
	if (turnIndex === -1) {
		return {
			kind: "ineligible",
			reason: "empty-session",
			message: "Complete and save a turn before recording a verified outcome.",
		};
	}
	const turnEntry = branch[turnIndex]!;
	const turnId = turnEntry.id;
	if (!RECORD_ID_RE.test(turnId)) {
		return {
			kind: "ineligible",
			reason: "invalid-session",
			message: "Open a valid session in this project before verifying an outcome.",
		};
	}

	let matchingStart: { index: number; valid: boolean } | undefined;
	let startConflict = false;
	let matchingEnd: { index: number; id: string; status: string; answerId?: string } | undefined;
	let endConflict = false;
	for (let i = turnIndex + 1; i < branch.length; i++) {
		const entry = branch[i]!;
		if (entry.type !== "custom") continue;
		if (entry.customType === TURN_START_TYPE) {
			if (!isRecord(entry.data) || entry.data.turnId !== turnId) continue;
			if (matchingStart) {
				startConflict = true;
				continue;
			}
			const hasProviderMeta = hasVisibleText(entry.data.provider) && hasVisibleText(entry.data.model);
			const validSource = entry.data.source === undefined || parseSource(entry.data.source) !== undefined;
			matchingStart = { index: i, valid: hasProviderMeta && validSource };
			continue;
		}
		if (entry.customType === TURN_END_TYPE) {
			if (!isRecord(entry.data) || entry.data.turnId !== turnId) continue;
			if (matchingEnd) {
				endConflict = true;
				continue;
			}
			matchingEnd = {
				index: i,
				id: entry.id,
				status: typeof entry.data.status === "string" ? entry.data.status : "",
				answerId: typeof entry.data.answerId === "string" ? entry.data.answerId : undefined,
			};
		}
	}

	if (!matchingEnd) {
		return {
			kind: "ineligible",
			reason: "not-saved",
			message: "Latest turn was interrupted; only a saved latest turn with a completed answer can be verified.",
		};
	}
	if (
		endConflict ||
		matchingEnd.status !== "saved" ||
		!matchingEnd.answerId ||
		!RECORD_ID_RE.test(matchingEnd.answerId)
	) {
		const statusLabel =
			matchingEnd.status === "canceled" || matchingEnd.status === "failed" ? matchingEnd.status : "not saved";
		return {
			kind: "ineligible",
			reason: "not-saved",
			message: `Latest turn was ${statusLabel}; only a saved latest turn with a completed answer can be verified.`,
		};
	}
	if (!matchingStart || startConflict || !matchingStart.valid || matchingStart.index >= matchingEnd.index) {
		return {
			kind: "ineligible",
			reason: "not-saved",
			message: "Only a saved latest turn with a completed answer can be verified.",
		};
	}

	const answerId = matchingEnd.answerId;
	const answerIndex = branch.findIndex((entry) => entry.id === answerId);
	const answerEntry = answerIndex >= 0 ? branch[answerIndex] : undefined;
	if (
		!answerEntry ||
		answerIndex <= matchingStart.index ||
		answerIndex >= matchingEnd.index ||
		answerEntry.type !== "message" ||
		answerEntry.message.role !== "assistant" ||
		answerEntry.message.stopReason !== "stop"
	) {
		return {
			kind: "ineligible",
			reason: "not-saved",
			message: "Only a saved latest turn with a completed answer can be verified.",
		};
	}
	const answerText = extractMessageText(answerEntry.message.content);
	if (!hasVisibleText(answerText)) {
		return {
			kind: "ineligible",
			reason: "not-saved",
			message: "Only a saved latest turn with a completed answer can be verified.",
		};
	}

	if (options?.isForgotten?.(sessionId, turnId)) {
		return {
			kind: "ineligible",
			reason: "forgotten",
			message: "This turn's outcome was forgotten and cannot be verified again.",
		};
	}
	const existing = extractVerifiedOutcomes([header, ...session.getEntries()], expectedProjectId, sessionId);
	if (existing.some((outcome) => outcome.turnId === turnId)) {
		return {
			kind: "ineligible",
			reason: "already-verified",
			message: "The latest turn already has a verified outcome.",
		};
	}

	return {
		kind: "eligible",
		candidate: {
			projectId: expectedProjectId,
			sessionId,
			turnId,
			answerId,
			turnEndId: matchingEnd.id,
			answerText,
		},
	};
}

/** Recheck lease, lineage, forget state, and 4 MiB session size synchronously, then durably append a v2 outcome. */
export function recordVerifiedOutcomeV2(options: {
	session: SessionManager;
	cwd: string;
	expected: VerifiableTurnCandidate;
	outcomeText: string;
	evidenceText: string;
	evidenceOrigin?: "user-report" | "model-review";
	approvedSkillProposalId?: string;
	assertLease: () => void;
	isStorageFailed: () => boolean;
	isForgotten?: (sessionId: string, turnId: string) => boolean;
	appendCustomEntry: (customType: string, data: VerifiedOutcomeV2Data) => string;
}): RecordVerifiedOutcomeResult {
	try {
		options.assertLease();
	} catch (error) {
		return {
			kind: "rejected",
			reason: "lease-lost",
			message: error instanceof Error ? error.message : "Project access was lost.",
		};
	}
	if (options.isStorageFailed()) {
		return {
			kind: "rejected",
			reason: "storage-failed",
			message: "Storage failed. Check disk space and reopen this session.",
		};
	}

	const outcomeValidation = validateOutcomeText(options.outcomeText);
	if (!outcomeValidation.ok) {
		return { kind: "rejected", reason: "invalid-input", message: outcomeValidation.message };
	}
	const evidenceValidation = validateEvidenceText(options.evidenceText);
	if (!evidenceValidation.ok) {
		return { kind: "rejected", reason: "invalid-input", message: evidenceValidation.message };
	}

	const eligibility = inspectLatestTurnForVerification(options.session, options.cwd, {
		isForgotten: options.isForgotten,
	});
	if (eligibility.kind === "ineligible") {
		return { kind: "rejected", reason: "ineligible", message: eligibility.message };
	}
	const { candidate } = eligibility;
	if (
		candidate.projectId !== options.expected.projectId ||
		candidate.sessionId !== options.expected.sessionId ||
		candidate.turnId !== options.expected.turnId ||
		candidate.answerId !== options.expected.answerId ||
		candidate.turnEndId !== options.expected.turnEndId
	) {
		return {
			kind: "rejected",
			reason: "ineligible",
			message: "Session state changed before saving. Run /verify-outcome again.",
		};
	}

	const data: VerifiedOutcomeV2Data = {
		projectId: candidate.projectId,
		sessionId: candidate.sessionId,
		turnId: candidate.turnId,
		answerId: candidate.answerId,
		turnEndId: candidate.turnEndId,
		...(options.approvedSkillProposalId ? { approvedSkillProposalId: options.approvedSkillProposalId } : {}),
		text: outcomeValidation.text,
		source: {
			label:
				options.evidenceOrigin === "model-review"
					? MODEL_REVIEW_SOURCE_LABEL
					: options.evidenceOrigin === "user-report"
						? "User-reported verification evidence"
						: VERIFICATION_SOURCE_LABEL,
			text: evidenceValidation.text,
			sha256: evidenceValidation.sha256,
		},
	};
	const projectedBytes = Buffer.byteLength(
		`${JSON.stringify({
			type: "custom",
			customType: VERIFIED_OUTCOME_V2_TYPE,
			data,
			id: "00000000",
			parentId: options.session.getLeafId(),
			timestamp: new Date().toISOString(),
		})}\n`,
		"utf8",
	);
	const sessionFile = options.session.getSessionFile();
	const currentBytes = sessionFile && existsSync(sessionFile) ? statSync(sessionFile).size : 0;
	if (currentBytes + projectedBytes > MAX_SESSION_FILE_BYTES) {
		return {
			kind: "rejected",
			reason: "too-large-session",
			message: "Session file would exceed the 4 MiB recall limit. Use a shorter excerpt or start a new session.",
		};
	}

	try {
		const verificationRecordId = options.appendCustomEntry(VERIFIED_OUTCOME_V2_TYPE, data);
		return { kind: "saved", verificationRecordId, data };
	} catch (error) {
		return {
			kind: "save-failed",
			message: error instanceof Error ? error.message : "Storage failed. Check disk space and reopen this session.",
			cause: error,
		};
	}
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

	const parentByEntry = new Map<string, string | null>();
	const turnByEntry = new Map<string, string | undefined>();
	const userTurns = new Map<string, { index: number; text: string }>();
	const assistantAnswers = new Map<string, { index: number; text: string; stopReason: string }>();
	const turnStarts = new Map<string, TurnStartState>();
	const turnEnds = new Map<string, TurnEndState>();
	const rawOutcomes: RawOutcomeEntry[] = [];
	const rawV2Outcomes: RawOutcomeV2Entry[] = [];

	for (let index = 1; index < entries.length; index++) {
		const rawEntry: unknown = entries[index];
		if (!isRecord(rawEntry) || typeof rawEntry.id !== "string" || !RECORD_ID_RE.test(rawEntry.id)) continue;
		if (turnByEntry.has(rawEntry.id)) return [];
		parentByEntry.set(rawEntry.id, typeof rawEntry.parentId === "string" ? rawEntry.parentId : null);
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
			const hasProviderMeta = hasVisibleText(rawEntry.data.provider) && hasVisibleText(rawEntry.data.model);
			if (rawEntry.data.source === undefined) {
				turnStarts.set(turnId, { kind: "valid", entryId: rawEntry.id, index, hasProviderMeta });
				continue;
			}
			const source = parseSource(rawEntry.data.source);
			turnStarts.set(
				turnId,
				source ? { kind: "valid", entryId: rawEntry.id, index, hasProviderMeta, source } : { kind: "conflict" },
			);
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
				turnEnds.set(turnId, { kind: "valid", entryId: rawEntry.id, index, answerId });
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
			continue;
		}

		if (rawEntry.customType === VERIFIED_OUTCOME_V2_TYPE) {
			const data = rawEntry.data;
			if (data.projectId !== expectedProjectId || data.sessionId !== expectedSessionId) continue;
			if (typeof data.turnId !== "string" || !RECORD_ID_RE.test(data.turnId) || data.turnId !== parentTurn) {
				continue;
			}
			if (typeof data.answerId !== "string" || !RECORD_ID_RE.test(data.answerId)) continue;
			if (typeof data.turnEndId !== "string" || !RECORD_ID_RE.test(data.turnEndId)) continue;
			if (typeof data.text !== "string" || !validateOutcomeText(data.text).ok) continue;
			const source = parseV2Source(data.source);
			if (!source) continue;

			const parsedTime = typeof rawEntry.timestamp === "string" ? Date.parse(rawEntry.timestamp) : Number.NaN;
			rawV2Outcomes.push({
				id: rawEntry.id,
				index,
				timestampMs: Number.isFinite(parsedTime) ? parsedTime : 0,
				turnId: data.turnId,
				answerId: data.answerId,
				turnEndId: data.turnEndId,
				...(typeof data.approvedSkillProposalId === "string" && RECORD_ID_RE.test(data.approvedSkillProposalId)
					? { approvedSkillProposalId: data.approvedSkillProposalId }
					: {}),
				text: data.text,
				source,
			});
		}
	}

	const v1ByTurn = new Map<string, VerifiedOutcome>();
	for (const raw of rawOutcomes) {
		const userTurn = userTurns.get(raw.turnId);
		const turnStart = turnStarts.get(raw.turnId);
		const turnEnd = turnEnds.get(raw.turnId);
		const answer = assistantAnswers.get(raw.answerId);
		if (
			!userTurn ||
			!turnStart ||
			turnStart.kind !== "valid" ||
			!turnStart.source ||
			!turnEnd ||
			turnEnd.kind !== "valid" ||
			!answer
		) {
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

		v1ByTurn.set(raw.turnId, {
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

	const v2ByTurn = new Map<string, VerifiedOutcome>();
	for (const raw of rawV2Outcomes) {
		if (v2ByTurn.has(raw.turnId)) continue;
		const userTurn = userTurns.get(raw.turnId);
		const turnStart = turnStarts.get(raw.turnId);
		const turnEnd = turnEnds.get(raw.turnId);
		const answer = assistantAnswers.get(raw.answerId);
		if (
			!userTurn ||
			!turnStart ||
			turnStart.kind !== "valid" ||
			!turnStart.hasProviderMeta ||
			!turnEnd ||
			turnEnd.kind !== "valid" ||
			!answer
		) {
			continue;
		}
		if (turnEnd.entryId !== raw.turnEndId || turnEnd.answerId !== raw.answerId) continue;
		if (turnByEntry.get(raw.answerId) !== raw.turnId || turnByEntry.get(raw.turnEndId) !== raw.turnId) continue;
		if (answer.stopReason !== "stop" || !hasVisibleText(answer.text)) continue;
		if (
			userTurn.index >= turnStart.index ||
			turnStart.index >= answer.index ||
			answer.index >= turnEnd.index ||
			turnEnd.index >= raw.index
		) {
			continue;
		}
		if (
			!descendsFrom(parentByEntry, raw.answerId, turnStart.entryId) ||
			!descendsFrom(parentByEntry, raw.turnEndId, raw.answerId) ||
			!descendsFrom(parentByEntry, raw.id, raw.turnEndId)
		) {
			continue;
		}

		const digest = createHash("sha256").update(raw.source.text, "utf8").digest("hex");
		if (digest !== raw.source.sha256) continue;

		v2ByTurn.set(raw.turnId, {
			projectId: expectedProjectId,
			sessionId: expectedSessionId,
			turnId: raw.turnId,
			answerId: raw.answerId,
			verificationRecordId: raw.id,
			...(raw.approvedSkillProposalId ? { approvedSkillProposalId: raw.approvedSkillProposalId } : {}),
			text: raw.text,
			promptText: userTurn.text,
			answerText: answer.text,
			source: {
				label: raw.source.label,
				text: raw.source.text,
				sha256: raw.source.sha256,
			},
			timestampMs: raw.timestampMs,
		});
	}

	const outcomes: VerifiedOutcome[] = [];
	for (const turnId of userTurns.keys()) {
		const resolved = v1ByTurn.get(turnId) ?? v2ByTurn.get(turnId);
		if (resolved) outcomes.push(resolved);
	}
	return outcomes;
}

function descendsFrom(parentByEntry: Map<string, string | null>, entryId: string, ancestorId: string): boolean {
	let current: string | null | undefined = entryId;
	const seen = new Set<string>();
	while (typeof current === "string") {
		if (current === ancestorId) return true;
		if (seen.has(current)) return false;
		seen.add(current);
		current = parentByEntry.get(current);
	}
	return false;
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
		INVALID_CONTROL_RE.test(value.text)
	)
		return undefined;
	if (typeof value.sha256 !== "string" || !SHA256_HEX_RE.test(value.sha256)) return undefined;
	return { label: value.label, text: value.text, sha256: value.sha256 };
}

function parseV2Source(value: unknown): VerifiedOutcomeSource | undefined {
	if (!isRecord(value)) return undefined;
	if (
		typeof value.label !== "string" ||
		!hasVisibleText(value.label) ||
		INVALID_CONTROL_RE.test(value.label) ||
		value.label.length > MAX_SOURCE_LABEL_CHARS
	) {
		return undefined;
	}
	if (typeof value.text !== "string") return undefined;
	const evidence = validateEvidenceText(value.text);
	if (!evidence.ok) return undefined;
	if (typeof value.sha256 !== "string" || !SHA256_HEX_RE.test(value.sha256)) return undefined;
	return { label: value.label, text: evidence.text, sha256: value.sha256 };
}
