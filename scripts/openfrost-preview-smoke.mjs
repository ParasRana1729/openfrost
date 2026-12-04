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

const SCENARIOS = ["core", "recall", "recovery"];
const USAGE =
	"Usage: node scripts/openfrost-preview-smoke.mjs <installed-openfrost-bundle-js> <node-pty-module-dir> [prior-openfrost-bundle-js] [--scenario <core|recall|recovery|all>]";
const ENV_ALLOWLIST =
	/^(SystemRoot|SystemDrive|windir|ComSpec|PATH|PATHEXT|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE|HOME)$/i;
const SECRET = "fixture-secret-never-in-transcript";

const stripAnsi = stripVTControlCharacters;
const compactText = (text) => stripAnsi(text).replace(/\r?\n\s*/g, "");
const spacedText = (text) => stripAnsi(text).replace(/\s+/g, " ");
const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const projectIdFor = (dir) => sha256Hex(realpathSync(dir));

function parseCli(argv) {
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

function requestText(body) {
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

function projectSessions(homeDir, dir) {
	const dirPath = join(homeDir, "projects", projectIdFor(dir));
	if (!existsSync(dirPath)) return [];
	return readdirSync(dirPath)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => join(dirPath, name));
}

function readEntries(file) {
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
const watch = (state, marker, timeout) => until(() => state.raw.includes(marker), marker, state, timeout);

async function quit(state) {
	await send(state, "/quit");
	await until(() => state.exit !== undefined, "Clean exit", state);
	assert.equal(state.exit.exitCode, 0);
}

function writeSseChunk(res, turn, delta, finish_reason = null) {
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

async function sendStreamResponse(res, turn, { delayMs = 650, answer = "ANSWER_COMPLETE" } = {}) {
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	writeSseChunk(res, turn, { role: "assistant", content: `STREAM_${turn} ` });
	await delay(delayMs);
	if (res.destroyed || res.writableEnded) return;
	writeSseChunk(res, turn, { content: answer });
	writeSseChunk(res, turn, {}, "stop");
	res.end("data: [DONE]\n\n");
}

function sendHeartbeatStream(res, turn, onClose) {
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
		openSockets.add(socket);
		socket.once("close", () => openSockets.delete(socket));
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

async function withScenario(name, spawnPty, entry, run) {
	console.log(`\n=== Scenario: ${name} ===`);
	const root = mkdtempSync(join(tmpdir(), `openfrost-smoke-${name}-`));
	const home = join(root, "preview");
	mkdirSync(home, { recursive: true });
	const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => ENV_ALLOWLIST.test(key)));
	const children = [];
	const protectedDirs = [];
	const cleanups = [];

	function launch(label, cwd, args = [], bundle = entry, { model = "fixture/fixture-model", homeDir = home } = {}) {
		const ptyArgs = [resolve(bundle), ...(model ? ["--model", model] : []), ...args];
		const pty = spawnPty(process.execPath, ptyArgs, {
			cwd,
			env: { ...baseEnv, OPENFROST_PREVIEW_HOME: homeDir, DO_NOT_TRACK: "1" },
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

async function runCoreScenario(spawnPty, entry) {
	await withScenario("core", spawnPty, entry, async ({ root, home, launch, writeModels, cleanups }) => {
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

async function seedL1Project({ home, launch }, label, dir, fixture) {
	mkdirSync(dir, { recursive: true });
	const realCwd = realpathSync(dir);
	const pid = projectIdFor(dir);
	writeFileSync(join(dir, fixture.sourceLabel), "CURRENT_DISK_FILE_MUST_NOT_REPLACE_SNAPSHOT\n");
	const seed = launch(`${label} seed`, dir);
	await watch(seed, "OpenFrost ready");
	await send(seed, fixture.seedPrompt);
	await watch(seed, "Last turn: saved");
	await quit(seed);

	const [verifiedFile] = projectSessions(home, dir);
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
			await until(() => state.raw.slice(repeatOffset).includes("Last turn: saved"), `${label} repeat prompt saved`, state);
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

async function runRecoveryScenario(spawnPty, entry) {
	await withScenario("recovery", spawnPty, entry, async ({ root, launch, writeModels, protectedDirs, cleanups }) => {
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

async function main() {
	const { entry, ptyModule, priorEntry, scenarios } = parseCli(process.argv.slice(2));
	const { spawn } = createRequire(import.meta.url)(resolve(ptyModule));

	for (const scenario of scenarios) {
		if (scenario === "core") await runCoreScenario(spawn, entry);
		else if (scenario === "recall") await runRecallScenario(spawn, entry, priorEntry);
		else if (scenario === "recovery") await runRecoveryScenario(spawn, entry);
	}

	console.log(`Packaged preview smoke passed (${scenarios.join(", ")}).`);

	// On Windows, native ConPTY handles may outlive an observed exit after SIGKILL.
	process.stdout.write("", () => process.exit(0));
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
	await main();
}
