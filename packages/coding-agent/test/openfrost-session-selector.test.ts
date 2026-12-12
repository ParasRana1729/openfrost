import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { setKeybindings, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { type SessionInfo, SessionManager } from "../src/core/session-manager.ts";
import { SessionSelectorComponent } from "../src/modes/interactive/components/session-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { SOURCE_MARKER, TURN_END_TYPE, TURN_START_TYPE } from "../src/openfrost/verified-outcomes.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "openfrost-selector-"));
	initTheme("openfrost-dark");
	setKeybindings(new KeybindingsManager());
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

it("lists the active branch's latest prompt and matching durable status", async () => {
	const session = SessionManager.create(dir, dir);
	const list = async () => (await SessionManager.list(dir, dir))[0];
	const prompt = (content: string) => session.appendMessage({ role: "user", content, timestamp: Date.now() });
	const first = prompt("First question");
	expect((await list()).lastTurnStatus).toBeUndefined();
	session.appendCustomEntry(TURN_START_TYPE, { turnId: first });
	expect((await list()).lastTurnStatus).toBe("interrupted");
	const saved = session.appendCustomEntry(TURN_END_TYPE, { turnId: first, status: "saved" });
	const second = prompt("Try again");
	session.appendCustomEntry(TURN_END_TYPE, { turnId: first, status: "saved" });
	session.appendCustomEntry(TURN_END_TYPE, { turnId: second, status: "invalid" });
	expect(await list()).toMatchObject({ lastPrompt: "Try again", lastTurnStatus: "interrupted" });
	for (const status of ["canceled", "failed"]) {
		const turnId = prompt(status);
		session.appendCustomEntry(TURN_END_TYPE, { turnId, status });
		expect(await list()).toMatchObject({ lastPrompt: status, lastTurnStatus: status });
	}
	session.branch(saved);
	session.appendSessionInfo("Branch");
	expect(await list()).toMatchObject({ lastPrompt: "First question", lastTurnStatus: "saved" });
});

async function picker() {
	const sessions: SessionInfo[] = Array.from({ length: 15 }, (_, i) => ({
		id: String(i),
		path: join(dir, `${String(i)}.jsonl`),
		cwd: dir,
		name: "Build fixes",
		firstMessage: "Build",
		lastPrompt: `Prompt\n${i}${SOURCE_MARKER}private attachment`,
		lastTurnStatus: i === 1 ? "interrupted" : "saved",
		messageCount: 8,
		allMessagesText: "Build",
		created: new Date(),
		modified: new Date(Date.now() - (i + 1) * 60000),
	}));
	const resume = vi.fn();
	const selector = new SessionSelectorComponent(
		async () => sessions,
		async () => sessions,
		resume,
		vi.fn(),
		vi.fn(),
		vi.fn(),
		{ keybindings: new KeybindingsManager() },
		sessions[1].path,
	);
	await new Promise<void>((resolve) => setImmediate(resolve));
	return { selector, sessions, resume };
}

it.each([
	[36, 18],
	[47, 20],
	[80, 24],
])("keeps status, focus and shortcuts visible at %ix%i", async (width, height) => {
	const original = Object.getOwnPropertyDescriptor(process.stdout, "rows");
	Object.defineProperty(process.stdout, "rows", { value: height, configurable: true });
	try {
		const { selector } = await picker();
		const render = () => {
			const lines = selector.render(width);
			expect(lines.length).toBeLessThanOrEqual(height - 4);
			expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
			return lines.map((line) => stripVTControlCharacters(line)).join("\n");
		};
		const output = render();
		expect(output).toMatch(/→ Build fixes +Saved +1m/);
		expect(output).toMatch(/Build fixes +Interrupted +2m ✓/);
		for (const label of ["Prompt 0", "↑↓ Move", "Enter Resume", "Esc Cancel", "Tab Scope", "Ctrl+O More"]) {
			expect(output).toContain(label);
		}
		expect(output).not.toMatch(/Prompt 1|private attachment|Name:|messages|Delete/);
		selector.handleInput("\x0f");
		expect(render()).toContain("Ctrl+D Delete");
		selector.handleInput("\x0f");
		selector.handleInput("\x04");
		expect(render()).toMatch(/Delete session\?[\s\S]*Enter Delete[\s\S]*Esc Cancel/);
		selector.handleInput("\x1b");
		expect(render()).toContain("Enter Resume");
	} finally {
		if (original) Object.defineProperty(process.stdout, "rows", original);
		else Reflect.deleteProperty(process.stdout, "rows");
	}
});

it("shows distinct prompt endings and honors configured actions", async () => {
	setKeybindings(new KeybindingsManager({ "app.tools.expand": "ctrl+g", "tui.select.confirm": "ctrl+y" }));
	const { selector, sessions, resume } = await picker();
	const prompt = "Investigate the flaky integration tests in 東京 on Linux";
	selector
		.getSessionList()
		.setSessions([{ ...sessions[0], name: undefined, firstMessage: prompt, lastPrompt: prompt }], false);
	const output = stripVTControlCharacters(selector.render(36).join("\n"));
	expect(output).toContain("東京 on Linux");
	expect(output).toContain("Ctrl+G More");
	expect(output).toContain("Ctrl+Y Resume");
	selector.handleInput("\x07");
	expect(selector.render(36).join("\n")).toContain("Delete");
	selector.handleInput("\x19");
	expect(resume).toHaveBeenCalledWith(sessions[0].path);
});

it("focuses a clicked row below the preview and blocks wheel movement during deletion", async () => {
	const { selector, sessions, resume } = await picker();
	const lines = selector.render(80);
	const y = lines.findIndex((line) => line.includes("Interrupted"));
	const click: TuiMouseEvent = {
		type: "click",
		button: "left",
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
	expect(selector.handleMouse(click)?.focusTarget).toBe(selector);
	expect(selector.getSessionList().getSelectedSessionPath()).toBe(sessions[1].path);
	expect(selector.render(80).join("\n")).toContain("Prompt 1");
	const wheel: TuiMouseEvent = { ...click, type: "wheel", wheelDelta: 3, button: "none" };
	selector.handleMouse(wheel);
	expect(selector.getSessionList().getSelectedSessionPath()).toBe(sessions[2].path);
	selector.handleInput("\x04");
	selector.handleMouse(wheel);
	expect(selector.getSessionList().getSelectedSessionPath()).toBe(sessions[2].path);
	expect(resume).not.toHaveBeenCalled();
	selector.handleInput("\x1b");
	selector.handleInput("\r");
	expect(resume).toHaveBeenCalledWith(sessions[2].path);
});
