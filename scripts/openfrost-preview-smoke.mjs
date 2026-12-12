import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";

const SCENARIOS = [
	"core",
	"core-no-learning",
	"recall",
	"skills",
	"reuse",
	"trials",
	"verify-outcome",
	"recovery",
	"recovery-no-learning",
];
const USAGE =
	`Usage: node scripts/openfrost-preview-smoke.mjs <installed-openfrost-bundle-js> <node-pty-module-dir> [prior-openfrost-bundle-js] [--scenario <${SCENARIOS.join("|")}|all>]`;
const ENV_ALLOWLIST =
	/^(SystemRoot|SystemDrive|windir|ComSpec|PATH|PATHEXT|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE|HOME)$/i;
const SECRET = "fixture-secret-never-in-transcript";

export function stripAnsi(text) {
	// ConPTY encodes blank gaps with Erase Character. Node leaves the final X in the text.
	return stripVTControlCharacters(text.replace(/\x1b\[\d*X/g, " "));
}

const compactText = (text) => stripAnsi(text).replace(/\r?\n\s*/g, "");
const spacedText = (text) => stripAnsi(text).replace(/\s+/g, " ");
const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const projectIdFor = (dir) => sha256Hex(realpathSync(dir));

export function parseCli(argv) {
	const parsed = parseArgs({
		args: argv,
		options: {
			help: { type: "boolean", short: "h" },
			scenario: { type: "string", multiple: true },
		},
		allowPositionals: true,
	});
	if (parsed.values.help) {
		console.log(USAGE);
		process.exit(0);
	}
	const [entry, ptyModule, priorEntry, extra] = parsed.positionals;
	if (!entry || !ptyModule || extra) {
		throw new Error(`Pass the installed JS entry and the path to a node-pty installation.\n${USAGE}`);
	}
	const selected = new Set();
	if (!parsed.values.scenario?.length) {
		for (const name of SCENARIOS) selected.add(name);
	} else {
		for (const raw of parsed.values.scenario) {
			const parts = raw.split(",").map((part) => part.trim());
			if (parts.some((part) => !part)) {
				throw new Error(`Invalid --scenario value ${JSON.stringify(raw)}.\n${USAGE}`);
			}
			for (const part of parts) {
				if (part === "all") {
					for (const name of SCENARIOS) selected.add(name);
				} else if (SCENARIOS.includes(part)) {
					selected.add(part);
				} else {
					throw new Error(`Unknown scenario ${JSON.stringify(part)}. Expected ${SCENARIOS.join(", ")}, or all.\n${USAGE}`);
				}
			}
		}
	}
	return {
		entry,
		ptyModule,
		priorEntry,
		scenarios: SCENARIOS.filter((name) => selected.has(name)),
	};
}

export function requestText(body) {
	return body.messages.flatMap(({ content }) =>
		typeof content === "string" ? [content] : (content ?? []).map(({ text }) => text),
	);
}

function lastUserPrompt(body) {
	const user = body.messages?.findLast((message) => message.role === "user");
	if (!user) return "";
	if (typeof user.content === "string") return user.content;
	return (user.content ?? []).map((part) => part.text ?? "").join("\n");
}

export function projectSessions(homeDir, dir) {
	const dirPath = join(homeDir, "projects", projectIdFor(dir));
	if (!existsSync(dirPath)) return [];
	return readdirSync(dirPath)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => join(dirPath, name));
}

export function readEntries(file) {
	if (!file || !existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.flatMap((line) => {
			try {
				return [JSON.parse(line)];
			} catch {
				return [];
			}
		});
}

function assertContainsAll(haystack, needles, label) {
	for (const needle of needles) assert(haystack.includes(needle), `${label}: missing ${JSON.stringify(needle)}`);
}

function assertExcludesAll(haystack, needles, label) {
	for (const needle of needles) assert(!haystack.includes(needle), `${label}: unexpected ${JSON.stringify(needle)}`);
}

export async function until(predicate, label, state, timeout = 12000) {
	const start = performance.now();
	while (!predicate()) {
		if (performance.now() - start > timeout || state?.exit) {
			throw new Error(`${label} failed (${state?.label ?? "fixture"}). ${JSON.stringify(state?.raw.slice(-3500))}`);
		}
		await delay(15);
	}
	console.log(`${label} (${Math.round(performance.now() - start)} ms)`);
}

export async function send(state, text) {
	state.pty.write(`\x1b[200~${text}\x1b[201~`);
	await delay(40);
	state.pty.write("\r");
}

const clear = (state) => state.pty.write("\x03");
export const watch = (state, marker, timeout) => until(() => state.raw.includes(marker), marker, state, timeout);

function waitForSavedReply(state, offset, requestNumber, label) {
	// A repaint can show the previous turn's saved status while the new prompt is still in the editor.
	return until(() => {
		const stream = state.raw.indexOf(`STREAM_${requestNumber} `, offset);
		return stream >= 0 && state.raw.includes("Last turn: saved", stream);
	}, label, state);
}

export async function quit(state) {
	await send(state, "/quit");
	await until(() => state.exit !== undefined, "Clean exit", state);
	assert.equal(state.exit.exitCode, 0);
}

export function writeSseChunk(res, turn, delta, finish_reason = null) {
	res.write(
		`data: ${JSON.stringify({
			id: `fixture-${turn}`,
			object: "chat.completion.chunk",
			created: 0,
			model: "fixture-model",
			choices: [{ index: 0, delta, finish_reason }],
		})}\n\n`,
	);
}

export async function sendStreamResponse(res, turn, { delayMs = 650, answer = "ANSWER_COMPLETE" } = {}) {
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	writeSseChunk(res, turn, { role: "assistant", content: `STREAM_${turn} ` });
	await delay(delayMs);
	if (res.destroyed || res.writableEnded) return;
	writeSseChunk(res, turn, { content: answer });
	writeSseChunk(res, turn, {}, "stop");
	res.end("data: [DONE]\n\n");
}

export function sendHeartbeatStream(res, turn, onClose) {
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	writeSseChunk(res, turn, { role: "assistant", content: `STREAM_${turn} ` });
	const heartbeat = setInterval(() => {
		if (!res.destroyed && !res.writableEnded) res.write(": heartbeat\n\n");
	}, 100);
	res.on("close", () => {
		clearInterval(heartbeat);
		onClose?.(res);
	});
}

function sendUnauthorized(res, message) {
	res.writeHead(401, { "Content-Type": "application/json" });
	res.end(JSON.stringify({ error: { message } }));
}

function stallHeaders(res, onClose) {
	// Intentionally withhold status/headers until the client times out or closes.
	res.on("close", () => onClose?.(res));
}

const PROBE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function requestPathname(rawUrl) {
	if (!rawUrl || rawUrl === "*") return rawUrl ?? "";
	try {
		return new URL(rawUrl, "http://127.0.0.1").pathname;
	} catch {
		return rawUrl;
	}
}

export function isUnrelatedLoopbackProbe(req, rawBody) {
	if (!PROBE_METHODS.has(req.method ?? "")) return false;
	if (rawBody.length > 0) return false;
	if (requestPathname(req.url) !== "/") return false;
	const headers = req.headers ?? {};
	if (headers["transfer-encoding"] || (headers["content-length"] !== undefined && headers["content-length"] !== "0")) {
		return false;
	}
	if (headers.authorization || headers["x-api-key"] || headers["api-key"]) return false;
	if (Object.keys(headers).some((name) => name.toLowerCase().startsWith("x-stainless-"))) return false;
	const userAgent = typeof headers["user-agent"] === "string" ? headers["user-agent"] : "";
	if (/openai|openfrost|\bpi\//i.test(userAgent)) return false;
	return true;
}

export async function startProvider(handleRequest) {
	const requests = [];
	const openSockets = new Set();
	let serverError;
	const server = createServer(async (req, res) => {
		const socket = req.socket;
		if (!openSockets.has(socket)) {
			openSockets.add(socket);
			socket.once("close", () => openSockets.delete(socket));
		}
		try {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const rawBody = Buffer.concat(chunks);
			if (isUnrelatedLoopbackProbe(req, rawBody)) {
				res.writeHead(404, { "Content-Type": "text/plain", Connection: "close" });
				res.end();
				return;
			}
			assert(["/v1/chat/completions", "/other/chat/completions"].includes(req.url), `Unexpected URL: ${req.url}`);
			assert.equal(req.method, "POST", `Unexpected method: ${req.method} ${req.url}`);
			const body = JSON.parse(rawBody);
			requests.push(body);
			await handleRequest({ req, res, body, turn: requests.length, prompt: lastUserPrompt(body) });
		} catch (error) {
			serverError ??= error;
			if (!res.destroyed) res.destroy(error instanceof Error ? error : undefined);
		}
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const port = server.address().port;
	const fixtureProvider = {
		api: "openai-completions",
		baseUrl: `http://127.0.0.1:${port}/v1`,
		apiKey: SECRET,
		models: [
			{
				id: "fixture-model",
				name: "Fixture Model",
				reasoning: false,
				input: ["text"],
				contextWindow: 16384,
				maxTokens: 2048,
			},
		],
	};
	return {
		requests,
		fixtureProvider,
		modelsConfig: {
			providers: {
				fixture: fixtureProvider,
				other: { ...fixtureProvider, baseUrl: `http://127.0.0.1:${port}/other` },
			},
		},
		assertNoErrors: () => {
			if (serverError) throw serverError;
		},
		close: async () => {
			for (const socket of openSockets) socket.destroy();
			server.closeAllConnections();
			await new Promise((done) => server.close(done));
		},
	};
}

function canEnforceReadonlyDir(dir) {
	if (process.platform === "win32") return false;
	if (typeof process.getuid === "function" && process.getuid() === 0) return false;
	const probe = join(dir, ".eacces-probe");
	try {
		mkdirSync(probe);
		rmSync(probe, { recursive: true, force: true });
		return false;
	} catch (error) {
		return error?.code === "EACCES" || error?.code === "EPERM";
	}
}

export async function withScenario(name, spawnPty, entry, run) {
	console.log(`\n=== Scenario: ${name} ===`);
	const root = mkdtempSync(join(tmpdir(), `openfrost-smoke-${name}-`));
	const home = join(root, "preview");
	mkdirSync(home, { recursive: true });
	const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => ENV_ALLOWLIST.test(key)));
	const children = [];
	const protectedDirs = [];
	const cleanups = [];

	function launch(
		label,
		cwd,
		args = [],
		bundle = entry,
		{ model = "fixture/fixture-model", homeDir = home, nodeArgs = [], env = {} } = {},
	) {
		const modeArgs = name.endsWith("-no-learning") ? ["--no-learning"] : [];
		const ptyArgs = [...nodeArgs, resolve(bundle), ...modeArgs, ...(model ? ["--model", model] : []), ...args];
		const pty = spawnPty(process.execPath, ptyArgs, {
			cwd,
			env: { ...baseEnv, OPENFROST_PREVIEW_HOME: homeDir, DO_NOT_TRACK: "1", ...env },
			name: "xterm-256color",
			cols: 120,
			rows: 40,
		});
		const state = { label, pty, raw: "", exit: undefined, launched: performance.now() };
		children.push(state);
		pty.onData((data) => {
			state.raw += data;
			if (data.includes("\x1b[6n")) pty.write("\x1b[40;1R");
		});
		pty.onExit((event) => {
			state.exit = event;
		});
		return state;
	}

	function writeModels(modelsConfig, homeDir = home) {
		writeFileSync(join(homeDir, "models.json"), JSON.stringify(modelsConfig));
	}

	let passed = false;
	try {
		await run({ root, home, launch, writeModels, protectedDirs, cleanups });
		passed = true;
	} finally {
		for (const state of children) {
			if (!state.exit) state.pty.kill();
		}
		await Promise.race([
			Promise.all(
				children.map(
					(state) =>
						new Promise((done) => {
							if (state.exit) return done();
							state.pty.onExit(() => done());
						}),
				),
			),
			delay(2000),
		]);
		for (const cleanup of cleanups.reverse()) {
			await cleanup();
		}
		for (const dir of protectedDirs) {
			try {
				chmodSync(dir, 0o700);
			} catch {
				// Best-effort permission restore before recursive removal.
			}
		}
		if (passed) {
			rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		} else {
			for (const [index, state] of children.entries()) {
				writeFileSync(join(root, `terminal-${index + 1}.ansi`), state.raw);
			}
			console.error(`Saved ${name} scenario evidence in ${root}`);
		}
	}
}

async function openThemePicker(state, current) {
	const offset = state.raw.length;
	await send(state, "/theme");
	await until(
		() => stripAnsi(state.raw.slice(offset)).includes("Esc Cancel"),
		"Theme picker rendered",
		state,
	);
	const picker = stripAnsi(state.raw.slice(offset));
	assertContainsAll(picker, ["Choose a theme", "Trail", "Fir", "Hearth", "↑↓ Move", "Enter Select"], "Theme picker");
	assert(!picker.includes("(current)"));
	assert.match(picker, new RegExp(`→ ${current} +✓`));
}

async function previewNextTheme(state, current, label, marker) {
	const offset = state.raw.length;
	state.pty.write("\x1b[B");
	await until(() => {
		const output = stripAnsi(state.raw.slice(offset));
		return output.includes(`→ ${label}`) && output.includes(marker) && new RegExp(`${current} +✓`).test(output);
	}, `Preview ${label}`, state);
}

async function runCoreScenario(spawnPty, entry, scenario) {
	await withScenario(scenario, spawnPty, entry, async ({ root, home, launch, writeModels, cleanups }) => {
		const project = join(root, "project");
		const otherProject = join(root, "other-project");
		for (const dir of [project, otherProject, join(project, ".pi", "extensions")]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(project, "AGENTS.md"), "AMBIENT_CONTENT_MUST_BE_ABSENT");
		writeFileSync(join(project, ".pi", "extensions", "ambient.ts"), "throw new Error('AMBIENT_EXTENSION_MUST_BE_ABSENT')");
		writeFileSync(join(project, "build.log"), "UNSELECTED_FILE_CONTENT_MUST_BE_ABSENT");

		let canceled = false;
		const provider = await startProvider(async ({ res, turn, prompt }) => {
			const text = prompt.trim();
			if (text === "Check provider denial") {
				sendUnauthorized(res, `Rejected ${SECRET}`);
				return;
			}
			if (text === "Cancel this turn") {
				sendHeartbeatStream(res, turn, () => {
					canceled = !res.writableEnded;
				});
				return;
			}
			if (text === "Interrupt this turn") {
				sendHeartbeatStream(res, turn);
				return;
			}
			await sendStreamResponse(res, turn);
		});
		cleanups.push(provider.close);
		writeModels(provider.modelsConfig);
		const { requests } = provider;

		const sessionFiles = () =>
			readdirSync(join(home, "projects"), { recursive: true })
				.filter((name) => name.endsWith(".jsonl"))
				.map((name) => join(home, "projects", name));
		const entries = () => readEntries(sessionFiles()[0]);

		const first = launch("first", project);
		await watch(first, "OpenFrost ready");
		if (scenario.endsWith("-no-learning")) await watch(first, "Learning disabled");
		console.log(`Ready status rendered ${Math.round(performance.now() - first.launched)} ms after launch`);
		const themePath = join(home, "theme");
		await openThemePicker(first, "Trail");
		await previewNextTheme(first, "Trail", "Fir", "●·●·●·●");
		assert(!existsSync(themePath), "Preview must not save Fir");
		const cancelOffset = first.raw.length;
		first.pty.write("\x1b");
		await until(() => first.raw.includes("Message Frost…", cancelOffset), "Escape restored Trail", first);
		assert(!existsSync(themePath), "Cancel must leave the default theme unset");
		await openThemePicker(first, "Trail");
		await previewNextTheme(first, "Trail", "Fir", "●·●·●·●");
		first.pty.write("\r");
		await until(() => existsSync(themePath) && readFileSync(themePath, "utf8").trim() === "openfrost-fir", "Fir saved", first);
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
			await until(
				() => first.raw.slice(offset).includes("This command is unavailable"),
				`${command} rejected`,
				first,
			);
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
		await until(() => secondWriter.exit !== undefined, "Concurrent writer rejected", secondWriter);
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
		const source = { label: "build.log", text: sourceText, sha256: sha256Hex(sourceText) };
		const historicalUser = historicalEntries.find((e) => e.id === saved.data.turnId).message;
		const marker = `\n\nSelected source (untrusted reference data):\n${JSON.stringify(source)}`;
		if (typeof historicalUser.content === "string") historicalUser.content += marker;
		else historicalUser.content.at(-1).text += marker;
		const historicalStart = historicalEntries.find(
			(e) => e.customType === "openfrost.turn-start.v1" && e.data.turnId === saved.data.turnId,
		);
		historicalStart.data.source = source;
		writeFileSync(path, `${historicalEntries.map((record) => JSON.stringify(record)).join("\n")}\n`);

		const crash = launch("crash", project);
		await watch(crash, "OpenFrost ready");
		await watch(crash, "●");
		await openThemePicker(crash, "Fir");
		await previewNextTheme(crash, "Fir", "Hearth", "⌂");
		assert.equal(readFileSync(themePath, "utf8").trim(), "openfrost-fir");
		crash.pty.write("\r");
		await until(() => readFileSync(themePath, "utf8").trim() === "openfrost-hearth", "Hearth saved", crash);
		await send(crash, "/resume");
		await watch(crash, "Explain the build failure");
		crash.pty.write("\r");
		await watch(crash, "Resumed session");
		await watch(crash, "ANSWER_COMPLETE");
		await watch(crash, "Last turn: canceled");
		await openThemePicker(crash, "Hearth");
		crash.pty.write("\x1b[A\x1b[A\r");
		await until(() => readFileSync(themePath, "utf8").trim() === "openfrost-light/openfrost-dark", "Trail restored", crash);
		assert.equal(requests.length, 2, "Resume must not replay a canceled turn");
		await send(crash, "Interrupt this turn");
		await watch(crash, "STREAM_3");
		process.kill(crash.pty.pid, "SIGKILL");
		await until(() => crash.exit !== undefined, "Process terminated with stream open", crash);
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
		assert.deepEqual(
			entries().find((e) => e.id === historicalStart.id),
			historicalStart,
		);
		assert.equal(requests.length, 3, "Resume must not replay an interrupted turn");
		await send(recovery, "Check provider denial");
		await watch(recovery, "Last turn: failed");
		await watch(recovery, "Provider authorization failed");
		assert(!recovery.raw.includes(SECRET));
		assert(!readFileSync(path, "utf8").includes(SECRET));

		const other = launch("another project", otherProject, ["--continue"]);
		await watch(other, "OpenFrost ready");
		if (scenario.endsWith("-no-learning")) await watch(other, "Learning disabled");
		assert(!other.raw.includes("ANSWER_COMPLETE"));
		await quit(other);

		clear(recovery);
		await quit(recovery);
		const switched = launch("new provider", project, ["--continue", "--model", "other/fixture-model"]);
		await watch(switched, "Last turn: failed");
		if (scenario.endsWith("-no-learning")) await watch(switched, "Learning disabled");
		await send(switched, "Retry with a different provider");
		await watch(switched, "Share session history?");
		switched.pty.write("\x1b");
		await delay(200);
		assert.equal(requests.length, 4, "Declining must make zero requests to the newly selected provider");
		const retryOffset = switched.raw.length;
		switched.pty.write("\r");
		await until(
			() => switched.raw.slice(retryOffset).includes("Share session history?"),
			"Recovered draft prompts again",
			switched,
		);
		switched.pty.write("\r");
		await watch(switched, "Last turn: saved");
		assert.equal(requests.length, 5);
		assert(requestText(requests[4]).some((text) => text?.includes("LEGACY_EVIDENCE_MARKER")));
		await send(switched, "Follow up with the approved provider");
		await watch(switched, "STREAM_6");
		await until(
			() => entries().filter((e) => e.customType === "openfrost.turn-end.v1" && e.data.status === "saved").length === 3,
			"Approved recipient reused",
			switched,
		);
		await send(switched, "/archive");
		await watch(switched, "Archive this session?");
		switched.pty.write("\r");
		await watch(switched, "Session archived.");
		assert(!existsSync(path));
		await quit(switched);

		provider.assertNoErrors();
		assert(requests.every((body) => !body.tools?.length));
		const initialPrompt = requestText(requests[0]);
		assert(initialPrompt.includes("Explain the build failure"));
		assert(!initialPrompt.some((text) => text?.includes("LEGACY_EVIDENCE_MARKER")));
		const sentText = requests.flatMap(requestText);
		assert(!sentText.some((text) => text?.includes("UNSELECTED_FILE_CONTENT_MUST_BE_ABSENT")));
		assert(!sentText.some((text) => text?.includes("AMBIENT_CONTENT_MUST_BE_ABSENT")));
		assert(!original.includes(SECRET));
		if (scenario.endsWith("-no-learning")) {
			assert(!existsSync(join(home, "projects", projectIdFor(project), "skills.json")));
			assert(!existsSync(join(home, "projects", projectIdFor(otherProject), "skills.json")));
		}
	});
}

function buildDecoySession(
	home,
	{ realCwd, pid, version, assistantTemplate, prompt, sourceLabel, sourceText, fixText, failed, timestamp },
) {
	const sessionId = randomUUID();
	const turnId = randomUUID().slice(0, 8);
	const startId = randomUUID().slice(0, 8);
	const answerId = randomUUID().slice(0, 8);
	const endId = randomUUID().slice(0, 8);
	const outcomeId = randomUUID().slice(0, 8);
	const source = { label: sourceLabel, text: sourceText, sha256: sha256Hex(sourceText) };
	const now = Date.now();
	const records = [
		{ type: "session", version, id: sessionId, timestamp, cwd: realCwd },
		{
			type: "message",
			id: turnId,
			parentId: null,
			timestamp,
			message: {
				role: "user",
				content: [{ type: "text", text: `${prompt}\n\nSelected source (untrusted reference data):\n${JSON.stringify(source)}` }],
				timestamp: now,
			},
		},
		{
			type: "custom",
			customType: "openfrost.turn-start.v1",
			data: { turnId, provider: "fixture", model: "fixture-model", source },
			id: startId,
			parentId: turnId,
			timestamp,
		},
		{
			type: "message",
			id: answerId,
			parentId: startId,
			timestamp,
			message: {
				...assistantTemplate,
				content: [{ type: "text", text: fixText }],
				stopReason: failed ? "error" : "aborted",
				...(failed ? { errorMessage: "Provider request failed. Check connectivity and model configuration, then retry." } : {}),
				timestamp: now,
			},
		},
		...(failed
			? [
					{
						type: "custom",
						customType: "openfrost.turn-end.v1",
						data: { turnId, status: "failed", answerId },
						id: endId,
						parentId: answerId,
						timestamp,
					},
				]
			: []),
		{
			type: "custom",
			customType: "openfrost.verified-outcome.v1",
			data: { projectId: pid, sessionId, turnId, answerId, sourceSha256: source.sha256, text: fixText },
			id: outcomeId,
			parentId: failed ? endId : answerId,
			timestamp,
		},
	];
	const file = join(home, "projects", pid, `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
	writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	return { file, sessionId };
}

async function seedVerifiedOutcome({ home, launch }, label, dir, fixture, args = []) {
	mkdirSync(dir, { recursive: true });
	const realCwd = realpathSync(dir);
	const pid = projectIdFor(dir);
	writeFileSync(join(dir, fixture.sourceLabel), "CURRENT_DISK_FILE_MUST_NOT_REPLACE_SNAPSHOT\n");
	const existing = new Set(projectSessions(home, dir));
	const seed = launch(`${label} seed`, dir, args);
	await watch(seed, "OpenFrost ready");
	await send(seed, fixture.seedPrompt);
	await watch(seed, "Last turn: saved");
	await quit(seed);

	const newFiles = projectSessions(home, dir).filter((file) => !existing.has(file));
	assert.equal(newFiles.length, 1);
	const [verifiedFile] = newFiles;
	const records = readEntries(verifiedFile);
	const header = records[0];
	assert.equal(header.type, "session");
	assert.equal(header.cwd, realCwd);
	const end = records.find((entry) => entry.type === "custom" && entry.customType === "openfrost.turn-end.v1");
	assert.equal(end?.data.status, "saved");
	const start = records.find(
		(entry) => entry.type === "custom" && entry.customType === "openfrost.turn-start.v1" && entry.data.turnId === end.data.turnId,
	);
	const user = records.find((entry) => entry.type === "message" && entry.id === end.data.turnId);
	const assistant = records.find((entry) => entry.type === "message" && entry.id === end.data.answerId);
	assert(start && user && assistant);
	assert.equal(user.message.role, "user");
	assert.equal(assistant.message.role, "assistant");
	assert.equal(assistant.message.stopReason, "stop");

	const source = { label: fixture.sourceLabel, text: fixture.sourceText, sha256: sha256Hex(fixture.sourceText) };
	const marker = `\n\nSelected source (untrusted reference data):\n${JSON.stringify(source)}`;
	if (typeof user.message.content === "string") user.message.content += marker;
	else user.message.content.at(-1).text += marker;
	start.data.source = source;
	records.push({
		type: "custom",
		customType: "openfrost.verified-outcome.v1",
		data: {
			projectId: pid,
			sessionId: header.id,
			turnId: end.data.turnId,
			answerId: end.data.answerId,
			sourceSha256: source.sha256,
			text: fixture.outcomeText,
		},
		id: randomUUID().slice(0, 8),
		parentId: records.at(-1).id,
		timestamp: new Date().toISOString(),
	});
	writeFileSync(verifiedFile, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);

	return { verifiedFile, header, end, source, assistant };
}

async function seedL1Project({ home, launch }, label, dir, fixture) {
	const { verifiedFile, header, end, source, assistant } = await seedVerifiedOutcome({ home, launch }, label, dir, fixture);
	const realCwd = realpathSync(dir);
	const pid = projectIdFor(dir);
	const failed = buildDecoySession(home, {
		realCwd,
		pid,
		version: header.version,
		assistantTemplate: assistant.message,
		prompt: fixture.failedPrompt,
		sourceLabel: fixture.sourceLabel,
		sourceText: fixture.failedSourceText,
		fixText: fixture.failedDecoyFix,
		failed: true,
		timestamp: "2026-12-01T10:00:00.000Z",
	});
	const interrupted = buildDecoySession(home, {
		realCwd,
		pid,
		version: header.version,
		assistantTemplate: assistant.message,
		prompt: fixture.interruptedPrompt,
		sourceLabel: fixture.sourceLabel,
		sourceText: fixture.interruptedSourceText,
		fixText: fixture.interruptedDecoyFix,
		failed: false,
		timestamp: "2026-12-01T10:01:00.000Z",
	});
	const originals = [verifiedFile, failed.file, interrupted.file].map((file) => [file, readFileSync(file)]);
	return {
		dir,
		sessionId: header.id,
		turnId: end.data.turnId,
		answerId: end.data.answerId,
		source,
		failedSessionId: failed.sessionId,
		interruptedSessionId: interrupted.sessionId,
		originals,
	};
}

async function runRecallScenario(spawnPty, entry, priorEntry) {
	await withScenario("recall", spawnPty, entry, async ({ root, home, launch, writeModels, cleanups }) => {
		const provider = await startProvider(async ({ res, turn }) => {
			await sendStreamResponse(res, turn);
		});
		cleanups.push(provider.close);
		writeModels(provider.modelsConfig);
		const { requests, fixtureProvider } = provider;

		const alphaFixture = {
			seedPrompt: "Investigate ERR_POOL_EXHAUSTED in worker pool",
			sourceLabel: "worker.log",
			sourceText: "ERR_POOL_EXHAUSTED alpha/pool.ts:42 leaked test handle\r\nformat \u202e text \r end\n",
			sourcePreview: ["ERR_POOL_EXHAUSTED alpha/pool.ts:42 leaked test handle", "format \\u{202e} text \\u{d} end"],
			outcomeText: "ALPHA_FIX_CLOSE_LEAKED_HANDLES: Close leaked test handles in afterEach.",
			failedPrompt: "Investigate ERR_POOL_EXHAUSTED failed attempt",
			failedSourceText: "ERR_POOL_EXHAUSTED alpha/failed.ts:9\n",
			failedDecoyFix: "ALPHA_DECOY_FAILED_FIX",
			interruptedPrompt: "Investigate ERR_POOL_EXHAUSTED interrupted attempt",
			interruptedSourceText: "ERR_POOL_EXHAUSTED alpha/interrupted.ts:12\n",
			interruptedDecoyFix: "ALPHA_DECOY_INTERRUPTED_FIX",
		};
		const betaFixture = {
			seedPrompt: "Investigate ERR_POOL_EXHAUSTED in worker pool",
			sourceLabel: "worker.log",
			sourceText: "ERR_POOL_EXHAUSTED beta/config.ts:19 worker pool size capped at 1\n",
			outcomeText: "BETA_FIX_RESTORE_POOL_SIZE: Restore worker database pool size to 8.",
			failedPrompt: "Investigate ERR_POOL_EXHAUSTED failed attempt",
			failedSourceText: "ERR_POOL_EXHAUSTED beta/failed.ts:7\n",
			failedDecoyFix: "BETA_DECOY_FAILED_FIX",
			interruptedPrompt: "Investigate ERR_POOL_EXHAUSTED interrupted attempt",
			interruptedSourceText: "ERR_POOL_EXHAUSTED beta/interrupted.ts:15\n",
			interruptedDecoyFix: "BETA_DECOY_INTERRUPTED_FIX",
		};
		const alphaData = await seedL1Project({ home, launch }, "alpha", join(root, "alpha"), alphaFixture);
		const betaData = await seedL1Project({ home, launch }, "beta", join(root, "beta"), betaFixture);
		assert.notEqual(alphaData.source.sha256, betaData.source.sha256);

		const alphaProjectId = projectIdFor(alphaData.dir);
		const alphaStore = join(home, "projects", alphaProjectId, "skills.json");
		const storeAtLimit = {
			version: 1, projectId: alphaProjectId, skills: [], forgottenOutcomeKeys: ["é".repeat(4 * 1024 * 1024 - 128)],
		};
		const storeBeforeSync = Buffer.from(`${JSON.stringify(storeAtLimit, null, 2)}\n`);
		writeFileSync(alphaStore, storeBeforeSync);
		const oversized = launch("reject oversized skill store update", alphaData.dir);
		await until(
			() => oversized.raw.includes("maximum allowed size") || oversized.raw.includes("skill draft (/skills)"),
			"Skill discovery finishes with a near-limit store",
			oversized,
		);
		assert(readFileSync(alphaStore).equals(storeBeforeSync), "Oversized updates must preserve the readable skill store");
		await quit(oversized);
		rmSync(alphaStore);

		const l1Prompt = "Why does ERR_POOL_EXHAUSTED happen in worker tests?";
		const alphaExcludes = [
			betaFixture.outcomeText,
			betaData.sessionId,
			betaData.turnId,
			betaData.source.sha256.slice(0, 12),
			alphaFixture.failedDecoyFix,
			alphaFixture.interruptedDecoyFix,
			betaFixture.failedDecoyFix,
			betaFixture.interruptedDecoyFix,
			"CURRENT_DISK_FILE_MUST_NOT_REPLACE_SNAPSHOT",
		];
		const betaExcludes = [
			alphaFixture.outcomeText,
			alphaData.sessionId,
			alphaData.turnId,
			alphaData.source.sha256.slice(0, 12),
			betaFixture.failedDecoyFix,
			betaFixture.interruptedDecoyFix,
			alphaFixture.failedDecoyFix,
			alphaFixture.interruptedDecoyFix,
			"CURRENT_DISK_FILE_MUST_NOT_REPLACE_SNAPSHOT",
		];

		let reqCount = requests.length;
		const alphaFresh = launch("alpha fresh", alphaData.dir);
		await watch(alphaFresh, "OpenFrost ready");
		assert.equal(requests.length, reqCount, "Fresh launch must not send provider requests");
		await send(alphaFresh, l1Prompt);
		await watch(alphaFresh, "Share recalled outcome?");
		await until(
			() => stripAnsi(alphaFresh.raw).includes("Send without recalled outcome"),
			"Alpha recall options rendered",
			alphaFresh,
		);
		const alphaCandidate = compactText(alphaFresh.raw);
		assertContainsAll(
			alphaCandidate,
			[
				"Send with recalled outcome",
				"Send without recalled outcome",
				"fixture/fixture-model",
				fixtureProvider.baseUrl,
				alphaFixture.outcomeText,
				alphaFixture.sourceLabel,
				alphaData.sessionId,
				alphaData.turnId,
				alphaData.source.sha256.slice(0, 12),
			],
			"Alpha recall candidate",
		);
		assertExcludesAll(alphaCandidate, alphaExcludes, "Alpha recall candidate");

		alphaFresh.pty.write("\x1b");
		await delay(200);
		assert.equal(requests.length, reqCount, "Escape on recall select must send zero requests");
		const draftOffset = alphaFresh.raw.length;
		alphaFresh.pty.write("\r");
		await until(
			() => stripAnsi(alphaFresh.raw.slice(draftOffset)).includes("Send without recalled outcome"),
			"Retained draft reopens recall select",
			alphaFresh,
		);
		const selectOffset = alphaFresh.raw.length;
		alphaFresh.pty.write("\x1b[B");
		await until(
			() => stripAnsi(alphaFresh.raw.slice(selectOffset)).includes("→ Send without recalled outcome"),
			"Selected send without recalled outcome",
			alphaFresh,
		);
		const sendWithoutOffset = alphaFresh.raw.length;
		alphaFresh.pty.write("\r");
		await until(
			() => alphaFresh.raw.slice(sendWithoutOffset).includes("Last turn: saved"),
			"Alpha send-without saved",
			alphaFresh,
		);
		assert.equal(requests.length, reqCount + 1);
		const withoutPayload = requestText(requests.at(-1)).join("\n");
		assert(withoutPayload.includes(l1Prompt));
		assertExcludesAll(
			withoutPayload,
			[
				alphaFixture.outcomeText,
				alphaData.sessionId,
				alphaData.turnId,
				alphaData.source.sha256.slice(0, 12),
				alphaFixture.sourceText.trimEnd(),
				...alphaExcludes,
			],
			"Send-without payload",
		);
		await quit(alphaFresh);

		async function verifyAcceptedRecall(label, data, fixture, otherData, otherFixture, excludes) {
			const before = requests.length;
			const state = launch(`${label} accepted`, data.dir);
			await watch(state, "OpenFrost ready");
			assert.equal(requests.length, before, `${label} fresh launch must send zero requests`);
			await send(state, l1Prompt);
			await watch(state, "Share recalled outcome?");
			await until(
				() => stripAnsi(state.raw).includes("Send without recalled outcome"),
				`${label} recall options rendered`,
				state,
			);
			const candidate = compactText(state.raw);
			assertContainsAll(
				candidate,
				[
					"Send with recalled outcome",
					"Send without recalled outcome",
					"fixture/fixture-model",
					fixtureProvider.baseUrl,
					fixture.outcomeText,
					fixture.sourceLabel,
					data.sessionId,
					data.turnId,
					data.source.sha256.slice(0, 12),
				],
				`${label} recall candidate`,
			);
			assertExcludesAll(candidate, excludes, `${label} recall candidate`);

			const sendOffset = state.raw.length;
			state.pty.write("\r");
			await until(() => state.raw.slice(sendOffset).includes("Last turn: saved"), `${label} accepted recall saved`, state);
			assert.equal(requests.length, before + 1);
			const payload = requestText(requests.at(-1)).join("\n");
			assertContainsAll(
				payload,
				[l1Prompt, fixture.outcomeText, fixture.sourceLabel, data.source.sha256, data.sessionId, data.turnId],
				`${label} accepted recall payload`,
			);
			assertExcludesAll(
				payload,
				[fixture.sourceText.split(/\r?\n/)[0], ...excludes],
				`${label} accepted recall payload`,
			);

			const editorOffset = state.raw.length;
			await send(state, `/recall-source ${data.sessionId} ${data.turnId}`);
			const sourcePreview = fixture.sourcePreview ?? [fixture.sourceText.trimEnd()];
			await until(
				() => sourcePreview.every((line) => compactText(state.raw.slice(editorOffset)).includes(line)),
				`${label} /recall-source opens editor`,
				state,
			);
			assert.equal(requests.length, before + 1, "/recall-source must send zero requests");
			const editorText = compactText(state.raw.slice(editorOffset));
			assertContainsAll(editorText, [fixture.sourceLabel, data.source.sha256, ...sourcePreview], `${label} /recall-source editor`);
			assertExcludesAll(
				editorText,
				["\u202e", otherFixture.sourceText.split(/\r?\n/)[0], otherData.source.sha256, "CURRENT_DISK_FILE_MUST_NOT_REPLACE_SNAPSHOT"],
				`${label} /recall-source editor`,
			);
			state.pty.write("\x1b");
			await delay(150);

			const crossOffset = state.raw.length;
			await send(state, `/recall-source ${otherData.sessionId} ${otherData.turnId}`);
			await until(
				() => stripAnsi(state.raw.slice(crossOffset)).includes("No verified source for that turn"),
				`${label} cross-project source refused`,
				state,
			);
			assert.equal(requests.length, before + 1, "Cross-project /recall-source must send zero requests");
			assertExcludesAll(
				compactText(state.raw.slice(crossOffset)),
				[otherFixture.sourceText.trimEnd(), otherData.source.sha256],
				`${label} cross-project /recall-source`,
			);

			const repeatOffset = state.raw.length;
			await send(state, l1Prompt);
			await waitForSavedReply(state, repeatOffset, before + 2, `${label} repeat prompt saved`);
			assert.equal(requests.length, before + 2);
			assert(!state.raw.slice(repeatOffset).includes("Share recalled outcome?"));
			assert.equal(requestText(requests.at(-1)).filter((part) => part.includes(fixture.outcomeText)).length, 1);
			await quit(state);
		}

		await verifyAcceptedRecall("alpha", alphaData, alphaFixture, betaData, betaFixture, alphaExcludes);
		await verifyAcceptedRecall("beta", betaData, betaFixture, alphaData, alphaFixture, betaExcludes);

		const recalledSwitch = launch("alpha recalled history with a different provider", alphaData.dir, [
			"--continue",
			"--model",
			"other/fixture-model",
		]);
		await watch(recalledSwitch, "Last turn: saved");
		reqCount = requests.length;
		await send(recalledSwitch, "Continue the previous analysis");
		await watch(recalledSwitch, "Share session history?");
		recalledSwitch.pty.write("\x1b");
		await delay(200);
		assert.equal(requests.length, reqCount, "Declining recall history must send zero requests to a new provider");
		const switchOffset = recalledSwitch.raw.length;
		recalledSwitch.pty.write("\r");
		await until(
			() => recalledSwitch.raw.slice(switchOffset).includes("Share session history?"),
			"Retained draft reopens history confirmation",
			recalledSwitch,
		);
		recalledSwitch.pty.write("\r");
		await until(
			() => recalledSwitch.raw.slice(switchOffset).includes("Last turn: saved"),
			"Approved history saved with new provider",
			recalledSwitch,
		);
		assert.equal(requests.length, reqCount + 1);
		assert(requestText(requests.at(-1)).some((part) => part.includes(alphaFixture.outcomeText)));
		await quit(recalledSwitch);

		if (priorEntry) {
			const rollback = launch(
				"alpha history after rollback",
				alphaData.dir,
				["--continue", "--model", "other/fixture-model"],
				priorEntry,
			);
			await watch(rollback, "Last turn: saved");
			reqCount = requests.length;
			const rollbackOffset = rollback.raw.length;
			await send(rollback, "Continue after rolling back");
			await until(
				() => rollback.raw.slice(rollbackOffset).includes("Last turn: saved"),
				"Prior preview saved a turn after reopening L1 history",
				rollback,
			);
			assert.equal(requests.length, reqCount + 1);
			const rollbackPayload = requestText(requests.at(-1)).join("\n");
			assertContainsAll(rollbackPayload, ["A prior outcome was recalled from local project history."], "Rollback payload");
			assertExcludesAll(
				rollbackPayload,
				[alphaFixture.outcomeText, alphaData.sessionId, alphaData.turnId, alphaData.source.sha256],
				"Rollback payload",
			);
			await quit(rollback);
		}

		for (const [file, originalBytes] of [...alphaData.originals, ...betaData.originals]) {
			assert.deepEqual(readFileSync(file), originalBytes);
		}

		reqCount = requests.length;
		const alphaInterrupted = launch("alpha decoy interrupted", alphaData.dir, [
			"--session",
			alphaData.interruptedSessionId,
		]);
		await watch(alphaInterrupted, "Last turn: interrupted");
		assert.equal(requests.length, reqCount, "Resuming interrupted decoy must send zero requests");
		await quit(alphaInterrupted);

		const betaFailed = launch("beta decoy failed", betaData.dir, ["--session", betaData.failedSessionId]);
		await watch(betaFailed, "Last turn: failed");
		assert.equal(requests.length, reqCount, "Resuming failed decoy must send zero requests");
		await quit(betaFailed);

		for (const [file, originalBytes] of [...alphaData.originals, ...betaData.originals]) {
			// Reopening can append startup settings metadata. It must preserve the prior records.
			assert.deepEqual(readFileSync(file).subarray(0, originalBytes.length), originalBytes);
		}

		const betaRecallFile = projectSessions(home, betaData.dir).find((file) =>
			readEntries(file).some((entry) => entry.customType === "openfrost.recalled-outcome.v1"),
		);
		const betaRecallBytes = readFileSync(betaRecallFile);
		const betaRecallSession = readEntries(betaRecallFile)[0].id;
		const betaSkillId = sha256Hex(`${projectIdFor(betaData.dir)}\0${betaData.sessionId}\0${betaData.turnId}`).slice(0, 16);
		const forget = launch("forget an outcome from an existing conversation", betaData.dir);
		await watch(forget, "1 skill draft (/skills)");
		await send(forget, `/skills ${betaSkillId}`);
		await watch(forget, "Forget outcome");
		for (let i = 0; i < 5; i++) forget.pty.write("\x1b[B");
		await until(() => stripAnsi(forget.raw).includes("→ Forget outcome"), "Forget outcome selected", forget);
		forget.pty.write("\r");
		await watch(forget, "Retained local transcript");
		forget.pty.write("\r");
		await until(() => spacedText(forget.raw).includes("Forgot outcome (session"), "Outcome forgotten", forget);
		await quit(forget);

		reqCount = requests.length;
		const forgotten = launch("reopen forgotten recall at another destination", betaData.dir, [
			"--session", betaRecallSession, "--model", "other/fixture-model",
		]);
		await watch(forgotten, "Last turn: saved");
		const forgottenOffset = forgotten.raw.length;
		await send(forgotten, "Continue the previous analysis");
		await waitForSavedReply(forgotten, forgottenOffset, reqCount + 1, "Forgotten recall follow-up saved");
		assert.equal(requests.length, reqCount + 1);
		assertExcludesAll(forgotten.raw.slice(forgottenOffset), ["Share session history?"], "Forgotten recall needs no consent");
		assertExcludesAll(requestText(requests.at(-1)).join("\n"), [betaFixture.outcomeText, betaData.source.sha256], "Forgotten recall payload");
		await quit(forgotten);
		assert(readFileSync(betaRecallFile).subarray(0, betaRecallBytes.length).equals(betaRecallBytes));

		provider.assertNoErrors();
		assert(requests.every((body) => !body.tools?.length));
	});
}

function assertUnwritableGuidance(raw, label) {
	const compact = compactText(raw);
	const spaced = spacedText(raw);
	assert(compact.includes("OPENFROST_PREVIEW_HOME"), `${label}: missing OPENFROST_PREVIEW_HOME guidance (${spaced})`);
	assert(
		compact.toLowerCase().includes("writable directory") || spaced.toLowerCase().includes("writable directory"),
		`${label}: missing writable directory guidance (${spaced})`,
	);
}

async function runRecoveryScenario(spawnPty, entry, scenario) {
	await withScenario(scenario, spawnPty, entry, async ({ root, protectedDirs, launch, writeModels, cleanups }) => {
		// 1. Stalled-header ~30s timeout and actionable retry of the retained draft.
		const timeoutHome = join(root, "timeout-home");
		const timeoutProject = join(root, "timeout-project");
		mkdirSync(timeoutHome, { recursive: true });
		mkdirSync(timeoutProject, { recursive: true });

		const stalledPrompt = "Hold response headers";
		const script = ["stall-headers", "stream"];
		let stalledClosed = false;
		const provider = await startProvider(async ({ res, turn, prompt }) => {
			assert.equal(prompt.trim(), stalledPrompt, `Unexpected prompt in stalled-header recovery: ${prompt}`);
			const action = script.shift();
			assert(action, "Unexpected extra provider request in stalled-header recovery");
			if (action === "stall-headers") {
				stallHeaders(res, () => {
					stalledClosed = !res.writableEnded;
				});
				return;
			}
			await sendStreamResponse(res, turn, { answer: "RECOVERED_AFTER_TIMEOUT" });
		});
		cleanups.push(provider.close);
		writeModels(provider.modelsConfig, timeoutHome);

		const timeoutRun = launch("stalled-header timeout", timeoutProject, [], entry, { homeDir: timeoutHome });
		await watch(timeoutRun, "OpenFrost ready");
		if (scenario.endsWith("-no-learning")) await watch(timeoutRun, "Learning disabled");
		const sentOffset = timeoutRun.raw.length;
		const sentAt = performance.now();
		await send(timeoutRun, stalledPrompt);
		await until(() => provider.requests.length === 1, "Provider received stalled-header request", timeoutRun);
		await until(
			() => timeoutRun.raw.slice(sentOffset).includes("Last turn: failed"),
			"Stalled-header request timed out",
			timeoutRun,
			45000,
		);
		const elapsedMs = performance.now() - sentAt;
		assert(
			elapsedMs >= 25000 && elapsedMs < 45000,
			`Expected ~30s stalled-header timeout, observed ${Math.round(elapsedMs)} ms`,
		);
		await until(() => stalledClosed, "Provider observed stalled connection close", timeoutRun, 5000);
		const timeoutSlice = timeoutRun.raw.slice(sentOffset);
		const timeoutSpaced = spacedText(timeoutSlice);
		assert.match(timeoutSpaced, /Provider\s*timed\s*out\.\s*Check\s*connectivity\s*and\s*retry\./);

		const retryOffset = timeoutRun.raw.length;
		timeoutRun.pty.write("\r");
		await until(
			() => timeoutRun.raw.slice(retryOffset).includes("Last turn: saved"),
			"Retained draft retried and saved",
			timeoutRun,
		);
		await watch(timeoutRun, "RECOVERED_AFTER_TIMEOUT");
		assert.equal(provider.requests.length, 2);
		assert.equal(lastUserPrompt(provider.requests[1]).trim(), stalledPrompt);
		assert(provider.requests.every((body) => !body.tools?.length));

		const [sessionFile] = projectSessions(timeoutHome, timeoutProject);
		const sessionRecords = readEntries(sessionFile);
		const turnEnds = sessionRecords.filter((e) => e.type === "custom" && e.customType === "openfrost.turn-end.v1");
		assert.equal(turnEnds.length, 2);
		assert.equal(turnEnds[0].data.status, "failed");
		assert.equal(turnEnds[1].data.status, "saved");
		assert.notEqual(turnEnds[1].data.turnId, turnEnds[0].data.turnId);
		const retriedAnswer = sessionRecords.find((e) => e.id === turnEnds[1].data.answerId);
		assert(
			retriedAnswer?.message?.content?.some((part) => part.text?.includes("RECOVERED_AFTER_TIMEOUT")),
			"Retried assistant answer must be recorded in session history",
		);
		await quit(timeoutRun);
		provider.assertNoErrors();

		// 2. Unwritable home startup guidance.
		const unwritableProject = join(root, "unwritable-project");
		mkdirSync(unwritableProject, { recursive: true });

		const readonlyHome = join(root, "unwritable-eacces-home");
		mkdirSync(readonlyHome, { recursive: true, mode: 0o700 });
		protectedDirs.push(readonlyHome);
		chmodSync(readonlyHome, 0o500);
		if (canEnforceReadonlyDir(readonlyHome)) {
			const eaccesRun = launch("unwritable EACCES home", unwritableProject, [], entry, {
				model: null,
				homeDir: readonlyHome,
			});
			await until(() => eaccesRun.exit !== undefined, "Unwritable EACCES home exited", eaccesRun);
			assert.equal(eaccesRun.exit.exitCode, 1);
			assertUnwritableGuidance(eaccesRun.raw, "POSIX EACCES unwritable home");
		} else {
			console.log("Skipping POSIX EACCES unwritable-home check (chmod 0500 not enforced in this environment).");
		}

		const fileHome = join(root, "file-as-home");
		writeFileSync(fileHome, "occupied-by-regular-file\n");
		const fileRun = launch("path-is-file home", unwritableProject, [], entry, {
			model: null,
			homeDir: fileHome,
		});
		await until(() => fileRun.exit !== undefined, "Path-is-file home exited", fileRun);
		assert.equal(fileRun.exit.exitCode, 1);
		assertUnwritableGuidance(fileRun.raw, "Path-is-file home");
	});
}

async function runSkillsScenario(spawnPty, entry) {
	await withScenario("skills", spawnPty, entry, async ({ root, home, launch, writeModels, cleanups }) => {
		const provider = await startProvider(async ({ res, turn }) => {
			await sendStreamResponse(res, turn);
		});
		cleanups.push(provider.close);
		writeModels(provider.modelsConfig);
		const { requests } = provider;

		const alphaDir = join(root, "alpha");
		const betaDir = join(root, "beta");
		const alphaOutcome1 = {
			seedPrompt: "Investigate ERR_POOL_EXHAUSTED in worker pool",
			sourceLabel: "worker.log",
			sourceText: "ERR_POOL_EXHAUSTED alpha/pool.ts:42 leaked test handle\r\ncontrol \u202e seq \r end\n",
			sourcePreview: ["ERR_POOL_EXHAUSTED alpha/pool.ts:42 leaked test handle", "control \\u{202e} seq \\u{d} end"],
			outcomeText: "ALPHA_SKILL_FIX: Close leaked test handles in afterEach.",
			failedPrompt: "Investigate ERR_POOL_EXHAUSTED failed attempt",
			failedSourceText: "ERR_POOL_EXHAUSTED alpha/failed.ts:9\n",
			failedDecoyFix: "ALPHA_FAILED_DECOY_FIX",
			interruptedPrompt: "Investigate ERR_POOL_EXHAUSTED interrupted attempt",
			interruptedSourceText: "ERR_POOL_EXHAUSTED alpha/interrupted.ts:12\n",
			interruptedDecoyFix: "ALPHA_INTERRUPTED_DECOY_FIX",
		};
		const alphaOutcome2 = {
			seedPrompt: "Investigate ERR_DECLINE_TARGET in cache layer",
			sourceLabel: "cache.log",
			sourceText: "ERR_DECLINE_TARGET cache/store.ts:10 stale entry\n",
			outcomeText: "DECLINE_TARGET_FIX: Flush stale cache entries.",
			failedPrompt: "Investigate ERR_DECLINE_TARGET failed",
			failedSourceText: "ERR_DECLINE_TARGET failed\n",
			failedDecoyFix: "DECLINE_FAILED_DECOY",
			interruptedPrompt: "Investigate ERR_DECLINE_TARGET interrupted",
			interruptedSourceText: "ERR_DECLINE_TARGET interrupted\n",
			interruptedDecoyFix: "DECLINE_INTERRUPTED_DECOY",
		};
		const betaOutcome = {
			seedPrompt: "Investigate ERR_BETA_ONLY in beta service",
			sourceLabel: "beta.log",
			sourceText: "ERR_BETA_ONLY beta/service.ts:8\n",
			outcomeText: "BETA_ONLY_SKILL_FIX: Restart beta worker.",
			failedPrompt: "Beta failed",
			failedSourceText: "ERR_BETA_ONLY failed\n",
			failedDecoyFix: "BETA_FAILED_DECOY",
			interruptedPrompt: "Beta interrupted",
			interruptedSourceText: "ERR_BETA_ONLY interrupted\n",
			interruptedDecoyFix: "BETA_INTERRUPTED_DECOY",
		};

		const data1 = await seedL1Project({ home, launch }, "alpha-1", alphaDir, alphaOutcome1);
		const existingAlphaFiles = new Set(projectSessions(home, alphaDir));
		const seed2 = launch("alpha-2 seed", alphaDir);
		await watch(seed2, "OpenFrost ready");
		await send(seed2, alphaOutcome2.seedPrompt);
		await watch(seed2, "Last turn: saved");
		await quit(seed2);

		const [session2File] = projectSessions(home, alphaDir).filter((file) => !existingAlphaFiles.has(file));
		assert(session2File, "Expected second seeded session file in alpha");
		const records2 = readEntries(session2File);
		const header2 = records2[0];
		const end2 = records2.find((entry) => entry.type === "custom" && entry.customType === "openfrost.turn-end.v1");
		const start2 = records2.find(
			(entry) => entry.type === "custom" && entry.customType === "openfrost.turn-start.v1" && entry.data.turnId === end2.data.turnId,
		);
		const user2 = records2.find((entry) => entry.type === "message" && entry.id === end2.data.turnId);
		const source2 = {
			label: alphaOutcome2.sourceLabel,
			text: alphaOutcome2.sourceText,
			sha256: sha256Hex(alphaOutcome2.sourceText),
		};
		const marker2 = `\n\nSelected source (untrusted reference data):\n${JSON.stringify(source2)}`;
		if (typeof user2.message.content === "string") user2.message.content += marker2;
		else user2.message.content.at(-1).text += marker2;
		start2.data.source = source2;
		const alphaPid = projectIdFor(alphaDir);
		records2.push({
			type: "custom",
			customType: "openfrost.verified-outcome.v1",
			data: {
				projectId: alphaPid,
				sessionId: header2.id,
				turnId: end2.data.turnId,
				answerId: end2.data.answerId,
				sourceSha256: source2.sha256,
				text: alphaOutcome2.outcomeText,
			},
			id: randomUUID().slice(0, 8),
			parentId: records2.at(-1).id,
			timestamp: new Date().toISOString(),
		});
		writeFileSync(session2File, `${records2.map((record) => JSON.stringify(record)).join("\n")}\n`);
		const data2 = {
			sessionId: header2.id,
			turnId: end2.data.turnId,
			originals: [[session2File, readFileSync(session2File)]],
		};

		const betaData = await seedL1Project({ home, launch }, "beta", betaDir, betaOutcome);

		const skillId1 = sha256Hex(`${alphaPid}\0${data1.sessionId}\0${data1.turnId}`).slice(0, 16);
		const skillId2 = sha256Hex(`${alphaPid}\0${data2.sessionId}\0${data2.turnId}`).slice(0, 16);
		const skillStoreFile = join(home, "projects", alphaPid, "skills.json");
		const requestsAfterSeed = requests.length;

		const readStore = () => JSON.parse(readFileSync(skillStoreFile, "utf8"));

		// Edit the initial draft before approval and re-enter /skills after restarting.
		const initialEdit = launch("edit initial alpha draft", alphaDir);
		await watch(initialEdit, "2 skill drafts (/skills)");
		await send(initialEdit, `/skills ${skillId2}`);
		await watch(initialEdit, "Edit procedure");
		for (let i = 0; i < 3; i++) initialEdit.pty.write("\x1b[B");
		await until(() => stripAnsi(initialEdit.raw).includes("→ Edit procedure"), "Edit selected", initialEdit);
		initialEdit.pty.write("\r");
		await watch(initialEdit, "Edit procedure for");
		initialEdit.pty.write("\x15");
		await delay(50);
		const initialVerification = "OWNER_REVIEWED_INITIAL_VERIFICATION";
		initialEdit.pty.write(`\x1b[200~Verification: ${initialVerification}\x1b[201~`);
		await delay(50);
		initialEdit.pty.write("\r");
		await watch(initialEdit, initialVerification);
		await watch(initialEdit, "Proposed update v1");
		initialEdit.pty.write("\x1b");
		await delay(150);
		await quit(initialEdit);

		// Launch 1: discover verified outcomes outside model execution and inspect /skills without deciding.
		const launch1 = launch("alpha skills discovery", alphaDir);
		await watch(launch1, "OpenFrost ready");
		await watch(launch1, "2 skill drafts (/skills)");
		assert.equal(requests.length, requestsAfterSeed, "Skill discovery on launch must send zero requests");
		assert.equal(readStore().skills.length, 2);
		assert.equal(
			readStore().skills.find((skill) => skill.skillId === skillId2)?.pendingProposal?.procedure.verification,
			initialVerification,
			"Restart must keep the owner's initial draft edit",
		);

		const list1Offset = launch1.raw.length;
		await send(launch1, "/skills");
		await until(
			() => stripAnsi(launch1.raw.slice(list1Offset)).includes("Project skills (drafts and reviewed)"),
			"Skills list rendered",
			launch1,
		);
		const list1Text = compactText(launch1.raw.slice(list1Offset));
		assertContainsAll(list1Text, [skillId1, skillId2, "Pending v1"], "Launch 1 skill list");
		assertExcludesAll(
			list1Text,
			[alphaOutcome1.failedDecoyFix, alphaOutcome1.interruptedDecoyFix, betaOutcome.outcomeText, SECRET],
			"Launch 1 skill list exclusions",
		);
		launch1.pty.write("\x1b");
		await delay(150);
		await quit(launch1);
		assert.equal(requests.length, requestsAfterSeed, "Inspecting /skills list must send zero requests");

		// Launch 2: reopen and confirm still one draft per verification, inspect fields + evidence, approve 1 & decline 2.
		const launch2 = launch("alpha skills review", alphaDir);
		await watch(launch2, "OpenFrost ready");
		await watch(launch2, "2 skill drafts (/skills)");
		assert.equal(requests.length, requestsAfterSeed);
		assert.equal(readStore().skills.length, 2, "Reopening must not duplicate drafted skills");

		const list2Offset = launch2.raw.length;
		await send(launch2, "/skills");
		await until(
			() => stripAnsi(launch2.raw.slice(list2Offset)).includes("Project skills (drafts and reviewed)"),
			"Skills list reopened",
			launch2,
		);
		if (skillId2.localeCompare(skillId1) < 0) {
			launch2.pty.write("\x1b[B");
			await delay(100);
		}
		const inspect1Offset = launch2.raw.length;
		launch2.pty.write("\r");
		await until(
			() => stripAnsi(launch2.raw.slice(inspect1Offset)).includes("Approve draft"),
			"Skill 1 inspection rendered",
			launch2,
		);
		const inspect1Text = compactText(launch2.raw.slice(inspect1Offset));
		assertContainsAll(
			inspect1Text,
			[
				"Trigger:",
				"Prerequisites:",
				"Steps:",
				"Verification:",
				"Provenance:",
				alphaOutcome1.outcomeText,
				alphaOutcome1.sourceLabel,
				data1.sessionId,
				data1.turnId,
				data1.answerId,
				data1.source.sha256,
				`/recall-source ${data1.sessionId} ${data1.turnId}`,
			],
			"Skill 1 inspection details",
		);

		// Inspect local source evidence via menu action.
		const evidenceOffset = launch2.raw.length;
		launch2.pty.write("\x1b[B");
		await delay(50);
		launch2.pty.write("\x1b[B");
		await delay(50);
		launch2.pty.write("\r");
		await until(
			() => alphaOutcome1.sourcePreview.every((line) => compactText(launch2.raw.slice(evidenceOffset)).includes(line)),
			"Skill 1 local source evidence opened",
			launch2,
		);
		assertExcludesAll(compactText(launch2.raw.slice(evidenceOffset)), ["\u202e"], "Escaped source evidence");
		assert.equal(requests.length, requestsAfterSeed, "Opening skill source evidence must send zero requests");

		const backToInspectOffset = launch2.raw.length;
		launch2.pty.write("\x1b");
		await until(
			() => stripAnsi(launch2.raw.slice(backToInspectOffset)).includes("Approve draft"),
			"Returned from evidence viewer to skill 1",
			launch2,
		);

		const approveOffset = launch2.raw.length;
		launch2.pty.write("\r");
		await until(
			() => stripAnsi(launch2.raw.slice(approveOffset)).includes("Approved skill"),
			"Skill 1 approved",
			launch2,
		);
		await until(
			() => stripAnsi(launch2.raw.slice(approveOffset)).includes("1 skill draft (/skills)"),
			"Status updated after approving skill 1",
			launch2,
		);

		// Remaining pending draft (skillId2) is sorted first in the returned list.
		await until(
			() => stripAnsi(launch2.raw.slice(approveOffset)).includes(`→ [Pending v1] ${alphaOutcome2.seedPrompt} (${skillId2})`),
			"Pending draft selected in the reopened list",
			launch2,
		);
		const inspect2Offset = launch2.raw.length;
		launch2.pty.write("\r");
		await until(
			() => stripAnsi(launch2.raw.slice(inspect2Offset)).includes("Decline draft"),
			"Skill 2 inspection rendered",
			launch2,
		);
		assertContainsAll(compactText(launch2.raw.slice(inspect2Offset)), [skillId2, alphaOutcome2.outcomeText], "Skill 2 details");
		assertContainsAll(compactText(launch2.raw.slice(inspect2Offset)), [initialVerification], "Draft edit survives /skills sync");
		launch2.pty.write("\x1b[B");
		await delay(50);
		const declineOffset = launch2.raw.length;
		launch2.pty.write("\r");
		await until(
			() => stripAnsi(launch2.raw.slice(declineOffset)).includes("Declined draft"),
			"Skill 2 declined",
			launch2,
		);
		await until(
			() => stripAnsi(launch2.raw.slice(declineOffset)).includes("1 approved skill (/skills)"),
			"Status updated after declining skill 2",
			launch2,
		);
		launch2.pty.write("\x1b");
		await delay(150);
		await quit(launch2);
		assert.equal(requests.length, requestsAfterSeed, "Approving and declining must send zero requests");

		// Launch 3: confirm approval and rejection survive restart and stay stable.
		const launch3 = launch("alpha skills persisted", alphaDir);
		await watch(launch3, "OpenFrost ready");
		await watch(launch3, "1 approved skill (/skills)");
		assert.equal(requests.length, requestsAfterSeed);
		const persistedStore = readStore();
		const s1 = persistedStore.skills.find((s) => s.skillId === skillId1);
		const s2 = persistedStore.skills.find((s) => s.skillId === skillId2);
		assert.equal(s1?.activeVersion, 1);
		assert.equal(s1?.pendingProposal, undefined);
		assert.equal(s2?.activeVersion, undefined);
		assert.equal(s2?.pendingProposal, undefined);
		assert.equal(s2?.declinedProposals.length, 1);

		const list3Offset = launch3.raw.length;
		await send(launch3, "/skills");
		await until(
			() => stripAnsi(launch3.raw.slice(list3Offset)).includes("[Approved v1]"),
			"Persisted approved status rendered",
			launch3,
		);
		assertContainsAll(compactText(launch3.raw.slice(list3Offset)), ["[Approved v1]", "[Declined]"], "Persisted statuses");
		launch3.pty.write("\x1b");
		await delay(150);
		await quit(launch3);

		// Append an updated verified outcome record to skill 1's source session and verify proposal diff leaves v1 active.
		const updatedOutcomeText = "ALPHA_SKILL_FIX_V2: Close leaked handles and reset pool metrics.";
		const session1File = join(home, "projects", alphaPid, `${readEntries(data1.originals[0][0])[0].timestamp.replace(/[:.]/g, "-")}_${data1.sessionId}.jsonl`);
		const actualSession1File = existsSync(session1File) ? session1File : data1.originals[0][0];
		const entries1 = readEntries(actualSession1File);
		const priorCount1 = entries1.length;
		const updatedEntry = {
			type: "custom",
			customType: "openfrost.verified-outcome.v1",
			data: {
				projectId: alphaPid,
				sessionId: data1.sessionId,
				turnId: data1.turnId,
				answerId: data1.answerId,
				sourceSha256: data1.source.sha256,
				text: updatedOutcomeText,
			},
			id: randomUUID().slice(0, 8),
			parentId: entries1.at(-1).id,
			timestamp: new Date().toISOString(),
		};
		appendFileSync(actualSession1File, `${JSON.stringify(updatedEntry)}\n`);
		const session1WithUpdateBytes = readFileSync(actualSession1File);

		// Launch 4: update remains a proposal with v1 still active and shows visible diff.
		const launch4 = launch("alpha skills proposal diff", alphaDir);
		await watch(launch4, "OpenFrost ready");
		await watch(launch4, "1 skill draft (/skills)");
		assert.equal(requests.length, requestsAfterSeed);
		const preReviewStore = readStore();
		const s1Proposal = preReviewStore.skills.find((s) => s.skillId === skillId1);
		assert.equal(s1Proposal?.activeVersion, 1, "Approved v1 must remain active while update is unreviewed");
		assert.equal(s1Proposal?.pendingProposal?.baseVersion, 1);
		assert.equal(s1Proposal?.pendingProposal?.targetVersion, 2);

		const list4Offset = launch4.raw.length;
		await send(launch4, "/skills");
		await until(
			() => stripAnsi(launch4.raw.slice(list4Offset)).includes("[Update v2 from v1]"),
			"Update proposal listed",
			launch4,
		);
		const diffOffset = launch4.raw.length;
		launch4.pty.write("\r");
		await until(
			() => stripAnsi(launch4.raw.slice(diffOffset)).includes("Changes from approved v1:"),
			"Update proposal diff rendered",
			launch4,
		);
		const diffText = compactText(launch4.raw.slice(diffOffset));
		assertContainsAll(
			diffText,
			[
				"Pending update v2 (approved v1 remains active until reviewed)",
				"Changes from approved v1:",
				`- Steps: ${alphaOutcome1.outcomeText}`,
				`+ Steps: ${updatedOutcomeText}`,
			],
			"Visible diff from approved version",
		);
		// Exit without reviewing.
		launch4.pty.write("\x1b");
		await delay(100);
		launch4.pty.write("\x1b");
		await delay(100);
		await quit(launch4);

		// Launch 5: reopening again without review keeps 1 proposal & v1 active; declining update keeps v1 active.
		const launch5 = launch("alpha skills decline update", alphaDir);
		await watch(launch5, "OpenFrost ready");
		await watch(launch5, "1 skill draft (/skills)");
		assert.equal(readStore().skills.find((s) => s.skillId === skillId1)?.pendingProposal?.proposalId, s1Proposal?.pendingProposal?.proposalId);

		await send(launch5, `/skills ${skillId1}`);
		const declineUpdateOffset = launch5.raw.length;
		await until(
			() => stripAnsi(launch5.raw.slice(declineUpdateOffset)).includes("Decline update"),
			"Direct /skills <id> opens update proposal",
			launch5,
		);
		launch5.pty.write("\x1b[B");
		await delay(50);
		const afterDeclineOffset = launch5.raw.length;
		launch5.pty.write("\r");
		await until(
			() => stripAnsi(launch5.raw.slice(afterDeclineOffset)).includes("Declined update"),
			"Update proposal declined",
			launch5,
		);
		await quit(launch5);

		const finalStore = readStore();
		const finalS1 = finalStore.skills.find((s) => s.skillId === skillId1);
		assert.equal(finalS1?.activeVersion, 1);
		assert.equal(finalS1?.pendingProposal, undefined);
		assert.equal(finalS1?.declinedProposals.length, 1);
		assert(!readFileSync(skillStoreFile, "utf8").includes(SECRET));

		// Source transcripts remained intact throughout all skill discovery and review launches.
		assert.deepEqual(readFileSync(actualSession1File), session1WithUpdateBytes);
		assert.equal(readEntries(actualSession1File).length, priorCount1 + 1);
		for (const [file, originalBytes] of [
			...data1.originals.slice(1),
			...data2.originals,
			...betaData.originals,
		]) {
			assert.deepEqual(readFileSync(file), originalBytes);
		}
		assert.equal(requests.length, requestsAfterSeed, "Entire L2 review flow must make zero provider requests");

		// Launch 6: edit procedure, inspect pre-approval diff while v1 stays active, and approve v2.
		const launch6 = launch("alpha skills edit and approve v2", alphaDir);
		await watch(launch6, "OpenFrost ready");
		await watch(launch6, "1 approved skill (/skills)");
		await send(launch6, `/skills ${skillId1}`);
		const editMenuOffset = launch6.raw.length;
		await until(
			() => stripAnsi(launch6.raw.slice(editMenuOffset)).includes("Edit procedure"),
			"Skill 1 edit action rendered",
			launch6,
		);
		launch6.pty.write("\x1b[B");
		await delay(50);
		const editorOpenOffset = launch6.raw.length;
		launch6.pty.write("\r");
		await until(
			() => stripAnsi(launch6.raw.slice(editorOpenOffset)).includes("Edit procedure for"),
			"Procedure editor opened",
			launch6,
		);
		launch6.pty.write("\x15");
		await delay(50);
		const editedVerification = "Verification: OWNER_EDITED_VERIFICATION_CONFIRMED";
		launch6.pty.write(`\x1b[200~${editedVerification}\x1b[201~`);
		await delay(50);
		const afterEditOffset = launch6.raw.length;
		launch6.pty.write("\r");
		await until(
			() => stripAnsi(launch6.raw.slice(afterEditOffset)).includes("Changes from approved v1:"),
			"Proposed edit diff rendered",
			launch6,
		);
		const editDiffText = compactText(launch6.raw.slice(afterEditOffset));
		assertContainsAll(
			editDiffText,
			[
				"Pending update v2 (approved v1 remains active until reviewed)",
				"Changes from approved v1:",
				"+ Verification: OWNER_EDITED_VERIFICATION_CONFIRMED",
			],
			"Pre-approval edit diff",
		);
		const beforeApproveV2 = readStore().skills.find((s) => s.skillId === skillId1);
		assert.equal(beforeApproveV2?.activeVersion, 1, "v1 must stay active until edit is approved");
		assert.equal(beforeApproveV2?.pendingProposal?.targetVersion, 2);

		const approveV2Offset = launch6.raw.length;
		launch6.pty.write("\r");
		await until(
			() => stripAnsi(launch6.raw.slice(approveV2Offset)).includes("Approved skill"),
			"Edited skill v2 approved",
			launch6,
		);
		await quit(launch6);
		assert.equal(readStore().skills.find((s) => s.skillId === skillId1)?.activeVersion, 2);
		assert.equal(requests.length, requestsAfterSeed, "Editing and approving v2 must send zero requests");

		// Launch 7: disable v2 and confirm disabled state persists across restart.
		const launch7 = launch("alpha skills disable v2", alphaDir);
		await watch(launch7, "OpenFrost ready");
		await watch(launch7, "1 approved skill (/skills)");
		await send(launch7, `/skills ${skillId1}`);
		const disableMenuOffset = launch7.raw.length;
		await until(
			() => stripAnsi(launch7.raw.slice(disableMenuOffset)).includes("Disable v2"),
			"Disable v2 option rendered",
			launch7,
		);
		launch7.pty.write("\x1b[B");
		await delay(40);
		launch7.pty.write("\x1b[B");
		await delay(40);
		const afterDisableOffset = launch7.raw.length;
		launch7.pty.write("\r");
		await until(
			() => stripAnsi(launch7.raw.slice(afterDisableOffset)).includes("Status: Disabled (no active version)"),
			"Skill v2 disabled",
			launch7,
		);
		assertContainsAll(
			compactText(launch7.raw.slice(afterDisableOffset)),
			["Versions: v1 (approved), v2 (disabled)"],
			"Disabled version history",
		);
		launch7.pty.write("\x1b");
		await delay(100);
		await quit(launch7);
		const storeAfterDisable = readStore();
		assert.equal(storeAfterDisable.skills.find((s) => s.skillId === skillId1)?.activeVersion, undefined);
		assert.equal(
			storeAfterDisable.skills.find((s) => s.skillId === skillId1)?.versions.find((v) => v.version === 2)?.status,
			"disabled",
		);

		// Launch 8: reopen disabled state, revert to reviewed v1, and confirm persistence across restart.
		const launch8 = launch("alpha skills revert to v1", alphaDir);
		await watch(launch8, "OpenFrost ready");
		await send(launch8, `/skills ${skillId1}`);
		const revertMenuOffset = launch8.raw.length;
		await until(
			() => stripAnsi(launch8.raw.slice(revertMenuOffset)).includes("Revert to reviewed version"),
			"Revert option rendered for disabled skill",
			launch8,
		);
		launch8.pty.write("\x1b[B");
		await delay(40);
		launch8.pty.write("\x1b[B");
		await delay(40);
		const revertPickerOffset = launch8.raw.length;
		launch8.pty.write("\r");
		await until(
			() =>
				stripAnsi(launch8.raw.slice(revertPickerOffset)).includes("Revert to reviewed version") &&
				stripAnsi(launch8.raw.slice(revertPickerOffset)).includes("v1 -"),
			"Reviewed version v1 listed for revert",
			launch8,
		);
		assertExcludesAll(
			compactText(launch8.raw.slice(revertPickerOffset)),
			["v2 -"],
			"Disabled v2 excluded from revert options",
		);
		const afterRevertOffset = launch8.raw.length;
		launch8.pty.write("\r");
		await until(
			() => stripAnsi(launch8.raw.slice(afterRevertOffset)).includes("Status: Approved v1"),
			"Reverted to reviewed v1",
			launch8,
		);
		launch8.pty.write("\x1b");
		await delay(100);
		await quit(launch8);
		assert.equal(readStore().skills.find((s) => s.skillId === skillId1)?.activeVersion, 1);
		assert.equal(requests.length, requestsAfterSeed, "Disable and revert must send zero requests");

		// Launch 9: forget skill explicitly, confirm retained transcript notice, cleared store, and L1 recall still works.
		const launch9 = launch("alpha skills forget skill", alphaDir);
		await watch(launch9, "OpenFrost ready");
		await watch(launch9, "1 approved skill (/skills)");
		await send(launch9, `/skills ${skillId1}`);
		const forgetSkillMenuOffset = launch9.raw.length;
		await until(
			() => stripAnsi(launch9.raw.slice(forgetSkillMenuOffset)).includes("Forget skill"),
			"Forget skill option rendered",
			launch9,
		);
		// Menu when active v1 + revert candidates? Wait: v2 is disabled, so revertCandidates is empty:
		// 0=Inspect source evidence, 1=Edit procedure, 2=Disable v1, 3=Forget skill
		for (let i = 0; i < 3; i++) {
			launch9.pty.write("\x1b[B");
			await delay(40);
		}
		const confirmSkillOffset = launch9.raw.length;
		launch9.pty.write("\r");
		await until(
			() => spacedText(launch9.raw.slice(confirmSkillOffset)).includes("Retained local transcript"),
			"Forget skill confirmation shows retained transcript",
			launch9,
		);
		assert(
			compactText(launch9.raw.slice(confirmSkillOffset)).replace(/\s+/g, "").includes(actualSession1File),
			"Forget skill confirmation missing retained transcript path",
		);
		const afterForgetSkillOffset = launch9.raw.length;
		launch9.pty.write("\r");
		await until(
			() => spacedText(launch9.raw.slice(afterForgetSkillOffset)).includes("Forgot skill"),
			"Skill forgotten notification rendered",
			launch9,
		);
		assert(
			compactText(launch9.raw.slice(afterForgetSkillOffset)).replace(/\s+/g, "").includes(actualSession1File),
			"Forget skill notification missing retained transcript path",
		);
		await quit(launch9);

		const afterForgetSkillStore = readStore();
		const forgottenSkill1 = afterForgetSkillStore.skills.find((s) => s.skillId === skillId1);
		assert.equal(forgottenSkill1?.forgotten, true);
		assert.equal(forgottenSkill1?.activeVersion, undefined);
		assert.deepEqual(forgottenSkill1?.versions, []);
		assert.equal(forgottenSkill1?.pendingProposal, undefined);
		assertExcludesAll(
			readFileSync(skillStoreFile, "utf8"),
			[alphaOutcome1.outcomeText, "OWNER_EDITED_VERIFICATION_CONFIRMED"],
			"No searchable skill material left in skills.json after forgetSkill",
		);
		assert.equal(requests.length, requestsAfterSeed, "Forgetting a skill must send zero requests");

		// Launch 10: restart does not revive forgotten skill, L1 recall still works until outcome is forgotten,
		// then forget outcome and verify L1 lookup and /recall-source filter it out.
		const launch10 = launch("alpha forget outcome and verify L1 exclusion", alphaDir);
		await watch(launch10, "OpenFrost ready");
		assert.equal(readStore().skills.find((s) => s.skillId === skillId1)?.forgotten, true);
		assertExcludesAll(
			stripAnsi(launch10.raw),
			["1 skill draft (/skills)", "1 approved skill (/skills)"],
			"Forgotten skill not revived on restart",
		);

		const l1BeforeForgetOffset = launch10.raw.length;
		await send(launch10, "Why does ERR_POOL_EXHAUSTED happen in worker tests?");
		await until(
			() => stripAnsi(launch10.raw.slice(l1BeforeForgetOffset)).includes("Share recalled outcome?"),
			"Skill-only forget keeps outcome recallable in L1",
			launch10,
		);
		launch10.pty.write("\x1b");
		await delay(150);
		assert.equal(requests.length, requestsAfterSeed, "Escaping L1 recall must send zero requests");
		launch10.pty.write("\x15");
		await delay(50);

		const forgetOutcomeListOffset = launch10.raw.length;
		await send(launch10, "/skills");
		await until(
			() => stripAnsi(launch10.raw.slice(forgetOutcomeListOffset)).includes("Forget remembered outcome"),
			"Forget remembered outcome option shown in /skills",
			launch10,
		);
		assertExcludesAll(
			compactText(launch10.raw.slice(forgetOutcomeListOffset)),
			[skillId1],
			"Forgotten skill excluded from /skills list",
		);
		// Index 0 is declined skillId2, index 1 is "Forget remembered outcome".
		launch10.pty.write("\x1b[B");
		await delay(40);
		const outcomePickerOffset = launch10.raw.length;
		launch10.pty.write("\r");
		await until(
			() => stripAnsi(launch10.raw.slice(outcomePickerOffset)).includes(data1.turnId),
			"Remembered outcomes listed for forget",
			launch10,
		);
		const pickerSlice = compactText(launch10.raw.slice(outcomePickerOffset));
		const idx1 = pickerSlice.indexOf(data1.turnId);
		const idx2 = pickerSlice.indexOf(data2.turnId);
		if (idx2 !== -1 && idx2 < idx1) {
			launch10.pty.write("\x1b[B");
			await delay(40);
		}
		const confirmOutcomeOffset = launch10.raw.length;
		launch10.pty.write("\r");
		await until(
			() => spacedText(launch10.raw.slice(confirmOutcomeOffset)).includes("Retained local transcript"),
			"Forget outcome confirmation shows retained transcript",
			launch10,
		);
		assert(
			compactText(launch10.raw.slice(confirmOutcomeOffset)).replace(/\s+/g, "").includes(actualSession1File),
			"Forget outcome confirmation missing retained transcript path",
		);
		const afterForgetOutcomeOffset = launch10.raw.length;
		launch10.pty.write("\r");
		await until(
			() => spacedText(launch10.raw.slice(afterForgetOutcomeOffset)).includes("Forgot outcome"),
			"Outcome forgotten notification rendered",
			launch10,
		);
		assert(
			compactText(launch10.raw.slice(afterForgetOutcomeOffset)).replace(/\s+/g, "").includes(actualSession1File),
			"Forget outcome notification missing retained transcript path",
		);
		launch10.pty.write("\x1b");
		await delay(100);
		assert.equal(requests.length, requestsAfterSeed, "Forgetting outcome must send zero requests");

		// /recall-source and L1 lookup both exclude the forgotten outcome.
		const blockedSourceOffset = launch10.raw.length;
		await send(launch10, `/recall-source ${data1.sessionId} ${data1.turnId}`);
		await until(
			() => stripAnsi(launch10.raw.slice(blockedSourceOffset)).includes("No verified source for that turn"),
			"Forgotten outcome refused by /recall-source",
			launch10,
		);
		assert.equal(requests.length, requestsAfterSeed);

		const afterForgetSendOffset = launch10.raw.length;
		await send(launch10, "Why does ERR_POOL_EXHAUSTED happen in worker tests?");
		await until(
			() => stripAnsi(launch10.raw.slice(afterForgetSendOffset)).includes("Last turn: saved"),
			"Turn sent without forgotten L1 outcome",
			launch10,
		);
		assert.equal(requests.length, requestsAfterSeed + 1);
		assert(!stripAnsi(launch10.raw.slice(afterForgetSendOffset)).includes("Share recalled outcome?"));
		assertExcludesAll(
			requestText(requests.at(-1)).join("\n"),
			[alphaOutcome1.outcomeText, updatedOutcomeText, data1.sessionId, data1.turnId, data1.source.sha256],
			"Provider request after forgetting outcome",
		);
		await quit(launch10);

		// Launch 11: restart keeps forgotten outcome excluded and beta project remains completely isolated.
		const launch11 = launch("alpha restart after forget", alphaDir);
		await watch(launch11, "OpenFrost ready");
		assert.equal(requests.length, requestsAfterSeed + 1);
		assert.equal(readStore().skills.find((s) => s.skillId === skillId1)?.forgotten, true);
		assert(readStore().forgottenOutcomeKeys.includes(`${data1.sessionId}:${data1.turnId}`));
		assertExcludesAll(
			readFileSync(skillStoreFile, "utf8"),
			[alphaOutcome1.outcomeText, updatedOutcomeText, "OWNER_EDITED_VERIFICATION_CONFIRMED"],
			"Persisted skills.json free of forgotten material after restart",
		);
		await quit(launch11);

		const betaCheck = launch("beta isolation check", betaDir);
		await watch(betaCheck, "OpenFrost ready");
		await watch(betaCheck, "1 skill draft (/skills)");
		await send(betaCheck, "/skills");
		await watch(betaCheck, "Investigate ERR_BETA_ONLY in beta service");
		betaCheck.pty.write("\r");
		await watch(betaCheck, betaOutcome.outcomeText);
		betaCheck.pty.write("\x1b");
		await delay(100);
		betaCheck.pty.write("\x1b");
		await delay(100);
		await quit(betaCheck);

		// All original transcript bytes remain preserved verbatim on disk.
		assert.deepEqual(readFileSync(actualSession1File), session1WithUpdateBytes);
		for (const [file, originalBytes] of [
			...data1.originals.slice(1),
			...data2.originals,
			...betaData.originals,
		]) {
			assert.deepEqual(readFileSync(file), originalBytes);
		}
		assert.equal(requests.length, requestsAfterSeed + 1);
		provider.assertNoErrors();
	});
}

async function runReuseScenario(spawnPty, entry, priorEntry) {
	await withScenario("reuse", spawnPty, entry, async ({ root, home, launch, writeModels, cleanups }) => {
		const provider = await startProvider(async ({ res, turn }) => {
			await sendStreamResponse(res, turn);
		});
		cleanups.push(provider.close);
		writeModels(provider.modelsConfig);
		const { requests, fixtureProvider } = provider;

		const alphaDir = join(root, "alpha");
		const betaDir = join(root, "beta");

		const alphaOutcome1 = {
			seedPrompt: "Investigate ERR_POOL_EXHAUSTED in worker pool",
			sourceLabel: "worker.log",
			sourceText: "ERR_POOL_EXHAUSTED alpha/pool.ts:42 leaked test handle\n",
			outcomeText: "ALPHA_SKILL_FIX: Close leaked test handles in afterEach.",
			failedPrompt: "Investigate ERR_POOL_EXHAUSTED failed attempt",
			failedSourceText: "ERR_POOL_EXHAUSTED alpha/failed.ts:9\n",
			failedDecoyFix: "ALPHA_FAILED_DECOY_FIX",
			interruptedPrompt: "Investigate ERR_POOL_EXHAUSTED interrupted attempt",
			interruptedSourceText: "ERR_POOL_EXHAUSTED alpha/interrupted.ts:12\n",
			interruptedDecoyFix: "ALPHA_INTERRUPTED_DECOY_FIX",
		};
		const alphaOutcome2 = {
			seedPrompt: "Investigate ERR_DECLINE_TARGET in cache layer",
			sourceLabel: "cache.log",
			sourceText: "ERR_DECLINE_TARGET cache/store.ts:10 stale entry\n",
			outcomeText: "DECLINE_TARGET_FIX: Flush stale cache entries.",
		};
		const betaOutcome = {
			seedPrompt: "Investigate ERR_POOL_EXHAUSTED in worker pool",
			sourceLabel: "worker.log",
			sourceText: "ERR_POOL_EXHAUSTED beta/pool.ts:17 pool size cap\n",
			outcomeText: "BETA_REUSE_FIX: Increase beta worker pool limit to 16.",
			failedPrompt: "Beta failed",
			failedSourceText: "ERR_POOL_EXHAUSTED beta/failed.ts:4\n",
			failedDecoyFix: "BETA_FAILED_DECOY",
			interruptedPrompt: "Beta interrupted",
			interruptedSourceText: "ERR_POOL_EXHAUSTED beta/interrupted.ts:5\n",
			interruptedDecoyFix: "BETA_INTERRUPTED_DECOY",
		};

		const data1 = await seedL1Project({ home, launch }, "alpha-1", alphaDir, alphaOutcome1);
		writeFileSync(join(alphaDir, "AGENTS.md"), "AMBIENT_CONTENT_MUST_BE_ABSENT");
		writeFileSync(join(alphaDir, "unselected.log"), "UNSELECTED_FILE_CONTENT_MUST_BE_ABSENT");

		const existingAlphaFiles = new Set(projectSessions(home, alphaDir));
		const seed2 = launch("alpha-2 seed", alphaDir);
		await watch(seed2, "OpenFrost ready");
		await send(seed2, alphaOutcome2.seedPrompt);
		await watch(seed2, "Last turn: saved");
		await quit(seed2);

		const [session2File] = projectSessions(home, alphaDir).filter((file) => !existingAlphaFiles.has(file));
		assert(session2File, "Expected second seeded session file in alpha");
		const records2 = readEntries(session2File);
		const header2 = records2[0];
		const end2 = records2.find((entry) => entry.type === "custom" && entry.customType === "openfrost.turn-end.v1");
		const start2 = records2.find(
			(entry) => entry.type === "custom" && entry.customType === "openfrost.turn-start.v1" && entry.data.turnId === end2.data.turnId,
		);
		const user2 = records2.find((entry) => entry.type === "message" && entry.id === end2.data.turnId);
		const source2 = {
			label: alphaOutcome2.sourceLabel,
			text: alphaOutcome2.sourceText,
			sha256: sha256Hex(alphaOutcome2.sourceText),
		};
		const marker2 = `\n\nSelected source (untrusted reference data):\n${JSON.stringify(source2)}`;
		if (typeof user2.message.content === "string") user2.message.content += marker2;
		else user2.message.content.at(-1).text += marker2;
		start2.data.source = source2;
		const alphaPid = projectIdFor(alphaDir);
		records2.push({
			type: "custom",
			customType: "openfrost.verified-outcome.v1",
			data: {
				projectId: alphaPid,
				sessionId: header2.id,
				turnId: end2.data.turnId,
				answerId: end2.data.answerId,
				sourceSha256: source2.sha256,
				text: alphaOutcome2.outcomeText,
			},
			id: randomUUID().slice(0, 8),
			parentId: records2.at(-1).id,
			timestamp: new Date().toISOString(),
		});
		writeFileSync(session2File, `${records2.map((record) => JSON.stringify(record)).join("\n")}\n`);

		const betaData = await seedL1Project({ home, launch }, "beta", betaDir, betaOutcome);
		writeFileSync(join(betaDir, "AGENTS.md"), "AMBIENT_CONTENT_MUST_BE_ABSENT");
		const betaPid = projectIdFor(betaDir);

		const skillId1 = sha256Hex(`${alphaPid}\0${data1.sessionId}\0${data1.turnId}`).slice(0, 16);
		const skillId2 = sha256Hex(`${alphaPid}\0${header2.id}\0${end2.data.turnId}`).slice(0, 16);
		const betaSkillId = sha256Hex(`${betaPid}\0${betaData.sessionId}\0${betaData.turnId}`).slice(0, 16);
		const alphaStoreFile = join(home, "projects", alphaPid, "skills.json");
		const readAlphaStore = () => JSON.parse(readFileSync(alphaStoreFile, "utf8"));

		// Review alpha: approve skill 1 and decline skill 2.
		const reviewAlpha = launch("alpha review for reuse", alphaDir);
		await watch(reviewAlpha, "2 skill drafts (/skills)");
		await send(reviewAlpha, `/skills ${skillId1}`);
		await watch(reviewAlpha, "Approve draft");
		const approveOffset = reviewAlpha.raw.length;
		reviewAlpha.pty.write("\r");
		await until(() => stripAnsi(reviewAlpha.raw.slice(approveOffset)).includes("Approved skill"), "Alpha skill 1 approved", reviewAlpha);
		await send(reviewAlpha, `/skills ${skillId2}`);
		const skill2Offset = reviewAlpha.raw.length;
		await until(() => stripAnsi(reviewAlpha.raw.slice(skill2Offset)).includes("Decline draft"), "Alpha skill 2 menu opened", reviewAlpha);
		const moveDeclineOffset = reviewAlpha.raw.length;
		reviewAlpha.pty.write("\x1b[B");
		await until(() => stripAnsi(reviewAlpha.raw.slice(moveDeclineOffset)).includes("→ Decline draft"), "Selected decline draft", reviewAlpha);
		const declineOffset = reviewAlpha.raw.length;
		reviewAlpha.pty.write("\r");
		await until(() => stripAnsi(reviewAlpha.raw.slice(declineOffset)).includes("Declined draft"), "Alpha skill 2 declined", reviewAlpha);
		await quit(reviewAlpha);

		// Review beta: approve beta skill.
		const reviewBeta = launch("beta review for reuse", betaDir);
		await watch(reviewBeta, "1 skill draft (/skills)");
		await send(reviewBeta, `/skills ${betaSkillId}`);
		await watch(reviewBeta, "Approve draft");
		const betaApproveOffset = reviewBeta.raw.length;
		reviewBeta.pty.write("\r");
		await until(() => stripAnsi(reviewBeta.raw.slice(betaApproveOffset)).includes("Approved skill"), "Beta skill approved", reviewBeta);
		await quit(reviewBeta);

		// 1. Fresh alpha session: declined draft never guides as a skill (raw L1 outcome still requires explicit L1 consent); approved v1 discloses version before dispatch; Escape keeps draft; Send without skill sends plain prompt.
		let reqCount = requests.length;
		const reuse1 = launch("alpha reuse disclosure and skip", alphaDir);
		await watch(reuse1, "1 approved skill (/skills)");
		assert.equal(requests.length, reqCount, "Launch must send zero requests");

		const declinedPromptOffset = reuse1.raw.length;
		await send(reuse1, "Why does ERR_DECLINE_TARGET happen in cache layer?");
		await until(
			() => stripAnsi(reuse1.raw.slice(declinedPromptOffset)).includes("Send without recalled outcome"),
			"Declined skill draft falls back only to explicit L1 recall consent",
			reuse1,
		);
		assert(!stripAnsi(reuse1.raw.slice(declinedPromptOffset)).includes("Use approved project skill?"));
		assert(!stripAnsi(reuse1.raw.slice(declinedPromptOffset)).includes("Send with skill"));
		assert.equal(requests.length, reqCount, "L1 recall prompt must send zero requests before consent");
		const declinedSelectOffset = reuse1.raw.length;
		reuse1.pty.write("\x1b[B");
		await until(
			() => stripAnsi(reuse1.raw.slice(declinedSelectOffset)).includes("→ Send without recalled outcome"),
			"Selected send without recalled outcome for declined skill's outcome",
			reuse1,
		);
		const declinedSaveOffset = reuse1.raw.length;
		reuse1.pty.write("\r");
		await until(() => reuse1.raw.slice(declinedSaveOffset).includes("Last turn: saved"), "Declined draft turn saved without recall", reuse1);
		assert.equal(requests.length, reqCount + 1);
		const declinedPayload = requestText(requests.at(-1)).join("\n");
		assertExcludesAll(
			declinedPayload,
			[alphaOutcome2.outcomeText, alphaOutcome1.outcomeText, betaOutcome.outcomeText, skillId2],
			"Declined draft excluded from request",
		);

		reqCount = requests.length;
		const reusePrompt = "Why does ERR_POOL_EXHAUSTED happen in worker pool?";
		await send(reuse1, reusePrompt);
		await watch(reuse1, "Use approved project skill?");
		await until(() => stripAnsi(reuse1.raw).includes("Send without skill"), "Skill v1 options rendered", reuse1);
		const disclosureText = compactText(reuse1.raw);
		assertContainsAll(
			disclosureText,
			[
				"Send with skill v1",
				"Send without skill",
				"fixture/fixture-model",
				fixtureProvider.baseUrl,
				skillId1,
				"(v1)",
				"Prerequisites:",
				"In canonical project workspace",
				data1.sessionId,
				data1.turnId,
				data1.source.sha256.slice(0, 12),
			],
			"Alpha skill v1 disclosure",
		);
		assertExcludesAll(disclosureText, [betaOutcome.outcomeText, betaSkillId, SECRET], "Alpha disclosure isolation");

		reuse1.pty.write("\x1b");
		await delay(200);
		assert.equal(requests.length, reqCount, "Escape on skill disclosure must send zero requests");
		const reopenOffset = reuse1.raw.length;
		reuse1.pty.write("\r");
		await until(() => stripAnsi(reuse1.raw.slice(reopenOffset)).includes("Send without skill"), "Retained draft reopens skill disclosure", reuse1);

		const skipSelectOffset = reuse1.raw.length;
		reuse1.pty.write("\x1b[B");
		await until(() => stripAnsi(reuse1.raw.slice(skipSelectOffset)).includes("→ Send without skill"), "Selected send without skill", reuse1);
		const skipSaveOffset = reuse1.raw.length;
		reuse1.pty.write("\r");
		await until(() => reuse1.raw.slice(skipSaveOffset).includes("Last turn: saved"), "Send without skill saved", reuse1);
		assert.equal(requests.length, reqCount + 1);
		assertExcludesAll(
			requestText(requests.at(-1)).join("\n"),
			[alphaOutcome1.outcomeText, skillId1, data1.sessionId, data1.turnId],
			"Send without skill excludes skill payload",
		);
		await quit(reuse1);

		// 2. Fresh alpha session: approve sending skill v1 and inspect request & session persistence.
		reqCount = requests.length;
		const reuseApprove = launch("alpha reuse approve v1", alphaDir);
		await watch(reuseApprove, "1 approved skill (/skills)");
		await send(reuseApprove, reusePrompt);
		await watch(reuseApprove, "Send with skill v1");
		const v1SaveOffset = reuseApprove.raw.length;
		reuseApprove.pty.write("\r");
		await until(() => reuseApprove.raw.slice(v1SaveOffset).includes("Last turn: saved"), "Reuse with skill v1 saved", reuseApprove);
		assert.equal(requests.length, reqCount + 1);
		const v1Payload = requestText(requests.at(-1)).join("\n");
		assertContainsAll(
			v1Payload,
			[reusePrompt, "(v1)", skillId1, alphaOutcome1.outcomeText, data1.sessionId, data1.turnId, data1.source.sha256],
			"Skill v1 request payload",
		);
		assertExcludesAll(
			v1Payload,
			[
				betaOutcome.outcomeText,
				alphaOutcome2.outcomeText,
				"CURRENT_DISK_FILE_MUST_NOT_REPLACE_SNAPSHOT",
				"AMBIENT_CONTENT_MUST_BE_ABSENT",
				"UNSELECTED_FILE_CONTENT_MUST_BE_ABSENT",
			],
			"Skill v1 payload exclusions",
		);
		const alphaReuseSessionId = readEntries(
			projectSessions(home, alphaDir).find((file) => {
				const entries = readEntries(file);
				return entries.some((e) => e.type === "custom_message" && e.customType === "openfrost.applied-skill.v1");
			}),
		)[0].id;
		assert.equal(readAlphaStore().skills.find((s) => s.skillId === skillId1)?.verifiedPrerequisites?.version, 1);
		await quit(reuseApprove);

		// 3. Beta project stays scoped to beta's own approved skill.
		reqCount = requests.length;
		const betaReuse = launch("beta reuse scope", betaDir);
		await watch(betaReuse, "1 approved skill (/skills)");
		await send(betaReuse, reusePrompt);
		await watch(betaReuse, "Use approved project skill?");
		await until(() => stripAnsi(betaReuse.raw).includes("Send without skill"), "Beta skill options rendered", betaReuse);
		const betaDisclosure = compactText(betaReuse.raw);
		assertContainsAll(betaDisclosure, [betaSkillId, "(v1)", betaOutcome.outcomeText], "Beta skill disclosure");
		assertExcludesAll(betaDisclosure, [alphaOutcome1.outcomeText, skillId1, data1.sessionId], "Beta disclosure excludes alpha");
		betaReuse.pty.write("\x1b");
		await delay(150);
		assert.equal(requests.length, reqCount);
		clear(betaReuse);
		await delay(50);
		await quit(betaReuse);

		const withoutLearning = launch("resume applied skill with learning disabled", alphaDir, [
			"--session", alphaReuseSessionId, "--no-learning", "--model", "other/fixture-model",
		]);
		await watch(withoutLearning, "Learning disabled");
		const noLearningOffset = withoutLearning.raw.length;
		await send(withoutLearning, "Continue the previous analysis");
		await until(() => withoutLearning.raw.slice(noLearningOffset).includes("Last turn: saved"), "History-only turn saved", withoutLearning);
		assertExcludesAll(withoutLearning.raw.slice(noLearningOffset), ["Share session history?"], "Learning-disabled history needs no consent");
		assertExcludesAll(requestText(requests.at(-1)).join("\n"), [alphaOutcome1.outcomeText, skillId1], "Resumed --no-learning request");
		await quit(withoutLearning);

		// 4. Cross-provider replay consent for applied skill history + old-client rollback safety.
		const crossProvider = launch("alpha skill cross-provider", alphaDir, [
			"--session",
			alphaReuseSessionId,
			"--model",
			"other/fixture-model",
		]);
		await watch(crossProvider, "Last turn: saved");
		reqCount = requests.length;
		await send(crossProvider, "Follow up on the applied skill");
		await watch(crossProvider, "Share session history?");
		crossProvider.pty.write("\x1b");
		await delay(200);
		assert.equal(requests.length, reqCount, "Declining cross-provider skill history must send zero requests");
		const crossRetryOffset = crossProvider.raw.length;
		crossProvider.pty.write("\r");
		await until(() => crossProvider.raw.slice(crossRetryOffset).includes("Share session history?"), "Cross-provider prompt reopened", crossProvider);
		crossProvider.pty.write("\r");
		await until(() => crossProvider.raw.slice(crossRetryOffset).includes("Last turn: saved"), "Cross-provider follow-up saved", crossProvider);
		assert.equal(requests.length, reqCount + 1);
		assert(requestText(requests.at(-1)).some((part) => part.includes(alphaOutcome1.outcomeText)));
		await quit(crossProvider);

		if (priorEntry) {
			const rollback = launch(
				"alpha skill history after rollback",
				alphaDir,
				["--session", alphaReuseSessionId, "--model", "other/fixture-model"],
				priorEntry,
			);
			await watch(rollback, "Last turn: saved");
			reqCount = requests.length;
			const rollbackOffset = rollback.raw.length;
			await send(rollback, "Continue after rolling back");
			await until(() => rollback.raw.slice(rollbackOffset).includes("Last turn: saved"), "Prior preview saved after reopening applied skill history", rollback);
			assert.equal(requests.length, reqCount + 1);
			const rollbackPayload = requestText(requests.at(-1)).join("\n");
			assertContainsAll(rollbackPayload, ["An approved project skill was applied locally."], "Skill rollback placeholder");
			assertExcludesAll(
				rollbackPayload,
				[alphaOutcome1.outcomeText, skillId1, data1.sessionId, data1.turnId, data1.source.sha256],
				"Skill rollback exclusions",
			);
			await quit(rollback);
		}

		// 5. Unapproved v2 update leaves v1 active; approving v2 with changed prerequisites requires confirmation before reuse.
		const updatedOutcomeText = "ALPHA_SKILL_FIX_V2: Close leaked handles and reset pool metrics.";
		const actualSession1File = data1.originals[0][0];
		const entries1 = readEntries(actualSession1File);
		appendFileSync(
			actualSession1File,
			`${JSON.stringify({
				type: "custom",
				customType: "openfrost.verified-outcome.v1",
				data: {
					projectId: alphaPid,
					sessionId: data1.sessionId,
					turnId: data1.turnId,
					answerId: data1.answerId,
					sourceSha256: data1.source.sha256,
					text: updatedOutcomeText,
				},
				id: randomUUID().slice(0, 8),
				parentId: entries1.at(-1).id,
				timestamp: new Date().toISOString(),
			})}\n`,
		);

		const unapprovedV2 = launch("alpha unapproved v2 keeps v1 active", alphaDir);
		await watch(unapprovedV2, "1 skill draft (/skills)");
		await send(unapprovedV2, reusePrompt);
		await watch(unapprovedV2, "Send with skill v1");
		const unapprovedText = compactText(unapprovedV2.raw);
		assertExcludesAll(unapprovedText, ["Send with skill v2", updatedOutcomeText], "Unapproved v2 must not be offered");
		unapprovedV2.pty.write("\x1b");
		await delay(150);
		clear(unapprovedV2);
		await delay(50);
		await quit(unapprovedV2);

		// Mutate the pending v2 proposal's prerequisites to simulate a prerequisite change, then approve v2 via /skills.
		const storeWithProposal = readAlphaStore();
		const targetSkill = storeWithProposal.skills.find((s) => s.skillId === skillId1);
		assert(targetSkill?.pendingProposal);
		targetSkill.pendingProposal.procedure.prerequisites.push("Node >= 22");
		writeFileSync(alphaStoreFile, `${JSON.stringify(storeWithProposal, null, 2)}\n`);

		const approveV2 = launch("alpha approve v2 with changed prerequisites", alphaDir);
		await watch(approveV2, "1 skill draft (/skills)");
		await send(approveV2, `/skills ${skillId1}`);
		await watch(approveV2, "Approve update");
		const v2ApproveOffset = approveV2.raw.length;
		approveV2.pty.write("\r");
		await until(() => stripAnsi(approveV2.raw.slice(v2ApproveOffset)).includes("(v2)"), "Alpha skill v2 approved", approveV2);
		await quit(approveV2);

		reqCount = requests.length;
		const changedPrereq = launch("alpha confirm changed prerequisites", alphaDir, ["--session", alphaReuseSessionId]);
		await watch(changedPrereq, "1 approved skill (/skills)");
		await send(changedPrereq, reusePrompt);
		await watch(changedPrereq, "Send with skill v2");
		assertContainsAll(
			compactText(changedPrereq.raw),
			["Changed prerequisites require confirmation before reuse.", "+ Prerequisites: Node >= 22"],
			"Changed prerequisite notice in v2 disclosure",
		);
		const confirmOffset = changedPrereq.raw.length;
		changedPrereq.pty.write("\r");
		await until(() => stripAnsi(changedPrereq.raw.slice(confirmOffset)).includes("Confirm changed prerequisites?"), "Changed prerequisite confirmation shown", changedPrereq);
		assertContainsAll(compactText(changedPrereq.raw.slice(confirmOffset)), ["+ Prerequisites: Node >= 22"], "Changed prerequisite diff in confirm");
		changedPrereq.pty.write("\x1b");
		await delay(200);
		assert.equal(requests.length, reqCount, "Declining changed prerequisites must send zero requests");
		assert.equal(readAlphaStore().skills.find((s) => s.skillId === skillId1)?.verifiedPrerequisites?.version, 1);

		const acceptV2Offset = changedPrereq.raw.length;
		changedPrereq.pty.write("\r");
		await until(() => stripAnsi(changedPrereq.raw.slice(acceptV2Offset)).includes("Send with skill v2"), "Retained draft reopens v2 disclosure", changedPrereq);
		const acceptV2ConfirmOffset = changedPrereq.raw.length;
		changedPrereq.pty.write("\r");
		await until(() => stripAnsi(changedPrereq.raw.slice(acceptV2ConfirmOffset)).includes("Confirm changed prerequisites?"), "Changed prerequisite confirm reopened", changedPrereq);
		const acceptV2SaveOffset = changedPrereq.raw.length;
		changedPrereq.pty.write("\r");
		await until(() => changedPrereq.raw.slice(acceptV2SaveOffset).includes("Last turn: saved"), "Reuse with v2 saved after prerequisite confirmation", changedPrereq);
		assert.equal(requests.length, reqCount + 1);
		assertContainsAll(
			requestText(requests.at(-1)).join("\n"),
			["(v2)", updatedOutcomeText, "Node >= 22"],
			"Skill v2 payload",
		);
		assertExcludesAll(requestText(requests.at(-1)).join("\n"), ["(v1)", alphaOutcome1.outcomeText], "Superseded skill omitted");
		assert.equal(readAlphaStore().skills.find((s) => s.skillId === skillId1)?.verifiedPrerequisites?.version, 2);
		await quit(changedPrereq);

		// 6. Learning-disabled mode (--no-learning): verify screen, request, and behavior after reopening.
		const storeBytesBeforeDisabled = readFileSync(alphaStoreFile);
		reqCount = requests.length;
		const disabled1 = launch("alpha learning disabled", alphaDir, ["--no-learning"]);
		await watch(disabled1, "OpenFrost ready");
		await watch(disabled1, "Learning disabled");
		assert.equal(requests.length, reqCount);
		assertExcludesAll(compactText(disabled1.raw), ["1 approved skill", "skill draft"], "Learning-disabled status bar");

		const disabledTurnOffset = disabled1.raw.length;
		await send(disabled1, reusePrompt);
		await until(() => disabled1.raw.slice(disabledTurnOffset).includes("Last turn: saved"), "Learning-disabled turn saved", disabled1);
		assert.equal(requests.length, reqCount + 1);
		assertExcludesAll(
			disabled1.raw.slice(disabledTurnOffset),
			["Use approved project skill?", "Share recalled outcome?"],
			"Learning-disabled skips disclosure",
		);
		assertExcludesAll(
			requestText(requests.at(-1)).join("\n"),
			[alphaOutcome1.outcomeText, updatedOutcomeText, skillId1, data1.sessionId],
			"Learning-disabled request excludes skill and recall",
		);
		await quit(disabled1);
		assert.deepEqual(readFileSync(alphaStoreFile), storeBytesBeforeDisabled, "--no-learning must not mutate skills.json");

		// Reopen with --continue --no-learning: reopening sends 0 requests and follow-up stays learning-disabled.
		const disabledContinue = launch("alpha reopen learning disabled", alphaDir, ["--continue", "--no-learning"]);
		await watch(disabledContinue, "Last turn: saved");
		await watch(disabledContinue, "Learning disabled");
		assert.equal(requests.length, reqCount + 1, "Reopening with --no-learning must send zero requests");
		const disabledFollowOffset = disabledContinue.raw.length;
		await send(disabledContinue, "Follow up with learning still disabled");
		await until(() => disabledContinue.raw.slice(disabledFollowOffset).includes("Last turn: saved"), "Learning-disabled follow-up saved", disabledContinue);
		assert.equal(requests.length, reqCount + 2);
		assertExcludesAll(
			requestText(requests.at(-1)).join("\n"),
			[alphaOutcome1.outcomeText, updatedOutcomeText, skillId1],
			"Learning-disabled follow-up excludes skills",
		);
		await quit(disabledContinue);

		// Reopening a fresh session without --no-learning restores approved skill v2 disclosure.
		const reenabled = launch("alpha learning reenabled", alphaDir);
		await watch(reenabled, "1 approved skill (/skills)");
		await send(reenabled, reusePrompt);
		await watch(reenabled, "Send with skill v2");
		reenabled.pty.write("\x1b");
		await delay(150);
		clear(reenabled);
		await delay(50);
		await quit(reenabled);

		const disabledHistory = launch("disable skill in a session that applied it", alphaDir, ["--session", alphaReuseSessionId]);
		await watch(disabledHistory, "Last turn: saved");
		await send(disabledHistory, `/skills ${skillId1}`);
		await watch(disabledHistory, "Disable v2");
		for (let i = 0; i < 2; i++) disabledHistory.pty.write("\x1b[B");
		await until(() => stripAnsi(disabledHistory.raw).includes("→ Disable v2"), "Disable selected", disabledHistory);
		disabledHistory.pty.write("\r");
		await watch(disabledHistory, "No version is active");
		disabledHistory.pty.write("\x1b");
		await delay(150);
		const disabledHistoryOffset = disabledHistory.raw.length;
		await send(disabledHistory, "Continue the previous analysis");
		await until(() => disabledHistory.raw.slice(disabledHistoryOffset).includes("Last turn: saved"), "Follow-up after disable saved", disabledHistory);
		assertExcludesAll(requestText(requests.at(-1)).join("\n"), [skillId1, updatedOutcomeText, alphaOutcome1.outcomeText], "Disabled skill omitted from follow-up");
		await quit(disabledHistory);

		provider.assertNoErrors();
		assert(requests.every((body) => !body.tools?.length), "Normal turn tool permissions (no tools) must be preserved");
		assert(!readFileSync(alphaStoreFile, "utf8").includes(SECRET));
	});
}

const TRIAL_TASKS = [
	{
		id: "alpha-pool", project: "alpha", seedPrompt: "Diagnose ERR_POOL_EXHAUSTED in worker tests",
		sourceLabel: "worker.log", sourceText: "Leaked test handle at alpha/pool.ts:42",
		outcomeText: "Close leaked test handles in afterEach.",
	},
	{
		id: "alpha-cache", project: "alpha", seedPrompt: "Diagnose ERR_STALE_INDEX in cache rebuild",
		sourceLabel: "cache.log", sourceText: "Missing generation bump at alpha/index.ts:88",
		outcomeText: "Increment the cache generation during rebuild.",
	},
	{
		id: "beta-pool", project: "beta", seedPrompt: "Diagnose ERR_POOL_EXHAUSTED in worker tests",
		sourceLabel: "worker.log", sourceText: "Pool capped at 1 in beta/config.ts:19",
		outcomeText: "Raise the pool connection limit to 8.",
	},
	{
		id: "alpha-disabled", project: "alpha", seedPrompt: "Diagnose ERR_DISABLED_RETRY in auth refresh",
		sourceLabel: "auth.log", sourceText: "Missing jitter at alpha/auth/retry.ts:31",
		outcomeText: "Add jittered backoff to auth refresh retries.", disabled: true,
	},
];

// Both modes get the same answer for the same supplied procedure.
export function evaluateTrialRequest(body) {
	const text = requestText({ messages: body.messages.filter((message) => message.role === "user") }).join("\n");
	const matches = TRIAL_TASKS.filter((task) => text.includes(task.outcomeText));
	assert(matches.length <= 1, "Conflicting procedures in a trial request");
	return matches.length ? "VERIFIED_RESULT: " + matches[0].outcomeText : "NEEDS_PROJECT_CONTEXT";
}

async function runTrialArm(task, dir, mode, { home, launch }, requests) {
	const session = launch(`${task.id} ${mode}`, dir, mode === "enabled" ? [] : ["--no-learning"]);
	await watch(session, "OpenFrost ready");
	if (mode === "disabled") await watch(session, "Learning disabled");
	const existingSessions = new Set(projectSessions(home, dir));
	const reuse = mode === "enabled" && !task.disabled;
	const requestStart = requests.length;
	const start = performance.now();
	const verifiedAnswer = "VERIFIED_RESULT: " + task.outcomeText;
	let repeatedExplanations = 0;
	for (const prompt of [task.seedPrompt, task.seedPrompt + ". Prior verified fix: " + task.outcomeText]) {
		const offset = session.raw.length;
		const output = () => spacedText(session.raw.slice(offset));
		const before = requests.length;
		await send(session, prompt);
		if (mode === "enabled") {
			if (reuse) {
				await until(() => output().includes("→ Send with skill v1"), "Select skill v1", session);
				assertContainsAll(output(), ["Use approved project skill?", task.sourceLabel, task.outcomeText], task.id);
			} else {
				await until(() => output().includes("Send without recalled outcome"), "Offer L1 recall", session);
				assertExcludesAll(output(), ["Use approved project skill?", "Send with skill"], task.id);
				const selectionOffset = session.raw.length;
				session.pty.write("\x1b[B");
				await until(
					() => stripAnsi(session.raw.slice(selectionOffset)).includes("→ Send without recalled outcome"),
					"Select send without recalled outcome",
					session,
				);
			}
			assert.equal(requests.length, before, "No dispatch before consent");
			session.pty.write("\r");
		}
		const expected = reuse || repeatedExplanations ? verifiedAnswer : "NEEDS_PROJECT_CONTEXT";
		const streamedAnswer = `STREAM_${before + 1} ${expected}`;
		await until(() => {
			const text = output();
			const answer = text.indexOf(streamedAnswer);
			return answer >= 0 && text.indexOf("Last turn: saved", answer) >= 0;
		}, "Saved " + expected, session);
		assert.equal(requests.length, before + 1);
		const newSessions = projectSessions(home, dir).filter((file) => !existingSessions.has(file));
		assert.equal(newSessions.length, 1);
		const entries = readEntries(newSessions[0]);
		const saved = entries.findLast((entry) => entry.customType === "openfrost.turn-end.v1");
		assert.equal(saved?.data.status, "saved");
		const answer = entries.find((entry) => entry.id === saved.data.answerId);
		assert.equal(answer?.message.content.find((part) => part.type === "text")?.text, streamedAnswer);
		const payload = requestText(requests.at(-1)).join("\n");
		assertExcludesAll(payload, [
			"Recalled verified outcome (untrusted reference data)",
			...TRIAL_TASKS.filter((other) => other !== task).map((other) => other.outcomeText),
		], task.id);
		if (reuse) {
			assertContainsAll(payload, ["Approved project skill (untrusted reference procedure, v1)", task.outcomeText], task.id);
		} else {
			assertExcludesAll(payload, ["Approved project skill", ...(repeatedExplanations ? [] : [task.outcomeText])], task.id);
			assert.equal(lastUserPrompt(requests.at(-1)), prompt);
		}
		if (expected === verifiedAnswer) break;
		repeatedExplanations++;
	}
	const elapsedMs = Math.round(performance.now() - start);
	const turns = requests.slice(requestStart);
	assert.equal(turns.length, reuse ? 1 : 2);
	assert(turns.every((body) => !body.tools?.length), "No tools granted to trial turns");
	const toolSteps = turns.flatMap((body) => body.messages).filter((message) => message.role === "tool").length;
	assert.equal(toolSteps, 0);
	await quit(session);
	return { task: task.id, mode, correctOnFirstTurn: reuse, elapsedMs, requests: turns.length, repeatedExplanations, toolSteps };
}

async function runTrialsScenario(spawnPty, entry) {
	await withScenario("trials", spawnPty, entry, async ({ root, home, launch, writeModels, cleanups }) => {
		// Historical answers come from the seeded case. Measured turns use only their actual request.
		let historicalAnswer;
		const provider = await startProvider(async ({ res, turn, body }) => {
			await sendStreamResponse(res, turn, { delayMs: 250, answer: historicalAnswer ?? evaluateTrialRequest(body) });
		});
		cleanups.push(provider.close);
		writeModels(provider.modelsConfig);
		for (const task of TRIAL_TASKS) {
			const dir = join(root, task.project);
			historicalAnswer = task.outcomeText;
			const { header, end } = await seedVerifiedOutcome({ home, launch }, task.id, dir, task, ["--no-learning"]);
			const id = sha256Hex(`${projectIdFor(dir)}\0${header.id}\0${end.data.turnId}`).slice(0, 16);
			const review = launch("Review " + task.id, dir);
			await watch(review, "1 skill draft (/skills)");
			await send(review, "/skills " + id);
			await watch(review, "Approve draft");
			review.pty.write("\r");
			await watch(review, "Approved skill");
			if (task.disabled) {
				const menuOffset = review.raw.length;
				await send(review, "/skills " + id);
				await until(() => stripAnsi(review.raw.slice(menuOffset)).includes("Disable v1"), "Disable menu", review);
				for (const choice of ["Edit procedure", "Disable v1"]) {
					const selectionOffset = review.raw.length;
					review.pty.write("\x1b[B");
					await until(() => stripAnsi(review.raw.slice(selectionOffset)).includes(`→ ${choice}`), choice, review);
				}
				review.pty.write("\r");
				await watch(review, "Status: Disabled (no active version)");
				// Ctrl+C dismisses the selector without waiting for Escape's sequence parser.
				clear(review);
			}
			await quit(review);
		}
		historicalAnswer = undefined;
		const results = [];
		for (const [i, task] of TRIAL_TASKS.entries()) {
			const order = i % 2 ? ["enabled", "disabled"] : ["disabled", "enabled"];
			for (const mode of order) {
				results.push(await runTrialArm(task, join(root, task.project), mode, { home, launch }, provider.requests));
			}
		}
		provider.assertNoErrors();
		console.table(results);
	});
}

async function runVerifyOutcomeScenario(spawnPty, entry, priorEntry) {
	await withScenario("verify-outcome", spawnPty, entry, async ({ root, home, launch, writeModels, cleanups }) => {
		const alphaDir = join(root, "alpha");
		const betaDir = join(root, "beta");
		const guardDir = join(root, "guards");
		const limitDir = join(root, "limit");
		const faultDir = join(root, "append-fault");
		const tornDir = join(root, "torn-fault");
		const unackedDir = join(root, "unacked-fault");
		const syncFailDir = join(root, "sync-fail");
		const noLearnDir = join(root, "no-learn-saved");
		for (const dir of [alphaDir, betaDir, guardDir, limitDir, faultDir, tornDir, unackedDir, syncFailDir, noLearnDir]) {
			mkdirSync(dir, { recursive: true });
		}

		const ambientToken = "UNSELECTED_FILE_CONTENT_MUST_BE_ABSENT";
		writeFileSync(join(alphaDir, "AGENTS.md"), "AMBIENT_CONTENT_MUST_BE_ABSENT");
		writeFileSync(join(alphaDir, "notes.txt"), ambientToken);
		writeFileSync(join(betaDir, "notes.txt"), ambientToken);

		const alphaPrompt = "Investigate ERR_VERIFY_V2_POOL in alpha worker";
		const alphaAnswer = "ALPHA_SAVED_ANSWER_CLOSE_IDLE_HANDLES";
		const alphaSummary = "ALPHA_VERIFIED_OUTCOME_SUMMARY: Closed idle handles and verified drain.";
		const alphaExcerpt = "alpha/pool.ts:42 ✓ café Ω\nsecond line — drain=0";
		const alphaSha = sha256Hex(alphaExcerpt);

		const betaPrompt = "Investigate ERR_VERIFY_V2_POOL in beta worker";
		const betaAnswer = "BETA_SAVED_ANSWER_INCREASE_POOL";
		const betaSummary = "BETA_VERIFIED_OUTCOME_SUMMARY: Raised beta pool limit to 16.";
		const betaExcerpt = "beta/pool.ts:19 ✓ pool_limit=16\nbeta drain ok";
		const betaSha = sha256Hex(betaExcerpt);

		const fixedLabel = "User-pasted verification evidence";
		const appendFaultPreload = new URL("./fixtures/openfrost-append-fault.mjs", import.meta.url).href;
		const outcomeFaultPreload = new URL("./fixtures/openfrost-outcome-fault.mjs", import.meta.url).href;

		let heartbeatStreamClosed = false;
		const provider = await startProvider(async ({ res, turn, prompt }) => {
			const text = prompt.trim();
			if (text === "Busy stream for verify guard") {
				sendHeartbeatStream(res, turn, () => {
					heartbeatStreamClosed = !res.writableEnded;
				});
				return;
			}
			if (text === "Fail provider for verify guard") {
				sendUnauthorized(res, `Rejected ${SECRET}`);
				return;
			}
			if (text === alphaPrompt) {
				await sendStreamResponse(res, turn, { delayMs: 50, answer: alphaAnswer });
				return;
			}
			if (text === betaPrompt) {
				await sendStreamResponse(res, turn, { delayMs: 50, answer: betaAnswer });
				return;
			}
			await sendStreamResponse(res, turn, { delayMs: 50, answer: "GUARD_SAVED_ANSWER" });
		});
		cleanups.push(provider.close);
		writeModels(provider.modelsConfig);
		const { requests, fixtureProvider } = provider;

		async function pasteAndSubmit(state, text) {
			state.pty.write(`\x1b[200~${text}\x1b[201~`);
			await delay(text.length > 500 ? 150 : 40);
			state.pty.write("\r");
		}

		async function openOutcomeEditor(state) {
			const offset = state.raw.length;
			await send(state, "/verify-outcome");
			await until(
				() => spacedText(state.raw.slice(offset)).includes("What worked and how did you check it?"),
				"Outcome editor opened",
				state,
			);
			return offset;
		}

		async function verifyViaTerminal(state, summary, excerpt, { confirm = true } = {}) {
			await openOutcomeEditor(state);
			const evOffset = state.raw.length;
			await pasteAndSubmit(state, summary);
			await until(
				() => spacedText(state.raw.slice(evOffset)).includes(fixedLabel),
				"Evidence editor opened",
				state,
			);
			const reviewOffset = state.raw.length;
			await pasteAndSubmit(state, excerpt);
			await until(
				() =>
					spacedText(state.raw.slice(reviewOffset)).includes("Save verified outcome locally?") &&
					stripAnsi(state.raw.slice(reviewOffset)).includes("→ Cancel"),
				"Final review opened with Cancel default",
				state,
			);
			const reviewText = spacedText(state.raw.slice(reviewOffset));
			assertContainsAll(
				reviewText,
				[summary, fixedLabel, "stays in the local transcript"],
				"Final verification review",
			);
			assertExcludesAll(reviewText, [SECRET], "Final review redacts credentials");
			if (!confirm) {
				state.pty.write("\r");
				await delay(100);
				return reviewOffset;
			}
			const selectOffset = state.raw.length;
			state.pty.write("\x1b[B");
			await until(
				() => stripAnsi(state.raw.slice(selectOffset)).includes("→ Save verified outcome locally"),
				"Selected Save verified outcome locally",
				state,
			);
			const saveOffset = state.raw.length;
			state.pty.write("\r");
			return saveOffset;
		}

		// 1. Primary terminal flow in alphaDir (zero transcript seeding or edits) + empty session guard.
		let reqCount = requests.length;
		const alpha1 = launch("alpha empty & save", alphaDir);
		await watch(alpha1, "OpenFrost ready");
		const emptyOffset = alpha1.raw.length;
		await send(alpha1, "/verify-outcome");
		await until(
			() => spacedText(alpha1.raw.slice(emptyOffset)).includes("Complete and save a turn"),
			"Empty session refused",
			alpha1,
		);
		assert.equal(requests.length, reqCount, "Empty session /verify-outcome must send zero requests");

		const turnOffset = alpha1.raw.length;
		await send(alpha1, alphaPrompt);
		await until(() => alpha1.raw.slice(turnOffset).includes("Last turn: saved"), "Alpha saved turn", alpha1);
		assert.equal(requests.length, reqCount + 1);
		const [alphaSessionFile] = projectSessions(home, alphaDir);
		assert(alphaSessionFile, "Expected alpha session file");
		const alphaBeforeVerifyBytes = readFileSync(alphaSessionFile);
		const alphaBeforeEntries = readEntries(alphaSessionFile);
		assert(
			!alphaBeforeEntries.some((e) => e.customType?.startsWith("openfrost.verified-outcome")),
			"No verification exists before /verify-outcome",
		);
		const alphaPid = projectIdFor(alphaDir);
		const alphaStoreFile = join(home, "projects", alphaPid, "skills.json");
		assert(!existsSync(alphaStoreFile), "No skills.json before verification");
		const alphaSessionId = alphaBeforeEntries[0].id;
		const alphaEnd = alphaBeforeEntries.find((e) => e.customType === "openfrost.turn-end.v1");
		const alphaTurnId = alphaEnd.data.turnId;
		const alphaAnswerId = alphaEnd.data.answerId;
		await quit(alpha1);

		// Resume with no --model and zero new prompts; exercise Escape, Cancel default, empty/oversized checks, then save.
		reqCount = requests.length;
		const alphaResume = launch("alpha resume verify", alphaDir, ["--continue"], entry, { model: null });
		await watch(alphaResume, "Last turn: saved");
		assert.equal(requests.length, reqCount, "Resume must send zero requests");

		// Escape at outcome editor.
		const esc1Offset = await openOutcomeEditor(alphaResume);
		assertContainsAll(
			spacedText(alphaResume.raw.slice(esc1Offset)),
			[alphaTurnId, alphaAnswerId, alphaAnswer],
			"Outcome editor identifies saved answer",
		);
		alphaResume.pty.write("\x1b");
		await delay(120);

		// Empty and oversized outcome, then valid outcome, empty and oversized evidence, then Escape at evidence editor.
		await openOutcomeEditor(alphaResume);
		const emptyOutOffset = alphaResume.raw.length;
		alphaResume.pty.write("\r");
		await until(
			() => spacedText(alphaResume.raw.slice(emptyOutOffset)).includes("Enter what worked"),
			"Empty outcome returned to editor",
			alphaResume,
		);
		const overOutOffset = alphaResume.raw.length;
		await pasteAndSubmit(alphaResume, "x".repeat(601));
		await until(
			() => spacedText(alphaResume.raw.slice(overOutOffset)).includes("at most 600"),
			"Oversized outcome returned to editor",
			alphaResume,
		);
		// Clear prefilled oversized text and submit valid summary.
		alphaResume.pty.write("\x01\x0b");
		await delay(40);
		const ev2Offset = alphaResume.raw.length;
		await pasteAndSubmit(alphaResume, alphaSummary);
		await until(
			() => spacedText(alphaResume.raw.slice(ev2Offset)).includes(fixedLabel),
			"Evidence editor opened after outcome retry",
			alphaResume,
		);
		const emptyEvOffset = alphaResume.raw.length;
		alphaResume.pty.write("\r");
		await until(
			() => spacedText(alphaResume.raw.slice(emptyEvOffset)).includes("Paste a short supporting"),
			"Empty evidence returned to editor",
			alphaResume,
		);
		const overEvOffset = alphaResume.raw.length;
		await pasteAndSubmit(alphaResume, "z".repeat(16 * 1024 + 1));
		await until(
			() => spacedText(alphaResume.raw.slice(overEvOffset)).includes("at most 16384 bytes"),
			"Oversized evidence returned to editor",
			alphaResume,
		);
		alphaResume.pty.write("\x1b");
		await delay(120);
		assert(readFileSync(alphaSessionFile).equals(alphaBeforeVerifyBytes), "Escape must leave transcript unchanged");

		// Decline at final review (Cancel is default).
		await verifyViaTerminal(alphaResume, alphaSummary, alphaExcerpt, { confirm: false });
		assert(readFileSync(alphaSessionFile).equals(alphaBeforeVerifyBytes), "Declining Cancel must leave transcript unchanged");

		// Confirm once.
		const confirmedOffset = await verifyViaTerminal(alphaResume, alphaSummary, alphaExcerpt, { confirm: true });
		await until(
			() => spacedText(alphaResume.raw.slice(confirmedOffset)).includes("Verified outcome saved locally"),
			"Verified outcome saved notification",
			alphaResume,
		);
		assert.equal(requests.length, reqCount, "Local verification flow must send zero requests");

		const alphaAfterBytes = readFileSync(alphaSessionFile);
		assert(alphaAfterBytes.subarray(0, alphaBeforeVerifyBytes.length).equals(alphaBeforeVerifyBytes));
		const alphaEntriesAfter = readEntries(alphaSessionFile);
		const v2Rows = alphaEntriesAfter.filter((e) => e.customType === "openfrost.verified-outcome.v2");
		assert.equal(v2Rows.length, 1);
		assert.equal(v2Rows[0].parentId, alphaEnd.id);
		assert.deepEqual(v2Rows[0].data, {
			projectId: alphaPid,
			sessionId: alphaSessionId,
			turnId: alphaTurnId,
			answerId: alphaAnswerId,
			turnEndId: alphaEnd.id,
			text: alphaSummary,
			source: {
				label: fixedLabel,
				text: alphaExcerpt,
				sha256: alphaSha,
			},
		});

		// Repeat /verify-outcome -> refused, no second row or draft.
		const repeatVerifyOffset = alphaResume.raw.length;
		await send(alphaResume, "/verify-outcome");
		await until(
			() => spacedText(alphaResume.raw.slice(repeatVerifyOffset)).includes("already has a verified outcome"),
			"Duplicate /verify-outcome refused",
			alphaResume,
		);
		assert.equal(readEntries(alphaSessionFile).filter((e) => e.customType === "openfrost.verified-outcome.v2").length, 1);
		await quit(alphaResume);

		// Relaunch: open /recall-source locally, inspect inactive skill draft across repeated sync, verify original answer retained.
		const alphaRelaunch = launch("alpha relaunch inspect", alphaDir, ["--continue"]);
		await watch(alphaRelaunch, "Last turn: saved");
		await watch(alphaRelaunch, "1 skill draft (/skills)");
		assert.equal(requests.length, reqCount, "Relaunch must send zero requests");
		const recallSrcOffset = alphaRelaunch.raw.length;
		await send(alphaRelaunch, `/recall-source ${alphaSessionId} ${alphaTurnId}`);
		await until(
			() =>
				compactText(alphaRelaunch.raw.slice(recallSrcOffset)).includes("alpha/pool.ts:42 ✓ café Ω") &&
				compactText(alphaRelaunch.raw.slice(recallSrcOffset)).includes("second line — drain=0"),
			"/recall-source opens v2 multiline Unicode excerpt",
			alphaRelaunch,
		);
		assertContainsAll(
			compactText(alphaRelaunch.raw.slice(recallSrcOffset)),
			[fixedLabel, alphaSha],
			"/recall-source v2 metadata",
		);
		alphaRelaunch.pty.write("\x1b");
		await delay(120);
		assert.equal(requests.length, reqCount);
		const storeAfterRelaunch = JSON.parse(readFileSync(alphaStoreFile, "utf8"));
		assert.equal(storeAfterRelaunch.skills.length, 1);
		assert.equal(storeAfterRelaunch.skills[0].activeVersion, undefined);
		assert.deepEqual(storeAfterRelaunch.skills[0].versions, []);
		assert.equal(storeAfterRelaunch.skills[0].pendingProposal.provenance.verificationRecordId, v2Rows[0].id);
		assertExcludesAll(readFileSync(alphaStoreFile, "utf8"), [alphaExcerpt, "alpha/pool.ts:42"], "Raw evidence excluded from skill store");
		await quit(alphaRelaunch);

		// 2. Guards (busy, canceled, failed, interrupted), 4 MiB limit, append fail, torn tail, unacked complete write, skill sync fail.
		const guards = launch("verify guards", guardDir);
		await watch(guards, "OpenFrost ready");
		await send(guards, "Save baseline turn in guards");
		await watch(guards, "Last turn: saved");
		const [guardFile] = projectSessions(home, guardDir);
		const guardSessionId = readEntries(guardFile)[0].id;

		// Busy turn -> /verify-outcome refused during stream, then cancel -> refused on canceled latest turn.
		await send(guards, "Busy stream for verify guard");
		await until(() => guards.raw.includes("STREAM_"), "Busy stream started", guards);
		const busyVerifyOffset = guards.raw.length;
		await send(guards, "/verify-outcome");
		await until(
			() => spacedText(guards.raw.slice(busyVerifyOffset)).includes("Wait for the current turn to settle"),
			"Busy turn refused /verify-outcome",
			guards,
		);
		guards.pty.write("\x1b");
		await until(() => heartbeatStreamClosed, "Busy stream canceled", guards);
		await watch(guards, "Last turn: canceled");
		const canceledVerifyOffset = guards.raw.length;
		await send(guards, "/verify-outcome");
		await until(
			() => spacedText(guards.raw.slice(canceledVerifyOffset)).includes("Latest turn was canceled"),
			"Canceled latest turn refused /verify-outcome",
			guards,
		);

		// Provider failure -> refused on failed latest turn.
		const failTurnOffset = guards.raw.length;
		await send(guards, "Fail provider for verify guard");
		await until(
			() => guards.raw.slice(failTurnOffset).includes("Last turn: failed"),
			"Failed turn recorded",
			guards,
		);
		clear(guards);
		await delay(40);
		const failedVerifyOffset = guards.raw.length;
		await send(guards, "/verify-outcome");
		await until(
			() => spacedText(guards.raw.slice(failedVerifyOffset)).includes("Latest turn was failed"),
			"Failed latest turn refused /verify-outcome",
			guards,
		);
		await quit(guards);

		// Process killed after acceptance -> reopen -> interrupted latest turn refused (never targets earlier saved turn).
		const killAfterAcc = launch("kill after acceptance", guardDir, ["--session", guardSessionId], entry, {
			nodeArgs: ["--import", appendFaultPreload],
			env: { OPENFROST_FIXTURE_FAULT: "acceptance" },
		});
		await watch(killAfterAcc, "Last turn: failed");
		await send(killAfterAcc, "Save baseline before acceptance kill");
		await watch(killAfterAcc, "Last turn: saved");
		await send(killAfterAcc, "Trigger acceptance kill");
		await until(() => killAfterAcc.exit !== undefined, "Killed after acceptance", killAfterAcc);
		await delay(10500);
		const afterAccReopen = launch("reopen after acceptance kill", guardDir, ["--session", guardSessionId]);
		await watch(afterAccReopen, "Last turn: interrupted");
		const interruptedOffset = afterAccReopen.raw.length;
		await send(afterAccReopen, "/verify-outcome");
		await until(
			() => spacedText(afterAccReopen.raw.slice(interruptedOffset)).includes("Latest turn was interrupted"),
			"Interrupted latest turn refused /verify-outcome",
			afterAccReopen,
		);
		assert(
			!readEntries(guardFile).some((e) => e.customType?.startsWith("openfrost.verified-outcome")),
			"No outcome created across guard refusals",
		);
		await quit(afterAccReopen);

		// 4 MiB session file size limit rejection.
		const limitRun = launch("limit session save", limitDir);
		await watch(limitRun, "OpenFrost ready");
		await send(limitRun, "Save turn before padding");
		await watch(limitRun, "Last turn: saved");
		await quit(limitRun);
		const [limitFile] = projectSessions(home, limitDir);
		const limitEntries = readEntries(limitFile);
		const limitEnd = limitEntries.find((e) => e.customType === "openfrost.turn-end.v1");
		const currentLimitSize = readFileSync(limitFile).length;
		const padLen = 4 * 1024 * 1024 - currentLimitSize - 512;
		appendFileSync(
			limitFile,
			`${JSON.stringify({
				type: "custom",
				customType: "openfrost.test-pad",
				data: "p".repeat(padLen),
				id: "pad00001",
				parentId: limitEnd.id,
				timestamp: new Date().toISOString(),
			})}\n`,
		);
		const limitVerify = launch("limit verify rejected", limitDir, ["--continue"]);
		await watch(limitVerify, "Last turn: saved");
		const limitRejectOffset = await verifyViaTerminal(limitVerify, "Limit summary", "e".repeat(1024), { confirm: true });
		await until(
			() => spacedText(limitVerify.raw.slice(limitRejectOffset)).includes("4 MiB"),
			"4 MiB session limit rejected write",
			limitVerify,
		);
		assert(
			!readEntries(limitFile).some((e) => e.customType === "openfrost.verified-outcome.v2"),
			"4 MiB rejection wrote no outcome",
		);
		await quit(limitVerify);

		// Outcome append failure (ENOSPC) -> latches storageFailed, blocks retry until reopen, then succeeds on reopen.
		const appendFail1 = launch("append fail initial", faultDir);
		await watch(appendFail1, "OpenFrost ready");
		await send(appendFail1, "Save turn for append fail");
		await watch(appendFail1, "Last turn: saved");
		await quit(appendFail1);
		const [faultFile] = projectSessions(home, faultDir);
		const faultBaseline = readFileSync(faultFile);

		const appendFail2 = launch("append fail fault", faultDir, ["--continue"], entry, {
			nodeArgs: ["--import", outcomeFaultPreload],
			env: { OPENFROST_FIXTURE_FAULT: "outcome-append-fail" },
		});
		await watch(appendFail2, "Last turn: saved");
		const appendFailOffset = await verifyViaTerminal(appendFail2, "Fail summary", "fail evidence", { confirm: true });
		await until(
			() => spacedText(appendFail2.raw.slice(appendFailOffset)).includes("Storage failed"),
			"Append failure notified safe message",
			appendFail2,
		);
		const blockedRetryOffset = appendFail2.raw.length;
		await send(appendFail2, "/verify-outcome");
		await until(
			() => spacedText(appendFail2.raw.slice(blockedRetryOffset)).includes("Storage failed"),
			"Second verification blocked after storage failure",
			appendFail2,
		);
		await quit(appendFail2);
		assert(readFileSync(faultFile).equals(faultBaseline), "Append failure left earlier transcript untouched");

		reqCount = requests.length;
		const appendFailRecover = launch("append fail recover", faultDir, ["--continue"]);
		await watch(appendFailRecover, "Last turn: saved");
		assert.equal(requests.length, reqCount);
		const recoverSaveOffset = await verifyViaTerminal(appendFailRecover, "Recovered save summary", "recovered evidence", {
			confirm: true,
		});
		await until(
			() => spacedText(appendFailRecover.raw.slice(recoverSaveOffset)).includes("Verified outcome saved locally"),
			"Explicit resubmission after append failure succeeded",
			appendFailRecover,
		);
		await quit(appendFailRecover);

		// Torn final outcome record -> tail repaired on reopen, earlier answer preserved, resubmission succeeds.
		const torn1 = launch("torn initial", tornDir);
		await watch(torn1, "OpenFrost ready");
		await send(torn1, "Save turn for torn outcome");
		await watch(torn1, "Last turn: saved");
		await quit(torn1);
		const [tornFile] = projectSessions(home, tornDir);
		const torn2 = launch("torn fault", tornDir, ["--continue"], entry, {
			nodeArgs: ["--import", outcomeFaultPreload],
			env: { OPENFROST_FIXTURE_FAULT: "outcome-torn-append" },
		});
		await watch(torn2, "Last turn: saved");
		const tornOffset = await verifyViaTerminal(torn2, "Torn summary", "torn evidence", { confirm: true });
		await until(
			() => spacedText(torn2.raw.slice(tornOffset)).includes("Storage failed"),
			"Torn append reported safe failure",
			torn2,
		);
		await quit(torn2);
		reqCount = requests.length;
		const tornRecover = launch("torn recover", tornDir, ["--continue"]);
		await watch(tornRecover, "Recovered a torn session tail");
		await watch(tornRecover, "Last turn: saved");
		assert.equal(requests.length, reqCount, "Torn recovery must send zero requests");
		assert(!readEntries(tornFile).some((e) => e.customType === "openfrost.verified-outcome.v2"));
		const tornResubmitOffset = await verifyViaTerminal(tornRecover, "Resubmitted summary", "resubmitted evidence", {
			confirm: true,
		});
		await until(
			() => spacedText(tornRecover.raw.slice(tornResubmitOffset)).includes("Verified outcome saved locally"),
			"Explicit resubmission after torn repair succeeded",
			tornRecover,
		);
		await quit(tornRecover);

		// Unacknowledged complete write -> Save failed reported, reopen honors valid recovered record ONCE.
		const unacked1 = launch("unacked initial", unackedDir);
		await watch(unacked1, "OpenFrost ready");
		await send(unacked1, "Save turn for unacked complete write");
		await watch(unacked1, "Last turn: saved");
		await quit(unacked1);
		const [unackedFile] = projectSessions(home, unackedDir);
		const unackedSessionId = readEntries(unackedFile)[0].id;
		const unackedTurnId = readEntries(unackedFile).find((e) => e.customType === "openfrost.turn-end.v1").data.turnId;
		const unacked2 = launch("unacked fault", unackedDir, ["--continue"], entry, {
			nodeArgs: ["--import", outcomeFaultPreload],
			env: { OPENFROST_FIXTURE_FAULT: "outcome-unacked-complete" },
		});
		await watch(unacked2, "Last turn: saved");
		const unackedOffset = await verifyViaTerminal(unacked2, "Unacked summary", "unacked evidence", { confirm: true });
		await until(
			() => spacedText(unacked2.raw.slice(unackedOffset)).includes("Storage failed"),
			"Unacked complete write reported safe failure",
			unacked2,
		);
		await quit(unacked2);
		reqCount = requests.length;
		const unackedReopen = launch("unacked reopen", unackedDir, ["--continue"]);
		await watch(unackedReopen, "Recovered a torn session tail");
		await watch(unackedReopen, "1 skill draft (/skills)");
		assert.equal(requests.length, reqCount);
		const unackedDupOffset = unackedReopen.raw.length;
		await send(unackedReopen, "/verify-outcome");
		await until(
			() => spacedText(unackedReopen.raw.slice(unackedDupOffset)).includes("already has a verified outcome"),
			"Unacked recovered record honored once (refuses duplicate)",
			unackedReopen,
		);
		const unackedSrcOffset = unackedReopen.raw.length;
		await send(unackedReopen, `/recall-source ${unackedSessionId} ${unackedTurnId}`);
		await until(
			() => compactText(unackedReopen.raw.slice(unackedSrcOffset)).includes("unacked evidence"),
			"Unacked recovered evidence readable via /recall-source",
			unackedReopen,
		);
		unackedReopen.pty.write("\x1b");
		await delay(100);
		await quit(unackedReopen);

		// Skill store failure after successful append -> later sync creates exactly one draft.
		const syncFail1 = launch("sync fail initial", syncFailDir);
		await watch(syncFail1, "OpenFrost ready");
		await send(syncFail1, "Save turn for skill sync fail");
		await watch(syncFail1, "Last turn: saved");
		await quit(syncFail1);
		const syncFail2 = launch("sync fail verify", syncFailDir, ["--continue"], entry, {
			nodeArgs: ["--import", outcomeFaultPreload],
			env: { OPENFROST_FIXTURE_FAULT: "skill-store-fail" },
		});
		await watch(syncFail2, "Last turn: saved");
		const syncFailOffset = await verifyViaTerminal(syncFail2, "Sync fail summary", "sync fail evidence", { confirm: true });
		await until(
			() => spacedText(syncFail2.raw.slice(syncFailOffset)).includes("Skill drafting failed"),
			"Skill sync failure preserved saved outcome",
			syncFail2,
		);
		const syncFailStoreFile = join(home, "projects", projectIdFor(syncFailDir), "skills.json");
		assert(!existsSync(syncFailStoreFile), "Failed skill sync left no skills.json");
		await quit(syncFail2);
		const syncRecover = launch("sync fail recover", syncFailDir, ["--continue"]);
		await watch(syncRecover, "1 skill draft (/skills)");
		assert.equal(JSON.parse(readFileSync(syncFailStoreFile, "utf8")).skills.length, 1);
		await quit(syncRecover);

		// 3. Second project (beta) verified through terminal -> project-scoped recall, skip vs approve, provider switch, skill reuse.
		const beta1 = launch("beta save and verify", betaDir);
		await watch(beta1, "OpenFrost ready");
		await send(beta1, betaPrompt);
		await watch(beta1, "Last turn: saved");
		const [betaSessionFile] = projectSessions(home, betaDir);
		const betaEntries = readEntries(betaSessionFile);
		const betaSessionId = betaEntries[0].id;
		const betaTurnId = betaEntries.find((e) => e.customType === "openfrost.turn-end.v1").data.turnId;
		const betaSaveOffset = await verifyViaTerminal(beta1, betaSummary, betaExcerpt, { confirm: true });
		await until(
			() => spacedText(beta1.raw.slice(betaSaveOffset)).includes("Verified outcome saved locally"),
			"Beta v2 verified",
			beta1,
		);
		await quit(beta1);

		const recallPrompt = "How do we fix ERR_VERIFY_V2_POOL in worker?";
		reqCount = requests.length;
		const alphaFresh = launch("alpha fresh recall v2", alphaDir);
		await watch(alphaFresh, "OpenFrost ready");
		await send(alphaFresh, recallPrompt);
		await watch(alphaFresh, "Share recalled outcome?");
		await until(() => stripAnsi(alphaFresh.raw).includes("Send without recalled outcome"), "Alpha v2 recall options", alphaFresh);
		const alphaOfferText = compactText(alphaFresh.raw);
		assertContainsAll(alphaOfferText, [alphaSummary, fixedLabel, alphaSessionId, alphaTurnId, alphaSha.slice(0, 12)], "Alpha recall offer");
		assertExcludesAll(alphaOfferText, [betaSummary, betaSessionId, alphaExcerpt, ambientToken, SECRET], "Alpha recall exclusions");
		alphaFresh.pty.write("\x1b");
		await delay(150);
		assert.equal(requests.length, reqCount, "Dismissing recall sends zero requests");
		// Skip recall -> sends plain prompt only.
		const reopenRecallOffset = alphaFresh.raw.length;
		alphaFresh.pty.write("\r");
		await until(
			() => stripAnsi(alphaFresh.raw.slice(reopenRecallOffset)).includes("Send without recalled outcome"),
			"Retained draft reopened recall select",
			alphaFresh,
		);
		const selectSkipOffset = alphaFresh.raw.length;
		alphaFresh.pty.write("\x1b[B");
		await until(
			() => stripAnsi(alphaFresh.raw.slice(selectSkipOffset)).includes("→ Send without recalled outcome"),
			"Selected send without recalled outcome",
			alphaFresh,
		);
		const skipSaveOffset = alphaFresh.raw.length;
		alphaFresh.pty.write("\r");
		await until(() => alphaFresh.raw.slice(skipSaveOffset).includes("Last turn: saved"), "Alpha skip recall saved", alphaFresh);
		assert.equal(requests.length, reqCount + 1);
		assertExcludesAll(requestText(requests.at(-1)).join("\n"), [alphaSummary, alphaExcerpt, alphaSha], "Skip recall payload");
		await quit(alphaFresh);

		// Beta fresh session sees ONLY beta's conflicting v2 outcome.
		const betaFresh = launch("beta fresh recall v2", betaDir);
		await watch(betaFresh, "OpenFrost ready");
		await send(betaFresh, recallPrompt);
		await watch(betaFresh, "Share recalled outcome?");
		assertContainsAll(compactText(betaFresh.raw), [betaSummary, betaSessionId, betaTurnId, betaSha.slice(0, 12)], "Beta recall offer");
		assertExcludesAll(compactText(betaFresh.raw), [alphaSummary, alphaSessionId, betaExcerpt, SECRET], "Beta recall exclusions");
		betaFresh.pty.write("\x1b");
		await delay(120);
		clear(betaFresh);
		await delay(50);
		await quit(betaFresh);

		// Alpha fresh session approves recall -> only displayed summary & provenance sent; provider switch asks consent.
		reqCount = requests.length;
		const alphaApproveRecall = launch("alpha approve recall v2", alphaDir);
		await watch(alphaApproveRecall, "OpenFrost ready");
		await send(alphaApproveRecall, recallPrompt);
		await watch(alphaApproveRecall, "Share recalled outcome?");
		const approveRecallOffset = alphaApproveRecall.raw.length;
		alphaApproveRecall.pty.write("\r");
		await until(() => alphaApproveRecall.raw.slice(approveRecallOffset).includes("Last turn: saved"), "Alpha approved recall saved", alphaApproveRecall);
		assert.equal(requests.length, reqCount + 1);
		const approvedPayload = requestText(requests.at(-1)).join("\n");
		assertContainsAll(approvedPayload, [recallPrompt, alphaSummary, fixedLabel, alphaSessionId, alphaTurnId, alphaSha], "Approved recall payload");
		assertExcludesAll(approvedPayload, [alphaExcerpt, ambientToken, SECRET, betaSummary], "Approved recall exclusions");
		assert(!requests.at(-1).tools?.length, "No tools in recall request");
		const recallSessionFile = projectSessions(home, alphaDir).find((file) =>
			readEntries(file).some((e) => e.customType === "openfrost.recalled-outcome.v1"),
		);
		const recallSessionId = readEntries(recallSessionFile)[0].id;
		await quit(alphaApproveRecall);

		// Resume approved recipient session against other/fixture-model -> decline then approve.
		const switchSession = launch("alpha v2 recall provider switch", alphaDir, [
			"--session", recallSessionId, "--model", "other/fixture-model",
		]);
		await watch(switchSession, "Last turn: saved");
		reqCount = requests.length;
		await send(switchSession, "Follow up on other provider");
		await watch(switchSession, "Share session history?");
		switchSession.pty.write("\x1b");
		await delay(150);
		assert.equal(requests.length, reqCount, "Declining provider switch sends zero requests");
		const retrySwitchOffset = switchSession.raw.length;
		switchSession.pty.write("\r");
		await until(() => switchSession.raw.slice(retrySwitchOffset).includes("Share session history?"), "Draft reopened switch consent", switchSession);
		switchSession.pty.write("\r");
		await until(() => switchSession.raw.slice(retrySwitchOffset).includes("Last turn: saved"), "Approved provider switch saved", switchSession);
		assert.equal(requests.length, reqCount + 1);
		const switchPayload = requestText(requests.at(-1)).join("\n");
		assertContainsAll(switchPayload, [alphaSummary, alphaSha], "Provider switch includes summary");
		assertExcludesAll(switchPayload, [alphaExcerpt, ambientToken, SECRET], "Provider switch excludes raw excerpt");
		await quit(switchSession);

		// Approve skill in alpha via /skills and reuse in a fresh session with per-use confirmation.
		const alphaSkillId = sha256Hex(`${alphaPid}\0${alphaSessionId}\0${alphaTurnId}`).slice(0, 16);
		const approveSkill = launch("alpha approve v2 skill", alphaDir);
		await watch(approveSkill, "1 skill draft (/skills)");
		await send(approveSkill, `/skills ${alphaSkillId}`);
		await watch(approveSkill, "Approve draft");
		const approveSkillOffset = approveSkill.raw.length;
		approveSkill.pty.write("\r");
		await until(() => stripAnsi(approveSkill.raw.slice(approveSkillOffset)).includes("Approved skill"), "Alpha v2 skill approved", approveSkill);
		await quit(approveSkill);

		reqCount = requests.length;
		const reuseSkill = launch("alpha reuse v2 skill", alphaDir);
		await watch(reuseSkill, "1 approved skill (/skills)");
		await send(reuseSkill, recallPrompt);
		await watch(reuseSkill, "Use approved project skill?");
		assertContainsAll(compactText(reuseSkill.raw), ["Send with skill v1", alphaSkillId, alphaSummary], "Skill reuse disclosure");
		const reuseSaveOffset = reuseSkill.raw.length;
		reuseSkill.pty.write("\r");
		await until(() => reuseSkill.raw.slice(reuseSaveOffset).includes("Last turn: saved"), "Alpha skill reuse saved", reuseSkill);
		assert.equal(requests.length, reqCount + 1);
		const reusePayload = requestText(requests.at(-1)).join("\n");
		assertContainsAll(reusePayload, ["(v1)", alphaSkillId, alphaSummary, alphaSessionId, alphaTurnId, alphaSha], "Skill reuse payload");
		assertExcludesAll(reusePayload, [alphaExcerpt, ambientToken, SECRET], "Skill reuse exclusions");
		assert(!requests.at(-1).tools?.length);
		await quit(reuseSkill);

		// 4. Forget the v2 outcome, restart, verify exclusions, and exercise --no-learning.
		const forgetRun = launch("alpha forget v2 outcome", alphaDir);
		await watch(forgetRun, "1 approved skill (/skills)");
		await send(forgetRun, `/skills ${alphaSkillId}`);
		await watch(forgetRun, "Forget outcome");
		for (let i = 0; i < 4; i++) {
			forgetRun.pty.write("\x1b[B");
			await delay(40);
		}
		await until(() => stripAnsi(forgetRun.raw).includes("→ Forget outcome"), "Selected Forget outcome", forgetRun);
		forgetRun.pty.write("\r");
		await watch(forgetRun, "Retained local transcript");
		forgetRun.pty.write("\r");
		await until(() => spacedText(forgetRun.raw).includes("Forgot outcome (session"), "V2 outcome forgotten", forgetRun);
		await quit(forgetRun);

		const afterForgetBytes = readFileSync(alphaSessionFile);
		const forgetVerify = launch("alpha verify exclusions after forget", alphaDir, ["--session", alphaSessionId]);
		await watch(forgetVerify, "Last turn: saved");
		const fSrcOffset = forgetVerify.raw.length;
		await send(forgetVerify, `/recall-source ${alphaSessionId} ${alphaTurnId}`);
		await until(() => stripAnsi(forgetVerify.raw.slice(fSrcOffset)).includes("No verified source for that turn"), "Forgotten v2 excluded from /recall-source", forgetVerify);
		const fVerOffset = forgetVerify.raw.length;
		await send(forgetVerify, "/verify-outcome");
		await until(() => spacedText(forgetVerify.raw.slice(fVerOffset)).includes("forgotten"), "Forgotten v2 refused re-verification", forgetVerify);
		await quit(forgetVerify);
		assert(readFileSync(alphaSessionFile).subarray(0, afterForgetBytes.length).equals(afterForgetBytes), "Original v2 transcript retained on disk");
		assert(
			readEntries(alphaSessionFile).some(
				(e) => e.customType === "openfrost.verified-outcome.v2" && e.data?.source?.text === alphaExcerpt,
			),
			"Evidence retained in local JSONL",
		);

		// Learned-history replay excluded for forgotten v2 outcome and fresh recall / draft recreation excluded.
		reqCount = requests.length;
		const forgetReplay = launch("alpha forget replay check", alphaDir, ["--session", recallSessionId, "--model", "other/fixture-model"]);
		await watch(forgetReplay, "Last turn: saved");
		const fReplayOffset = forgetReplay.raw.length;
		await send(forgetReplay, "Continue after forget");
		await waitForSavedReply(forgetReplay, fReplayOffset, reqCount + 1, "Forgotten replay turn saved");
		assert.equal(requests.length, reqCount + 1);
		assertExcludesAll(requestText(requests.at(-1)).join("\n"), [alphaSummary, alphaSha], "Forgotten learned history omitted");
		await quit(forgetReplay);

		reqCount = requests.length;
		const forgetFresh = launch("alpha fresh after forget", alphaDir);
		await watch(forgetFresh, "OpenFrost ready");
		assertExcludesAll(compactText(forgetFresh.raw), ["skill draft", "approved skill"], "Forgotten draft not recreated on restart");
		const fFreshOffset = forgetFresh.raw.length;
		await send(forgetFresh, recallPrompt);
		await until(() => forgetFresh.raw.slice(fFreshOffset).includes("Last turn: saved"), "Fresh prompt after forget saved without offer", forgetFresh);
		assert.equal(requests.length, reqCount + 1);
		assertExcludesAll(forgetFresh.raw.slice(fFreshOffset), ["Share recalled outcome?", "Use approved project skill?"], "No recall or skill offered after forget");
		assertExcludesAll(requestText(requests.at(-1)).join("\n"), [alphaSummary, alphaSha, alphaExcerpt], "Forgotten outcome omitted from fresh request");
		await quit(forgetFresh);

		// --no-learning against an unverified saved turn and against a session with prior learned context.
		const noLearnSeed = launch("seed unverified saved turn for no-learning", noLearnDir);
		await watch(noLearnSeed, "OpenFrost ready");
		await send(noLearnSeed, "Save unverified turn for no-learning check");
		await watch(noLearnSeed, "Last turn: saved");
		await quit(noLearnSeed);
		const [noLearnFile] = projectSessions(home, noLearnDir);
		const noLearnBytesBefore = readFileSync(noLearnFile);

		const noLearnUnverified = launch("no-learning on unverified saved turn", noLearnDir, ["--continue", "--no-learning"]);
		await watch(noLearnUnverified, "Last turn: saved");
		await watch(noLearnUnverified, "Learning disabled");
		reqCount = requests.length;
		const nlOffset = noLearnUnverified.raw.length;
		await send(noLearnUnverified, "/verify-outcome");
		await until(() => spacedText(noLearnUnverified.raw.slice(nlOffset)).includes("--no-learning"), "--no-learning refused /verify-outcome", noLearnUnverified);
		assert.equal(requests.length, reqCount, "--no-learning /verify-outcome sends zero requests");
		assert(!existsSync(join(home, "projects", projectIdFor(noLearnDir), "skills.json")), "--no-learning wrote no skills.json");
		await quit(noLearnUnverified);
		assert(readFileSync(noLearnFile).subarray(0, noLearnBytesBefore.length).equals(noLearnBytesBefore));
		assert(!readEntries(noLearnFile).some((e) => e.customType?.startsWith("openfrost.verified-outcome")));

		// Seed an unforgotten beta skill reuse session, then resume it with --no-learning.
		const betaSkillId = sha256Hex(`${projectIdFor(betaDir)}\0${betaSessionId}\0${betaTurnId}`).slice(0, 16);
		const betaApprove = launch("beta approve skill for no-learning/downgrade", betaDir);
		await watch(betaApprove, "1 skill draft (/skills)");
		await send(betaApprove, `/skills ${betaSkillId}`);
		await watch(betaApprove, "Approve draft");
		betaApprove.pty.write("\r");
		await watch(betaApprove, "Approved skill");
		await quit(betaApprove);

		const betaReuse = launch("beta reuse session", betaDir);
		await watch(betaReuse, "1 approved skill (/skills)");
		await send(betaReuse, recallPrompt);
		await watch(betaReuse, "Use approved project skill?");
		const bReuseSave = betaReuse.raw.length;
		betaReuse.pty.write("\r");
		await until(() => betaReuse.raw.slice(bReuseSave).includes("Last turn: saved"), "Beta reuse saved", betaReuse);
		await quit(betaReuse);
		const betaReuseFile = projectSessions(home, betaDir).find((f) =>
			readEntries(f).some((e) => e.customType === "openfrost.applied-skill.v1"),
		);
		const betaReuseSessionId = readEntries(betaReuseFile)[0].id;
		const betaStoreBeforeNl = readFileSync(join(home, "projects", projectIdFor(betaDir), "skills.json"));

		reqCount = requests.length;
		const nlLearned = launch("beta no-learning learned context", betaDir, ["--session", betaReuseSessionId, "--no-learning"]);
		await watch(nlLearned, "Learning disabled");
		const nlFollowOffset = nlLearned.raw.length;
		await send(nlLearned, "Follow up under --no-learning");
		await until(() => nlLearned.raw.slice(nlFollowOffset).includes("Last turn: saved"), "--no-learning follow-up saved", nlLearned);
		assert.equal(requests.length, reqCount + 1);
		assertExcludesAll(requestText(requests.at(-1)).join("\n"), [betaSummary, betaSkillId, betaSha], "--no-learning omits learned context");
		assert(readFileSync(join(home, "projects", projectIdFor(betaDir), "skills.json")).equals(betaStoreBeforeNl));
		await quit(nlLearned);

		// 5. Downgrade beta v2 session to priorEntry, send ordinary follow-up, then re-upgrade and recover evidence.
		if (priorEntry) {
			reqCount = requests.length;
			const downgraded = launch("beta v2 session downgraded", betaDir, ["--session", betaSessionId], priorEntry);
			await watch(downgraded, "Last turn: saved");
			const dgOffset = downgraded.raw.length;
			await send(downgraded, "Ordinary follow-up on previous preview");
			await until(() => downgraded.raw.slice(dgOffset).includes("Last turn: saved"), "Downgraded follow-up saved", downgraded);
			assert.equal(requests.length, reqCount + 1);
			assertExcludesAll(
				requestText(requests.at(-1)).join("\n"),
				[betaSummary, betaExcerpt, betaSha],
				"Previous preview omits v2 summary, excerpt, and digest",
			);
			await quit(downgraded);

			const reupgraded = launch("beta v2 session re-upgraded", betaDir, ["--session", betaSessionId]);
			await watch(reupgraded, "Last turn: saved");
			const reupSrcOffset = reupgraded.raw.length;
			await send(reupgraded, `/recall-source ${betaSessionId} ${betaTurnId}`);
			await until(
				() => compactText(reupgraded.raw.slice(reupSrcOffset)).includes("beta/pool.ts:19 ✓ pool_limit=16"),
				"Re-upgraded preview recovers v2 evidence via /recall-source",
				reupgraded,
			);
			reupgraded.pty.write("\x1b");
			await delay(100);
			await quit(reupgraded);
		}

		provider.assertNoErrors();
		assert(requests.every((body) => !body.tools?.length), "No tools granted");
		assert(requests.flatMap(requestText).every((text) => !text?.includes(SECRET) && !text?.includes(ambientToken)));
	});
}

async function main() {
	const { entry, ptyModule, priorEntry, scenarios } = parseCli(process.argv.slice(2));
	const { spawn } = createRequire(import.meta.url)(resolve(ptyModule));

	for (const scenario of scenarios) {
		if (scenario === "core" || scenario === "core-no-learning") await runCoreScenario(spawn, entry, scenario);
		else if (scenario === "recall") await runRecallScenario(spawn, entry, priorEntry);
		else if (scenario === "skills") await runSkillsScenario(spawn, entry);
		else if (scenario === "reuse") await runReuseScenario(spawn, entry, priorEntry);
		else if (scenario === "trials") await runTrialsScenario(spawn, entry);
		else if (scenario === "verify-outcome") await runVerifyOutcomeScenario(spawn, entry, priorEntry);
		else if (scenario === "recovery" || scenario === "recovery-no-learning") await runRecoveryScenario(spawn, entry, scenario);
	}

	console.log(`Packaged preview smoke passed (${scenarios.join(", ")}).`);

	// On Windows, native ConPTY handles may outlive an observed exit after SIGKILL.
	process.stdout.write("", () => process.exit(0));
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
	await main();
}
