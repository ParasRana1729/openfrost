import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import {
	approveSkillProposal,
	proposeSkillUpdate,
	readProjectSkillStore,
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
	SOURCE_MARKER,
	TURN_END_TYPE,
	TURN_START_TYPE,
	VERIFIED_OUTCOME_TYPE,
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
		expect([...extension.commands.keys()]).toEqual(["archive", "recall-source", "skills"]);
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

	test.each(["attachment", "recall"] as const)(
		"blocks restored %s without approval metadata and rechecks the effective endpoint",
		async (kind) => {
			const session = SessionManager.inMemory();
			if (kind === "attachment") {
				session.appendMessage(userMsg(`Earlier prompt${SOURCE_MARKER}{"text":"fixture"}`));
			} else {
				session.appendMessage(userMsg("Earlier prompt"));
				session.appendCustomMessageEntry(RECALLED_OUTCOME_TYPE, "Recalled outcome", true);
			}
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
			expect(() => dispatch!({ ...model, baseUrl: "https://example.invalid" })).toThrow(
				"Evidence sharing was blocked",
			);
			expect(() => dispatch!(model)).not.toThrow();
		},
	);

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
