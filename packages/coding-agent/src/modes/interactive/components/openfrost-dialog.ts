import { Box, type Component, Input, type Keybinding, Spacer, Text, visibleWidth } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { keyDisplayText } from "./keybinding-hints.ts";

export function isOpenFrostTheme(): boolean {
	return theme.name?.startsWith("openfrost-") ?? false;
}

export function dialogKey(keybinding: Keybinding): string {
	return keyDisplayText(keybinding)
		.split("/")[0]
		.replace(/\bEscape\b/g, "Esc");
}

export function alpineKeyHint(keybinding: Keybinding, description: string): string {
	const key = dialogKey(keybinding);
	const action = description.charAt(0).toUpperCase() + description.slice(1);
	return key ? theme.fg("accent", key) + theme.fg("muted", ` ${action}`) : "";
}

export function dialogNavigationHint(): string {
	const up = dialogKey("tui.select.up");
	const down = dialogKey("tui.select.down");
	if (!up || !down) return "";
	const keys = up === "Up" && down === "Down" ? "↑↓" : `${up}/${down}`;
	return theme.fg("accent", keys) + theme.fg("muted", " Move");
}

export function dialogHeading(title: string): string {
	return theme.bold(theme.fg("text", title));
}

export function dialogHints(...hints: string[]): Text {
	return new Text(hints.filter(Boolean).join("   "), 0, 0);
}

export function dialogInput(placeholder?: string): Input {
	return new Input({
		prompt: theme.fg("accent", " › "),
		placeholder: placeholder ? ` ${placeholder}` : undefined,
		placeholderStyle: (text) => theme.fg("muted", text),
	});
}

export function dialogField(input: Component): Box {
	const field = new Box(0, 0, (line) => theme.bg("customMessageBg", line));
	field.addChild(input);
	return field;
}

class CurrentOption extends Text {
	private readonly label: string;
	private readonly labelWidth: number;

	constructor(label: string, background?: (line: string) => string) {
		super("", 0, 0, background);
		this.label = label;
		this.labelWidth = visibleWidth(label);
	}

	override render(width: number): readonly string[] {
		const gap = " ".repeat(Math.max(1, width - this.labelWidth - 1));
		this.setText(this.label + gap + theme.fg("success", "✓"));
		return super.render(width);
	}
}

export function dialogOption(label: string, selected: boolean, current = false): Text {
	const option = theme.fg("text", label);
	const text = selected ? theme.fg("accent", "→ ") + theme.bold(option) : `  ${option}`;
	const background = selected ? (line: string) => theme.bg("selectedBg", line) : undefined;
	return current ? new CurrentOption(text, background) : new Text(text, 0, 0, background);
}

/** Use the native child layout for wrapping, cursor placement and mouse dispatch. */
export class OpenFrostDialog extends Box {
	private inset = 2;

	constructor() {
		super(2, 1, (line) => {
			// Restore the panel color after a field or highlighted row resets its background.
			return theme.bg("userMessageBg", line.replaceAll("\x1b[49m", theme.getBgAnsi("userMessageBg")));
		});
	}

	override render(width: number): readonly string[] {
		const inset = width >= 20 ? 2 : 0;
		if (this.inset !== inset) {
			this.setPaddingX(inset);
			this.inset = inset;
		}
		return super.render(width);
	}

	finish(hints: Component): void {
		this.addChild(new Spacer(1));
		this.addChild(hints);
	}

	title(title: string, description?: string): Text {
		const [heading, ...rest] = title.split("\n");
		const text = new Text(dialogHeading(heading), 0, 0);
		this.addChild(text);
		this.addChild(new Spacer(1));
		const body = [rest.join("\n"), description].filter(Boolean).join("\n\n");
		if (body) {
			this.addChild(new Text(theme.fg("text", body), 0, 0));
			this.addChild(new Spacer(1));
		}
		return text;
	}
}
