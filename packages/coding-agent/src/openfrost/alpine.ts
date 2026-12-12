import { isAppleTerminalSession, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { theme } from "../modes/interactive/theme/theme.ts";
import { fox } from "./fox.ts";

// Keep the wordmark in two runs so the color split stays on the capital F.
const WORDMARK = [
	["▄▀▀▄                ", "█▀▀▀                ▄"],
	["█  █ █▀▀▄ ▄▀▀▄ █▀▀▄ ", "█▄▄  █▀▀ ▄▀▀▄ ▄▀▀▀ ▀█▀"],
	["█  █ █  █ █▀▀▀ █  █ ", "█    █   █  █  ▀▀▄  █"],
	[" ▀▀  █▀▀   ▀▀▀ ▀  ▀ ", "▀    ▀    ▀▀  ▀▀▀   ▀▀"],
	["     ▀", ""],
];

export interface CommandTarget {
	command: string;
	x: number;
	y: number;
	width: number;
}

export function welcome(width: number, rows: number, project: string) {
	const art = !isAppleTerminalSession() && !process.env.NO_COLOR;
	const commands = [
		["/resume", "Resume session"],
		["/model", "Choose model"],
		["/jobs", "Review reports"],
	];
	const logo = WORDMARK.map(([open, frost]) => theme.fg("text", open) + theme.fg("accent", frost));
	const logoWidth = Math.max(...logo.map(visibleWidth));
	// Narrow windows can wrap the footer, including first-run setup instructions.
	const available = rows - (width >= 80 ? 8 : 10);
	const showFox = art && width >= logoWidth + 38 && available >= 11;
	const showLogo = art && width >= logoWidth + 4 && available >= 10;

	const title = theme.bold(theme.fg("accent", "✦ ") + theme.fg("text", "OpenFrost"));
	const details = showLogo ? logo : [title];
	const targets: CommandTarget[] = [];
	const block = showLogo ? logoWidth : 28;
	const folder = theme.fg("dim", "Project    ") + theme.fg("mdLink", truncateToWidth(project, block - 11));
	if (!showLogo && available >= 7) details.push("");
	details.push(folder);
	if (!showLogo && available < 6) {
		let row = "";
		for (const [command] of commands) {
			if (row) row += "   ";
			targets.push({ command, x: row.length, y: details.length, width: command.length });
			row += command;
		}
		details.push(theme.fg("accent", row));
	} else {
		details.push("");
		for (const [command, label] of commands) {
			const row = theme.bold(theme.fg("accent", command.padEnd(11))) + theme.fg("muted", label);
			targets.push({ command, x: 0, y: details.length, width: visibleWidth(row) });
			details.push(row);
		}
	}
	const pixels = showFox ? fox() : [];
	const artWidth = visibleWidth(pixels[0] ?? "");
	const gap = showFox ? Math.min(8, width - block - artWidth - 4) : 0;
	const inset = Math.floor((width - block - artWidth - gap) / 2);
	const lines = showFox
		? pixels.map((row, i) => " ".repeat(inset) + row + " ".repeat(gap) + (details[i - 1] ?? ""))
		: details.map((line) => " ".repeat(inset) + line);
	const offset = Math.max(rows >= 20 ? 1 : 0, Math.floor((available - lines.length) / 2));
	for (const target of targets) {
		target.x += inset + artWidth + gap;
		target.y += offset + (showFox ? 1 : 0);
	}
	return { lines: [...Array<string>(offset).fill(""), ...lines], targets };
}
