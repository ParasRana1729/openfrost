/**
 * Multi-line editor component for extensions.
 * Supports the app.editor.external keybinding for an external editor.
 */

import {
	Container,
	Editor,
	type EditorOptions,
	type Focusable,
	getKeybindings,
	Spacer,
	Text,
	type TUI,
} from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "../../../core/keybindings.ts";
import { editInExternalEditor } from "../external-editor.ts";
import { getEditorTheme, theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint } from "./keybinding-hints.ts";

import { alpineKeyHint, dialogField, dialogHints, isOpenFrostTheme, OpenFrostDialog } from "./openfrost-dialog.ts";

export interface ExtensionEditorOptions extends EditorOptions {
	description?: string;
}

export class ExtensionEditorComponent extends Container implements Focusable {
	private editor: Editor;
	private onSubmitCallback: (value: string) => void;
	private onCancelCallback: () => void;
	private tui: TUI;
	private keybindings: KeybindingsManager;
	private externalEditorCommand: string | false;
	/** Shows external editor failures; renders nothing while empty. */
	private externalEditorStatus = new Text("", 1, 0);

	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.editor.focused = value;
	}

	constructor(
		tui: TUI,
		keybindings: KeybindingsManager,
		title: string,
		prefill: string | undefined,
		onSubmit: (value: string) => void,
		onCancel: () => void,
		options?: ExtensionEditorOptions,
		externalEditorCommand?: string | false,
	) {
		super();

		this.tui = tui;
		this.keybindings = keybindings;
		this.externalEditorCommand =
			externalEditorCommand === false
				? false
				: externalEditorCommand ||
					process.env.VISUAL ||
					process.env.EDITOR ||
					(process.platform === "win32" ? "notepad" : "nano");
		this.onSubmitCallback = onSubmit;
		this.onCancelCallback = onCancel;
		const { description, ...editorOptions } = options ?? {};

		// Create editor
		this.editor = new Editor(tui, getEditorTheme(), editorOptions);
		if (prefill) {
			this.editor.setText(prefill);
		}
		// Wire up Enter to submit (Shift+Enter for newlines, like the main editor)
		this.editor.onSubmit = (text: string) => {
			this.onSubmitCallback(text);
		};
		if (isOpenFrostTheme()) {
			const dialog = new OpenFrostDialog();
			dialog.title(title, description);
			dialog.addChild(dialogField(this.editor));
			dialog.addChild(this.externalEditorStatus);
			dialog.finish(
				dialogHints(
					alpineKeyHint("tui.input.submit", "submit"),
					alpineKeyHint("tui.input.newLine", "new line"),
					alpineKeyHint("tui.select.cancel", "cancel"),
					this.externalEditorCommand ? alpineKeyHint("app.editor.external", "external editor") : "",
				),
			);
			this.addChild(dialog);
			return;
		}

		// Add top border
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		// Add title and optional description
		this.addChild(new Text(theme.fg("accent", title), 1, 0));
		if (description) {
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("text", description), 1, 0));
		}
		this.addChild(new Spacer(1));

		this.addChild(this.editor);
		this.addChild(this.externalEditorStatus);

		this.addChild(new Spacer(1));

		// Add hint
		const hint =
			keyHint("tui.input.submit", "submit") +
			"  " +
			keyHint("tui.input.newLine", "newline") +
			"  " +
			keyHint("tui.select.cancel", "cancel") +
			(this.externalEditorCommand ? `  ${keyHint("app.editor.external", "external editor")}` : "");
		this.addChild(new Text(hint, 1, 0));

		this.addChild(new Spacer(1));

		// Add bottom border
		this.addChild(new DynamicBorder());
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		// Escape or Ctrl+C to cancel
		if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
			return;
		}

		// External editor (app keybinding)
		if (this.externalEditorCommand && this.keybindings.matches(keyData, "app.editor.external")) {
			void this.handleOpenExternalEditor(this.externalEditorCommand);
			return;
		}

		// Forward to editor
		this.editor.handleInput(keyData);
	}

	private async handleOpenExternalEditor(command: string): Promise<void> {
		const content = this.editor.getText();
		this.tui.stop();
		try {
			const result = await editInExternalEditor({
				command,
				content,
			});
			this.externalEditorStatus.setText(result.status === "failed" ? theme.fg("warning", result.message) : "");
			if (result.status === "complete") {
				this.editor.setText(result.content);
			}
		} finally {
			this.tui.start();
			this.tui.requestRender(true);
		}
	}
}
