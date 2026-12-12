import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import {
	projectSessions,
	quit,
	readEntries,
	send,
	sendHeartbeatStream,
	sendStreamResponse,
	startProvider,
	until,
	watch,
	withScenario,
	writeSseChunk,
} from "./openfrost-preview-smoke.mjs";

const [entry, ptyModule] = process.argv.slice(2);
if (!entry || !ptyModule) throw new Error("Pass the installed OpenFrost bundle and the node-pty directory.");
const { spawn } = createRequire(import.meta.url)(resolve(ptyModule));

function hasWriteToolResult(file, path) {
	return readEntries(file).some(
		(entry) =>
			entry.type === "message" &&
			entry.message?.role === "toolResult" &&
			entry.message.toolName === "write" &&
			!entry.message.isError &&
			entry.message.content?.some((part) => part.type === "text" && part.text.includes(`Successfully wrote to ${path}`)),
	);
}

await withScenario("permissions", spawn, entry, async ({ root, home, launch, writeModels, cleanups }) => {
	const project = join(root, "project");
	const outside = join(root, "outside.txt");
	const target = join(project, "notes.txt");
	const crashTarget = join(project, "crash-boundary.txt");
	const crashContent = "CRASH_BOUNDARY_BYTES\n";
	const privateProject = join(root, "private-project");
	const privateHome = join(privateProject, ".openfrost-private");
	mkdirSync(project);
	mkdirSync(privateHome, { recursive: true });
	writeFileSync(outside, "outside\n");
	writeFileSync(target, "before\n");
	const escapedPath = "outside-link.txt";
	const hardlinkPath = "outside-hardlink.txt";
	const danglingPath = "missing-link.txt";
	const missingTarget = join(project, "missing-target.txt");
	if (process.platform !== "win32") {
		symlinkSync(outside, join(project, escapedPath));
		linkSync(outside, join(project, hardlinkPath));
		symlinkSync(missingTarget, join(project, danglingPath));
	}

	const requestUrls = [];
	let crashSecondTurn;
	const provider = await startProvider(async ({ req, res, body, turn, prompt }) => {
		requestUrls.push(req.url);
		const last = body.messages.at(-1);
		const finish = (answer) => sendStreamResponse(res, turn, { delayMs: 150, answer });
		if (last.role === "tool") {
			if (prompt === "crash write") {
				crashSecondTurn = turn;
				sendHeartbeatStream(res, turn);
				return;
			}
			return finish(last.content.includes("Permission denied") ? "ACCESS_DENIED" : "TOOL_FINISHED");
		}
		const tools = body.tools?.map(({ function: tool }) => tool.name).sort() ?? [];
		if (prompt === "chat only") {
			assert.deepEqual(tools, []);
			return finish("CHAT_ONLY");
		}
		const cases = {
			"read notes": ["read", { path: "notes.txt" }],
			"write notes": ["write", { path: "notes.txt", content: "after\n" }],
			"edit notes": ["edit", { path: "notes.txt", edits: [{ oldText: "after", newText: "edited" }] }],
			"create file": ["write", { path: "nested/new.txt", content: "new\n" }],
			"write outside": ["write", { path: "../outside.txt", content: "escaped\n" }],
			"write through link": ["write", { path: escapedPath, content: "escaped\n" }],
			"write through hardlink": ["write", { path: hardlinkPath, content: "escaped\n" }],
			"write through dangling link": ["write", { path: danglingPath, content: "unexpected\n" }],
			"read private data": ["read", { path: ".openfrost-private/models.json" }],
			"crash write": ["write", { path: "crash-boundary.txt", content: crashContent }],
		};
		const [name, input] = cases[prompt];
		if (name === "write" && !tools.includes("write")) {
			assert.deepEqual(tools, ["read"]);
			return finish("WRITE_UNAVAILABLE");
		}
		assert.deepEqual(tools, prompt === "read notes" ? ["read"] : ["edit", "read", "write"]);
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		writeSseChunk(res, turn, {
			role: "assistant",
			tool_calls: [{
				index: 0,
				id: `call_${turn}`,
				type: "function",
				function: { name, arguments: JSON.stringify(input) },
			}],
		});
		writeSseChunk(res, turn, {}, "tool_calls");
		res.end("data: [DONE]\n\n");
	});
	cleanups.push(provider.close);
	writeModels(provider.modelsConfig);
	writeModels(provider.modelsConfig, privateHome);

	const state = launch("permission picker", project);
	await watch(state, "OpenFrost ready");

	async function cancelPicker(terminal = state, label = "Composer regains focus") {
		const offset = terminal.raw.length;
		terminal.pty.write("\x1b");
		await until(
			() => /Ask Frost|Message Frost/.test(stripVTControlCharacters(terminal.raw.slice(offset))),
			label,
			terminal,
		);
	}

	async function ask(prompt, answer, terminal = state) {
		const offset = terminal.raw.length;
		const requestNumber = provider.requests.length + (answer === "CHAT_ONLY" || answer === "WRITE_UNAVAILABLE" ? 1 : 2);
		await send(terminal, prompt);
		await until(() => {
			const text = stripVTControlCharacters(terminal.raw.slice(offset));
			const stream = text.indexOf(`STREAM_${requestNumber} `);
			const reply = stream < 0 ? -1 : text.indexOf(answer, stream);
			return reply >= 0 && text.indexOf("Last turn: saved", reply) >= 0;
		}, `Saved reply for ${prompt}`, terminal);
		provider.assertNoErrors();
	}

	async function choose(current, keys, selected, terminal = state) {
		const offset = terminal.raw.length;
		await send(terminal, "/permissions");
		await until(
			() => new RegExp(`→ ${current} +✓`).test(stripVTControlCharacters(terminal.raw.slice(offset))),
			"Current permission shown",
			terminal,
		);
		const selectOffset = terminal.raw.length;
		terminal.pty.write(`${keys}\r`);
		await until(() => {
			const text = stripVTControlCharacters(terminal.raw.slice(selectOffset));
			return text.includes(`Permissions: ${selected}`) && /Ask Frost|Message Frost/.test(text);
		}, "Permission changed", terminal);
	}

	await send(state, "/permissions");
	await until(() => /Choose permissions|This command is unavailable/.test(state.raw), "Permission command handled", state);
	assert(state.raw.includes("Choose permissions"), "Preview has no permission picker");
	assert.match(stripVTControlCharacters(state.raw), /→ Chat only +✓/);
	assert(state.raw.includes("Read only"));
	assert(state.raw.includes("Workspace write"));
	await cancelPicker(state);
	assert.equal(provider.requests.length, 0, "Opening and canceling the picker is local");

	const rejectedOffset = state.raw.length;
	await send(state, "/permission");
	await until(
		() => stripVTControlCharacters(state.raw.slice(rejectedOffset)).includes("This command is unavailable"),
		"Singular /permission rejected",
		state,
	);
	assert.equal(provider.requests.length, 0, "Singular /permission must not be sent as a model prompt");

	await ask("chat only", "CHAT_ONLY");
	await choose("Chat only", "\x1b[B", "Read only");
	await ask("read notes", "TOOL_FINISHED");
	assert(provider.requests.at(-1).messages.at(-1).content.includes("before"));
	await ask("write notes", "WRITE_UNAVAILABLE");
	assert.equal(readFileSync(target, "utf8"), "before\n");

	await choose("Read only", "\x1b[B", "Workspace write");
	await ask("write notes", "TOOL_FINISHED");
	assert.equal(readFileSync(target, "utf8"), "after\n");
	await ask("edit notes", "TOOL_FINISHED");
	assert.equal(readFileSync(target, "utf8"), "edited\n");
	await ask("create file", "TOOL_FINISHED");
	assert.equal(readFileSync(join(project, "nested", "new.txt"), "utf8"), "new\n");
	await ask("write outside", "ACCESS_DENIED");
	if (existsSync(join(project, escapedPath))) await ask("write through link", "ACCESS_DENIED");
	if (existsSync(join(project, hardlinkPath))) await ask("write through hardlink", "ACCESS_DENIED");
	if (process.platform !== "win32") await ask("write through dangling link", "ACCESS_DENIED");
	assert.equal(readFileSync(outside, "utf8"), "outside\n");
	assert(!existsSync(missingTarget), "A denied link write must leave the target missing");

	await choose("Workspace write", "\x1b[A\x1b[A", "Chat only");
	await ask("chat only", "CHAT_ONLY");
	const [session] = projectSessions(home, project);
	const { id } = JSON.parse(readFileSync(session, "utf8").split("\n", 1)[0]);
	await quit(state);

	const resumed = launch("resumed permissions", project, ["--session", id]);
	await watch(resumed, "Last turn: saved");
	await send(resumed, "/permissions");
	await until(() => /→ Chat only +✓/.test(stripVTControlCharacters(resumed.raw)), "Restored permission", resumed);
	await cancelPicker(resumed, "Resumed composer regains focus");
	await ask("chat only", "CHAT_ONLY", resumed);
	await quit(resumed);

	const switched = launch("fresh provider consent", project, ["--session", id, "--model", "other/fixture-model"]);
	await watch(switched, "Last turn: saved");
	const beforeDecline = provider.requests.length;
	await send(switched, "chat only");
	await watch(switched, "Share session history?");
	assert(stripVTControlCharacters(switched.raw).includes("file tool history"));
	const declineOffset = switched.raw.length;
	switched.pty.write("\x1b");
	await until(
		() => stripVTControlCharacters(switched.raw.slice(declineOffset)).includes("chat only"),
		"Declined consent restores draft",
		switched,
	);
	await delay(100);
	assert.equal(provider.requests.length, beforeDecline, "Declining fresh-provider consent sends zero requests");

	const retryOffset = switched.raw.length;
	switched.pty.write("\r");
	await until(
		() => stripVTControlCharacters(switched.raw.slice(retryOffset)).includes("Share session history?"),
		"Resubmitted draft prompts for consent",
		switched,
	);
	const approveOffset = switched.raw.length;
	switched.pty.write("\r");
	await until(() => {
		const text = stripVTControlCharacters(switched.raw.slice(approveOffset));
		return text.includes("CHAT_ONLY") && text.indexOf("Last turn: saved", text.indexOf("CHAT_ONLY")) >= 0;
	}, "Approved fresh-provider reply saved", switched);
	provider.assertNoErrors();
	assert.equal(provider.requests.length, beforeDecline + 1, "Approving fresh-provider consent sends one request");
	assert.equal(requestUrls.at(-1), "/other/chat/completions");
	const toolHistory = provider.requests
		.at(-1)
		.messages.filter((message) => message.role === "tool")
		.map((message) => message.content);
	assert(toolHistory.some((content) => content.includes("before")), "Fresh-provider history includes read tool result");
	assert(
		toolHistory.some((content) => content.includes("Successfully wrote to notes.txt")),
		"Fresh-provider history includes write tool result",
	);
	assert(
		toolHistory.some((content) => content.includes("Successfully replaced")),
		"Fresh-provider history includes edit tool result",
	);
	await quit(switched);

	const priorSessions = new Set(projectSessions(home, project));
	const crash = launch("tool crash", project);
	await watch(crash, "OpenFrost ready");
	await choose("Chat only", "\x1b[B\x1b[B", "Workspace write", crash);
	await send(crash, "crash write");
	let crashSessionFile;
	await until(() => {
		crashSessionFile = projectSessions(home, project).find((file) => !priorSessions.has(file));
		return (
			crashSecondTurn !== undefined &&
			stripVTControlCharacters(crash.raw).includes(`STREAM_${crashSecondTurn}`) &&
			existsSync(crashTarget) &&
			readFileSync(crashTarget, "utf8") === crashContent &&
			hasWriteToolResult(crashSessionFile, "crash-boundary.txt")
		);
	}, "Tool write and durable toolResult persisted while second request held", crash);
	provider.assertNoErrors();
	const busyOffset = crash.raw.length;
	await send(crash, "/permissions");
	await until(
		() => stripVTControlCharacters(crash.raw.slice(busyOffset)).includes("Wait for the current turn to settle"),
		"Permission change blocked during active turn",
		crash,
	);
	const crashHeader = JSON.parse(readFileSync(crashSessionFile, "utf8").split("\n", 1)[0]);
	process.kill(crash.pty.pid, "SIGKILL");
	await until(() => crash.exit !== undefined, "Preview killed during held tool-result request", crash);
	assert(!readEntries(crashSessionFile).some((entry) => entry.customType === "openfrost.turn-end.v1"));
	await delay(10500);

	const requestsBeforeReopen = provider.requests.length;
	const reopened = launch("crash reopened", project, ["--session", crashHeader.id]);
	await watch(reopened, "Last turn: interrupted");
	assert.equal(readFileSync(crashTarget, "utf8"), crashContent);
	assert(hasWriteToolResult(crashSessionFile, "crash-boundary.txt"));
	assert.equal(provider.requests.length, requestsBeforeReopen, "Reopen must send zero requests");
	await quit(reopened);
	assert.equal(provider.requests.length, requestsBeforeReopen, "Quitting reopened interrupted session sends zero requests");

	const priv = launch("private data path", privateProject, [], undefined, { homeDir: privateHome });
	await watch(priv, "OpenFrost ready");
	await choose("Chat only", "\x1b[B\x1b[B", "Workspace write", priv);
	await ask("read private data", "ACCESS_DENIED", priv);
	assert(
		!provider.requests
			.at(-1)
			.messages.some((message) => typeof message.content === "string" && message.content.includes(provider.fixtureProvider.apiKey)),
	);
	await quit(priv);
});

console.log("Packaged preview permissions passed.");

// On Windows, native ConPTY handles may outlive an observed exit after SIGKILL.
if (process.platform === "win32") process.stdout.write("", () => process.exit(0));
