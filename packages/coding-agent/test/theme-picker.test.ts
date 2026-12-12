import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { ExtensionSelectorComponent } from "../src/modes/interactive/components/extension-selector.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import {
	getAvailableThemes,
	getAvailableThemesWithPaths,
	initTheme,
	setRegisteredThemes,
	theme,
} from "../src/modes/interactive/theme/theme.ts";
import { InteractiveThemeController } from "../src/modes/interactive/theme/theme-controller.ts";

type ThemeFile = {
	name: string;
	vars?: Record<string, string | number>;
	colors: Record<string, string | number>;
};

describe("theme picker", () => {
	let tempRoot: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-theme-picker-"));
		const agentDir = join(tempRoot, "agent");
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		mkdirSync(join(agentDir, "themes"), { recursive: true });
		setRegisteredThemes([]);
	});

	afterEach(() => {
		initTheme("dark");
		setRegisteredThemes([]);
		rmSync(tempRoot, { recursive: true, force: true });
		vi.unstubAllEnvs();
	});

	it.each(["cancel", "confirm", "save failure"])(
		"previews without writing until confirmation on %s",
		async (action) => {
			const ui = {
				invalidate: vi.fn(),
				requestRender: vi.fn(),
				onTerminalColorSchemeChange: () => () => {},
				setTerminalColorSchemeNotifications: vi.fn(),
				queryTerminalColors: async () => ({}),
			} as unknown as TUI;
			const current = "openfrost-light/openfrost-dark";
			const showError = vi.fn();
			const controller = new InteractiveThemeController(ui, {
				getSettingsManager: () => SettingsManager.inMemory(),
				initialThemeSetting: current,
				showError,
				onChanged: vi.fn(),
			});
			const original = theme.name;
			const save = vi.fn(() => {
				if (action === "save failure") throw new Error("read-only");
			});
			const choices = [
				{ label: "Trail", setting: current },
				{ label: "Fir", setting: "openfrost-fir" },
			];
			const pushExtensionDialog = vi.fn<(selector: ExtensionSelectorComponent) => void>();
			const mode = Object.assign(Object.create(InteractiveMode.prototype), {
				options: { themePicker: { choices, save } },
				defaultEditor: {},
				editor: { setText: vi.fn() },
				ui,
				themeController: controller,
				pushExtensionDialog,
				removeExtensionDialog: vi.fn(),
				showError,
			}) as { setupEditorSubmitHandler(): void; defaultEditor: { onSubmit(text: string): Promise<void> } };
			mode.setupEditorSubmitHandler();
			const result = mode.defaultEditor.onSubmit("/theme");
			const selector = pushExtensionDialog.mock.calls[0][0];
			selector.handleInput("\x1b[B");
			expect(theme.name).toBe("openfrost-fir");
			expect(controller.getThemeSelection()).toBe(current);
			expect(save).not.toHaveBeenCalled();
			selector.handleInput(action === "cancel" ? "\x1b" : "\r");
			await result;
			expect(save).toHaveBeenCalledTimes(action === "cancel" ? 0 : 1);
			if (action !== "cancel") expect(save).toHaveBeenCalledWith("openfrost-fir");
			expect(theme.name).toBe(action === "confirm" ? "openfrost-fir" : original);
			expect(controller.getThemeSelection()).toBe(action === "confirm" ? "openfrost-fir" : current);
			if (action === "save failure") expect(showError).toHaveBeenCalledWith("Could not save theme: read-only");
			else expect(showError).not.toHaveBeenCalled();
			controller.dispose();
		},
	);

	it("uses custom theme content names instead of file names", () => {
		const darkTheme = JSON.parse(
			readFileSync(new URL("../src/modes/interactive/theme/dark.json", import.meta.url), "utf-8"),
		) as ThemeFile;
		const customTheme: ThemeFile = {
			...darkTheme,
			name: "bar",
		};

		const themePath = join(process.env.PI_CODING_AGENT_DIR!, "themes", "foo.json");
		writeFileSync(themePath, JSON.stringify(customTheme, null, 2));

		expect(getAvailableThemes()).toContain("bar");
		expect(getAvailableThemes()).not.toContain("foo");
		expect(getAvailableThemesWithPaths()).toContainEqual({ name: "bar", path: themePath });
		expect(getAvailableThemesWithPaths().some((theme) => theme.name === "foo")).toBe(false);
	});
});
