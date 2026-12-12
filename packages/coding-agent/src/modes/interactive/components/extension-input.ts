/**
 * Simple text input component for extensions.
 */

import { Container, type Focusable, getKeybindings, Input, Spacer, Text, type TUI } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint } from "./keybinding-hints.ts";

import {
	alpineKeyHint,
	dialogField,
	dialogHeading,
	dialogHints,
	dialogInput,
	isOpenFrostTheme,
	OpenFrostDialog,
} from "./openfrost-dialog.ts";

export interface ExtensionInputOptions {
	tui?: TUI;
	timeout?: number;
	initialValue?: string;
	description?: string;
}

export class ExtensionInputComponent extends Container implements Focusable {
	private input: Input;
	private onSubmitCallback: (value: string) => void;
	private onCancelCallback: () => void;
	private titleText: Text;
	private baseTitle: string;
	private countdown: CountdownTimer | undefined;

	// Focusable implementation - propagate to input for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(
		title: string,
		placeholder: string | undefined,
		onSubmit: (value: string) => void,
		onCancel: () => void,
		opts?: ExtensionInputOptions,
	) {
		super();

		this.onSubmitCallback = onSubmit;
		this.onCancelCallback = onCancel;
		this.baseTitle = title;

		const alpine = isOpenFrostTheme();
		this.input = alpine ? dialogInput(placeholder) : new Input();
		if (opts?.initialValue) this.input.setValue(opts.initialValue);
		if (alpine) {
			const dialog = new OpenFrostDialog();
			this.titleText = dialog.title(title, opts?.description);
			dialog.addChild(dialogField(this.input));
			dialog.finish(
				dialogHints(alpineKeyHint("tui.select.confirm", "submit"), alpineKeyHint("tui.select.cancel", "cancel")),
			);
			this.addChild(dialog);
		} else {
			this.addChild(new DynamicBorder());
			this.addChild(new Spacer(1));

			this.titleText = new Text(theme.fg("accent", title), 1, 0);
			this.addChild(this.titleText);
			if (opts?.description) {
				this.addChild(new Spacer(1));
				this.addChild(new Text(theme.fg("text", opts.description), 1, 0));
			}
			this.addChild(new Spacer(1));

			this.addChild(this.input);
			this.addChild(new Spacer(1));
			this.addChild(
				new Text(`${keyHint("tui.select.confirm", "submit")}  ${keyHint("tui.select.cancel", "cancel")}`, 1, 0),
			);
			this.addChild(new Spacer(1));
			this.addChild(new DynamicBorder());
		}

		if (opts?.timeout && opts.timeout > 0 && opts.tui) {
			this.countdown = new CountdownTimer(
				opts.timeout,
				opts.tui,
				(s) => {
					const label = `${alpine ? title.split("\n")[0] : this.baseTitle} (${s}s)`;
					this.titleText.setText(alpine ? dialogHeading(label) : theme.fg("accent", label));
				},
				() => this.onCancelCallback(),
			);
		}
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			this.onSubmitCallback(this.input.getValue());
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
		} else {
			this.input.handleInput(keyData);
		}
	}

	dispose(): void {
		this.countdown?.dispose();
	}
}
