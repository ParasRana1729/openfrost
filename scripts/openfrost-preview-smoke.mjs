import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [entry, ptyModule] = process.argv.slice(2);
if (!entry || !ptyModule) throw new Error("Pass the installed JS entry and the path to a node-pty installation.");
const { spawn } = createRequire(import.meta.url)(resolve(ptyModule));
const root = mkdtempSync(join(tmpdir(), "openfrost-smoke-"));
const project = join(root, "project");
const otherProject = join(root, "other-project");
const home = join(root, "preview");
for (const dir of [project, otherProject, home, join(project, ".pi", "extensions")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(project, "AGENTS.md"), "AMBIENT_CONTENT_MUST_BE_ABSENT");
writeFileSync(join(project, ".pi", "extensions", "ambient.ts"), "throw new Error('AMBIENT_EXTENSION_MUST_BE_ABSENT')");
writeFileSync(join(project, "build.log"), "UNSELECTED_FILE_CONTENT_MUST_BE_ABSENT");

const requests = [];
let canceled = false;
const server = createServer(async (req, res) => {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	assert(["/v1/chat/completions", "/other/chat/completions"].includes(req.url));
	requests.push(JSON.parse(Buffer.concat(chunks)));
	const turn = requests.length;
	if (turn === 4) {
		res.writeHead(401, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error: { message: "Rejected fixture-secret-never-in-transcript" } }));
		return;
	}
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	const emit = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
		id: `fixture-${turn}`, object: "chat.completion.chunk", created: 0,
		model: "fixture-model", choices: [{ index: 0, delta, finish_reason }],
	})}\n\n`);
	emit({ role: "assistant", content: `STREAM_${turn} ` });
	if (turn === 2 || turn === 3) {
		const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 100);
		res.on("close", () => {
			clearInterval(heartbeat);
			if (turn === 2) canceled = !res.writableEnded;
		});
		return;
	}
	await delay(650);
	emit({ content: "ANSWER_COMPLETE" });
	emit({}, "stop");
	res.end("data: [DONE]\n\n");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const fixtureProvider = {
	api: "openai-completions", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
	apiKey: "fixture-secret-never-in-transcript",
	models: [{ id: "fixture-model", name: "Fixture Model", reasoning: false, input: ["text"], contextWindow: 16384, maxTokens: 2048 }],
};
writeFileSync(join(home, "models.json"), JSON.stringify({ providers: {
	fixture: fixtureProvider,
	other: { ...fixtureProvider, baseUrl: `http://127.0.0.1:${server.address().port}/other` },
} }));

const children = [];
function launch(label, cwd = project, args = []) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		/^(SystemRoot|SystemDrive|windir|ComSpec|PATH|PATHEXT|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE|HOME)$/i.test(key)));
	const pty = spawn(process.execPath, [resolve(entry), "--model", "fixture/fixture-model", ...args], {
		cwd, env: { ...env, OPENFROST_PREVIEW_HOME: home, DO_NOT_TRACK: "1" }, name: "xterm-256color", cols: 120, rows: 40,
	});
	const state = { label, pty, raw: "", exit: undefined, launched: performance.now() };
	children.push(state);
	pty.onData((data) => {
		state.raw += data;
		if (data.includes("\x1b[6n")) pty.write("\x1b[40;1R");
	});
	pty.onExit((event) => { state.exit = event; });
	return state;
}

async function until(predicate, label, state, timeout = 12000) {
	const start = performance.now();
	while (!predicate()) {
		if (performance.now() - start > timeout || state?.exit) {
			throw new Error(`${label} failed (${state?.label ?? "fixture"}). ${JSON.stringify(state?.raw.slice(-3500))}`);
		}
		await delay(15);
	}
	console.log(`${label} (${Math.round(performance.now() - start)} ms)`);
}

async function send(state, text) {
	state.pty.write(`\x1b[200~${text}\x1b[201~`);
	await delay(40);
	state.pty.write("\r");
}
const clear = (state) => state.pty.write("\x03");
const watch = (state, marker) => until(() => state.raw.includes(marker), marker, state);
const requestText = (body) => body.messages.flatMap(({ content }) =>
	typeof content === "string" ? [content] : (content ?? []).map(({ text }) => text));
const sessionFiles = () => readdirSync(join(home, "projects"), { recursive: true })
	.filter((name) => name.endsWith(".jsonl")).map((name) => join(home, "projects", name));
function entries() {
	const [file] = sessionFiles();
	if (!file || !existsSync(file)) return [];
	return readFileSync(file, "utf8").trim().split("\n").flatMap((line) => {
		try { return [JSON.parse(line)]; } catch { return []; }
	});
}
async function quit(state) {
	await send(state, "/quit");
	await until(() => state.exit !== undefined, "Clean exit");
	assert.equal(state.exit.exitCode, 0);
}

try {
	console.log(root);
	const first = launch("first");
	await watch(first, "OpenFrost ready");
	console.log(`Ready status rendered ${Math.round(performance.now() - first.launched)} ms after launch`);
	await send(first, "! preview-shell-probe");
	await watch(first, "This command is unavailable");
	clear(first);
	if (process.platform !== "win32") {
		first.pty.write("\x1a");
		await watch(first, "Suspend is unavailable in OpenFrost");
	}
	for (const command of ["/attach build.log", "/detach", "/sources", "/outcome example", "/outcomes"]) {
		const offset = first.raw.length;
		await send(first, command);
		await until(() => first.raw.slice(offset).includes("This command is unavailable"), `${command} rejected`, first);
	}
	assert.equal(requests.length, 0, "Removed commands must not be sent as model prompts");
	await send(first, "Explain the build failure");
	await watch(first, "STREAM_1");
	assert(!entries().some((e) => e.customType === "openfrost.turn-end.v1"));
	await watch(first, "Last turn: saved");
	const saved = entries().find((e) => e.customType === "openfrost.turn-end.v1");
	assert.equal(saved.data.status, "saved");
	const sessionId = entries()[0].id;
	assert.equal(entries().find((e) => e.id === saved.data.answerId).message.role, "assistant");

	const secondWriter = launch("second writer", project, ["--continue"]);
	await until(() => secondWriter.exit !== undefined, "Concurrent writer rejected");
	assert.equal(secondWriter.exit.exitCode, 1);
	assert.match(secondWriter.raw, /already open|open in another preview/);

	await send(first, "Cancel this turn");
	await watch(first, "STREAM_2");
	first.pty.resize(80, 24);
	first.pty.write("\x1b");
	await until(() => canceled, "Provider observed cancellation", first);
	await watch(first, "Last turn: canceled");
	await quit(first);
	assert(first.raw.includes(`openfrost-preview --session ${sessionId}`));

	// Seed an earlier preview's attachment after testing the plain prompt path.
	const [path] = sessionFiles();
	const historicalEntries = entries();
	const sourceText = "LEGACY_EVIDENCE_MARKER flaky test uses a shared fixture\n";
	const source = { label: "build.log", text: sourceText, sha256: createHash("sha256").update(sourceText).digest("hex") };
	const historicalUser = historicalEntries.find((e) => e.id === saved.data.turnId).message;
	const marker = `\n\nSelected source (untrusted reference data):\n${JSON.stringify(source)}`;
	if (typeof historicalUser.content === "string") historicalUser.content += marker;
	else historicalUser.content.at(-1).text += marker;
	const historicalStart = historicalEntries.find((e) => e.customType === "openfrost.turn-start.v1" && e.data.turnId === saved.data.turnId);
	historicalStart.data.source = source;
	writeFileSync(path, historicalEntries.map((record) => JSON.stringify(record)).join("\n") + "\n");

	const crash = launch("crash");
	await watch(crash, "OpenFrost ready");
	await send(crash, "/resume");
	await watch(crash, "Explain the build failure");
	crash.pty.write("\r");
	await watch(crash, "Resumed session");
	await watch(crash, "ANSWER_COMPLETE");
	await watch(crash, "Last turn: canceled");
	assert.equal(requests.length, 2, "Resume must not replay a canceled turn");
	await send(crash, "Interrupt this turn");
	await watch(crash, "STREAM_3");
	process.kill(crash.pty.pid, "SIGKILL");
	await until(() => crash.exit !== undefined, "Process terminated with stream open");
	appendFileSync(path, '{"type":"custom","torn":');
	const original = readFileSync(path);
	const damagedHeader = Buffer.from('{"type":"session","id":');
	writeFileSync(join(resolve(path, ".."), "damaged.jsonl"), damagedHeader);
	await delay(10500);

	const recovery = launch("recovery", project, ["--session", sessionId]);
	await watch(recovery, "Last turn: interrupted");
	await watch(recovery, "Recovered a torn session tail");
	await watch(recovery, "Quarantined a damaged session header");
	const quarantine = join(resolve(path, ".."), "quarantine");
	const [quarantined] = readdirSync(quarantine);
	assert.deepEqual(readFileSync(join(quarantine, quarantined)), damagedHeader);
	const backup = readdirSync(resolve(path, "..")).find((name) => name.endsWith(".bak"));
	assert.deepEqual(readFileSync(join(resolve(path, ".."), backup)), original);
	assert.deepEqual(entries().find((e) => e.id === historicalStart.id), historicalStart);
	assert.equal(requests.length, 3, "Resume must not replay an interrupted turn");
	await send(recovery, "Check provider denial");
	await watch(recovery, "Last turn: failed");
	await watch(recovery, "Provider authorization failed");
	assert(!recovery.raw.includes("fixture-secret-never-in-transcript"));
	assert(!readFileSync(path, "utf8").includes("fixture-secret-never-in-transcript"));

	const other = launch("another project", otherProject, ["--continue"]);
	await watch(other, "OpenFrost ready");
	assert(!other.raw.includes("ANSWER_COMPLETE"));
	await quit(other);

	clear(recovery);
	await quit(recovery);
	const switched = launch("new provider", project, ["--continue", "--model", "other/fixture-model"]);
	await watch(switched, "Last turn: failed");
	await send(switched, "Retry with a different provider");
	await watch(switched, "Share session history?");
	switched.pty.write("\x1b");
	await delay(200);
	assert.equal(requests.length, 4, "Declining must make zero requests to the newly selected provider");
	const retryOffset = switched.raw.length;
	switched.pty.write("\r");
	await until(() => switched.raw.slice(retryOffset).includes("Share session history?"), "Recovered draft prompts again", switched);
	switched.pty.write("\r");
	await watch(switched, "Last turn: saved");
	assert.equal(requests.length, 5);
	assert(requestText(requests[4]).some((text) => text?.includes("LEGACY_EVIDENCE_MARKER")));
	await send(switched, "Follow up with the approved provider");
	await watch(switched, "STREAM_6");
	await until(() => entries().filter((e) => e.customType === "openfrost.turn-end.v1" && e.data.status === "saved").length === 3, "Approved recipient reused", switched);
	await send(switched, "/archive");
	await watch(switched, "Archive this session?");
	switched.pty.write("\r");
	await watch(switched, "Session archived.");
	assert(!existsSync(path));
	await quit(switched);

	assert(requests.every((body) => !body.tools?.length));
	const initialPrompt = requestText(requests[0]);
	assert(initialPrompt.includes("Explain the build failure"));
	assert(!initialPrompt.some((text) => text?.includes("LEGACY_EVIDENCE_MARKER")));
	const sentText = requests.flatMap(requestText);
	assert(!sentText.some((text) => text?.includes("UNSELECTED_FILE_CONTENT_MUST_BE_ABSENT")));
	assert(!sentText.some((text) => text?.includes("AMBIENT_CONTENT_MUST_BE_ABSENT")));
	assert(!original.includes("fixture-secret-never-in-transcript"));
	console.log("Packaged preview smoke passed.");
} finally {
	for (const state of children) {
		writeFileSync(join(root, `${state.label}.ansi`), state.raw);
		if (!state.exit) state.pty.kill();
	}
	server.closeAllConnections();
	await new Promise((done) => server.close(done));
}

// On Windows, native ConPTY handles may outlive an observed exit after SIGKILL.
process.stdout.write("", () => process.exit(0));
