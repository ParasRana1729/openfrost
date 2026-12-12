import type { ModelsRefreshResult } from "@earendil-works/pi-ai";
import { setKeybindings, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { ModelSelectorComponent } from "../src/modes/interactive/components/model-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

function createFakeTui(rows = 24): TUI {
	return { terminal: { rows }, requestRender: () => {} } as unknown as TUI;
}

function selectedModelId(selector: ModelSelectorComponent): string | undefined {
	const row = stripAnsi(selector.render(120).join("\n"))
		.split("\n")
		.find((line) => line.startsWith("→"));
	return row?.replace(/^→\s*(✓\s*)?/, "").split(" ")[0];
}

describe("model selector", () => {
	let harness: Harness | undefined;

	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("keeps the current model marked while browsing", async () => {
		harness = await createHarness({
			models: [
				{ id: "current-model", name: "Current Model", reasoning: true },
				{ id: "browsed-model", name: "Browsed Model", reasoning: true },
			],
		});
		const currentModel = harness.getModel("current-model")!;
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			currentModel,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		const getModelRow = (id: string): string | undefined =>
			stripAnsi(selector.render(120).join("\n"))
				.split("\n")
				.find((line) => line.includes(`${id} [`))
				?.trimEnd();

		expect(getModelRow("current-model")).toBe(`→ ✓ current-model [${currentModel.provider}]`);
		selector.handleInput("\x1b[B");
		expect(getModelRow("current-model")).toBe(`  ✓ current-model [${currentModel.provider}]`);
		expect(getModelRow("browsed-model")).toBe(`→   browsed-model [${currentModel.provider}]`);
		selector.dispose();
	});

	describe("OpenFrost", () => {
		beforeEach(() => initTheme("openfrost-dark"));
		afterEach(() => initTheme("dark"));

		it.each([
			[36, 18, 5, 4],
			[47, 20, 5, 6],
			[80, 24, 3, 13],
		])("fits results and hints at %ix%i", async (width, rows, footer, minimum) => {
			harness = await createHarness({
				models: Array.from({ length: 18 }, (_, index) => ({ id: `model-${index}-with-a-very-long-identifier` })),
			});
			const current = harness.getModel("model-0-with-a-very-long-identifier")!;
			const tui = createFakeTui(rows);
			const renderRequest = vi.spyOn(tui, "requestRender");
			const selector = new ModelSelectorComponent(
				tui,
				current,
				harness.session.modelRuntime,
				[],
				vi.fn(),
				vi.fn(),
				undefined,
				vi.fn(),
			);
			const render = () => selector.render(width).map((line) => stripAnsi(line).trimEnd());
			await vi.waitFor(() => expect(renderRequest).toHaveBeenCalledTimes(2));
			const lines = render();
			const results = lines.filter((line) => line.includes(`${current.provider}/model-`));
			expect(results.length).toBeGreaterThanOrEqual(minimum);
			expect(lines.length).toBeLessThanOrEqual(rows - footer - 1);
			expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
			expect(lines.join("\n")).toMatch(/Choose a model +1 of 18/);
			expect(lines.join("\n")).toContain("Esc Cancel");
			expect(lines.join("\n")).not.toMatch(/refreshed|configured providers|\/login/);
			expect(results[0].trim()).toMatch(/^→ .* ✓$/);
			selector.handleInput("\x1b[B");
			expect(render()).toContain(results[0].replace("→", " "));
			expect(render().join("\n")).toContain(`→ ${current.provider}/model-1-`);
			selector.handleInput("\x1b[6~");
			expect(render().join("\n")).toContain(`${results.length + 2} of 18`);
			selector.dispose();
		});

		it("shows setup only for an empty catalog and respects login availability", async () => {
			harness = await createHarness();
			const runtime = harness.session.modelRuntime;
			vi.spyOn(runtime, "getAvailableSnapshot").mockReturnValue([]);
			vi.spyOn(runtime, "refresh").mockResolvedValue({ aborted: false, errors: new Map() });
			const selector = new ModelSelectorComponent(
				createFakeTui(18),
				undefined,
				runtime,
				[],
				vi.fn(),
				vi.fn(),
				undefined,
				undefined,
				undefined,
				false,
			);
			await vi.waitFor(() => {
				const lines = stripAnsi(selector.render(36).join("\n"));
				expect(lines).toContain("Set API keys before launching.");
				expect(lines).not.toContain("/login");
			});
			selector.dispose();
		});

		it("keeps scope and remapped keys visible with a refresh error", async () => {
			setKeybindings(new KeybindingsManager({ "app.models.save": "ctrl+r" }));
			harness = await createHarness({ models: [{ id: "alpha" }, { id: "beta" }] });
			const runtime = harness.session.modelRuntime;
			vi.spyOn(runtime, "refresh").mockResolvedValue({
				aborted: false,
				errors: new Map([["faux", new Error("offline")]]),
			});
			const current = harness.getModel("alpha")!;
			const save = vi.fn();
			const selector = new ModelSelectorComponent(
				createFakeTui(18),
				current,
				runtime,
				[{ model: current }],
				vi.fn(),
				vi.fn(),
				undefined,
				save,
				current,
			);
			const render = () => stripAnsi(selector.render(36).join("\n"));
			await vi.waitFor(() => expect(render()).toContain("Refresh failed for faux"));
			expect(render()).toContain("Scoped models");
			expect(render()).toContain("1 of 1");
			expect(render()).toContain("Ctrl+R Set default");
			expect(render()).toMatch(/→ faux\/alpha · default +✓/);
			selector.handleInput("\t");
			expect(render()).toContain("All models");
			expect(render()).toContain("1 of 2");
			expect(selector.render(36).length).toBeLessThanOrEqual(12);
			selector.handleInput("b");
			selector.handleInput("\x12");
			expect(save).toHaveBeenCalledWith(harness.getModel("beta"));
		});

		it("focuses a visible row on click and wheel without applying it", async () => {
			harness = await createHarness({
				models: Array.from({ length: 18 }, (_, index) => ({ id: `model-${index}` })),
			});
			const onSelect = vi.fn();
			const save = vi.fn();
			const selector = new ModelSelectorComponent(
				createFakeTui(18),
				undefined,
				harness.session.modelRuntime,
				[],
				onSelect,
				vi.fn(),
				undefined,
				save,
			);
			selector.handleInput("\x1b[A");
			const lines = selector.render(36).map(stripAnsi);
			const y = lines.findIndex((line) => line.includes("/model-"));
			const event = {
				x: 5,
				y,
				screenX: 5,
				screenY: y,
				width: 36,
				height: lines.length,
				shift: false,
				ctrl: false,
				alt: false,
			};
			selector.handleMouse({ ...event, type: "press", button: "left" });
			selector.handleMouse({ ...event, type: "click", button: "left" });
			expect(stripAnsi(selector.render(36).join("\n"))).toContain(`→ ${lines[y].trim()}`);
			selector.handleMouse({ ...event, type: "wheel", button: "none", wheelDelta: 1 });
			expect(stripAnsi(selector.render(36).join("\n"))).toContain(`→ ${lines[y + 1].trim()}`);
			expect(onSelect).not.toHaveBeenCalled();
			expect(save).not.toHaveBeenCalled();
			selector.handleInput("\r");
			expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: lines[y + 1].trim().split("/").at(-1) }));
		});
	});

	// #5916
	it("shows model names that differ from the ID", async () => {
		harness = await createHarness({
			models: [
				{ id: "minimax/minimax-m3", name: "MiniMax M3 [parasail]" },
				{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
			],
		});
		const provider = harness.getModel("minimax/minimax-m3")!.provider;
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			undefined,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		const rows = stripAnsi(selector.render(120).join("\n"))
			.split("\n")
			.map((line) => line.slice(4).trimEnd());
		expect(rows).toContain(`minimax/minimax-m3 (MiniMax M3 [parasail]) [${provider}]`);
		expect(rows).toContain(`claude-sonnet-4-5 [${provider}]`);
		selector.dispose();
	});

	it("moves by one page with remapped selection page keys (#7629)", async () => {
		setKeybindings(new KeybindingsManager({ "tui.select.pageUp": "alt+v", "tui.select.pageDown": "ctrl+v" }));
		harness = await createHarness({
			models: Array.from({ length: 12 }, (_, index) => ({ id: `model-${String(index).padStart(2, "0")}` })),
		});
		const onSelect = vi.fn();
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			undefined,
			harness.session.modelRuntime,
			[],
			onSelect,
			() => {},
		);

		selector.handleInput("\x16"); // Ctrl+V
		selector.handleInput("\x16");
		selector.handleInput("\x1bv"); // Alt+V
		selector.handleInput("\r");

		expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "model-01" }));
		selector.dispose();
	});

	it("keeps the selection when a cursor key leaves the query unchanged", async () => {
		harness = await createHarness({
			models: [{ id: "alpha-1" }, { id: "alpha-2" }, { id: "alpha-3" }],
		});
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			undefined,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		for (const char of "alpha") selector.handleInput(char);
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[B");
		const browsed = selectedModelId(selector);
		selector.handleInput("\x1b[D"); // Left
		selector.handleInput("\x1b[H"); // Home

		expect(selectedModelId(selector)).toBe(browsed);
		expect(browsed).not.toBe("alpha-1");
		selector.dispose();
	});

	it("uses the configured save binding", async () => {
		setKeybindings(new KeybindingsManager({ "app.models.save": "ctrl+r" }));
		harness = await createHarness();
		const currentModel = harness.getModel()!;
		const saveDefault = vi.fn();
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			currentModel,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
			undefined,
			saveDefault,
		);

		expect(stripAnsi(selector.render(120).join("\n"))).toContain("Ctrl+R to set as default");
		selector.handleInput("\x13");
		expect(saveDefault).not.toHaveBeenCalled();
		selector.handleInput("\x12");
		expect(saveDefault).toHaveBeenCalledWith(currentModel);
	});

	it("lists every catalog that failed to refresh", async () => {
		harness = await createHarness();
		vi.spyOn(harness.session.modelRuntime, "refresh").mockResolvedValue({
			aborted: false,
			errors: new Map([
				["openai", new Error("unavailable")],
				["anthropic", new Error("unavailable")],
			]),
		});

		const selector = new ModelSelectorComponent(
			createFakeTui(),
			harness.getModel(),
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		await vi.waitFor(() => {
			const rendered = stripAnsi(selector.render(120).join("\n"));
			expect(rendered).toContain("Could not refresh 2 model catalogs (openai, anthropic); showing cached models.");
		});
	});

	// #9109
	describe("when the catalog refresh lands", () => {
		// Opens the selector with the refresh in flight, so a test can browse first and then let it land.
		async function openWithPendingRefresh(): Promise<{
			activeHarness: Harness;
			selector: ModelSelectorComponent;
			finishRefresh: () => Promise<void>;
		}> {
			const activeHarness = await createHarness({
				models: [{ id: "alpha-1" }, { id: "alpha-2" }, { id: "alpha-3" }, { id: "beta-1" }],
			});
			harness = activeHarness;
			const { promise, resolve } = Promise.withResolvers<ModelsRefreshResult>();
			vi.spyOn(activeHarness.session.modelRuntime, "refresh").mockReturnValue(promise);
			const selector = new ModelSelectorComponent(
				createFakeTui(),
				activeHarness.getModel("alpha-1"),
				activeHarness.session.modelRuntime,
				[],
				() => {},
				() => {},
			);
			const finishRefresh = async () => {
				resolve({ aborted: false, errors: new Map() });
				await vi.waitFor(() => {
					expect(stripAnsi(selector.render(120).join("\n"))).toContain("Model catalogs refreshed.");
				});
			};
			return { activeHarness, selector, finishRefresh };
		}

		it("keeps the selection on the browsed model", async () => {
			const { selector, finishRefresh } = await openWithPendingRefresh();
			selector.handleInput("\x1b[B");
			selector.handleInput("\x1b[B");

			await finishRefresh();

			expect(selectedModelId(selector)).toBe("alpha-3");
			selector.dispose();
		});

		it("keeps the selection while a search query is active", async () => {
			const { selector, finishRefresh } = await openWithPendingRefresh();
			for (const char of "alpha") selector.handleInput(char);
			selector.handleInput("\x1b[B");
			const browsed = selectedModelId(selector);

			await finishRefresh();

			expect(selectedModelId(selector)).toBe(browsed);
			expect(browsed).not.toBe("alpha-1");
			selector.dispose();
		});

		it("follows the selected model when new rows shift its position", async () => {
			const { activeHarness, selector, finishRefresh } = await openWithPendingRefresh();
			selector.handleInput("\x1b[B");
			const modelRuntime = activeHarness.session.modelRuntime;
			const snapshot = modelRuntime.getAvailableSnapshot();
			vi.spyOn(modelRuntime, "getAvailableSnapshot").mockReturnValue([
				{ ...snapshot[0], id: "added-model" },
				...snapshot,
			]);

			await finishRefresh();

			expect(selectedModelId(selector)).toBe("alpha-2");
			selector.handleInput("\x1b[A");
			selector.handleInput("\x1b[A");
			expect(selectedModelId(selector)).toBe("alpha-1");
			selector.dispose();
		});

		it("falls back to the current model when the selected model disappears", async () => {
			const { activeHarness, selector, finishRefresh } = await openWithPendingRefresh();
			selector.handleInput("\x1b[B");
			const modelRuntime = activeHarness.session.modelRuntime;
			const remaining = modelRuntime.getAvailableSnapshot().filter((model) => model.id !== "alpha-2");
			vi.spyOn(modelRuntime, "getAvailableSnapshot").mockReturnValue(remaining);

			await finishRefresh();

			expect(selectedModelId(selector)).toBe("alpha-1");
			selector.dispose();
		});
	});
});
