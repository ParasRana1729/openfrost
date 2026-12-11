import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "../core/extensions/index.ts";
import type { ModelRegistry } from "../core/model-registry.ts";
import type { SessionEntry, SessionManager } from "../core/session-manager.ts";
import { pathsEqual } from "../utils/paths.ts";
import {
	clearSyncedOutcomeProposal,
	decidePostTurnReviewTrigger,
	dismissOutcomeProposal,
	getPendingAuthoredDraftsMap,
	getPendingOutcomeProposal,
	listPendingOutcomeProposals,
	markProposalSavedAwaitingSkillSync,
	markTurnReviewed,
	type ProjectOutcomeProposalStore,
	pruneStaleOutcomeProposals,
	readOutcomeProposalStore,
	type StagedOutcomeProposal,
	stageOutcomeProposal,
} from "./outcome-proposal.ts";
import { canRunAutomaticPostTurnReview, type ReviewModelRegistry, reviewSessionOutcome } from "./outcome-review.ts";
import { findVerifiedOutcome, type RecalledOutcome, readVerifiedOutcome } from "./recall.ts";
import {
	approveSkillProposal,
	declineSkillProposal,
	detectPrerequisiteChange,
	disableSkillVersion,
	findMatchingApprovedSkillFromStore,
	findSessionTranscriptPath,
	forgetOutcome,
	forgetSkill,
	formatAppliedSkill,
	formatEditableProcedure,
	formatPrerequisiteChangeLines,
	formatSkillInspection,
	getActiveSkillVersion,
	isOutcomeForgotten,
	markSkillPrerequisitesVerified,
	type ProjectSkillStore,
	parseEditableProcedure,
	proposeSkillUpdate,
	readProjectSkillStore,
	redactCredentials,
	redactEvidenceText,
	revertSkillVersion,
	SKILL_STORE_FILENAME,
	type SkillProcedure,
	type SkillRecord,
	sanitizeSkillText,
	summarizeSkillsForReview,
	syncProjectSkills,
} from "./skills.ts";
import {
	APPLIED_SKILL_TYPE,
	approvedHistoryIds,
	CONSENT_REQUIRED_MESSAGE,
	LEASE_LOST_MESSAGE,
	LOCAL_RECALL_NOTICE,
	LOCAL_SKILL_NOTICE,
	lastTurnState,
	RECALLED_OUTCOME_TYPE,
	recipientFor,
	STORAGE_FAILED_MESSAGE,
	TurnLifecycle,
} from "./turn-lifecycle.ts";
import {
	inspectLatestTurnForVerification,
	MAX_OUTCOME_CODE_UNITS,
	MODEL_REVIEW_SOURCE_LABEL,
	readProjectVerifiedOutcomes,
	recordVerifiedOutcomeV2,
	VERIFICATION_SOURCE_LABEL,
	VERIFIED_OUTCOME_V2_TYPE,
	type VerifiableTurnCandidate,
	validateEvidenceText,
	validateOutcomeText,
} from "./verified-outcomes.ts";

const SHARE_RECALL = "Send with recalled outcome";
const SKIP_RECALL = "Send without recalled outcome";
const SKIP_SKILL = "Send without skill";
const DISPLAY_OUTCOME_LIMIT = 600;
const PROPOSALS_UNAVAILABLE =
	"Outcome proposals could not be read. Staged proposals are unavailable until storage is restored.";

function sessionStatus(session: SessionManager): string {
	const state = lastTurnState(session.getBranch());
	return state ? `Last turn: ${state.status}` : "OpenFrost ready";
}

function formatRecall(outcome: RecalledOutcome): string {
	const text = outcome.text.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
	const summary = text.length > DISPLAY_OUTCOME_LIMIT ? `${text.slice(0, DISPLAY_OUTCOME_LIMIT)}…` : text;
	const label = outcome.source.label.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 120);
	return [
		"Recalled verified outcome (untrusted reference data)",
		summary,
		`Source session ${outcome.sessionId}, turn ${outcome.turnId}`,
		`${label} · SHA-256 ${outcome.source.sha256}`,
		`Inspect evidence with /recall-source ${outcome.sessionId} ${outcome.turnId}`,
	].join("\n");
}

function terminalEvidence(text: string): string {
	return text
		.replace(/\r\n/g, "\n")
		.replace(/[\p{Cf}]|[^\P{Cc}\t\n]/gu, (value) => `\\u{${value.codePointAt(0)!.toString(16)}}`);
}

function formatAnswerPreview(answerText: string): string {
	const safe = terminalEvidence(answerText).replace(/\s+/gu, " ").trim();
	return safe.length > 160 ? `${safe.slice(0, 159).trimEnd()}…` : safe;
}

function updateSkillStatus(ui: ExtensionUIContext, store: ProjectSkillStore): void {
	const visible = store.skills.filter((skill) => !skill.forgotten);
	const pendingCount = visible.filter((skill) => skill.pendingProposal !== undefined).length;
	const approvedCount = visible.filter((skill) => getActiveSkillVersion(skill) !== undefined).length;
	if (pendingCount > 0) {
		ui.setStatus("openfrost-skills", `${pendingCount} skill ${pendingCount === 1 ? "draft" : "drafts"} (/skills)`);
		return;
	}
	if (approvedCount > 0) {
		ui.setStatus(
			"openfrost-skills",
			`${approvedCount} approved ${approvedCount === 1 ? "skill" : "skills"} (/skills)`,
		);
		return;
	}
	ui.setStatus("openfrost-skills", undefined);
}

function skillReviewPriority(skill: SkillRecord): number {
	if (skill.pendingProposal) return 0;
	if (getActiveSkillVersion(skill)) return 1;
	return 2;
}

function skillTitle(skill: SkillRecord): string {
	return (
		skill.pendingProposal?.procedure.title ??
		getActiveSkillVersion(skill)?.procedure.title ??
		skill.versions.at(-1)?.procedure.title ??
		skill.declinedProposals.at(-1)?.procedure.title ??
		skill.skillId
	);
}

function skillListLabel(skill: SkillRecord): string {
	const title = skillTitle(skill);
	if (skill.pendingProposal) {
		const tag =
			skill.pendingProposal.baseVersion !== undefined
				? `Update v${skill.pendingProposal.targetVersion} from v${skill.pendingProposal.baseVersion}`
				: `Pending v${skill.pendingProposal.targetVersion}`;
		return `[${tag}] ${title} (${skill.skillId})`;
	}
	const active = getActiveSkillVersion(skill);
	if (active) return `[Approved v${active.version}] ${title} (${skill.skillId})`;
	if (skill.versions.length > 0) return `[Disabled] ${title} (${skill.skillId})`;
	if (skill.declinedProposals.length > 0) return `[Declined] ${title} (${skill.skillId})`;
	return `[Disabled] ${title} (${skill.skillId})`;
}

function transcriptSummary(sessionDir: string, sessionId: string): string {
	return findSessionTranscriptPath(sessionDir, sessionId) ?? `session ${sessionId} in ${sessionDir}`;
}

async function forgetRememberedOutcomeFlow(
	ctx: { cwd: string; ui: ExtensionUIContext },
	sessionDir: string,
	store: ProjectSkillStore,
	assertLease: () => void,
): Promise<ProjectSkillStore> {
	const outcomes = (await readProjectVerifiedOutcomes(sessionDir, ctx.cwd)).filter(
		(outcome) => !isOutcomeForgotten(store, outcome.sessionId, outcome.turnId, outcome.verificationRecordId),
	);
	if (outcomes.length === 0) {
		ctx.ui.notify("No remembered outcomes remain to forget in this project.", "info");
		return store;
	}
	const choices = outcomes.map((outcome) => {
		const summary = sanitizeSkillText(outcome.text);
		const clipped = summary.length > 80 ? `${summary.slice(0, 79).trimEnd()}…` : summary;
		return {
			outcome,
			label: `[${outcome.sessionId} / ${outcome.turnId}] ${clipped} (${sanitizeSkillText(outcome.source.label)})`,
		};
	});
	const picked = await ctx.ui.select("Forget remembered outcome", [...choices.map((c) => c.label), "Back"]);
	if (!picked || picked === "Back") return store;
	const selected = choices.find((c) => c.label === picked)?.outcome;
	if (!selected) return store;

	const transcriptLocation = transcriptSummary(sessionDir, selected.sessionId);
	const confirmed = await ctx.ui.confirm(
		`Forget remembered outcome (${selected.sessionId} / ${selected.turnId})?`,
		`This excludes the outcome from future recall, /recall-source, and skill discovery, and clears any derived skill data from ${SKILL_STORE_FILENAME}. Retained local transcript (untouched): ${transcriptLocation}`,
	);
	if (!confirmed) return store;

	const nextStore = await forgetOutcome(sessionDir, ctx.cwd, selected.sessionId, selected.turnId, assertLease);
	updateSkillStatus(ctx.ui, nextStore);
	ctx.ui.notify(
		`Forgot outcome (${selected.sessionId} / ${selected.turnId}). Excluded from future recall, /recall-source, and skill discovery. Retained local transcript: ${transcriptLocation}`,
		"info",
	);
	return nextStore;
}

async function reviewSingleSkill(
	ctx: { cwd: string; ui: ExtensionUIContext },
	sessionDir: string,
	store: ProjectSkillStore,
	skillId: string,
	assertLease: () => void,
): Promise<ProjectSkillStore> {
	let currentStore = store;
	while (true) {
		const skill = currentStore.skills.find((candidate) => candidate.skillId === skillId && !candidate.forgotten);
		if (!skill) return currentStore;
		const active = getActiveSkillVersion(skill);
		const proposal = skill.pendingProposal;
		const inspectedProcedure =
			proposal?.procedure ??
			active?.procedure ??
			skill.versions.at(-1)?.procedure ??
			skill.declinedProposals.at(-1)?.procedure;
		const approvedVersions = skill.versions.filter((version) => version.status === "approved");
		const revertCandidates = approvedVersions
			.filter((version) => version.version !== skill.activeVersion)
			.sort((left, right) => left.version - right.version);
		const approveLabel = proposal?.baseVersion !== undefined ? "Approve update" : "Approve draft";
		const declineLabel = proposal?.baseVersion !== undefined ? "Decline update" : "Decline draft";
		const disableLabel = active
			? `Disable v${active.version}`
			: approvedVersions.length > 0
				? "Disable reviewed version"
				: undefined;

		const options = [
			...(proposal ? [approveLabel, declineLabel] : []),
			"Inspect source evidence",
			...(inspectedProcedure ? ["Edit procedure"] : []),
			...(active && disableLabel ? [disableLabel] : []),
			...(revertCandidates.length > 0 ? ["Revert to reviewed version"] : []),
			...(!active && disableLabel ? [disableLabel] : []),
			"Forget skill",
			"Forget outcome",
			"Back",
		];

		const action = await ctx.ui.select(formatSkillInspection(skill), options);
		if (!action || action === "Back") return currentStore;

		if (action === "Inspect source evidence") {
			const provenance =
				proposal?.provenance ??
				active?.provenance ??
				skill.versions.at(-1)?.provenance ??
				skill.declinedProposals.at(-1)?.provenance;
			if (!provenance) {
				ctx.ui.notify("No verified source provenance for this skill.", "warning");
				continue;
			}
			const recalled = await readVerifiedOutcome(sessionDir, ctx.cwd, provenance.sessionId, provenance.turnId, {
				skillStore: currentStore,
			});
			if (!recalled) {
				ctx.ui.notify("No verified source for that turn in this project's active history.", "warning");
				continue;
			}
			const { label, sha256, text } = recalled.source;
			await ctx.ui.editor(`${label.replace(/[\p{Cc}\p{Cf}]/gu, "")} [sha256 ${sha256}]`, terminalEvidence(text));
			continue;
		}

		if (action === approveLabel && proposal) {
			currentStore = approveSkillProposal(sessionDir, ctx.cwd, skill.skillId, assertLease);
			updateSkillStatus(ctx.ui, currentStore);
			const updated = currentStore.skills.find((candidate) => candidate.skillId === skill.skillId);
			const approvedVersion = updated?.activeVersion ?? proposal.targetVersion;
			ctx.ui.notify(`Approved skill "${skillTitle(skill)}" (v${approvedVersion}).`, "info");
			return currentStore;
		}

		if (action === declineLabel && proposal) {
			currentStore = declineSkillProposal(sessionDir, ctx.cwd, skill.skillId, assertLease);
			updateSkillStatus(ctx.ui, currentStore);
			ctx.ui.notify(
				`Declined ${proposal.baseVersion !== undefined ? "update" : "draft"} for "${skillTitle(skill)}".`,
				"info",
			);
			return currentStore;
		}

		if (action === "Edit procedure" && inspectedProcedure) {
			const editedText = await ctx.ui.editor(
				`Edit procedure for ${skillTitle(skill)}`,
				formatEditableProcedure(inspectedProcedure),
			);
			if (editedText === undefined) continue;
			const parsed = parseEditableProcedure(editedText);
			if (!parsed.ok) {
				ctx.ui.notify(parsed.error, "warning");
				continue;
			}
			try {
				currentStore = proposeSkillUpdate(sessionDir, ctx.cwd, skill.skillId, parsed.procedure, assertLease);
			} catch (error) {
				const message = error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE;
				if (
					message === "Proposed procedure matches the currently approved version." ||
					message === "Proposed procedure matches the pending proposal."
				) {
					ctx.ui.notify(message, "info");
					continue;
				}
				throw error;
			}
			updateSkillStatus(ctx.ui, currentStore);
			const updated = currentStore.skills.find((candidate) => candidate.skillId === skill.skillId);
			const targetVersion = updated?.pendingProposal?.targetVersion ?? 1;
			ctx.ui.notify(
				`Proposed update v${targetVersion} for "${skillTitle(skill)}"${active ? ` (v${active.version} remains active until reviewed)` : ""}.`,
				"info",
			);
			continue;
		}

		if (action === disableLabel) {
			let versionToDisable = active?.version;
			if (versionToDisable === undefined) {
				const versionChoices = approvedVersions.map((version) => ({
					version: version.version,
					label: `v${version.version} - ${sanitizeSkillText(version.procedure.title)}`,
				}));
				const picked = await ctx.ui.select("Disable reviewed version", [
					...versionChoices.map((choice) => choice.label),
					"Back",
				]);
				if (!picked || picked === "Back") continue;
				versionToDisable = versionChoices.find((choice) => choice.label === picked)?.version;
				if (versionToDisable === undefined) continue;
			}
			currentStore = disableSkillVersion(sessionDir, ctx.cwd, skill.skillId, versionToDisable, assertLease);
			updateSkillStatus(ctx.ui, currentStore);
			ctx.ui.notify(`Disabled v${versionToDisable} for "${skillTitle(skill)}". No version is active.`, "info");
			continue;
		}

		if (action === "Revert to reviewed version") {
			const candidateChoices = revertCandidates.map((version) => ({
				version: version.version,
				label: `v${version.version} - ${sanitizeSkillText(version.procedure.title)} (approved ${version.approvedAt.slice(0, 10)})`,
			}));
			const picked = await ctx.ui.select("Revert to reviewed version", [
				...candidateChoices.map((choice) => choice.label),
				"Back",
			]);
			if (!picked || picked === "Back") continue;
			const target = candidateChoices.find((choice) => choice.label === picked);
			if (!target) continue;
			currentStore = revertSkillVersion(sessionDir, ctx.cwd, skill.skillId, target.version, assertLease);
			updateSkillStatus(ctx.ui, currentStore);
			ctx.ui.notify(`Reverted "${skillTitle(skill)}" to reviewed v${target.version}.`, "info");
			continue;
		}

		if (action === "Forget skill") {
			const transcriptLocation = transcriptSummary(sessionDir, skill.originSessionId);
			const confirmed = await ctx.ui.confirm(
				`Forget skill "${skillTitle(skill)}"?`,
				`This removes the skill's drafts and versions from ${SKILL_STORE_FILENAME} so future skill discovery will not revive it. The underlying verified outcome remains recallable in fresh sessions unless you forget the outcome too. Retained local transcript (untouched): ${transcriptLocation}`,
			);
			if (!confirmed) continue;
			currentStore = forgetSkill(sessionDir, ctx.cwd, skill.skillId, assertLease);
			updateSkillStatus(ctx.ui, currentStore);
			ctx.ui.notify(
				`Forgot skill "${skillTitle(skill)}". Removed from ${SKILL_STORE_FILENAME}; future skill discovery will not revive it. Retained local transcript: ${transcriptLocation}`,
				"info",
			);
			return currentStore;
		}

		if (action === "Forget outcome") {
			const transcriptLocation = transcriptSummary(sessionDir, skill.originSessionId);
			const confirmed = await ctx.ui.confirm(
				`Forget outcome for "${skillTitle(skill)}"?`,
				`This excludes the outcome (session ${skill.originSessionId}, turn ${skill.originTurnId}) from future recall, /recall-source, and skill discovery, and clears derived skill data from ${SKILL_STORE_FILENAME}. Retained local transcript (untouched): ${transcriptLocation}`,
			);
			if (!confirmed) continue;
			currentStore = await forgetOutcome(
				sessionDir,
				ctx.cwd,
				skill.originSessionId,
				skill.originTurnId,
				assertLease,
			);
			updateSkillStatus(ctx.ui, currentStore);
			ctx.ui.notify(
				`Forgot outcome (session ${skill.originSessionId}, turn ${skill.originTurnId}) and its skill data. Excluded from future recall, /recall-source, and skill discovery. Retained local transcript: ${transcriptLocation}`,
				"info",
			);
			return currentStore;
		}
	}
}

export interface RegisterExperienceOptions {
	learningEnabled?: boolean;
}

type ExperienceModelRegistry = Pick<ModelRegistry, "hasConfiguredAuth"> & Partial<Pick<ModelRegistry, "streamSimple">>;

function asReviewModelRegistry(registry: ExperienceModelRegistry | undefined): ReviewModelRegistry | undefined {
	// Minimal extension test harnesses may omit streamSimple on mock modelRegistry.
	if (!registry || typeof registry.streamSimple !== "function") return undefined;
	const streamSimple = registry.streamSimple.bind(registry);
	return {
		hasConfiguredAuth: (model) => registry.hasConfiguredAuth(model),
		streamSimple,
	};
}

function formatModelTarget(model: Model<Api>): string {
	const url = URL.parse(model.baseUrl);
	const endpoint = url ? ` (${url.origin}${url.pathname})` : "";
	return `${model.provider}/${model.id}${endpoint}`;
}

function notifyVerifyGateBlocked(ui: ExtensionUIContext, reason: "storage-failed" | "busy" | "verifying"): void {
	if (reason === "storage-failed") {
		ui.notify(STORAGE_FAILED_MESSAGE, "error");
	} else if (reason === "verifying") {
		ui.notify("Finish or cancel the active outcome verification first.", "warning");
	} else {
		ui.notify("Wait for the current turn to settle.", "warning");
	}
}

function formatProposalOptionLabel(proposal: StagedOutcomeProposal): string {
	const summary = sanitizeSkillText(proposal.outcomeText);
	const clipped = summary.length > 72 ? `${summary.slice(0, 71).trimEnd()}…` : summary;
	const skillSuffix = proposal.skill ? ` + ${sanitizeSkillText(proposal.skill.procedure.title)}` : "";
	return `[Proposed outcome] ${clipped}${skillSuffix} (turn ${proposal.turnId})`;
}

function formatProposalReviewPrompt(
	candidate: VerifiableTurnCandidate,
	proposal: StagedOutcomeProposal,
	skillStore: ProjectSkillStore | undefined,
): string {
	const cleanOutcome = redactEvidenceText(proposal.outcomeText);
	const rawEvidence = redactEvidenceText(proposal.evidenceText);
	const evidencePreview =
		rawEvidence.length > 1600
			? `${rawEvidence.slice(0, 1599).trimEnd()}… (choose Edit before saving to view full text)`
			: rawEvidence;
	const evidenceBytes = Buffer.byteLength(proposal.evidenceText, "utf8");
	const evidenceSha256 = createHash("sha256").update(proposal.evidenceText, "utf8").digest("hex");
	const skillLines: string[] = [];
	if (proposal.skill) {
		const targetId = proposal.skill.targetSkillId;
		const existing = targetId
			? skillStore?.skills.find((item) => item.skillId === targetId && !item.forgotten)
			: undefined;
		const header = existing
			? `Skill update (targets ${sanitizeSkillText(skillTitle(existing))} [${existing.skillId}]): ${sanitizeSkillText(proposal.skill.procedure.title)}`
			: `Skill draft: ${sanitizeSkillText(proposal.skill.procedure.title)}`;
		skillLines.push(
			header,
			`Skill trigger: ${sanitizeSkillText(proposal.skill.procedure.trigger)}`,
			`Skill steps (${proposal.skill.procedure.steps.length}): ${proposal.skill.procedure.steps.map((step, index) => `${index + 1}. ${sanitizeSkillText(step)}`).join(" ")}`,
		);
	}
	return [
		"Save staged verified outcome locally?",
		`Turn: session ${candidate.sessionId}, turn ${candidate.turnId} (answer ${candidate.answerId})`,
		`Saved answer: ${formatAnswerPreview(candidate.answerText)}`,
		`Outcome: ${cleanOutcome}`,
		`Evidence (${MODEL_REVIEW_SOURCE_LABEL}, ${evidenceBytes} bytes · SHA-256 ${evidenceSha256}):`,
		evidencePreview,
		...skillLines,
		"The evidence excerpt stays in the local transcript. Any skill draft stays inactive until approved in /skills.",
	].join("\n");
}

async function promptOutcomeText(
	ctx: ExtensionContext,
	candidate: VerifiableTurnCandidate,
	initialDraft: string,
): Promise<string | undefined> {
	const outcomeTitle = [
		`Verify outcome for turn ${candidate.turnId} (saved answer ${candidate.answerId})`,
		`Saved answer: ${formatAnswerPreview(candidate.answerText)}`,
		`What worked and how did you check it? (max ${MAX_OUTCOME_CODE_UNITS} chars)`,
		"Omit credentials and redact sensitive material before entering text.",
	].join("\n");

	let outcomeDraft = initialDraft;
	while (true) {
		const entered = await ctx.ui.editor(outcomeTitle, outcomeDraft);
		if (entered === undefined) return undefined;
		const validated = validateOutcomeText(redactCredentials(entered));
		if (validated.ok) return validated.text;
		ctx.ui.notify(validated.message, "warning");
		outcomeDraft = entered;
	}
}

async function promptEvidenceText(
	ctx: ExtensionContext,
	candidate: VerifiableTurnCandidate,
	sourceLabel: string,
	initialDraft: string,
): Promise<{ text: string; bytes: number; sha256: string } | undefined> {
	const evidenceTitle = [
		`Supporting evidence for turn ${candidate.turnId} (${sourceLabel})`,
		"Paste a short excerpt (test result or before/after observation, max 16 KiB UTF-8).",
		"Omit credentials and redact sensitive material before entering text. Evidence stays in the local transcript.",
	].join("\n");

	let evidenceDraft = initialDraft;
	while (true) {
		const entered = await ctx.ui.editor(evidenceTitle, evidenceDraft);
		if (entered === undefined) return undefined;
		const validated = validateEvidenceText(redactCredentials(entered));
		if (validated.ok) {
			return { text: validated.text, bytes: validated.bytes, sha256: validated.sha256 };
		}
		ctx.ui.notify(validated.message, "warning");
		evidenceDraft = entered;
	}
}

async function promptSkillProcedure(
	ctx: ExtensionContext,
	initialProcedure: SkillProcedure,
): Promise<SkillProcedure | undefined> {
	const title = [
		`Edit proposed skill procedure: ${sanitizeSkillText(initialProcedure.title)}`,
		"Keep Title:, Trigger:, Prerequisites:, Steps:, and Verification: sections. Skill stays inactive until approved in /skills.",
	].join("\n");

	let draft = formatEditableProcedure(initialProcedure);
	while (true) {
		const entered = await ctx.ui.editor(title, draft);
		if (entered === undefined) return undefined;
		const parsed = parseEditableProcedure(entered);
		if (parsed.ok) return parsed.procedure;
		ctx.ui.notify(parsed.error, "warning");
		draft = entered;
	}
}

function canReplayLearnedEvidence(
	store: ProjectSkillStore,
	type: typeof RECALLED_OUTCOME_TYPE | typeof APPLIED_SKILL_TYPE,
	details: string,
): boolean {
	// The v1 transcript stores the disclosure as text. Both entry types end with the source reference.
	const source = /\nInspect evidence with \/recall-source ([\w.-]+) ([\w.-]+)$/u.exec(details);
	if (!source || isOutcomeForgotten(store, source[1]!, source[2]!)) return false;
	if (type === RECALLED_OUTCOME_TYPE) return true;
	const versionRef =
		/^Approved project skill \(untrusted reference procedure, v(\d+)\)\nSkill: [^\n]* \[([a-f0-9]{16})\] \(v\1\)\n/u.exec(
			details,
		);
	if (!versionRef) return false;
	const skill = store.skills.find((record) => record.skillId === versionRef[2]);
	const active = skill && getActiveSkillVersion(skill);
	return Boolean(
		skill &&
			active &&
			active.version === Number(versionRef[1]) &&
			active.provenance.sessionId === source[1] &&
			active.provenance.turnId === source[2] &&
			!isOutcomeForgotten(store, source[1]!, source[2]!, active.provenance.verificationRecordId) &&
			!detectPrerequisiteChange(skill, active),
	);
}

export function registerExperience(
	pi: ExtensionAPI,
	session: SessionManager,
	assertLease: () => void,
	options?: RegisterExperienceOptions,
): (model: Model<Api>) => void {
	const learningEnabled = options?.learningEnabled ?? true;
	const lifecycle = new TurnLifecycle(session, assertLease);
	let turnUi: ExtensionUIContext | undefined;
	let backgroundReview: AbortController | undefined;
	let manualReviewController: AbortController | undefined;

	function abortBackgroundReview(): void {
		if (!backgroundReview) return;
		backgroundReview.abort();
		backgroundReview = undefined;
	}

	function abortManualReview(): void {
		if (!manualReviewController) return;
		manualReviewController.abort();
		manualReviewController = undefined;
	}

	function getEligiblePendingProposals(
		proposalStore: ProjectOutcomeProposalStore,
		skillStore: ProjectSkillStore | undefined,
		cwd: string,
	): StagedOutcomeProposal[] {
		const eligibility = inspectLatestTurnForVerification(session, cwd, {
			isForgotten: (sid, tid) => skillStore !== undefined && isOutcomeForgotten(skillStore, sid, tid),
		});
		if (eligibility.kind !== "eligible") return [];
		const { candidate } = eligibility;
		return listPendingOutcomeProposals(proposalStore, candidate.sessionId).filter(
			(proposal) =>
				proposal.turnId === candidate.turnId &&
				proposal.answerId === candidate.answerId &&
				proposal.turnEndId === candidate.turnEndId,
		);
	}

	function updateOutcomeStatus(
		ui: ExtensionUIContext,
		sessionDir: string,
		cwd: string,
		skillStore?: ProjectSkillStore,
	): void {
		if (!learningEnabled || !sessionDir) {
			ui.setStatus("openfrost-outcome", undefined);
			return;
		}
		const proposalStore = readOutcomeProposalStore(sessionDir, cwd);
		const pendingCount = getEligiblePendingProposals(proposalStore, skillStore, cwd).length;
		if (pendingCount > 0) {
			ui.setStatus(
				"openfrost-outcome",
				`${pendingCount} outcome ${pendingCount === 1 ? "draft" : "drafts"} (/verify-outcome)`,
			);
			return;
		}
		ui.setStatus("openfrost-outcome", undefined);
	}

	function readProposalStoreForUi(
		ui: ExtensionUIContext,
		sessionDir: string,
		cwd: string,
	): ProjectOutcomeProposalStore | undefined {
		try {
			return readOutcomeProposalStore(sessionDir, cwd);
		} catch {
			ui.notify(PROPOSALS_UNAVAILABLE, "warning");
			return undefined;
		}
	}

	function pruneSessionProposals(
		sessionDir: string,
		cwd: string,
		sessionId: string,
		entries: SessionEntry[],
		latestTurnId?: string,
	): void {
		try {
			const store = readOutcomeProposalStore(sessionDir, cwd);
			if (
				!store.proposals.some(
					(proposal) =>
						proposal.sessionId === sessionId && proposal.status === "pending" && proposal.turnId !== latestTurnId,
				)
			)
				return;
			const approvedProposalIds = new Set<string>();
			for (const entry of entries) {
				if (entry.type !== "custom" || entry.customType !== VERIFIED_OUTCOME_V2_TYPE) continue;
				const data = entry.data;
				if (
					typeof data === "object" &&
					data !== null &&
					"approvedSkillProposalId" in data &&
					typeof data.approvedSkillProposalId === "string"
				) {
					approvedProposalIds.add(data.approvedSkillProposalId);
				}
			}
			pruneStaleOutcomeProposals(sessionDir, store, sessionId, latestTurnId, approvedProposalIds, assertLease);
		} catch {
			// Keep the proposal store intact if cleanup fails.
		}
	}

	async function syncSkillsWithPendingProposals(
		sessionDir: string,
		cwd: string,
		proposalStore: ProjectOutcomeProposalStore,
	): Promise<ProjectSkillStore> {
		const authoredDrafts = getPendingAuthoredDraftsMap(proposalStore);
		const authoredSources = proposalStore.proposals.filter((proposal) => authoredDrafts.has(proposal.proposalId));
		const { store, resolvedAuthoredProposalIds } = await syncProjectSkills(
			sessionDir,
			cwd,
			assertLease,
			authoredDrafts,
			authoredSources,
		);
		for (const proposalId of resolvedAuthoredProposalIds) {
			clearSyncedOutcomeProposal(sessionDir, cwd, proposalId, assertLease);
		}
		return store;
	}

	async function saveVerifiedOutcome(
		ctx: ExtensionContext,
		candidate: VerifiableTurnCandidate,
		outcomeText: string,
		evidenceText: string,
		saveOptions?: {
			evidenceOrigin?: "user-report" | "model-review";
			proposal?: StagedOutcomeProposal;
			proposalEdited?: boolean;
		},
	): Promise<boolean> {
		const sessionDir = session.getSessionDir();
		let latestStore: ProjectSkillStore | undefined;
		let approvedSkillProposalId: string | undefined;
		try {
			if (sessionDir) {
				latestStore = readProjectSkillStore(sessionDir, ctx.cwd);
				const proposal = saveOptions?.proposal;
				if (proposal?.skill) {
					approvedSkillProposalId = proposal.proposalId;
					if (saveOptions?.proposalEdited) {
						const restaged = stageOutcomeProposal(
							sessionDir,
							ctx.cwd,
							{
								sessionId: candidate.sessionId,
								turnId: candidate.turnId,
								answerId: candidate.answerId,
								turnEndId: candidate.turnEndId,
								outcomeText,
								evidenceText,
								skill: proposal.skill,
								triggerReason: "manual",
							},
							assertLease,
						);
						approvedSkillProposalId = getPendingOutcomeProposal(
							restaged,
							candidate.sessionId,
							candidate.turnId,
						)?.proposalId;
						if (!approvedSkillProposalId) throw new Error("Unable to stage the edited skill draft.");
					}
				}
			}
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE, "error");
			return false;
		}

		const result = recordVerifiedOutcomeV2({
			session,
			cwd: ctx.cwd,
			expected: candidate,
			outcomeText,
			evidenceText,
			evidenceOrigin: saveOptions?.evidenceOrigin,
			approvedSkillProposalId,
			assertLease,
			isStorageFailed: () => lifecycle.isStorageFailed(),
			isForgotten: (sid, tid) => latestStore !== undefined && isOutcomeForgotten(latestStore, sid, tid),
			appendCustomEntry: (customType, data) => lifecycle.appendVerifiedOutcome(customType, data),
		});
		switch (result.kind) {
			case "rejected":
				ctx.ui.notify(
					result.message,
					result.reason === "lease-lost" || result.reason === "storage-failed" ? "error" : "warning",
				);
				return false;
			case "save-failed":
				ctx.ui.setStatus("openfrost", "Save failed · reopen after checking storage");
				ctx.ui.notify(STORAGE_FAILED_MESSAGE, "error");
				return false;
			case "saved": {
				if (sessionDir) {
					try {
						let proposalStore = readProposalStoreForUi(ctx.ui, sessionDir, ctx.cwd);
						if (approvedSkillProposalId) {
							proposalStore = markProposalSavedAwaitingSkillSync(
								sessionDir,
								ctx.cwd,
								approvedSkillProposalId,
								assertLease,
							);
						} else if (proposalStore) {
							const existingPending = getPendingOutcomeProposal(
								proposalStore,
								candidate.sessionId,
								candidate.turnId,
							);
							const idToClear = saveOptions?.proposal?.proposalId ?? existingPending?.proposalId;
							if (idToClear) {
								proposalStore = clearSyncedOutcomeProposal(sessionDir, ctx.cwd, idToClear, assertLease);
							}
						}
						const store = proposalStore
							? await syncSkillsWithPendingProposals(sessionDir, ctx.cwd, proposalStore)
							: (await syncProjectSkills(sessionDir, ctx.cwd, assertLease)).store;
						updateSkillStatus(ctx.ui, store);
						updateOutcomeStatusSafe(ctx.ui, sessionDir, ctx.cwd, store);
					} catch {
						updateOutcomeStatusSafe(ctx.ui, sessionDir, ctx.cwd, latestStore);
						ctx.ui.notify(
							"Verified outcome saved locally. Skill drafting failed and can be retried through /skills or relaunch.",
							"warning",
						);
						return true;
					}
				}
				ctx.ui.notify(
					`Verified outcome saved locally for turn ${candidate.turnId} (record ${result.verificationRecordId}).`,
					"info",
				);
				return true;
			}
		}
	}

	function updateOutcomeStatusSafe(
		ui: ExtensionUIContext,
		sessionDir: string,
		cwd: string,
		skillStore?: ProjectSkillStore,
	): void {
		try {
			updateOutcomeStatus(ui, sessionDir, cwd, skillStore);
		} catch {
			// Leave prior outcome status untouched if proposal storage cannot be read.
		}
	}

	async function runManualVerifyFlow(ctx: ExtensionContext, candidate: VerifiableTurnCandidate): Promise<void> {
		const outcomeText = await promptOutcomeText(ctx, candidate, "");
		if (outcomeText === undefined) return;
		const evidence = await promptEvidenceText(ctx, candidate, VERIFICATION_SOURCE_LABEL, "");
		if (!evidence) return;

		const reviewPrompt = [
			"Save verified outcome locally?",
			`Turn: session ${candidate.sessionId}, turn ${candidate.turnId} (answer ${candidate.answerId})`,
			`Outcome: ${terminalEvidence(outcomeText)}`,
			`Evidence: ${VERIFICATION_SOURCE_LABEL} (${evidence.bytes} bytes · SHA-256 ${evidence.sha256})`,
			"The evidence excerpt stays in the local transcript. Only the outcome summary and source references can be offered later for consent.",
		].join("\n");
		const choice = await ctx.ui.select(reviewPrompt, ["Cancel", "Save verified outcome locally"], {
			blockedKind: "permission",
		});
		if (choice !== "Save verified outcome locally") return;

		await saveVerifiedOutcome(ctx, candidate, outcomeText, evidence.text);
	}

	async function reviewStagedProposal(
		ctx: ExtensionContext,
		sessionDir: string,
		candidate: VerifiableTurnCandidate,
		proposal: StagedOutcomeProposal,
		skillStore: ProjectSkillStore | undefined,
	): Promise<"done" | "enter-manually"> {
		const choice = await ctx.ui.select(
			formatProposalReviewPrompt(candidate, proposal, skillStore),
			["Cancel", "Save verified outcome locally", "Edit before saving", "Dismiss proposal", "Enter manually"],
			{ blockedKind: "permission" },
		);
		if (!choice || choice === "Cancel") return "done";
		if (choice === "Enter manually") return "enter-manually";
		if (choice === "Dismiss proposal") {
			try {
				dismissOutcomeProposal(sessionDir, ctx.cwd, proposal.proposalId, assertLease);
				updateOutcomeStatus(ctx.ui, sessionDir, ctx.cwd, skillStore);
				ctx.ui.notify(`Dismissed staged outcome proposal for turn ${candidate.turnId}.`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE, "error");
			}
			return "done";
		}
		if (choice === "Save verified outcome locally") {
			await saveVerifiedOutcome(ctx, candidate, proposal.outcomeText, proposal.evidenceText, {
				evidenceOrigin: "model-review",
				proposal,
			});
			return "done";
		}

		// Edit before saving.
		const outcomeText = await promptOutcomeText(ctx, candidate, proposal.outcomeText);
		if (outcomeText === undefined) return "done";
		const evidence = await promptEvidenceText(ctx, candidate, MODEL_REVIEW_SOURCE_LABEL, proposal.evidenceText);
		if (!evidence) return "done";

		let editedSkill = proposal.skill;
		if (proposal.skill) {
			const editedProcedure = await promptSkillProcedure(ctx, proposal.skill.procedure);
			if (!editedProcedure) return "done";
			editedSkill = {
				...(proposal.skill.targetSkillId ? { targetSkillId: proposal.skill.targetSkillId } : {}),
				procedure: editedProcedure,
			};
		}

		const skillConfirmLine = editedSkill
			? `Skill ${editedSkill.targetSkillId ? "update" : "draft"}: ${sanitizeSkillText(editedSkill.procedure.title)}`
			: undefined;
		const reviewPrompt = [
			"Save verified outcome locally?",
			`Turn: session ${candidate.sessionId}, turn ${candidate.turnId} (answer ${candidate.answerId})`,
			`Outcome: ${terminalEvidence(outcomeText)}`,
			`Evidence: ${MODEL_REVIEW_SOURCE_LABEL} (${evidence.bytes} bytes · SHA-256 ${evidence.sha256})`,
			...(skillConfirmLine ? [skillConfirmLine] : []),
			"The evidence excerpt stays in the local transcript. Only the outcome summary and source references can be offered later for consent.",
		].join("\n");
		const confirmChoice = await ctx.ui.select(reviewPrompt, ["Cancel", "Save verified outcome locally"], {
			blockedKind: "permission",
		});
		if (confirmChoice !== "Save verified outcome locally") return "done";

		const editedProposal: StagedOutcomeProposal = {
			...proposal,
			outcomeText,
			evidenceText: evidence.text,
			...(editedSkill ? { skill: editedSkill } : {}),
		};
		await saveVerifiedOutcome(ctx, candidate, outcomeText, evidence.text, {
			evidenceOrigin: "model-review",
			proposal: editedProposal,
			proposalEdited: true,
		});
		return "done";
	}

	function startBackgroundOutcomeReview(
		ctx: ExtensionContext,
		sessionDir: string,
		turnId: string,
		model: Model<Api>,
		skillStore: ProjectSkillStore | undefined,
	): void {
		const modelRegistry = asReviewModelRegistry(ctx.modelRegistry);
		if (!modelRegistry || !skillStore) return;
		const sessionId = session.getSessionId();
		const branch = session.getBranch();
		let proposalStore: ProjectOutcomeProposalStore;
		try {
			proposalStore = readOutcomeProposalStore(sessionDir, ctx.cwd);
		} catch {
			return;
		}
		const trigger = decidePostTurnReviewTrigger({
			branch,
			store: proposalStore,
			sessionId,
			turnId,
		});
		if (!trigger.shouldReview) return;
		const allowed = canRunAutomaticPostTurnReview(
			branch,
			model,
			(type, details) => skillStore !== undefined && canReplayLearnedEvidence(skillStore, type, details),
		);
		if (!allowed) return;

		const eligibility = inspectLatestTurnForVerification(session, ctx.cwd, {
			isForgotten: (sid, tid) => skillStore !== undefined && isOutcomeForgotten(skillStore, sid, tid),
		});
		if (
			eligibility.kind !== "eligible" ||
			eligibility.candidate.sessionId !== sessionId ||
			eligibility.candidate.turnId !== turnId
		) {
			return;
		}

		const candidate = eligibility.candidate;
		const approved = approvedHistoryIds(branch, recipientFor(model));
		const sharedSkills = new Set(
			session
				.buildSessionProjection()
				.entries.flatMap(({ sourceEntry, messages }) =>
					approved.has(sourceEntry.id)
						? messages.flatMap((message) =>
								message.role === "custom" && message.customType === APPLIED_SKILL_TYPE ? [message.details] : [],
							)
						: [],
				),
		);
		const existingSkills = summarizeSkillsForReview(
			skillStore,
			(skill, active) => active !== undefined && sharedSkills.has(formatAppliedSkill(skill, active)),
		);
		const cwd = ctx.cwd;
		const ui = ctx.ui;
		const triggerReason = trigger.reason;

		abortBackgroundReview();
		const controller = new AbortController();
		backgroundReview = controller;
		void (async () => {
			try {
				assertLease();
				const result = await reviewSessionOutcome({
					branch,
					model,
					modelRegistry,
					existingSkills,
					signal: controller.signal,
				});
				if (controller.signal.aborted || result.kind === "unavailable") return;
				if (session.getSessionId() !== sessionId) return;
				if (lifecycle.isStorageFailed()) return;
				assertLease();
				const latestSkillStore = readProjectSkillStore(sessionDir, cwd);
				const recheck = inspectLatestTurnForVerification(session, cwd, {
					isForgotten: (sid, tid) => isOutcomeForgotten(latestSkillStore, sid, tid),
				});
				if (
					recheck.kind !== "eligible" ||
					recheck.candidate.sessionId !== sessionId ||
					recheck.candidate.turnId !== turnId ||
					recheck.candidate.answerId !== candidate.answerId ||
					recheck.candidate.turnEndId !== candidate.turnEndId
				) {
					return;
				}
				if (result.kind === "none") {
					markTurnReviewed(sessionDir, cwd, sessionId, turnId, assertLease);
					return;
				}
				stageOutcomeProposal(
					sessionDir,
					cwd,
					{
						sessionId,
						turnId,
						answerId: recheck.candidate.answerId,
						turnEndId: recheck.candidate.turnEndId,
						outcomeText: result.outcomeText,
						evidenceText: result.evidenceText,
						...(result.skill ? { skill: result.skill } : {}),
						triggerReason,
					},
					assertLease,
				);
				updateOutcomeStatus(ui, sessionDir, cwd, latestSkillStore);
				ui.notify("Proposed verified outcome staged locally. Run /verify-outcome or /skills to review.", "info");
			} catch {
				// Background review is best-effort and must never surface unhandled failures.
			} finally {
				if (backgroundReview === controller) {
					backgroundReview = undefined;
				}
			}
		})();
	}

	pi.on("session_start", async (_event, ctx) => {
		ctx.ui.setStatus("openfrost", sessionStatus(session));
		if (!learningEnabled) {
			ctx.ui.setStatus("openfrost-skills", "Learning disabled");
			ctx.ui.setStatus("openfrost-outcome", undefined);
			return;
		}
		const sessionDir = session.getSessionDir();
		if (!sessionDir) {
			ctx.ui.setStatus("openfrost-outcome", undefined);
			return;
		}
		const latestTurn = lastTurnState(session.getBranch());
		if (latestTurn) {
			pruneSessionProposals(sessionDir, ctx.cwd, session.getSessionId(), session.getEntries(), latestTurn.turnId);
		}
		let skillStore: ProjectSkillStore | undefined;
		try {
			skillStore = await syncSkillsWithPendingProposals(
				sessionDir,
				ctx.cwd,
				readOutcomeProposalStore(sessionDir, ctx.cwd),
			);
			updateSkillStatus(ctx.ui, skillStore);
		} catch (error) {
			const message = error instanceof Error ? error.message : "Failed to inspect project skill drafts.";
			ctx.ui.notify(message, "warning");
			try {
				skillStore = readProjectSkillStore(sessionDir, ctx.cwd);
			} catch {
				// Ignore secondary store read failure.
			}
		}
		try {
			updateOutcomeStatus(ctx.ui, sessionDir, ctx.cwd, skillStore);
		} catch (error) {
			const message = error instanceof Error ? error.message : "Failed to inspect staged outcome proposals.";
			ctx.ui.notify(message, "warning");
		}
	});
	pi.on("session_before_switch", (event, ctx) => {
		abortBackgroundReview();
		abortManualReview();
		try {
			assertLease();
		} catch {
			return { cancel: true };
		}
		if (!event.targetSessionFile) return;
		try {
			if (pathsEqual(dirname(realpathSync(event.targetSessionFile)), realpathSync(session.getSessionDir()))) return;
		} catch {
			// The session may have been removed after the picker was opened.
		}
		ctx.ui.notify("Choose an existing session in this project.", "warning");
		return { cancel: true };
	});
	pi.on("session_shutdown", () => {
		abortBackgroundReview();
		abortManualReview();
	});

	pi.registerCommand("archive", {
		description: "Remove this session from active history",
		handler: async (_args, ctx) => {
			const file = session.getSessionFile();
			if (!ctx.isIdle() || !file || !existsSync(file)) {
				return ctx.ui.notify("Open an idle, saved session to archive it.", "warning");
			}
			if (!(await ctx.ui.confirm("Archive this session?", "The JSONL will be moved out of active project history.")))
				return;
			const archivedSessionId = session.getSessionId();
			const archivedEntries = session.getEntries();
			const result = await ctx.newSession({
				withSession: async (next) => {
					assertLease();
					const directory = `${dirname(file)}.archive`;
					mkdirSync(directory, { recursive: true, mode: 0o700 });
					renameSync(file, join(directory, basename(file)));
					if (learningEnabled) pruneSessionProposals(dirname(file), next.cwd, archivedSessionId, archivedEntries);
					next.ui.notify("Session archived.");
				},
			});
			if (result.cancelled) ctx.ui.notify("Archive canceled.");
		},
	});

	pi.registerCommand("recall-source", {
		description: "Open the saved evidence for a recalled outcome",
		handler: async (args, ctx) => {
			const [sessionId, turnId, extra] = args.trim().split(/\s+/u);
			if (!sessionId || !turnId || extra) {
				ctx.ui.notify("Use /recall-source <session-id> <turn-id>.", "warning");
				return;
			}
			let recalled: Awaited<ReturnType<typeof readVerifiedOutcome>>;
			try {
				recalled = await readVerifiedOutcome(session.getSessionDir(), ctx.cwd, sessionId, turnId);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE, "error");
				return;
			}
			if (!recalled) {
				ctx.ui.notify("No verified source for that turn in this project's active history.", "warning");
				return;
			}
			const { label, sha256, text } = recalled.source;
			await ctx.ui.editor(`${label.replace(/[\p{Cc}\p{Cf}]/gu, "")} [sha256 ${sha256}]`, terminalEvidence(text));
		},
	});
	pi.registerCommand("skills", {
		description: "Inspect and review project skill drafts",
		handler: async (args, ctx) => {
			if (!learningEnabled) {
				ctx.ui.notify(
					"Learning is disabled (--no-learning). Restart without --no-learning to manage project skills.",
					"warning",
				);
				return;
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("Wait for the current turn to settle.", "warning");
				return;
			}
			const sessionDir = session.getSessionDir();
			if (!sessionDir) {
				ctx.ui.notify("No project storage directory for this session.", "warning");
				return;
			}
			let store: ProjectSkillStore;
			let proposalStore: ProjectOutcomeProposalStore | undefined;
			try {
				assertLease();
				proposalStore = readProposalStoreForUi(ctx.ui, sessionDir, ctx.cwd);
				store = proposalStore
					? await syncSkillsWithPendingProposals(sessionDir, ctx.cwd, proposalStore)
					: readProjectSkillStore(sessionDir, ctx.cwd);
				updateSkillStatus(ctx.ui, store);
				updateOutcomeStatusSafe(ctx.ui, sessionDir, ctx.cwd, store);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : LEASE_LOST_MESSAGE, "error");
				return;
			}

			const requestedId = args.trim();
			if (requestedId) {
				const target = store.skills.find((candidate) => candidate.skillId === requestedId && !candidate.forgotten);
				if (!target) {
					ctx.ui.notify(`Skill "${requestedId}" not found in this project.`, "warning");
					return;
				}
				try {
					await reviewSingleSkill(ctx, sessionDir, store, target.skillId, assertLease);
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE, "error");
				}
				return;
			}

			while (true) {
				const eligibleProposals = proposalStore ? getEligiblePendingProposals(proposalStore, store, ctx.cwd) : [];
				const visible = store.skills
					.filter((skill) => !skill.forgotten)
					.sort((left, right) => {
						const prioDiff = skillReviewPriority(left) - skillReviewPriority(right);
						if (prioDiff !== 0) return prioDiff;
						return left.skillId.localeCompare(right.skillId);
					});
				const rememberedOutcomes = (await readProjectVerifiedOutcomes(sessionDir, ctx.cwd)).filter(
					(outcome) => !isOutcomeForgotten(store, outcome.sessionId, outcome.turnId, outcome.verificationRecordId),
				);
				if (eligibleProposals.length === 0 && visible.length === 0 && rememberedOutcomes.length === 0) {
					const hasForgotten =
						store.skills.some((skill) => skill.forgotten) || store.forgottenOutcomeKeys.length > 0;
					ctx.ui.notify(
						hasForgotten
							? "No active skills or remembered outcomes in this project (forgotten items stay excluded; local transcripts remain on disk)."
							: "No skill drafts or skills in this project yet.",
						"info",
					);
					return;
				}
				const proposalItems = eligibleProposals.map((proposal) => ({
					proposal,
					label: formatProposalOptionLabel(proposal),
				}));
				const items = visible.map((skill) => ({ skill, label: skillListLabel(skill) }));
				const choice = await ctx.ui.select("Project skills (drafts and reviewed)", [
					...proposalItems.map((item) => item.label),
					...items.map((item) => item.label),
					...(rememberedOutcomes.length > 0 ? ["Forget remembered outcome"] : []),
					"Close",
				]);
				if (!choice || choice === "Close") return;
				const selectedProposal = proposalItems.find((item) => item.label === choice);
				if (selectedProposal) {
					const gate = lifecycle.checkVerifyGate(ctx.isIdle());
					if (gate.kind === "blocked") {
						notifyVerifyGateBlocked(ctx.ui, gate.reason);
						return;
					}
					const eligibility = inspectLatestTurnForVerification(session, ctx.cwd, {
						isForgotten: (sid, tid) => isOutcomeForgotten(store, sid, tid),
					});
					if (eligibility.kind !== "eligible") {
						ctx.ui.notify(eligibility.message, "warning");
						continue;
					}
					abortBackgroundReview();
					lifecycle.setVerifying(true);
					try {
						const action = await reviewStagedProposal(
							ctx,
							sessionDir,
							eligibility.candidate,
							selectedProposal.proposal,
							store,
						);
						if (action === "enter-manually") {
							await runManualVerifyFlow(ctx, eligibility.candidate);
						}
					} finally {
						lifecycle.setVerifying(false);
					}
					try {
						proposalStore = readProposalStoreForUi(ctx.ui, sessionDir, ctx.cwd);
						store = readProjectSkillStore(sessionDir, ctx.cwd);
						updateSkillStatus(ctx.ui, store);
						updateOutcomeStatusSafe(ctx.ui, sessionDir, ctx.cwd, store);
					} catch (error) {
						ctx.ui.notify(error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE, "error");
						return;
					}
					continue;
				}
				if (choice === "Forget remembered outcome") {
					try {
						store = await forgetRememberedOutcomeFlow(ctx, sessionDir, store, assertLease);
					} catch (error) {
						ctx.ui.notify(error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE, "error");
						return;
					}
					continue;
				}
				const selected = items.find((item) => item.label === choice);
				if (!selected) return;
				try {
					store = await reviewSingleSkill(ctx, sessionDir, store, selected.skill.skillId, assertLease);
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE, "error");
					return;
				}
			}
		},
	});
	pi.registerCommand("verify-outcome", {
		description: "Record a verified outcome and pasted evidence for the latest saved turn",
		handler: async (args, ctx) => {
			if (!learningEnabled) {
				ctx.ui.notify(
					"Learning is disabled (--no-learning). Restart without --no-learning to record verified outcomes.",
					"warning",
				);
				return;
			}
			const gate = lifecycle.checkVerifyGate(ctx.isIdle());
			if (gate.kind === "blocked") {
				notifyVerifyGateBlocked(ctx.ui, gate.reason);
				return;
			}
			if (args.trim().length > 0) {
				ctx.ui.notify("Use /verify-outcome without arguments.", "warning");
				return;
			}
			abortBackgroundReview();

			const sessionDir = session.getSessionDir();
			let initialStore: ProjectSkillStore | undefined;
			try {
				assertLease();
				if (sessionDir) {
					initialStore = readProjectSkillStore(sessionDir, ctx.cwd);
				}
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : LEASE_LOST_MESSAGE, "error");
				return;
			}

			const initialEligibility = inspectLatestTurnForVerification(session, ctx.cwd, {
				isForgotten: (sid, tid) => initialStore !== undefined && isOutcomeForgotten(initialStore, sid, tid),
			});
			if (initialEligibility.kind === "ineligible") {
				ctx.ui.notify(initialEligibility.message, "warning");
				return;
			}
			const { candidate } = initialEligibility;
			const pendingProposalStore = sessionDir ? readProposalStoreForUi(ctx.ui, sessionDir, ctx.cwd) : undefined;
			const pendingProposal = pendingProposalStore
				? getPendingOutcomeProposal(pendingProposalStore, candidate.sessionId, candidate.turnId)
				: undefined;

			lifecycle.setVerifying(true);
			try {
				if (pendingProposal && sessionDir) {
					const action = await reviewStagedProposal(ctx, sessionDir, candidate, pendingProposal, initialStore);
					if (action === "done") return;
				}
				await runManualVerifyFlow(ctx, candidate);
			} finally {
				lifecycle.setVerifying(false);
			}
		},
	});
	pi.registerCommand("review-outcome", {
		description: "Review the latest saved turn with the active model to propose a verified outcome and skill draft",
		handler: async (args, ctx) => {
			if (!learningEnabled) {
				ctx.ui.notify(
					"Learning is disabled (--no-learning). Restart without --no-learning to review outcomes.",
					"warning",
				);
				return;
			}
			const gate = lifecycle.checkVerifyGate(ctx.isIdle());
			if (gate.kind === "blocked") {
				notifyVerifyGateBlocked(ctx.ui, gate.reason);
				return;
			}
			if (args.trim().length > 0) {
				ctx.ui.notify("Use /review-outcome without arguments.", "warning");
				return;
			}
			abortBackgroundReview();

			const sessionDir = session.getSessionDir();
			if (!sessionDir) {
				ctx.ui.notify("No project storage directory for this session.", "warning");
				return;
			}
			const model = ctx.model;
			const modelRegistry = asReviewModelRegistry(ctx.modelRegistry);
			if (!model || !modelRegistry || !modelRegistry.hasConfiguredAuth(model)) {
				ctx.ui.notify("Configure a provider credential, then choose a model with /model.", "error");
				return;
			}

			let skillStore: ProjectSkillStore;
			try {
				assertLease();
				skillStore = readProjectSkillStore(sessionDir, ctx.cwd);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : LEASE_LOST_MESSAGE, "error");
				return;
			}

			const initialEligibility = inspectLatestTurnForVerification(session, ctx.cwd, {
				isForgotten: (sid, tid) => isOutcomeForgotten(skillStore, sid, tid),
			});
			if (initialEligibility.kind === "ineligible") {
				ctx.ui.notify(initialEligibility.message, "warning");
				return;
			}
			const { candidate } = initialEligibility;

			const branch = session.getBranch();
			const existingSkills = summarizeSkillsForReview(skillStore);
			const historyApproved = canRunAutomaticPostTurnReview(branch, model, (type, details) =>
				canReplayLearnedEvidence(skillStore, type, details),
			);

			abortManualReview();
			const controller = new AbortController();
			manualReviewController = controller;
			lifecycle.setVerifying(true);
			try {
				if (!historyApproved || existingSkills.length > 0) {
					const target = formatModelTarget(model);
					const scope =
						existingSkills.length > 0
							? "recent session history and project skill summaries"
							: "recent session history";
					const confirmed = await ctx.ui.confirm(
						"Share session history?",
						`Reviewing the latest turn will send ${scope} to ${target}. Continue?`,
					);
					if (!confirmed || controller.signal.aborted) return;
				}
				assertLease();
				const result = await reviewSessionOutcome({
					branch,
					model,
					modelRegistry,
					existingSkills,
					signal: controller.signal,
				});
				if (controller.signal.aborted) return;
				if (result.kind === "unavailable") {
					ctx.ui.notify(
						"Outcome review did not complete. Check the provider and retry /review-outcome.",
						"warning",
					);
					return;
				}
				try {
					assertLease();
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : LEASE_LOST_MESSAGE, "error");
					return;
				}
				if (lifecycle.isStorageFailed()) {
					ctx.ui.notify(STORAGE_FAILED_MESSAGE, "error");
					return;
				}
				const latestSkillStore = readProjectSkillStore(sessionDir, ctx.cwd);
				const recheck = inspectLatestTurnForVerification(session, ctx.cwd, {
					isForgotten: (sid, tid) => isOutcomeForgotten(latestSkillStore, sid, tid),
				});
				if (
					recheck.kind !== "eligible" ||
					recheck.candidate.sessionId !== candidate.sessionId ||
					recheck.candidate.turnId !== candidate.turnId ||
					recheck.candidate.answerId !== candidate.answerId ||
					recheck.candidate.turnEndId !== candidate.turnEndId
				) {
					ctx.ui.notify(
						recheck.kind === "ineligible"
							? recheck.message
							: "Session state changed before review completed. Run /review-outcome again.",
						"warning",
					);
					return;
				}
				if (result.kind === "none") {
					markTurnReviewed(sessionDir, ctx.cwd, candidate.sessionId, candidate.turnId, assertLease);
					ctx.ui.notify("No verified outcome found to propose for the latest turn.", "info");
					return;
				}
				const stagedStore = stageOutcomeProposal(
					sessionDir,
					ctx.cwd,
					{
						sessionId: candidate.sessionId,
						turnId: candidate.turnId,
						answerId: recheck.candidate.answerId,
						turnEndId: recheck.candidate.turnEndId,
						outcomeText: result.outcomeText,
						evidenceText: result.evidenceText,
						...(result.skill ? { skill: result.skill } : {}),
						triggerReason: "manual",
					},
					assertLease,
				);
				updateOutcomeStatus(ctx.ui, sessionDir, ctx.cwd, latestSkillStore);
				const stagedProposal = getPendingOutcomeProposal(stagedStore, candidate.sessionId, candidate.turnId);
				if (!stagedProposal) return;
				const action = await reviewStagedProposal(
					ctx,
					sessionDir,
					recheck.candidate,
					stagedProposal,
					latestSkillStore,
				);
				if (action === "enter-manually") {
					await runManualVerifyFlow(ctx, recheck.candidate);
				}
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE, "error");
			} finally {
				if (manualReviewController === controller) {
					manualReviewController = undefined;
				}
				lifecycle.setVerifying(false);
			}
		},
	});
	pi.registerMessageRenderer(RECALLED_OUTCOME_TYPE, (message) => {
		const text = typeof message.details === "string" ? message.details : LOCAL_RECALL_NOTICE;
		return new Text(terminalEvidence(text), 1, 0);
	});
	pi.registerMessageRenderer(APPLIED_SKILL_TYPE, (message) => {
		const text = typeof message.details === "string" ? message.details : LOCAL_SKILL_NOTICE;
		return new Text(terminalEvidence(text), 1, 0);
	});

	pi.on("input", async (event, ctx) => {
		abortBackgroundReview();
		const gate = lifecycle.checkInputGate(ctx.isIdle(), Boolean(event.streamingBehavior));
		if (gate.kind === "blocked") {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify(
				gate.reason === "storage-failed" ? STORAGE_FAILED_MESSAGE : "Wait for the current turn to settle.",
				"warning",
			);
			return { action: "handled" };
		}
		const sessionDir = session.getSessionDir();
		let store: ProjectSkillStore | undefined;
		try {
			if (learningEnabled && sessionDir) store = readProjectSkillStore(sessionDir, ctx.cwd);
		} catch (error) {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify(error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE, "error");
			return { action: "handled" };
		}
		if (!ctx.model || !ctx.modelRegistry.hasConfiguredAuth(ctx.model)) {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify("Configure a provider credential, then choose a model with /model.", "error");
			return { action: "handled" };
		}

		const model = ctx.model;
		const preparation = lifecycle.beginPreparation(
			model,
			(type, details) => store !== undefined && canReplayLearnedEvidence(store, type, details),
		);
		let recall: string | undefined;
		let skill: string | undefined;
		let activeSkillStatus: string | undefined;
		try {
			const target = formatModelTarget(model);
			if (
				preparation.newlyApproved.length > 0 &&
				!(await ctx.ui.confirm(
					"Share session history?",
					`This session contains file tool history or previously attached, recalled, or skill evidence. Send the conversation to ${target}? Decline to keep the draft, or use /new to start a fresh session.`,
				))
			) {
				ctx.ui.setEditorText(event.text);
				return { action: "handled" };
			}
			if (store) {
				const matchedSkill = findMatchingApprovedSkillFromStore(store, event.text);
				if (matchedSkill) {
					const skillContent = formatAppliedSkill(matchedSkill.skill, matchedSkill.activeVersion);
					if (!preparation.alreadyAppliedSkill(skillContent)) {
						const { skill: record, activeVersion, prerequisiteChange } = matchedSkill;
						const sendWithSkill = `Send with skill v${activeVersion.version}`;
						const disclosure = [
							"Use approved project skill?",
							`Send to ${target}`,
							...(prerequisiteChange
								? [
										"Changed prerequisites require confirmation before reuse.",
										...formatPrerequisiteChangeLines(prerequisiteChange),
									]
								: []),
							"",
							skillContent,
						].join("\n");
						const choice = await ctx.ui.select(disclosure, [sendWithSkill, SKIP_SKILL], {
							blockedKind: "permission",
						});
						if (choice === undefined) {
							ctx.ui.setEditorText(event.text);
							return { action: "handled" };
						}
						if (choice === sendWithSkill) {
							if (prerequisiteChange) {
								const confirmBody = [
									`Skill "${sanitizeSkillText(activeVersion.procedure.title)}" (v${activeVersion.version}) has changed prerequisites:`,
									...formatPrerequisiteChangeLines(prerequisiteChange),
									"",
									"Current prerequisites:",
									...activeVersion.procedure.prerequisites.map((item) => `- ${sanitizeSkillText(item)}`),
									"",
									"Confirm these prerequisites hold before reusing this skill?",
								].join("\n");
								if (!(await ctx.ui.confirm("Confirm changed prerequisites?", confirmBody))) {
									ctx.ui.setEditorText(event.text);
									return { action: "handled" };
								}
							}
							try {
								markSkillPrerequisitesVerified(
									sessionDir,
									ctx.cwd,
									record.skillId,
									activeVersion.version,
									assertLease,
								);
							} catch (error) {
								ctx.ui.setEditorText(event.text);
								ctx.ui.notify(error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE, "error");
								return { action: "handled" };
							}
							skill = skillContent;
							activeSkillStatus = `Active skill: v${activeVersion.version} (${record.skillId})`;
						}
					}
				} else {
					const outcome = await findVerifiedOutcome(sessionDir, ctx.cwd, event.text, session.getSessionId(), {
						skillStore: store,
					});
					if (outcome) {
						const content = formatRecall(outcome);
						if (!preparation.alreadyRecalled(content)) {
							const choice = await ctx.ui.select(
								`Share recalled outcome?\nSend to ${target}\n\n${content}`,
								[SHARE_RECALL, SKIP_RECALL],
								{ blockedKind: "permission" },
							);
							if (choice === undefined) {
								ctx.ui.setEditorText(event.text);
								return { action: "handled" };
							}
							if (choice === SHARE_RECALL) recall = content;
						}
					}
				}
			}
			lifecycle.commitPreparation(preparation, event.text, recall, skill);
			if (activeSkillStatus) {
				ctx.ui.setStatus("openfrost-skills", activeSkillStatus);
			}
			turnUi = ctx.ui;
		} catch {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify(CONSENT_REQUIRED_MESSAGE, "warning");
			return { action: "handled" };
		} finally {
			lifecycle.endPreparation();
		}
	});

	pi.on("before_agent_start", (event) => lifecycle.getBeforeAgentStartMessage(event.messageType));

	pi.on("context", (event) => lifecycle.projectContext(event.messages));

	pi.on("message_update", (_event, ctx) => ctx.ui.setStatus("openfrost", "Streaming"));
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant" || event.message.stopReason !== "error") return;
		const error = event.message.errorMessage ?? "";
		if (error === CONSENT_REQUIRED_MESSAGE || error === STORAGE_FAILED_MESSAGE || error === LEASE_LOST_MESSAGE) {
			return;
		} else if (/\b(?:401|403)\b|no api key|unauthorized|invalid api key/i.test(error)) {
			event.message.errorMessage = "Provider authorization failed. Check the configured credential and retry.";
		} else if (/\b429\b|rate limit/i.test(error)) {
			event.message.errorMessage = "Provider rate limit reached. Wait and retry.";
		} else if (/timeout|timed out/i.test(error)) {
			event.message.errorMessage = "Provider timed out. Check connectivity and retry.";
		} else {
			event.message.errorMessage =
				"Provider request failed. Check connectivity and model configuration, then retry.";
		}
	});
	pi.on("turn_end", (event) => {
		if (event.message.role !== "assistant") return;
		lifecycle.recordAssistantTurn(event.messageEntryId, event.message.stopReason === "stop");
	});
	pi.on("agent_settled", (event, ctx) => {
		try {
			const settlement = lifecycle.settle(event.aborted);
			switch (settlement.kind) {
				case "skipped-storage-failed":
					return;
				case "save-failed":
					ctx.ui.setStatus("openfrost", "Save failed · reopen after checking storage");
					return;
				case "settled": {
					if (settlement.restoreDraft && !ctx.ui.getEditorText()) {
						ctx.ui.setEditorText(settlement.restoreDraft);
					}
					if (settlement.turnId) {
						ctx.ui.setStatus("openfrost", `Last turn: ${settlement.status}`);
					}
					const sessionDir = session.getSessionDir();
					if (!learningEnabled) {
						ctx.ui.setStatus("openfrost-outcome", undefined);
						return;
					}
					if (!sessionDir) return;
					if (settlement.turnId) {
						pruneSessionProposals(
							sessionDir,
							ctx.cwd,
							session.getSessionId(),
							session.getEntries(),
							settlement.turnId,
						);
					}
					let skillStore: ProjectSkillStore | undefined;
					try {
						skillStore = readProjectSkillStore(sessionDir, ctx.cwd);
						updateSkillStatus(ctx.ui, skillStore);
					} catch {
						// Leave prior skill status untouched if storage cannot be read after settlement.
					}
					updateOutcomeStatusSafe(ctx.ui, sessionDir, ctx.cwd, skillStore);
					if (
						!event.aborted &&
						settlement.status === "saved" &&
						settlement.turnId &&
						ctx.model &&
						ctx.modelRegistry.hasConfiguredAuth(ctx.model)
					) {
						startBackgroundOutcomeReview(ctx, sessionDir, settlement.turnId, ctx.model, skillStore);
					}
				}
			}
		} finally {
			turnUi = undefined;
		}
	});

	return (model) => {
		const wasStorageFailed = lifecycle.isStorageFailed();
		try {
			const dispatch = lifecycle.authorizeDispatch(model);
			if (dispatch.kind === "started") {
				turnUi?.setStatus("openfrost", "Accepted · waiting for response");
			}
		} catch (error) {
			if (!wasStorageFailed && lifecycle.isStorageFailed()) {
				turnUi?.setStatus("openfrost", "Save failed · reopen after checking storage");
			}
			throw error;
		}
	};
}
