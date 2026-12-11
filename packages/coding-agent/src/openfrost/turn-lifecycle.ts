import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ContextEventResult,
} from "../core/extensions/types.ts";
import type { ProjectedSessionEntry, SessionEntry, SessionManager } from "../core/session-manager.ts";
import { SOURCE_MARKER, TURN_END_TYPE, TURN_START_TYPE, type VerifiedOutcomeV2Data } from "./verified-outcomes.ts";

export const RECALLED_OUTCOME_TYPE = "openfrost.recalled-outcome.v1";
export const APPLIED_SKILL_TYPE = "openfrost.applied-skill.v1";
export const LOCAL_RECALL_NOTICE = "A prior outcome was recalled from local project history.";
export const LOCAL_SKILL_NOTICE = "An approved project skill was applied locally.";
export const CONSENT_REQUIRED_MESSAGE =
	"Evidence sharing was blocked. Retry to approve the current provider or start a new session.";
export const STORAGE_FAILED_MESSAGE = "Storage failed. Check disk space and reopen this session.";
export const LEASE_LOST_MESSAGE = "Project access was lost. Reopen OpenFrost before continuing.";

type LearnedEvidenceType = typeof RECALLED_OUTCOME_TYPE | typeof APPLIED_SKILL_TYPE;
type CanReplayEvidence = (type: LearnedEvidenceType, details: string) => boolean;

export type TurnStartRecord = {
	turnId: string;
	provider: string;
	model: string;
	// Earlier previews stored the selected snapshot here on the recipient's approved turn.
	source?: { label: string; text: string; sha256: string };
	recipient?: string;
	approvedSourceTurns?: string[];
};

export type TurnEndStatus = "saved" | "canceled" | "failed";

export type TurnEndRecord = {
	turnId: string;
	status: TurnEndStatus;
	answerId?: string;
};

export type TurnPreparation = {
	recipient: string;
	previousTurnId: string | undefined;
	history: string[];
	newlyApproved: string[];
	alreadyRecalled: (details: string) => boolean;
	alreadyAppliedSkill: (details: string) => boolean;
};

export type InputGateResult = { kind: "ready" } | { kind: "blocked"; reason: "storage-failed" | "busy" };

export type VerifyGateResult = { kind: "ready" } | { kind: "blocked"; reason: "storage-failed" | "busy" | "verifying" };

export type DispatchCheckResult = { kind: "started"; turnId: string } | { kind: "already-started"; turnId: string };

export type SettlementResult =
	| { kind: "skipped-storage-failed" }
	| { kind: "save-failed" }
	| { kind: "settled"; status: TurnEndStatus; turnId: string | undefined; restoreDraft: string | undefined };

type PreparedTurn = TurnPreparation & {
	recall?: string;
	skill?: string;
	draft: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTurnStartApproval(
	data: unknown,
): { turnId?: string; recipient: string; hasSource: boolean; approvedSourceTurns: string[] } | undefined {
	if (!isRecord(data) || typeof data.recipient !== "string" || !data.recipient) return undefined;
	const turnId = typeof data.turnId === "string" ? data.turnId : undefined;
	const hasSource = isRecord(data.source);
	const approvedSourceTurns = Array.isArray(data.approvedSourceTurns)
		? data.approvedSourceTurns.filter((id): id is string => typeof id === "string")
		: [];
	return { turnId, recipient: data.recipient, hasSource, approvedSourceTurns };
}

function parseTurnEnd(data: unknown): TurnEndRecord | undefined {
	if (!isRecord(data) || typeof data.turnId !== "string") return undefined;
	if (data.status !== "saved" && data.status !== "canceled" && data.status !== "failed") return undefined;
	if (data.answerId !== undefined && typeof data.answerId !== "string") return undefined;
	return {
		turnId: data.turnId,
		status: data.status,
		...(data.answerId !== undefined ? { answerId: data.answerId } : {}),
	};
}

function lastUserTurnId(branch: SessionEntry[]): string | undefined {
	return branch.findLast((entry) => entry.type === "message" && entry.message.role === "user")?.id;
}

/** Hash provider and base URL to identify an approved model endpoint destination. */
export function recipientFor(model: Model<Api>): string {
	return createHash("sha256").update(model.provider).update("\0").update(model.baseUrl).digest("hex");
}

function isLearnedEvidence(type: string): type is LearnedEvidenceType {
	return type === RECALLED_OUTCOME_TYPE || type === APPLIED_SKILL_TYPE;
}

export function protectedHistoryIds(
	entries: ProjectedSessionEntry[],
	canReplayEvidence: CanReplayEvidence | undefined,
	approvedNewEvidence?: string,
): string[] {
	return entries
		.filter(({ sourceEntry, messages }) =>
			messages.some((message) => {
				if (message.role === "custom" && isLearnedEvidence(message.customType)) {
					return (
						sourceEntry.id === approvedNewEvidence ||
						(typeof message.details === "string" && canReplayEvidence?.(message.customType, message.details))
					);
				}
				if (message.role !== "user") return false;
				const { content } = message;
				// An interrupted request can save a user message with evidence before recording TURN_START.
				return typeof content === "string"
					? content.includes(SOURCE_MARKER)
					: content.some((part) => part.type === "text" && part.text.includes(SOURCE_MARKER));
			}),
		)
		.map(({ sourceEntry }) => sourceEntry.id);
}

export function fileToolTurns(branch: SessionEntry[]): Map<string, string | undefined> {
	const turns = new Map<string, string | undefined>();
	let turnId: string | undefined;
	let recipient: string | undefined;
	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "user") {
			turnId = entry.id;
			recipient = undefined;
		}
		if (entry.type === "custom" && entry.customType === TURN_START_TYPE) {
			const start = parseTurnStartApproval(entry.data);
			if (start && start.turnId === turnId) recipient = start.recipient;
		}
		if (
			turnId &&
			entry.type === "message" &&
			(entry.message.role === "toolResult" ||
				(entry.message.role === "assistant" && entry.message.content.some((part) => part.type === "toolCall")))
		) {
			turns.set(turnId, recipient);
		}
	}
	return turns;
}

export function approvedHistoryIds(
	branch: SessionEntry[],
	recipient: string,
	toolTurns?: ReadonlyMap<string, string | undefined>,
): Set<string> {
	const approved = new Set<string>();
	if (toolTurns) {
		for (const [id, originalRecipient] of toolTurns) {
			if (originalRecipient === recipient) approved.add(id);
		}
	}
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== TURN_START_TYPE) continue;
		const start = parseTurnStartApproval(entry.data);
		if (!start || start.recipient !== recipient) continue;
		if (start.hasSource && start.turnId) approved.add(start.turnId);
		for (const id of start.approvedSourceTurns) approved.add(id);
	}
	return approved;
}

/** Derive the latest user turn ID and its durable outcome status from the current branch. */
export function lastTurnState(
	branch: SessionEntry[],
): { turnId: string; status: TurnEndStatus | "interrupted" } | undefined {
	let status: TurnEndStatus | undefined;
	let userId: string | undefined;
	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "user") {
			userId = entry.id;
			status = undefined;
		}
		if (entry.type === "custom" && entry.customType === TURN_END_TYPE) {
			const end = parseTurnEnd(entry.data);
			if (end && end.turnId === userId) status = end.status;
		}
	}
	return userId ? { turnId: userId, status: status ?? "interrupted" } : undefined;
}

/** Stateful OpenFrost turn lifecycle covering identity, consent verification, idempotent dispatch, and settlement. */
export class TurnLifecycle {
	private readonly session: SessionManager;
	private readonly assertLease: () => void;
	private running: TurnStartRecord | undefined;
	private answerId: string | undefined;
	private succeeded = false;
	private storageFailed = false;
	private preparing = false;
	private verifying = false;
	private prepared: PreparedTurn | undefined;
	private canReplayEvidence: CanReplayEvidence | undefined;

	constructor(session: SessionManager, assertLease: () => void) {
		this.session = session;
		this.assertLease = assertLease;
	}

	/** Report whether a durable write has already failed in this session. */
	isStorageFailed(): boolean {
		return this.storageFailed;
	}

	/** Check whether a new user input can enter turn preparation. */
	checkInputGate(isIdle: boolean, hasStreamingBehavior: boolean): InputGateResult {
		if (this.storageFailed) return { kind: "blocked", reason: "storage-failed" };
		if (this.verifying || this.preparing || !isIdle || hasStreamingBehavior)
			return { kind: "blocked", reason: "busy" };
		return { kind: "ready" };
	}

	/** Check whether /verify-outcome can open its exclusive local verification dialog. */
	checkVerifyGate(isIdle: boolean): VerifyGateResult {
		if (this.storageFailed) return { kind: "blocked", reason: "storage-failed" };
		if (this.verifying) return { kind: "blocked", reason: "verifying" };
		if (this.preparing || !isIdle || this.running !== undefined) return { kind: "blocked", reason: "busy" };
		return { kind: "ready" };
	}

	/** Mark the exclusive outcome-verification dialog active or inactive. */
	setVerifying(active: boolean): void {
		this.verifying = active;
	}

	/** Durably append a verified outcome record, latching storage failure if persistence throws. */
	appendVerifiedOutcome(customType: string, data: VerifiedOutcomeV2Data): string {
		return this.save(customType, data);
	}

	/** Snapshot protected history and destination approval state while preparing a turn. */
	beginPreparation(model: Model<Api>, canReplayEvidence: CanReplayEvidence = () => false): TurnPreparation {
		if (this.storageFailed) throw new Error(STORAGE_FAILED_MESSAGE);
		if (this.preparing) throw new Error("Wait for the current turn to settle.");
		this.prepared = undefined;
		this.canReplayEvidence = canReplayEvidence;
		this.preparing = true;
		const recipient = recipientFor(model);
		const branch = this.session.getBranch();
		const previousTurnId = lastUserTurnId(branch);
		const recalled = new Set<string>();
		const applied = new Set<string>();
		const historyIds = new Set(protectedHistoryIds(this.session.buildSessionProjection().entries, canReplayEvidence));
		const toolTurns = fileToolTurns(branch);
		const previouslyApproved = approvedHistoryIds(branch, recipient, toolTurns);
		for (const id of toolTurns.keys()) {
			historyIds.add(id);
		}
		for (const entry of branch) {
			if (entry.type === "custom_message" && historyIds.has(entry.id) && typeof entry.details === "string") {
				if (entry.customType === RECALLED_OUTCOME_TYPE) recalled.add(entry.details);
				if (entry.customType === APPLIED_SKILL_TYPE) applied.add(entry.details);
			}
		}
		const history = [...historyIds];
		const newlyApproved = history.filter((id) => !previouslyApproved.has(id));
		return {
			recipient,
			previousTurnId,
			history,
			newlyApproved,
			alreadyRecalled: (details) => recalled.has(details),
			alreadyAppliedSkill: (details) => applied.has(details),
		};
	}

	/** Record approved turn preparation and draft text once interactive checks complete. */
	commitPreparation(preparation: TurnPreparation, draft: string, recall?: string, skill?: string): void {
		this.prepared = {
			...preparation,
			recall,
			skill,
			draft,
		};
		this.preparing = false;
	}

	/** Release the preparation lock if preparation ended before commit. */
	endPreparation(): void {
		this.preparing = false;
	}

	/** Build the rollback-safe custom recall or applied-skill message injected before an approved user turn starts. */
	getBeforeAgentStartMessage(
		messageType: BeforeAgentStartEvent["messageType"],
	): BeforeAgentStartEventResult | undefined {
		if (messageType !== "user") return undefined;
		if (this.prepared?.skill) {
			// Earlier previews replay content but do not know to ask before sharing applied skill details.
			return {
				message: {
					customType: APPLIED_SKILL_TYPE,
					content: LOCAL_SKILL_NOTICE,
					details: this.prepared.skill,
					display: true,
				},
			};
		}
		if (!this.prepared?.recall) return undefined;
		// Earlier previews replay content but do not know to ask before sharing recalled details.
		return {
			message: {
				customType: RECALLED_OUTCOME_TYPE,
				content: LOCAL_RECALL_NOTICE,
				details: this.prepared.recall,
				display: true,
			},
		};
	}

	/** Expand recalled outcome and applied skill details into LLM context only when this turn holds consent. */
	projectContext(messages: AgentMessage[]): ContextEventResult | undefined {
		if (!messages.some((message) => message.role === "custom" && isLearnedEvidence(message.customType))) {
			return undefined;
		}
		const prepared = this.prepared;
		const approved = prepared?.skill ?? prepared?.recall;
		const approvedIndex = approved
			? messages.findLastIndex(
					(message) =>
						message.role === "custom" &&
						message.customType === (prepared?.skill ? APPLIED_SKILL_TYPE : RECALLED_OUTCOME_TYPE) &&
						message.details === approved,
				)
			: -1;
		return {
			messages: messages.flatMap((message, index) => {
				if (message.role !== "custom" || !isLearnedEvidence(message.customType)) return [message];
				if (!prepared || typeof message.details !== "string") return [];
				const allowed =
					index === approvedIndex ||
					(message.customType === RECALLED_OUTCOME_TYPE
						? prepared.alreadyRecalled(message.details)
						: prepared.alreadyAppliedSkill(message.details));
				return allowed ? [{ ...message, content: message.details }] : [];
			}),
		};
	}

	/** Record the persisted assistant entry ID and whether the turn stopped cleanly. */
	recordAssistantTurn(answerId: string, succeeded: boolean): void {
		this.answerId = answerId;
		this.succeeded = succeeded;
	}

	/** Enforce lease, protected history, and endpoint consent, then durably record TURN_START once. */
	authorizeDispatch(model: Model<Api>): DispatchCheckResult {
		try {
			this.assertLease();
		} catch (cause) {
			throw new Error(LEASE_LOST_MESSAGE, { cause });
		}
		if (this.storageFailed) throw new Error(STORAGE_FAILED_MESSAGE);
		const branch = this.session.getBranch();
		const userId = lastUserTurnId(branch);
		if (!userId) throw new Error("The user message could not be recorded.");

		const { recall, skill } = this.prepared ?? {};
		let approvedNewEvidence: string | undefined;
		if (skill || recall) {
			const approved = branch.findLast(
				(entry) =>
					entry.type === "custom_message" &&
					entry.customType === (skill ? APPLIED_SKILL_TYPE : RECALLED_OUTCOME_TYPE) &&
					entry.parentId === userId &&
					entry.details === (skill ?? recall),
			);
			if (!approved) throw new Error(CONSENT_REQUIRED_MESSAGE);
			approvedNewEvidence = approved.id;
		}
		const evidence = new Set(
			protectedHistoryIds(
				this.session.buildSessionProjection().entries,
				this.canReplayEvidence,
				approvedNewEvidence,
			),
		);
		const toolTurns = fileToolTurns(branch);
		// Tools in this turn may produce new messages between requests to the same provider.
		const currentToolTurn = toolTurns.delete(userId);
		const recipient = recipientFor(model);
		if (currentToolTurn && this.running?.recipient !== recipient) throw new Error(CONSENT_REQUIRED_MESSAGE);
		for (const id of toolTurns.keys()) evidence.add(id);
		if (evidence.size > 0 || this.prepared?.history.length) {
			if (!this.prepared || this.prepared.recipient !== recipient) {
				throw new Error(CONSENT_REQUIRED_MESSAGE);
			}
			const { history } = this.prepared;
			const approved = approvedNewEvidence ? [...history, approvedNewEvidence] : history;
			if (evidence.size !== approved.length || approved.some((id) => !evidence.has(id))) {
				throw new Error(CONSENT_REQUIRED_MESSAGE);
			}
		}

		if (this.running) {
			if (this.running.turnId !== userId) throw new Error(CONSENT_REQUIRED_MESSAGE);
			return { kind: "already-started", turnId: this.running.turnId };
		}

		const newApprovals = this.prepared?.newlyApproved ?? [];
		const approvedSourceTurns = approvedNewEvidence ? [...newApprovals, approvedNewEvidence] : newApprovals;
		const startRecord: TurnStartRecord = {
			turnId: userId,
			provider: model.provider,
			model: model.id,
			recipient,
			approvedSourceTurns: approvedSourceTurns.length > 0 ? approvedSourceTurns : undefined,
		};
		this.save(TURN_START_TYPE, startRecord);
		this.running = startRecord;
		return { kind: "started", turnId: startRecord.turnId };
	}

	/** Durably settle the current turn (if persisted), report draft recovery, and clear turn state. */
	settle(aborted: boolean): SettlementResult {
		const status: TurnEndStatus = aborted ? "canceled" : this.succeeded && this.running ? "saved" : "failed";
		try {
			if (this.storageFailed) return { kind: "skipped-storage-failed" };
			const latestTurnId = lastUserTurnId(this.session.getBranch());
			// A failed user-message append leaves the previous turn as the branch's last user message.
			const turnId =
				this.running?.turnId ??
				(this.prepared && latestTurnId !== this.prepared.previousTurnId ? latestTurnId : undefined);
			if (turnId) this.save(TURN_END_TYPE, { turnId, status, answerId: this.answerId });
			return {
				kind: "settled",
				status,
				turnId,
				restoreDraft: status === "failed" ? this.prepared?.draft : undefined,
			};
		} catch {
			return { kind: "save-failed" };
		} finally {
			this.running = undefined;
			this.answerId = undefined;
			this.succeeded = false;
			this.prepared = undefined;
			this.canReplayEvidence = undefined;
		}
	}

	private save(type: string, data: TurnStartRecord | TurnEndRecord | VerifiedOutcomeV2Data): string {
		try {
			return this.session.appendCustomEntry(type, data);
		} catch (error) {
			this.storageFailed = true;
			throw new Error(STORAGE_FAILED_MESSAGE, { cause: error });
		}
	}
}
