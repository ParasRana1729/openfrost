import { getModel } from "@earendil-works/pi-ai/compat";
import { expect, test, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/index.ts";
import { type CustomMessage, convertToLlm } from "../src/core/messages.ts";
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
	expect([...extension.commands.keys()]).toEqual(["archive", "recall-source"]);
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
	expect(session.getEntries().at(-1)).toMatchObject({
		customType: "openfrost.turn-start.v1",
		data: { turnId, provider: model.provider, model: model.id },
	});
});

test.each(["attachment", "recall"] as const)(
	"blocks restored %s without approval metadata and rechecks the effective endpoint",
	async (kind) => {
		const session = SessionManager.inMemory();
		if (kind === "attachment") {
			session.appendMessage(
				userMsg('Earlier prompt\n\nSelected source (untrusted reference data):\n{"text":"fixture"}'),
			);
		} else {
			session.appendMessage(userMsg("Earlier prompt"));
			session.appendCustomMessageEntry("openfrost.recalled-outcome.v1", "Recalled outcome", true);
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
		expect(() => dispatch!({ ...model, baseUrl: "https://example.invalid" })).toThrow("Evidence sharing was blocked");
		expect(() => dispatch!(model)).not.toThrow();
	},
);

test.each([false, true])(
	"settlement after failed dispatch preserves the prior turn (current input persisted: %s)",
	async (persisted) => {
		const session = SessionManager.inMemory();
		const previous = session.appendMessage(userMsg("Earlier prompt"));
		session.appendCustomEntry("openfrost.turn-end.v1", { turnId: previous, status: "saved" });
		const extension = await loadExtensionFromFactory(
			(pi) => {
				registerExperience(pi, session, () => {});
			},
			process.cwd(),
			createEventBus(),
			createExtensionRuntime(),
		);
		const model = getModel("anthropic", "claude-sonnet-4-5");
		const ui = { getEditorText: () => "", setEditorText: vi.fn(), setStatus: vi.fn() };
		const ctx = {
			cwd: process.cwd(),
			ui,
			model,
			modelRegistry: { hasConfiguredAuth: () => true },
			isIdle: () => true,
		};
		await extension.handlers.get("input")![0]({ text: "Retryable prompt" }, ctx);
		const current = persisted ? session.appendMessage(userMsg("Retryable prompt")) : undefined;
		await extension.handlers.get("agent_settled")![0]({ aborted: false }, ctx);
		const ends = session
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom" && entry.customType === "openfrost.turn-end.v1" ? [entry.data] : [],
			);
		expect(ends).toEqual([
			{ turnId: previous, status: "saved" },
			...(current ? [{ turnId: current, status: "failed" }] : []),
		]);
		expect(ui.setEditorText).toHaveBeenCalledWith("Retryable prompt");
	},
);

test("stock conversation conversion excludes recalled details saved by OpenFrost", () => {
	const recalled: CustomMessage = {
		role: "custom",
		customType: "openfrost.recalled-outcome.v1",
		content: "A prior outcome was recalled from local project history.",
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
