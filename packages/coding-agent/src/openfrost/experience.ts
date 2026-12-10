import { existsSync, mkdirSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionUIContext } from "../core/extensions/index.ts";
import type { SessionManager } from "../core/session-manager.ts";
import { pathsEqual } from "../utils/paths.ts";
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
	revertSkillVersion,
	SKILL_STORE_FILENAME,
	type SkillRecord,
	sanitizeSkillText,
	syncProjectSkills,
} from "./skills.ts";
import {
	APPLIED_SKILL_TYPE,
	CONSENT_REQUIRED_MESSAGE,
	LEASE_LOST_MESSAGE,
	LOCAL_RECALL_NOTICE,
	LOCAL_SKILL_NOTICE,
	lastTurnState,
	RECALLED_OUTCOME_TYPE,
	STORAGE_FAILED_MESSAGE,
	TurnLifecycle,
} from "./turn-lifecycle.ts";
import {
	inspectLatestTurnForVerification,
	MAX_OUTCOME_CODE_UNITS,
	readProjectVerifiedOutcomes,
	recordVerifiedOutcomeV2,
	VERIFICATION_SOURCE_LABEL,
	validateEvidenceText,
	validateOutcomeText,
} from "./verified-outcomes.ts";

const SHARE_RECALL = "Send with recalled outcome";
const SKIP_RECALL = "Send without recalled outcome";
const SKIP_SKILL = "Send without skill";
const DISPLAY_OUTCOME_LIMIT = 600;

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

	pi.on("session_start", async (_event, ctx) => {
		ctx.ui.setStatus("openfrost", sessionStatus(session));
		if (!learningEnabled) {
			ctx.ui.setStatus("openfrost-skills", "Learning disabled");
			return;
		}
		const sessionDir = session.getSessionDir();
		if (!sessionDir) return;
		try {
			const { store } = await syncProjectSkills(sessionDir, ctx.cwd, assertLease);
			updateSkillStatus(ctx.ui, store);
		} catch (error) {
			const message = error instanceof Error ? error.message : "Failed to inspect project skill drafts.";
			ctx.ui.notify(message, "warning");
		}
	});
	pi.on("session_before_switch", (event, ctx) => {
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

	pi.registerCommand("archive", {
		description: "Remove this session from active history",
		handler: async (_args, ctx) => {
			const file = session.getSessionFile();
			if (!ctx.isIdle() || !file || !existsSync(file)) {
				return ctx.ui.notify("Open an idle, saved session to archive it.", "warning");
			}
			if (!(await ctx.ui.confirm("Archive this session?", "The JSONL will be moved out of active project history.")))
				return;
			const result = await ctx.newSession({
				withSession: async (next) => {
					assertLease();
					const directory = `${dirname(file)}.archive`;
					mkdirSync(directory, { recursive: true, mode: 0o700 });
					renameSync(file, join(directory, basename(file)));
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
			try {
				assertLease();
				store = (await syncProjectSkills(sessionDir, ctx.cwd, assertLease)).store;
				updateSkillStatus(ctx.ui, store);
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
				if (visible.length === 0 && rememberedOutcomes.length === 0) {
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
				const items = visible.map((skill) => ({ skill, label: skillListLabel(skill) }));
				const choice = await ctx.ui.select("Project skills (drafts and reviewed)", [
					...items.map((item) => item.label),
					...(rememberedOutcomes.length > 0 ? ["Forget remembered outcome"] : []),
					"Close",
				]);
				if (!choice || choice === "Close") return;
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
				if (gate.reason === "storage-failed") {
					ctx.ui.notify(STORAGE_FAILED_MESSAGE, "error");
				} else if (gate.reason === "verifying") {
					ctx.ui.notify("Finish or cancel the active outcome verification first.", "warning");
				} else {
					ctx.ui.notify("Wait for the current turn to settle.", "warning");
				}
				return;
			}
			if (args.trim().length > 0) {
				ctx.ui.notify("Use /verify-outcome without arguments.", "warning");
				return;
			}

			const sessionDir = session.getSessionDir();
			let initialStore: ProjectSkillStore | undefined;
			try {
				assertLease();
				if (sessionDir) initialStore = readProjectSkillStore(sessionDir, ctx.cwd);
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

			lifecycle.setVerifying(true);
			try {
				const outcomeTitle = [
					`Verify outcome for turn ${candidate.turnId} (saved answer ${candidate.answerId})`,
					`Saved answer: ${formatAnswerPreview(candidate.answerText)}`,
					`What worked and how did you check it? (max ${MAX_OUTCOME_CODE_UNITS} chars)`,
					"Omit credentials and redact sensitive material before entering text.",
				].join("\n");

				let outcomeDraft = "";
				let outcomeText: string | undefined;
				while (true) {
					const entered = await ctx.ui.editor(outcomeTitle, outcomeDraft);
					if (entered === undefined) return;
					const validated = validateOutcomeText(entered);
					if (validated.ok) {
						outcomeText = validated.text;
						break;
					}
					ctx.ui.notify(validated.message, "warning");
					outcomeDraft = entered;
				}

				const evidenceTitle = [
					`Supporting evidence for turn ${candidate.turnId} (${VERIFICATION_SOURCE_LABEL})`,
					"Paste a short excerpt (test result or before/after observation, max 16 KiB UTF-8).",
					"Omit credentials and redact sensitive material before entering text. Evidence stays in the local transcript.",
				].join("\n");

				let evidenceDraft = "";
				let evidenceText: string | undefined;
				let evidenceBytes = 0;
				let evidenceSha256 = "";
				while (true) {
					const entered = await ctx.ui.editor(evidenceTitle, evidenceDraft);
					if (entered === undefined) return;
					const validated = validateEvidenceText(entered);
					if (validated.ok) {
						evidenceText = validated.text;
						evidenceBytes = validated.bytes;
						evidenceSha256 = validated.sha256;
						break;
					}
					ctx.ui.notify(validated.message, "warning");
					evidenceDraft = entered;
				}

				const reviewPrompt = [
					"Save verified outcome locally?",
					`Turn: session ${candidate.sessionId}, turn ${candidate.turnId} (answer ${candidate.answerId})`,
					`Outcome: ${terminalEvidence(outcomeText)}`,
					`Evidence: ${VERIFICATION_SOURCE_LABEL} (${evidenceBytes} bytes · SHA-256 ${evidenceSha256})`,
					"The evidence excerpt stays in the local transcript. Only the outcome summary and source references can be offered later for consent.",
				].join("\n");
				const choice = await ctx.ui.select(reviewPrompt, ["Cancel", "Save verified outcome locally"], {
					blockedKind: "permission",
				});
				if (choice !== "Save verified outcome locally") return;

				let latestStore: ProjectSkillStore | undefined;
				try {
					if (sessionDir) latestStore = readProjectSkillStore(sessionDir, ctx.cwd);
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE, "error");
					return;
				}

				const result = recordVerifiedOutcomeV2({
					session,
					cwd: ctx.cwd,
					expected: candidate,
					outcomeText,
					evidenceText,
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
						return;
					case "save-failed":
						ctx.ui.setStatus("openfrost", "Save failed · reopen after checking storage");
						ctx.ui.notify(STORAGE_FAILED_MESSAGE, "error");
						return;
					case "saved": {
						if (sessionDir) {
							try {
								const { store } = await syncProjectSkills(sessionDir, ctx.cwd, assertLease);
								updateSkillStatus(ctx.ui, store);
							} catch {
								ctx.ui.notify(
									"Verified outcome saved locally. Skill drafting failed and can be retried through /skills or relaunch.",
									"warning",
								);
								return;
							}
						}
						ctx.ui.notify(
							`Verified outcome saved locally for turn ${candidate.turnId} (record ${result.verificationRecordId}).`,
							"info",
						);
						return;
					}
				}
			} finally {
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
		const gate = lifecycle.checkInputGate(ctx.isIdle(), Boolean(event.streamingBehavior));
		if (gate.kind === "blocked") {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify(
				gate.reason === "storage-failed" ? STORAGE_FAILED_MESSAGE : "Wait for the current turn to settle.",
				"warning",
			);
			return { action: "handled" };
		}
		if (!ctx.model || !ctx.modelRegistry.hasConfiguredAuth(ctx.model)) {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify("Configure a provider credential, then choose a model with /model.", "error");
			return { action: "handled" };
		}

		const model = ctx.model;
		const sessionDir = session.getSessionDir();
		let store: ProjectSkillStore | undefined;
		try {
			if (learningEnabled && sessionDir) store = readProjectSkillStore(sessionDir, ctx.cwd);
		} catch (error) {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify(error instanceof Error ? error.message : STORAGE_FAILED_MESSAGE, "error");
			return { action: "handled" };
		}
		const preparation = lifecycle.beginPreparation(
			model,
			(type, details) => store !== undefined && canReplayLearnedEvidence(store, type, details),
		);
		let recall: string | undefined;
		let skill: string | undefined;
		let activeSkillStatus: string | undefined;
		try {
			const url = URL.parse(model.baseUrl);
			const endpoint = url ? ` (${url.origin}${url.pathname})` : "";
			const target = `${model.provider}/${model.id}${endpoint}`;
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
				case "settled":
					if (settlement.restoreDraft && !ctx.ui.getEditorText()) {
						ctx.ui.setEditorText(settlement.restoreDraft);
					}
					if (settlement.turnId) {
						ctx.ui.setStatus("openfrost", `Last turn: ${settlement.status}`);
					}
					if (learningEnabled && session.getSessionDir()) {
						try {
							updateSkillStatus(ctx.ui, readProjectSkillStore(session.getSessionDir(), ctx.cwd));
						} catch {
							// Leave prior skill status untouched if storage cannot be read after settlement.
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
