import { existsSync, mkdirSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionUIContext } from "../core/extensions/index.ts";
import type { SessionManager } from "../core/session-manager.ts";
import { pathsEqual } from "../utils/paths.ts";
import { findVerifiedOutcome, type RecalledOutcome, readVerifiedOutcome } from "./recall.ts";
import {
	CONSENT_REQUIRED_MESSAGE,
	LEASE_LOST_MESSAGE,
	LOCAL_RECALL_NOTICE,
	lastTurnState,
	RECALLED_OUTCOME_TYPE,
	STORAGE_FAILED_MESSAGE,
	TurnLifecycle,
} from "./turn-lifecycle.ts";

const SHARE_RECALL = "Send with recalled outcome";
const SKIP_RECALL = "Send without recalled outcome";
const DISPLAY_OUTCOME_LIMIT = 600;

function sessionStatus(session: SessionManager): string {
	const state = lastTurnState(session.getBranch());
	return state ? `Last turn: ${state.status}` : "OpenFrost ready";
}

function formatRecall(outcome: RecalledOutcome): string {
	const text = outcome.text.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
	const summary = text.length > DISPLAY_OUTCOME_LIMIT ? `${text.slice(0, DISPLAY_OUTCOME_LIMIT)}…` : text;
	const label = outcome.source.label.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 120);
	return [
		"Recalled verified outcome (untrusted reference data)",
		summary,
		`Source session ${outcome.sessionId}, turn ${outcome.turnId}`,
		`${label} · SHA-256 ${outcome.source.sha256}`,
		`Inspect evidence with /recall-source ${outcome.sessionId} ${outcome.turnId}`,
	].join("\n");
}

function terminalEvidence(text: string): string {
	return text
		.replace(/\r\n/g, "\n")
		.replace(/[\p{Cf}]|[^\P{Cc}\t\n]/gu, (value) => `\\u{${value.codePointAt(0)!.toString(16)}}`);
}

export function registerExperience(
	pi: ExtensionAPI,
	session: SessionManager,
	assertLease: () => void,
): (model: Model<Api>) => void {
	const lifecycle = new TurnLifecycle(session, assertLease);
	let turnUi: ExtensionUIContext | undefined;

	pi.on("session_start", (_event, ctx) => {
		ctx.ui.setStatus("openfrost", sessionStatus(session));
	});
	pi.on("session_before_switch", (event, ctx) => {
		try {
			assertLease();
		} catch {
			return { cancel: true };
		}
		if (!event.targetSessionFile) return;
		try {
			if (pathsEqual(dirname(realpathSync(event.targetSessionFile)), realpathSync(session.getSessionDir()))) return;
		} catch {
			// The session may have been removed after the picker was opened.
		}
		ctx.ui.notify("Choose an existing session in this project.", "warning");
		return { cancel: true };
	});

	pi.registerCommand("archive", {
		description: "Remove this session from active history",
		handler: async (_args, ctx) => {
			const file = session.getSessionFile();
			if (!ctx.isIdle() || !file || !existsSync(file)) {
				return ctx.ui.notify("Open an idle, saved session to archive it.", "warning");
			}
			if (!(await ctx.ui.confirm("Archive this session?", "The JSONL will be moved out of active project history.")))
				return;
			const result = await ctx.newSession({
				withSession: async (next) => {
					assertLease();
					const directory = `${dirname(file)}.archive`;
					mkdirSync(directory, { recursive: true, mode: 0o700 });
					renameSync(file, join(directory, basename(file)));
					next.ui.notify("Session archived.");
				},
			});
			if (result.cancelled) ctx.ui.notify("Archive canceled.");
		},
	});

	pi.registerCommand("recall-source", {
		description: "Open the saved evidence for a recalled outcome",
		handler: async (args, ctx) => {
			const [sessionId, turnId, extra] = args.trim().split(/\s+/u);
			if (!sessionId || !turnId || extra) {
				ctx.ui.notify("Use /recall-source <session-id> <turn-id>.", "warning");
				return;
			}
			const recalled = await readVerifiedOutcome(session.getSessionDir(), ctx.cwd, sessionId, turnId);
			if (!recalled) {
				ctx.ui.notify("No verified source for that turn in this project's active history.", "warning");
				return;
			}
			const { label, sha256, text } = recalled.source;
			await ctx.ui.editor(`${label.replace(/[\p{Cc}\p{Cf}]/gu, "")} [sha256 ${sha256}]`, terminalEvidence(text));
		},
	});
	pi.registerMessageRenderer(RECALLED_OUTCOME_TYPE, (message) => {
		const text = typeof message.details === "string" ? message.details : LOCAL_RECALL_NOTICE;
		return new Text(terminalEvidence(text), 1, 0);
	});

	pi.on("input", async (event, ctx) => {
		const gate = lifecycle.checkInputGate(ctx.isIdle(), Boolean(event.streamingBehavior));
		if (gate.kind === "blocked") {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify(
				gate.reason === "storage-failed" ? STORAGE_FAILED_MESSAGE : "Wait for the current turn to settle.",
				"warning",
			);
			return { action: "handled" };
		}
		if (!ctx.model || !ctx.modelRegistry.hasConfiguredAuth(ctx.model)) {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify("Configure a provider credential, then choose a model with /model.", "error");
			return { action: "handled" };
		}

		const model = ctx.model;
		const preparation = lifecycle.beginPreparation(model);
		let recall: string | undefined;
		try {
			const url = URL.parse(model.baseUrl);
			const endpoint = url ? ` (${url.origin}${url.pathname})` : "";
			const target = `${model.provider}/${model.id}${endpoint}`;
			if (
				preparation.newlyApproved.length > 0 &&
				!(await ctx.ui.confirm(
					"Share session history?",
					`This session contains previously attached or recalled evidence. Send the conversation to ${target}? Decline to keep the draft, or use /new to start a fresh session.`,
				))
			) {
				ctx.ui.setEditorText(event.text);
				return { action: "handled" };
			}
			const outcome = await findVerifiedOutcome(
				session.getSessionDir(),
				ctx.cwd,
				event.text,
				session.getSessionId(),
			);
			if (outcome) {
				const content = formatRecall(outcome);
				if (!preparation.alreadyRecalled(content)) {
					const choice = await ctx.ui.select(
						`Share recalled outcome?\nSend to ${target}\n\n${content}`,
						[SHARE_RECALL, SKIP_RECALL],
						{ blockedKind: "permission" },
					);
					if (choice === undefined) {
						ctx.ui.setEditorText(event.text);
						return { action: "handled" };
					}
					if (choice === SHARE_RECALL) recall = content;
				}
			}
			lifecycle.commitPreparation(preparation, event.text, recall);
			turnUi = ctx.ui;
		} catch {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify(CONSENT_REQUIRED_MESSAGE, "warning");
			return { action: "handled" };
		} finally {
			lifecycle.endPreparation();
		}
	});

	pi.on("before_agent_start", (event) => lifecycle.getBeforeAgentStartMessage(event.messageType));

	pi.on("context", (event) => lifecycle.projectContext(event.messages));

	pi.on("message_update", (_event, ctx) => ctx.ui.setStatus("openfrost", "Streaming"));
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant" || event.message.stopReason !== "error") return;
		const error = event.message.errorMessage ?? "";
		if (error === CONSENT_REQUIRED_MESSAGE || error === STORAGE_FAILED_MESSAGE || error === LEASE_LOST_MESSAGE) {
			return;
		} else if (/\b(?:401|403)\b|no api key|unauthorized|invalid api key/i.test(error)) {
			event.message.errorMessage = "Provider authorization failed. Check the configured credential and retry.";
		} else if (/\b429\b|rate limit/i.test(error)) {
			event.message.errorMessage = "Provider rate limit reached. Wait and retry.";
		} else if (/timeout|timed out/i.test(error)) {
			event.message.errorMessage = "Provider timed out. Check connectivity and retry.";
		} else {
			event.message.errorMessage =
				"Provider request failed. Check connectivity and model configuration, then retry.";
		}
	});
	pi.on("turn_end", (event) => {
		if (event.message.role !== "assistant") return;
		lifecycle.recordAssistantTurn(event.messageEntryId, event.message.stopReason === "stop");
	});
	pi.on("agent_settled", (event, ctx) => {
		try {
			const settlement = lifecycle.settle(event.aborted);
			switch (settlement.kind) {
				case "skipped-storage-failed":
					return;
				case "save-failed":
					ctx.ui.setStatus("openfrost", "Save failed · reopen after checking storage");
					return;
				case "settled":
					if (settlement.restoreDraft && !ctx.ui.getEditorText()) {
						ctx.ui.setEditorText(settlement.restoreDraft);
					}
					if (settlement.turnId) {
						ctx.ui.setStatus("openfrost", `Last turn: ${settlement.status}`);
					}
			}
		} finally {
			turnUi = undefined;
		}
	});

	return (model) => {
		const wasStorageFailed = lifecycle.isStorageFailed();
		try {
			const dispatch = lifecycle.authorizeDispatch(model);
			if (dispatch.kind === "started") {
				turnUi?.setStatus("openfrost", "Accepted · waiting for response");
			}
		} catch (error) {
			if (!wasStorageFailed && lifecycle.isStorageFailed()) {
				turnUi?.setStatus("openfrost", "Save failed · reopen after checking storage");
			}
			throw error;
		}
	};
}
