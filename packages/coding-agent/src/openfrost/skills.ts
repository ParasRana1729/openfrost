import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	type Dirent,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { canonicalizePath, resolvePath } from "../utils/paths.ts";
import { fsyncDirectory, projectId } from "./storage.ts";
import { type QueryToken, tokenizeCandidateText, tokenizeQuery } from "./tokenize.ts";
import {
	compareNewestFirst,
	readProjectVerifiedOutcomes,
	readVerifiedOutcomeByTurn,
	type VerifiedOutcome,
} from "./verified-outcomes.ts";

export const SKILL_STORE_FILENAME = "skills.json";

const MAX_STORE_BYTES = 8 * 1024 * 1024;
const MAX_TITLE_CHARS = 80;
const MAX_TRIGGER_CHARS = 240;
const MAX_PREREQ_CHARS = 240;
const MAX_STEP_CHARS = 500;
const MAX_STEPS = 12;
const MAX_VERIFICATION_CHARS = 500;
const RECORD_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface SkillProvenance {
	projectId: string;
	sessionId: string;
	turnId: string;
	answerId: string;
	verificationRecordId: string;
	sourceLabel: string;
	sourceSha256: string;
	timestampMs: number;
}

export interface SkillProcedure {
	title: string;
	trigger: string;
	prerequisites: string[];
	steps: string[];
	verification: string;
}

export type SkillVersionStatus = "approved" | "disabled";

export interface SkillVersion {
	version: number;
	procedure: SkillProcedure;
	provenance: SkillProvenance;
	sourceVerificationId: string;
	draftDigest: string;
	status: SkillVersionStatus;
	createdAt: string;
	approvedAt: string;
	disabledAt?: string;
}

export interface SkillDraftProposal {
	proposalId: string;
	baseVersion?: number;
	targetVersion: number;
	procedure: SkillProcedure;
	provenance: SkillProvenance;
	sourceVerificationId: string;
	draftDigest: string;
	createdAt: string;
}

export interface DeclinedSkillProposal {
	proposalId: string;
	baseVersion?: number;
	procedure: SkillProcedure;
	provenance: SkillProvenance;
	sourceVerificationId: string;
	draftDigest: string;
	declinedAt: string;
}

export interface SkillPrerequisiteVerification {
	version: number;
	digest: string;
	prerequisites: string[];
	verifiedAt: string;
}

export interface SkillPrerequisiteChange {
	previousPrerequisites: string[];
	currentPrerequisites: string[];
}

export interface ApprovedSkillMatch {
	skill: SkillRecord;
	activeVersion: SkillVersion;
	prerequisiteChange?: SkillPrerequisiteChange;
}

export interface SkillRecord {
	skillId: string;
	projectId: string;
	originSessionId: string;
	originTurnId: string;
	activeVersion?: number;
	versions: SkillVersion[];
	pendingProposal?: SkillDraftProposal;
	declinedProposals: DeclinedSkillProposal[];
	verifiedPrerequisites?: SkillPrerequisiteVerification;
	forgotten?: boolean;
	forgottenAt?: string;
}

export interface ProjectSkillStore {
	version: 1;
	projectId: string;
	skills: SkillRecord[];
	forgottenOutcomeKeys: string[];
}

export interface SkillSyncResult {
	store: ProjectSkillStore;
	addedDrafts: number;
	addedUpdates: number;
	changed: boolean;
	resolvedAuthoredProposalIds: string[];
}

export interface SkillDiffLine {
	field: "Title" | "Trigger" | "Prerequisites" | "Steps" | "Verification";
	kind: "removed" | "added";
	text: string;
}

export interface SkillSummaryForReview {
	skillId: string;
	status: "approved" | "pending" | "disabled";
	title: string;
	trigger: string;
	steps: string[];
}

export interface AuthoredSkillDraftInput {
	procedure: SkillProcedure;
	targetSkillId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Return the authoritative project-local skill store path inside the project's OpenFrost storage directory. */
export function skillStorePath(sessionDir: string): string {
	return join(sessionDir, SKILL_STORE_FILENAME);
}

/** Redact credential-like tokens in untrusted text without collapsing whitespace or newlines. */
export function redactCredentials(text: string): string {
	return text
		.replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/giu, (match) => {
			const scheme = match.toLowerCase().startsWith("https") ? "https://" : "http://";
			return `${scheme}<redacted>@`;
		})
		.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 <redacted>")
		.replace(/\bsk-[A-Za-z0-9_-]{12,}/gu, "<redacted>")
		.replace(
			/(\b(?:api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|secret|token|password|passwd|credential|authorization)\b["']?\s*[:=]\s*)(?:(["'])(?:\\[\s\S]|(?!\2)[^\\\r\n])*\2|([^\s"']+?)(?=[.,;:!?)}\]]*(?:\s|$)|["']))/giu,
			(_match, prefix: string, quote: string = "") => `${prefix}${quote}<redacted>${quote}`,
		);
}

/** Redact credentials and escape unsafe control/format characters while preserving newlines and tabs. */
export function redactEvidenceText(text: string): string {
	return redactCredentials(text)
		.replace(/\r\n/gu, "\n")
		.replace(/[\p{Cf}]|[^\P{Cc}\t\n]/gu, (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`);
}

/** Redact credential-like tokens and escape terminal control/format characters in untrusted text. */
export function sanitizeSkillText(text: string): string {
	return redactCredentials(text)
		.replace(/[\t\r\n]+/gu, " ")
		.replace(/[\p{Cc}\p{Cf}]/gu, (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`)
		.replace(/\s{2,}/gu, " ")
		.trim();
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function deriveSkillId(expectedProjectId: string, sessionId: string, turnId: string): string {
	return createHash("sha256").update(`${expectedProjectId}\0${sessionId}\0${turnId}`).digest("hex").slice(0, 16);
}

function computeDraftDigest(procedure: SkillProcedure, provenance: SkillProvenance): string {
	const hash = createHash("sha256");
	hash.update(procedure.title);
	hash.update("\0");
	hash.update(procedure.trigger);
	hash.update("\0");
	for (const prereq of procedure.prerequisites) {
		hash.update(prereq);
		hash.update("\x1f");
	}
	hash.update("\0");
	for (const step of procedure.steps) {
		hash.update(step);
		hash.update("\x1f");
	}
	hash.update("\0");
	hash.update(procedure.verification);
	hash.update("\0");
	hash.update(provenance.sourceSha256);
	return hash.digest("hex");
}

function extractSteps(answerText: string, outcomeText: string): string[] {
	const rawLines = answerText
		.split(/\r?\n/u)
		.map((line) => line.replace(/^\s*(?:\d+[.)]|[-*•])\s+/u, ""))
		.map(sanitizeSkillText)
		.filter((line) => line.length > 0)
		.map((line) => truncateText(line, MAX_STEP_CHARS));

	const steps: string[] = [];
	const seen = new Set<string>();
	for (const line of rawLines) {
		if (seen.has(line)) continue;
		seen.add(line);
		steps.push(line);
		if (steps.length >= MAX_STEPS) break;
	}

	const cleanOutcome = truncateText(sanitizeSkillText(outcomeText), MAX_STEP_CHARS);
	if (cleanOutcome && !seen.has(cleanOutcome) && steps.length < MAX_STEPS) {
		steps.push(cleanOutcome);
	}
	return steps.length > 0 ? steps : [cleanOutcome || "Apply the verified procedure."];
}

function buildOutcomeProvenance(outcome: VerifiedOutcome): {
	cleanSourceLabel: string;
	provenance: SkillProvenance;
	sourceVerificationId: string;
} {
	const cleanSourceLabel = truncateText(sanitizeSkillText(outcome.source.label), 120) || "source";
	const sourceVerificationId = outcome.verificationRecordId || `${outcome.sessionId}:${outcome.turnId}`;
	return {
		cleanSourceLabel,
		sourceVerificationId,
		provenance: {
			projectId: outcome.projectId,
			sessionId: outcome.sessionId,
			turnId: outcome.turnId,
			answerId: outcome.answerId,
			verificationRecordId: sourceVerificationId,
			sourceLabel: cleanSourceLabel,
			sourceSha256: outcome.source.sha256,
			timestampMs: outcome.timestampMs,
		},
	};
}

function draftFromOutcome(outcome: VerifiedOutcome): {
	procedure: SkillProcedure;
	provenance: SkillProvenance;
	sourceVerificationId: string;
	draftDigest: string;
} {
	const cleanPrompt = sanitizeSkillText(outcome.promptText);
	const cleanOutcome = sanitizeSkillText(outcome.text);
	const { cleanSourceLabel, provenance, sourceVerificationId } = buildOutcomeProvenance(outcome);

	const title = truncateText(cleanPrompt || cleanOutcome || `Skill ${outcome.turnId}`, MAX_TITLE_CHARS);
	const trigger = truncateText(
		cleanPrompt ? `When encountering: ${cleanPrompt}` : `When matching verified outcome from ${cleanSourceLabel}`,
		MAX_TRIGGER_CHARS,
	);
	const prerequisites = [
		"In canonical project workspace",
		truncateText(`Evidence context matches ${cleanSourceLabel}`, MAX_PREREQ_CHARS),
	];
	const steps = extractSteps(outcome.answerText, outcome.text);
	const verification = truncateText(
		`Confirm result matches verified outcome (${cleanOutcome}) against ${cleanSourceLabel}.`,
		MAX_VERIFICATION_CHARS,
	);

	const procedure: SkillProcedure = {
		title,
		trigger,
		prerequisites,
		steps,
		verification,
	};
	return {
		procedure,
		provenance,
		sourceVerificationId,
		draftDigest: computeDraftDigest(procedure, provenance),
	};
}

function draftAuthoredFromOutcome(
	outcome: VerifiedOutcome,
	authoredProcedure: SkillProcedure,
): {
	procedure: SkillProcedure;
	provenance: SkillProvenance;
	sourceVerificationId: string;
	draftDigest: string;
} {
	const { provenance, sourceVerificationId } = buildOutcomeProvenance(outcome);
	const procedure = sanitizeSkillProcedure(authoredProcedure);
	return {
		procedure,
		provenance,
		sourceVerificationId,
		draftDigest: computeDraftDigest(procedure, provenance),
	};
}

function parseStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const items: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || item.length === 0) return undefined;
		items.push(item);
	}
	return items;
}

function parseProcedure(value: unknown): SkillProcedure | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.title !== "string" || !value.title) return undefined;
	if (typeof value.trigger !== "string" || !value.trigger) return undefined;
	if (typeof value.verification !== "string" || !value.verification) return undefined;
	const prerequisites = parseStringArray(value.prerequisites);
	const steps = parseStringArray(value.steps);
	if (!prerequisites || !steps || steps.length === 0) return undefined;
	return {
		title: value.title,
		trigger: value.trigger,
		prerequisites,
		steps,
		verification: value.verification,
	};
}

function parseProvenance(value: unknown, expectedProjectId: string): SkillProvenance | undefined {
	if (!isRecord(value)) return undefined;
	if (value.projectId !== expectedProjectId) return undefined;
	if (typeof value.sessionId !== "string" || !RECORD_ID_RE.test(value.sessionId)) return undefined;
	if (typeof value.turnId !== "string" || !RECORD_ID_RE.test(value.turnId)) return undefined;
	if (typeof value.answerId !== "string" || !RECORD_ID_RE.test(value.answerId)) return undefined;
	if (typeof value.verificationRecordId !== "string" || value.verificationRecordId.length === 0) return undefined;
	if (typeof value.sourceLabel !== "string" || value.sourceLabel.length === 0) return undefined;
	if (typeof value.sourceSha256 !== "string" || !SHA256_HEX_RE.test(value.sourceSha256)) return undefined;
	if (typeof value.timestampMs !== "number" || !Number.isFinite(value.timestampMs)) return undefined;
	return {
		projectId: value.projectId,
		sessionId: value.sessionId,
		turnId: value.turnId,
		answerId: value.answerId,
		verificationRecordId: value.verificationRecordId,
		sourceLabel: value.sourceLabel,
		sourceSha256: value.sourceSha256,
		timestampMs: value.timestampMs,
	};
}

function parseSkillVersion(value: unknown, expectedProjectId: string): SkillVersion | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.version !== "number" || !Number.isInteger(value.version) || value.version < 1) return undefined;
	if (value.status !== "approved" && value.status !== "disabled") return undefined;
	if (typeof value.sourceVerificationId !== "string" || !value.sourceVerificationId) return undefined;
	if (typeof value.draftDigest !== "string" || !SHA256_HEX_RE.test(value.draftDigest)) return undefined;
	if (typeof value.createdAt !== "string" || typeof value.approvedAt !== "string") return undefined;
	if (value.disabledAt !== undefined && typeof value.disabledAt !== "string") return undefined;
	const procedure = parseProcedure(value.procedure);
	const provenance = parseProvenance(value.provenance, expectedProjectId);
	if (!procedure || !provenance) return undefined;
	return {
		version: value.version,
		procedure,
		provenance,
		sourceVerificationId: value.sourceVerificationId,
		draftDigest: value.draftDigest,
		status: value.status,
		createdAt: value.createdAt,
		approvedAt: value.approvedAt,
		...(value.disabledAt !== undefined ? { disabledAt: value.disabledAt } : {}),
	};
}

function parseDraftProposal(value: unknown, expectedProjectId: string): SkillDraftProposal | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.proposalId !== "string" || !value.proposalId) return undefined;
	if (value.baseVersion !== undefined && (!Number.isInteger(value.baseVersion) || (value.baseVersion as number) < 1)) {
		return undefined;
	}
	if (typeof value.targetVersion !== "number" || !Number.isInteger(value.targetVersion) || value.targetVersion < 1) {
		return undefined;
	}
	if (typeof value.sourceVerificationId !== "string" || !value.sourceVerificationId) return undefined;
	if (typeof value.draftDigest !== "string" || !SHA256_HEX_RE.test(value.draftDigest)) return undefined;
	if (typeof value.createdAt !== "string") return undefined;
	const procedure = parseProcedure(value.procedure);
	const provenance = parseProvenance(value.provenance, expectedProjectId);
	if (!procedure || !provenance) return undefined;
	return {
		proposalId: value.proposalId,
		...(value.baseVersion !== undefined ? { baseVersion: value.baseVersion as number } : {}),
		targetVersion: value.targetVersion,
		procedure,
		provenance,
		sourceVerificationId: value.sourceVerificationId,
		draftDigest: value.draftDigest,
		createdAt: value.createdAt,
	};
}

function parseDeclinedProposal(value: unknown, expectedProjectId: string): DeclinedSkillProposal | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.proposalId !== "string" || !value.proposalId) return undefined;
	if (value.baseVersion !== undefined && (!Number.isInteger(value.baseVersion) || (value.baseVersion as number) < 1)) {
		return undefined;
	}
	if (typeof value.sourceVerificationId !== "string" || !value.sourceVerificationId) return undefined;
	if (typeof value.draftDigest !== "string" || !SHA256_HEX_RE.test(value.draftDigest)) return undefined;
	if (typeof value.declinedAt !== "string") return undefined;
	const procedure = parseProcedure(value.procedure);
	const provenance = parseProvenance(value.provenance, expectedProjectId);
	if (!procedure || !provenance) return undefined;
	return {
		proposalId: value.proposalId,
		...(value.baseVersion !== undefined ? { baseVersion: value.baseVersion as number } : {}),
		procedure,
		provenance,
		sourceVerificationId: value.sourceVerificationId,
		draftDigest: value.draftDigest,
		declinedAt: value.declinedAt,
	};
}

function parsePrerequisiteVerification(value: unknown): SkillPrerequisiteVerification | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.version !== "number" || !Number.isInteger(value.version) || value.version < 1) return undefined;
	if (typeof value.digest !== "string" || !SHA256_HEX_RE.test(value.digest)) return undefined;
	if (typeof value.verifiedAt !== "string" || !value.verifiedAt) return undefined;
	const prerequisites = parseStringArray(value.prerequisites);
	if (!prerequisites) return undefined;
	return {
		version: value.version,
		digest: value.digest,
		prerequisites,
		verifiedAt: value.verifiedAt,
	};
}

function parseSkillRecord(value: unknown, expectedProjectId: string): SkillRecord | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.skillId !== "string" || !value.skillId) return undefined;
	if (value.projectId !== expectedProjectId) return undefined;
	if (typeof value.originSessionId !== "string" || !RECORD_ID_RE.test(value.originSessionId)) return undefined;
	if (typeof value.originTurnId !== "string" || !RECORD_ID_RE.test(value.originTurnId)) return undefined;
	if (
		value.activeVersion !== undefined &&
		(typeof value.activeVersion !== "number" || !Number.isInteger(value.activeVersion) || value.activeVersion < 1)
	) {
		return undefined;
	}
	if (!Array.isArray(value.versions) || !Array.isArray(value.declinedProposals)) return undefined;

	const versions: SkillVersion[] = [];
	for (const rawVersion of value.versions) {
		const parsed = parseSkillVersion(rawVersion, expectedProjectId);
		if (!parsed) return undefined;
		versions.push(parsed);
	}
	const declinedProposals: DeclinedSkillProposal[] = [];
	for (const rawDeclined of value.declinedProposals) {
		const parsed = parseDeclinedProposal(rawDeclined, expectedProjectId);
		if (!parsed) return undefined;
		declinedProposals.push(parsed);
	}
	let pendingProposal: SkillDraftProposal | undefined;
	if (value.pendingProposal !== undefined) {
		pendingProposal = parseDraftProposal(value.pendingProposal, expectedProjectId);
		if (!pendingProposal) return undefined;
	}
	let verifiedPrerequisites: SkillPrerequisiteVerification | undefined;
	if (value.verifiedPrerequisites !== undefined) {
		verifiedPrerequisites = parsePrerequisiteVerification(value.verifiedPrerequisites);
		if (!verifiedPrerequisites) return undefined;
	}
	if (value.forgotten !== undefined && typeof value.forgotten !== "boolean") return undefined;
	if (value.forgottenAt !== undefined && typeof value.forgottenAt !== "string") return undefined;

	return {
		skillId: value.skillId,
		projectId: expectedProjectId,
		originSessionId: value.originSessionId,
		originTurnId: value.originTurnId,
		...(value.activeVersion !== undefined ? { activeVersion: value.activeVersion } : {}),
		versions,
		...(pendingProposal ? { pendingProposal } : {}),
		declinedProposals,
		...(verifiedPrerequisites ? { verifiedPrerequisites } : {}),
		...(value.forgotten !== undefined ? { forgotten: value.forgotten } : {}),
		...(value.forgottenAt !== undefined ? { forgottenAt: value.forgottenAt } : {}),
	};
}

function parseSkillStore(raw: unknown, expectedProjectId: string): ProjectSkillStore {
	if (!isRecord(raw) || raw.version !== 1 || raw.projectId !== expectedProjectId || !Array.isArray(raw.skills)) {
		throw new Error("OpenFrost skill store is corrupted or belongs to another project.");
	}
	const skills: SkillRecord[] = [];
	for (const item of raw.skills) {
		const parsed = parseSkillRecord(item, expectedProjectId);
		if (!parsed) throw new Error("OpenFrost skill store contains an invalid skill record.");
		skills.push(parsed);
	}
	const forgottenOutcomeKeys: string[] = [];
	if (raw.forgottenOutcomeKeys !== undefined) {
		if (!Array.isArray(raw.forgottenOutcomeKeys)) {
			throw new Error("OpenFrost skill store contains invalid forgottenOutcomeKeys.");
		}
		for (const key of raw.forgottenOutcomeKeys) {
			if (typeof key !== "string" || key.length === 0) {
				throw new Error("OpenFrost skill store contains an invalid forgotten outcome key.");
			}
			forgottenOutcomeKeys.push(key);
		}
	}
	return {
		version: 1,
		projectId: expectedProjectId,
		skills,
		forgottenOutcomeKeys,
	};
}

/** Read the authoritative project-local skill store without mutating disk state. */
export function readProjectSkillStore(sessionDir: string, cwd: string): ProjectSkillStore {
	const expectedProjectId = projectId(canonicalizePath(resolvePath(cwd)));
	const empty: ProjectSkillStore = {
		version: 1,
		projectId: expectedProjectId,
		skills: [],
		forgottenOutcomeKeys: [],
	};
	if (!sessionDir || !cwd) return empty;

	const filePath = skillStorePath(sessionDir);
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
		throw error;
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new Error("OpenFrost skill store path must be a regular file.");
	}
	if (stat.size > MAX_STORE_BYTES) {
		throw new Error("OpenFrost skill store exceeds maximum allowed size.");
	}

	const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
	const fd = openSync(filePath, openFlags);
	try {
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile() || fdStat.dev !== stat.dev || fdStat.ino !== stat.ino) {
			throw new Error("OpenFrost skill store changed while reading.");
		}
		if (fdStat.size > MAX_STORE_BYTES) {
			throw new Error("OpenFrost skill store exceeds maximum allowed size.");
		}
		const text = readFileSync(fd, "utf8");
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			throw new Error("OpenFrost skill store is not valid JSON.", { cause: error });
		}
		return parseSkillStore(parsed, expectedProjectId);
	} finally {
		closeSync(fd);
	}
}

function writeProjectSkillStore(sessionDir: string, store: ProjectSkillStore, assertLease: () => void): void {
	assertLease();
	const dirStat = lstatSync(sessionDir);
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new Error("OpenFrost project storage directory must be a regular directory.");
	}
	const target = skillStorePath(sessionDir);
	try {
		const existingStat = lstatSync(target);
		if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
			throw new Error("OpenFrost skill store path must be a regular file.");
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}

	const tmpPath = `${target}.${randomUUID()}.tmp`;
	const serialized = `${JSON.stringify(store, null, 2)}\n`;
	if (Buffer.byteLength(serialized) > MAX_STORE_BYTES) {
		throw new Error("OpenFrost skill store exceeds maximum allowed size.");
	}
	writeFileSync(tmpPath, serialized, { flag: "wx", mode: 0o600, flush: true });
	try {
		assertLease();
		renameSync(tmpPath, target);
	} catch (error) {
		try {
			unlinkSync(tmpPath);
		} catch {
			// Best-effort cleanup of staged temp file when lease check or rename fails.
		}
		throw error;
	}
	fsyncDirectory(dirname(target));
}

function verificationOrderKey(sessionId: string, verificationRecordId: string): string {
	return `${sessionId}\0${verificationRecordId}`;
}

function matchesOutcomeVerification(
	provenance: SkillProvenance,
	sessionId: string,
	verificationRecordId: string,
): boolean {
	return provenance.sessionId === sessionId && provenance.verificationRecordId === verificationRecordId;
}

function isAlreadyProcessed(skill: SkillRecord, sessionId: string, verificationRecordId: string): boolean {
	return (
		(skill.pendingProposal !== undefined &&
			matchesOutcomeVerification(skill.pendingProposal.provenance, sessionId, verificationRecordId)) ||
		skill.versions.some((version) =>
			matchesOutcomeVerification(version.provenance, sessionId, verificationRecordId),
		) ||
		skill.declinedProposals.some((declined) =>
			matchesOutcomeVerification(declined.provenance, sessionId, verificationRecordId),
		)
	);
}

function sameItems(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((item, index) => item === right[index]);
}

function sameProcedure(left: SkillProcedure, right: SkillProcedure): boolean {
	return (
		left.title === right.title &&
		left.trigger === right.trigger &&
		left.verification === right.verification &&
		sameItems(left.prerequisites, right.prerequisites) &&
		sameItems(left.steps, right.steps)
	);
}

function applyOutcomeToStore(
	store: ProjectSkillStore,
	outcome: VerifiedOutcome,
	bySkillId: Map<string, SkillRecord>,
	authored?: AuthoredSkillDraftInput,
	syncOrder?: { currentIndex: number; indexByVerificationId: ReadonlyMap<string, number> },
): "none" | "draft" | "update" | "deferred" {
	if (isOutcomeForgotten(store, outcome.sessionId, outcome.turnId, outcome.verificationRecordId)) {
		return "none";
	}
	const outcomeKey = `${outcome.sessionId}:${outcome.turnId}`;
	const sourceVerificationId = outcome.verificationRecordId || outcomeKey;
	if (store.skills.some((candidate) => isAlreadyProcessed(candidate, outcome.sessionId, sourceVerificationId))) {
		return "none";
	}

	const requestedTarget = authored?.targetSkillId ? bySkillId.get(authored.targetSkillId) : undefined;
	const targetRecord = requestedTarget && !requestedTarget.forgotten ? requestedTarget : undefined;
	const skillId = targetRecord
		? targetRecord.skillId
		: deriveSkillId(store.projectId, outcome.sessionId, outcome.turnId);
	const existing = targetRecord ?? bySkillId.get(skillId);
	if (existing?.forgotten) return "none";

	if (existing?.pendingProposal) {
		const pending = existing.pendingProposal;
		// Keep a pending procedure available for review before applying another approved draft to that skill.
		if (pending.sourceVerificationId.startsWith("edit:") || outcome.approvedSkillProposalId) return "deferred";
		if (
			!targetRecord &&
			(pending.provenance.sessionId !== outcome.sessionId || pending.provenance.turnId !== outcome.turnId)
		) {
			return "none";
		}
		if (syncOrder) {
			if (pending.provenance.timestampMs > outcome.timestampMs) return "none";
			const pendingIndex = syncOrder.indexByVerificationId.get(
				verificationOrderKey(pending.provenance.sessionId, pending.provenance.verificationRecordId),
			);
			if (
				pending.provenance.sessionId === outcome.sessionId &&
				pendingIndex !== undefined &&
				pendingIndex > syncOrder.currentIndex
			) {
				return "none";
			}
		}
	}

	const drafted = authored ? draftAuthoredFromOutcome(outcome, authored.procedure) : draftFromOutcome(outcome);
	const now = new Date().toISOString();

	if (!existing) {
		const created: SkillRecord = {
			skillId,
			projectId: store.projectId,
			originSessionId: outcome.sessionId,
			originTurnId: outcome.turnId,
			versions: [],
			pendingProposal: {
				proposalId: randomUUID(),
				targetVersion: 1,
				procedure: drafted.procedure,
				provenance: drafted.provenance,
				sourceVerificationId: drafted.sourceVerificationId,
				draftDigest: drafted.draftDigest,
				createdAt: now,
			},
			declinedProposals: [],
		};
		store.skills.push(created);
		bySkillId.set(skillId, created);
		return "draft";
	}

	const active = getActiveSkillVersion(existing);
	if (
		active &&
		sameProcedure(active.procedure, drafted.procedure) &&
		(authored !== undefined || active.provenance.sourceSha256 === drafted.provenance.sourceSha256)
	) {
		return "none";
	}

	const maxVersion = existing.versions.reduce((max, version) => Math.max(max, version.version), 0);
	existing.pendingProposal = {
		proposalId: randomUUID(),
		...(active ? { baseVersion: active.version } : {}),
		targetVersion: maxVersion + 1,
		procedure: drafted.procedure,
		provenance: drafted.provenance,
		sourceVerificationId: drafted.sourceVerificationId,
		draftDigest: drafted.draftDigest,
		createdAt: now,
	};
	return active ? "update" : "draft";
}

/** Discover existing verified outcomes outside model execution and produce deduplicated project skill drafts. */
export async function syncProjectSkills(
	sessionDir: string,
	cwd: string,
	assertLease: () => void,
	authoredDrafts?: ReadonlyMap<string, AuthoredSkillDraftInput>,
	authoredTurnRefs?: readonly { sessionId: string; turnId: string }[],
): Promise<SkillSyncResult> {
	const store = readProjectSkillStore(sessionDir, cwd);
	if (!sessionDir || !cwd) {
		return { store, addedDrafts: 0, addedUpdates: 0, changed: false, resolvedAuthoredProposalIds: [] };
	}

	const outcomes = await readProjectVerifiedOutcomes(sessionDir, cwd);
	if (authoredTurnRefs && authoredTurnRefs.length > 0) {
		const seenTurns = new Set<string>();
		for (const outcome of outcomes) {
			seenTurns.add(`${outcome.sessionId}\0${outcome.turnId}`);
		}
		for (const ref of authoredTurnRefs) {
			const turnKey = `${ref.sessionId}\0${ref.turnId}`;
			if (seenTurns.has(turnKey)) continue;
			seenTurns.add(turnKey);
			const recovered = await readVerifiedOutcomeByTurn(sessionDir, cwd, ref.sessionId, ref.turnId, {
				includeArchived: true,
			});
			if (recovered?.approvedSkillProposalId && authoredDrafts?.has(recovered.approvedSkillProposalId)) {
				outcomes.push(recovered);
			}
		}
	}

	const bySkillId = new Map(store.skills.map((skill) => [skill.skillId, skill]));
	const indexByVerificationId = new Map<string, number>();
	for (let index = 0; index < outcomes.length; index++) {
		const item = outcomes[index]!;
		const verificationId = item.verificationRecordId || `${item.sessionId}:${item.turnId}`;
		const orderKey = verificationOrderKey(item.sessionId, verificationId);
		if (!indexByVerificationId.has(orderKey)) {
			indexByVerificationId.set(orderKey, index);
		}
	}

	let addedDrafts = 0;
	let addedUpdates = 0;
	const resolvedAuthoredProposalIds: string[] = [];
	for (let index = 0; index < outcomes.length; index++) {
		const outcome = outcomes[index]!;
		const outcomeKey = `${outcome.sessionId}:${outcome.turnId}`;
		const sourceVerificationId = outcome.verificationRecordId || outcomeKey;
		const proposalId = outcome.approvedSkillProposalId;
		const authored = proposalId
			? authoredDrafts?.get(proposalId)
			: (authoredDrafts?.get(outcomeKey) ?? authoredDrafts?.get(sourceVerificationId));
		if (proposalId && !authored) continue;
		const result = applyOutcomeToStore(store, outcome, bySkillId, authored, {
			currentIndex: index,
			indexByVerificationId,
		});
		if (result === "draft") addedDrafts++;
		else if (result === "update") addedUpdates++;
		if (proposalId && result !== "deferred") resolvedAuthoredProposalIds.push(proposalId);
	}

	const changed = addedDrafts > 0 || addedUpdates > 0;
	if (changed) {
		writeProjectSkillStore(sessionDir, store, assertLease);
	}
	return { store, addedDrafts, addedUpdates, changed, resolvedAuthoredProposalIds };
}

/** Apply one model-authored skill draft or update proposal for a verified outcome and persist atomically. */
export function applyAuthoredSkillDraft(
	sessionDir: string,
	cwd: string,
	outcome: VerifiedOutcome,
	authored: AuthoredSkillDraftInput,
	assertLease: () => void,
): ProjectSkillStore {
	assertLease();
	const store = readProjectSkillStore(sessionDir, cwd);
	if (!sessionDir || !cwd) return store;
	if (outcome.projectId !== store.projectId) {
		throw new Error("Verified outcome belongs to another project.");
	}
	const bySkillId = new Map(store.skills.map((skill) => [skill.skillId, skill]));
	const result = applyOutcomeToStore(store, outcome, bySkillId, authored);
	if (result === "draft" || result === "update") {
		writeProjectSkillStore(sessionDir, store, assertLease);
	}
	return store;
}

/** Return the active approved skill version for a non-forgotten skill, if any. */
export function getActiveSkillVersion(skill: SkillRecord): SkillVersion | undefined {
	if (skill.forgotten || skill.activeVersion === undefined) return undefined;
	const version = skill.versions.find((candidate) => candidate.version === skill.activeVersion);
	return version?.status === "approved" ? version : undefined;
}

/** Return true when a verified outcome has been explicitly forgotten in the project skill store. */
export function isOutcomeForgotten(
	store: ProjectSkillStore,
	sessionId: string,
	turnId: string,
	verificationRecordId?: string,
): boolean {
	if (store.forgottenOutcomeKeys.includes(`${sessionId}:${turnId}`)) return true;
	// Older skill stores also recorded bare verification IDs.
	return verificationRecordId !== undefined && store.forgottenOutcomeKeys.includes(verificationRecordId);
}

/** Approve the pending draft or update proposal for a skill and persist durably. */
export function approveSkillProposal(
	sessionDir: string,
	cwd: string,
	skillId: string,
	assertLease: () => void,
): ProjectSkillStore {
	assertLease();
	const store = readProjectSkillStore(sessionDir, cwd);
	const skill = store.skills.find((candidate) => candidate.skillId === skillId);
	if (!skill || skill.forgotten || !skill.pendingProposal) {
		throw new Error("No pending skill proposal to approve.");
	}
	const proposal = skill.pendingProposal;
	const now = new Date().toISOString();
	const nextVersionNumber = Math.max(
		proposal.targetVersion,
		skill.versions.reduce((max, version) => Math.max(max, version.version), 0) + 1,
	);
	const approvedVersion: SkillVersion = {
		version: nextVersionNumber,
		procedure: proposal.procedure,
		provenance: proposal.provenance,
		sourceVerificationId: proposal.sourceVerificationId,
		draftDigest: proposal.draftDigest,
		status: "approved",
		createdAt: proposal.createdAt,
		approvedAt: now,
	};
	skill.versions.push(approvedVersion);
	skill.activeVersion = approvedVersion.version;
	skill.pendingProposal = undefined;
	writeProjectSkillStore(sessionDir, store, assertLease);
	return store;
}

/** Decline the pending draft or update proposal for a skill so it stays inactive across restarts. */
export function declineSkillProposal(
	sessionDir: string,
	cwd: string,
	skillId: string,
	assertLease: () => void,
): ProjectSkillStore {
	assertLease();
	const store = readProjectSkillStore(sessionDir, cwd);
	const skill = store.skills.find((candidate) => candidate.skillId === skillId);
	if (!skill || skill.forgotten || !skill.pendingProposal) {
		throw new Error("No pending skill proposal to decline.");
	}
	const proposal = skill.pendingProposal;
	skill.declinedProposals.push({
		proposalId: proposal.proposalId,
		...(proposal.baseVersion !== undefined ? { baseVersion: proposal.baseVersion } : {}),
		procedure: proposal.procedure,
		provenance: proposal.provenance,
		sourceVerificationId: proposal.sourceVerificationId,
		draftDigest: proposal.draftDigest,
		declinedAt: new Date().toISOString(),
	});
	skill.pendingProposal = undefined;
	writeProjectSkillStore(sessionDir, store, assertLease);
	return store;
}

/** Sanitize, redact, and bound a skill procedure's fields for safe local storage and rendering. */
export function sanitizeSkillProcedure(procedure: SkillProcedure): SkillProcedure {
	const title = truncateText(sanitizeSkillText(procedure.title), MAX_TITLE_CHARS) || "Untitled skill";
	const trigger = truncateText(sanitizeSkillText(procedure.trigger), MAX_TRIGGER_CHARS) || title;
	const prerequisites = procedure.prerequisites
		.map((item) => truncateText(sanitizeSkillText(item), MAX_PREREQ_CHARS))
		.filter((item) => item.length > 0);
	const steps = procedure.steps
		.map((item) => truncateText(sanitizeSkillText(item), MAX_STEP_CHARS))
		.filter((item) => item.length > 0)
		.slice(0, MAX_STEPS);
	const verification =
		truncateText(sanitizeSkillText(procedure.verification), MAX_VERIFICATION_CHARS) ||
		"Confirm the verified outcome succeeds.";
	return {
		title,
		trigger,
		prerequisites: prerequisites.length > 0 ? prerequisites : ["In canonical project workspace"],
		steps: steps.length > 0 ? steps : ["Apply the verified procedure."],
		verification,
	};
}

/** Summarize non-forgotten project skills into sanitized metadata for post-turn model review. */
export function summarizeSkillsForReview(
	store: ProjectSkillStore,
	include?: (skill: SkillRecord, active: SkillVersion | undefined) => boolean,
): SkillSummaryForReview[] {
	const summaries: SkillSummaryForReview[] = [];
	for (const skill of store.skills) {
		if (skill.forgotten) continue;
		const active = getActiveSkillVersion(skill);
		if (include && !include(skill, active)) continue;
		const pending = skill.pendingProposal;
		const latest = skill.versions.at(-1);
		const selected = active ?? pending ?? latest;
		if (!selected) continue;
		const status: SkillSummaryForReview["status"] = active ? "approved" : pending ? "pending" : "disabled";
		summaries.push({
			skillId: skill.skillId,
			status,
			title: sanitizeSkillText(selected.procedure.title),
			trigger: sanitizeSkillText(selected.procedure.trigger),
			steps: selected.procedure.steps.map((step) => sanitizeSkillText(step)),
		});
	}
	return summaries;
}

/** Propose an updated procedure for an existing skill while leaving any approved version active until reviewed. */
export function proposeSkillUpdate(
	sessionDir: string,
	cwd: string,
	skillId: string,
	procedure: SkillProcedure,
	assertLease: () => void,
): ProjectSkillStore {
	assertLease();
	const store = readProjectSkillStore(sessionDir, cwd);
	const skill = store.skills.find((candidate) => candidate.skillId === skillId);
	if (!skill || skill.forgotten) {
		throw new Error("Skill not found in this project.");
	}
	const active = getActiveSkillVersion(skill);
	const latest = skill.versions.at(-1);
	const provenance =
		skill.pendingProposal?.provenance ??
		active?.provenance ??
		latest?.provenance ??
		skill.declinedProposals.at(-1)?.provenance;
	if (!provenance) {
		throw new Error("Skill provenance is missing.");
	}
	const sanitized = sanitizeSkillProcedure(procedure);
	const draftDigest = computeDraftDigest(sanitized, provenance);
	if (active && sameProcedure(active.procedure, sanitized)) {
		throw new Error("Proposed procedure matches the currently approved version.");
	}
	if (skill.pendingProposal && sameProcedure(skill.pendingProposal.procedure, sanitized)) {
		throw new Error("Proposed procedure matches the pending proposal.");
	}
	const maxVersion = skill.versions.reduce((max, version) => Math.max(max, version.version), 0);
	skill.pendingProposal = {
		proposalId: randomUUID(),
		...(active ? { baseVersion: active.version } : {}),
		targetVersion: maxVersion + 1,
		procedure: sanitized,
		provenance,
		sourceVerificationId: `edit:${draftDigest.slice(0, 16)}`,
		draftDigest,
		createdAt: new Date().toISOString(),
	};
	writeProjectSkillStore(sessionDir, store, assertLease);
	return store;
}

/** Disable a reviewed skill version so it leaves active retrieval without removing version history. */
export function disableSkillVersion(
	sessionDir: string,
	cwd: string,
	skillId: string,
	version: number | undefined,
	assertLease: () => void,
): ProjectSkillStore {
	assertLease();
	const store = readProjectSkillStore(sessionDir, cwd);
	const skill = store.skills.find((candidate) => candidate.skillId === skillId);
	if (!skill || skill.forgotten) {
		throw new Error("Skill not found in this project.");
	}
	const targetVersion = version ?? skill.activeVersion;
	if (targetVersion === undefined) {
		throw new Error("No active skill version to disable.");
	}
	const target = skill.versions.find((candidate) => candidate.version === targetVersion);
	if (!target) {
		throw new Error(`Skill version v${targetVersion} not found.`);
	}
	if (target.status === "disabled") {
		throw new Error(`Skill version v${targetVersion} is already disabled.`);
	}
	target.status = "disabled";
	target.disabledAt = new Date().toISOString();
	if (skill.activeVersion === targetVersion) {
		skill.activeVersion = undefined;
	}
	writeProjectSkillStore(sessionDir, store, assertLease);
	return store;
}

/** Revert the active skill version to a previously reviewed non-disabled version. */
export function revertSkillVersion(
	sessionDir: string,
	cwd: string,
	skillId: string,
	targetVersion: number,
	assertLease: () => void,
): ProjectSkillStore {
	assertLease();
	const store = readProjectSkillStore(sessionDir, cwd);
	const skill = store.skills.find((candidate) => candidate.skillId === skillId);
	if (!skill || skill.forgotten) {
		throw new Error("Skill not found in this project.");
	}
	const target = skill.versions.find((candidate) => candidate.version === targetVersion);
	if (!target) {
		throw new Error(`Skill version v${targetVersion} not found.`);
	}
	if (target.status !== "approved") {
		throw new Error(`Skill version v${targetVersion} is disabled and cannot be activated.`);
	}
	if (skill.activeVersion === targetVersion) {
		throw new Error(`Skill version v${targetVersion} is already active.`);
	}
	skill.activeVersion = targetVersion;
	if (skill.pendingProposal) {
		skill.pendingProposal.baseVersion = targetVersion;
	}
	writeProjectSkillStore(sessionDir, store, assertLease);
	return store;
}

function clearSkillForForget(skill: SkillRecord, now: string): void {
	skill.forgotten = true;
	skill.forgottenAt = now;
	skill.activeVersion = undefined;
	skill.versions = [];
	skill.pendingProposal = undefined;
	skill.declinedProposals = [];
	skill.verifiedPrerequisites = undefined;
}

/** Explicitly forget a skill, clearing its procedure data while leaving the underlying transcript on disk. */
export function forgetSkill(
	sessionDir: string,
	cwd: string,
	skillId: string,
	assertLease: () => void,
): ProjectSkillStore {
	assertLease();
	const store = readProjectSkillStore(sessionDir, cwd);
	const skill = store.skills.find((candidate) => candidate.skillId === skillId);
	if (!skill || skill.forgotten) {
		throw new Error("Skill not found in this project.");
	}
	clearSkillForForget(skill, new Date().toISOString());
	writeProjectSkillStore(sessionDir, store, assertLease);
	return store;
}

/** Explicitly forget a verified outcome and any derived skill so neither can be recalled or revived. */
export async function forgetOutcome(
	sessionDir: string,
	cwd: string,
	sessionId: string,
	turnId: string,
	assertLease: () => void,
): Promise<ProjectSkillStore> {
	assertLease();
	if (!RECORD_ID_RE.test(sessionId) || !RECORD_ID_RE.test(turnId)) {
		throw new Error("Invalid session or turn identifier.");
	}
	const store = readProjectSkillStore(sessionDir, cwd);
	const outcomeKey = `${sessionId}:${turnId}`;
	const matchingSkill = store.skills.find(
		(candidate) => candidate.originSessionId === sessionId && candidate.originTurnId === turnId,
	);
	const fromOutcome = ({ provenance }: { provenance: SkillProvenance }) =>
		provenance.sessionId === sessionId && provenance.turnId === turnId;
	const updatedSkills = store.skills.filter(
		(skill) =>
			skill !== matchingSkill &&
			(skill.versions.some(fromOutcome) ||
				(skill.pendingProposal && fromOutcome(skill.pendingProposal)) ||
				skill.declinedProposals.some(fromOutcome)),
	);
	const verified = await readVerifiedOutcomeByTurn(sessionDir, cwd, sessionId, turnId);
	const alreadyForgotten = store.forgottenOutcomeKeys.includes(outcomeKey);
	if (!alreadyForgotten && !matchingSkill && !verified && updatedSkills.length === 0) {
		throw new Error("No verified outcome found for that turn in this project.");
	}

	let changed = !alreadyForgotten;
	if (changed) store.forgottenOutcomeKeys.push(outcomeKey);

	const matchingSkillHasOtherProvenance =
		matchingSkill !== undefined &&
		(matchingSkill.versions.some((version) => !fromOutcome(version)) ||
			(matchingSkill.pendingProposal !== undefined && !fromOutcome(matchingSkill.pendingProposal)) ||
			matchingSkill.declinedProposals.some((declined) => !fromOutcome(declined)));

	if (
		matchingSkill &&
		!matchingSkillHasOtherProvenance &&
		(!matchingSkill.forgotten ||
			matchingSkill.activeVersion !== undefined ||
			matchingSkill.versions.length > 0 ||
			matchingSkill.pendingProposal !== undefined ||
			matchingSkill.declinedProposals.length > 0 ||
			matchingSkill.verifiedPrerequisites !== undefined)
	) {
		clearSkillForForget(matchingSkill, new Date().toISOString());
		changed = true;
	}

	const skillsToPrune =
		matchingSkill &&
		matchingSkillHasOtherProvenance &&
		(matchingSkill.versions.some(fromOutcome) ||
			(matchingSkill.pendingProposal !== undefined && fromOutcome(matchingSkill.pendingProposal)) ||
			matchingSkill.declinedProposals.some(fromOutcome))
			? [matchingSkill, ...updatedSkills]
			: updatedSkills;

	for (const skill of skillsToPrune) {
		skill.versions = skill.versions.filter((version) => !fromOutcome(version));
		if (!skill.versions.some((version) => version.version === skill.activeVersion)) {
			skill.activeVersion = undefined;
		}
		if (!skill.versions.some((version) => version.version === skill.verifiedPrerequisites?.version)) {
			skill.verifiedPrerequisites = undefined;
		}
		if (skill.pendingProposal && fromOutcome(skill.pendingProposal)) {
			skill.pendingProposal = undefined;
		} else if (
			skill.pendingProposal &&
			!skill.versions.some((v) => v.version === skill.pendingProposal?.baseVersion)
		) {
			skill.pendingProposal.baseVersion = undefined;
		}
		skill.declinedProposals = skill.declinedProposals.filter((declined) => !fromOutcome(declined));
		changed = true;
	}

	if (changed) {
		writeProjectSkillStore(sessionDir, store, assertLease);
	}
	return store;
}

function readSessionIdFromFileHeader(filePath: string): string | undefined {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(filePath);
	} catch {
		return undefined;
	}
	if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) return undefined;
	const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
	let fd: number;
	try {
		fd = openSync(filePath, openFlags);
	} catch {
		return undefined;
	}
	try {
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile() || fdStat.dev !== stat.dev || fdStat.ino !== stat.ino) return undefined;
		const size = Math.min(fdStat.size, 64 * 1024);
		const buffer = Buffer.allocUnsafe(size);
		const bytesRead = readSync(fd, buffer, 0, size, 0);
		const slice = buffer.subarray(0, bytesRead);
		const newline = slice.indexOf(10);
		if (newline === -1 && fdStat.size > size) return undefined;
		const line = slice
			.subarray(0, newline === -1 ? slice.length : newline)
			.toString("utf8")
			.trim();
		if (!line) return undefined;
		const parsed: unknown = JSON.parse(line);
		if (!isRecord(parsed) || parsed.type !== "session" || typeof parsed.id !== "string") return undefined;
		return parsed.id;
	} catch {
		return undefined;
	} finally {
		closeSync(fd);
	}
}

/** Locate the retained JSONL transcript file on disk for a session ID without modifying any files. */
export function findSessionTranscriptPath(sessionDir: string, sessionId: string): string | undefined {
	if (!sessionDir || !RECORD_ID_RE.test(sessionId)) return undefined;
	for (const candidateDir of [sessionDir, `${sessionDir}.archive`]) {
		let entries: Dirent[];
		try {
			const dirStat = lstatSync(candidateDir);
			if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
			entries = readdirSync(candidateDir, { withFileTypes: true });
		} catch {
			continue;
		}
		const filenames = entries
			.filter((entry) => entry.name.endsWith(".jsonl") && entry.isFile() && !entry.isSymbolicLink())
			.map((entry) => entry.name)
			.sort(compareNewestFirst);
		const named: string[] = [];
		const others: string[] = [];
		for (const name of filenames) {
			const bucket = name.slice(name.indexOf("_") + 1) === `${sessionId}.jsonl` ? named : others;
			bucket.push(join(candidateDir, name));
		}
		for (const filePath of [...named, ...others]) {
			if (readSessionIdFromFileHeader(filePath) === sessionId) return filePath;
		}
	}
	return undefined;
}

/** Format a skill procedure into a human-editable multi-section text template. */
export function formatEditableProcedure(procedure: SkillProcedure): string {
	return [
		`Title: ${sanitizeSkillText(procedure.title)}`,
		`Trigger: ${sanitizeSkillText(procedure.trigger)}`,
		"Prerequisites:",
		...procedure.prerequisites.map((item) => `- ${sanitizeSkillText(item)}`),
		"Steps:",
		...procedure.steps.map((step, index) => `${index + 1}. ${sanitizeSkillText(step)}`),
		`Verification: ${sanitizeSkillText(procedure.verification)}`,
	].join("\n");
}

/** Parse and validate an edited skill procedure template into a structured SkillProcedure. */
export function parseEditableProcedure(
	text: string,
): { ok: true; procedure: SkillProcedure } | { ok: false; error: string } {
	type Section = "title" | "trigger" | "prerequisites" | "steps" | "verification";
	let currentSection: Section | undefined;
	const seenSections = new Set<Section>();
	const titleParts: string[] = [];
	const triggerParts: string[] = [];
	const prerequisites: string[] = [];
	const steps: string[] = [];
	const verificationParts: string[] = [];

	for (const rawLine of text.split(/\r?\n/u)) {
		const trimmed = rawLine.trim();
		const headerMatch = /^(Title|Trigger|Prerequisites|Steps|Verification):\s*(.*)$/iu.exec(trimmed);
		if (headerMatch) {
			const label = headerMatch[1]!.toLowerCase() as Section;
			const rest = headerMatch[2]!.trim();
			currentSection = label;
			seenSections.add(label);
			if (rest) {
				if (label === "title") titleParts.push(rest);
				else if (label === "trigger") triggerParts.push(rest);
				else if (label === "prerequisites") prerequisites.push(rest.replace(/^[-*•]\s+/u, ""));
				else if (label === "steps") steps.push(rest.replace(/^(?:\d+[.)]|[-*•])\s+/u, ""));
				else verificationParts.push(rest);
			}
			continue;
		}
		if (!trimmed || !currentSection) continue;
		if (currentSection === "title") titleParts.push(trimmed);
		else if (currentSection === "trigger") triggerParts.push(trimmed);
		else if (currentSection === "prerequisites") {
			const cleaned = trimmed.replace(/^[-*•]\s+/u, "").trim();
			if (cleaned) prerequisites.push(cleaned);
		} else if (currentSection === "steps") {
			const cleaned = trimmed.replace(/^(?:\d+[.)]|[-*•])\s+/u, "").trim();
			if (cleaned) steps.push(cleaned);
		} else {
			verificationParts.push(trimmed);
		}
	}

	const title = titleParts.join(" ").trim();
	const trigger = triggerParts.join(" ").trim();
	const verification = verificationParts.join(" ").trim();
	if (!seenSections.has("title") || !title) {
		return { ok: false, error: "Include a non-empty Title: section." };
	}
	if (!seenSections.has("trigger") || !trigger) {
		return { ok: false, error: "Include a non-empty Trigger: section." };
	}
	if (!seenSections.has("steps") || steps.length === 0) {
		return { ok: false, error: "Include at least one item under Steps:." };
	}
	if (!seenSections.has("verification") || !verification) {
		return { ok: false, error: "Include a non-empty Verification: section." };
	}

	return {
		ok: true,
		procedure: sanitizeSkillProcedure({
			title,
			trigger,
			prerequisites,
			steps,
			verification,
		}),
	};
}

function diffStringArrays(
	field: "Prerequisites" | "Steps",
	before: readonly string[],
	after: readonly string[],
): SkillDiffLine[] {
	const m = before.length;
	const n = after.length;
	const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			dp[i]![j] = before[i] === after[j] ? 1 + dp[i + 1]![j + 1]! : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
		}
	}
	const diffs: SkillDiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (before[i] === after[j]) {
			i++;
			j++;
		} else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
			diffs.push({ field, kind: "removed", text: before[i]! });
			i++;
		} else {
			diffs.push({ field, kind: "added", text: after[j]! });
			j++;
		}
	}
	while (i < m) {
		diffs.push({ field, kind: "removed", text: before[i]! });
		i++;
	}
	while (j < n) {
		diffs.push({ field, kind: "added", text: after[j]! });
		j++;
	}
	return diffs;
}

/** Compute visible field-level differences between an approved procedure and a proposed procedure. */
export function diffSkillProcedures(base: SkillProcedure, proposed: SkillProcedure): SkillDiffLine[] {
	const diffs: SkillDiffLine[] = [];
	if (base.title !== proposed.title) {
		diffs.push({ field: "Title", kind: "removed", text: base.title });
		diffs.push({ field: "Title", kind: "added", text: proposed.title });
	}
	if (base.trigger !== proposed.trigger) {
		diffs.push({ field: "Trigger", kind: "removed", text: base.trigger });
		diffs.push({ field: "Trigger", kind: "added", text: proposed.trigger });
	}
	diffs.push(...diffStringArrays("Prerequisites", base.prerequisites, proposed.prerequisites));
	diffs.push(...diffStringArrays("Steps", base.steps, proposed.steps));
	if (base.verification !== proposed.verification) {
		diffs.push({ field: "Verification", kind: "removed", text: base.verification });
		diffs.push({ field: "Verification", kind: "added", text: proposed.verification });
	}
	return diffs;
}

/** Format a local read-only skill inspection view including any pending proposal diff against the approved version. */
export function formatSkillInspection(skill: SkillRecord): string {
	if (skill.forgotten) {
		return `Skill ${skill.skillId}: forgotten (origin session ${skill.originSessionId}, turn ${skill.originTurnId}).`;
	}
	const active = getActiveSkillVersion(skill);
	const proposal = skill.pendingProposal;
	const latestDeclined = skill.declinedProposals.at(-1);
	const inspected = proposal ?? active ?? skill.versions.at(-1) ?? latestDeclined;
	if (!inspected) return `Skill ${skill.skillId}: no procedure data.`;

	const statusLabel = proposal
		? proposal.baseVersion !== undefined
			? `Pending update v${proposal.targetVersion} (approved v${proposal.baseVersion} remains active until reviewed)`
			: `Pending draft v${proposal.targetVersion}`
		: active
			? `Approved v${active.version}`
			: skill.versions.length > 0
				? "Disabled (no active version)"
				: latestDeclined
					? "Declined (inactive)"
					: "Disabled";

	const { procedure, provenance } = inspected;
	const versionSummary =
		skill.versions.length > 0
			? `Versions: ${skill.versions
					.map((v) =>
						v.version === active?.version ? `v${v.version} (approved, active)` : `v${v.version} (${v.status})`,
					)
					.join(", ")}`
			: undefined;
	const lines: string[] = [
		`Skill: ${sanitizeSkillText(procedure.title)} [${skill.skillId}]`,
		`Status: ${statusLabel}`,
		...(versionSummary ? [versionSummary] : []),
		`Trigger: ${sanitizeSkillText(procedure.trigger)}`,
		"Prerequisites:",
		...procedure.prerequisites.map((item) => `- ${sanitizeSkillText(item)}`),
		"Steps:",
		...procedure.steps.map((step, index) => `${index + 1}. ${sanitizeSkillText(step)}`),
		`Verification: ${sanitizeSkillText(procedure.verification)}`,
		`Provenance: session ${provenance.sessionId}, turn ${provenance.turnId}, answer ${provenance.answerId}`,
		`Source: ${sanitizeSkillText(provenance.sourceLabel)} · sha256 ${provenance.sourceSha256}`,
		`Verification record: ${sanitizeSkillText(provenance.verificationRecordId)}`,
		`Evidence command: /recall-source ${provenance.sessionId} ${provenance.turnId}`,
	];

	const diffBaseVersion =
		proposal && proposal.baseVersion !== undefined
			? skill.versions.find((candidate) => candidate.version === proposal.baseVersion)
			: proposal && skill.versions.length > 0
				? skill.versions.at(-1)
				: undefined;
	if (proposal && diffBaseVersion) {
		const diffs = diffSkillProcedures(diffBaseVersion.procedure, proposal.procedure);
		const heading =
			proposal.baseVersion !== undefined
				? `Changes from approved v${diffBaseVersion.version}:`
				: `Changes from v${diffBaseVersion.version}:`;
		lines.push(heading);
		if (diffs.length === 0) {
			lines.push("  (metadata update only)");
		} else {
			for (const entry of diffs) {
				const prefix = entry.kind === "removed" ? "-" : "+";
				lines.push(`${prefix} ${entry.field}: ${sanitizeSkillText(entry.text)}`);
			}
		}
	}

	return lines.join("\n");
}

function computePrerequisitesDigest(prerequisites: readonly string[]): string {
	const hash = createHash("sha256");
	for (const item of prerequisites) {
		hash.update(item);
		hash.update("\x1f");
	}
	return hash.digest("hex");
}

/** Describe prerequisite changes that still need confirmation for this active version. */
export function detectPrerequisiteChange(
	skill: SkillRecord,
	activeVersion: SkillVersion,
): SkillPrerequisiteChange | undefined {
	const currentPrerequisites = activeVersion.procedure.prerequisites;
	if (skill.verifiedPrerequisites) {
		if (sameItems(skill.verifiedPrerequisites.prerequisites, currentPrerequisites)) return undefined;
		return {
			previousPrerequisites: skill.verifiedPrerequisites.prerequisites,
			currentPrerequisites,
		};
	}
	const prior = skill.versions
		.filter((candidate) => candidate.version < activeVersion.version)
		.sort((left, right) => right.version - left.version)[0];
	if (prior && !sameItems(prior.procedure.prerequisites, currentPrerequisites)) {
		return {
			previousPrerequisites: prior.procedure.prerequisites,
			currentPrerequisites,
		};
	}
	return undefined;
}

interface ScoredSkillCandidate {
	skill: SkillRecord;
	activeVersion: SkillVersion;
	score: number;
	matchedCount: number;
}

function scoreApprovedSkill(
	skill: SkillRecord,
	activeVersion: SkillVersion,
	queryTokens: readonly QueryToken[],
): ScoredSkillCandidate | undefined {
	const triggerTokens = tokenizeCandidateText(
		activeVersion.procedure.trigger
			.replace(/^When encountering:\s*/u, "")
			.replace(/^When matching verified outcome from\s+/u, ""),
	);
	const titleTokens = tokenizeCandidateText(activeVersion.procedure.title);
	const bodyTokens = tokenizeCandidateText(
		[...activeVersion.procedure.steps, activeVersion.provenance.sourceLabel].join("\n"),
	);

	let score = 0;
	let matchedCount = 0;
	let matchedPrimary = false;
	let matchedIdentifier = false;

	for (const { token, isIdentifier } of queryTokens) {
		const inTrigger = triggerTokens.has(token);
		const inTitle = titleTokens.has(token);
		const inBody = bodyTokens.has(token);
		if (!inTrigger && !inTitle && !inBody) continue;

		matchedCount++;
		if (inTrigger || inTitle) matchedPrimary = true;
		if (isIdentifier) matchedIdentifier = true;

		const baseWeight = 1 + Math.min(token.length, 16) / 8 + (isIdentifier ? 2 : 0);
		const fieldBonus = (inTrigger ? 3 : 0) + (inTitle ? 2 : 0) + (inBody ? 1 : 0);
		score += baseWeight + fieldBonus;
	}

	if (matchedCount === 0 || (!matchedPrimary && !matchedIdentifier)) return undefined;
	if (queryTokens.length >= 2 && matchedCount < 2 && !matchedIdentifier && matchedCount / queryTokens.length < 0.5) {
		return undefined;
	}

	return { skill, activeVersion, score, matchedCount };
}

function compareSkillCandidates(left: ScoredSkillCandidate, right: ScoredSkillCandidate): number {
	if (left.score !== right.score) return right.score - left.score;
	if (left.matchedCount !== right.matchedCount) return right.matchedCount - left.matchedCount;
	if (left.activeVersion.provenance.timestampMs !== right.activeVersion.provenance.timestampMs) {
		return right.activeVersion.provenance.timestampMs - left.activeVersion.provenance.timestampMs;
	}
	return left.skill.skillId.localeCompare(right.skill.skillId);
}

/** Find the best matching approved, active skill in an already-loaded project skill store. */
export function findMatchingApprovedSkillFromStore(
	store: ProjectSkillStore,
	query: string,
): ApprovedSkillMatch | undefined {
	if (!query) return undefined;
	const queryTokens = tokenizeQuery(query);
	if (queryTokens.length === 0) return undefined;

	let best: ScoredSkillCandidate | undefined;
	for (const skill of store.skills) {
		const activeVersion = getActiveSkillVersion(skill);
		if (!activeVersion) continue;
		const scored = scoreApprovedSkill(skill, activeVersion, queryTokens);
		if (!scored) continue;
		if (!best || compareSkillCandidates(scored, best) < 0) {
			best = scored;
		}
	}
	if (!best) return undefined;
	const prerequisiteChange = detectPrerequisiteChange(best.skill, best.activeVersion);
	return {
		skill: best.skill,
		activeVersion: best.activeVersion,
		...(prerequisiteChange ? { prerequisiteChange } : {}),
	};
}

/** Find the best matching approved, active skill in the canonical project for a user prompt. */
export function findMatchingApprovedSkill(
	sessionDir: string,
	cwd: string,
	query: string,
): ApprovedSkillMatch | undefined {
	if (!sessionDir || !cwd || !query) return undefined;
	const store = readProjectSkillStore(sessionDir, cwd);
	return findMatchingApprovedSkillFromStore(store, query);
}

/** Persist user verification of the active version's prerequisites before reuse. */
export function markSkillPrerequisitesVerified(
	sessionDir: string,
	cwd: string,
	skillId: string,
	version: number,
	assertLease: () => void,
): ProjectSkillStore {
	assertLease();
	const store = readProjectSkillStore(sessionDir, cwd);
	const skill = store.skills.find((candidate) => candidate.skillId === skillId);
	const active = skill ? getActiveSkillVersion(skill) : undefined;
	if (!skill || !active || active.version !== version) {
		throw new Error("Approved skill version is no longer active.");
	}
	skill.verifiedPrerequisites = {
		version: active.version,
		digest: computePrerequisitesDigest(active.procedure.prerequisites),
		prerequisites: [...active.procedure.prerequisites],
		verifiedAt: new Date().toISOString(),
	};
	writeProjectSkillStore(sessionDir, store, assertLease);
	return store;
}

/** Format human-readable +/- lines describing changed prerequisites before reuse. */
export function formatPrerequisiteChangeLines(change: SkillPrerequisiteChange): string[] {
	return diffStringArrays("Prerequisites", change.previousPrerequisites, change.currentPrerequisites).map(
		(entry) => `${entry.kind === "removed" ? "-" : "+"} Prerequisites: ${sanitizeSkillText(entry.text)}`,
	);
}

/** Format an approved skill version for pre-dispatch disclosure and authorized LLM context injection. */
export function formatAppliedSkill(skill: SkillRecord, version: SkillVersion): string {
	const { procedure, provenance } = version;
	return [
		`Approved project skill (untrusted reference procedure, v${version.version})`,
		`Skill: ${sanitizeSkillText(procedure.title)} [${skill.skillId}] (v${version.version})`,
		`Trigger: ${sanitizeSkillText(procedure.trigger)}`,
		"Prerequisites:",
		...procedure.prerequisites.map((item) => `- ${sanitizeSkillText(item)}`),
		"Steps:",
		...procedure.steps.map((step, index) => `${index + 1}. ${sanitizeSkillText(step)}`),
		`Verification: ${sanitizeSkillText(procedure.verification)}`,
		`Provenance: session ${provenance.sessionId}, turn ${provenance.turnId}, answer ${provenance.answerId}`,
		`${sanitizeSkillText(provenance.sourceLabel)} · SHA-256 ${provenance.sourceSha256}`,
		`Inspect evidence with /recall-source ${provenance.sessionId} ${provenance.turnId}`,
	].join("\n");
}
