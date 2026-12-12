/**
 * Generic selector component for extensions.
 * Displays a list of string options with keyboard navigation.
 */

import {
	Container,
	getKeybindings,
	MouseRegion,
	Spacer,
	Text,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, rawKeyHint } from "./keybinding-hints.ts";
import {
	alpineKeyHint,
	dialogHeading,
	dialogHints,
	dialogKey,
	dialogNavigationHint,
	dialogOption,
	isOpenFrostTheme,
	OpenFrostDialog,
} from "./openfrost-dialog.ts";

export interface ExtensionSelectorOptions {
	tui?: TUI;
	timeout?: number;
	onToggleToolsExpanded?: () => void;
	onSelectionChange?: (index: number) => void;
	description?: string;
}

const currentSuffix = " (current)";

export class ExtensionSelectorComponent extends Container {
	private options: string[];
	private selectedIndex = 0;
	private readonly currentIndex: number;
	private readonly onSelectionChange?: (index: number) => void;
	private listContainer: Container;
	private onSelectCallback: (option: string) => void;
	private onCancelCallback: () => void;
	private titleText: Text;
	private readonly alpine = isOpenFrostTheme();
	private offset = 0;
	private pageSize = 0;
	private lastOffset = 0;

	get capturesViewportInput(): boolean {
		return this.pageSize > 0;
	}
	private countdown: CountdownTimer | undefined;
	private onToggleToolsExpanded: (() => void) | undefined;

	constructor(
		title: string,
		options: string[],
		onSelect: (option: string) => void,
		onCancel: () => void,
		opts?: ExtensionSelectorOptions,
	) {
		super();

		this.options = options;
		this.currentIndex = this.alpine ? options.findIndex((label) => label.endsWith(currentSuffix)) : -1;
		this.selectedIndex = Math.max(0, this.currentIndex);
		this.onSelectionChange = opts?.onSelectionChange;
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;
		this.onToggleToolsExpanded = opts?.onToggleToolsExpanded;
		this.listContainer = new Container();
		const [heading, ...body] = title.split("\n");
		if (this.alpine) {
			const dialog = new OpenFrostDialog();
			this.titleText = dialog.title(heading);
			const disclosure = [body.join("\n"), opts?.description].filter(Boolean).join("\n\n");
			const hints = dialogHints(
				dialogNavigationHint(),
				alpineKeyHint("tui.select.confirm", "select"),
				alpineKeyHint("tui.select.cancel", "cancel"),
			);
			if (disclosure) {
				const details = new Text(theme.fg("text", disclosure), 0, 0);
				dialog.addChild({
					invalidate: () => details.invalidate(),
					render: (width) => {
						const lines = details.render(width);
						// Reserve the footer, transcript row, separators and all choices before paging the disclosure.
						const fixed =
							(this.options.length === 1 ? 9 : 10) +
							this.titleText.render(width).length +
							this.listContainer.render(width).length +
							hints.render(width).length;
						const room = opts?.tui ? Math.max(2, opts.tui.terminal.rows - fixed) : lines.length;
						this.pageSize = lines.length > room ? room - 1 : 0;
						this.lastOffset = this.pageSize ? lines.length - this.pageSize : 0;
						this.offset = Math.min(this.offset, this.lastOffset);
						if (!this.pageSize) return lines;
						const keys = [dialogKey("tui.select.pageUp"), dialogKey("tui.select.pageDown")]
							.filter(Boolean)
							.join("/");
						const range = `${this.offset + 1}-${this.offset + this.pageSize} of ${lines.length}`;
						return [
							...lines.slice(this.offset, this.offset + this.pageSize),
							theme.fg("muted", truncateToWidth(keys ? `${range}   ${keys} Scroll` : range, width)),
						];
					},
				});
				dialog.addChild(new Spacer(1));
			}
			dialog.addChild(this.listContainer);
			if (this.options.length === 1) dialog.addChild(hints);
			else dialog.finish(hints);
			this.addChild(
				new MouseRegion(dialog, (event) => {
					if (event.type !== "wheel" || !event.wheelDelta) return undefined;
					if (this.pageSize)
						this.offset = Math.max(0, Math.min(this.lastOffset, this.offset + Math.sign(event.wheelDelta)));
					else this.highlight(this.selectedIndex + Math.sign(event.wheelDelta));
					return { handled: true };
				}),
			);
		} else {
			this.addChild(new DynamicBorder());
			this.addChild(new Spacer(1));

			this.titleText = new Text(theme.fg("accent", theme.bold(title)), 1, 0);
			this.addChild(this.titleText);
			if (opts?.description) {
				this.addChild(new Spacer(1));
				this.addChild(new Text(theme.fg("text", opts.description), 1, 0));
			}
			this.addChild(new Spacer(1));

			this.addChild(this.listContainer);
			this.addChild(new Spacer(1));
			this.addChild(
				new Text(
					rawKeyHint("↑↓", "navigate") +
						"  " +
						keyHint("tui.select.confirm", "select") +
						"  " +
						keyHint("tui.select.cancel", "cancel"),
					1,
					0,
				),
			);
			this.addChild(new Spacer(1));
			this.addChild(new DynamicBorder());
		}
		if (opts?.timeout && opts.timeout > 0 && opts.tui) {
			this.countdown = new CountdownTimer(
				opts.timeout,
				opts.tui,
				(s) => {
					const label = `${this.alpine ? heading : title} (${s}s)`;
					this.titleText.setText(this.alpine ? dialogHeading(label) : theme.fg("accent", theme.bold(label)));
				},
				() => this.onCancelCallback(),
			);
		}

		this.updateList();
	}

	private highlight(index: number): void {
		if (index < 0 || index >= this.options.length || index === this.selectedIndex) return;
		this.selectedIndex = index;
		this.onSelectionChange?.(index);
		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();

		const maxVisible = 10;
		// Center the window on the selection, then clamp it to the list boundaries.
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(maxVisible / 2), this.options.length - maxVisible),
		);
		const endIndex = Math.min(startIndex + maxVisible, this.options.length);

		for (let i = startIndex; i < endIndex; i++) {
			const isSelected = i === this.selectedIndex;
			if (this.alpine) {
				const current = i === this.currentIndex;
				const label = current ? this.options[i].slice(0, -currentSuffix.length) : this.options[i];
				this.listContainer.addChild(
					new MouseRegion(dialogOption(label, isSelected, current), (event) => {
						if (event.type !== "click" || event.button !== "left") return undefined;
						this.highlight(i);
						return { focus: true };
					}),
				);
				continue;
			}
			const text = isSelected
				? theme.fg("accent", "→ ") + theme.fg("accent", this.options[i])
				: `  ${theme.fg("text", this.options[i])}`;
			this.listContainer.addChild(new Text(text, 1, 0));
		}

		if (startIndex > 0 || endIndex < this.options.length) {
			const scrollInfo = theme.fg("muted", `  (${this.selectedIndex + 1}/${this.options.length})`);
			this.listContainer.addChild(new Text(scrollInfo, 0, 0));
		}
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "app.tools.expand")) {
			this.onToggleToolsExpanded?.();
		} else if (kb.matches(keyData, "tui.select.up") || keyData === "k") {
			if (this.pageSize && this.options.length === 1) this.offset = Math.max(0, this.offset - 1);
			else this.highlight(this.selectedIndex - 1);
		} else if (kb.matches(keyData, "tui.select.down") || keyData === "j") {
			if (this.pageSize && this.options.length === 1) this.offset = Math.min(this.lastOffset, this.offset + 1);
			else this.highlight(this.selectedIndex + 1);
		} else if (this.pageSize && kb.matches(keyData, "tui.select.pageUp")) {
			this.offset = Math.max(0, this.offset - this.pageSize);
		} else if (this.pageSize && kb.matches(keyData, "tui.select.pageDown")) {
			this.offset = Math.min(this.lastOffset, this.offset + this.pageSize);
		} else if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			const selected = this.options[this.selectedIndex];
			if (selected) this.onSelectCallback(selected);
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
		}
	}

	dispose(): void {
		this.countdown?.dispose();
	}
}
