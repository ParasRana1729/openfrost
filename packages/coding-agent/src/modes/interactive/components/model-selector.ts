import { type Model, modelsAreEqual } from "@earendil-works/pi-ai";
import {
	Container,
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	getSelectPageIndex,
	Input,
	Spacer,
	sliceByColumn,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { ModelRuntime } from "../../../core/model-runtime.ts";
import { refreshModelCatalogs } from "../model-catalog-refresh.ts";
import { getDistinctModelName, getModelSelectorSearchText } from "../model-search.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyDisplayText, keyHint } from "./keybinding-hints.ts";
import {
	alpineKeyHint,
	dialogField,
	dialogHeading,
	dialogHints,
	dialogInput,
	dialogNavigationHint,
	dialogOption,
	isOpenFrostTheme,
	OpenFrostDialog,
} from "./openfrost-dialog.ts";

interface ModelItem {
	provider: string;
	id: string;
	model: Model<any>;
}

interface ScopedModelItem {
	model: Model<any>;
	thinkingLevel?: string;
}

interface DefaultModelReference {
	provider: string;
	id: string;
}

type ModelScope = "all" | "scoped";

const MAX_VISIBLE = 10;

function modelLabel(item: ModelItem, width: number): string {
	const label = `${item.provider}/${item.id}`;
	if (visibleWidth(label) <= width) return label;
	// Keep the model suffix visible when variants share a long prefix.
	const idWidth = visibleWidth(item.id);
	const provider = truncateToWidth(item.provider, Math.max(Math.floor(width / 2), width - idWidth - 1), "…");
	const room = width - visibleWidth(provider) - 1;
	const tail = Math.max(0, Math.floor(room / 3));
	const suffix = sliceByColumn(item.id, Math.max(0, idWidth - tail), tail, true);
	return `${provider}/${truncateToWidth(item.id, room, `…${suffix}`)}`;
}

/**
 * Component that renders a model selector with search
 */
export class ModelSelectorComponent extends Container implements Focusable {
	readonly capturesViewportInput: boolean = true;
	private searchInput: Input;

	// Focusable implementation - propagate to searchInput for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}
	private listContainer: Container;
	private allModels: ModelItem[] = [];
	private scopedModelItems: ModelItem[] = [];
	private activeModels: ModelItem[] = [];
	private filteredModels: ModelItem[] = [];
	private selectedIndex: number = 0;
	private currentModel?: Model<any>;
	private modelRuntime: ModelRuntime;
	private onSelectCallback: (model: Model<any>) => void;
	private onSelectAsDefaultCallback?: (model: Model<any>) => void;
	private onCancelCallback: () => void;
	private errorMessage?: string;
	private refreshStatusMessage = "Refreshing model catalogs…";
	private refreshStatusSuccess = false;
	private tui: TUI;
	private scopedModels: ReadonlyArray<ScopedModelItem>;
	private defaultModel?: DefaultModelReference;
	private scope: ModelScope = "all";
	private scopeText?: Text;
	private scopeHintText?: Text;
	private readonly refreshAbortController = new AbortController();
	private refreshTimeout?: ReturnType<typeof setTimeout>;
	private closed = false;
	private readonly alpine = isOpenFrostTheme();
	private pageSize = MAX_VISIBLE;
	private listWidth = 0;
	private heading?: Text;
	private firstVisible = 0;

	constructor(
		tui: TUI,
		currentModel: Model<any> | undefined,
		modelRuntime: ModelRuntime,
		scopedModels: ReadonlyArray<ScopedModelItem>,
		onSelect: (model: Model<any>) => void,
		onCancel: () => void,
		initialSearchInput?: string,
		onSelectAsDefault?: (model: Model<any>) => void,
		defaultModel?: DefaultModelReference,
		canLogin = true,
	) {
		super();

		this.tui = tui;
		this.currentModel = currentModel;
		this.modelRuntime = modelRuntime;
		this.scopedModels = scopedModels;
		this.defaultModel = defaultModel;
		this.scope = scopedModels.length > 0 ? "scoped" : "all";
		this.onSelectCallback = onSelect;
		this.onSelectAsDefaultCallback = onSelectAsDefault;
		this.onCancelCallback = onCancel;

		const dialog = this.alpine ? new OpenFrostDialog() : undefined;
		const panel = dialog ?? this;
		if (dialog) {
			this.addChild(dialog);
			this.heading = new Text("", 0, 0);
			dialog.addChild(this.heading);
		} else {
			this.addChild(new DynamicBorder());
			this.addChild(new Spacer(1));
		}

		// Add hint about model filtering
		if (scopedModels.length > 0) {
			this.scopeText = new Text(this.getScopeText(), 0, 0);
			panel.addChild(this.scopeText);
			if (!dialog) {
				this.scopeHintText = new Text(this.getScopeHintText(), 0, 0);
				panel.addChild(this.scopeHintText);
			}
		} else if (!dialog) {
			const hintText = canLogin
				? "Only showing models from configured providers. Use /login to add providers."
				: "Showing models from configured providers. Set API keys before launching.";
			panel.addChild(new Text(theme.fg("warning", hintText), 0, 0));
		}
		if (!dialog) panel.addChild(new Spacer(1));

		// Create search input
		this.searchInput = dialog ? dialogInput("Search models or providers") : new Input();
		if (initialSearchInput) {
			this.searchInput.setValue(initialSearchInput);
		}
		this.searchInput.onSubmit = () => {
			// Enter on search input selects the first filtered item
			if (this.filteredModels[this.selectedIndex]) {
				this.handleSelect(this.filteredModels[this.selectedIndex].model);
			}
		};
		panel.addChild(dialog ? dialogField(this.searchInput) : this.searchInput);

		this.listContainer = new Container();
		if (dialog) {
			const hints = dialogHints(
				dialogNavigationHint(),
				this.onSelectAsDefaultCallback ? alpineKeyHint("app.models.save", "set default") : "",
				alpineKeyHint("tui.select.confirm", "select"),
				alpineKeyHint("tui.select.cancel", "cancel"),
			);
			const notice = new Text("", 0, 0);
			const setup = canLogin ? "Use /login to add a provider." : "Set API keys before launching.";
			dialog.addChild({
				invalidate: () => this.listContainer.invalidate(),
				render: (width) => {
					const empty = this.activeModels.length ? "No matching models" : this.refreshStatusMessage || setup;
					const message = this.errorMessage || (this.filteredModels.length ? "" : empty);
					notice.setText(
						message
							? theme.fg(this.errorMessage ? "error" : "muted", truncateToWidth(message.split("\n")[0], width))
							: "",
					);
					// Reserve a transcript row, dialog padding, heading, search field and gap above the hints.
					const footer = width >= 76 ? 3 : 5;
					const fixed =
						6 +
						footer +
						hints.render(width).length +
						(this.scopeText?.render(width).length ?? 0) +
						notice.render(width).length;
					const pageSize = Math.max(1, this.tui.terminal.rows - fixed);
					if (this.pageSize !== pageSize || this.listWidth !== width) {
						this.pageSize = pageSize;
						this.listWidth = width;
						this.updateList();
					}
					return this.listContainer.render(width);
				},
				handleMouse: (event) => {
					let index = this.selectedIndex;
					if (event.type === "wheel" && event.wheelDelta) {
						index = Math.max(0, Math.min(this.filteredModels.length - 1, index + Math.sign(event.wheelDelta)));
					} else if (event.button === "left" && event.type === "press") {
						// Wait for click so a drag never moves the highlight.
						return { handled: true, render: false };
					} else if (event.button === "left" && event.type === "click") {
						index = this.firstVisible + event.y;
					} else {
						return undefined;
					}
					const changed = index !== this.selectedIndex && !!this.filteredModels[index];
					if (changed) {
						this.selectedIndex = index;
						this.updateList();
					}
					return { handled: true, focus: event.type === "click", render: changed };
				},
			});
			dialog.addChild(notice);
			dialog.finish(hints);
		} else {
			this.addChild(new Spacer(1));
			this.addChild(this.listContainer);
			this.addChild(new Spacer(1));
		}
		if (!dialog && this.onSelectAsDefaultCallback) {
			this.addChild(
				new Text(
					theme.fg(
						"dim",
						`  ${keyDisplayText("tui.select.confirm")} to select · ${keyDisplayText("app.models.save")} to set as default · ${keyDisplayText("tui.select.cancel")} to cancel`,
					),
					0,
					0,
				),
			);
		}

		// Add bottom border
		if (!dialog) this.addChild(new DynamicBorder());

		// Render the current snapshot immediately, then refresh in the background.
		this.loadModelsFromSnapshot();
		if (initialSearchInput) this.filterModels(initialSearchInput);
		else this.updateList();
		this.tui.requestRender();
		void this.refreshModels();
	}

	private loadModelsFromSnapshot(): void {
		const models = this.modelRuntime.getAvailableSnapshot().map((model: Model<any>) => ({
			provider: model.provider,
			id: model.id,
			model,
		}));
		this.allModels = this.sortModels(models);
		this.scopedModels = this.scopedModels.map((scoped) => {
			const refreshed = this.modelRuntime.getModel(scoped.model.provider, scoped.model.id);
			return refreshed ? { ...scoped, model: refreshed } : scoped;
		});
		this.scopedModelItems = this.scopedModels.map((scoped) => ({
			provider: scoped.model.provider,
			id: scoped.model.id,
			model: scoped.model,
		}));
		this.activeModels = this.scope === "scoped" ? this.scopedModelItems : this.allModels;
		this.filteredModels = this.activeModels;
		const currentIndex = this.filteredModels.findIndex((item) => modelsAreEqual(this.currentModel, item.model));
		this.selectedIndex =
			currentIndex >= 0 ? currentIndex : Math.min(this.selectedIndex, Math.max(0, this.filteredModels.length - 1));
	}

	private async refreshModels(): Promise<void> {
		const timeoutMs = 15_000;
		let timedOut = false;
		this.refreshTimeout = setTimeout(() => {
			timedOut = true;
			this.refreshAbortController.abort();
		}, timeoutMs);
		const timeoutMessage = this.alpine
			? "Model refresh timed out."
			: "Model refresh timed out; showing cached models.";
		try {
			const result = await refreshModelCatalogs(this.modelRuntime, this.refreshAbortController.signal);
			if (this.closed) return;
			this.refreshStatusMessage = "";
			if (result.aborted && timedOut) {
				this.errorMessage = timeoutMessage;
			} else if (this.alpine && result.errors.size) {
				this.errorMessage = `Refresh failed for ${[...result.errors.keys()].join(", ")}`;
			} else if (result.errors.size === 1) {
				this.errorMessage = `Could not refresh ${result.errors.keys().next().value}; showing cached models.`;
			} else if (result.errors.size > 1) {
				this.errorMessage = `Could not refresh ${result.errors.size} model catalogs (${[...result.errors.keys()].join(", ")}); showing cached models.`;
			} else {
				this.errorMessage = this.modelRuntime.getError();
				if (!this.alpine && !this.errorMessage) {
					this.refreshStatusMessage = "Model catalogs refreshed.";
					this.refreshStatusSuccess = true;
				}
			}
			const selectedModel = this.filteredModels[this.selectedIndex]?.model;
			this.loadModelsFromSnapshot();
			// The user may have moved while the refresh was in flight, and the refresh can shift rows.
			this.filterModels(this.searchInput.getValue(), selectedModel);
			this.tui.requestRender();
		} catch (error) {
			if (this.closed) return;
			this.refreshStatusMessage = "";
			this.errorMessage = timedOut
				? timeoutMessage
				: this.alpine
					? "Model refresh failed."
					: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`;
			this.updateList();
			this.tui.requestRender();
		} finally {
			if (this.refreshTimeout) clearTimeout(this.refreshTimeout);
		}
	}

	dispose(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.refreshTimeout) clearTimeout(this.refreshTimeout);
		this.refreshAbortController.abort();
	}

	private sortModels(models: ModelItem[]): ModelItem[] {
		const sorted = [...models];
		// Sort: current model first, default model second, then by provider.
		sorted.sort((a, b) => {
			const aIsCurrent = modelsAreEqual(this.currentModel, a.model);
			const bIsCurrent = modelsAreEqual(this.currentModel, b.model);
			if (aIsCurrent && !bIsCurrent) return -1;
			if (!aIsCurrent && bIsCurrent) return 1;
			const aIsDefault = this.isDefaultModel(a.model);
			const bIsDefault = this.isDefaultModel(b.model);
			if (aIsDefault && !bIsDefault) return -1;
			if (!aIsDefault && bIsDefault) return 1;
			return a.provider.localeCompare(b.provider);
		});
		return sorted;
	}

	private getScopeText(): string {
		if (this.alpine) {
			return (
				theme.fg("muted", this.scope === "all" ? "All models" : "Scoped models") +
				"   " +
				alpineKeyHint("tui.input.tab", "switch scope")
			);
		}
		const allText = this.scope === "all" ? theme.fg("accent", "all") : theme.fg("muted", "all");
		const scopedText = this.scope === "scoped" ? theme.fg("accent", "scoped") : theme.fg("muted", "scoped");
		return `${theme.fg("muted", "Scope: ")}${allText}${theme.fg("muted", " | ")}${scopedText}`;
	}

	private getScopeHintText(): string {
		return keyHint("tui.input.tab", "scope") + theme.fg("muted", " (all/scoped)");
	}

	private isDefaultModel(model: Model<any>): boolean {
		return this.defaultModel?.provider === model.provider && this.defaultModel.id === model.id;
	}

	private isDefaultSearch(query: string): boolean {
		const normalized = query.trim().toLowerCase();
		return normalized.length > 0 && "default".startsWith(normalized);
	}

	private setScope(scope: ModelScope): void {
		if (this.scope === scope) return;
		this.scope = scope;
		this.activeModels = this.scope === "scoped" ? this.scopedModelItems : this.allModels;
		const currentIndex = this.activeModels.findIndex((item) => modelsAreEqual(this.currentModel, item.model));
		this.selectedIndex = currentIndex >= 0 ? currentIndex : 0;
		this.filterModels(this.searchInput.getValue());
		if (this.scopeText) {
			this.scopeText.setText(this.getScopeText());
		}
	}

	private filterModels(query: string, preferredModel?: Model<any>): void {
		if (query) {
			const filtered = fuzzyFilter(this.activeModels, query, (item) => {
				const defaultText = this.isDefaultModel(item.model) ? " default" : "";
				return `${getModelSelectorSearchText({ id: item.id, provider: item.provider, name: item.model.name })}${defaultText}`;
			});
			if (this.isDefaultSearch(query)) {
				const defaultItems = this.activeModels.filter((item) => this.isDefaultModel(item.model));
				const defaultKeys = new Set(defaultItems.map((item) => `${item.provider}\0${item.id}`));
				this.filteredModels = [
					...defaultItems,
					...filtered.filter((item) => !defaultKeys.has(`${item.provider}\0${item.id}`)),
				];
			} else {
				this.filteredModels = filtered;
			}
		} else {
			this.filteredModels = this.activeModels;
		}
		// Keep the preferred model selected if it is still listed. Otherwise, when filtering
		// by a query, move the selector to the top row so the best match is highlighted.
		// When the query is cleared, keep the current position clamped to the (restored) list length.
		const preferredIndex = preferredModel
			? this.filteredModels.findIndex((item) => modelsAreEqual(preferredModel, item.model))
			: -1;
		if (preferredIndex >= 0) this.selectedIndex = preferredIndex;
		else this.selectedIndex = query ? 0 : Math.min(this.selectedIndex, Math.max(0, this.filteredModels.length - 1));
		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();
		const count = this.filteredModels.length;
		this.heading?.setText(
			dialogHeading("Choose a model") + theme.fg("muted", `   ${count ? this.selectedIndex + 1 : 0} of ${count}`),
		);
		if (this.alpine && !this.listWidth) return;

		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(this.pageSize / 2), this.filteredModels.length - this.pageSize),
		);
		const endIndex = Math.min(startIndex + this.pageSize, this.filteredModels.length);
		this.firstVisible = startIndex;

		// Show visible slice of filtered models
		for (let i = startIndex; i < endIndex; i++) {
			const item = this.filteredModels[i];
			if (!item) continue;

			const isSelected = i === this.selectedIndex;
			const isCurrent = modelsAreEqual(this.currentModel, item.model);
			const isDefault = this.isDefaultModel(item.model);
			const defaultBadge = isDefault ? theme.fg("muted", " · default") : "";
			if (this.alpine) {
				const available = Math.max(1, this.listWidth - 4 - visibleWidth(defaultBadge));
				this.listContainer.addChild(
					dialogOption(modelLabel(item, available) + defaultBadge, isSelected, isCurrent),
				);
				continue;
			}

			const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
			const currentMarker = isCurrent ? theme.fg("accent", "✓ ") : "  ";
			const modelText = isSelected ? theme.fg("accent", item.id) : item.id;
			const name = getDistinctModelName({ id: item.id, name: item.model.name });
			const nameText = name ? theme.fg("muted", ` (${name})`) : "";
			const providerBadge = theme.fg("muted", `[${item.provider}]`);
			const line = `${cursor}${currentMarker}${modelText}${nameText} ${providerBadge}${defaultBadge}`;
			this.listContainer.addChild(new Text(line, 0, 0));
		}
		if (this.alpine) return;

		// Add scroll indicator if needed
		if (startIndex > 0 || endIndex < this.filteredModels.length) {
			const scrollInfo = theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filteredModels.length})`);
			this.listContainer.addChild(new Text(scrollInfo, 0, 0));
		}

		// Show error message or "no results" if empty
		if (this.errorMessage) {
			// Show error in red
			const errorLines = this.errorMessage.split("\n");
			for (const line of errorLines) {
				this.listContainer.addChild(new Text(theme.fg("error", line), 0, 0));
			}
		} else if (this.filteredModels.length === 0) {
			this.listContainer.addChild(new Text(theme.fg("muted", "  No matching models"), 0, 0));
		} else {
			const selected = this.filteredModels[this.selectedIndex];
			this.listContainer.addChild(new Spacer(1));
			const detail = `  Model Name: ${selected.model.name}`;
			this.listContainer.addChild(new Text(theme.fg("muted", detail), 0, 0));
		}
		if (this.refreshStatusMessage) {
			this.listContainer.addChild(new Spacer(1));
			this.listContainer.addChild(
				new Text(theme.fg(this.refreshStatusSuccess ? "success" : "muted", `  ${this.refreshStatusMessage}`), 0, 0),
			);
		}
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		const pageIndex = getSelectPageIndex(kb, keyData, this.selectedIndex, this.filteredModels.length, this.pageSize);
		if (kb.matches(keyData, "tui.input.tab")) {
			if (this.scopedModelItems.length > 0) {
				const nextScope: ModelScope = this.scope === "all" ? "scoped" : "all";
				this.setScope(nextScope);
				if (this.scopeHintText) {
					this.scopeHintText.setText(this.getScopeHintText());
				}
			}
			return;
		}
		// Up arrow - wrap to bottom when at top
		if (kb.matches(keyData, "tui.select.up")) {
			if (this.filteredModels.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? this.filteredModels.length - 1 : this.selectedIndex - 1;
			this.updateList();
		}
		// Down arrow - wrap to top when at bottom
		else if (kb.matches(keyData, "tui.select.down")) {
			if (this.filteredModels.length === 0) return;
			this.selectedIndex = this.selectedIndex === this.filteredModels.length - 1 ? 0 : this.selectedIndex + 1;
			this.updateList();
		}
		// Page up/down
		else if (pageIndex !== undefined) {
			if (this.filteredModels.length === 0) return;
			this.selectedIndex = pageIndex;
			this.updateList();
		}
		// Enter
		else if (kb.matches(keyData, "tui.select.confirm")) {
			const selectedModel = this.filteredModels[this.selectedIndex];
			if (selectedModel) {
				this.handleSelect(selectedModel.model);
			}
		}
		// Escape or Ctrl+C
		else if (kb.matches(keyData, "tui.select.cancel")) {
			this.dispose();
			this.onCancelCallback();
		}
		// Select and save as default
		else if (kb.matches(keyData, "app.models.save") && this.onSelectAsDefaultCallback) {
			const selectedModel = this.filteredModels[this.selectedIndex];
			if (selectedModel) {
				this.dispose();
				this.onSelectAsDefaultCallback(selectedModel.model);
			}
		}
		// Pass everything else to search input. Cursor keys leave the query as it is and must not move the selection.
		else {
			const previousQuery = this.searchInput.getValue();
			this.searchInput.handleInput(keyData);
			const query = this.searchInput.getValue();
			if (query !== previousQuery) this.filterModels(query);
		}
	}

	private handleSelect(model: Model<any>): void {
		this.dispose();
		this.onSelectCallback(model);
	}

	getSearchInput(): Input {
		return this.searchInput;
	}
}
