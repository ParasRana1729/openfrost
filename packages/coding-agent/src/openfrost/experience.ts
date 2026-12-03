import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionUIContext } from "../core/extensions/index.ts";
import type { SessionManager } from "../core/session-manager.ts";
import { projectId } from "./storage.ts";

const START = "openfrost.turn-start.v1";
const END = "openfrost.turn-end.v1";
const OUTCOME = "openfrost.verified-outcome.v1";
const SOURCE_LIMIT = 16 * 1024;
const MAX_OUTCOME_LENGTH = 2_000;
const SOURCE_MARKER = "\n\nSelected source (untrusted reference data):\n";
const CONSENT_REQUIRED = "Evidence sharing was blocked. Retry to approve the current provider or start a new session.";

type Source = { label: string; text: string; sha256: string };
type TurnStart = {
	turnId: string;
	provider: string;
	model: string;
	source?: Source;
	recipient?: string;
	approvedSourceTurns?: string[];
};
type TurnEnd = { turnId: string; status: "saved" | "canceled" | "failed"; answerId?: string };
type Outcome = {
	projectId: string;
	sessionId: string;
	turnId: string;
	answerId: string;
	sourceSha256: string;
	text: string;
};

function readSource(cwd: string, path: string): Source {
	const file = resolve(cwd, path);
	const fd = openSync(file, "r");
	try {
		if (!fstatSync(fd).isFile()) throw new Error("Choose a regular UTF-8 text file.");
		const input = Buffer.alloc(SOURCE_LIMIT + 1);
		let length = 0;
		while (length < input.length) {
			const count = readSync(fd, input, length, input.length - length, null);
			if (count === 0) break;
			length += count;
		}
		if (length === 0 || length > SOURCE_LIMIT) throw new Error("Choose a nonempty text file up to 16 KiB.");
		const bytes = input.subarray(0, length);
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		if (/[^\P{Cc}\t\r\n]/u.test(text)) throw new Error("The file contains unsupported control characters.");
		return {
			label: basename(file).replace(/[\p{Cc}\p{Cf}]/gu, ""),
			text,
			sha256: createHash("sha256").update(text).digest("hex"),
		};
	} finally {
		closeSync(fd);
	}
}

function lastTurn(session: SessionManager): {
	start: TurnStart | undefined;
	end: TurnEnd | undefined;
	hasInput: boolean;
} {
	let start: TurnStart | undefined;
	let end: TurnEnd | undefined;
	let userId: string | undefined;
	for (const entry of session.getBranch()) {
		if (entry.type === "message" && entry.message.role === "user") {
			userId = entry.id;
			start = undefined;
			end = undefined;
		}
		if (entry.type !== "custom") continue;
		if (entry.customType === START) {
			start = entry.data as TurnStart;
			end = undefined;
		} else if (entry.customType === END && (entry.data as TurnEnd).turnId === userId) {
			end = entry.data as TurnEnd;
		}
	}
	return { start, end, hasInput: userId !== undefined };
}

function recipientFor(model: Model<Api>): string {
	return createHash("sha256").update(model.provider).update("\0").update(model.baseUrl).digest("hex");
}

function evidenceTurns(session: SessionManager): string[] {
	return session.getBranch().flatMap((entry) => {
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

export function registerExperience(
	pi: ExtensionAPI,
	session: SessionManager,
	assertLease: () => void,
): (model: Model<Api>) => void {
	let pending: Source | undefined;
	let submitted: Source | undefined;
	let running: TurnStart | undefined;
	let answerId: string | undefined;
	let succeeded = false;
	let storageFailed = false;
	let draft: string | undefined;
	let consent:
		| { recipient: string; history: string[]; newlyApproved: string[]; includesNewSource: boolean }
		| undefined;
	let preparing = false;
	let turnUi: ExtensionUIContext | undefined;

	function save(type: string, data: TurnStart | TurnEnd | Outcome): void {
		try {
			session.appendCustomEntry(type, data);
		} catch (error) {
			storageFailed = true;
			throw error;
		}
	}

	pi.on("session_start", (_event, ctx) => {
		const prior = lastTurn(session);
		ctx.ui.setStatus(
			"openfrost",
			prior.hasInput ? `Last turn: ${prior.end?.status ?? "interrupted"}` : "OpenFrost ready",
		);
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

	pi.registerCommand("attach", {
		description: "Select a UTF-8 file for the next turn, up to 16 KiB",
		handler: async (args, ctx) => {
			if (!ctx.isIdle()) return ctx.ui.notify("Wait for the current turn to settle.", "warning");
			if (!args.trim()) return ctx.ui.notify("Use /attach path/to/file or /detach.", "warning");
			try {
				pending = readSource(ctx.cwd, args.trim());
				ctx.ui.notify(`Selected ${pending.label}. It will enter your saved history and be sent on confirmation.`);
			} catch (error) {
				ctx.ui.notify(`Attachment unavailable: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
	pi.registerCommand("detach", {
		description: "Clear the selected file",
		handler: async (_args, ctx) => {
			pending = undefined;
			ctx.ui.notify("Attachment cleared.");
		},
	});
	pi.registerCommand("sources", {
		description: "Inspect the selected file or a saved source by turn ID",
		handler: async (args, ctx) => {
			const turnId = args.trim();
			let source = turnId ? undefined : pending;
			if (!source) {
				for (const entry of (turnId ? session.getEntries() : session.getBranch()).reverse()) {
					if (entry.type !== "custom" || entry.customType !== START) continue;
					const start = entry.data as TurnStart;
					if (start.source && (!turnId || start.turnId === turnId)) {
						source = start.source;
						break;
					}
				}
			}
			if (!source)
				return ctx.ui.notify(turnId ? "No source recorded for that turn." : "No source recorded in this session.");
			await ctx.ui.editor(`${source.label} [sha256 ${source.sha256}]`, source.text);
		},
	});
	pi.registerCommand("outcome", {
		description: "Verify the last saved answer against its selected source",
		handler: async (args, ctx) => {
			if (storageFailed) return ctx.ui.notify("Storage failed. Check disk space and reopen this session.", "error");
			const { start, end } = lastTurn(session);
			if (!ctx.isIdle() || !start?.source || end?.status !== "saved" || !end.answerId) {
				return ctx.ui.notify("Finish a turn with a selected source before verifying an outcome.", "warning");
			}
			const text = args.trim();
			if (!text) return ctx.ui.notify("Use /outcome followed by what worked and how you verified it.", "warning");
			if (text.length > MAX_OUTCOME_LENGTH)
				return ctx.ui.notify("Keep the outcome under 2,000 characters.", "warning");
			const outcome: Outcome = {
				projectId: projectId(ctx.cwd),
				sessionId: session.getSessionId(),
				turnId: start.turnId,
				answerId: end.answerId,
				sourceSha256: start.source.sha256,
				text,
			};
			if (!(await ctx.ui.confirm("Verify this outcome?", `${text}\nEvidence: ${start.source.label}`))) return;
			save(OUTCOME, outcome);
			ctx.ui.notify("Verified outcome saved.");
		},
	});
	pi.registerCommand("outcomes", {
		description: "Inspect verified outcomes in this session",
		handler: async (_args, ctx) => {
			const outcomes = session.getEntries().flatMap((entry) => {
				if (entry.type !== "custom" || entry.customType !== OUTCOME) return [];
				const item = entry.data as Outcome;
				return [
					`${item.text}\nTurn ${item.turnId} · Answer ${item.answerId}\nEvidence SHA-256 ${item.sourceSha256}\nOpen evidence with /sources ${item.turnId}`,
				];
			});
			if (outcomes.length === 0) return ctx.ui.notify("There are no verified outcomes in this session.");
			await ctx.ui.editor("Verified outcomes", outcomes.join("\n\n"));
		},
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
		submitted = undefined;
		consent = undefined;
		draft = undefined;
		const source = pending;
		const model = ctx.model;
		const recipient = recipientFor(model);
		const history = evidenceTurns(session);
		const previouslyApproved = new Set<string>();
		for (const entry of session.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== START) continue;
			const start = entry.data as TurnStart;
			if (start.recipient !== recipient) continue;
			if (start.source) previouslyApproved.add(start.turnId);
			for (const id of start.approvedSourceTurns ?? []) previouslyApproved.add(id);
		}
		const newlyApproved = history.filter((id) => !previouslyApproved.has(id));
		preparing = true;
		try {
			const hostname = URL.parse(model.baseUrl)?.hostname;
			const target = `${model.provider}/${model.id}${hostname ? ` (${hostname})` : ""}`;
			const accepted =
				newlyApproved.length > 0
					? await ctx.ui.confirm(
							"Share session history?",
							`This session contains previously attached evidence. Send the conversation${source ? ` and ${source.label}` : ""} to ${target}? Decline to keep the draft, or use /new to start a fresh session.`,
						)
					: !source ||
						(await ctx.ui.confirm(
							"Send selected source?",
							`${source.label} will be sent to ${target} and saved with this session.`,
						));
			if (!accepted) {
				ctx.ui.setEditorText(event.text);
				return { action: "handled" };
			}
		} catch {
			ctx.ui.setEditorText(event.text);
			ctx.ui.notify(CONSENT_REQUIRED, "warning");
			return { action: "handled" };
		} finally {
			preparing = false;
		}
		consent = { recipient, history, newlyApproved, includesNewSource: source !== undefined };
		turnUi = ctx.ui;
		draft = event.text;
		if (!source) return;
		pending = undefined;
		submitted = source;
		return {
			action: "transform",
			text: `${event.text}${SOURCE_MARKER}${JSON.stringify(source)}`,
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
			const turnId =
				running?.turnId ??
				session.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "user")?.id;
			if (turnId) save(END, { turnId, status, answerId });
			if (status === "failed" && draft && !ctx.ui.getEditorText()) {
				ctx.ui.setEditorText(draft);
				pending ??= running?.source ?? submitted;
			}
			ctx.ui.setStatus("openfrost", `Last turn: ${status}`);
		} catch {
			ctx.ui.setStatus("openfrost", "Save failed · reopen after checking storage");
		} finally {
			running = undefined;
			answerId = undefined;
			succeeded = false;
			submitted = undefined;
			draft = undefined;
			consent = undefined;
			turnUi = undefined;
		}
	});
	return (model) => {
		assertLease();
		if (storageFailed) throw new Error("Storage failed. Check disk space and reopen this session.");
		const user = session.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "user");
		if (!user) throw new Error("The user message could not be recorded.");
		const evidence = evidenceTurns(session);
		if (evidence.length > 0) {
			if (!consent || consent.recipient !== recipientFor(model)) throw new Error(CONSENT_REQUIRED);
			const approved = consent.includesNewSource ? [...consent.history, user.id] : consent.history;
			if (evidence.length !== approved.length || evidence.some((id, i) => id !== approved[i])) {
				throw new Error(CONSENT_REQUIRED);
			}
		}
		if (running) return;
		running = {
			turnId: user.id,
			provider: model.provider,
			model: model.id,
			source: submitted,
			recipient: consent?.recipient,
			approvedSourceTurns: consent?.newlyApproved.length ? consent.newlyApproved : undefined,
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
