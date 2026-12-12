import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { ExtensionSelectorComponent } from "../src/modes/interactive/components/extension-selector.ts";
import { alpineKeyHint, dialogNavigationHint } from "../src/modes/interactive/components/openfrost-dialog.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function render(selector: ExtensionSelectorComponent): string {
	return stripAnsi(selector.render(80).join("\n"));
}

function visibleOptions(output: string): string[] {
	return output
		.split("\n")
		.filter((line) => line.includes("option-"))
		.map((line) => line.trim().replace(/^→ /, ""));
}

describe("extension selector", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	// #6688: long extension selectors must keep the selected option visible.
	it("windows long option lists around the selection", () => {
		const options = Array.from({ length: 15 }, (_, index) => `option-${index + 1}`);
		const selector = new ExtensionSelectorComponent(
			"Choose",
			options,
			() => {},
			() => {},
		);

		let output = render(selector);
		expect(visibleOptions(output)).toEqual(options.slice(0, 10));
		expect(output).toContain("→ option-1");
		expect(output).toContain("  (1/15)");

		for (let i = 0; i < 7; i++) selector.handleInput("\x1b[B");
		output = render(selector);
		expect(visibleOptions(output)).toEqual(options.slice(2, 12));
		expect(output).toContain("→ option-8");
		expect(output).toContain("  (8/15)");

		for (let i = 0; i < 7; i++) selector.handleInput("\x1b[B");
		output = render(selector);
		expect(visibleOptions(output)).toEqual(options.slice(5, 15));
		expect(output).toContain("→ option-15");
		expect(output).toContain("  (15/15)");
	});

	it("renders short and empty option lists without a scroll indicator", () => {
		const shortOptions = ["option-1", "option-2", "option-3"];
		const shortOutput = render(
			new ExtensionSelectorComponent(
				"Choose",
				shortOptions,
				() => {},
				() => {},
			),
		);
		expect(visibleOptions(shortOutput)).toEqual(shortOptions);
		expect(shortOutput).toContain("→ option-1");
		expect(shortOutput).not.toContain("(1/3)");

		const emptyOutput = render(
			new ExtensionSelectorComponent(
				"Choose",
				[],
				() => {},
				() => {},
			),
		);
		expect(emptyOutput).toContain("Choose");
		expect(emptyOutput).toContain("↑↓ navigate");
		expect(emptyOutput).not.toContain("→");
	});
});

describe("OpenFrost dialogs", () => {
	beforeEach(() => {
		initTheme("openfrost-dark");
		setKeybindings(new KeybindingsManager());
	});

	it("opens on the active permission and keeps the marker separate from keyboard focus", () => {
		const select = vi.fn();
		const change = vi.fn();
		const selector = new ExtensionSelectorComponent(
			"Choose permissions",
			["Chat only", "Read only (current)", "Workspace write"],
			select,
			vi.fn(),
			{ onSelectionChange: change },
		);
		const output = render(selector);
		expect(output).toMatch(/→ Read only +✓ {2}$/m);
		expect(output).not.toContain("✦");
		expect(output).toContain("↑↓ Move   Enter Select   Esc Cancel");
		expect(change).not.toHaveBeenCalled();
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[B");
		expect(change.mock.calls).toEqual([[2]]);
		expect(render(selector)).toMatch(/ {2}Read only +✓ {2}$/m);
		expect(render(selector)).toContain("→ Workspace write");
		selector.handleInput("\x1b[A");
		selector.handleInput("\r");
		expect(select).toHaveBeenCalledWith("Read only (current)");
	});

	it("previews a clicked or scrolled option but requires confirmation", () => {
		const select = vi.fn();
		const change = vi.fn();
		const selector = new ExtensionSelectorComponent(
			"Choose a theme",
			["Trail (current)", "Fir", "Hearth"],
			select,
			vi.fn(),
			{
				onSelectionChange: change,
			},
		);
		const lines = render(selector).split("\n");
		const y = lines.findIndex((line) => line.includes("Hearth"));
		const bounds = {
			x: 5,
			y,
			screenX: 5,
			screenY: y,
			width: 80,
			height: lines.length,
			shift: false,
			alt: false,
			ctrl: false,
		};
		expect(selector.handleMouse({ ...bounds, type: "click", button: "left" })?.focusTarget).toBe(selector);
		expect(render(selector)).toContain("→ Hearth");
		expect(selector.handleMouse({ ...bounds, type: "wheel", button: "none", wheelDelta: -3 })?.handled).toBe(true);
		expect(render(selector)).toContain("→ Fir");
		expect(change.mock.calls).toEqual([[2], [1]]);
		expect(select).not.toHaveBeenCalled();
		selector.handleInput("\r");
		expect(select).toHaveBeenCalledWith("Fir");
	});

	it("formats configured shortcuts and omits unbound actions", () => {
		expect(stripAnsi(alpineKeyHint("tui.input.tab", "switch scope"))).toBe("Tab Switch scope");
		expect(stripAnsi(alpineKeyHint("app.models.save", "set default"))).toBe("Ctrl+S Set default");
		setKeybindings(
			new KeybindingsManager({
				"tui.select.up": "ctrl+p",
				"tui.select.down": "ctrl+n",
				"tui.select.confirm": "ctrl+g",
				"app.models.save": [],
			}),
		);
		expect(stripAnsi(dialogNavigationHint())).toBe("Ctrl+P/Ctrl+N Move");
		expect(stripAnsi(alpineKeyHint("tui.select.confirm", "select"))).toBe("Ctrl+G Select");
		expect(alpineKeyHint("app.models.save", "set default")).toBe("");
	});
});
