import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
	type Component,
	foregroundAnsi,
	mixColors,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { InteractiveModeOptions } from "../modes/interactive/interactive-mode.ts";
import { type ThemeColor, theme } from "../modes/interactive/theme/theme.ts";

function singleLine(value: string): string {
	return value.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
}

function alignEnds(left: string, right: string, width: number): string {
	const gap = width - visibleWidth(left) - visibleWidth(right);
	return gap >= 2 ? left + " ".repeat(gap) + right : truncateToWidth(left, width);
}

type Presentation = NonNullable<InteractiveModeOptions["presentation"]>;
type TrailVariantId = "trail" | "fir" | "hearth" | "focus" | "liquid";

type HeaderVariant =
	| { readonly kind: "liquid" }
	| { readonly kind: "focus" }
	| {
			readonly kind: "banner";
			readonly rule: boolean;
			readonly icon: string;
			readonly iconColor: ThemeColor;
			readonly ribbon: () => string;
	  };

interface TrailVariantOptions {
	readonly id: TrailVariantId;
	readonly inset: boolean;
	readonly header: HeaderVariant;
	readonly turn: {
		readonly layout: "inset" | "hearth" | "rail";
		readonly assistantColor: ThemeColor;
		readonly userMarker: string;
		readonly assistantMarker: string;
	};
	readonly editor: {
		readonly placeholder: string;
		readonly prompt: string;
		readonly promptColor: ThemeColor;
	};
	readonly codeBlock: "inset" | "hearth" | "rail";
}

const TRAIL_THEME_VARIANTS = new Map<string, TrailVariantId>([
	["openfrost-fir", "fir"],
	["openfrost-hearth", "hearth"],
	["openfrost-focus-light", "focus"],
	["openfrost-focus-dark", "focus"],
	["openfrost-liquid", "liquid"],
]);

const TRAIL_VARIANTS: Readonly<Record<TrailVariantId, TrailVariantOptions>> = {
	trail: {
		id: "trail",
		inset: false,
		header: {
			kind: "banner",
			rule: true,
			icon: "△",
			iconColor: "success",
			ribbon: () =>
				theme.fg("thinkingMinimal", "▁▂") +
				theme.fg("accent", "▄▅") +
				theme.fg("success", "▄▂") +
				theme.fg("thinkingHigh", "▁"),
		},
		turn: { layout: "rail", assistantColor: "success", userMarker: " ◇ ", assistantMarker: " ◆ " },
		editor: { placeholder: "Ask Frost", prompt: " ❯ ", promptColor: "success" },
		codeBlock: "rail",
	},
	fir: {
		id: "fir",
		inset: false,
		header: {
			kind: "banner",
			rule: true,
			icon: "△",
			iconColor: "success",
			ribbon: () =>
				theme.fg("error", "●·") + theme.fg("warning", "●·") + theme.fg("error", "●·") + theme.fg("warning", "●"),
		},
		turn: { layout: "rail", assistantColor: "error", userMarker: " ◇ ", assistantMarker: " ◆ " },
		editor: { placeholder: "Ask Frost", prompt: " ❯ ", promptColor: "success" },
		codeBlock: "rail",
	},
	hearth: {
		id: "hearth",
		inset: false,
		header: {
			kind: "banner",
			rule: false,
			icon: "⌂",
			iconColor: "accent",
			ribbon: () => theme.fg("error", "▂▃") + theme.fg("warning", "▅▇") + theme.fg("error", "▅▃▂"),
		},
		turn: { layout: "hearth", assistantColor: "error", userMarker: " › ", assistantMarker: " ◆ " },
		editor: { placeholder: "Ask Frost", prompt: " ❯ ", promptColor: "accent" },
		codeBlock: "hearth",
	},
	focus: {
		id: "focus",
		inset: true,
		header: { kind: "focus" },
		turn: { layout: "inset", assistantColor: "accent", userMarker: " ", assistantMarker: " " },
		editor: { placeholder: "Message Frost", prompt: " › ", promptColor: "accent" },
		codeBlock: "inset",
	},
	liquid: {
		id: "liquid",
		inset: true,
		header: { kind: "liquid" },
		turn: { layout: "inset", assistantColor: "accent", userMarker: "╭─ ", assistantMarker: "≈ " },
		editor: { placeholder: "Ask Frost", prompt: " › ", promptColor: "accent" },
		codeBlock: "inset",
	},
};

function selectTrailVariant(): TrailVariantOptions {
	return TRAIL_VARIANTS[(theme.name ? TRAIL_THEME_VARIANTS.get(theme.name) : undefined) ?? "trail"];
}

function panelSurface(line: string): string {
	const background = theme.getBgAnsi("userMessageBg");
	return theme.bg(
		"userMessageBg",
		line.replaceAll("\x1b[0m", `\x1b[0m${background}`).replaceAll("\x1b[49m", background),
	);
}

const LIQUID_GLINT_DURATION_MS = 200;
const LIQUID_GLINT_FRAME_MS = 16;
const LIQUID_GLINT_HALF_WIDTH = 4;

function renderLiquidTopBorder(inner: number, glint: number, progress: number | undefined): string {
	if (progress === undefined) {
		return ` ${theme.fg("accent", `╭${"─".repeat(glint)}`)}${theme.fg("border", `${"─".repeat(inner - glint)}╮`)}`;
	}
	const { accent, border, text: highlight } = theme.colors;
	const mode = theme.getColorMode();
	const total = inner + 2;
	const center = progress * (total - 1 + LIQUID_GLINT_HALF_WIDTH) - LIQUID_GLINT_HALF_WIDTH * 0.25;
	let result = " ";
	let runAnsi = "";
	let runText = "";
	for (let index = 0; index < total; index++) {
		const ch = index === 0 ? "╭" : index === total - 1 ? "╮" : "─";
		const base = index <= glint ? accent : border;
		const intensity = Math.max(0, Math.min(1, 1 - Math.abs(index - center) / LIQUID_GLINT_HALF_WIDTH));
		const ansi = foregroundAnsi(intensity > 0 ? mixColors(base, highlight, intensity, "oklch") : base, mode);
		if (ansi === runAnsi) {
			runText += ch;
		} else {
			if (runText) result += `${runAnsi}${runText}`;
			runAnsi = ansi;
			runText = ch;
		}
	}
	if (runText) result += `${runAnsi}${runText}`;
	return `${result}\x1b[39m`;
}

const trailHeader: Presentation["header"] = (cwd, requestRender) => {
	const project = singleLine(basename(cwd) || cwd);
	let startedAt: number | undefined;
	let finished = false;
	let timer: NodeJS.Timeout | undefined;

	const stopAnimation = () => {
		clearTimeout(timer);
		timer = undefined;
		finished = true;
	};

	return {
		invalidate() {},
		dispose() {
			stopAnimation();
		},
		render(width) {
			const header = selectTrailVariant().header;
			if (header.kind === "liquid") {
				const name = theme.style("OpenFrost", { fg: "text", bold: true });
				if (width < 16) return [truncateToWidth(name, width)];
				let progress: number | undefined;
				if (!finished && requestRender && process.env.OPENFROST_REDUCED_MOTION !== "1") {
					const now = performance.now();
					startedAt ??= now;
					const elapsed = now - startedAt;
					if (elapsed >= LIQUID_GLINT_DURATION_MS) {
						stopAnimation();
					} else {
						progress = elapsed / LIQUID_GLINT_DURATION_MS;
						// The next visible render samples the clock, so skipped frames never queue up.
						timer ??= setTimeout(
							() => {
								timer = undefined;
								requestRender();
							},
							Math.min(LIQUID_GLINT_FRAME_MS, LIQUID_GLINT_DURATION_MS - elapsed),
						).unref();
					}
				}
				const title = theme.fg("accent", "≈ ") + name + theme.fg("muted", `  /  ${project}`);
				const inner = Math.min(width - 4, visibleWidth(title) + 2);
				const glint = Math.min(8, inner);
				return [
					renderLiquidTopBorder(inner, glint, progress),
					" " +
						theme.fg("border", "│") +
						panelSurface(` ${truncateToWidth(title, inner - 2, "…", true)} `) +
						theme.fg("borderMuted", "│"),
					` ${theme.fg("borderMuted", `╰${"─".repeat(inner)}╯`)}`,
				];
			}
			if (startedAt !== undefined && !finished) stopAnimation();
			if (header.kind === "focus") {
				const inset = width >= 24 ? 2 : 0;
				const inside = width - inset * 2;
				const name = theme.style("OpenFrost", { fg: "text", bold: true });
				const history = theme.fg("accent", "/resume") + theme.fg("muted", "  History");
				const showHistory = inside >= 44;
				const titleWidth = showHistory ? inside - visibleWidth(history) - 2 : inside;
				const workspace = truncateToWidth(name + theme.fg("muted", `  /  ${project}`), titleWidth, "…");
				const title = showHistory ? alignEnds(workspace, history, inside) : workspace;
				return [panelSurface(" ".repeat(inset) + truncateToWidth(title, inside, "", true) + " ".repeat(inset))];
			}
			const brand =
				theme.fg(header.iconColor, header.icon) +
				" " +
				theme.style("OpenFrost", { fg: theme.colors.accent, bold: true }) +
				" " +
				header.ribbon();
			const budget = width - visibleWidth(brand);
			const path = budget >= 8 ? theme.fg("muted", truncateToWidth(`  / ${project}`, budget)) : "";
			const title = truncateToWidth(brand + path, width);
			return header.rule ? [title, theme.fg("borderMuted", "─".repeat(width))] : [title];
		},
	};
};

interface TurnGeometry {
	readonly renderWidth: number;
	readonly hitColumn: number;
	readonly hitWidth: number;
	readonly bodyHeight: number;
}

class TrailTurn implements Component {
	private readonly body: Component;
	private readonly speaker: "You" | "Frost";
	private cache?: { source: readonly string[]; width: number; variantId: TrailVariantId; lines: string[] };
	private geometry?: TurnGeometry;

	constructor(speaker: "You" | "Frost", body: Component) {
		this.speaker = speaker;
		this.body = body;
	}

	invalidate(): void {
		this.cache = undefined;
		this.body.invalidate();
	}

	handleMouse(event: TuiMouseEvent) {
		if (!this.geometry) return undefined;
		const { renderWidth, hitColumn, hitWidth, bodyHeight } = this.geometry;
		if (event.y < 1 || event.y >= 1 + bodyHeight || event.x < hitColumn || event.x >= hitColumn + hitWidth) {
			return undefined;
		}
		return this.body.handleMouse?.({
			...event,
			x: event.x - hitColumn,
			y: event.y - 1,
			width: renderWidth,
			height: bodyHeight,
		});
	}

	render(width: number): readonly string[] {
		const variant = selectTrailVariant();
		const { layout, assistantColor, userMarker, assistantMarker } = variant.turn;
		const isUser = this.speaker === "You";
		const gutter = layout === "inset" ? (width >= 24 ? 2 : 0) : layout === "rail" && width >= 5 ? 3 : 0;
		const renderWidth =
			layout === "inset"
				? Math.min(width - gutter * 2, isUser ? 62 : 88)
				: layout === "hearth" && isUser
					? Math.min(width, Math.max(24, Math.floor(width * 0.7)), 62)
					: width - gutter;
		const source = this.body.render(renderWidth);
		if (!source.length) {
			this.cache = undefined;
			this.geometry = undefined;
			return source;
		}
		if (this.cache?.source === source && this.cache.width === width && this.cache.variantId === variant.id) {
			return this.cache.lines;
		}
		const bodyHeight = source.length;
		let hitColumn = gutter;
		let hitWidth = renderWidth;
		let lines: string[];
		if (layout === "inset") {
			const inset = " ".repeat(gutter);
			const marker = isUser ? userMarker : assistantMarker;
			const label = theme.style(marker + this.speaker, {
				fg: isUser ? "muted" : assistantColor,
				bold: true,
			});
			let body = source;
			if (isUser) {
				const content = source.map((line) => line.trimEnd());
				const widest = content.reduce((size, line) => Math.max(size, visibleWidth(line)), 0);
				hitWidth = Math.min(renderWidth, Math.max(visibleWidth(label), widest + 1));
				body = content.map((line) => panelSurface(truncateToWidth(line, hitWidth, "", true)));
			}
			lines = [inset + truncateToWidth(label, renderWidth), ...body.map((line) => inset + line), ""];
		} else if (layout === "hearth" && isUser) {
			// Markdown pads to its wrap width. Size the card to the visible text while keeping its wrap width for layout.
			const label = theme.style(userMarker + this.speaker, { fg: theme.colors.accent, bold: true });
			const content = source.map((line) => line.trimEnd());
			const title = truncateToWidth(label, width);
			hitWidth = Math.min(
				width,
				content.reduce((size, line) => Math.max(size, visibleWidth(line) + 1), visibleWidth(title)),
			);
			hitColumn = width - hitWidth;
			const indent = " ".repeat(hitColumn);
			lines = [
				indent + " ".repeat(hitWidth - visibleWidth(title)) + title,
				...content.map(
					(line) => indent + theme.bg("userMessageBg", truncateToWidth(`${line} `, width - hitColumn, "", true)),
				),
				"",
			];
		} else {
			const marker = isUser ? userMarker : assistantMarker;
			const label = theme.style(marker + this.speaker, {
				fg: isUser ? theme.colors.accent : theme.colors[assistantColor],
				bold: true,
			});
			const rail = gutter ? theme.fg("borderMuted", " │ ") : "";
			lines = [truncateToWidth(label, width), ...source.map((line) => rail + line), rail];
		}
		this.geometry = { renderWidth, hitColumn, hitWidth, bodyHeight };
		this.cache = { source, width, variantId: variant.id, lines };
		return lines;
	}
}

export const trailPresentation: Presentation = {
	header: trailHeader,
	canvasLine(line, width) {
		const foreground = theme.getFgAnsi("text");
		const background = theme.getBgAnsi("customMessageBg");
		const base = foreground + background;
		// Components close nested colors back to the host canvas. The renderer resets each physical row.
		return (
			base +
			line
				.replaceAll("\x1b[0m", `\x1b[0m${base}`)
				.replaceAll("\x1b[39m", foreground)
				.replaceAll("\x1b[49m", background) +
			" ".repeat(Math.max(0, width - visibleWidth(line)))
		);
	},
	userMessage: (body) => new TrailTurn("You", body),
	assistantMessage: (body) => new TrailTurn("Frost", body),
	editor: {
		placeholder: (width) => theme.fg("muted", truncateToWidth(selectTrailVariant().editor.placeholder, width, "")),
		contentLine(line, padding, first) {
			const { inset, editor } = selectTrailVariant();
			const content = first && padding >= 3 ? theme.fg(editor.promptColor, editor.prompt) + line.slice(3) : line;
			return inset ? panelSurface(content) : theme.bg("userMessageBg", content);
		},
	},
	codeBlock(lines, width) {
		const style = selectTrailVariant().codeBlock;
		if (style === "inset") {
			// Markdown supplies the opening and closing fence as the first and last rows.
			const language = singleLine(stripVTControlCharacters(lines[0] ?? "").slice(3));
			const padding = width >= 4 ? " " : "";
			const inner = width - 2 * padding.length;
			const wrapped = lines.slice(1, -1).flatMap((line) => wrapTextWithAnsi(line, inner));
			if (language) wrapped.unshift(theme.fg("muted", truncateToWidth(language, inner, "…")));
			const panelWidth = wrapped.reduce((size, line) => Math.max(size, visibleWidth(line)), 0);
			return wrapped.map((line) => panelSurface(padding + truncateToWidth(line, panelWidth, "", true) + padding));
		}
		if (width < 6) return lines;
		const inner = width - 4;
		const wrapped = lines.flatMap((line) => wrapTextWithAnsi(line, inner));
		const panelWidth = wrapped.reduce((size, line) => Math.max(size, visibleWidth(line)), 0);
		if (style === "hearth") {
			const rule = theme.fg("borderMuted", "┄".repeat(panelWidth + 2));
			return [
				rule,
				...wrapped.map((line) =>
					theme.bg("userMessageBg", ` ${line}${" ".repeat(panelWidth - visibleWidth(line) + 1)}`),
				),
			];
		}
		const edge = theme.fg("borderMuted", "│");
		return wrapped.map(
			(line) =>
				edge + theme.bg("userMessageBg", ` ${line}${" ".repeat(panelWidth - visibleWidth(line) + 1)}`) + edge,
		);
	},
	footer(width, { directory, stats, model, statuses }) {
		const state = singleLine(statuses.get("openfrost") ?? "");
		const stateColor = state.includes("failed")
			? "error"
			: state.includes("canceled") || state.includes("interrupted")
				? "warning"
				: "success";
		const status = theme.fg(stateColor, state);
		const modelLabel = theme.fg("muted", singleLine(model));
		if (selectTrailVariant().inset) {
			const inset = width >= 24 ? "  " : "";
			const inside = width - inset.length * 2;
			const modelLine = modelLabel + theme.fg("muted", "  ·  ") + stats;
			const statusFits = visibleWidth(status) + visibleWidth(modelLine) + 2 <= inside;
			const lines = statusFits
				? [alignEnds(status, modelLine, inside)]
				: [...wrapTextWithAnsi(status, inside), ...wrapTextWithAnsi(modelLine, inside)];
			for (const [key, value] of statuses) {
				if (key !== "openfrost") lines.push(...wrapTextWithAnsi(theme.fg("muted", singleLine(value)), inside));
			}
			lines.push(theme.fg("dim", truncateToWidth(singleLine(directory), inside)));
			return lines.map((line) => inset + line);
		}
		const lines = [alignEnds(status, modelLabel, width)];
		if (visibleWidth(status) + visibleWidth(modelLabel) + 2 > width) lines.push(truncateToWidth(modelLabel, width));
		for (const [key, value] of statuses) {
			if (key !== "openfrost") lines.push(...wrapTextWithAnsi(theme.fg("muted", singleLine(value)), width));
		}
		const detail = theme.fg("dim", singleLine(directory));
		lines.push(
			alignEnds(
				truncateToWidth(detail, Math.max(1, width - visibleWidth(stats) - 2)),
				theme.fg("dim", stats),
				width,
			),
		);
		return lines;
	},
};
