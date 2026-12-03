import { getModel } from "@earendil-works/pi-ai/compat";
import { expect, test, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { registerExperience } from "../src/openfrost/experience.ts";
import { userMsg } from "./utilities.ts";

test("explicit source lookup follows a saved outcome across session branches", async () => {
	const session = SessionManager.inMemory();
	const root = session.appendMessage(userMsg("Start"));
	const turnId = session.appendMessage(userMsg("Read the build log"));
	session.appendCustomEntry("openfrost.turn-start.v1", {
		turnId,
		source: { label: "build.log", sha256: "fixture-hash", text: "The exact excerpt." },
	});
	session.appendCustomEntry("openfrost.verified-outcome.v1", { turnId, text: "Verified" });
	session.branch(root);
	session.appendMessage(userMsg("Take another path"));

	const extension = await loadExtensionFromFactory(
		(pi) => {
			registerExperience(pi, session, () => {});
		},
		process.cwd(),
		createEventBus(),
		createExtensionRuntime(),
	);
	const command = extension.commands.get("sources")!;
	const ui = { editor: vi.fn(), notify: vi.fn() };
	const context = { ui } as unknown as Parameters<typeof command.handler>[1];
	await command.handler("", context);
	expect(ui.editor).not.toHaveBeenCalled();
	await command.handler(turnId, context);
	expect(ui.editor).toHaveBeenCalledWith("build.log [sha256 fixture-hash]", "The exact excerpt.");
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
