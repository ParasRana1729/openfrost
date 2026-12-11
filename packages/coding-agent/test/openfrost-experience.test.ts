import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { describe, expect, test, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import {
	type BeforeAgentStartEventResult,
	type ContextEventResult,
	createExtensionRuntime,
	loadExtensionFromFactory,
} from "../src/core/extensions/index.ts";
import { type CustomMessage, convertToLlm } from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { registerExperience } from "../src/openfrost/experience.ts";
import * as outcomeProposalModule from "../src/openfrost/outcome-proposal.ts";
import {
	getPendingOutcomeProposal,
	OUTCOME_PROPOSAL_STORE_FILENAME,
	readOutcomeProposalStore,
	stageOutcomeProposal,
} from "../src/openfrost/outcome-proposal.ts";
import * as recallModule from "../src/openfrost/recall.ts";
import * as skillsModule from "../src/openfrost/skills.ts";
import {
	approveSkillProposal,
	declineSkillProposal,
	disableSkillVersion,
	forgetOutcome,
	forgetSkill,
	formatEditableProcedure,
	getActiveSkillVersion,
	proposeSkillUpdate,
	readProjectSkillStore,
	revertSkillVersion,
	SKILL_STORE_FILENAME,
	syncProjectSkills,
} from "../src/openfrost/skills.ts";
import { projectId } from "../src/openfrost/storage.ts";
import {
	APPLIED_SKILL_TYPE,
	CONSENT_REQUIRED_MESSAGE,
	LEASE_LOST_MESSAGE,
	LOCAL_RECALL_NOTICE,
	LOCAL_SKILL_NOTICE,
	lastTurnState,
	RECALLED_OUTCOME_TYPE,
	recipientFor,
	STORAGE_FAILED_MESSAGE,
	TurnLifecycle,
} from "../src/openfrost/turn-lifecycle.ts";
import {
	MAX_OUTCOME_CODE_UNITS,
	MAX_SOURCE_BYTES,
	MODEL_REVIEW_SOURCE_LABEL,
	SOURCE_MARKER,
	TURN_END_TYPE,
	TURN_START_TYPE,
	VERIFICATION_SOURCE_LABEL,
	VERIFIED_OUTCOME_TYPE,
	VERIFIED_OUTCOME_V2_TYPE,
} from "../src/openfrost/verified-outcomes.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

describe("registerExperience adapter", () => {
	test("accepts a plain prompt without attachment or outcome commands", async () => {
		const session = SessionManager.inMemory();
		let dispatch: ReturnType<typeof registerExperience> | undefined;
		const extension = await loadExtensionFromFactory(
			(pi) => {
				dispatch = registerExperience(pi, session, () => {});
			},
			process.cwd(),
			createEventBus(),
			createExtensionRuntime(),
		);
		expect([...extension.commands.keys()]).toEqual([
			"archive",
			"recall-source",
			"skills",
			"verify-outcome",
			"review-outcome",
		]);
		const model = getModel("anthropic", "claude-sonnet-4-5");
		const ui = { confirm: vi.fn(), setStatus: vi.fn() };
		const context = {
			cwd: process.cwd(),
			ui,
			model,
			modelRegistry: { hasConfiguredAuth: () => true },
			isIdle: () => true,
		};
		const input = extension.handlers.get("input")![0];
		const text = "Explain the build failure";
		expect(await input({ text }, context)).toBeUndefined();
		expect(ui.confirm).not.toHaveBeenCalled();
		const turnId = session.appendMessage(userMsg(text));
		expect(() => dispatch!(model)).not.toThrow();
		expect(ui.setStatus).toHaveBeenCalledWith("openfrost", "Accepted · waiting for response");
		expect(session.getEntries().at(-1)).toMatchObject({
			customType: TURN_START_TYPE,
			data: { turnId, provider: model.provider, model: model.id },
		});
	});

	test("blocks a restored attachment without approval metadata and rechecks the effective endpoint", async () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg(`Earlier prompt${SOURCE_MARKER}{"text":"fixture"}`));
		let dispatch: ReturnType<typeof registerExperience> | undefined;
		const extension = await loadExtensionFromFactory(
			(pi) => {
				dispatch = registerExperience(pi, session, () => {});
			},
			process.cwd(),
			createEventBus(),
			createExtensionRuntime(),
		);
		const model = getModel("anthropic", "claude-sonnet-4-5");
		expect(() => dispatch!(model)).toThrow("Evidence sharing was blocked");

		const ui = {
			confirm: vi.fn().mockResolvedValue(false),
			setEditorText: vi.fn(),
			notify: vi.fn(),
			setStatus: vi.fn(),
		};
		const context = {
			cwd: process.cwd(),
			ui,
			model,
			modelRegistry: { hasConfiguredAuth: () => true },
			isIdle: () => true,
		};
		const input = extension.handlers.get("input")![0];
		expect(await input({ text: "Follow up" }, context)).toEqual({ action: "handled" });
		expect(ui.setEditorText).toHaveBeenCalledWith("Follow up");
		expect(() => dispatch!(model)).toThrow("Evidence sharing was blocked");

		ui.confirm.mockResolvedValue(true);
		await input({ text: "Follow up" }, context);
		session.appendMessage(userMsg("Follow up"));
		expect(() => dispatch!({ ...model, baseUrl: "https://example.invalid" })).toThrow("Evidence sharing was blocked");
		expect(() => dispatch!(model)).not.toThrow();
	});

	test("keeps legacy notices local and requires consent only for projected history", () => {
		const session = SessionManager.inMemory();
		const userId = session.appendMessage(userMsg(`Earlier prompt${SOURCE_MARKER}{"text":"fixture"}`));
		const older = session.appendCustomMessageEntry(RECALLED_OUTCOME_TYPE, LOCAL_RECALL_NOTICE, true);
		const hidden = session.appendCustomMessageEntry(RECALLED_OUTCOME_TYPE, LOCAL_RECALL_NOTICE, true, "hidden");
		session.appendContextEdit(userId, { content: "Earlier prompt" });
		session.appendContextEdit(hidden, null);
		const lifecycle = new TurnLifecycle(session, () => {});
		const model = getModel("anthropic", "claude-sonnet-4-5");
		const prep = lifecycle.beginPreparation(model, () => true);
		expect(prep.newlyApproved).toEqual([]);
		lifecycle.commitPreparation(prep, "Follow up");
		const turnId = session.appendMessage(userMsg("Follow up"));
		expect(lifecycle.projectContext(session.buildSessionContext().messages)?.messages).toEqual([
			expect.objectContaining({ role: "user", content: "Earlier prompt" }),
			expect.objectContaining({ role: "user" }),
		]);
		expect(lifecycle.authorizeDispatch(model)).toEqual({ kind: "started", turnId });
		expect(session.getBranch().map((entry) => entry.id)).toContain(older);
		expect(session.getBranch().map((entry) => entry.id)).toContain(hidden);
	});

	test("offers verified recall, projects details only after consent, and restores draft on failed dispatch", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-recall-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			const prior = SessionManager.create(cwd, sessionDir);
			const sourceText = "ERR_POOL_EXHAUSTED: leaked test handles\n";
			const sourceSha256 = createHash("sha256").update(sourceText, "utf8").digest("hex");
			const priorTurnId = prior.appendMessage(userMsg("Investigate ERR_POOL_EXHAUSTED"));
			prior.appendCustomEntry(TURN_START_TYPE, {
				turnId: priorTurnId,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				source: { label: "worker.log", text: sourceText, sha256: sourceSha256 },
			});
			const priorAnswerId = prior.appendMessage(assistantMsg("Close leaked handles in afterEach."));
			prior.appendCustomEntry(TURN_END_TYPE, { turnId: priorTurnId, status: "saved", answerId: priorAnswerId });
			prior.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
				projectId: projectId(cwd),
				sessionId: prior.getSessionId(),
				turnId: priorTurnId,
				answerId: priorAnswerId,
				sourceSha256,
				text: "Closed leaked handles in afterEach.",
			});

			const current = SessionManager.create(cwd, sessionDir);
			let dispatch: ReturnType<typeof registerExperience> | undefined;
			const extension = await loadExtensionFromFactory(
				(pi) => {
					dispatch = registerExperience(pi, current, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const model = getModel("anthropic", "claude-sonnet-4-5");
			const ui = {
				select: vi.fn().mockResolvedValue("Send with recalled outcome"),
				getEditorText: () => "",
				setEditorText: vi.fn(),
				setStatus: vi.fn(),
			};
			const ctx = {
				cwd,
				ui,
				model,
				modelRegistry: { hasConfiguredAuth: () => true },
				isIdle: () => true,
			};
			const input = extension.handlers.get("input")![0];
			expect(await input({ text: "Fix ERR_POOL_EXHAUSTED" }, ctx)).toBeUndefined();
			expect(ui.select).toHaveBeenCalledTimes(1);

			const beforeAgentStart = extension.handlers.get("before_agent_start")![0];
			const injected = (await beforeAgentStart(
				{ type: "before_agent_start", messageType: "user", prompt: "" },
				ctx,
			)) as BeforeAgentStartEventResult | undefined;
			expect(injected?.message).toMatchObject({
				customType: RECALLED_OUTCOME_TYPE,
				content: LOCAL_RECALL_NOTICE,
				display: true,
			});
			expect(typeof injected?.message?.details).toBe("string");

			const contextHandler = extension.handlers.get("context")![0];
			const customMsg: CustomMessage = {
				role: "custom",
				customType: RECALLED_OUTCOME_TYPE,
				content: LOCAL_RECALL_NOTICE,
				details: injected!.message!.details,
				display: true,
				timestamp: 0,
			};
			const projected = (await contextHandler({ type: "context", messages: [customMsg] }, ctx)) as
				| ContextEventResult
				| undefined;
			expect(projected?.messages?.[0]).toMatchObject({ content: injected!.message!.details });

			current.appendMessage(userMsg("Fix ERR_POOL_EXHAUSTED"));
			current.appendCustomMessageEntry(RECALLED_OUTCOME_TYPE, LOCAL_RECALL_NOTICE, true, injected!.message!.details);
			expect(() => dispatch!(model)).not.toThrow();

			await extension.handlers.get("agent_settled")![0]({ type: "agent_settled", aborted: false }, ctx);
			expect(ui.setEditorText).toHaveBeenCalledWith("Fix ERR_POOL_EXHAUSTED");
			expect(ui.setStatus).toHaveBeenCalledWith("openfrost", "Last turn: failed");
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test.each([STORAGE_FAILED_MESSAGE, LEASE_LOST_MESSAGE])(
		"keeps local recovery guidance on dispatch failure",
		async (errorMessage) => {
			const extension = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, SessionManager.inMemory(), () => {});
				},
				process.cwd(),
				createEventBus(),
				createExtensionRuntime(),
			);
			const message = { ...assistantMsg(""), stopReason: "error", errorMessage };
			await extension.handlers.get("message_end")![0]({ type: "message_end", message }, {});
			expect(message.errorMessage).toBe(errorMessage);
		},
	);

	test("stock conversation conversion excludes recalled details saved by OpenFrost", () => {
		const recalled: CustomMessage = {
			role: "custom",
			customType: RECALLED_OUTCOME_TYPE,
			content: LOCAL_RECALL_NOTICE,
			details: "Protected outcome and source identifiers",
			display: true,
			timestamp: 0,
		};
		expect(convertToLlm([recalled])).toEqual([
			{
				role: "user",
				content: [{ type: "text", text: recalled.content }],
				timestamp: 0,
			},
		]);
	});

	test("stock conversation conversion excludes applied skill details saved by OpenFrost", () => {
		const applied: CustomMessage = {
			role: "custom",
			customType: APPLIED_SKILL_TYPE,
			content: LOCAL_SKILL_NOTICE,
			details: "Approved project skill (v1) secret steps and provenance",
			display: true,
			timestamp: 0,
		};
		expect(convertToLlm([applied])).toEqual([
			{
				role: "user",
				content: [{ type: "text", text: LOCAL_SKILL_NOTICE }],
				timestamp: 0,
			},
		]);
	});

	test("discloses approved skill version before dispatch, confirms changed prerequisites, enforces cross-provider consent, and honors learning-disabled mode", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-reuse-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			const prior = SessionManager.create(cwd, sessionDir);
			const sourceText = "ERR_POOL_EXHAUSTED: leaked test handles\n";
			const sourceSha256 = createHash("sha256").update(sourceText, "utf8").digest("hex");
			const priorTurnId = prior.appendMessage(userMsg("Investigate ERR_POOL_EXHAUSTED in worker pool"));
			prior.appendCustomEntry(TURN_START_TYPE, {
				turnId: priorTurnId,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				source: { label: "worker.log", text: sourceText, sha256: sourceSha256 },
			});
			const priorAnswerId = prior.appendMessage(assistantMsg("Close leaked handles in afterEach."));
			prior.appendCustomEntry(TURN_END_TYPE, { turnId: priorTurnId, status: "saved", answerId: priorAnswerId });
			prior.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
				projectId: projectId(cwd),
				sessionId: prior.getSessionId(),
				turnId: priorTurnId,
				answerId: priorAnswerId,
				sourceSha256,
				text: "Closed leaked handles in afterEach.",
			});

			const synced = await syncProjectSkills(sessionDir, cwd, () => {});
			const skillId = synced.store.skills[0]!.skillId;
			approveSkillProposal(sessionDir, cwd, skillId, () => {});

			const modelA = getModel("anthropic", "claude-sonnet-4-5");
			const modelB = { ...modelA, baseUrl: "https://other-provider.invalid/v1" };

			// 1. Fresh session discloses v1 before dispatch, sends without skill when chosen, and injects APPLIED_SKILL_TYPE when approved.
			const current = SessionManager.create(cwd, sessionDir);
			let dispatch: ReturnType<typeof registerExperience> | undefined;
			const extension = await loadExtensionFromFactory(
				(pi) => {
					dispatch = registerExperience(pi, current, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);

			const ui = {
				select: vi.fn(),
				confirm: vi.fn(),
				getEditorText: () => "",
				setEditorText: vi.fn(),
				setStatus: vi.fn(),
				notify: vi.fn(),
			};
			const ctx = {
				cwd,
				ui,
				model: modelA,
				modelRegistry: { hasConfiguredAuth: () => true },
				isIdle: () => true,
			};
			const input = extension.handlers.get("input")![0];

			// Escape restores draft without committing preparation.
			ui.select.mockResolvedValueOnce(undefined);
			expect(await input({ text: "Fix ERR_POOL_EXHAUSTED in worker pool" }, ctx)).toEqual({ action: "handled" });
			expect(ui.setEditorText).toHaveBeenCalledWith("Fix ERR_POOL_EXHAUSTED in worker pool");
			expect(ui.select.mock.calls[0]![0]).toContain("(v1)");
			expect(ui.select.mock.calls[0]![0]).toContain(`${modelA.provider}/${modelA.id}`);
			expect(ui.select.mock.calls[0]![1]).toEqual(["Send with skill v1", "Send without skill"]);

			// Approve skill v1.
			ui.select.mockResolvedValueOnce("Send with skill v1");
			expect(await input({ text: "Fix ERR_POOL_EXHAUSTED in worker pool" }, ctx)).toBeUndefined();
			expect(ui.select).toHaveBeenCalledTimes(2); // No second L1 recall prompt!

			const beforeAgentStart = extension.handlers.get("before_agent_start")![0];
			const injected = (await beforeAgentStart(
				{ type: "before_agent_start", messageType: "user", prompt: "" },
				ctx,
			)) as BeforeAgentStartEventResult | undefined;
			expect(injected?.message).toMatchObject({
				customType: APPLIED_SKILL_TYPE,
				content: LOCAL_SKILL_NOTICE,
				display: true,
			});
			expect(String(injected?.message?.details)).toContain("(v1)");
			expect(String(injected?.message?.details)).toContain("Close leaked handles in afterEach.");

			const contextHandler = extension.handlers.get("context")![0];
			const customSkillMsg: CustomMessage = {
				role: "custom",
				customType: APPLIED_SKILL_TYPE,
				content: LOCAL_SKILL_NOTICE,
				details: injected!.message!.details,
				display: true,
				timestamp: 0,
			};
			const projected = (await contextHandler({ type: "context", messages: [customSkillMsg] }, ctx)) as
				| ContextEventResult
				| undefined;
			expect(projected?.messages?.[0]).toMatchObject({ content: injected!.message!.details });

			current.appendMessage(userMsg("Fix ERR_POOL_EXHAUSTED in worker pool"));
			current.appendCustomMessageEntry(APPLIED_SKILL_TYPE, LOCAL_SKILL_NOTICE, true, injected!.message!.details);
			expect(() => dispatch!(modelA)).not.toThrow();
			const turn1AnswerId = current.appendMessage(assistantMsg("Applied v1 fix."));
			extension.handlers.get("turn_end")![0](
				{ type: "turn_end", message: assistantMsg("Applied v1 fix."), messageEntryId: turn1AnswerId },
				ctx,
			);
			await extension.handlers.get("agent_settled")![0]({ type: "agent_settled", aborted: false }, ctx);

			// 2. Switching to another provider/endpoint asks cross-provider replay consent for the applied skill history.
			ui.confirm.mockResolvedValueOnce(false);
			expect(await input({ text: "Follow up on worker pool" }, { ...ctx, model: modelB })).toEqual({
				action: "handled",
			});
			expect(ui.confirm).toHaveBeenCalledWith(
				"Share session history?",
				expect.stringContaining(`${modelB.provider}/${modelB.id}`),
			);
			expect(() => dispatch!(modelB)).toThrow(CONSENT_REQUIRED_MESSAGE);

			// 3. Updating skill to v2 with changed prerequisites triggers changed-prerequisite confirmation before reuse.
			const v1Proc = readProjectSkillStore(sessionDir, cwd).skills[0]!.versions[0]!.procedure;
			proposeSkillUpdate(
				sessionDir,
				cwd,
				skillId,
				{
					...v1Proc,
					prerequisites: [...v1Proc.prerequisites, "Node >= 22"],
					steps: ["Updated v2 step: close pool handles."],
				},
				() => {},
			);
			approveSkillProposal(sessionDir, cwd, skillId, () => {});

			const fresh2 = SessionManager.create(cwd, sessionDir);
			let dispatch2: ReturnType<typeof registerExperience> | undefined;
			const ext2 = await loadExtensionFromFactory(
				(pi) => {
					dispatch2 = registerExperience(pi, fresh2, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const input2 = ext2.handlers.get("input")![0];
			ui.select.mockResolvedValueOnce("Send with skill v2");
			ui.confirm.mockResolvedValueOnce(false);
			expect(await input2({ text: "Fix ERR_POOL_EXHAUSTED in worker pool" }, ctx)).toEqual({ action: "handled" });
			expect(ui.confirm).toHaveBeenLastCalledWith(
				"Confirm changed prerequisites?",
				expect.stringContaining("+ Prerequisites: Node >= 22"),
			);
			expect(readProjectSkillStore(sessionDir, cwd).skills[0]!.verifiedPrerequisites?.version).toBe(1);

			// Confirming changed prerequisites permits v2 dispatch and records v2 verification.
			ui.select.mockResolvedValueOnce("Send with skill v2");
			ui.confirm.mockResolvedValueOnce(true);
			expect(await input2({ text: "Fix ERR_POOL_EXHAUSTED in worker pool" }, ctx)).toBeUndefined();
			expect(readProjectSkillStore(sessionDir, cwd).skills[0]!.verifiedPrerequisites?.version).toBe(2);
			fresh2.appendMessage(userMsg("Fix ERR_POOL_EXHAUSTED in worker pool"));
			const injected2 = (await ext2.handlers.get("before_agent_start")![0](
				{ type: "before_agent_start", messageType: "user", prompt: "" },
				ctx,
			)) as BeforeAgentStartEventResult | undefined;
			fresh2.appendCustomMessageEntry(APPLIED_SKILL_TYPE, LOCAL_SKILL_NOTICE, true, injected2!.message!.details);
			expect(() => dispatch2!(modelA)).not.toThrow();

			// 4. Learning-disabled mode skips startup skill sync, skips skill/recall prompts, and displays Learning disabled.
			const disabledDir = join(tempRoot, "disabled-project");
			const disabledSessionDir = join(tempRoot, "home", "projects", projectId(disabledDir));
			mkdirSync(disabledDir, { recursive: true });
			mkdirSync(disabledSessionDir, { recursive: true });
			const disabledPrior = SessionManager.create(disabledDir, disabledSessionDir);
			const dTurn = disabledPrior.appendMessage(userMsg("Investigate ERR_POOL_EXHAUSTED in worker pool"));
			disabledPrior.appendCustomEntry(TURN_START_TYPE, {
				turnId: dTurn,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				source: { label: "worker.log", text: sourceText, sha256: sourceSha256 },
			});
			const dAnswer = disabledPrior.appendMessage(assistantMsg("Close leaked handles."));
			disabledPrior.appendCustomEntry(TURN_END_TYPE, { turnId: dTurn, status: "saved", answerId: dAnswer });
			disabledPrior.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
				projectId: projectId(disabledDir),
				sessionId: disabledPrior.getSessionId(),
				turnId: dTurn,
				answerId: dAnswer,
				sourceSha256,
				text: "Closed leaked handles.",
			});

			const disabledCurrent = SessionManager.create(cwd, sessionDir);
			let disabledDispatch: ReturnType<typeof registerExperience> | undefined;
			const disabledExt = await loadExtensionFromFactory(
				(pi) => {
					disabledDispatch = registerExperience(pi, disabledCurrent, () => {}, { learningEnabled: false });
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const disabledUi = {
				select: vi.fn(),
				confirm: vi.fn(),
				setEditorText: vi.fn(),
				setStatus: vi.fn(),
				notify: vi.fn(),
			};
			const disabledCtx = {
				cwd,
				ui: disabledUi,
				model: modelA,
				modelRegistry: { hasConfiguredAuth: () => true },
				isIdle: () => true,
			};
			await disabledExt.handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, disabledCtx);
			expect(disabledUi.setStatus).toHaveBeenCalledWith("openfrost-skills", "Learning disabled");

			// Even with approved skill v2 in skills.json, learning-disabled mode sends plain prompt without disclosure.
			expect(
				await disabledExt.handlers.get("input")![0]({ text: "Fix ERR_POOL_EXHAUSTED in worker pool" }, disabledCtx),
			).toBeUndefined();
			expect(disabledUi.select).not.toHaveBeenCalled();
			expect(
				await disabledExt.handlers.get("before_agent_start")![0](
					{ type: "before_agent_start", messageType: "user", prompt: "" },
					disabledCtx,
				),
			).toBeUndefined();
			disabledCurrent.appendMessage(userMsg("Fix ERR_POOL_EXHAUSTED in worker pool"));
			expect(() => disabledDispatch!(modelA)).not.toThrow();

			// On a clean project with no skills.json yet, --no-learning startup never writes skills.json.
			const cleanSession = SessionManager.create(disabledDir, disabledSessionDir);
			const cleanExt = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, cleanSession, () => {}, { learningEnabled: false });
				},
				disabledDir,
				createEventBus(),
				createExtensionRuntime(),
			);
			await cleanExt.handlers.get("session_start")![0](
				{ type: "session_start", reason: "startup" },
				{ ...disabledCtx, cwd: disabledDir },
			);
			expect(() => readFileSync(join(disabledSessionDir, SKILL_STORE_FILENAME), "utf8")).toThrow();
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("discovers existing outcomes on session_start and reviews drafts via /skills without altering source transcripts", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-skills-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			const prior = SessionManager.create(cwd, sessionDir);
			const sourceText = "ERR_POOL_EXHAUSTED: leaked test handles\x1b]0;title\x07\n".replace("\x1b]0;title\x07", "");
			const sourceSha256 = createHash("sha256").update(sourceText, "utf8").digest("hex");
			const priorTurnId = prior.appendMessage(userMsg("Investigate ERR_POOL_EXHAUSTED"));
			prior.appendCustomEntry(TURN_START_TYPE, {
				turnId: priorTurnId,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				source: { label: "worker.log", text: sourceText, sha256: sourceSha256 },
			});
			const priorAnswerId = prior.appendMessage(assistantMsg("Close leaked handles in afterEach."));
			prior.appendCustomEntry(TURN_END_TYPE, { turnId: priorTurnId, status: "saved", answerId: priorAnswerId });
			prior.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
				projectId: projectId(cwd),
				sessionId: prior.getSessionId(),
				turnId: priorTurnId,
				answerId: priorAnswerId,
				sourceSha256,
				text: "Closed leaked handles in afterEach.",
			});
			const priorBytes = readFileSync(prior.getSessionFile()!);

			const current = SessionManager.create(cwd, sessionDir);
			const extension = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, current, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);

			const ui = {
				select: vi.fn(),
				editor: vi.fn().mockResolvedValue(undefined),
				notify: vi.fn(),
				setStatus: vi.fn(),
			};
			const ctx = {
				cwd,
				ui,
				isIdle: () => true,
			};

			await extension.handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, ctx);
			expect(ui.setStatus).toHaveBeenCalledWith("openfrost", "OpenFrost ready");
			expect(ui.setStatus).toHaveBeenCalledWith("openfrost-skills", "1 skill draft (/skills)");

			const storeAfterStart = readProjectSkillStore(sessionDir, cwd);
			expect(storeAfterStart.skills).toHaveLength(1);
			const skillId = storeAfterStart.skills[0]!.skillId;

			const seenTitles: string[] = [];
			ui.select
				.mockImplementationOnce(async (title: string, options: string[]) => {
					seenTitles.push(title);
					return options[0];
				})
				.mockImplementationOnce(async (title: string) => {
					seenTitles.push(title);
					return "Inspect source evidence";
				})
				.mockImplementationOnce(async (title: string) => {
					seenTitles.push(title);
					return "Approve draft";
				})
				.mockResolvedValueOnce("Close");

			const skillsCmd = extension.commands.get("skills")!;
			await skillsCmd.handler("", ctx as never);

			expect(seenTitles[1]).toContain("Trigger:");
			expect(seenTitles[1]).toContain("Prerequisites:");
			expect(seenTitles[1]).toContain("Steps:");
			expect(seenTitles[1]).toContain("Verification:");
			expect(seenTitles[1]).toContain(`Provenance: session ${prior.getSessionId()}, turn ${priorTurnId}`);
			expect(ui.editor).toHaveBeenCalledWith(`worker.log [sha256 ${sourceSha256}]`, sourceText);
			expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("Approved skill"), "info");
			expect(ui.setStatus).toHaveBeenCalledWith("openfrost-skills", "1 approved skill (/skills)");

			const persisted = readProjectSkillStore(sessionDir, cwd);
			expect(persisted.skills.find((s) => s.skillId === skillId)?.activeVersion).toBe(1);
			expect(readFileSync(prior.getSessionFile()!)).toEqual(priorBytes);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("edits with pre-approval diff, disables versions, and reverts to reviewed versions via /skills", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-l4-edit-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			const prior = SessionManager.create(cwd, sessionDir);
			const sourceText = "ERR_SQLITE_BUSY: database is locked\n";
			const sourceSha256 = createHash("sha256").update(sourceText, "utf8").digest("hex");
			const priorTurnId = prior.appendMessage(userMsg("Fix SQLITE_BUSY"));
			prior.appendCustomEntry(TURN_START_TYPE, {
				turnId: priorTurnId,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				source: { label: "sqlite.log", text: sourceText, sha256: sourceSha256 },
			});
			const priorAnswerId = prior.appendMessage(assistantMsg("Enable WAL mode."));
			prior.appendCustomEntry(TURN_END_TYPE, { turnId: priorTurnId, status: "saved", answerId: priorAnswerId });
			prior.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
				projectId: projectId(cwd),
				sessionId: prior.getSessionId(),
				turnId: priorTurnId,
				answerId: priorAnswerId,
				sourceSha256,
				text: "Enabled WAL mode.",
			});
			const priorBytes = readFileSync(prior.getSessionFile()!);

			const current = SessionManager.create(cwd, sessionDir);
			let leaseOk = true;
			const extension = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, current, () => {
						if (!leaseOk) throw new Error(LEASE_LOST_MESSAGE);
					});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);

			const ui = {
				select: vi.fn(),
				editor: vi.fn(),
				confirm: vi.fn().mockResolvedValue(true),
				notify: vi.fn(),
				setStatus: vi.fn(),
			};
			const ctx = { cwd, ui, isIdle: () => true };

			await extension.handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, ctx);
			const skillId = readProjectSkillStore(sessionDir, cwd).skills[0]!.skillId;

			// 1. Approve v1, then propose an invalid edit (rejected cleanly), then a valid edit, inspect diff, approve v2.
			ui.select
				.mockImplementationOnce(async (_title: string, options: string[]) => options[0]) // select skill
				.mockResolvedValueOnce("Approve draft")
				.mockImplementationOnce(async (_title: string, options: string[]) => options[0]) // re-open approved skill
				.mockResolvedValueOnce("Edit procedure")
				.mockResolvedValueOnce("Edit procedure")
				.mockImplementationOnce(async (title: string) => {
					expect(title).toContain("Pending update v2 (approved v1 remains active until reviewed)");
					expect(title).toContain("Changes from approved v1:");
					expect(title).toContain("+ Verification: Verify busy_timeout=5000 succeeds.");
					// Confirm v1 is still active before approving v2.
					expect(getActiveSkillVersion(readProjectSkillStore(sessionDir, cwd).skills[0]!)?.version).toBe(1);
					return "Approve update";
				})
				.mockResolvedValueOnce("Close");

			ui.editor
				.mockResolvedValueOnce("Title: Broken only")
				.mockResolvedValueOnce(
					[
						"Title: Fix SQLITE_BUSY",
						"Trigger: When encountering: Fix SQLITE_BUSY",
						"Prerequisites:",
						"- In canonical project workspace",
						"- SQLite >= 3.35",
						"Steps:",
						"1. Enable WAL mode.",
						"2. Set busy_timeout=5000.",
						"Verification: Verify busy_timeout=5000 succeeds.",
					].join("\n"),
				);

			const skillsCmd = extension.commands.get("skills")!;
			await skillsCmd.handler("", ctx as never);

			expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("Trigger:"), "warning");
			expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("Proposed update v2"), "info");
			expect(getActiveSkillVersion(readProjectSkillStore(sessionDir, cwd).skills[0]!)?.version).toBe(2);

			// 2. Disable v2, verify no active version, then revert to reviewed v1.
			ui.select.mockReset();
			ui.select
				.mockResolvedValueOnce("Disable v2")
				.mockImplementationOnce(async (title: string) => {
					expect(title).toContain("Status: Disabled (no active version)");
					expect(title).toContain("Versions: v1 (approved), v2 (disabled)");
					expect(getActiveSkillVersion(readProjectSkillStore(sessionDir, cwd).skills[0]!)).toBeUndefined();
					return "Revert to reviewed version";
				})
				.mockImplementationOnce(async (_title: string, options: string[]) => {
					expect(options).not.toContain(expect.stringContaining("v2"));
					return options.find((opt) => opt.startsWith("v1 "));
				})
				.mockImplementationOnce(async (title: string) => {
					expect(title).toContain("Status: Approved v1");
					return "Back";
				});

			await skillsCmd.handler(skillId, ctx as never);
			expect(getActiveSkillVersion(readProjectSkillStore(sessionDir, cwd).skills[0]!)?.version).toBe(1);

			// 3. Lease loss refuses mutation without altering skills.json.
			const storeBeforeLeaseLoss = readFileSync(join(sessionDir, SKILL_STORE_FILENAME));
			leaseOk = false;
			await skillsCmd.handler(skillId, ctx as never);
			expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining(LEASE_LOST_MESSAGE), "error");
			expect(readFileSync(join(sessionDir, SKILL_STORE_FILENAME))).toEqual(storeBeforeLeaseLoss);
			expect(readFileSync(prior.getSessionFile()!)).toEqual(priorBytes);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("forgets skill or outcome via /skills, explains retained transcript, and blocks /recall-source", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-l4-forget-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			const prior = SessionManager.create(cwd, sessionDir);
			const source1Text = "ERR_FORGET_SKILL: socket timeout\n";
			const source1Sha = createHash("sha256").update(source1Text, "utf8").digest("hex");
			const turn1 = prior.appendMessage(userMsg("Fix ERR_FORGET_SKILL"));
			prior.appendCustomEntry(TURN_START_TYPE, {
				turnId: turn1,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				source: { label: "net.log", text: source1Text, sha256: source1Sha },
			});
			const ans1 = prior.appendMessage(assistantMsg("Set socket timeout to 5s."));
			prior.appendCustomEntry(TURN_END_TYPE, { turnId: turn1, status: "saved", answerId: ans1 });
			prior.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
				projectId: projectId(cwd),
				sessionId: prior.getSessionId(),
				turnId: turn1,
				answerId: ans1,
				sourceSha256: source1Sha,
				text: "FORGET_SKILL_OUTCOME_ONE",
			});

			const turn2 = prior.appendMessage(userMsg("Fix ERR_FORGET_OUTCOME"));
			const source2Text = "ERR_FORGET_OUTCOME: cache miss\n";
			const source2Sha = createHash("sha256").update(source2Text, "utf8").digest("hex");
			prior.appendCustomEntry(TURN_START_TYPE, {
				turnId: turn2,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				source: { label: "cache.log", text: source2Text, sha256: source2Sha },
			});
			const ans2 = prior.appendMessage(assistantMsg("Warm cache on boot."));
			prior.appendCustomEntry(TURN_END_TYPE, { turnId: turn2, status: "saved", answerId: ans2 });
			prior.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
				projectId: projectId(cwd),
				sessionId: prior.getSessionId(),
				turnId: turn2,
				answerId: ans2,
				sourceSha256: source2Sha,
				text: "FORGET_OUTCOME_TWO",
			});
			const transcriptFile = prior.getSessionFile()!;
			const transcriptBytes = readFileSync(transcriptFile);

			const current = SessionManager.create(cwd, sessionDir);
			const extension = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, current, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);

			const confirmPrompts: Array<{ title: string; message: string }> = [];
			const ui = {
				select: vi.fn(),
				editor: vi.fn(),
				confirm: vi.fn(async (title: string, message: string) => {
					confirmPrompts.push({ title, message });
					return true;
				}),
				notify: vi.fn(),
				setStatus: vi.fn(),
			};
			const ctx = { cwd, ui, isIdle: () => true };

			await extension.handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, ctx);
			const store = readProjectSkillStore(sessionDir, cwd);
			const skill1 = store.skills.find((s) => s.originTurnId === turn1)!;
			const skill2 = store.skills.find((s) => s.originTurnId === turn2)!;

			const skillsCmd = extension.commands.get("skills")!;
			const recallSourceCmd = extension.commands.get("recall-source")!;

			// 1. Forget skill1 only -> skill is gone from /skills, transcript path shown, outcome 1 still inspectable via /recall-source.
			ui.select.mockResolvedValueOnce("Forget skill");
			await skillsCmd.handler(skill1.skillId, ctx as never);

			expect(confirmPrompts[0]?.message).toContain(transcriptFile);
			expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining(transcriptFile), "info");
			await recallSourceCmd.handler(`${prior.getSessionId()} ${turn1}`, ctx as never);
			expect(ui.editor).toHaveBeenCalledWith(`net.log [sha256 ${source1Sha}]`, source1Text);

			// 2. Forget outcome1 via /skills -> "Forget remembered outcome", then forget outcome2 directly via /skills <skill2>.
			ui.select.mockReset();
			ui.select
				.mockImplementationOnce(async (_title: string, options: string[]) => {
					expect(options.some((opt) => opt.includes(skill1.skillId))).toBe(false);
					return "Forget remembered outcome";
				})
				.mockImplementationOnce(async (_title: string, options: string[]) => {
					return options.find((opt) => opt.includes(turn1));
				})
				.mockResolvedValueOnce("Close");
			await skillsCmd.handler("", ctx as never);

			ui.select.mockReset();
			ui.select.mockResolvedValueOnce("Forget outcome");
			await skillsCmd.handler(skill2.skillId, ctx as never);

			// Both outcomes are now blocked from /recall-source and removed from searchable skills.json.
			ui.editor.mockClear();
			await recallSourceCmd.handler(`${prior.getSessionId()} ${turn1}`, ctx as never);
			await recallSourceCmd.handler(`${prior.getSessionId()} ${turn2}`, ctx as never);
			expect(ui.editor).not.toHaveBeenCalled();
			expect(ui.notify).toHaveBeenCalledWith(
				"No verified source for that turn in this project's active history.",
				"warning",
			);

			const diskJson = readFileSync(join(sessionDir, SKILL_STORE_FILENAME), "utf8");
			expect(diskJson).not.toContain("FORGET_SKILL_OUTCOME_ONE");
			expect(diskJson).not.toContain("FORGET_OUTCOME_TWO");
			expect(readFileSync(transcriptFile)).toEqual(transcriptBytes);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("coordinates L3 reuse with L4 controls: avoids double reads, keeps declined/disabled/skill-forgotten outcomes under explicit L1 consent, and excludes forgotten outcomes", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-l3-l4-conflict-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			const prior = SessionManager.create(cwd, sessionDir);
			const sourceText = "ERR_CONN_POOL: pool handles exhausted\n";
			const sourceSha256 = createHash("sha256").update(sourceText, "utf8").digest("hex");
			const turnId = prior.appendMessage(userMsg("Fix ERR_CONN_POOL in worker"));
			prior.appendCustomEntry(TURN_START_TYPE, {
				turnId,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				source: { label: "pool.log", text: sourceText, sha256: sourceSha256 },
			});
			const answerId = prior.appendMessage(assistantMsg("Drain idle pool connections."));
			prior.appendCustomEntry(TURN_END_TYPE, { turnId, status: "saved", answerId });
			prior.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
				projectId: projectId(cwd),
				sessionId: prior.getSessionId(),
				turnId,
				answerId,
				sourceSha256,
				text: "Drained idle pool connections cleanly.",
			});

			const turnDeclined = prior.appendMessage(userMsg("Fix ERR_CACHE_STALE in cache"));
			const declinedSourceText = "ERR_CACHE_STALE: stale entry\n";
			const declinedSourceSha = createHash("sha256").update(declinedSourceText, "utf8").digest("hex");
			prior.appendCustomEntry(TURN_START_TYPE, {
				turnId: turnDeclined,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				source: { label: "cache.log", text: declinedSourceText, sha256: declinedSourceSha },
			});
			const declinedAnswerId = prior.appendMessage(assistantMsg("Purge stale cache keys."));
			prior.appendCustomEntry(TURN_END_TYPE, { turnId: turnDeclined, status: "saved", answerId: declinedAnswerId });
			prior.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
				projectId: projectId(cwd),
				sessionId: prior.getSessionId(),
				turnId: turnDeclined,
				answerId: declinedAnswerId,
				sourceSha256: declinedSourceSha,
				text: "Purged stale cache keys.",
			});
			const transcriptBytes = readFileSync(prior.getSessionFile()!);

			const synced = await syncProjectSkills(sessionDir, cwd, () => {});
			const poolSkillId = synced.store.skills.find((s) => s.originTurnId === turnId)!.skillId;
			const cacheSkillId = synced.store.skills.find((s) => s.originTurnId === turnDeclined)!.skillId;
			const approvedV1 = approveSkillProposal(sessionDir, cwd, poolSkillId, () => {});
			const v1Proc = approvedV1.skills.find((s) => s.skillId === poolSkillId)!.versions[0]!.procedure;
			proposeSkillUpdate(
				sessionDir,
				cwd,
				poolSkillId,
				{ ...v1Proc, steps: [...v1Proc.steps, "Verify pool count is 0."] },
				() => {},
			);
			approveSkillProposal(sessionDir, cwd, poolSkillId, () => {});
			disableSkillVersion(sessionDir, cwd, poolSkillId, 2, () => {});
			declineSkillProposal(sessionDir, cwd, cacheSkillId, () => {});

			const model = getModel("anthropic", "claude-sonnet-4-5");
			const runFreshTurn = async (prompt: string, selectChoice: string | undefined, learningEnabled = true) => {
				const fresh = SessionManager.create(cwd, sessionDir);
				const extension = await loadExtensionFromFactory(
					(pi) => {
						registerExperience(pi, fresh, () => {}, { learningEnabled });
					},
					cwd,
					createEventBus(),
					createExtensionRuntime(),
				);
				const ui = {
					select: vi.fn().mockResolvedValue(selectChoice),
					confirm: vi.fn().mockResolvedValue(true),
					setEditorText: vi.fn(),
					setStatus: vi.fn(),
					notify: vi.fn(),
				};
				const ctx = {
					cwd,
					ui,
					model,
					modelRegistry: { hasConfiguredAuth: () => true },
					isIdle: () => true,
				};
				await extension.handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, ctx);
				const inputResult = await extension.handlers.get("input")![0]({ text: prompt }, ctx);
				const injected = (await extension.handlers.get("before_agent_start")![0](
					{ type: "before_agent_start", messageType: "user", prompt: "" },
					ctx,
				)) as BeforeAgentStartEventResult | undefined;
				return { ui, inputResult, injected, extension, ctx };
			};

			// 1. Declined draft and disabled skill never guide as a skill, read skills.json once, and keep raw L1 outcome behind explicit L1 consent.
			const readStoreSpy = vi.spyOn(skillsModule, "readProjectSkillStore");
			const findOutcomeSpy = vi.spyOn(recallModule, "findVerifiedOutcome");
			try {
				readStoreSpy.mockClear();
				findOutcomeSpy.mockClear();
				const declinedTurn = await runFreshTurn("Fix ERR_CACHE_STALE in cache", "Send without recalled outcome");
				expect(declinedTurn.inputResult).toBeUndefined();
				expect(declinedTurn.ui.select).toHaveBeenCalledTimes(1);
				expect(declinedTurn.ui.select.mock.calls[0]![0]).toContain("Share recalled outcome?");
				expect(declinedTurn.ui.select.mock.calls[0]![0]).not.toContain("Use approved project skill?");
				expect(declinedTurn.ui.select.mock.calls[0]![1]).toEqual([
					"Send with recalled outcome",
					"Send without recalled outcome",
				]);
				expect(declinedTurn.injected).toBeUndefined();
				expect(readStoreSpy).toHaveBeenCalledTimes(1);
				expect(findOutcomeSpy).toHaveBeenCalledWith(
					sessionDir,
					cwd,
					"Fix ERR_CACHE_STALE in cache",
					expect.any(String),
					expect.objectContaining({ skillStore: expect.objectContaining({ version: 1 }) }),
				);

				readStoreSpy.mockClear();
				const disabledTurn = await runFreshTurn("Fix ERR_CONN_POOL in worker", "Send with recalled outcome");
				expect(disabledTurn.ui.select).toHaveBeenCalledTimes(1);
				expect(disabledTurn.ui.select.mock.calls[0]![0]).toContain("Share recalled outcome?");
				expect(disabledTurn.ui.select.mock.calls[0]![0]).not.toContain("Use approved project skill?");
				expect(disabledTurn.injected?.message?.customType).toBe(RECALLED_OUTCOME_TYPE);
				expect(readStoreSpy).toHaveBeenCalledTimes(1);
			} finally {
				readStoreSpy.mockRestore();
				findOutcomeSpy.mockRestore();
			}

			// 2. Reverting to reviewed v1 restores skill reuse disclosure & APPLIED_SKILL_TYPE.
			revertSkillVersion(sessionDir, cwd, poolSkillId, 1, () => {});
			const revertedTurn = await runFreshTurn("Fix ERR_CONN_POOL in worker", "Send with skill v1");
			expect(revertedTurn.ui.select).toHaveBeenCalledTimes(1);
			expect(revertedTurn.ui.select.mock.calls[0]![0]).toContain("Use approved project skill?");
			expect(revertedTurn.ui.select.mock.calls[0]![1]).toEqual(["Send with skill v1", "Send without skill"]);
			expect(revertedTurn.injected?.message?.customType).toBe(APPLIED_SKILL_TYPE);

			// 3. Forgetting ONLY the skill removes skill reuse and never revives, while preserving explicit L1 recall & /recall-source.
			forgetSkill(sessionDir, cwd, poolSkillId, () => {});
			const skillForgottenTurn = await runFreshTurn("Fix ERR_CONN_POOL in worker", "Send with recalled outcome");
			expect(skillForgottenTurn.ui.select).toHaveBeenCalledTimes(1);
			expect(skillForgottenTurn.ui.select.mock.calls[0]![0]).toContain("Share recalled outcome?");
			expect(skillForgottenTurn.ui.select.mock.calls[0]![0]).not.toContain("Use approved project skill?");
			expect(skillForgottenTurn.injected?.message?.customType).toBe(RECALLED_OUTCOME_TYPE);
			expect(readProjectSkillStore(sessionDir, cwd).skills.find((s) => s.skillId === poolSkillId)?.forgotten).toBe(
				true,
			);

			// 4. --no-learning skips both skill reuse and L1 recall and rejects /skills.
			const noLearningTurn = await runFreshTurn("Fix ERR_CONN_POOL in worker", "Send with recalled outcome", false);
			expect(noLearningTurn.ui.select).not.toHaveBeenCalled();
			expect(noLearningTurn.injected).toBeUndefined();
			expect(noLearningTurn.ui.setStatus).toHaveBeenCalledWith("openfrost-skills", "Learning disabled");
			await noLearningTurn.extension.commands.get("skills")!.handler("", noLearningTurn.ctx as never);
			expect(noLearningTurn.ui.notify).toHaveBeenCalledWith(expect.stringContaining("--no-learning"), "warning");

			// 5. Forgetting the outcome excludes it from L1 recall, /recall-source, and future skill discovery while keeping transcript bytes.
			await forgetOutcome(sessionDir, cwd, prior.getSessionId(), turnId, () => {});
			const outcomeForgottenTurn = await runFreshTurn("Fix ERR_CONN_POOL in worker", undefined);
			expect(outcomeForgottenTurn.ui.select).not.toHaveBeenCalled();
			expect(outcomeForgottenTurn.injected).toBeUndefined();

			await outcomeForgottenTurn.extension.commands
				.get("recall-source")!
				.handler(`${prior.getSessionId()} ${turnId}`, outcomeForgottenTurn.ctx as never);
			expect(outcomeForgottenTurn.ui.notify).toHaveBeenCalledWith(
				"No verified source for that turn in this project's active history.",
				"warning",
			);

			const resynced = await syncProjectSkills(sessionDir, cwd, () => {});
			expect(resynced.addedDrafts).toBe(0);
			expect(resynced.store.skills.find((s) => s.skillId === poolSkillId)?.forgotten).toBe(true);
			expect(readFileSync(prior.getSessionFile()!)).toEqual(transcriptBytes);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});
});

describe("TurnLifecycle invariants", () => {
	test.each([false, true])(
		"settlement after failed dispatch preserves the prior turn (current input persisted: %s)",
		(persisted) => {
			const session = SessionManager.inMemory();
			const previous = session.appendMessage(userMsg("Earlier prompt"));
			session.appendCustomEntry(TURN_END_TYPE, { turnId: previous, status: "saved" });
			const lifecycle = new TurnLifecycle(session, () => {});
			const model = getModel("anthropic", "claude-sonnet-4-5");

			const prep = lifecycle.beginPreparation(model);
			lifecycle.commitPreparation(prep, "Retryable prompt");
			const current = persisted ? session.appendMessage(userMsg("Retryable prompt")) : undefined;

			const settlement = lifecycle.settle(false);
			expect(settlement).toEqual({
				kind: "settled",
				status: "failed",
				turnId: current,
				restoreDraft: "Retryable prompt",
			});

			const ends = session
				.getEntries()
				.flatMap((entry) => (entry.type === "custom" && entry.customType === TURN_END_TYPE ? [entry.data] : []));
			expect(ends).toEqual([
				{ turnId: previous, status: "saved" },
				...(current ? [{ turnId: current, status: "failed" }] : []),
			]);
		},
	);

	test("enforces lease, protected history, and destination on BOTH dispatch checks while writing TURN_START once", () => {
		const session = SessionManager.inMemory();
		let leaseOk = true;
		const lifecycle = new TurnLifecycle(session, () => {
			if (!leaseOk) throw new Error("Project access was lost.");
		});
		const model = getModel("anthropic", "claude-sonnet-4-5");

		const prep = lifecycle.beginPreparation(model);
		const recallText = "Recalled verified outcome\nSource session s1, turn t1";
		lifecycle.commitPreparation(prep, "Investigate", recallText);
		session.appendMessage(userMsg("Investigate"));
		const recallId = session.appendCustomMessageEntry(RECALLED_OUTCOME_TYPE, LOCAL_RECALL_NOTICE, true, recallText);

		expect(lifecycle.authorizeDispatch(model)).toEqual({ kind: "started", turnId: expect.any(String) });
		// Second check (matching model-runtime + sdk dual checks) re-validates without duplicating TURN_START.
		expect(() => lifecycle.authorizeDispatch({ ...model, baseUrl: "https://other.invalid" })).toThrow(
			CONSENT_REQUIRED_MESSAGE,
		);
		leaseOk = false;
		expect(() => lifecycle.authorizeDispatch(model)).toThrow("Project access was lost.");
		leaseOk = true;
		expect(lifecycle.authorizeDispatch(model)).toEqual({ kind: "already-started", turnId: expect.any(String) });

		const starts = session
			.getEntries()
			.flatMap((entry) => (entry.type === "custom" && entry.customType === TURN_START_TYPE ? [entry.data] : []));
		expect(starts).toEqual([
			{
				turnId: expect.any(String),
				provider: model.provider,
				model: model.id,
				recipient: recipientFor(model),
				approvedSourceTurns: [recallId],
			},
		]);
	});

	test("reuses prior approval for the same destination and requires fresh approval on destination switch", () => {
		const session = SessionManager.inMemory();
		const modelA = getModel("anthropic", "claude-sonnet-4-5");
		const modelB = { ...modelA, baseUrl: "https://proxy.invalid/v1" };
		const turn1 = session.appendMessage(userMsg(`First${SOURCE_MARKER}{"text":"log"}`));
		session.appendCustomEntry(TURN_START_TYPE, {
			turnId: turn1,
			provider: modelA.provider,
			model: modelA.id,
			recipient: recipientFor(modelA),
			source: { label: "build.log", text: "log", sha256: "a".repeat(64) },
		});
		session.appendCustomEntry(TURN_END_TYPE, { turnId: turn1, status: "saved" });

		const lifecycle = new TurnLifecycle(session, () => {});
		const prepSame = lifecycle.beginPreparation(modelA);
		expect(prepSame.newlyApproved).toEqual([]);
		lifecycle.endPreparation();

		const prepSwitch = lifecycle.beginPreparation(modelB);
		expect(prepSwitch.newlyApproved).toEqual([turn1]);
		lifecycle.commitPreparation(prepSwitch, "Follow up");
		const turn2 = session.appendMessage(userMsg("Follow up"));
		expect(lifecycle.authorizeDispatch(modelB)).toEqual({ kind: "started", turnId: turn2 });
		lifecycle.recordAssistantTurn("ans-2", true);
		expect(lifecycle.settle(false)).toEqual({
			kind: "settled",
			status: "saved",
			turnId: turn2,
			restoreDraft: undefined,
		});

		// Subsequent turn on modelB now sees turn1 already approved for modelB's recipient.
		const prepAfterSwitch = lifecycle.beginPreparation(modelB);
		expect(prepAfterSwitch.newlyApproved).toEqual([]);
		lifecycle.endPreparation();
	});

	test("blocks newly appended unapproved protected history between preparation and dispatch", () => {
		const session = SessionManager.inMemory();
		const lifecycle = new TurnLifecycle(session, () => {});
		const model = getModel("anthropic", "claude-sonnet-4-5");

		const prep = lifecycle.beginPreparation(model);
		lifecycle.commitPreparation(prep, "Prompt");
		session.appendMessage(userMsg(`Injected${SOURCE_MARKER}{"text":"secret"}`));

		expect(() => lifecycle.authorizeDispatch(model)).toThrow(CONSENT_REQUIRED_MESSAGE);
	});

	test("derives last turn state across saved, canceled, failed, and interrupted branches", () => {
		const session = SessionManager.inMemory();
		expect(lastTurnState(session.getBranch())).toBeUndefined();

		const t1 = session.appendMessage(userMsg("One"));
		expect(lastTurnState(session.getBranch())).toEqual({ turnId: t1, status: "interrupted" });

		session.appendCustomEntry(TURN_END_TYPE, { turnId: t1, status: "saved" });
		expect(lastTurnState(session.getBranch())).toEqual({ turnId: t1, status: "saved" });

		const t2 = session.appendMessage(userMsg("Two"));
		expect(lastTurnState(session.getBranch())).toEqual({ turnId: t2, status: "interrupted" });
		session.appendCustomEntry(TURN_END_TYPE, { turnId: t2, status: "canceled" });
		expect(lastTurnState(session.getBranch())).toEqual({ turnId: t2, status: "canceled" });
	});

	test("aborted turns settle as canceled without draft restoration even when assistant output arrived", () => {
		const session = SessionManager.inMemory();
		const lifecycle = new TurnLifecycle(session, () => {});
		const model = getModel("anthropic", "claude-sonnet-4-5");

		const prep = lifecycle.beginPreparation(model);
		lifecycle.commitPreparation(prep, "Long prompt");
		const turnId = session.appendMessage(userMsg("Long prompt"));
		expect(lifecycle.authorizeDispatch(model).kind).toBe("started");
		lifecycle.recordAssistantTurn("partial-ans", false);

		expect(lifecycle.settle(true)).toEqual({
			kind: "settled",
			status: "canceled",
			turnId,
			restoreDraft: undefined,
		});
	});

	test("latches storage failure on durable write error and skips unsafe settlement writes", () => {
		const session = SessionManager.inMemory();
		const lifecycle = new TurnLifecycle(session, () => {});
		const model = getModel("anthropic", "claude-sonnet-4-5");

		const prep = lifecycle.beginPreparation(model);
		lifecycle.commitPreparation(prep, "Write me");
		session.appendMessage(userMsg("Write me"));

		vi.spyOn(session, "appendCustomEntry").mockImplementation(() => {
			throw new Error("ENOSPC");
		});
		expect(() => lifecycle.authorizeDispatch(model)).toThrow(STORAGE_FAILED_MESSAGE);
		expect(lifecycle.isStorageFailed()).toBe(true);
		expect(lifecycle.checkInputGate(true, false)).toEqual({ kind: "blocked", reason: "storage-failed" });
		expect(lifecycle.settle(false)).toEqual({ kind: "skipped-storage-failed" });
	});
});

describe("/verify-outcome command", () => {
	function setupSavedTurn(
		session: SessionManager,
		prompt = "Fix build flake",
		answer = "Set --runInBand.",
		model = getModel("anthropic", "claude-sonnet-4-5"),
	) {
		const turnId = session.appendMessage(userMsg(prompt));
		session.appendCustomEntry(TURN_START_TYPE, {
			turnId,
			provider: model.provider,
			model: model.id,
			recipient: recipientFor(model),
		});
		const answerId = session.appendMessage(assistantMsg(answer));
		const turnEndId = session.appendCustomEntry(TURN_END_TYPE, { turnId, status: "saved", answerId });
		return { turnId, answerId, turnEndId };
	}

	function makeReviewStream(rawText: string) {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			stream.push({
				type: "done",
				reason: "stop",
				message: assistantMsg(rawText),
			});
		});
		return stream;
	}

	test("dispatches interactive fix reports without input blocking, stages proposals via non-blocking background review, and aborts on new input or switch/shutdown", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-bg-review-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			const session = SessionManager.create(cwd, sessionDir);
			const model = getModel("anthropic", "claude-sonnet-4-5");
			let dispatch: ReturnType<typeof registerExperience> | undefined;
			const extension = await loadExtensionFromFactory(
				(pi) => {
					dispatch = registerExperience(pi, session, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);

			const streamSimple = vi.fn();
			const ui = {
				select: vi.fn(),
				confirm: vi.fn(),
				editor: vi.fn(),
				getEditorText: () => "",
				setEditorText: vi.fn(),
				notify: vi.fn(),
				setStatus: vi.fn(),
			};
			const ctx = {
				cwd,
				ui,
				model,
				isIdle: () => true,
				modelRegistry: { hasConfiguredAuth: () => true, streamSimple },
			};
			const input = extension.handlers.get("input")![0];
			const turnEndHandler = extension.handlers.get("turn_end")![0];
			const settledHandler = extension.handlers.get("agent_settled")![0];

			// Turn 1: ordinary prompt, does not trigger background review and creates no outcome-proposals.json.
			expect(await input({ source: "interactive", text: "Explain the pool timeout" }, ctx)).toBeUndefined();
			session.appendMessage(userMsg("Explain the pool timeout"));
			dispatch!(model);
			const ans1 = session.appendMessage(assistantMsg("Drain idle handles after each run."));
			turnEndHandler(
				{ type: "turn_end", message: assistantMsg("Drain idle handles after each run."), messageEntryId: ans1 },
				ctx,
			);
			await settledHandler({ type: "agent_settled", aborted: false }, ctx);
			expect(streamSimple).not.toHaveBeenCalled();
			expect(existsSync(join(sessionDir, OUTCOME_PROPOSAL_STORE_FILENAME))).toBe(false);

			// Turn 2: natural fix report is NEVER swallowed or intercepted in input; it dispatches normally.
			const reportText =
				"The timeout cleared after draining the worker pool.\nCI smoke suite: 24 passed, 0 timeouts.";
			expect(await input({ source: "interactive", text: reportText }, ctx)).toBeUndefined();
			expect(ui.select).not.toHaveBeenCalled();

			const turn2Id = session.appendMessage(userMsg(reportText));
			dispatch!(model);
			const ans2Id = session.appendMessage(
				assistantMsg("Confirmed: draining the worker pool resolved the timeout."),
			);
			turnEndHandler(
				{
					type: "turn_end",
					message: assistantMsg("Confirmed: draining the worker pool resolved the timeout."),
					messageEntryId: ans2Id,
				},
				ctx,
			);

			let resolveDeferredStream!: (text: string) => void;
			streamSimple.mockImplementationOnce(() => {
				const stream = createAssistantMessageEventStream();
				new Promise<string>((resolve) => {
					resolveDeferredStream = resolve;
				}).then((payload) => {
					stream.push({ type: "done", reason: "stop", message: assistantMsg(payload) });
				});
				return stream;
			});

			// agent_settled launches background review without blocking while streamSimple is still pending.
			const beforeEntriesCount = session.getEntries().length;
			await settledHandler({ type: "agent_settled", aborted: false }, ctx);
			expect(streamSimple).toHaveBeenCalledTimes(1);
			expect(readOutcomeProposalStore(sessionDir, cwd).proposals).toEqual([]);

			resolveDeferredStream(
				JSON.stringify({
					shouldPropose: true,
					outcome: "Draining idle worker handles resolved the pool timeout.",
					evidence: "CI smoke suite: 24 passed, 0 timeouts.",
					skill: {
						title: "Drain worker pool handles",
						trigger: "When worker pool timeout occurs",
						prerequisites: ["In project workspace"],
						steps: ["Drain idle handles in afterEach", "Run CI smoke suite"],
						verification: "CI smoke suite reports 24 passed, 0 timeouts",
					},
				}),
			);

			await vi.waitFor(() => {
				expect(readOutcomeProposalStore(sessionDir, cwd).proposals).toHaveLength(1);
			});
			const stagedStore = readOutcomeProposalStore(sessionDir, cwd);
			expect(stagedStore.proposals[0]).toMatchObject({
				sessionId: session.getSessionId(),
				turnId: turn2Id,
				status: "pending",
				triggerReason: "resolution-cue",
				outcomeText: "Draining idle worker handles resolved the pool timeout.",
				evidenceText: "CI smoke suite: 24 passed, 0 timeouts.",
				skill: {
					procedure: {
						title: "Drain worker pool handles",
					},
				},
			});
			expect(stagedStore.reviewedTurnKeys).toContain(`${session.getSessionId()}:${turn2Id}`);
			expect(ui.setStatus).toHaveBeenCalledWith("openfrost-outcome", "1 outcome draft (/verify-outcome)");
			expect(ui.notify).toHaveBeenCalledWith(
				"Proposed verified outcome staged locally. Run /verify-outcome or /skills to review.",
				"info",
			);
			// Staging must never auto-save outcomes or skills.
			expect(
				session
					.getEntries()
					.slice(beforeEntriesCount)
					.some((e) => e.type === "custom" && e.customType === VERIFIED_OUTCOME_V2_TYPE),
			).toBe(false);
			expect(readProjectSkillStore(sessionDir, cwd).skills).toEqual([]);

			// Turn 3: new turn starts -> clears stale outcome status after settlement; when model returns none, marks reviewed only.
			expect(
				await input({ source: "interactive", text: "Wait, check another fix worked: 10 passed." }, ctx),
			).toBeUndefined();
			const turn3Id = session.appendMessage(userMsg("Wait, check another fix worked: 10 passed."));
			dispatch!(model);
			const ans3Id = session.appendMessage(assistantMsg("Checked."));
			turnEndHandler({ type: "turn_end", message: assistantMsg("Checked."), messageEntryId: ans3Id }, ctx);
			streamSimple.mockImplementationOnce(() => makeReviewStream(JSON.stringify({ shouldPropose: false })));
			ui.setStatus.mockClear();
			await settledHandler({ type: "agent_settled", aborted: false }, ctx);
			expect(ui.setStatus.mock.calls.filter(([key]) => key === "openfrost-outcome").at(-1)).toEqual([
				"openfrost-outcome",
				undefined,
			]);
			await vi.waitFor(() => {
				expect(readOutcomeProposalStore(sessionDir, cwd).reviewedTurnKeys).toContain(
					`${session.getSessionId()}:${turn3Id}`,
				);
			});
			expect(readOutcomeProposalStore(sessionDir, cwd).proposals).toHaveLength(0);

			// Turn 4: in-flight background review is aborted on input, session_before_switch, and session_shutdown.
			for (const abortVia of ["input", "switch", "shutdown"] as const) {
				const turnPrompt = `That resolved ${abortVia} flake, 5 passed.`;
				expect(await input({ source: "interactive", text: turnPrompt }, ctx)).toBeUndefined();
				const abortTurnId = session.appendMessage(userMsg(turnPrompt));
				dispatch!(model);
				const abortAnsId = session.appendMessage(assistantMsg("Confirmed resolved."));
				turnEndHandler(
					{ type: "turn_end", message: assistantMsg("Confirmed resolved."), messageEntryId: abortAnsId },
					ctx,
				);

				let capturedSignal: AbortSignal | undefined;
				let finishAbortedStream!: (payload: string) => void;
				streamSimple.mockImplementationOnce((_m, _c, opts: { signal?: AbortSignal }) => {
					capturedSignal = opts.signal;
					const stream = createAssistantMessageEventStream();
					new Promise<string>((resolve) => {
						finishAbortedStream = resolve;
					}).then((payload) => {
						stream.push({ type: "done", reason: "stop", message: assistantMsg(payload) });
					});
					return stream;
				});

				await settledHandler({ type: "agent_settled", aborted: false }, ctx);
				expect(capturedSignal?.aborted).toBe(false);
				ui.notify.mockClear();

				if (abortVia === "input") {
					await input({ source: "interactive", text: "Cancel review via input" }, ctx);
				} else if (abortVia === "switch") {
					await extension.handlers.get("session_before_switch")![0](
						{ type: "session_before_switch", reason: "new" },
						ctx,
					);
				} else {
					await extension.handlers.get("session_shutdown")![0]({ type: "session_shutdown", reason: "quit" }, ctx);
				}
				expect(capturedSignal?.aborted).toBe(true);

				finishAbortedStream(
					JSON.stringify({
						shouldPropose: true,
						outcome: "Should never stage after abort.",
						evidence: "5 passed",
					}),
				);
				await new Promise((resolve) => setTimeout(resolve, 20));
				const storeAfterAbort = readOutcomeProposalStore(sessionDir, cwd);
				expect(storeAfterAbort.proposals.some((p) => p.turnId === abortTurnId)).toBe(false);
				expect(storeAfterAbort.reviewedTurnKeys).not.toContain(`${session.getSessionId()}:${abortTurnId}`);
				expect(ui.notify).not.toHaveBeenCalled();

				if (abortVia === "input") {
					// Settle the turn started by abortVia === "input" so next iteration starts idle.
					session.appendMessage(userMsg("Cancel review via input"));
					dispatch!(model);
					const settleAns = session.appendMessage(assistantMsg("Done."));
					turnEndHandler({ type: "turn_end", message: assistantMsg("Done."), messageEntryId: settleAns }, ctx);
					await settledHandler({ type: "agent_settled", aborted: false }, ctx);
				}
			}
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("reviews staged proposals via /verify-outcome (approve, edit outcome/evidence/skill update, dismiss, and manual fallback)", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-staged-verify-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			const session = SessionManager.create(cwd, sessionDir);
			const t1 = setupSavedTurn(session, "Fix ERR_POOL_EXHAUSTED", "Drain idle handles.");
			const extension = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, session, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);

			const ui = {
				select: vi.fn(),
				editor: vi.fn(),
				confirm: vi.fn(),
				notify: vi.fn(),
				setStatus: vi.fn(),
			};
			const ctx = { cwd, ui, isIdle: () => true };
			const verifyCmd = extension.commands.get("verify-outcome")!;

			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: session.getSessionId(),
					turnId: t1.turnId,
					answerId: t1.answerId,
					turnEndId: t1.turnEndId,
					outcomeText: "Drained idle worker handles.",
					evidenceText: "smoke test: 24 passed",
					skill: {
						procedure: {
							title: "Drain pool handles",
							trigger: "When ERR_POOL_EXHAUSTED happens",
							prerequisites: ["In project workspace"],
							steps: ["Call pool.drain() in afterEach", "Run smoke test"],
							verification: "smoke test reports 24 passed",
						},
					},
					triggerReason: "tool-outcome",
				},
				() => {},
			);

			// 1. Cancel keeps proposal staged and writes nothing.
			ui.select.mockResolvedValueOnce("Cancel");
			await verifyCmd.handler("", ctx as never);
			expect(ui.select).toHaveBeenCalledWith(
				expect.stringContaining("Drained idle worker handles."),
				["Cancel", "Save verified outcome locally", "Edit before saving", "Dismiss proposal", "Enter manually"],
				{ blockedKind: "permission" },
			);
			expect(
				getPendingOutcomeProposal(readOutcomeProposalStore(sessionDir, cwd), session.getSessionId(), t1.turnId),
			).toBeDefined();

			// 2. Approve saves v2 outcome with MODEL_REVIEW_SOURCE_LABEL and syncs the authored skill draft.
			ui.select.mockResolvedValueOnce("Save verified outcome locally");
			await verifyCmd.handler("", ctx as never);
			expect(session.getEntries().at(-1)).toMatchObject({
				customType: VERIFIED_OUTCOME_V2_TYPE,
				data: {
					turnId: t1.turnId,
					text: "Drained idle worker handles.",
					source: { label: MODEL_REVIEW_SOURCE_LABEL, text: "smoke test: 24 passed" },
				},
			});
			const storeAfterSave = readProjectSkillStore(sessionDir, cwd);
			expect(storeAfterSave.skills).toHaveLength(1);
			const skillId = storeAfterSave.skills[0]!.skillId;
			expect(storeAfterSave.skills[0]!.pendingProposal?.procedure.title).toBe("Drain pool handles");
			expect(readOutcomeProposalStore(sessionDir, cwd).proposals).toHaveLength(0);
			expect(ui.setStatus).toHaveBeenCalledWith("openfrost-outcome", undefined);

			// Approve v1 so we can test a targeted skill update via Edit before saving.
			approveSkillProposal(sessionDir, cwd, skillId, () => {});

			// 3. Edit before saving updates outcome, evidence, and targeted skill procedure while preserving v1 active.
			const t2 = setupSavedTurn(session, "Refine pool drain timeout", "Set drainTimeoutMs=500.");
			const proposedUpdateProc = {
				title: "Drain pool handles safely",
				trigger: "When ERR_POOL_EXHAUSTED happens",
				prerequisites: ["In project workspace"],
				steps: ["Call pool.drain({ timeoutMs: 500 })", "Run smoke test"],
				verification: "smoke test reports 24 passed with timeout",
			};
			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: session.getSessionId(),
					turnId: t2.turnId,
					answerId: t2.answerId,
					turnEndId: t2.turnEndId,
					outcomeText: "Draft outcome before edit.",
					evidenceText: "Draft evidence before edit.",
					skill: { targetSkillId: skillId, procedure: proposedUpdateProc },
					triggerReason: "resolution-cue",
				},
				() => {},
			);

			ui.select
				.mockImplementationOnce(async (title: string) => {
					expect(title).toContain(`Skill update (targets Drain pool handles [${skillId}])`);
					return "Edit before saving";
				})
				.mockImplementationOnce(async (title: string) => {
					expect(title).toContain("password=<redacted>");
					expect(title).toContain(createHash("sha256").update("Edited evidence: token=<redacted>.").digest("hex"));
					return "Save verified outcome locally";
				});
			ui.editor
				.mockResolvedValueOnce("Edited outcome with password=fixture-outcome.")
				.mockResolvedValueOnce("Edited evidence: token=fixture-evidence.")
				.mockResolvedValueOnce("Title: Missing steps\nTrigger: When pool exhausts\nVerification: Check passes")
				.mockResolvedValueOnce(
					formatEditableProcedure({
						...proposedUpdateProc,
						verification: "Edited verification: 24 passed in 1.2s.",
					}),
				);
			await verifyCmd.handler("", ctx as never);

			expect(ui.editor).toHaveBeenCalledWith(expect.any(String), "Draft outcome before edit.");
			expect(ui.editor).toHaveBeenCalledWith(expect.any(String), "Draft evidence before edit.");
			expect(ui.editor).toHaveBeenCalledWith(expect.any(String), formatEditableProcedure(proposedUpdateProc));
			expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("Steps:"), "warning");
			expect(session.getEntries().at(-1)).toMatchObject({
				customType: VERIFIED_OUTCOME_V2_TYPE,
				data: {
					turnId: t2.turnId,
					text: "Edited outcome with password=<redacted>.",
					source: { label: MODEL_REVIEW_SOURCE_LABEL, text: "Edited evidence: token=<redacted>." },
				},
			});
			const storeAfterEdit = readProjectSkillStore(sessionDir, cwd);
			const updatedSkill = storeAfterEdit.skills.find((s) => s.skillId === skillId)!;
			expect(updatedSkill.activeVersion).toBe(1);
			expect(updatedSkill.pendingProposal?.baseVersion).toBe(1);
			expect(updatedSkill.pendingProposal?.procedure.verification).toBe("Edited verification: 24 passed in 1.2s.");

			// 4. Dismiss proposal marks dismissed and next /verify-outcome falls back to manual editors.
			const t3 = setupSavedTurn(session, "Fix cache warmup", "Warm on startup.");
			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: session.getSessionId(),
					turnId: t3.turnId,
					answerId: t3.answerId,
					turnEndId: t3.turnEndId,
					outcomeText: "Warmup proposal to dismiss.",
					evidenceText: "cache hit 100%",
					triggerReason: "resolution-cue",
				},
				() => {},
			);
			ui.select.mockResolvedValueOnce("Dismiss proposal");
			await verifyCmd.handler("", ctx as never);
			const afterDismiss = readOutcomeProposalStore(sessionDir, cwd);
			expect(afterDismiss.proposals.some((p) => p.turnId === t3.turnId && p.status === "dismissed")).toBe(true);
			expect(afterDismiss.reviewedTurnKeys).toContain(`${session.getSessionId()}:${t3.turnId}`);
			expect(ui.setStatus).toHaveBeenLastCalledWith("openfrost-outcome", undefined);

			// Next /verify-outcome on t3 opens manual editors directly (prefill "").
			ui.editor.mockClear();
			ui.editor.mockResolvedValueOnce(undefined);
			await verifyCmd.handler("", ctx as never);
			expect(ui.editor).toHaveBeenCalledWith(expect.stringContaining("What worked"), "");

			// 5. Enter manually clears superseded pending proposal and records VERIFICATION_SOURCE_LABEL.
			const t4 = setupSavedTurn(session, "Fix metrics flush", "Flush on SIGTERM.");
			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: session.getSessionId(),
					turnId: t4.turnId,
					answerId: t4.answerId,
					turnEndId: t4.turnEndId,
					outcomeText: "Auto-proposed flush.",
					evidenceText: "Auto evidence.",
					triggerReason: "resolution-cue",
				},
				() => {},
			);
			ui.editor.mockClear();
			ui.select.mockResolvedValueOnce("Enter manually").mockResolvedValueOnce("Save verified outcome locally");
			ui.editor.mockResolvedValueOnce("Manual outcome for flush.").mockResolvedValueOnce("Manual evidence line.");
			await verifyCmd.handler("", ctx as never);
			expect(ui.editor).toHaveBeenNthCalledWith(1, expect.stringContaining("What worked"), "");
			expect(ui.editor).toHaveBeenNthCalledWith(2, expect.stringContaining(VERIFICATION_SOURCE_LABEL), "");
			expect(session.getEntries().at(-1)).toMatchObject({
				customType: VERIFIED_OUTCOME_V2_TYPE,
				data: {
					turnId: t4.turnId,
					text: "Manual outcome for flush.",
					source: { label: VERIFICATION_SOURCE_LABEL, text: "Manual evidence line." },
				},
			});
			expect(readOutcomeProposalStore(sessionDir, cwd).proposals.some((p) => p.turnId === t4.turnId)).toBe(false);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("supports on-demand /review-outcome with consent guard on endpoint mismatch, none feedback, and --no-learning", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-review-cmd-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			const modelA = getModel("anthropic", "claude-sonnet-4-5");
			const modelB = { ...modelA, baseUrl: "https://other-endpoint.invalid/v1" };

			// 1. --no-learning refuses /review-outcome.
			const noLearnSession = SessionManager.create(cwd, sessionDir);
			setupSavedTurn(noLearnSession, "Fix issue", "Done", modelA);
			const noLearnExt = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, noLearnSession, () => {}, { learningEnabled: false });
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const noLearnStream = vi.fn();
			const noLearnUi = { select: vi.fn(), confirm: vi.fn(), editor: vi.fn(), notify: vi.fn(), setStatus: vi.fn() };
			await noLearnExt.commands.get("review-outcome")!.handler("", {
				cwd,
				ui: noLearnUi,
				model: modelA,
				modelRegistry: { hasConfiguredAuth: () => true, streamSimple: noLearnStream },
				isIdle: () => true,
			} as never);
			expect(noLearnStream).not.toHaveBeenCalled();
			expect(noLearnUi.notify).toHaveBeenCalledWith(expect.stringContaining("--no-learning"), "warning");

			// 2. Guards (args, missing auth/model), cross-provider consent guard, none result, and manual staging + review.
			const session = SessionManager.create(cwd, sessionDir);
			const turn = setupSavedTurn(session, "Fix socket close", "Close socket in cleanup.", modelA);
			let dispatch: ReturnType<typeof registerExperience> | undefined;
			const extension = await loadExtensionFromFactory(
				(pi) => {
					dispatch = registerExperience(pi, session, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const streamSimple = vi.fn();
			const ui = {
				select: vi.fn(),
				confirm: vi.fn(),
				editor: vi.fn(),
				notify: vi.fn(),
				setStatus: vi.fn(),
				getEditorText: () => "",
				setEditorText: vi.fn(),
			};
			const ctx = {
				cwd,
				ui,
				model: modelA,
				modelRegistry: { hasConfiguredAuth: () => true, streamSimple },
				isIdle: () => true,
			};
			const reviewCmd = extension.commands.get("review-outcome")!;

			await reviewCmd.handler("unexpected-arg", ctx as never);
			expect(ui.notify).toHaveBeenLastCalledWith("Use /review-outcome without arguments.", "warning");
			expect(streamSimple).not.toHaveBeenCalled();

			await reviewCmd.handler("", { ...ctx, model: undefined } as never);
			expect(ui.notify).toHaveBeenLastCalledWith(
				"Configure a provider credential, then choose a model with /model.",
				"error",
			);

			// Switched endpoint asks consent before sharing history.
			ui.confirm.mockResolvedValueOnce(false);
			await reviewCmd.handler("", { ...ctx, model: modelB } as never);
			expect(ui.confirm).toHaveBeenCalledWith(
				"Share session history?",
				expect.stringContaining(`${modelB.provider}/${modelB.id}`),
			);
			expect(streamSimple).not.toHaveBeenCalled();

			// Confirming endpoint change allows review; none result notifies clearly.
			ui.confirm.mockResolvedValueOnce(true);
			streamSimple.mockImplementationOnce(() => makeReviewStream(JSON.stringify({ shouldPropose: false })));
			await reviewCmd.handler("", { ...ctx, model: modelB } as never);
			expect(streamSimple).toHaveBeenCalledTimes(1);
			expect(ui.notify).toHaveBeenLastCalledWith(
				"No verified outcome found to propose for the latest turn.",
				"info",
			);

			// Same endpoint does NOT re-prompt consent, stages proposal with triggerReason: "manual", and opens reviewStagedProposal.
			ui.confirm.mockClear();
			streamSimple.mockImplementationOnce(() =>
				makeReviewStream(
					JSON.stringify({
						shouldPropose: true,
						outcome: "Closing sockets in cleanup eliminated EADDRINUSE.",
						evidence: "vitest integration: 18 passed, 0 failed.",
					}),
				),
			);
			ui.select.mockResolvedValueOnce("Save verified outcome locally");
			await reviewCmd.handler("", ctx as never);
			expect(ui.confirm).not.toHaveBeenCalled();
			expect(session.getEntries().at(-1)).toMatchObject({
				customType: VERIFIED_OUTCOME_V2_TYPE,
				data: {
					turnId: turn.turnId,
					text: "Closing sockets in cleanup eliminated EADDRINUSE.",
					source: {
						label: MODEL_REVIEW_SOURCE_LABEL,
						text: "vitest integration: 18 passed, 0 failed.",
					},
				},
			});

			// 3. Running /review-outcome or /verify-outcome aborts an in-flight automatic background review.
			const input = extension.handlers.get("input")![0];
			const turnEndHandler = extension.handlers.get("turn_end")![0];
			const settledHandler = extension.handlers.get("agent_settled")![0];
			const bgPrompt = "Fixed listener leak, 12 passed.";
			expect(await input({ source: "interactive", text: bgPrompt }, ctx)).toBeUndefined();
			const bgTurnId = session.appendMessage(userMsg(bgPrompt));
			dispatch!(modelA);
			const bgAnsId = session.appendMessage(assistantMsg("Listener leak resolved."));
			turnEndHandler(
				{ type: "turn_end", message: assistantMsg("Listener leak resolved."), messageEntryId: bgAnsId },
				ctx,
			);

			let bgSignal: AbortSignal | undefined;
			let resolveBgStream!: (payload: string) => void;
			streamSimple.mockImplementationOnce((_m, _c, opts: { signal?: AbortSignal }) => {
				bgSignal = opts.signal;
				const stream = createAssistantMessageEventStream();
				new Promise<string>((resolve) => {
					resolveBgStream = resolve;
				}).then((payload) => {
					stream.push({ type: "done", reason: "stop", message: assistantMsg(payload) });
				});
				return stream;
			});
			await settledHandler({ type: "agent_settled", aborted: false }, ctx);
			expect(bgSignal?.aborted).toBe(false);

			streamSimple.mockImplementationOnce(() => makeReviewStream(JSON.stringify({ shouldPropose: false })));
			ui.confirm.mockResolvedValueOnce(true);
			await reviewCmd.handler("", ctx as never);
			expect(bgSignal?.aborted).toBe(true);
			expect(ui.confirm).toHaveBeenLastCalledWith(
				"Share session history?",
				expect.stringContaining("project skill summaries"),
			);
			resolveBgStream(
				JSON.stringify({
					shouldPropose: true,
					outcome: "Stale bg proposal after /review-outcome",
					evidence: "12 passed",
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(readOutcomeProposalStore(sessionDir, cwd).proposals.some((p) => p.turnId === bgTurnId)).toBe(false);

			// /verify-outcome also aborts an in-flight automatic background review.
			const bgPrompt2 = "Resolved deadlock after lock order fix, 6 passed.";
			expect(await input({ source: "interactive", text: bgPrompt2 }, ctx)).toBeUndefined();
			const bgTurn2Id = session.appendMessage(userMsg(bgPrompt2));
			dispatch!(modelA);
			const bgAns2Id = session.appendMessage(assistantMsg("Lock order fix confirmed."));
			turnEndHandler(
				{ type: "turn_end", message: assistantMsg("Lock order fix confirmed."), messageEntryId: bgAns2Id },
				ctx,
			);
			let bgSignal2: AbortSignal | undefined;
			let resolveBgStream2!: (payload: string) => void;
			streamSimple.mockImplementationOnce((_m, _c, opts: { signal?: AbortSignal }) => {
				bgSignal2 = opts.signal;
				const stream = createAssistantMessageEventStream();
				new Promise<string>((resolve) => {
					resolveBgStream2 = resolve;
				}).then((payload) => {
					stream.push({ type: "done", reason: "stop", message: assistantMsg(payload) });
				});
				return stream;
			});
			await settledHandler({ type: "agent_settled", aborted: false }, ctx);
			expect(bgSignal2?.aborted).toBe(false);

			ui.editor.mockResolvedValueOnce(undefined);
			await extension.commands.get("verify-outcome")!.handler("", ctx as never);
			expect(bgSignal2?.aborted).toBe(true);
			resolveBgStream2(
				JSON.stringify({
					shouldPropose: true,
					outcome: "Stale bg proposal after /verify-outcome",
					evidence: "6 passed",
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(readOutcomeProposalStore(sessionDir, cwd).proposals.some((p) => p.turnId === bgTurn2Id)).toBe(false);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("holds the verifying lock while /review-outcome Share session history? consent is pending and releases on decline or abort", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-review-lock-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			const modelA = getModel("anthropic", "claude-sonnet-4-5");
			const modelB = { ...modelA, baseUrl: "https://other-endpoint.invalid/v1" };
			const session = SessionManager.create(cwd, sessionDir);
			setupSavedTurn(session, "Fix retry storm", "Add jittered backoff.", modelA);

			const extension = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, session, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);

			const streamSimple = vi.fn();
			const ui = {
				select: vi.fn(),
				confirm: vi.fn(),
				editor: vi.fn(),
				notify: vi.fn(),
				setStatus: vi.fn(),
				getEditorText: () => "",
				setEditorText: vi.fn(),
			};
			const ctx = {
				cwd,
				ui,
				model: modelB,
				modelRegistry: { hasConfiguredAuth: () => true, streamSimple },
				isIdle: () => true,
			};

			const reviewCmd = extension.commands.get("review-outcome")!;
			const verifyCmd = extension.commands.get("verify-outcome")!;
			const inputHandler = extension.handlers.get("input")![0];

			// 1. Pending consent dialog blocks /verify-outcome, second /review-outcome, and input; declining releases lock.
			const confirmOpened = Promise.withResolvers<void>();
			let resolveConfirm!: (value: boolean) => void;
			ui.confirm.mockImplementationOnce(
				() =>
					new Promise<boolean>((resolve) => {
						resolveConfirm = resolve;
						confirmOpened.resolve();
					}),
			);

			const pendingReview = reviewCmd.handler("", ctx as never);
			await confirmOpened.promise;

			await verifyCmd.handler("", ctx as never);
			expect(ui.editor).not.toHaveBeenCalled();
			expect(ui.notify).toHaveBeenLastCalledWith(
				"Finish or cancel the active outcome verification first.",
				"warning",
			);

			await reviewCmd.handler("", ctx as never);
			expect(ui.confirm).toHaveBeenCalledTimes(1);
			expect(ui.notify).toHaveBeenLastCalledWith(
				"Finish or cancel the active outcome verification first.",
				"warning",
			);

			expect(await inputHandler({ text: "Blocked during consent" }, ctx)).toEqual({ action: "handled" });
			expect(ui.setEditorText).toHaveBeenCalledWith("Blocked during consent");
			expect(ui.notify).toHaveBeenLastCalledWith("Wait for the current turn to settle.", "warning");

			resolveConfirm(false);
			await pendingReview;
			expect(streamSimple).not.toHaveBeenCalled();

			// Lock is released: /verify-outcome and input can now proceed.
			ui.editor.mockResolvedValueOnce(undefined);
			await verifyCmd.handler("", ctx as never);
			expect(ui.editor).toHaveBeenCalledTimes(1);
			expect(await inputHandler({ text: "Proceed after decline" }, ctx)).toBeUndefined();

			// 2. Session switch aborting during pending consent prevents reviewSessionOutcome even if confirm resolves true.
			const switchOpened = Promise.withResolvers<void>();
			let resolveSwitchConfirm!: (value: boolean) => void;
			ui.confirm.mockImplementationOnce(
				() =>
					new Promise<boolean>((resolve) => {
						resolveSwitchConfirm = resolve;
						switchOpened.resolve();
					}),
			);
			const switchReview = reviewCmd.handler("", ctx as never);
			await switchOpened.promise;
			await extension.handlers.get("session_before_switch")![0](
				{ type: "session_before_switch", reason: "new" },
				ctx,
			);
			resolveSwitchConfirm(true);
			await switchReview;
			expect(streamSimple).not.toHaveBeenCalled();
			expect(await inputHandler({ text: "Proceed after switch cancel" }, ctx)).toBeUndefined();
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("surfaces eligible pending outcome proposals in /skills and recovers saved-awaiting-skill-sync after sync failure", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-skills-proposal-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			// 1. Stale proposal on older turn is NOT surfaced in /skills; eligible latest-turn proposal IS surfaced at top.
			const session = SessionManager.create(cwd, sessionDir);
			const tOld = setupSavedTurn(session, "Old turn", "Old answer.");
			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: session.getSessionId(),
					turnId: tOld.turnId,
					answerId: tOld.answerId,
					turnEndId: tOld.turnEndId,
					outcomeText: "Stale old outcome",
					evidenceText: "old check",
					triggerReason: "resolution-cue",
				},
				() => {},
			);
			const tCurrent = setupSavedTurn(session, "Fix retry storm", "Add jittered backoff.");
			const authoredProcedure = {
				title: "Add jittered retry backoff",
				trigger: "When retry storm saturates upstream API",
				prerequisites: ["In project workspace"],
				steps: ["Add exponential backoff with full jitter", "Verify request rate stabilizes"],
				verification: "Load test shows 0 HTTP 429 errors",
			};
			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: session.getSessionId(),
					turnId: tCurrent.turnId,
					answerId: tCurrent.answerId,
					turnEndId: tCurrent.turnEndId,
					outcomeText: "Jittered backoff stopped the 429 retry storm.",
					evidenceText: "load test: 0 HTTP 429 errors",
					skill: { procedure: authoredProcedure },
					triggerReason: "tool-outcome",
				},
				() => {},
			);

			const ext = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, session, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const ui = {
				select: vi.fn(),
				editor: vi.fn(),
				confirm: vi.fn(),
				notify: vi.fn(),
				setStatus: vi.fn(),
			};
			const ctx = { cwd, ui, isIdle: () => true };

			// Simulate syncProjectSkills failure when approving via /skills -> keeps saved-awaiting-skill-sync!
			const syncSpy = vi.spyOn(skillsModule, "syncProjectSkills");
			syncSpy.mockResolvedValueOnce({
				store: readProjectSkillStore(sessionDir, cwd),
				addedDrafts: 0,
				addedUpdates: 0,
				changed: false,
				resolvedAuthoredProposalIds: [],
			}); // initial /skills sync before menu
			syncSpy.mockRejectedValueOnce(new Error("EACCES")); // sync inside saveVerifiedOutcome

			ui.select
				.mockImplementationOnce(async (_title: string, options: string[]) => {
					expect(options[0]).toMatch(/^\[Proposed outcome\] Jittered backoff/);
					expect(options.some((opt) => opt.includes("Stale old outcome"))).toBe(false);
					return options[0];
				})
				.mockResolvedValueOnce("Save verified outcome locally")
				.mockResolvedValueOnce("Close");

			await ext.commands.get("skills")!.handler("", ctx as never);
			syncSpy.mockRestore();

			expect(ui.notify).toHaveBeenCalledWith(
				"Verified outcome saved locally. Skill drafting failed and can be retried through /skills or relaunch.",
				"warning",
			);
			expect(
				session.getEntries().some((e) => e.type === "custom" && e.customType === VERIFIED_OUTCOME_V2_TYPE),
			).toBe(true);
			const awaitingStore = readOutcomeProposalStore(sessionDir, cwd);
			expect(awaitingStore.proposals.find((p) => p.turnId === tCurrent.turnId)?.status).toBe(
				"saved-awaiting-skill-sync",
			);

			// Recovery via /skills passes getPendingAuthoredDraftsMap into syncProjectSkills and clears saved-awaiting-skill-sync.
			ui.select.mockReset();
			ui.select.mockImplementationOnce(async (_title: string, options: string[]) => {
				expect(options[0]).toContain("[Pending v1] Add jittered retry backoff");
				return "Close";
			});
			await ext.commands.get("skills")!.handler("", ctx as never);

			const recoveredSkills = readProjectSkillStore(sessionDir, cwd);
			expect(recoveredSkills.skills).toHaveLength(1);
			expect(recoveredSkills.skills[0]!.pendingProposal?.procedure).toEqual(authoredProcedure);
			expect(
				readOutcomeProposalStore(sessionDir, cwd).proposals.some((p) => p.status === "saved-awaiting-skill-sync"),
			).toBe(false);

			// 2. Recover when the transcript commits but the proposal status update fails.
			const s2 = SessionManager.create(cwd, sessionDir);
			const tRelaunch = setupSavedTurn(s2, "Fix relaunch sync", "Persist authored draft.");
			const relaunchProcedure = {
				title: "Recover authored draft on relaunch",
				trigger: "When skill sync failed after outcome save",
				prerequisites: ["In project workspace"],
				steps: ["Persist saved-awaiting-skill-sync", "Sync on session_start"],
				verification: "Draft appears with authored steps",
			};
			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: s2.getSessionId(),
					turnId: tRelaunch.turnId,
					answerId: tRelaunch.answerId,
					turnEndId: tRelaunch.turnEndId,
					outcomeText: "Relaunch recovery verified.",
					evidenceText: "relaunch check passed",
					skill: { procedure: relaunchProcedure },
					triggerReason: "manual",
				},
				() => {},
			);

			const ext2 = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, s2, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const markSaved = vi.spyOn(outcomeProposalModule, "markProposalSavedAwaitingSkillSync");
			markSaved.mockImplementationOnce(() => {
				throw new Error("ENOSPC");
			});
			const ui2 = {
				select: vi.fn().mockResolvedValueOnce("Save verified outcome locally"),
				editor: vi.fn(),
				notify: vi.fn(),
				setStatus: vi.fn(),
			};
			await ext2.commands.get("verify-outcome")!.handler("", { cwd, ui: ui2, isIdle: () => true } as never);
			markSaved.mockRestore();
			expect(
				readOutcomeProposalStore(sessionDir, cwd).proposals.some(
					(p) => p.turnId === tRelaunch.turnId && p.status === "pending",
				),
			).toBe(true);

			setupSavedTurn(s2, "Follow up after saving the outcome", "The original draft still needs sync.");
			const skipSync = vi.spyOn(skillsModule, "syncProjectSkills").mockRejectedValueOnce(new Error("ENOSPC"));
			await ext2.handlers.get("session_start")![0](
				{ type: "session_start", reason: "startup" },
				{ cwd, ui: ui2, isIdle: () => true },
			);
			skipSync.mockRestore();
			expect(
				getPendingOutcomeProposal(readOutcomeProposalStore(sessionDir, cwd), s2.getSessionId(), tRelaunch.turnId),
			).toBeDefined();
			const archivedFile = s2.getSessionFile()!;
			const archiveDir = `${sessionDir}.archive`;
			mkdirSync(archiveDir);
			renameSync(archivedFile, join(archiveDir, basename(archivedFile)));

			const relaunchSession = SessionManager.create(cwd, sessionDir);
			const relaunchExt = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, relaunchSession, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const relaunchUi = { select: vi.fn(), notify: vi.fn(), setStatus: vi.fn() };
			await relaunchExt.handlers.get("session_start")![0](
				{ type: "session_start", reason: "startup" },
				{ cwd, ui: relaunchUi, isIdle: () => true },
			);
			const finalSkills = readProjectSkillStore(sessionDir, cwd);
			expect(
				finalSkills.skills.some((s) => s.pendingProposal?.procedure.title === "Recover authored draft on relaunch"),
			).toBe(true);
			expect(readOutcomeProposalStore(sessionDir, cwd).proposals.some((p) => p.turnId === tRelaunch.turnId)).toBe(
				false,
			);

			const target = finalSkills.skills.find(
				(skill) => skill.pendingProposal?.procedure.title === relaunchProcedure.title,
			)!;
			approveSkillProposal(sessionDir, cwd, target.skillId, () => {});
			proposeSkillUpdate(sessionDir, cwd, target.skillId, { ...relaunchProcedure, title: "Owner edit" }, () => {});
			const queuedTurn = setupSavedTurn(relaunchSession, "Fix a second recovery issue", "Use the new procedure.");
			const queuedProcedure = { ...relaunchProcedure, title: "Verified follow-up procedure" };
			stageOutcomeProposal(
				sessionDir,
				cwd,
				{
					sessionId: relaunchSession.getSessionId(),
					...queuedTurn,
					outcomeText: "Follow-up recovery verified.",
					evidenceText: "recovery passed",
					skill: { targetSkillId: target.skillId, procedure: queuedProcedure },
					triggerReason: "manual",
				},
				() => {},
			);
			relaunchUi.select.mockResolvedValueOnce("Save verified outcome locally");
			await relaunchExt.commands
				.get("verify-outcome")!
				.handler("", { cwd, ui: relaunchUi, isIdle: () => true } as never);
			const readTarget = () =>
				readProjectSkillStore(sessionDir, cwd).skills.find((skill) => skill.skillId === target.skillId);
			expect(readTarget()?.pendingProposal?.procedure.title).toBe("Owner edit");
			expect(
				readOutcomeProposalStore(sessionDir, cwd).proposals.find((p) => p.turnId === queuedTurn.turnId)?.status,
			).toBe("saved-awaiting-skill-sync");
			declineSkillProposal(sessionDir, cwd, target.skillId, () => {});
			relaunchUi.select.mockResolvedValueOnce("Close");
			await relaunchExt.commands.get("skills")!.handler("", { cwd, ui: relaunchUi, isIdle: () => true } as never);
			expect(readTarget()?.pendingProposal?.procedure).toEqual(queuedProcedure);
			expect(readTarget()?.activeVersion).toBe(1);

			await forgetOutcome(sessionDir, cwd, relaunchSession.getSessionId(), queuedTurn.turnId, () => {});
			expect(readTarget()?.pendingProposal).toBeUndefined();
			expect(readTarget()?.activeVersion).toBe(1);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("keeps manual verification and existing skills available when proposal storage is unreadable", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-damaged-proposals-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });
			const session = SessionManager.create(cwd, sessionDir);
			const turn = setupSavedTurn(session);
			const corruptPath = join(sessionDir, OUTCOME_PROPOSAL_STORE_FILENAME);
			const corruptBytes = "{ incomplete proposal store";
			writeFileSync(corruptPath, corruptBytes, "utf8");
			const extension = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, session, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const ui = {
				select: vi.fn().mockResolvedValueOnce("Save verified outcome locally").mockResolvedValueOnce("Close"),
				editor: vi
					.fn()
					.mockResolvedValueOnce("Draining the pool fixed the timeout.")
					.mockResolvedValueOnce("24 passed."),
				notify: vi.fn(),
				setStatus: vi.fn(),
			};
			const ctx = { cwd, ui, isIdle: () => true } as never;
			await extension.commands.get("verify-outcome")!.handler("", ctx);
			expect(session.getEntries().at(-1)).toMatchObject({
				customType: VERIFIED_OUTCOME_V2_TYPE,
				data: { turnId: turn.turnId, text: "Draining the pool fixed the timeout." },
			});
			await extension.commands.get("skills")!.handler("", ctx);
			expect(ui.select).toHaveBeenLastCalledWith(
				"Project skills (drafts and reviewed)",
				expect.arrayContaining([expect.stringMatching(/^\[Pending v1\]/u)]),
			);
			expect(ui.notify).toHaveBeenCalledWith(
				expect.stringContaining("Outcome proposals could not be read"),
				"warning",
			);
			expect(readFileSync(corruptPath, "utf8")).toBe(corruptBytes);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("records v2 outcome in a resumed session with no configured model, creates one draft, and refuses duplicate verification", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-verify-v2-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			const initial = SessionManager.create(cwd, sessionDir);
			const { turnId, answerId, turnEndId } = setupSavedTurn(
				initial,
				"Fix ERR_VERIFY_CMD",
				"Use pool=1\x1b]0;title\x07 and re-run.",
			);
			const beforeBytes = readFileSync(initial.getSessionFile()!);

			const resumed = SessionManager.open(initial.getSessionFile()!, sessionDir);
			const extension = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, resumed, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);

			const ui = {
				editor: vi.fn(),
				select: vi.fn(),
				notify: vi.fn(),
				setStatus: vi.fn(),
			};
			// Notice: model is undefined (resumed session without configured model).
			const ctx = { cwd, ui, model: undefined, isIdle: () => true };

			const outcomeText = "Verified pool=1 fixed the flake.";
			const evidenceText = "line 1 ✓ café\nline 2 — 10/10 passed";
			const expectedSha = createHash("sha256").update(evidenceText, "utf8").digest("hex");

			// Step 1: Escape at outcome editor drops everything.
			ui.editor.mockResolvedValueOnce(undefined);
			const verifyCmd = extension.commands.get("verify-outcome")!;
			await verifyCmd.handler("", ctx as never);
			expect(readFileSync(initial.getSessionFile()!)).toEqual(beforeBytes);

			// Step 2: Empty and oversized fields return user to editing, then Escape at evidence editor drops everything.
			ui.editor
				.mockResolvedValueOnce("   \n  ")
				.mockResolvedValueOnce("x".repeat(MAX_OUTCOME_CODE_UNITS + 1))
				.mockResolvedValueOnce(outcomeText)
				.mockResolvedValueOnce("")
				.mockResolvedValueOnce("b".repeat(MAX_SOURCE_BYTES + 1))
				.mockResolvedValueOnce(undefined);
			await verifyCmd.handler("", ctx as never);
			expect(readFileSync(initial.getSessionFile()!)).toEqual(beforeBytes);
			expect(ui.editor).toHaveBeenCalledWith(expect.stringContaining("\\u{1b}]0;title\\u{7}"), "");

			// Step 3: Default Cancel at final review drops everything.
			ui.editor.mockResolvedValueOnce(outcomeText).mockResolvedValueOnce(evidenceText);
			ui.select.mockImplementationOnce(async (title: string, options: string[]) => {
				expect(title).toContain("Save verified outcome locally?");
				expect(title).toContain(turnId);
				expect(title).toContain(outcomeText);
				expect(title).toContain("stays in the local transcript");
				expect(options[0]).toBe("Cancel");
				return options[0];
			});
			await verifyCmd.handler("", ctx as never);
			expect(readFileSync(initial.getSessionFile()!)).toEqual(beforeBytes);

			// Step 4: Confirm save appends one v2 entry preserving prior bytes and syncs one inactive draft.
			ui.editor.mockResolvedValueOnce(outcomeText).mockResolvedValueOnce(evidenceText);
			ui.select.mockResolvedValueOnce("Save verified outcome locally");
			await verifyCmd.handler("", ctx as never);

			const afterBytes = readFileSync(initial.getSessionFile()!);
			expect(afterBytes.subarray(0, beforeBytes.length)).toEqual(beforeBytes);
			const appendedLines = afterBytes
				.subarray(beforeBytes.length)
				.toString("utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { customType: string; parentId: string; data: unknown });
			expect(appendedLines).toHaveLength(1);
			expect(appendedLines[0]).toMatchObject({
				type: "custom",
				customType: VERIFIED_OUTCOME_V2_TYPE,
				parentId: turnEndId,
				data: {
					projectId: projectId(cwd),
					sessionId: resumed.getSessionId(),
					turnId,
					answerId,
					turnEndId,
					text: outcomeText,
					source: {
						label: VERIFICATION_SOURCE_LABEL,
						text: evidenceText,
						sha256: expectedSha,
					},
				},
			});

			const store = readProjectSkillStore(sessionDir, cwd);
			expect(store.skills).toHaveLength(1);
			expect(store.skills[0]!.activeVersion).toBeUndefined();
			expect(readFileSync(join(sessionDir, SKILL_STORE_FILENAME), "utf8")).not.toContain(evidenceText);

			// Step 5: Repeating /verify-outcome refuses without writing a second record.
			ui.editor.mockClear();
			ui.select.mockClear();
			await verifyCmd.handler("", ctx as never);
			expect(ui.editor).not.toHaveBeenCalled();
			expect(ui.select).not.toHaveBeenCalled();
			expect(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/already/i), "warning");
			expect(readFileSync(initial.getSessionFile()!)).toEqual(afterBytes);

			// Step 6: /recall-source opens the v2 evidence locally.
			await extension.commands.get("recall-source")!.handler(`${resumed.getSessionId()} ${turnId}`, ctx as never);
			expect(ui.editor).toHaveBeenCalledWith(`${VERIFICATION_SOURCE_LABEL} [sha256 ${expectedSha}]`, evidenceText);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("refuses empty, busy, canceled, failed, interrupted, --no-learning, and already-verified legacy turns, while allowing a later saved retry", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-verify-guards-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			const model = getModel("anthropic", "claude-sonnet-4-5");

			// 1. --no-learning refuses before any UI or reads/writes.
			const noLearningSession = SessionManager.create(cwd, sessionDir);
			setupSavedTurn(noLearningSession);
			const noLearningExt = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, noLearningSession, () => {}, { learningEnabled: false });
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const noLearnUi = { editor: vi.fn(), select: vi.fn(), notify: vi.fn(), setStatus: vi.fn() };
			await noLearningExt.commands
				.get("verify-outcome")!
				.handler("", { cwd, ui: noLearnUi, isIdle: () => true } as never);
			expect(noLearnUi.editor).not.toHaveBeenCalled();
			expect(noLearnUi.notify).toHaveBeenCalledWith(expect.stringContaining("--no-learning"), "warning");

			// 2. Empty session, busy turn, canceled/failed/interrupted latest turn after an older saved turn, and retry.
			const session = SessionManager.create(cwd, sessionDir);
			const extension = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, session, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const ui = {
				editor: vi.fn(),
				select: vi.fn(),
				confirm: vi.fn(),
				notify: vi.fn(),
				setStatus: vi.fn(),
				getEditorText: () => "",
				setEditorText: vi.fn(),
			};
			const ctx = { cwd, ui, model, modelRegistry: { hasConfiguredAuth: () => true }, isIdle: () => true };
			const verifyCmd = extension.commands.get("verify-outcome")!;

			// Empty session
			await verifyCmd.handler("", ctx as never);
			expect(ui.editor).not.toHaveBeenCalled();

			// Arguments refused
			await verifyCmd.handler("secret args", ctx as never);
			expect(ui.editor).not.toHaveBeenCalled();
			expect(ui.notify).toHaveBeenLastCalledWith("Use /verify-outcome without arguments.", "warning");

			// Save turn 1, then add a canceled turn 2 -> must refuse (never target turn 1).
			setupSavedTurn(session, "Turn 1", "Saved answer 1");
			const canceledTurn = session.appendMessage(userMsg("Turn 2 canceled"));
			session.appendCustomEntry(TURN_START_TYPE, { turnId: canceledTurn, provider: "p", model: "m" });
			session.appendCustomEntry(TURN_END_TYPE, { turnId: canceledTurn, status: "canceled" });
			await verifyCmd.handler("", ctx as never);
			expect(ui.editor).not.toHaveBeenCalled();

			// Add a failed turn 3 -> must refuse.
			const failedTurn = session.appendMessage(userMsg("Turn 3 failed"));
			session.appendCustomEntry(TURN_START_TYPE, { turnId: failedTurn, provider: "p", model: "m" });
			const failedAns = session.appendMessage({ ...assistantMsg("Error"), stopReason: "error" as const });
			session.appendCustomEntry(TURN_END_TYPE, { turnId: failedTurn, status: "failed", answerId: failedAns });
			await verifyCmd.handler("", ctx as never);
			expect(ui.editor).not.toHaveBeenCalled();

			// Add an interrupted turn 4 -> must refuse.
			const interruptedTurn = session.appendMessage(userMsg("Turn 4 interrupted"));
			session.appendCustomEntry(TURN_START_TYPE, { turnId: interruptedTurn, provider: "p", model: "m" });
			await verifyCmd.handler("", ctx as never);
			expect(ui.editor).not.toHaveBeenCalled();

			// Busy (non-idle) -> must refuse.
			await verifyCmd.handler("", { ...ctx, isIdle: () => false } as never);
			expect(ui.editor).not.toHaveBeenCalled();

			// Explicit saved retry (turn 5) -> has its own turnId and CAN be verified.
			const retry = setupSavedTurn(session, "Turn 5 retry", "Retry saved answer.");
			ui.editor.mockResolvedValueOnce("Retry worked").mockResolvedValueOnce("retry passed");
			ui.select.mockResolvedValueOnce("Save verified outcome locally");
			await verifyCmd.handler("", ctx as never);
			const v2Entries = session
				.getEntries()
				.filter((e) => e.type === "custom" && e.customType === VERIFIED_OUTCOME_V2_TYPE);
			expect(v2Entries).toHaveLength(1);
			expect((v2Entries[0] as { data: { turnId: string } }).data.turnId).toBe(retry.turnId);

			// Legacy v1 verified turn -> must refuse re-verification.
			const legacySession = SessionManager.create(cwd, sessionDir);
			const legacySourceText = "legacy source\n";
			const legacySha = createHash("sha256").update(legacySourceText, "utf8").digest("hex");
			const lTurn = legacySession.appendMessage(userMsg("Legacy turn"));
			legacySession.appendCustomEntry(TURN_START_TYPE, {
				turnId: lTurn,
				provider: "p",
				model: "m",
				source: { label: "old.log", text: legacySourceText, sha256: legacySha },
			});
			const lAns = legacySession.appendMessage(assistantMsg("Legacy answer"));
			legacySession.appendCustomEntry(TURN_END_TYPE, { turnId: lTurn, status: "saved", answerId: lAns });
			legacySession.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
				projectId: projectId(cwd),
				sessionId: legacySession.getSessionId(),
				turnId: lTurn,
				answerId: lAns,
				sourceSha256: legacySha,
				text: "Legacy outcome",
			});
			const legacyExt = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, legacySession, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const legacyUi = { editor: vi.fn(), select: vi.fn(), notify: vi.fn(), setStatus: vi.fn() };
			await legacyExt.commands
				.get("verify-outcome")!
				.handler("", { cwd, ui: legacyUi, isIdle: () => true } as never);
			expect(legacyUi.editor).not.toHaveBeenCalled();
			expect(legacyUi.notify).toHaveBeenCalledWith(expect.stringMatching(/already/i), "warning");
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("handles append failure by latching storageFailed and handles skill-store sync failure independently of outcome save", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-verify-errors-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			// 1. Append failure latches storageFailed and blocks subsequent verification attempts.
			const failSession = SessionManager.create(cwd, sessionDir);
			setupSavedTurn(failSession);
			const failExt = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, failSession, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const failUi = { editor: vi.fn(), select: vi.fn(), notify: vi.fn(), setStatus: vi.fn() };
			const failCtx = { cwd, ui: failUi, isIdle: () => true };

			const appendSpy = vi.spyOn(failSession, "appendCustomEntry").mockImplementation(() => {
				throw new Error("ENOSPC");
			});
			failUi.editor.mockResolvedValueOnce("Outcome").mockResolvedValueOnce("Evidence");
			failUi.select.mockResolvedValueOnce("Save verified outcome locally");
			await failExt.commands.get("verify-outcome")!.handler("", failCtx as never);
			appendSpy.mockRestore();

			expect(failUi.notify).toHaveBeenCalledWith(STORAGE_FAILED_MESSAGE, "error");
			expect(failUi.setStatus).toHaveBeenCalledWith("openfrost", "Save failed · reopen after checking storage");

			// Second attempt in the same session must be refused without opening editors.
			failUi.editor.mockClear();
			await failExt.commands.get("verify-outcome")!.handler("", failCtx as never);
			expect(failUi.editor).not.toHaveBeenCalled();
			expect(failUi.notify).toHaveBeenLastCalledWith(STORAGE_FAILED_MESSAGE, "error");

			// 2. Skill sync failure after successful append still reports outcome saved and allows later sync.
			const syncSession = SessionManager.create(cwd, sessionDir);
			const { turnId } = setupSavedTurn(syncSession, "Fix sync independence", "Saved answer.");
			const syncExt = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, syncSession, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const syncUi = { editor: vi.fn(), select: vi.fn(), notify: vi.fn(), setStatus: vi.fn() };
			const syncSpy = vi.spyOn(skillsModule, "syncProjectSkills").mockRejectedValueOnce(new Error("EACCES"));
			syncUi.editor.mockResolvedValueOnce("Outcome saved despite sync fail").mockResolvedValueOnce("Evidence text");
			syncUi.select.mockResolvedValueOnce("Save verified outcome locally");
			await syncExt.commands.get("verify-outcome")!.handler("", { cwd, ui: syncUi, isIdle: () => true } as never);
			syncSpy.mockRestore();

			expect(syncUi.notify).toHaveBeenCalledWith(expect.stringMatching(/saved locally.*\/skills/i), "warning");
			expect(
				syncSession.getEntries().some((e) => e.type === "custom" && e.customType === VERIFIED_OUTCOME_V2_TYPE),
			).toBe(true);
			const laterSync = await syncProjectSkills(sessionDir, cwd, () => {});
			expect(laterSync.store.skills.some((s) => s.originTurnId === turnId)).toBe(true);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("keeps the verification dialog exclusive and rechecks lease, dispatch state, and forget state synchronously before append", async () => {
		const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-exp-verify-exclusive-")));
		try {
			const cwd = join(tempRoot, "project");
			const sessionDir = join(tempRoot, "home", "projects", projectId(cwd));
			mkdirSync(cwd, { recursive: true });
			mkdirSync(sessionDir, { recursive: true });

			// Seed a prior outcome in alpha so input handler pauses in preparation when a new prompt matches it.
			const prior = SessionManager.create(cwd, sessionDir);
			const priorSetup = setupSavedTurn(prior, "Fix ERR_PREPARE_LOCK", "Prior answer.");
			const priorSource = "prior evidence\n";
			const priorSha = createHash("sha256").update(priorSource, "utf8").digest("hex");
			prior.appendCustomEntry(VERIFIED_OUTCOME_V2_TYPE, {
				projectId: projectId(cwd),
				sessionId: prior.getSessionId(),
				turnId: priorSetup.turnId,
				answerId: priorSetup.answerId,
				turnEndId: priorSetup.turnEndId,
				text: "Prior verified outcome for ERR_PREPARE_LOCK",
				source: { label: VERIFICATION_SOURCE_LABEL, text: priorSource, sha256: priorSha },
			});

			const session = SessionManager.create(cwd, sessionDir);
			const saved = setupSavedTurn(session, "Initial saved turn", "Saved answer.");
			let leaseOk = true;
			let dispatch: ReturnType<typeof registerExperience> | undefined;
			const extension = await loadExtensionFromFactory(
				(pi) => {
					dispatch = registerExperience(pi, session, () => {
						if (!leaseOk) throw new Error(LEASE_LOST_MESSAGE);
					});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);

			const model = getModel("anthropic", "claude-sonnet-4-5");
			let releaseInputSelect: ((choice: string | undefined) => void) | undefined;
			let releaseVerifyEditor: ((value: string | undefined) => void) | undefined;
			const ui = {
				editor: vi.fn(),
				select: vi.fn(),
				confirm: vi.fn(),
				notify: vi.fn(),
				setStatus: vi.fn(),
				getEditorText: () => "",
				setEditorText: vi.fn(),
			};
			const ctx = {
				cwd,
				ui,
				model,
				modelRegistry: { hasConfiguredAuth: () => true },
				isIdle: () => true,
			};
			const verifyCmd = extension.commands.get("verify-outcome")!;
			const inputHandler = extension.handlers.get("input")![0];

			// 1. While preparing another dispatch, /verify-outcome is refused.
			const inputSelectOpened = Promise.withResolvers<void>();
			ui.select.mockImplementationOnce(
				() =>
					new Promise<string | undefined>((resolve) => {
						releaseInputSelect = resolve;
						inputSelectOpened.resolve();
					}),
			);
			const inputPromise = inputHandler({ text: "Fix ERR_PREPARE_LOCK" }, ctx);
			await inputSelectOpened.promise;
			await verifyCmd.handler("", ctx as never);
			expect(ui.editor).not.toHaveBeenCalled();
			expect(ui.notify).toHaveBeenCalledWith("Wait for the current turn to settle.", "warning");
			releaseInputSelect!(undefined);
			await inputPromise;

			// 2. While verification dialog is open, a second /verify-outcome and a new prompt input are both refused.
			ui.editor.mockImplementationOnce(
				() =>
					new Promise<string | undefined>((resolve) => {
						releaseVerifyEditor = resolve;
					}),
			);
			const verifyPromise = verifyCmd.handler("", ctx as never);
			await Promise.resolve();
			await verifyCmd.handler("", ctx as never);
			expect(ui.notify).toHaveBeenCalledWith("Finish or cancel the active outcome verification first.", "warning");
			expect(await inputHandler({ text: "Blocked while verifying" }, ctx)).toEqual({ action: "handled" });
			expect(ui.setEditorText).toHaveBeenCalledWith("Blocked while verifying");
			releaseVerifyEditor!(undefined);
			await verifyPromise;

			// 3. Lease loss between dialog confirmation and append refuses without writing.
			const beforeLeaseLoss = readFileSync(session.getSessionFile()!);
			ui.editor.mockResolvedValueOnce("Outcome").mockResolvedValueOnce("Evidence");
			ui.select.mockImplementationOnce(async () => {
				leaseOk = false;
				return "Save verified outcome locally";
			});
			await verifyCmd.handler("", ctx as never);
			expect(ui.notify).toHaveBeenLastCalledWith(LEASE_LOST_MESSAGE, "error");
			expect(readFileSync(session.getSessionFile()!)).toEqual(beforeLeaseLoss);
			leaseOk = true;

			// 4. While an active turn is running/settling (after authorizeDispatch, before agent_settled), /verify-outcome is refused.
			await inputHandler({ text: "Ordinary prompt" }, ctx);
			session.appendMessage(userMsg("Ordinary prompt"));
			dispatch!(model);
			ui.editor.mockClear();
			await verifyCmd.handler("", ctx as never);
			expect(ui.editor).not.toHaveBeenCalled();
			expect(ui.notify).toHaveBeenLastCalledWith("Wait for the current turn to settle.", "warning");
			await extension.handlers.get("agent_settled")![0]({ type: "agent_settled", aborted: false }, ctx);

			// 5. Forgotten turn (after an outcome was recorded and forgotten) refuses re-verification even with transcript intact.
			await forgetOutcome(sessionDir, cwd, prior.getSessionId(), priorSetup.turnId, () => {});
			const priorResumed = SessionManager.open(prior.getSessionFile()!, sessionDir);
			const priorExt = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, priorResumed, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const priorUi = { editor: vi.fn(), select: vi.fn(), notify: vi.fn(), setStatus: vi.fn() };
			await priorExt.commands.get("verify-outcome")!.handler("", { cwd, ui: priorUi, isIdle: () => true } as never);
			expect(priorUi.editor).not.toHaveBeenCalled();
			expect(priorUi.notify).toHaveBeenCalledWith(expect.stringMatching(/forgotten/i), "warning");

			// Also test forgetting turn directly in skills.json when transcript has no v2 entry (forgotten-only state).
			const forgottenOnlySession = SessionManager.create(cwd, sessionDir);
			const forgottenOnlyTurn = setupSavedTurn(forgottenOnlySession, "Forgotten key", "Saved answer.");
			const storeWithForget = readProjectSkillStore(sessionDir, cwd);
			storeWithForget.forgottenOutcomeKeys.push(
				`${forgottenOnlySession.getSessionId()}:${forgottenOnlyTurn.turnId}`,
			);
			writeFileSync(join(sessionDir, SKILL_STORE_FILENAME), JSON.stringify(storeWithForget));
			const forgottenOnlyExt = await loadExtensionFromFactory(
				(pi) => {
					registerExperience(pi, forgottenOnlySession, () => {});
				},
				cwd,
				createEventBus(),
				createExtensionRuntime(),
			);
			const forgottenOnlyUi = { editor: vi.fn(), select: vi.fn(), notify: vi.fn(), setStatus: vi.fn() };
			await forgottenOnlyExt.commands
				.get("verify-outcome")!
				.handler("", { cwd, ui: forgottenOnlyUi, isIdle: () => true } as never);
			expect(forgottenOnlyUi.editor).not.toHaveBeenCalled();
			expect(forgottenOnlyUi.notify).toHaveBeenCalledWith(expect.stringMatching(/forgotten/i), "warning");
			void saved;
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});
});
