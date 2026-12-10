import { stripVTControlCharacters } from "node:util";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type Component, Container, MouseRegion, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { trailPresentation } from "../src/openfrost/trail.ts";

function clickEvent(x: number, y: number, width: number, height: number): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height,
		shift: false,
		alt: false,
		ctrl: false,
		clickCount: 1,
	};
}

function makeMouseProbe(lines: string[]) {
	const received: TuiMouseEvent[] = [];
	const renderWidths: number[] = [];
	let currentLines = lines;
	const component: Component = {
		render(width) {
			renderWidths.push(width);
			return currentLines;
		},
		invalidate() {},
		handleMouse(event) {
			received.push(event);
			return { handled: true };
		},
	};
	return {
		component,
		received,
		renderWidths,
		setLines(next: string[]) {
			currentLines = next;
		},
	};
}

function makeAssistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

afterEach(() => {
	initTheme("dark");
});

describe("trailPresentation variants", () => {
	it("selects distinct header, turn, editor, codeBlock, and footer treatments per OpenFrost theme", () => {
		const statuses = new Map([["openfrost", "Last turn: saved"]]);

		initTheme("openfrost-dark");
		const trailHeader = trailPresentation.header("/tmp/my-app");
		expect(trailHeader.render(60).map(stripVTControlCharacters)).toEqual([
			"△ OpenFrost ▁▂▄▅▄▂▁  / my-app",
			"─".repeat(60),
		]);
		expect(stripVTControlCharacters(trailPresentation.editor.placeholder?.(40) ?? "")).toBe("Ask Frost");
		expect(stripVTControlCharacters(trailPresentation.editor.contentLine?.("   hi", 3, true) ?? "")).toBe(" ❯ hi");
		expect(trailPresentation.codeBlock?.(["const x = 1;"], 40).map(stripVTControlCharacters)).toEqual([
			"│ const x = 1; │",
		]);
		trailHeader.dispose?.();

		initTheme("openfrost-fir");
		const firHeader = trailPresentation.header("/tmp/my-app");
		expect(firHeader.render(60).map(stripVTControlCharacters)).toEqual([
			"△ OpenFrost ●·●·●·●  / my-app",
			"─".repeat(60),
		]);
		firHeader.dispose?.();

		initTheme("openfrost-hearth");
		const hearthHeader = trailPresentation.header("/tmp/my-app");
		expect(hearthHeader.render(60).map(stripVTControlCharacters)).toEqual(["⌂ OpenFrost ▂▃▅▇▅▃▂  / my-app"]);
		expect(trailPresentation.codeBlock?.(["const x = 1;"], 40).map(stripVTControlCharacters)).toEqual([
			"┄".repeat(14),
			" const x = 1; ",
		]);
		hearthHeader.dispose?.();

		initTheme("openfrost-focus-dark");
		const focusHeader = trailPresentation.header("/tmp/my-app");
		expect(focusHeader.render(60).map(stripVTControlCharacters)).toEqual([
			"  OpenFrost  /  my-app                    /resume  History  ",
		]);
		expect(stripVTControlCharacters(trailPresentation.editor.placeholder?.(40) ?? "")).toBe("Message Frost");
		expect(stripVTControlCharacters(trailPresentation.editor.contentLine?.("   hi", 3, true) ?? "")).toBe(" › hi");
		expect(trailPresentation.codeBlock?.(["```ts", "const x = 1;", "```"], 40).map(stripVTControlCharacters)).toEqual(
			[" ts           ", " const x = 1; "],
		);
		expect(
			trailPresentation
				.footer(60, { directory: "~/my-app", stats: "1k", model: "fixture", statuses })
				.map(stripVTControlCharacters),
		).toEqual(["  Last turn: saved                          fixture  ·  1k", "  ~/my-app"]);
		focusHeader.dispose?.();

		initTheme("openfrost-liquid");
		const liquidHeader = trailPresentation.header("/tmp/my-app");
		expect(liquidHeader.render(60).map(stripVTControlCharacters)).toEqual([
			" ╭────────────────────────╮",
			" │ ≈ OpenFrost  /  my-app │",
			" ╰────────────────────────╯",
		]);
		expect(stripVTControlCharacters(trailPresentation.editor.placeholder?.(40) ?? "")).toBe("Ask Frost");
		liquidHeader.dispose?.();
	});
});

describe("TrailTurn mouse forwarding", () => {
	it.each([
		["openfrost-dark", "assistant"],
		["openfrost-dark", "user"],
		["openfrost-hearth", "assistant"],
		["openfrost-hearth", "user"],
		["openfrost-focus-dark", "user"],
		["openfrost-liquid", "assistant"],
	] as const)("ignores header and bottom trailing rows in %s %s turns", (themeName, role) => {
		initTheme(themeName);
		const probe = makeMouseProbe([" row 1", " row 2"]);
		const turn =
			role === "user"
				? trailPresentation.userMessage(probe.component)
				: trailPresentation.assistantMessage(probe.component);
		const lines = turn.render(80);
		expect(lines).toHaveLength(4);

		// Header row (y = 0) and bottom trailing row (y = 3) are outside the 2-row body.
		const hitX = themeName === "openfrost-hearth" && role === "user" ? 76 : 5;
		expect(turn.handleMouse?.(clickEvent(hitX, 0, 80, lines.length))).toBeUndefined();
		expect(turn.handleMouse?.(clickEvent(hitX, lines.length - 1, 80, lines.length))).toBeUndefined();
		expect(probe.received).toHaveLength(0);

		// Body rows forward exact bodyHeight (2, excluding header and trailing row).
		expect(turn.handleMouse?.(clickEvent(hitX, 1, 80, lines.length))).toEqual({ handled: true });
		expect(turn.handleMouse?.(clickEvent(hitX, 2, 80, lines.length))).toEqual({ handled: true });
		expect(probe.received.map((event) => ({ y: event.y, height: event.height }))).toEqual([
			{ y: 0, height: 2 },
			{ y: 1, height: 2 },
		]);
	});

	it("bounds Hearth user card hits to the right-aligned card while forwarding render width", () => {
		initTheme("openfrost-hearth");
		const probe = makeMouseProbe([" hi"]);
		const turn = trailPresentation.userMessage(probe.component);
		const lines = turn.render(80);
		// Render width at 80 cols: min(80, max(24, floor(80 * 0.7)), 62) = 56.
		// Visible card width: max(visibleWidth(" › You") = 6, visibleWidth(" hi") + 1 = 4) = 6 -> columns [74, 80).
		expect(probe.renderWidths).toEqual([56]);

		expect(turn.handleMouse?.(clickEvent(73, 1, 80, lines.length))).toBeUndefined();
		expect(turn.handleMouse?.(clickEvent(80, 1, 80, lines.length))).toBeUndefined();
		expect(probe.received).toHaveLength(0);

		expect(turn.handleMouse?.(clickEvent(74, 1, 80, lines.length))).toEqual({ handled: true });
		expect(turn.handleMouse?.(clickEvent(79, 1, 80, lines.length))).toEqual({ handled: true });
		expect(
			probe.received.map((event) => ({ x: event.x, y: event.y, width: event.width, height: event.height })),
		).toEqual([
			{ x: 0, y: 0, width: 56, height: 1 },
			{ x: 5, y: 0, width: 56, height: 1 },
		]);
	});

	it("bounds inset user card hits to the card width rather than the 62-col wrap width", () => {
		initTheme("openfrost-focus-dark");
		const probe = makeMouseProbe([" hi"]);
		const turn = trailPresentation.userMessage(probe.component);
		const lines = turn.render(80);
		// Gutter is 2, renderWidth is 62, cardWidth is max(visibleWidth(" You") = 4, visibleWidth(" hi") + 1 = 4) = 4 -> [2, 6).
		expect(probe.renderWidths).toEqual([62]);

		expect(turn.handleMouse?.(clickEvent(1, 1, 80, lines.length))).toBeUndefined();
		expect(turn.handleMouse?.(clickEvent(6, 1, 80, lines.length))).toBeUndefined();
		expect(turn.handleMouse?.(clickEvent(30, 1, 80, lines.length))).toBeUndefined();
		expect(probe.received).toHaveLength(0);

		expect(turn.handleMouse?.(clickEvent(3, 1, 80, lines.length))).toEqual({ handled: true });
		expect(probe.received[0]).toMatchObject({ x: 1, y: 0, width: 62, height: 1 });
	});

	it("preserves Container childLines width cache when forwarding clicks inside a narrower Hearth card", () => {
		initTheme("openfrost-hearth");
		const container = new Container();
		const received: TuiMouseEvent[] = [];
		let childRenderCount = 0;
		const inner = new MouseRegion(
			{
				render(width) {
					childRenderCount += 1;
					expect(width).toBe(56);
					return [" hi"];
				},
				invalidate() {},
			},
			(event) => {
				received.push(event);
				return { handled: true };
			},
		);
		container.addChild(inner);

		const turn = trailPresentation.userMessage(container);
		const lines = turn.render(80);
		expect(childRenderCount).toBe(1);

		expect(turn.handleMouse?.(clickEvent(76, 1, 80, lines.length))?.handled).toBe(true);
		expect(childRenderCount).toBe(1);
		expect(received[0]).toMatchObject({ x: 2, y: 0, width: 56, height: 1 });
	});

	it("clears stale hit geometry when the body renders empty", () => {
		initTheme("openfrost-dark");
		const probe = makeMouseProbe([" row 1"]);
		const turn = trailPresentation.assistantMessage(probe.component);
		const first = turn.render(80);
		expect(turn.handleMouse?.(clickEvent(4, 1, 80, first.length))).toEqual({ handled: true });

		probe.setLines([]);
		turn.invalidate();
		expect(turn.render(80)).toEqual([]);
		expect(turn.handleMouse?.(clickEvent(4, 1, 80, 1))).toBeUndefined();
	});

	it("forwards thinking-block clicks in AssistantMessageComponent while ignoring rail and trailing rows", () => {
		initTheme("openfrost-dark");
		const assistant = new AssistantMessageComponent(
			makeAssistantMessage([
				{ type: "thinking", thinking: "step one thought" },
				{ type: "text", text: "final answer" },
			]),
			false,
			undefined,
			"Thinking...",
			1,
			[],
			undefined,
			undefined,
			trailPresentation.assistantMessage,
		);
		const width = 80;
		const lines = assistant.render(width);
		const thinkingRow = lines.findIndex((line) => stripVTControlCharacters(line).includes("step one thought"));
		expect(thinkingRow).toBeGreaterThan(0);

		// Left rail and trailing row do not toggle thinking.
		expect(assistant.handleMouse(clickEvent(1, thinkingRow, width, lines.length))).toBeUndefined();
		expect(assistant.handleMouse(clickEvent(5, lines.length - 1, width, lines.length))).toBeUndefined();
		expect(stripVTControlCharacters(assistant.render(width).join("\n"))).toContain("step one thought");

		// Clicking inside the thinking body toggles collapse.
		expect(assistant.handleMouse(clickEvent(5, thinkingRow, width, lines.length))?.handled).toBe(true);
		const collapsed = stripVTControlCharacters(assistant.render(width).join("\n"));
		expect(collapsed).not.toContain("step one thought");
		expect(collapsed).toContain("Thinking...");
	});
});
