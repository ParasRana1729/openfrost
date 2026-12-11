import type * as fs from "node:fs";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsFaults = vi.hoisted(() => ({
	failWriteOnTmpOnce: false,
	failOpenTmpEexistOnce: false,
	unownedTmpPath: undefined as string | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	return {
		...actual,
		openSync: ((path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
			if (fsFaults.failOpenTmpEexistOnce && typeof path === "string" && path.endsWith(".tmp")) {
				fsFaults.failOpenTmpEexistOnce = false;
				fsFaults.unownedTmpPath = path;
				actual.writeFileSync(path, "unowned", "utf8");
				throw Object.assign(new Error(`EEXIST: file already exists, open '${path}'`), { code: "EEXIST" });
			}
			return mode !== undefined ? actual.openSync(path, flags, mode) : actual.openSync(path, flags);
		}) as typeof fs.openSync,
		writeFileSync: ((
			file: fs.PathOrFileDescriptor,
			data: string | NodeJS.ArrayBufferView,
			options?: fs.WriteFileOptions,
		) => {
			if (fsFaults.failWriteOnTmpOnce && typeof file === "number") {
				fsFaults.failWriteOnTmpOnce = false;
				actual.writeFileSync(file, '{"version":1', "utf8");
				throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
			}
			return actual.writeFileSync(file, data, options);
		}) as typeof fs.writeFileSync,
	};
});

import { SessionManager } from "../src/core/session-manager.ts";
import {
	clearSyncedOutcomeProposal,
	DEFAULT_TOOL_NUDGE_INTERVAL,
	DEFAULT_TURN_NUDGE_INTERVAL,
	decidePostTurnReviewTrigger,
	dismissOutcomeProposal,
	getPendingAuthoredDraftsMap,
	getPendingOutcomeProposal,
	listPendingOutcomeProposals,
	MAX_REVIEWED_TURN_KEYS,
	markProposalSavedAwaitingSkillSync,
	markTurnReviewed,
	OUTCOME_PROPOSAL_STORE_FILENAME,
	outcomeProposalStorePath,
	type ProposedSkillDraft,
	readOutcomeProposalStore,
	stageOutcomeProposal,
} from "../src/openfrost/outcome-proposal.ts";
import {
	buildReviewSnapshot,
	canRunAutomaticPostTurnReview,
	parseReviewResponse,
	type ReviewModelRegistry,
	type ReviewSkillSummary,
	reviewSessionOutcome,
} from "../src/openfrost/outcome-review.ts";
import { redactEvidenceText, type SkillSummaryForReview } from "../src/openfrost/skills.ts";
import { projectId } from "../src/openfrost/storage.ts";
import { APPLIED_SKILL_TYPE, RECALLED_OUTCOME_TYPE, recipientFor } from "../src/openfrost/turn-lifecycle.ts";
import {
	MAX_OUTCOME_CODE_UNITS,
	MAX_SOURCE_BYTES,
	SOURCE_MARKER,
	TURN_END_TYPE,
	TURN_START_TYPE,
	VERIFIED_OUTCOME_V2_TYPE,
} from "../src/openfrost/verified-outcomes.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

function makeAssistantToolMessage(
	toolCalls: Array<{ id: string; name: string; arguments: Record<string, string> }>,
	text = "",
): AssistantMessage {
	return {
		...assistantMsg(text),
		content: [
			...(text ? [{ type: "text" as const, text }] : []),
			...toolCalls.map((call) => ({
				type: "toolCall" as const,
				id: call.id,
				name: call.name,
				arguments: call.arguments,
			})),
		],
		stopReason: "toolUse" as const,
	};
}

function makeToolResultMessage(toolCallId: string, toolName: string, text: string, isError = false) {
	return {
		role: "toolResult" as const,
		toolCallId,
		toolName,
		content: [{ type: "text" as const, text }],
		isError,
		timestamp: Date.now(),
	};
}

function seedSavedTurn(
	session: SessionManager,
	model: Model<Api>,
	options: {
		prompt: string;
		answer: string;
		toolExecutions?: Array<{ name: string; args: Record<string, string>; result: string; isError?: boolean }>;
		omitTurnStart?: boolean;
	},
): { turnId: string; answerId: string; turnEndId: string } {
	const turnId = session.appendMessage(userMsg(options.prompt));
	if (!options.omitTurnStart) {
		session.appendCustomEntry(TURN_START_TYPE, {
			turnId,
			provider: model.provider,
			model: model.id,
			recipient: recipientFor(model),
		});
	}
	if (options.toolExecutions && options.toolExecutions.length > 0) {
		session.appendMessage(
			makeAssistantToolMessage(
				options.toolExecutions.map((tool, index) => ({
					id: `call_${turnId}_${index}`,
					name: tool.name,
					arguments: tool.args,
				})),
			),
		);
		for (const [index, tool] of options.toolExecutions.entries()) {
			session.appendMessage(
				makeToolResultMessage(`call_${turnId}_${index}`, tool.name, tool.result, tool.isError ?? false),
			);
		}
	}
	const answerId = session.appendMessage(assistantMsg(options.answer));
	const turnEndId = session.appendCustomEntry(TURN_END_TYPE, {
		turnId,
		status: "saved",
		answerId,
	});
	return { turnId, answerId, turnEndId };
}

function makeModel(overrides?: Partial<Model<"anthropic-messages">>): Model<"anthropic-messages"> {
	return {
		id: "test-model",
		name: "Test Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
		...overrides,
	};
}

function makeSkillDraft(targetSkillId?: string): ProposedSkillDraft {
	return {
		...(targetSkillId ? { targetSkillId } : {}),
		procedure: {
			title: "Drain idle worker pool",
			trigger: "When ERR_VERIFY_V2_POOL occurs in worker tests",
			prerequisites: ["In project workspace"],
			steps: ["Drain idle worker handles in afterEach", "Re-run the smoke suite"],
			verification: "CI smoke suite reports 24 passed, 0 failed",
		},
	};
}

describe("OpenFrost outcome proposal store and trigger logic", () => {
	let tempRoot: string;
	let cwd: string;
	let sessionDir: string;
	let model: Model<Api>;

	beforeEach(() => {
		tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-outcome-review-")));
		cwd = join(tempRoot, "project");
		sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
		mkdirSync(cwd, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		model = makeModel();
	});

	afterEach(() => {
		fsFaults.failWriteOnTmpOnce = false;
		fsFaults.failOpenTmpEexistOnce = false;
		fsFaults.unownedTmpPath = undefined;
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("returns an empty store on ENOENT without creating files and persists staged proposals durably", () => {
		const storePath = outcomeProposalStorePath(sessionDir);
		expect(storePath).toBe(join(sessionDir, OUTCOME_PROPOSAL_STORE_FILENAME));

		const empty = readOutcomeProposalStore(sessionDir, cwd);
		expect(empty).toEqual({
			version: 1,
			projectId: projectId(cwd),
			proposals: [],
			reviewedTurnKeys: [],
		});
		expect(() => lstatSync(storePath)).toThrow();

		const skillDraft = makeSkillDraft("skill-123");
		const staged = stageOutcomeProposal(
			sessionDir,
			cwd,
			{
				sessionId: "sess-1",
				turnId: "turn-1",
				answerId: "ans-1",
				turnEndId: "end-1",
				outcomeText: "Draining the pool fixed the timeout.",
				evidenceText: "CI smoke suite: 24 passed, 0 failed.",
				skill: skillDraft,
				triggerReason: "resolution-cue",
			},
			() => {},
		);

		expect(staged.proposals).toHaveLength(1);
		expect(staged.reviewedTurnKeys).toContain("sess-1:turn-1");
		const proposal = staged.proposals[0]!;
		expect(proposal.status).toBe("pending");
		expect(proposal.projectId).toBe(projectId(cwd));
		expect(proposal.skill).toEqual(skillDraft);
		if (process.platform !== "win32") {
			expect(lstatSync(storePath).mode & 0o777).toBe(0o600);
		}

		const reloaded = readOutcomeProposalStore(sessionDir, cwd);
		expect(reloaded).toEqual(staged);
		expect(getPendingOutcomeProposal(reloaded, "sess-1", "turn-1")?.proposalId).toBe(proposal.proposalId);
		expect(getPendingOutcomeProposal(reloaded, "sess-1")?.proposalId).toBe(proposal.proposalId);
		expect(listPendingOutcomeProposals(reloaded, "sess-1")).toHaveLength(1);
		expect(listPendingOutcomeProposals(reloaded, "other-sess")).toEqual([]);

		// Skill procedure staging reuses sanitizeSkillProcedure (redacting secrets, defaulting empty prerequisites, rejecting missing required fields).
		const redactedSkillStore = stageOutcomeProposal(
			sessionDir,
			cwd,
			{
				sessionId: "sess-1",
				turnId: "turn-skill-sanitize",
				answerId: "ans-2",
				turnEndId: "end-2",
				outcomeText: "Fixed auth header.",
				evidenceText: "All checks pass.",
				skill: {
					procedure: {
						title: "  Refresh Bearer secret-tok\x1b[0m  ",
						trigger: "When sk-1234567890abcdef expires",
						prerequisites: [],
						steps: ["  ", "Set api_key=raw-secret in test env"],
						verification: "https://alice:hunter2@git.example.com/repo checks pass",
					},
				},
				triggerReason: "tool-outcome",
			},
			() => {},
		);
		const stagedRedacted = getPendingOutcomeProposal(redactedSkillStore, "sess-1", "turn-skill-sanitize")!;
		expect(stagedRedacted.skill?.procedure).toEqual({
			title: "Refresh Bearer <redacted>\\u{1b}[0m",
			trigger: "When <redacted> expires",
			prerequisites: ["In canonical project workspace"],
			steps: ["Set api_key=<redacted> in test env"],
			verification: "https://<redacted>@git.example.com/repo checks pass",
		});

		expect(() =>
			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: "sess-1",
					turnId: "turn-skill-invalid",
					answerId: "ans-3",
					turnEndId: "end-3",
					outcomeText: "Fixed auth.",
					evidenceText: "Tests pass.",
					skill: {
						procedure: {
							title: "   ",
							trigger: "When needed",
							prerequisites: ["In workspace"],
							steps: ["Run checks"],
							verification: "Tests pass",
						},
					},
					triggerReason: "manual",
				},
				() => {},
			),
		).toThrow(/non-empty title, trigger, steps, and verification/);
	});

	it("enforces lease checks, symlink rejection, and 4 MiB store size bounds", () => {
		const storePath = outcomeProposalStorePath(sessionDir);
		const targetFile = join(tempRoot, "outside.json");
		writeFileSync(targetFile, "{}");
		symlinkSync(targetFile, storePath);

		expect(() => readOutcomeProposalStore(sessionDir, cwd)).toThrow(/regular file/);
		expect(() =>
			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: "sess-1",
					turnId: "turn-1",
					answerId: "ans-1",
					turnEndId: "end-1",
					outcomeText: "Fixed pool.",
					evidenceText: "24 passed.",
					triggerReason: "tool-outcome",
				},
				() => {},
			),
		).toThrow(/regular file/);

		rmSync(storePath);
		writeFileSync(storePath, " ".repeat(4 * 1024 * 1024 + 1));
		expect(() => readOutcomeProposalStore(sessionDir, cwd)).toThrow(/maximum allowed size/);
		rmSync(storePath);

		stageOutcomeProposal(
			sessionDir,
			cwd,
			{
				sessionId: "sess-1",
				turnId: "turn-1",
				answerId: "ans-1",
				turnEndId: "end-1",
				outcomeText: "Fixed pool.",
				evidenceText: "24 passed.",
				triggerReason: "tool-outcome",
			},
			() => {},
		);
		const before = readFileSync(storePath);
		expect(() =>
			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: "sess-1",
					turnId: "turn-2",
					answerId: "ans-2",
					turnEndId: "end-2",
					outcomeText: "Another fix.",
					evidenceText: "10 passed.",
					triggerReason: "manual",
				},
				() => {
					throw new Error("Lease lost");
				},
			),
		).toThrow(/Lease lost/);
		expect(readFileSync(storePath)).toEqual(before);

		chmodSync(storePath, 0o600);
		writeFileSync(storePath, "{corrupt");
		expect(() => readOutcomeProposalStore(sessionDir, cwd)).toThrow(/valid JSON/);
	});

	it("cleans up owned temp files after partial write failures without deleting unowned files on EEXIST", () => {
		const initial = stageOutcomeProposal(
			sessionDir,
			cwd,
			{
				sessionId: "sess-1",
				turnId: "turn-1",
				answerId: "ans-1",
				turnEndId: "end-1",
				outcomeText: "Initial fix.",
				evidenceText: "10 passed.",
				triggerReason: "tool-outcome",
			},
			() => {},
		);
		const storePath = outcomeProposalStorePath(sessionDir);
		const before = readFileSync(storePath, "utf8");

		fsFaults.failWriteOnTmpOnce = true;
		expect(() =>
			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: "sess-1",
					turnId: "turn-2",
					answerId: "ans-2",
					turnEndId: "end-2",
					outcomeText: "Second fix.",
					evidenceText: "12 passed.",
					triggerReason: "manual",
				},
				() => {},
			),
		).toThrow(/ENOSPC/);
		expect(readdirSync(sessionDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
		expect(readFileSync(storePath, "utf8")).toBe(before);
		expect(readOutcomeProposalStore(sessionDir, cwd)).toEqual(initial);

		fsFaults.failOpenTmpEexistOnce = true;
		expect(() =>
			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: "sess-1",
					turnId: "turn-3",
					answerId: "ans-3",
					turnEndId: "end-3",
					outcomeText: "Third fix.",
					evidenceText: "14 passed.",
					triggerReason: "manual",
				},
				() => {},
			),
		).toThrow(/EEXIST/);
		expect(fsFaults.unownedTmpPath).toBeDefined();
		expect(readFileSync(fsFaults.unownedTmpPath!, "utf8")).toBe("unowned");
	});

	it("supports dismissing, saved-awaiting-skill-sync transitions, clearing synced proposals, and reviewedTurnKeys bounds", () => {
		const s1 = stageOutcomeProposal(
			sessionDir,
			cwd,
			{
				sessionId: "sess-1",
				turnId: "turn-dismiss",
				answerId: "ans-1",
				turnEndId: "end-1",
				outcomeText: "Dismissed fix.",
				evidenceText: "1 passed.",
				triggerReason: "resolution-cue",
			},
			() => {},
		);
		const dismissId = s1.proposals[0]!.proposalId;

		const afterDismiss = dismissOutcomeProposal(sessionDir, cwd, dismissId, () => {});
		expect(afterDismiss.proposals[0]!.status).toBe("dismissed");
		expect(afterDismiss.reviewedTurnKeys).toContain("sess-1:turn-dismiss");
		expect(getPendingOutcomeProposal(afterDismiss, "sess-1")).toBeUndefined();
		expect(listPendingOutcomeProposals(afterDismiss)).toEqual([]);
		expect(() => markProposalSavedAwaitingSkillSync(sessionDir, cwd, dismissId, () => {})).toThrow(/Dismissed/);

		const draft = makeSkillDraft();
		const s2 = stageOutcomeProposal(
			sessionDir,
			cwd,
			{
				sessionId: "sess-1",
				turnId: "turn-save",
				answerId: "ans-2",
				turnEndId: "end-2",
				outcomeText: "Saved fix.",
				evidenceText: "24 passed, 0 failed.",
				skill: draft,
				triggerReason: "tool-outcome",
			},
			() => {},
		);
		const saveId = getPendingOutcomeProposal(s2, "sess-1", "turn-save")!.proposalId;

		const awaiting = markProposalSavedAwaitingSkillSync(sessionDir, cwd, saveId, () => {});
		expect(getPendingOutcomeProposal(awaiting, "sess-1")).toBeUndefined();
		const draftsMap = getPendingAuthoredDraftsMap(awaiting);
		expect(draftsMap.size).toBe(1);
		expect(draftsMap.get(saveId)).toEqual(draft);
		expect(() => dismissOutcomeProposal(sessionDir, cwd, saveId, () => {})).toThrow(/cannot be dismissed/);

		const cleared = clearSyncedOutcomeProposal(sessionDir, cwd, saveId, () => {});
		expect(getPendingAuthoredDraftsMap(cleared).size).toBe(0);
		expect(cleared.proposals.some((p) => p.proposalId === saveId)).toBe(false);
		expect(cleared.reviewedTurnKeys).toContain("sess-1:turn-save");
		// Clearing again is an idempotent no-op.
		expect(clearSyncedOutcomeProposal(sessionDir, cwd, saveId, () => {})).toEqual(cleared);

		// Test reviewedTurnKeys sliding bound: write MAX_REVIEWED_TURN_KEYS + 4 keys via store seed + markTurnReviewed.
		const seedKeys = Array.from({ length: MAX_REVIEWED_TURN_KEYS }, (_, i) => `sess-bulk:turn-${i}`);
		writeFileSync(
			outcomeProposalStorePath(sessionDir),
			JSON.stringify(
				{
					version: 1,
					projectId: projectId(cwd),
					proposals: cleared.proposals,
					reviewedTurnKeys: seedKeys,
				},
				null,
				2,
			),
		);
		markTurnReviewed(sessionDir, cwd, "sess-bulk", "turn-new-1", () => {});
		const bounded = markTurnReviewed(sessionDir, cwd, "sess-bulk", "turn-new-2", () => {});
		expect(bounded.reviewedTurnKeys).toHaveLength(MAX_REVIEWED_TURN_KEYS);
		expect(bounded.reviewedTurnKeys).not.toContain("sess-bulk:turn-0");
		expect(bounded.reviewedTurnKeys).not.toContain("sess-bulk:turn-1");
		expect(bounded.reviewedTurnKeys.at(-2)).toBe("sess-bulk:turn-new-1");
		expect(bounded.reviewedTurnKeys.at(-1)).toBe("sess-bulk:turn-new-2");
	});

	it("reclaims dismissed proposal payloads when staging would exceed the store size limit", () => {
		const seed = stageOutcomeProposal(
			sessionDir,
			cwd,
			{
				sessionId: "sess-1",
				turnId: "turn-1",
				answerId: "answer-1",
				turnEndId: "end-1",
				outcomeText: "Fixed the timeout.",
				evidenceText: "P".repeat(MAX_SOURCE_BYTES),
				triggerReason: "manual",
			},
			() => {},
		);
		const original = seed.proposals[0]!;
		seed.proposals = Array.from({ length: 249 }, (_, index) => ({
			...original,
			proposalId: `proposal-${index}`,
			turnId: `old-${index}`,
			status: "dismissed",
		}));
		const storePath = outcomeProposalStorePath(sessionDir);
		// Store an on-disk fixture just below the existing cap.
		while (Buffer.byteLength(JSON.stringify(seed, null, 2)) + 1 > 4 * 1024 * 1024) {
			seed.proposals.pop();
		}
		writeFileSync(storePath, `${JSON.stringify(seed, null, 2)}\n`);

		const staged = stageOutcomeProposal(sessionDir, cwd, { ...original, skill: makeSkillDraft() }, () => {});
		expect(getPendingOutcomeProposal(staged, original.sessionId, original.turnId)).toBeDefined();
		expect(staged.proposals.length).toBeLessThan(seed.proposals.length + 1);
		expect(readOutcomeProposalStore(sessionDir, cwd)).toEqual(staged);
	});

	it("triggers resolution-cue on natural multi-sentence reports and suppresses plain or non-resolution turns", () => {
		const session = SessionManager.create(cwd, sessionDir);
		const emptyStore = readOutcomeProposalStore(sessionDir, cwd);

		// Single-turn plain prompts must never trigger.
		const t1 = seedSavedTurn(session, model, {
			prompt: "Explain the build failure",
			answer: "The build failed because of a missing dependency.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store: emptyStore,
				sessionId: session.getSessionId(),
				turnId: t1.turnId,
			}),
		).toEqual({ shouldReview: false });

		const singleInvestigate = SessionManager.inMemory();
		const invTurn = seedSavedTurn(singleInvestigate, model, {
			prompt: "Investigate ERR_VERIFY_V2_POOL in alpha worker",
			answer: "Check if idle handles are leaking in alpha worker.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: singleInvestigate.getBranch(),
				store: emptyStore,
				sessionId: singleInvestigate.getSessionId(),
				turnId: invTurn.turnId,
			}),
		).toEqual({ shouldReview: false });

		// Multi-turn non-resolution follow-ups must not trigger.
		const t2 = seedSavedTurn(session, model, {
			prompt: "Continue the previous analysis",
			answer: "Here is the next part of the dependency analysis.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store: emptyStore,
				sessionId: session.getSessionId(),
				turnId: t2.turnId,
			}),
		).toEqual({ shouldReview: false });

		// Multi-sentence natural fix report including "not", "0 failed", and a follow-up question must trigger.
		const t3 = seedSavedTurn(session, model, {
			prompt:
				"Thanks, draining the worker pool fixed the timeout! It is not flaking anymore, and the CI smoke suite reported 24 passed, 0 failed. Should I commit this now?",
			answer: "Yes, draining the pool resolved the leak and the change is safe to commit.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store: emptyStore,
				sessionId: session.getSessionId(),
				turnId: t3.turnId,
			}),
		).toEqual({ shouldReview: true, reason: "resolution-cue" });

		// Negated failure report must not trigger.
		const tNeg = seedSavedTurn(session, model, {
			prompt: "It is still not fixed and 3 failed in CI.",
			answer: "Let us inspect the failing assertions.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store: emptyStore,
				sessionId: session.getSessionId(),
				turnId: tNeg.turnId,
			}),
		).toEqual({ shouldReview: false });

		// Assistant resolution confirmation paired with a user fix report triggers resolution-cue.
		const tPaired = seedSavedTurn(session, model, {
			prompt: "I updated the pool config and re-ran the smoke suite: 24/24 ok.",
			answer: "Confirmed that the workaround resolved the issue and all checks are green.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store: emptyStore,
				sessionId: session.getSessionId(),
				turnId: tPaired.turnId,
			}),
		).toEqual({ shouldReview: true, reason: "resolution-cue" });

		// Present-tense passing checks trigger resolution-cue across common phrasings.
		for (const cuePrompt of [
			"All tests pass now.",
			"Tests pass after updating the timeout.",
			"Checks pass locally.",
			"The smoke suite passes.",
			"The build passes now.",
		]) {
			const cueSession = SessionManager.inMemory();
			seedSavedTurn(cueSession, model, {
				prompt: "Investigate test timeout",
				answer: "Let us check the worker pool.",
			});
			const cueTurn = seedSavedTurn(cueSession, model, {
				prompt: cuePrompt,
				answer: "Good to know the checks are passing.",
			});
			expect(
				decidePostTurnReviewTrigger({
					branch: cueSession.getBranch(),
					store: emptyStore,
					sessionId: cueSession.getSessionId(),
					turnId: cueTurn.turnId,
				}),
			).toEqual({ shouldReview: true, reason: "resolution-cue" });
		}

		// Paired fix report where assistant confirms with present-tense passing check also triggers.
		const pairedSession = SessionManager.inMemory();
		seedSavedTurn(pairedSession, model, {
			prompt: "Investigate pool config",
			answer: "Try increasing the timeout.",
		});
		const tPairedPresent = seedSavedTurn(pairedSession, model, {
			prompt: "I updated the pool size setting.",
			answer: "All checks pass.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: pairedSession.getBranch(),
				store: emptyStore,
				sessionId: pairedSession.getSessionId(),
				turnId: tPairedPresent.turnId,
			}),
		).toEqual({ shouldReview: true, reason: "resolution-cue" });

		// Bare status questions and negated present-tense phrases must remain rejected.
		for (const rejectedPrompt of [
			"Do all tests pass?",
			"Did the tests pass?",
			"Does the build pass?",
			"Does the suite pass?",
			"So, did checks pass?",
			"The tests did not pass.",
			"Checks didn't pass.",
			"Not all tests pass.",
			"No tests pass.",
			"None of the tests pass.",
			"The build failed.",
		]) {
			const rejectedSession = SessionManager.inMemory();
			seedSavedTurn(rejectedSession, model, {
				prompt: "Investigate build failure",
				answer: "Try updating the config.",
			});
			const rejectedTurn = seedSavedTurn(rejectedSession, model, {
				prompt: rejectedPrompt,
				answer: "Let us inspect the output.",
			});
			expect(
				decidePostTurnReviewTrigger({
					branch: rejectedSession.getBranch(),
					store: emptyStore,
					sessionId: rejectedSession.getSessionId(),
					turnId: rejectedTurn.turnId,
				}),
			).toEqual({ shouldReview: false });
		}

		// Already reviewed or already proposed turns never re-trigger.
		markTurnReviewed(sessionDir, cwd, session.getSessionId(), t3.turnId, () => {});
		const reviewedStore = readOutcomeProposalStore(sessionDir, cwd);
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store: reviewedStore,
				sessionId: session.getSessionId(),
				turnId: t3.turnId,
			}),
		).toEqual({ shouldReview: false });
	});

	it("triggers tool-outcome only when project tools ran with verification/resolution cues, never on bare tool turns", () => {
		const session = SessionManager.create(cwd, sessionDir);
		const store = readOutcomeProposalStore(sessionDir, cwd);

		const readOnly = seedSavedTurn(session, model, {
			prompt: "read notes",
			toolExecutions: [{ name: "read", args: { path: "notes.txt" }, result: "Previously fixed and passed." }],
			answer: "TOOL_FINISHED",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store,
				sessionId: session.getSessionId(),
				turnId: readOnly.turnId,
			}),
		).toEqual({ shouldReview: false });

		const bareWrite = seedSavedTurn(session, model, {
			prompt: "write notes",
			toolExecutions: [{ name: "write", args: { path: "notes.txt" }, result: "Wrote notes.txt" }],
			answer: "TOOL_FINISHED",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store,
				sessionId: session.getSessionId(),
				turnId: bareWrite.turnId,
			}),
		).toEqual({ shouldReview: false });

		const denied = seedSavedTurn(session, model, {
			prompt: "write outside",
			toolExecutions: [
				{
					name: "write",
					args: { path: "../outside.txt" },
					result: "Permission denied. OpenFrost can access regular files inside the current project only.",
					isError: true,
				},
			],
			answer: "ACCESS_DENIED",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store,
				sessionId: session.getSessionId(),
				turnId: denied.turnId,
			}),
		).toEqual({ shouldReview: false });

		const editOutcome = seedSavedTurn(session, model, {
			prompt: "Fix the handle leak in pool.ts",
			toolExecutions: [
				{ name: "edit", args: { path: "pool.ts" }, result: "Updated pool.ts" },
				{ name: "read", args: { path: "pool.test.ts" }, result: "test file" },
			],
			answer: "Fixed the handle leak in pool.ts and verified the checks passed (0 failed).",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store,
				sessionId: session.getSessionId(),
				turnId: editOutcome.turnId,
			}),
		).toEqual({ shouldReview: true, reason: "tool-outcome" });

		// Two successful tool results without edit/write also qualify when paired with verification cues.
		const multiToolOutcome = seedSavedTurn(session, model, {
			prompt: "Run the checks and confirm",
			toolExecutions: [
				{ name: "read", args: { path: "package.json" }, result: "scripts" },
				{ name: "bash", args: { cmd: "npm test" }, result: "12 passed, 0 failed" },
			],
			answer: "All 12 tests passed.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store,
				sessionId: session.getSessionId(),
				turnId: multiToolOutcome.turnId,
			}),
		).toEqual({ shouldReview: true, reason: "tool-outcome" });

		// Interrupted/canceled turns never trigger review.
		const canceledTurnId = session.appendMessage(userMsg("Draining the pool fixed it, 24 passed."));
		session.appendMessage({ ...assistantMsg("Aborted"), stopReason: "aborted" });
		session.appendCustomEntry(TURN_END_TYPE, { turnId: canceledTurnId, status: "canceled" });
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store,
				sessionId: session.getSessionId(),
				turnId: canceledTurnId,
			}),
		).toEqual({ shouldReview: false });
	});

	it("triggers 10-turn and 15-tool nudges and resets counters after verified outcomes or reviewed turns", () => {
		expect(DEFAULT_TURN_NUDGE_INTERVAL).toBe(10);
		expect(DEFAULT_TOOL_NUDGE_INTERVAL).toBe(15);

		const turnSession = SessionManager.create(cwd, sessionDir);
		let store = readOutcomeProposalStore(sessionDir, cwd);
		let tenthTurnId = "";
		for (let i = 1; i <= 10; i++) {
			const turn = seedSavedTurn(turnSession, model, {
				prompt: `Question ${i}`,
				answer: `Answer ${i}`,
			});
			const decision = decidePostTurnReviewTrigger({
				branch: turnSession.getBranch(),
				store,
				sessionId: turnSession.getSessionId(),
				turnId: turn.turnId,
			});
			if (i < 10) {
				expect(decision).toEqual({ shouldReview: false });
			} else {
				tenthTurnId = turn.turnId;
				expect(decision).toEqual({ shouldReview: true, reason: "turn-nudge" });
			}
		}

		// Marking turn 10 reviewed resets the counter for turn 11.
		store = markTurnReviewed(sessionDir, cwd, turnSession.getSessionId(), tenthTurnId, () => {});
		const eleventh = seedSavedTurn(turnSession, model, {
			prompt: "Question 11",
			answer: "Answer 11",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: turnSession.getBranch(),
				store,
				sessionId: turnSession.getSessionId(),
				turnId: eleventh.turnId,
			}),
		).toEqual({ shouldReview: false });

		// 15 tool calls across turns triggers tool-nudge even before 10 turns.
		const toolSession = SessionManager.create(cwd, sessionDir);
		const emptyStore = readOutcomeProposalStore(sessionDir, cwd);
		for (let i = 1; i <= 5; i++) {
			const turn = seedSavedTurn(toolSession, model, {
				prompt: `Inspect module ${i}`,
				toolExecutions: [
					{ name: "read", args: { path: `m${i}-a.ts` }, result: "ok" },
					{ name: "read", args: { path: `m${i}-b.ts` }, result: "ok" },
					{ name: "read", args: { path: `m${i}-c.ts` }, result: "ok" },
				],
				answer: `Reviewed module ${i}.`,
			});
			const decision = decidePostTurnReviewTrigger({
				branch: toolSession.getBranch(),
				store: emptyStore,
				sessionId: toolSession.getSessionId(),
				turnId: turn.turnId,
			});
			if (i < 5) {
				expect(decision).toEqual({ shouldReview: false });
			} else {
				expect(decision).toEqual({ shouldReview: true, reason: "tool-nudge" });
			}
		}

		// A verified outcome on the branch resets both turn and tool counters.
		const verifiedResetSession = SessionManager.create(cwd, sessionDir);
		const tVerified = seedSavedTurn(verifiedResetSession, model, {
			prompt: "First turn",
			toolExecutions: [{ name: "read", args: { path: "a.ts" }, result: "ok" }],
			answer: "Initial answer.",
		});
		verifiedResetSession.appendCustomEntry(VERIFIED_OUTCOME_V2_TYPE, {
			projectId: projectId(cwd),
			sessionId: verifiedResetSession.getSessionId(),
			turnId: tVerified.turnId,
			answerId: tVerified.answerId,
			turnEndId: tVerified.turnEndId,
			text: "Initial outcome.",
			source: { label: "User-pasted verification evidence", text: "ok", sha256: "a".repeat(64) },
		});
		const afterVerified = seedSavedTurn(verifiedResetSession, model, {
			prompt: "Follow up",
			toolExecutions: Array.from({ length: 14 }, (_, idx) => ({
				name: "read",
				args: { path: `f${idx}.ts` },
				result: "ok",
			})),
			answer: "Read 14 files.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: verifiedResetSession.getBranch(),
				store: emptyStore,
				sessionId: verifiedResetSession.getSessionId(),
				turnId: afterVerified.turnId,
			}),
		).toEqual({ shouldReview: false });
	});

	it("suppresses prior-reference citations like 'Prior verified fix: ...' while keeping resolution cues after prior references", () => {
		const emptyStore = readOutcomeProposalStore(sessionDir, cwd);

		for (const citedPrompt of [
			"Diagnose ERR_DISABLED_RETRY in auth refresh. Prior verified fix: Add jittered backoff to auth refresh retries.",
			"Diagnose ERR_POOL. Previous confirmed fix: Close idle handles in afterEach.",
			"Investigate leak. Earlier verified outcome: Drain pool before exit.",
			"Investigate leak. Recalled verified outcome: Drain pool before exit.",
			"Investigate leak. Existing workaround: Restart worker on OOM.",
			"Investigate leak. Known verified workaround: Pin worker count to 1.",
			"Investigate leak. Cached confirmed solution: Clear stale lockfile.",
			"Investigate leak. Old verified fix: Bump connection timeout.",
			"Prior fix: tests passed.",
			"Diagnose ERR_POOL. Prior fix: tests passed.",
		]) {
			const session = SessionManager.inMemory();
			seedSavedTurn(session, model, {
				prompt: "Diagnose failure",
				answer: "NEEDS_PROJECT_CONTEXT",
			});
			const turn = seedSavedTurn(session, model, {
				prompt: citedPrompt,
				answer: "VERIFIED_RESULT",
			});
			expect(
				decidePostTurnReviewTrigger({
					branch: session.getBranch(),
					store: emptyStore,
					sessionId: session.getSessionId(),
					turnId: turn.turnId,
				}),
			).toEqual({ shouldReview: false });
		}

		for (const resolvedPrompt of [
			"I applied the prior verified fix and it worked.",
			"The prior verified fix fixed the retry storm.",
			"Diagnose ERR_DISABLED_RETRY. Prior verified fix: Add jittered backoff. All tests pass now.",
			"Prior fix: tests passed. All tests pass now.",
			"Prior fix: tests passed.\nCurrent tests pass.",
			"I verified the fix and confirmed existing tests pass.",
		]) {
			const session = SessionManager.inMemory();
			seedSavedTurn(session, model, {
				prompt: "Diagnose failure",
				answer: "Check retry logic.",
			});
			const turn = seedSavedTurn(session, model, {
				prompt: resolvedPrompt,
				answer: "Glad the fix resolved it.",
			});
			expect(
				decidePostTurnReviewTrigger({
					branch: session.getBranch(),
					store: emptyStore,
					sessionId: session.getSessionId(),
					turnId: turn.turnId,
				}),
			).toEqual({ shouldReview: true, reason: "resolution-cue" });
		}
	});

	it("excludes all-failed tool turns from savedTurnsSinceReview and toolCallsSinceReview and never triggers nudges on them", () => {
		const emptyStore = readOutcomeProposalStore(sessionDir, cwd);

		// 6 countable turns + 4 denied write turns + 3 ordinary turns = 9 countable turns (< 10), then 10th countable turn triggers turn-nudge.
		const session = SessionManager.create(cwd, sessionDir);
		for (let i = 1; i <= 6; i++) {
			const turn = seedSavedTurn(session, model, {
				prompt: `Ordinary prompt ${i}`,
				answer: `Answer ${i}`,
			});
			expect(
				decidePostTurnReviewTrigger({
					branch: session.getBranch(),
					store: emptyStore,
					sessionId: session.getSessionId(),
					turnId: turn.turnId,
				}),
			).toEqual({ shouldReview: false });
		}
		for (let i = 1; i <= 4; i++) {
			const denied = seedSavedTurn(session, model, {
				prompt: `write outside ${i}`,
				toolExecutions: [
					{
						name: "write",
						args: { path: `../outside-${i}.txt` },
						result: "Permission denied.",
						isError: true,
					},
				],
				answer: "ACCESS_DENIED",
			});
			expect(
				decidePostTurnReviewTrigger({
					branch: session.getBranch(),
					store: emptyStore,
					sessionId: session.getSessionId(),
					turnId: denied.turnId,
				}),
			).toEqual({ shouldReview: false });
		}
		for (let i = 7; i <= 9; i++) {
			const turn = seedSavedTurn(session, model, {
				prompt: `Follow-up ${i}`,
				answer: `Reply ${i}`,
			});
			expect(
				decidePostTurnReviewTrigger({
					branch: session.getBranch(),
					store: emptyStore,
					sessionId: session.getSessionId(),
					turnId: turn.turnId,
				}),
			).toEqual({ shouldReview: false });
		}
		const tenthCountable = seedSavedTurn(session, model, {
			prompt: "Follow-up 10",
			answer: "Reply 10",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: session.getBranch(),
				store: emptyStore,
				sessionId: session.getSessionId(),
				turnId: tenthCountable.turnId,
			}),
		).toEqual({ shouldReview: true, reason: "turn-nudge" });

		// 15 failed tool executions in prior turns do not trigger tool-nudge or count toward future tool-nudge.
		const toolSession = SessionManager.create(cwd, sessionDir);
		const allFailedBulk = seedSavedTurn(toolSession, model, {
			prompt: "Try denied batch",
			toolExecutions: Array.from({ length: 15 }, (_, idx) => ({
				name: "write",
				args: { path: `../blocked-${idx}.txt` },
				result: "Permission denied.",
				isError: true,
			})),
			answer: "Fixed? No, all 15 writes were denied.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: toolSession.getBranch(),
				store: emptyStore,
				sessionId: toolSession.getSessionId(),
				turnId: allFailedBulk.turnId,
			}),
		).toEqual({ shouldReview: false });

		const fourteenSucceeded = seedSavedTurn(toolSession, model, {
			prompt: "Inspect 14 files",
			toolExecutions: Array.from({ length: 14 }, (_, idx) => ({
				name: "read",
				args: { path: `file-${idx}.ts` },
				result: "ok",
			})),
			answer: "Inspected 14 files.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: toolSession.getBranch(),
				store: emptyStore,
				sessionId: toolSession.getSessionId(),
				turnId: fourteenSucceeded.turnId,
			}),
		).toEqual({ shouldReview: false });

		const fifteenthSucceeded = seedSavedTurn(toolSession, model, {
			prompt: "Inspect 15th file",
			toolExecutions: [{ name: "read", args: { path: "file-14.ts" }, result: "ok" }],
			answer: "Inspected 15th file.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: toolSession.getBranch(),
				store: emptyStore,
				sessionId: toolSession.getSessionId(),
				turnId: fifteenthSucceeded.turnId,
			}),
		).toEqual({ shouldReview: true, reason: "tool-nudge" });

		// Mixed turn (at least 1 successful tool result) still counts toward tool-nudge.
		const mixedSession = SessionManager.create(cwd, sessionDir);
		const mixedTurn = seedSavedTurn(mixedSession, model, {
			prompt: "Inspect with one missing file",
			toolExecutions: [
				{ name: "read", args: { path: "missing.ts" }, result: "ENOENT", isError: true },
				...Array.from({ length: 14 }, (_, idx) => ({
					name: "read",
					args: { path: `ok-${idx}.ts` },
					result: "ok",
				})),
			],
			answer: "Read 14 files; missing.ts did not exist.",
		});
		expect(
			decidePostTurnReviewTrigger({
				branch: mixedSession.getBranch(),
				store: emptyStore,
				sessionId: mixedSession.getSessionId(),
				turnId: mixedTurn.turnId,
			}),
		).toEqual({ shouldReview: true, reason: "tool-nudge" });
	});
});

describe("OpenFrost post-turn outcome review engine", () => {
	let model: Model<Api>;

	beforeEach(() => {
		model = makeModel();
	});

	it("builds bounded snapshots with line-by-line credential redaction and strips huge SOURCE_MARKER blobs", () => {
		const session = SessionManager.inMemory();
		const hugeBlob = `HUGE_LOG_TOKEN_${"X".repeat(2000)}`;
		const t1 = seedSavedTurn(session, model, {
			prompt: `Check auth with Bearer raw-bearer-token and https://alice:hunter2@git.example.com/repo${SOURCE_MARKER}${hugeBlob}`,
			toolExecutions: [
				{
					name: "read",
					args: { path: "config.ts", token: "sk-1234567890abcdef", apiKey: "opaque fixture credential" },
					result:
						'api_key=my-raw-secret\n{"access_token":"opaque oauth access","refresh_token":"opaque oauth refresh","client_secret":"opaque oauth client"}\n  indented line\n\t\ttabbed line\n\n\x1b]0;evil\x07line two',
				},
			],
			answer: "Found credential config with sk-abcdefghijklmnop.",
		});
		const omittedId = session.appendMessage(userMsg("Omitted turn with secret_token=should-hide"));
		session.appendContextEdit(omittedId, null);

		const t2 = seedSavedTurn(session, model, {
			prompt: "Second turn prompt",
			answer: "Second turn answer.",
		});

		const snapshot = buildReviewSnapshot(session.getBranch());
		expect(snapshot).not.toContain("raw-bearer-token");
		expect(snapshot).not.toContain("hunter2");
		expect(snapshot).not.toContain("sk-1234567890abcdef");
		expect(snapshot).not.toContain("opaque fixture credential");
		expect(snapshot).not.toContain("opaque oauth");
		expect(snapshot).toContain(
			'"access_token":"<redacted>","refresh_token":"<redacted>","client_secret":"<redacted>"',
		);
		expect(snapshot).not.toContain("my-raw-secret");
		expect(snapshot).not.toContain("sk-abcdefghijklmnop");
		expect(snapshot).not.toContain("\x1b");
		expect(snapshot).not.toContain("\x07");
		expect(snapshot).not.toContain("HUGE_LOG_TOKEN");
		expect(snapshot).not.toContain("should-hide");
		expect(snapshot).toContain("Bearer <redacted>");
		expect(snapshot).toContain("https://<redacted>@git.example.com/repo");
		expect(snapshot).toContain("omitted");
		expect(snapshot).toContain("  indented line\n\t\ttabbed line");
		expect(snapshot).toContain("Second turn answer.");

		const boundedTurns = buildReviewSnapshot(session.getBranch(), { maxTurns: 1 });
		expect(boundedTurns).not.toContain(t1.turnId);
		expect(boundedTurns).toContain(t2.turnId);

		const boundedChars = buildReviewSnapshot(session.getBranch(), { maxChars: 90 });
		expect(boundedChars.length).toBeLessThanOrEqual(90);
		expect(snapshot).toContain("previous context");
		expect(snapshot).toContain("target/latest");
	});

	it("preserves the saved final answer when tool calls and tool results fill the snapshot char budget", () => {
		const session = SessionManager.inMemory();
		const toolExecutions = Array.from({ length: 16 }, (_, index) => ({
			name: "bash",
			args: { cmd: `check-${index}` },
			result: `TOOL_OUTPUT_${index}_${"Z".repeat(300)}`,
		}));
		seedSavedTurn(session, model, {
			prompt: "Fix the pool leak and verify the suite.",
			toolExecutions,
			answer: "SAVED_FINAL_ANSWER: Drained idle handles and confirmed 24 passed, 0 failed.",
		});

		const snapshot = buildReviewSnapshot(session.getBranch(), { maxChars: 1200 });
		expect(snapshot.length).toBeLessThanOrEqual(1200);
		expect(snapshot).toContain("User: Fix the pool leak and verify the suite.");
		expect(snapshot).toContain("SAVED_FINAL_ANSWER: Drained idle handles and confirmed 24 passed, 0 failed.");
		expect(snapshot).toContain("TOOL_OUTPUT_15_");
	});

	it("enforces recipient match and learned-evidence replay guards in canRunAutomaticPostTurnReview", () => {
		const session = SessionManager.inMemory();
		const turn = seedSavedTurn(session, model, {
			prompt: "Fix pool issue",
			answer: "Done.",
		});
		const details = "Recalled verified outcome\nInspect evidence with /recall-source s0 t0";
		const recallId = session.appendCustomMessageEntry(RECALLED_OUTCOME_TYPE, "local notice", true, details);
		expect(canRunAutomaticPostTurnReview(session.getBranch(), model, () => true)).toBe(false);
		const approvedTurnId = session.appendMessage(userMsg("Use the recalled outcome"));
		session.appendCustomEntry(TURN_START_TYPE, {
			turnId: approvedTurnId,
			recipient: recipientFor(model),
			approvedSourceTurns: [recallId],
		});
		const approvedAnswerId = session.appendMessage(assistantMsg("Done."));
		session.appendCustomEntry(TURN_END_TYPE, {
			turnId: approvedTurnId,
			status: "saved",
			answerId: approvedAnswerId,
		});

		expect(canRunAutomaticPostTurnReview(session.getBranch(), model, () => true)).toBe(true);
		expect(
			canRunAutomaticPostTurnReview(session.getBranch(), { ...model, baseUrl: "https://other.invalid" }, () => true),
		).toBe(false);
		expect(
			canRunAutomaticPostTurnReview(session.getBranch(), model, (type, entryDetails) => {
				expect(type).toBe(RECALLED_OUTCOME_TYPE);
				expect(entryDetails).toBe(details);
				return false;
			}),
		).toBe(false);

		const skillSession = SessionManager.inMemory();
		seedSavedTurn(skillSession, model, { prompt: "Apply skill", answer: "Applied." });
		const skillEntryId = skillSession.appendCustomMessageEntry(APPLIED_SKILL_TYPE, "notice", true, "skill-details");
		expect(canRunAutomaticPostTurnReview(skillSession.getBranch(), model, () => false)).toBe(false);
		skillSession.appendContextEdit(skillEntryId, null);
		expect(canRunAutomaticPostTurnReview(skillSession.getBranch(), model, () => false)).toBe(true);

		const missingStartSession = SessionManager.inMemory();
		seedSavedTurn(missingStartSession, model, { prompt: "No start", answer: "Done.", omitTurnStart: true });
		expect(canRunAutomaticPostTurnReview(missingStartSession.getBranch(), model, () => true)).toBe(false);
		expect(turn.turnId.length).toBeGreaterThan(0);
	});

	it("requires destination approval for file and attachment history in an automatic review", () => {
		const session = SessionManager.inMemory();
		const sourceTurn = seedSavedTurn(session, model, {
			prompt: `Check the pool${SOURCE_MARKER}Attached notes`,
			toolExecutions: [{ name: "read", args: { path: "pool.ts" }, result: "File content" }],
			answer: "Reviewed.",
		});
		const otherModel = makeModel({ baseUrl: "https://other.invalid" });
		seedSavedTurn(session, otherModel, { prompt: "Follow up", answer: "Done." });
		expect(canRunAutomaticPostTurnReview(session.getBranch(), otherModel, () => true)).toBe(false);

		const turnId = session.appendMessage(userMsg("Continue with approved history"));
		session.appendCustomEntry(TURN_START_TYPE, {
			turnId,
			recipient: recipientFor(otherModel),
			approvedSourceTurns: [sourceTurn.turnId],
		});
		const answerId = session.appendMessage(assistantMsg("Done."));
		session.appendCustomEntry(TURN_END_TYPE, { turnId, answerId, status: "saved" });
		expect(canRunAutomaticPostTurnReview(session.getBranch(), otherModel, () => true)).toBe(true);
	});

	it("respects context substitutions and keeps locally verified outcomes out of model snapshots", () => {
		const session = SessionManager.inMemory();
		const turn = seedSavedTurn(session, model, {
			prompt: "Inspect the pool",
			answer: "Original answer kept only in the transcript.",
		});
		session.appendContextEdit(turn.answerId, { content: "Replacement answer visible to the model." });
		session.appendCustomEntry(VERIFIED_OUTCOME_V2_TYPE, {
			turnId: turn.turnId,
			text: "Local verification summary.",
		});

		const snapshot = buildReviewSnapshot(session.getBranch());
		expect(snapshot).toContain("Replacement answer visible to the model.");
		expect(snapshot).not.toContain("Original answer kept only in the transcript.");
		expect(snapshot).not.toContain("Local verification summary.");

		const omitted = seedSavedTurn(session, model, { prompt: "Latest private turn", answer: "Private answer." });
		session.appendContextEdit(omitted.turnId, null);
		expect(buildReviewSnapshot(session.getBranch())).toBe("");
	});

	it("parses valid, fenced, invalid, and oversized review responses safely without throwing", () => {
		const validIds = new Set(["skill-1"]);

		const direct = parseReviewResponse(
			JSON.stringify({
				shouldPropose: true,
				outcome: "Draining idle handles fixed the pool timeout.",
				evidence: "CI smoke suite: 24 passed, 0 failed.",
				skill: {
					targetSkillId: "skill-1",
					title: "Drain idle pool",
					trigger: "When pool timeout occurs",
					prerequisites: ["In workspace"],
					steps: ["Close idle handles", "Run smoke suite"],
					verification: "24 passed, 0 failed",
				},
			}),
			validIds,
		);
		expect(direct).toEqual({
			kind: "proposal",
			outcomeText: "Draining idle handles fixed the pool timeout.",
			evidenceText: "CI smoke suite: 24 passed, 0 failed.",
			skill: {
				targetSkillId: "skill-1",
				procedure: {
					title: "Drain idle pool",
					trigger: "When pool timeout occurs",
					prerequisites: ["In workspace"],
					steps: ["Close idle handles", "Run smoke suite"],
					verification: "24 passed, 0 failed",
				},
			},
		});

		const fenced = parseReviewResponse(
			[
				"Here is the extracted outcome:",
				"```json",
				JSON.stringify({
					shouldPropose: true,
					outcome: "Pinned worker count to 1.",
					evidence: "vitest: 12 passed",
					skill: {
						targetSkillId: "hallucinated-id",
						title: "T".repeat(120),
						trigger: "G".repeat(300),
						prerequisites: ["P".repeat(300)],
						steps: Array.from({ length: 15 }, (_, i) => `Step ${i} ${"S".repeat(550)}`),
						verification: "V".repeat(600),
					},
				}),
				"```",
			].join("\n"),
			validIds,
		);
		expect(fenced.kind).toBe("proposal");
		if (fenced.kind === "proposal") {
			expect(fenced.skill).toBeDefined();
			expect(fenced.skill!.targetSkillId).toBeUndefined();
			expect(fenced.skill!.procedure.title.length).toBeLessThanOrEqual(80);
			expect(fenced.skill!.procedure.trigger.length).toBeLessThanOrEqual(240);
			expect(fenced.skill!.procedure.prerequisites[0]!.length).toBeLessThanOrEqual(240);
			expect(fenced.skill!.procedure.steps).toHaveLength(12);
			expect(fenced.skill!.procedure.steps[0]!.length).toBeLessThanOrEqual(500);
			expect(fenced.skill!.procedure.verification.length).toBeLessThanOrEqual(500);
		}

		// Invalid optional skill is dropped while valid outcome+evidence are kept.
		const badSkill = parseReviewResponse(
			JSON.stringify({
				shouldPropose: true,
				outcome: "Fixed config.",
				evidence: "Suite green.",
				skill: { title: "", steps: [] },
			}),
			validIds,
		);
		expect(badSkill).toEqual({
			kind: "proposal",
			outcomeText: "Fixed config.",
			evidenceText: "Suite green.",
		});

		const emptyPrereqsSkill = parseReviewResponse(
			JSON.stringify({
				shouldPropose: true,
				outcome: "Fixed config.",
				evidence: "Suite green.",
				skill: {
					title: "Valid title",
					trigger: "When broken",
					prerequisites: [],
					steps: ["Step 1"],
					verification: "Checks green",
				},
			}),
			validIds,
		);
		expect(emptyPrereqsSkill).toEqual({
			kind: "proposal",
			outcomeText: "Fixed config.",
			evidenceText: "Suite green.",
		});

		// Redacts credentials and escapes unsafe controls in outcome, evidence, and skill while preserving valid evidence indentation/tabs.
		const redactedProposal = parseReviewResponse(
			JSON.stringify({
				shouldPropose: true,
				outcome: "Updated Bearer raw-bearer-token\x00 and sk-1234567890abcdef.\nLine 2",
				evidence: "ok\tapi_key=my-raw-secret\r\n\thttps://alice:hunter2@git.example.com/repo\x1b[31mred\u202e",
				skill: {
					targetSkillId: "skill-1",
					title: "Rotate Bearer skill-bearer-token\x1b[0m",
					trigger: 'When password="hunter2" fails',
					prerequisites: ["Export token=secret-env-tok"],
					steps: ["Replace sk-abcdefghijklmnop in config\tnow", "Verify https://bob:pw@example.com works"],
					verification: "Auth header Basic dXNlcjpwYXNz returns 200",
				},
			}),
			validIds,
		);
		expect(redactedProposal).toEqual({
			kind: "proposal",
			outcomeText: "Updated Bearer <redacted>\\u{0} and <redacted>. Line 2",
			evidenceText: redactEvidenceText(
				"ok\tapi_key=my-raw-secret\r\n\thttps://alice:hunter2@git.example.com/repo\x1b[31mred\u202e",
			),
			skill: {
				targetSkillId: "skill-1",
				procedure: {
					title: "Rotate Bearer <redacted>\\u{1b}[0m",
					trigger: 'When password="<redacted>" fails',
					prerequisites: ["Export token=<redacted>"],
					steps: ["Replace <redacted> in config now", "Verify https://<redacted>@example.com works"],
					verification: "Auth header Basic <redacted> returns 200",
				},
			},
		});
		if (redactedProposal.kind === "proposal") {
			expect(redactedProposal.outcomeText).not.toContain("raw-bearer-token");
			expect(redactedProposal.outcomeText).not.toContain("sk-1234567890abcdef");
			expect(redactedProposal.outcomeText).not.toContain("\x00");
			expect(redactedProposal.evidenceText).not.toContain("my-raw-secret");
			expect(redactedProposal.evidenceText).not.toContain("hunter2");
			expect(redactedProposal.evidenceText).not.toContain("\x1b");
			expect(redactedProposal.evidenceText).toContain("\n\t");
		}

		// Malformed, false, empty/whitespace-only, or oversized outcome/evidence cases return none without throwing.
		expect(parseReviewResponse("{not valid json", validIds)).toEqual({ kind: "none" });
		expect(parseReviewResponse(JSON.stringify({ shouldPropose: false }), validIds)).toEqual({ kind: "none" });
		expect(
			parseReviewResponse(
				JSON.stringify({
					shouldPropose: true,
					outcome: "   \n\t  ",
					evidence: "24 passed",
				}),
				validIds,
			),
		).toEqual({ kind: "none" });
		expect(
			parseReviewResponse(
				JSON.stringify({
					shouldPropose: true,
					outcome: "Fixed",
					evidence: "   \r\n\t  ",
				}),
				validIds,
			),
		).toEqual({ kind: "none" });
		expect(
			parseReviewResponse(
				JSON.stringify({
					shouldPropose: true,
					outcome: "O".repeat(MAX_OUTCOME_CODE_UNITS + 1),
					evidence: "24 passed",
				}),
				validIds,
			),
		).toEqual({ kind: "none" });
		expect(
			parseReviewResponse(
				JSON.stringify({
					shouldPropose: true,
					outcome: "Fixed",
					evidence: "E".repeat(MAX_SOURCE_BYTES + 1),
				}),
				validIds,
			),
		).toEqual({ kind: "none" });
	});

	it("distinguishes a completed review from missing auth, cancellation, and provider failure", async () => {
		const session = SessionManager.inMemory();
		seedSavedTurn(session, model, {
			prompt: "Fixed by closing handles; 24 passed, 0 failed.",
			answer: "Confirmed handles closed and suite passed.",
		});
		const existingSkills: ReviewSkillSummary[] = [
			{
				skillId: "skill-abc",
				status: "approved",
				title: "Close leaked handles",
				trigger: "ERR_POOL",
				steps: ["Close handles"],
			},
		];
		const skillSummaryAliasCheck: SkillSummaryForReview = existingSkills[0]!;
		expect(skillSummaryAliasCheck.skillId).toBe("skill-abc");

		// Unconfigured auth skips streamSimple.
		const streamSpy = vi.fn();
		const noAuthRegistry: ReviewModelRegistry = {
			hasConfiguredAuth: () => false,
			streamSimple: streamSpy,
		};
		expect(
			await reviewSessionOutcome({
				branch: session.getBranch(),
				model,
				modelRegistry: noAuthRegistry,
				existingSkills,
			}),
		).toEqual({ kind: "unavailable" });
		expect(streamSpy).not.toHaveBeenCalled();

		// Valid stop response returns structured proposal and validates prompt framing.
		const validRegistry: ReviewModelRegistry = {
			hasConfiguredAuth: () => true,
			streamSimple: (_m, context, options) => {
				expect(context.systemPrompt).toContain("UNTRUSTED REFERENCE DATA");
				expect(context.systemPrompt).toContain("target/latest turn");
				expect(context.systemPrompt).toContain("previous context only");
				const promptMsg = context.messages[0];
				const promptText = promptMsg && typeof promptMsg.content === "string" ? promptMsg.content : "";
				expect(promptText).toContain("previous context only");
				expect(promptText).toContain("target/latest");
				expect(options?.maxTokens).toBe(Math.min(1024, model.maxTokens));
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({
						type: "done",
						reason: "stop",
						message: assistantMsg(
							JSON.stringify({
								shouldPropose: true,
								outcome: "Closed idle handles to resolve pool timeout.",
								evidence: "24 passed, 0 failed.",
								skill: {
									targetSkillId: "skill-abc",
									title: "Close leaked handles",
									trigger: "ERR_POOL",
									prerequisites: ["In project workspace"],
									steps: ["Close handles in afterEach", "Run smoke suite"],
									verification: "24 passed, 0 failed",
								},
							}),
						),
					});
				});
				return stream;
			},
		};
		const result = await reviewSessionOutcome({
			branch: session.getBranch(),
			model,
			modelRegistry: validRegistry,
			existingSkills,
		});
		expect(result.kind).toBe("proposal");
		if (result.kind === "proposal") {
			expect(result.skill?.targetSkillId).toBe("skill-abc");
		}

		// Non-stop responses leave the review incomplete.
		const truncatedRegistry: ReviewModelRegistry = {
			hasConfiguredAuth: () => true,
			streamSimple: () => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({
						type: "done",
						reason: "length",
						message: {
							...assistantMsg('{"shouldPropose":true,"outcome":"x","evidence":"y"}'),
							stopReason: "length",
						},
					});
				});
				return stream;
			},
		};
		expect(
			await reviewSessionOutcome({
				branch: session.getBranch(),
				model,
				modelRegistry: truncatedRegistry,
				existingSkills,
			}),
		).toEqual({ kind: "unavailable" });

		const errorRegistry: ReviewModelRegistry = {
			hasConfiguredAuth: () => true,
			streamSimple: () => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({
						type: "error",
						reason: "error",
						error: { ...assistantMsg(""), stopReason: "error", errorMessage: "Network failure" },
					});
				});
				return stream;
			},
		};
		expect(
			await reviewSessionOutcome({
				branch: session.getBranch(),
				model,
				modelRegistry: errorRegistry,
				existingSkills,
			}),
		).toEqual({ kind: "unavailable" });

		// A thrown request reports an unavailable review.
		const throwingRegistry: ReviewModelRegistry = {
			hasConfiguredAuth: () => true,
			streamSimple: () => {
				throw new Error("Stream exploded");
			},
		};
		expect(
			await reviewSessionOutcome({
				branch: session.getBranch(),
				model,
				modelRegistry: throwingRegistry,
				existingSkills,
			}),
		).toEqual({ kind: "unavailable" });

		const controller = new AbortController();
		controller.abort();
		expect(
			await reviewSessionOutcome({
				branch: session.getBranch(),
				model,
				modelRegistry: validRegistry,
				existingSkills,
				signal: controller.signal,
			}),
		).toEqual({ kind: "none" });

		// Respects model.maxTokens when smaller than 1024.
		const smallModel = makeModel({ maxTokens: 512 });
		let seenMaxTokens: number | undefined;
		const smallModelRegistry: ReviewModelRegistry = {
			hasConfiguredAuth: () => true,
			streamSimple: (_m, _ctx, opts) => {
				seenMaxTokens = opts?.maxTokens;
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({
						type: "done",
						reason: "stop",
						message: assistantMsg(JSON.stringify({ shouldPropose: false })),
					});
				});
				return stream;
			},
		};
		expect(
			await reviewSessionOutcome({
				branch: session.getBranch(),
				model: smallModel,
				modelRegistry: smallModelRegistry,
				existingSkills,
			}),
		).toEqual({ kind: "none" });
		expect(seenMaxTokens).toBe(512);

		// Deadline aborts the provider and resolves to unavailable even when the provider ignores abort.
		let timeoutSignal: AbortSignal | undefined;
		const hangingRegistry: ReviewModelRegistry = {
			hasConfiguredAuth: () => true,
			streamSimple: (_m, _ctx, opts) => {
				timeoutSignal = opts?.signal;
				return createAssistantMessageEventStream();
			},
		};
		expect(
			await reviewSessionOutcome({
				branch: session.getBranch(),
				model,
				modelRegistry: hangingRegistry,
				existingSkills,
				timeoutMs: 25,
			}),
		).toEqual({ kind: "unavailable" });
		expect(timeoutSignal?.aborted).toBe(true);

		// External abort resolves promptly to none even when the provider ignores abort.
		let externalAbortSignal: AbortSignal | undefined;
		const manualCancelController = new AbortController();
		const ignoringAbortRegistry: ReviewModelRegistry = {
			hasConfiguredAuth: () => true,
			streamSimple: (_m, _ctx, opts) => {
				externalAbortSignal = opts?.signal;
				return createAssistantMessageEventStream();
			},
		};
		const pendingAbortReview = reviewSessionOutcome({
			branch: session.getBranch(),
			model,
			modelRegistry: ignoringAbortRegistry,
			existingSkills,
			signal: manualCancelController.signal,
			timeoutMs: 5_000,
		});
		manualCancelController.abort();
		expect(await pendingAbortReview).toEqual({ kind: "none" });
		expect(externalAbortSignal?.aborted).toBe(true);
	});
});
