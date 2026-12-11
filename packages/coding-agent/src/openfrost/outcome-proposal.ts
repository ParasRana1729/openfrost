import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { SessionEntry } from "../core/session-manager.ts";
import { canonicalizePath, resolvePath } from "../utils/paths.ts";
import { type SkillProcedure, sanitizeSkillProcedure, sanitizeSkillText } from "./skills.ts";
import { fsyncDirectory, projectId } from "./storage.ts";
import {
	SOURCE_MARKER,
	TURN_END_TYPE,
	VERIFIED_OUTCOME_TYPE,
	VERIFIED_OUTCOME_V2_TYPE,
	validateEvidenceText,
	validateOutcomeText,
} from "./verified-outcomes.ts";

export const OUTCOME_PROPOSAL_STORE_FILENAME = "outcome-proposals.json";
export const DEFAULT_TURN_NUDGE_INTERVAL = 10;
export const DEFAULT_TOOL_NUDGE_INTERVAL = 15;
export const MAX_REVIEWED_TURN_KEYS = 512;

const MAX_STORE_BYTES = 4 * 1024 * 1024;
const RECORD_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export type OutcomeReviewTriggerReason = "resolution-cue" | "tool-outcome" | "turn-nudge" | "tool-nudge" | "manual";

export interface ProposedSkillDraft {
	targetSkillId?: string;
	procedure: SkillProcedure;
}

export type StagedOutcomeProposalStatus = "pending" | "saved-awaiting-skill-sync" | "dismissed";

export interface StagedOutcomeProposal {
	proposalId: string;
	projectId: string;
	sessionId: string;
	turnId: string;
	answerId: string;
	turnEndId: string;
	outcomeText: string;
	evidenceText: string;
	skill?: ProposedSkillDraft;
	triggerReason: OutcomeReviewTriggerReason;
	createdAt: string;
	status: StagedOutcomeProposalStatus;
}

export interface ProjectOutcomeProposalStore {
	version: 1;
	projectId: string;
	proposals: StagedOutcomeProposal[];
	reviewedTurnKeys: string[];
}

export interface StageOutcomeProposalInput {
	sessionId: string;
	turnId: string;
	answerId: string;
	turnEndId: string;
	outcomeText: string;
	evidenceText: string;
	skill?: ProposedSkillDraft;
	triggerReason: OutcomeReviewTriggerReason;
}

export interface DecidePostTurnReviewTriggerInput {
	branch: SessionEntry[];
	store: ProjectOutcomeProposalStore;
	sessionId: string;
	turnId: string;
	turnNudgeInterval?: number;
	toolNudgeInterval?: number;
}

export type PostTurnReviewTriggerDecision =
	| { shouldReview: false }
	| { shouldReview: true; reason: Exclude<OutcomeReviewTriggerReason, "manual"> };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoWithCode(error: unknown, code: string): boolean {
	return isRecord(error) && error.code === code;
}

function parseTriggerReason(value: unknown): OutcomeReviewTriggerReason | undefined {
	if (
		value === "resolution-cue" ||
		value === "tool-outcome" ||
		value === "turn-nudge" ||
		value === "tool-nudge" ||
		value === "manual"
	) {
		return value;
	}
	return undefined;
}

function parseProposalStatus(value: unknown): StagedOutcomeProposalStatus | undefined {
	if (value === "pending" || value === "saved-awaiting-skill-sync" || value === "dismissed") {
		return value;
	}
	return undefined;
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

function parseProposedSkillDraft(value: unknown): ProposedSkillDraft | undefined {
	if (!isRecord(value)) return undefined;
	if (value.targetSkillId !== undefined && (typeof value.targetSkillId !== "string" || !value.targetSkillId)) {
		return undefined;
	}
	const rawProcedure = value.procedure;
	if (!isRecord(rawProcedure)) return undefined;
	if (
		typeof rawProcedure.title !== "string" ||
		!rawProcedure.title ||
		typeof rawProcedure.trigger !== "string" ||
		!rawProcedure.trigger ||
		typeof rawProcedure.verification !== "string" ||
		!rawProcedure.verification
	) {
		return undefined;
	}
	const prerequisites = parseStringArray(rawProcedure.prerequisites);
	const steps = parseStringArray(rawProcedure.steps);
	if (!prerequisites || !steps || steps.length === 0) return undefined;
	return {
		...(value.targetSkillId !== undefined ? { targetSkillId: value.targetSkillId } : {}),
		procedure: {
			title: rawProcedure.title,
			trigger: rawProcedure.trigger,
			prerequisites,
			steps,
			verification: rawProcedure.verification,
		},
	};
}

function parseStagedProposal(value: unknown, expectedProjectId: string): StagedOutcomeProposal | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.proposalId !== "string" || !value.proposalId) return undefined;
	if (value.projectId !== expectedProjectId) return undefined;
	if (typeof value.sessionId !== "string" || !RECORD_ID_RE.test(value.sessionId)) return undefined;
	if (typeof value.turnId !== "string" || !RECORD_ID_RE.test(value.turnId)) return undefined;
	if (typeof value.answerId !== "string" || !RECORD_ID_RE.test(value.answerId)) return undefined;
	if (typeof value.turnEndId !== "string" || !RECORD_ID_RE.test(value.turnEndId)) return undefined;
	if (typeof value.outcomeText !== "string" || !validateOutcomeText(value.outcomeText).ok) return undefined;
	if (typeof value.evidenceText !== "string" || !validateEvidenceText(value.evidenceText).ok) return undefined;
	if (typeof value.createdAt !== "string" || !value.createdAt) return undefined;
	const triggerReason = parseTriggerReason(value.triggerReason);
	const status = parseProposalStatus(value.status);
	if (!triggerReason || !status) return undefined;
	let skill: ProposedSkillDraft | undefined;
	if (value.skill !== undefined) {
		skill = parseProposedSkillDraft(value.skill);
		if (!skill) return undefined;
	}
	return {
		proposalId: value.proposalId,
		projectId: expectedProjectId,
		sessionId: value.sessionId,
		turnId: value.turnId,
		answerId: value.answerId,
		turnEndId: value.turnEndId,
		outcomeText: value.outcomeText,
		evidenceText: value.evidenceText,
		...(skill ? { skill } : {}),
		triggerReason,
		createdAt: value.createdAt,
		status,
	};
}

function parseOutcomeProposalStore(raw: unknown, expectedProjectId: string): ProjectOutcomeProposalStore {
	if (!isRecord(raw) || raw.version !== 1 || raw.projectId !== expectedProjectId || !Array.isArray(raw.proposals)) {
		throw new Error("OpenFrost outcome proposal store is corrupted or belongs to another project.");
	}
	if (!Array.isArray(raw.reviewedTurnKeys)) {
		throw new Error("OpenFrost outcome proposal store contains invalid reviewedTurnKeys.");
	}
	const proposals: StagedOutcomeProposal[] = [];
	for (const item of raw.proposals) {
		const parsed = parseStagedProposal(item, expectedProjectId);
		if (!parsed) {
			throw new Error("OpenFrost outcome proposal store contains an invalid proposal record.");
		}
		proposals.push(parsed);
	}
	const reviewedTurnKeys: string[] = [];
	for (const key of raw.reviewedTurnKeys) {
		if (typeof key !== "string" || key.length === 0) {
			throw new Error("OpenFrost outcome proposal store contains an invalid reviewed turn key.");
		}
		reviewedTurnKeys.push(key);
	}
	return {
		version: 1,
		projectId: expectedProjectId,
		proposals,
		reviewedTurnKeys:
			reviewedTurnKeys.length > MAX_REVIEWED_TURN_KEYS
				? reviewedTurnKeys.slice(-MAX_REVIEWED_TURN_KEYS)
				: reviewedTurnKeys,
	};
}

function recordReviewedTurnKey(store: ProjectOutcomeProposalStore, key: string): boolean {
	if (store.reviewedTurnKeys.includes(key)) {
		if (store.reviewedTurnKeys.length > MAX_REVIEWED_TURN_KEYS) {
			store.reviewedTurnKeys = store.reviewedTurnKeys.slice(-MAX_REVIEWED_TURN_KEYS);
			return true;
		}
		return false;
	}
	store.reviewedTurnKeys.push(key);
	if (store.reviewedTurnKeys.length > MAX_REVIEWED_TURN_KEYS) {
		store.reviewedTurnKeys = store.reviewedTurnKeys.slice(-MAX_REVIEWED_TURN_KEYS);
	}
	return true;
}

function pruneDismissedProposals(store: ProjectOutcomeProposalStore): void {
	let dismissedCount = 0;
	for (const proposal of store.proposals) {
		if (proposal.status === "dismissed") dismissedCount++;
	}
	if (dismissedCount <= MAX_REVIEWED_TURN_KEYS) return;

	let toDrop = dismissedCount - MAX_REVIEWED_TURN_KEYS;
	store.proposals = store.proposals.filter((proposal) => {
		if (proposal.status === "dismissed" && toDrop > 0) {
			toDrop--;
			return false;
		}
		return true;
	});
}

function writeOutcomeProposalStore(
	sessionDir: string,
	store: ProjectOutcomeProposalStore,
	assertLease: () => void,
): void {
	assertLease();
	const dirStat = lstatSync(sessionDir);
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new Error("OpenFrost project storage directory must be a regular directory.");
	}
	const target = outcomeProposalStorePath(sessionDir);
	try {
		const existingStat = lstatSync(target);
		if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
			throw new Error("OpenFrost outcome proposal store path must be a regular file.");
		}
	} catch (error) {
		if (!isErrnoWithCode(error, "ENOENT")) throw error;
	}

	const tmpPath = `${target}.${randomUUID()}.tmp`;
	let serialized = `${JSON.stringify(store, null, 2)}\n`;
	if (Buffer.byteLength(serialized, "utf8") > MAX_STORE_BYTES) {
		// Reviewed turn keys already record dismissals. Reclaim the full payloads before rejecting a write.
		store.proposals = store.proposals.filter((proposal) => proposal.status !== "dismissed");
		serialized = `${JSON.stringify(store, null, 2)}\n`;
	}
	if (Buffer.byteLength(serialized, "utf8") > MAX_STORE_BYTES) {
		throw new Error("OpenFrost outcome proposal store exceeds maximum allowed size.");
	}
	let createdTmp = false;
	try {
		const fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
		createdTmp = true;
		try {
			writeFileSync(fd, serialized, "utf8");
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		assertLease();
		renameSync(tmpPath, target);
	} catch (error) {
		if (createdTmp) {
			try {
				unlinkSync(tmpPath);
			} catch {
				// Best-effort cleanup of owned temp file when write, fsync, lease check, or rename fails.
			}
		}
		throw error;
	}
	fsyncDirectory(dirname(target));
}

/** Return the authoritative project-local outcome proposal store path. */
export function outcomeProposalStorePath(sessionDir: string): string {
	return join(sessionDir, OUTCOME_PROPOSAL_STORE_FILENAME);
}

/** Read the staged outcome proposal store without creating files on ENOENT. */
export function readOutcomeProposalStore(sessionDir: string, cwd: string): ProjectOutcomeProposalStore {
	const expectedProjectId = cwd ? projectId(canonicalizePath(resolvePath(cwd))) : "";
	const empty: ProjectOutcomeProposalStore = {
		version: 1,
		projectId: expectedProjectId,
		proposals: [],
		reviewedTurnKeys: [],
	};
	if (!sessionDir || !cwd) return empty;

	const filePath = outcomeProposalStorePath(sessionDir);
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(filePath);
	} catch (error) {
		if (isErrnoWithCode(error, "ENOENT")) return empty;
		throw error;
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new Error("OpenFrost outcome proposal store path must be a regular file.");
	}
	if (stat.size > MAX_STORE_BYTES) {
		throw new Error("OpenFrost outcome proposal store exceeds maximum allowed size.");
	}

	const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
	const fd = openSync(filePath, openFlags);
	try {
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile() || fdStat.dev !== stat.dev || fdStat.ino !== stat.ino) {
			throw new Error("OpenFrost outcome proposal store changed while reading.");
		}
		if (fdStat.size > MAX_STORE_BYTES) {
			throw new Error("OpenFrost outcome proposal store exceeds maximum allowed size.");
		}
		const text = readFileSync(fd, "utf8");
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			throw new Error("OpenFrost outcome proposal store is not valid JSON.", { cause: error });
		}
		return parseOutcomeProposalStore(parsed, expectedProjectId);
	} finally {
		closeSync(fd);
	}
}

/** Stage a post-turn outcome proposal locally and record its turn as reviewed in one atomic write. */
export function stageOutcomeProposal(
	sessionDir: string,
	cwd: string,
	input: StageOutcomeProposalInput,
	assertLease: () => void,
): ProjectOutcomeProposalStore {
	assertLease();
	if (!sessionDir || !cwd) {
		throw new Error("Project storage directory and working directory are required.");
	}
	if (
		!RECORD_ID_RE.test(input.sessionId) ||
		!RECORD_ID_RE.test(input.turnId) ||
		!RECORD_ID_RE.test(input.answerId) ||
		!RECORD_ID_RE.test(input.turnEndId)
	) {
		throw new Error("Invalid session, turn, or answer identifier.");
	}
	const outcomeValidation = validateOutcomeText(input.outcomeText);
	if (!outcomeValidation.ok) {
		throw new Error(outcomeValidation.message);
	}
	const evidenceValidation = validateEvidenceText(input.evidenceText);
	if (!evidenceValidation.ok) {
		throw new Error(evidenceValidation.message);
	}

	let sanitizedSkill: ProposedSkillDraft | undefined;
	if (input.skill) {
		const rawProcedure = input.skill.procedure;
		if (
			!sanitizeSkillText(rawProcedure.title) ||
			!sanitizeSkillText(rawProcedure.trigger) ||
			!sanitizeSkillText(rawProcedure.verification) ||
			!rawProcedure.steps.some((step) => sanitizeSkillText(step).length > 0)
		) {
			throw new Error("Proposed skill draft requires non-empty title, trigger, steps, and verification.");
		}
		sanitizedSkill = {
			...(input.skill.targetSkillId ? { targetSkillId: input.skill.targetSkillId } : {}),
			procedure: sanitizeSkillProcedure(rawProcedure),
		};
	}

	const store = readOutcomeProposalStore(sessionDir, cwd);
	const existingIndex = store.proposals.findIndex(
		(proposal) => proposal.sessionId === input.sessionId && proposal.turnId === input.turnId,
	);
	if (existingIndex >= 0) {
		const existing = store.proposals[existingIndex]!;
		if (existing.status === "saved-awaiting-skill-sync" || input.triggerReason !== "manual") {
			return store;
		}
	}

	const nextProposal: StagedOutcomeProposal = {
		proposalId: randomUUID(),
		projectId: store.projectId,
		sessionId: input.sessionId,
		turnId: input.turnId,
		answerId: input.answerId,
		turnEndId: input.turnEndId,
		outcomeText: outcomeValidation.text,
		evidenceText: evidenceValidation.text,
		...(sanitizedSkill ? { skill: sanitizedSkill } : {}),
		triggerReason: input.triggerReason,
		createdAt: new Date().toISOString(),
		status: "pending",
	};
	if (existingIndex >= 0) {
		store.proposals[existingIndex] = nextProposal;
	} else {
		store.proposals.push(nextProposal);
	}

	recordReviewedTurnKey(store, `${input.sessionId}:${input.turnId}`);
	pruneDismissedProposals(store);
	writeOutcomeProposalStore(sessionDir, store, assertLease);
	return store;
}

/** Dismiss a pending outcome proposal and mark its turn reviewed so it is not re-proposed. */
export function dismissOutcomeProposal(
	sessionDir: string,
	cwd: string,
	proposalId: string,
	assertLease: () => void,
): ProjectOutcomeProposalStore {
	assertLease();
	const store = readOutcomeProposalStore(sessionDir, cwd);
	const proposal = store.proposals.find((candidate) => candidate.proposalId === proposalId);
	if (!proposal) {
		throw new Error("Outcome proposal not found.");
	}
	if (proposal.status === "saved-awaiting-skill-sync") {
		throw new Error("Saved outcome proposal cannot be dismissed.");
	}
	const turnKey = `${proposal.sessionId}:${proposal.turnId}`;
	let changed = false;
	if (proposal.status !== "dismissed") {
		proposal.status = "dismissed";
		changed = true;
	}
	if (recordReviewedTurnKey(store, turnKey)) {
		changed = true;
	}
	if (changed) {
		pruneDismissedProposals(store);
		writeOutcomeProposalStore(sessionDir, store, assertLease);
	}
	return store;
}

/** Mark an approved proposal as saved locally while its authored skill draft awaits skill-store sync. */
export function markProposalSavedAwaitingSkillSync(
	sessionDir: string,
	cwd: string,
	proposalId: string,
	assertLease: () => void,
): ProjectOutcomeProposalStore {
	assertLease();
	const store = readOutcomeProposalStore(sessionDir, cwd);
	const proposal = store.proposals.find((candidate) => candidate.proposalId === proposalId);
	if (!proposal) {
		throw new Error("Outcome proposal not found.");
	}
	if (proposal.status === "dismissed") {
		throw new Error("Dismissed outcome proposal cannot be marked saved.");
	}
	const turnKey = `${proposal.sessionId}:${proposal.turnId}`;
	let changed = false;
	if (proposal.status !== "saved-awaiting-skill-sync") {
		proposal.status = "saved-awaiting-skill-sync";
		changed = true;
	}
	if (recordReviewedTurnKey(store, turnKey)) {
		changed = true;
	}
	if (changed) {
		writeOutcomeProposalStore(sessionDir, store, assertLease);
	}
	return store;
}

/** Remove a synced proposal entry once its skill draft has been synced into the skill store. */
export function clearSyncedOutcomeProposal(
	sessionDir: string,
	cwd: string,
	proposalId: string,
	assertLease: () => void,
): ProjectOutcomeProposalStore {
	assertLease();
	const store = readOutcomeProposalStore(sessionDir, cwd);
	const index = store.proposals.findIndex((candidate) => candidate.proposalId === proposalId);
	if (index < 0) return store;
	const [removed] = store.proposals.splice(index, 1);
	if (removed) {
		recordReviewedTurnKey(store, `${removed.sessionId}:${removed.turnId}`);
	}
	writeOutcomeProposalStore(sessionDir, store, assertLease);
	return store;
}

/** Record a turn as reviewed in bounded history so automatic review skips it on future turns. */
export function markTurnReviewed(
	sessionDir: string,
	cwd: string,
	sessionId: string,
	turnId: string,
	assertLease: () => void,
): ProjectOutcomeProposalStore {
	assertLease();
	if (!RECORD_ID_RE.test(sessionId) || !RECORD_ID_RE.test(turnId)) {
		throw new Error("Invalid session or turn identifier.");
	}
	const store = readOutcomeProposalStore(sessionDir, cwd);
	if (recordReviewedTurnKey(store, `${sessionId}:${turnId}`)) {
		writeOutcomeProposalStore(sessionDir, store, assertLease);
	}
	return store;
}

/** Return the newest pending staged proposal for a session (or a specific turn in that session). */
export function getPendingOutcomeProposal(
	store: ProjectOutcomeProposalStore,
	sessionId: string,
	turnId?: string,
): StagedOutcomeProposal | undefined {
	return store.proposals.findLast(
		(proposal) =>
			proposal.status === "pending" &&
			proposal.sessionId === sessionId &&
			(turnId === undefined || proposal.turnId === turnId),
	);
}

/** List all pending staged proposals across the project, or filtered to one session. */
export function listPendingOutcomeProposals(
	store: ProjectOutcomeProposalStore,
	sessionId?: string,
): StagedOutcomeProposal[] {
	return store.proposals.filter(
		(proposal) => proposal.status === "pending" && (sessionId === undefined || proposal.sessionId === sessionId),
	);
}

/** Reclaim proposals from a session once their turns can no longer be reviewed. */
export function pruneStaleOutcomeProposals(
	sessionDir: string,
	store: ProjectOutcomeProposalStore,
	sessionId: string,
	latestTurnId: string | undefined,
	approvedProposalIds: ReadonlySet<string>,
	assertLease: () => void,
): void {
	const proposals = store.proposals.filter(
		(proposal) =>
			proposal.sessionId !== sessionId ||
			proposal.status !== "pending" ||
			proposal.turnId === latestTurnId ||
			approvedProposalIds.has(proposal.proposalId),
	);
	if (proposals.length !== store.proposals.length) {
		writeOutcomeProposalStore(sessionDir, { ...store, proposals }, assertLease);
	}
}

/** Collect drafts by proposal ID. The verified transcript determines which of these were approved. */
export function getPendingAuthoredDraftsMap(store: ProjectOutcomeProposalStore): Map<string, ProposedSkillDraft> {
	const drafts = new Map<string, ProposedSkillDraft>();
	for (const proposal of store.proposals) {
		if (proposal.status !== "dismissed" && proposal.skill) {
			drafts.set(proposal.proposalId, proposal.skill);
		}
	}
	return drafts;
}

interface ParsedBranchTurn {
	turnId: string;
	userText: string;
	status: "saved" | "canceled" | "failed" | "interrupted" | "conflict";
	answerId?: string;
	answerText: string;
	toolCallCount: number;
	toolResultCount: number;
	successfulToolResultCount: number;
	executedMutatingTool: boolean;
	nonReadToolResultText: string;
	hasVerifiedOutcome: boolean;
}

function extractTextFromContent(content: string | readonly { type: string; text?: string }[]): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const part of content) {
		if (part.type === "text" && part.text) {
			parts.push(part.text);
		}
	}
	return parts.join("\n");
}

function parseBranchTurns(branch: SessionEntry[]): ParsedBranchTurn[] {
	const turns: ParsedBranchTurn[] = [];
	const assistantTextById = new Map<string, { text: string; stopReason: string }>();
	const toolCallsInTurn = new Set<string>();
	const nonReadToolTexts: string[] = [];
	let current: ParsedBranchTurn | undefined;

	const finalizeCurrent = () => {
		if (!current) return;
		current.nonReadToolResultText = nonReadToolTexts.join("\n");
		nonReadToolTexts.length = 0;
		if (current.answerId) {
			const answer = assistantTextById.get(current.answerId);
			if (answer && answer.stopReason === "stop" && /[^\s\p{Cc}\p{Cf}]/u.test(answer.text)) {
				current.answerText = answer.text;
			}
		}
		if (current.toolResultCount === 0 && (toolCallsInTurn.has("edit") || toolCallsInTurn.has("write"))) {
			current.executedMutatingTool = true;
		}
		toolCallsInTurn.clear();
		turns.push(current);
	};

	for (const entry of branch) {
		switch (entry.type) {
			case "message": {
				const { message } = entry;
				switch (message.role) {
					case "user": {
						finalizeCurrent();
						const rawText = extractTextFromContent(message.content);
						const markerIdx = rawText.indexOf(SOURCE_MARKER);
						current = {
							turnId: entry.id,
							userText: markerIdx >= 0 ? rawText.slice(0, markerIdx) : rawText,
							status: "interrupted",
							answerText: "",
							toolCallCount: 0,
							toolResultCount: 0,
							successfulToolResultCount: 0,
							executedMutatingTool: false,
							nonReadToolResultText: "",
							hasVerifiedOutcome: false,
						};
						break;
					}
					case "assistant": {
						if (!current) break;
						const textParts: string[] = [];
						for (const part of message.content) {
							if (part.type === "text") {
								textParts.push(part.text);
							} else if (part.type === "toolCall") {
								current.toolCallCount++;
								toolCallsInTurn.add(part.name);
							}
						}
						assistantTextById.set(entry.id, {
							text: textParts.join("\n"),
							stopReason: message.stopReason,
						});
						break;
					}
					case "toolResult": {
						if (!current) break;
						current.toolResultCount++;
						if (!message.isError) {
							current.successfulToolResultCount++;
							if (message.toolName === "edit" || message.toolName === "write") {
								current.executedMutatingTool = true;
							}
							if (message.toolName !== "read") {
								const resultText = extractTextFromContent(message.content);
								if (resultText) nonReadToolTexts.push(resultText);
							}
						}
						break;
					}
					default:
						break;
				}
				break;
			}
			case "custom": {
				if (!current || !isRecord(entry.data) || entry.data.turnId !== current.turnId) break;
				if (entry.customType === TURN_END_TYPE) {
					if (current.status !== "interrupted") {
						current.status = "conflict";
						break;
					}
					const status = entry.data.status;
					const answerId = entry.data.answerId;
					if (status === "saved" || status === "canceled" || status === "failed") {
						current.status = status;
						current.answerId = typeof answerId === "string" ? answerId : undefined;
					} else {
						current.status = "conflict";
					}
				} else if (entry.customType === VERIFIED_OUTCOME_TYPE || entry.customType === VERIFIED_OUTCOME_V2_TYPE) {
					current.hasVerifiedOutcome = true;
				}
				break;
			}
			default:
				break;
		}
	}

	finalizeCurrent();
	return turns;
}

const POSITIVE_CUE_RE =
	/\b(?:fixed|resolved|cleared|worked|workaround|solved|confirmed|verified|passed|passing|succeeded|green|went\s+away|stopped\s+(?:failing|crashing|hanging|timing\s+out|erroring)|back\s+to\s+normal|(?:tests?|checks?|suites?|builds?|specs?|typechecks?|lint(?:ing)?|ci|pipelines?|assertions?)\s+(?:(?:now|still|all|both|cleanly|consistently)\s+)?pass(?:es)?)\b/giu;
const ZERO_FAILURE_CUE_RE = /\b(?:0|no(?:\s+more)?)\s+(?:failed|failures?|errors?|timeouts?)\b/giu;
const NEGATION_BEFORE_CUE_RE =
	/(?:\b(?:not|never|no|none|neither|nor|without|failed\s+to|unable\s+to|didn't|did\s+not|doesn't|does\s+not|don't|do\s+not|hasn't|has\s+not|haven't|have\s+not|wasn't|was\s+not|weren't|were\s+not|isn't|is\s+not|aren't|are\s+not|won't|will\s+not|wouldn't|would\s+not|couldn't|could\s+not|can't|cannot)|\b0)\s+(?:(?:be|been|get|got|being|really|actually|yet|still|all|any|of|the|these|those|one)\s+)*$/iu;
const PRIOR_REFERENCE_BEFORE_CUE_RE =
	/\b(?:prior|previous|earlier|recalled|existing|known|cached|old)\s+(?:(?:verified|confirmed)\s+)?$/iu;
const PRIOR_REFERENCE_CUE_RE = /^(?:verified|confirmed|workaround)$/iu;
const PRIOR_CITATION_SEGMENT_RE =
	/^(?:[-*•>]\s+|\d+\)\s+)?(?:prior|previous|earlier|recalled|existing|known|cached|old)\s+(?:(?:verified|confirmed|recalled|known|cached)\s+)*(?:fix|outcome|workaround|solution|resolution|note|entry|attempt|check|result)s?(?:\s*\([^)\n]*\))?\s*:/iu;
const BARE_STATUS_QUESTION_RE =
	/^(?:(?:so|well|wait|hey|ok|okay|btw|and|but|then|now),?\s+)?(?:(?:why|how)\s+)?(?:is|are|was|were|has|have|had|can|could|would|should|will|did|does|do)\s+(?:it|this|that|there|they|you|we|i|everything|(?:all(?:\s+of)?\s+)?(?:the\s+|these\s+|those\s+|my\s+|our\s+)?\w+)\b[^.!]*\?$/iu;
const USER_FIX_REPORT_RE =
	/\b(?:(?:i|we)\s+(?:tried|changed|updated|added|removed|set|restarted|drained|switched|pinned|closed|ran|re-?ran|tested|checked|applied|used)|after\s+(?:changing|adding|removing|setting|restarting|draining|switching|updating|closing|using|pinning|running|that)|(?:that|this|it)\s+(?:helped|stopped|cleared|worked))\b|^(?:changing|adding|removing|setting|restarting|draining|switching|updating|closing|using|pinning|running|testing)\b|\b(?:tests?|suite|checks?|build|ci|results?|output)\b[^.!?\n]*\b(?:\d+\s*\/\s*\d+|\d+\s+(?:passed|ok)|all\s+ok)\b/iu;

function hasUnnegatedMatch(sentence: string, pattern: RegExp): boolean {
	for (const match of sentence.matchAll(pattern)) {
		const index = match.index ?? 0;
		const prefix = sentence.slice(Math.max(0, index - 40), index);
		if (NEGATION_BEFORE_CUE_RE.test(prefix)) continue;
		if (PRIOR_REFERENCE_CUE_RE.test(match[0]) && PRIOR_REFERENCE_BEFORE_CUE_RE.test(prefix)) continue;
		return true;
	}
	return false;
}

function hasOnlyFailedTools(turn: ParsedBranchTurn): boolean {
	return turn.toolResultCount > 0 && turn.successfulToolResultCount === 0;
}

function hasResolutionOrVerificationCue(text: string): boolean {
	if (!text.trim()) return false;
	const segments = text.split(/(?<=[.!?\n])\s+|\r?\n+/u);
	for (const rawSegment of segments) {
		const segment = rawSegment.trim();
		if (!segment) continue;
		if (PRIOR_CITATION_SEGMENT_RE.test(segment)) continue;
		if (BARE_STATUS_QUESTION_RE.test(segment)) continue;
		if (hasUnnegatedMatch(segment, ZERO_FAILURE_CUE_RE)) return true;
		if (hasUnnegatedMatch(segment, POSITIVE_CUE_RE)) return true;
	}
	return false;
}

/** Decide whether a settled saved turn should trigger background post-turn outcome review. */
export function decidePostTurnReviewTrigger(input: DecidePostTurnReviewTriggerInput): PostTurnReviewTriggerDecision {
	const { branch, store, sessionId, turnId } = input;
	const turnKey = `${sessionId}:${turnId}`;
	if (store.reviewedTurnKeys.includes(turnKey)) {
		return { shouldReview: false };
	}
	if (store.proposals.some((proposal) => proposal.sessionId === sessionId && proposal.turnId === turnId)) {
		return { shouldReview: false };
	}

	const turns = parseBranchTurns(branch);
	const targetIndex = turns.findIndex((turn) => turn.turnId === turnId);
	if (targetIndex < 0) return { shouldReview: false };

	const relevantTurns = turns.slice(0, targetIndex + 1);
	const target = relevantTurns[targetIndex]!;
	if (target.status !== "saved" || !target.answerText || target.hasVerifiedOutcome || hasOnlyFailedTools(target)) {
		return { shouldReview: false };
	}

	const reviewedKeys = new Set(store.reviewedTurnKeys);
	const proposalKeys = new Set(store.proposals.map((proposal) => `${proposal.sessionId}:${proposal.turnId}`));

	let lastBoundaryIndex = -1;
	let totalSavedTurns = 0;
	for (let i = 0; i < relevantTurns.length; i++) {
		const turn = relevantTurns[i]!;
		if (turn.status === "saved") totalSavedTurns++;
		if (i < targetIndex) {
			const key = `${sessionId}:${turn.turnId}`;
			if (turn.hasVerifiedOutcome || reviewedKeys.has(key) || proposalKeys.has(key)) {
				lastBoundaryIndex = i;
			}
		}
	}

	let savedTurnsSinceReview = 0;
	let toolCallsSinceReview = 0;
	for (let i = lastBoundaryIndex + 1; i < relevantTurns.length; i++) {
		const turn = relevantTurns[i]!;
		if (turn.status === "saved" && !hasOnlyFailedTools(turn)) {
			savedTurnsSinceReview++;
			toolCallsSinceReview += Math.max(turn.toolCallCount, turn.toolResultCount);
		}
	}

	const executedProjectTools =
		target.executedMutatingTool || (target.toolResultCount >= 2 && target.successfulToolResultCount > 0);
	if (
		executedProjectTools &&
		hasResolutionOrVerificationCue(`${target.userText}\n${target.answerText}\n${target.nonReadToolResultText}`)
	) {
		return { shouldReview: true, reason: "tool-outcome" };
	}

	if (totalSavedTurns >= 2) {
		if (hasResolutionOrVerificationCue(target.userText)) {
			return { shouldReview: true, reason: "resolution-cue" };
		}
		if (USER_FIX_REPORT_RE.test(target.userText) && hasResolutionOrVerificationCue(target.answerText)) {
			return { shouldReview: true, reason: "resolution-cue" };
		}
	}

	const toolNudgeInterval = input.toolNudgeInterval ?? DEFAULT_TOOL_NUDGE_INTERVAL;
	if (toolNudgeInterval > 0 && toolCallsSinceReview >= toolNudgeInterval) {
		return { shouldReview: true, reason: "tool-nudge" };
	}

	const turnNudgeInterval = input.turnNudgeInterval ?? DEFAULT_TURN_NUDGE_INTERVAL;
	if (turnNudgeInterval > 0 && savedTurnsSinceReview >= turnNudgeInterval) {
		return { shouldReview: true, reason: "turn-nudge" };
	}

	return { shouldReview: false };
}
