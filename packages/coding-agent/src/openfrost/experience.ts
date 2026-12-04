import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionUIContext } from "../core/extensions/index.ts";
import type { SessionEntry, SessionManager } from "../core/session-manager.ts";
import { findVerifiedOutcome, type RecalledOutcome, readVerifiedOutcome } from "./recall.ts";

const START = "openfrost.turn-start.v1";
const END = "openfrost.turn-end.v1";
const SOURCE_MARKER = "\n\nSelected source (untrusted reference data):\n";
const RECALL = "openfrost.recalled-outcome.v1";
const LOCAL_RECALL_NOTICE = "A prior outcome was recalled from local project history.";
const CONSENT_REQUIRED = "Evidence sharing was blocked. Retry to approve the current provider or start a new session.";
const SHARE_RECALL = "Send with recalled outcome";
const SKIP_RECALL = "Send without recalled outcome";
const DISPLAY_OUTCOME_LIMIT = 600;

type TurnStart = {
	turnId: string;
	provider: string;
	model: string;
	// Earlier previews stored the selected snapshot here on the recipient's approved turn.
	source?: { label: string; text: string; sha256: string };
	recipient?: string;
	approvedSourceTurns?: string[];
};
type TurnEnd = { turnId: string; status: "saved" | "canceled" | "failed"; answerId?: string };

function sessionStatus(session: SessionManager): string {
	let status: TurnEnd["status"] | undefined;
	let userId: string | undefined;
	for (const entry of session.getBranch()) {
		if (entry.type === "message" && entry.message.role === "user") {
			userId = entry.id;
			status = undefined;
		}
		if (entry.type === "custom" && entry.customType === END) {
			const end = entry.data as TurnEnd;
			if (end.turnId === userId) status = end.status;
		}
	}
	return userId ? `Last turn: ${status ?? "interrupted"}` : "OpenFrost ready";
}

function recipientFor(model: Model<Api>): string {
	return createHash("sha256").update(model.provider).update("\0").update(model.baseUrl).digest("hex");
}

function protectedEntries(branch: SessionEntry[]): string[] {
	return branch.flatMap((entry) => {
		if (entry.type === "custom_message" && entry.customType === RECALL) return [entry.id];
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const { content } = entry.message;
		// A failed or interrupted request may have already saved the user message without a START entry.
		const hasEvidence =
			typeof content === "string"
				? content.includes(SOURCE_MARKER)
				: content.some((part) => part.type === "text" && part.text.includes(SOURCE_MARKER));
		return hasEvidence ? [entry.id] : [];
	});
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
	let running: TurnStart | undefined;
	let answerId: string | undefined;
	let succeeded = false;
	let storageFailed = false;
	let draft: string | undefined;
	let consent:
		| { recipient: string; history: string[]; newlyApproved: string[]; previousTurnId?: string; recall?: string }
		| undefined;
	let preparing = false;
	let turnUi: ExtensionUIContext | undefined;

	function save(type: string, data: TurnStart | TurnEnd): void {
		try {
			session.appendCustomEntry(type, data);
		} catch (error) {
			storageFailed = true;
			throw error;
		}
	}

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
			if (dirname(realpathSync(event.targetSessionFile)) === realpathSync(session.getSessionDir())) return;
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
	pi.registerMessageRenderer(RECALL, (message) => {
		const text = typeof message.details === "string" ? message.details : LOCAL_RECALL_NOTICE;
		return new Text(terminalEvidence(text), 1, 0);
	});

	pi.on("input", async (event, ctx) => {
		if (storageFailed || preparing || !ctx.isIdle() || event.streamingBehavior) {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify(
				storageFailed
					? "Storage failed. Check disk space and reopen this session."
					: "Wait for the current turn to settle.",
				"warning",
			);
			return { action: "handled" };
		}
		if (!ctx.model || !ctx.modelRegistry.hasConfiguredAuth(ctx.model)) {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify("Configure a provider credential, then choose a model with /model.", "error");
			return { action: "handled" };
		}
		consent = undefined;
		draft = undefined;
		const model = ctx.model;
		const recipient = recipientFor(model);
		const branch = session.getBranch();
		const previousTurnId = branch.findLast((entry) => entry.type === "message" && entry.message.role === "user")?.id;
		const history = protectedEntries(branch);
		const previouslyApproved = new Set<string>();
		for (const entry of branch) {
			if (entry.type !== "custom" || entry.customType !== START) continue;
			const start = entry.data as TurnStart;
			if (start.recipient !== recipient) continue;
			if (start.source) previouslyApproved.add(start.turnId);
			for (const id of start.approvedSourceTurns ?? []) previouslyApproved.add(id);
		}
		const newlyApproved = history.filter((id) => !previouslyApproved.has(id));
		preparing = true;
		let recall: string | undefined;
		try {
			const url = URL.parse(model.baseUrl);
			const endpoint = url ? ` (${url.origin}${url.pathname})` : "";
			const target = `${model.provider}/${model.id}${endpoint}`;
			if (
				newlyApproved.length > 0 &&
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
				const alreadyRecalled = branch.some(
					(entry) => entry.type === "custom_message" && entry.customType === RECALL && entry.details === content,
				);
				if (!alreadyRecalled) {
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
		} catch {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify(CONSENT_REQUIRED, "warning");
			return { action: "handled" };
		} finally {
			preparing = false;
		}
		consent = { recipient, history, newlyApproved, previousTurnId, recall };
		turnUi = ctx.ui;
		draft = event.text;
	});

	pi.on("before_agent_start", (event) => {
		if (event.messageType === "user" && consent?.recall) {
			// Earlier previews replay content but do not know to ask before sharing recalled details.
			return {
				message: { customType: RECALL, content: LOCAL_RECALL_NOTICE, details: consent.recall, display: true },
			};
		}
	});

	pi.on("context", (event) => {
		if (!consent?.recall && !consent?.history.length) return;
		return {
			messages: event.messages.map((message) =>
				message.role === "custom" && message.customType === RECALL && typeof message.details === "string"
					? { ...message, content: message.details }
					: message,
			),
		};
	});

	pi.on("message_update", (_event, ctx) => ctx.ui.setStatus("openfrost", "Streaming"));
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant" || event.message.stopReason !== "error") return;
		const error = event.message.errorMessage ?? "";
		if (error === CONSENT_REQUIRED) {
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
		answerId = event.messageEntryId;
		succeeded = event.message.stopReason === "stop";
	});
	pi.on("agent_settled", (event, ctx) => {
		const status = event.aborted ? "canceled" : succeeded && running ? "saved" : "failed";
		try {
			if (storageFailed) return;
			const latest = session
				.getBranch()
				.findLast((entry) => entry.type === "message" && entry.message.role === "user");
			// A failed user-message append leaves the previous turn as the branch's last user message.
			const turnId = running?.turnId ?? (consent && latest?.id !== consent.previousTurnId ? latest?.id : undefined);
			if (turnId) save(END, { turnId, status, answerId });
			if (status === "failed" && draft && !ctx.ui.getEditorText()) {
				ctx.ui.setEditorText(draft);
			}
			if (turnId) ctx.ui.setStatus("openfrost", `Last turn: ${status}`);
		} catch {
			ctx.ui.setStatus("openfrost", "Save failed · reopen after checking storage");
		} finally {
			running = undefined;
			answerId = undefined;
			succeeded = false;
			draft = undefined;
			consent = undefined;
			turnUi = undefined;
		}
	});
	return (model) => {
		assertLease();
		if (storageFailed) throw new Error("Storage failed. Check disk space and reopen this session.");
		const branch = session.getBranch();
		const user = branch.findLast((entry) => entry.type === "message" && entry.message.role === "user");
		if (!user) throw new Error("The user message could not be recorded.");
		const evidence = protectedEntries(branch);
		let approvedNewRecall: string | undefined;
		if (evidence.length > 0 || consent?.recall) {
			if (!consent || consent.recipient !== recipientFor(model)) throw new Error(CONSENT_REQUIRED);
			const { recall, history } = consent;
			if (recall) {
				const recalled = branch.findLast(
					(entry) =>
						entry.type === "custom_message" &&
						entry.customType === RECALL &&
						entry.parentId === user.id &&
						entry.details === recall,
				);
				if (!recalled) throw new Error(CONSENT_REQUIRED);
				approvedNewRecall = recalled.id;
			}
			const approved = approvedNewRecall ? [...history, approvedNewRecall] : history;
			if (evidence.length !== approved.length || evidence.some((id, i) => id !== approved[i])) {
				throw new Error(CONSENT_REQUIRED);
			}
		}
		if (running) return;
		const newApprovals = consent?.newlyApproved ?? [];
		const approvedSourceTurns = approvedNewRecall ? [...newApprovals, approvedNewRecall] : newApprovals;
		running = {
			turnId: user.id,
			provider: model.provider,
			model: model.id,
			recipient: consent?.recipient,
			approvedSourceTurns: approvedSourceTurns.length ? approvedSourceTurns : undefined,
		};
		try {
			save(START, running);
			turnUi?.setStatus("openfrost", "Accepted · waiting for response");
		} catch (error) {
			turnUi?.setStatus("openfrost", "Save failed · reopen after checking storage");
			throw error;
		}
	};
}
