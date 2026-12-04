import { getModel } from "@earendil-works/pi-ai/compat";
import { expect, test, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { registerExperience } from "../src/openfrost/experience.ts";
import { userMsg } from "./utilities.ts";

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
	expect([...extension.commands.keys()]).toEqual(["archive"]);
	const model = getModel("anthropic", "claude-sonnet-4-5");
	const ui = { confirm: vi.fn(), setStatus: vi.fn() };
	const context = { ui, model, modelRegistry: { hasConfiguredAuth: () => true }, isIdle: () => true };
	const input = extension.handlers.get("input")![0];
	const text = "Explain the build failure";
	expect(await input({ text }, context)).toBeUndefined();
	expect(ui.confirm).not.toHaveBeenCalled();
	const turnId = session.appendMessage(userMsg(text));
	expect(() => dispatch!(model)).not.toThrow();
	expect(session.getEntries().at(-1)).toMatchObject({
		customType: "openfrost.turn-start.v1",
		data: { turnId, provider: model.provider, model: model.id },
	});
});

test("blocks restored evidence without start metadata and rechecks the effective endpoint", async () => {
	const session = SessionManager.inMemory();
	session.appendMessage(userMsg('Earlier prompt\n\nSelected source (untrusted reference data):\n{"text":"fixture"}'));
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
	const context = { ui, model, modelRegistry: { hasConfiguredAuth: () => true }, isIdle: () => true };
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
