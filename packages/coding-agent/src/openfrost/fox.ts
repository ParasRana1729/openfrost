import { backgroundAnsi, foregroundAnsi, parseColor } from "@earendil-works/pi-tui";
import { theme } from "../modes/interactive/theme/theme.ts";

// Each pair of pixel rows shares one terminal line.
const FOX = [
	"       BB           BB",
	"       BWB         BWB      M",
	"       BWWB       BWWB     MWM",
	"       BWPWBBBBBBBWPWB      M",
	"   P   BWPPWWWWWWWPPWB",
	"  PWP  BWPSWWWWWWWSPWB",
	"   P   BIWWWWWWWWWWWIB",
	"      BIWWWIWWWWWIWWWIB    BB",
	"       BWWKWWWWWWWKWWB     BWBB",
	"      BIWWKWWWWWWWKWWIB     BWWB",
	"     BIWPPWWIWWWIWWPPWIB    BWWIB",
	"      BSIWWWWKKKWWWWISB    BWWWIB",
	"       BBIIWWWKWWWIIBB    BWWWIISB",
	"         BSSIIWIISSB     BIWWIISSB",
	"    M    BIWWIIIWWISB   BSIWIISSSB",
	"   MWM  BIWWWWIWWWISBBBBSSIIISSSB",
	"    M   BSIIWWWWWIISBWWWWIISSSSSB",
	"        BSIWWWIWWWIBWWWWWWIIISSB",
	"       BSSBIWISIWIBIWWWWWIIISSB",
	"    II BIBWWWBIWWWBIIIIISSSBB  I",
	"      ISBBBBBBBBBBBBBBBBBBBIII",
	"         SSIIIIISSSSSSIII    SS",
];

export function fox(): string[] {
	const light = theme.appearance === "light";
	const mode = theme.getColorMode();
	const colors = new Map([
		[" ", theme.colors.customMessageBg],
		["W", parseColor(light ? "#d9efff" : "#f2fbff")],
		["I", parseColor(light ? "#a5d4ff" : "#c7eaff")],
		["S", parseColor(light ? "#679bdf" : "#78bafb")],
		["B", parseColor(light ? "#35588c" : "#436cb0")],
		["K", parseColor("#081936")],
		["P", parseColor(light ? "#a491e0" : "#c7baff")],
		["M", theme.colors.accent],
	]);
	const rows: string[] = [];
	for (let y = 0; y < FOX.length; y += 2) {
		let row = "";
		let lastInk = "";
		let lastPaper = " ";
		for (let x = 2; x < 34; x++) {
			const top = FOX[y][x] ?? " ";
			const bottom = FOX[y + 1][x] ?? " ";
			const ink = top === " " ? bottom : top;
			const paper = top === " " || top === bottom ? " " : bottom;
			if (ink !== " " && ink !== lastInk) {
				row += foregroundAnsi(colors.get(ink)!, mode);
				lastInk = ink;
			}
			if (paper !== lastPaper) row += backgroundAnsi(colors.get(paper)!, mode);
			lastPaper = paper;
			row += ink === " " ? " " : top === bottom ? "█" : top === " " ? "▄" : "▀";
		}
		rows.push(`${row}\x1b[0m`);
	}
	return rows;
}
