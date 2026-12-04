// Run the C4 crash and storage matrix through an installed preview and PTY.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { startProvider } from "./openfrost-preview-smoke.mjs";

const [bundle, ptyModule, extra] = process.argv.slice(2);
if (!bundle || !ptyModule || extra) throw new Error("Pass the installed preview bundle and node-pty module directory.");
const { spawn } = createRequire(import.meta.url)(resolve(ptyModule));
const root = mkdtempSync(join(tmpdir(), "openfrost-integrity-"));
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
	/^(SystemRoot|SystemDrive|windir|ComSpec|PATH|PATHEXT|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE|HOME)$/i.test(key)));
const preload = new URL("./fixtures/openfrost-append-fault.mjs", import.meta.url).href;
const previousPrompt = "Save the baseline answer";
const faultPrompt = "Answer the follow-up";
const previousAnswer = "PRIOR_ANSWER";
const finalAnswer = "FOLLOWUP_ANSWER";

async function inTerminal(trial, nodeArgs, appArgs, run) {
	const pty = spawn(process.execPath, [...nodeArgs, resolve(bundle), "--model", "fixture/fixture-model", ...appArgs], {
		cwd: trial.project,
		env: { ...baseEnv, OPENFROST_PREVIEW_HOME: trial.home, OPENFROST_FIXTURE_FAULT: trial.fault, DO_NOT_TRACK: "1" },
		name: "xterm-256color", cols: 120, rows: 40,
	});
	let raw = "";
	let exit;
	pty.onData((chunk) => {
		raw += chunk;
		if (chunk.includes("\x1b[6n")) pty.write("\x1b[40;1R");
	});
	pty.onExit((event) => { exit = event; });
	async function waitFor(marker, offset = 0) {
		const start = performance.now();
		while (marker ? !stripVTControlCharacters(raw.slice(offset)).includes(marker) : !exit) {
			if (exit || performance.now() - start > 30_000) throw new Error(`Expected ${marker ?? "process exit"}`);
			await delay(20);
		}
	}
	async function send(text) {
		const offset = raw.length;
		pty.write(`\x1b[200~${text}\x1b[201~`);
		await delay(40);
		pty.write("\r");
		return offset;
	}
	try {
		await run({ waitFor, send, pid: pty.pid, quit: async () => {
			await send("/quit");
			await waitFor();
			assert.equal(exit.exitCode, 0);
		} });
		return exit;
	} catch (cause) {
		const terminal = join(trial.home, "terminal.ansi");
		writeFileSync(terminal, raw);
		throw new Error(`${trial.name}: ${cause.message}\n${stripVTControlCharacters(raw).slice(-3500)}\nTerminal: ${terminal}`, {
			cause,
		});
	} finally {
		if (!exit) pty.kill();
	}
}

function records(trial) {
	return readFileSync(trial.transcript, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
}

function assertSaved(entries, turnId, answer) {
	const ends = entries.filter((e) => e.customType === "openfrost.turn-end.v1" && e.data.turnId === turnId);
	assert.equal(ends.length, 1);
	assert.equal(ends[0].data.status, "saved");
	const message = entries.find((e) => e.id === ends[0].data.answerId)?.message;
	assert.equal(message?.role, "assistant");
	assert.deepEqual(message.content.map((part) => part.text), [answer]);
}

async function interrupt(trial) {
	mkdirSync(trial.project, { recursive: true });
	mkdirSync(trial.home);
	trial.prompts = [];
	trial.provider = await startProvider(({ res, prompt, turn }) => {
		trial.prompts.push(prompt);
		assert.equal(prompt, turn === 1 ? previousPrompt : faultPrompt);
		const streaming = trial.fault === "mid-stream" && turn === 2;
		const content = streaming ? "INCOMPLETE_STREAM" : turn === 1 ? previousAnswer : finalAnswer;
		const chunk = (delta, finish_reason) => `data: ${JSON.stringify({
			id: `fixture-${turn}`, object: "chat.completion.chunk", created: 0, model: "fixture-model",
			choices: [{ index: 0, delta, finish_reason }],
		})}\n\n`;
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write(chunk({ role: "assistant", content }, null));
		if (!streaming) res.end(chunk({}, "stop") + "data: [DONE]\n\n");
	});
	writeFileSync(join(trial.home, "models.json"), JSON.stringify(trial.provider.modelsConfig));
	const streaming = trial.fault === "mid-stream";
	const storageFault = trial.fault === "ENOSPC" || trial.fault === "EROFS";
	const exit = await inTerminal(trial, streaming ? [] : ["--import", preload], [], async ({ waitFor, send, pid, quit }) => {
		await waitFor("OpenFrost ready");
		await send(previousPrompt);
		await waitFor("Last turn: saved");
		const transcripts = readdirSync(join(trial.home, "projects"), { recursive: true }).filter((p) => p.endsWith(".jsonl"));
		assert.equal(transcripts.length, 1);
		trial.transcript = join(trial.home, "projects", transcripts[0]);
		trial.baseline = readFileSync(trial.transcript);
		const entries = records(trial);
		trial.sessionId = entries[0].id;
		assertSaved(entries, entries.find((e) => e.customType === "openfrost.turn-start.v1").data.turnId, previousAnswer);
		const offset = await send(faultPrompt);
		if (streaming) {
			await waitFor("INCOMPLETE_STREAM", offset);
			process.kill(pid, "SIGKILL");
		}
		if (storageFault) {
			await waitFor("Save failed", offset);
			await waitFor("reopen after checking storage", offset);
			await quit();
		} else {
			await waitFor();
		}
	});
	if (!storageFault) assert(exit.exitCode !== 0 || exit.signal, `${trial.name}: expected an abnormal exit`);
	const entries = records(trial);
	const starts = entries.filter((e) => e.customType === "openfrost.turn-start.v1");
	assert.equal(starts.length, 2);
	trial.faultId = starts[1].data.turnId;
	if (!streaming) assert.equal(readFileSync(join(trial.home, "fault-hit"), "utf8"), trial.faultId);
	if (trial.fault === "after-commit") assertSaved(entries, trial.faultId, finalAnswer);
	else assert(!entries.some((e) => e.customType === "openfrost.turn-end.v1" && e.data.turnId === trial.faultId));
	assert.deepEqual(trial.prompts, trial.fault === "acceptance" ? [previousPrompt] : [previousPrompt, faultPrompt]);
}

async function reopen(trial) {
	const committed = trial.fault === "after-commit";
	const expected = [...trial.prompts];
	await inTerminal(trial, [], ["--session", trial.sessionId], async ({ waitFor, send, quit }) => {
		await waitFor(`Last turn: ${committed ? "saved" : "interrupted"}`);
		await waitFor(previousAnswer);
		assert.deepEqual(trial.prompts, expected, "Opening the session dispatched a request");
		if (committed) {
			await waitFor(finalAnswer);
		} else {
			expected.push(faultPrompt);
			const offset = await send(faultPrompt);
			await waitFor("Last turn: saved", offset);
		}
		await quit();
	});
	trial.provider.assertNoErrors();
	assert.deepEqual(trial.prompts, expected, trial.name);
	const bytes = readFileSync(trial.transcript);
	assert(bytes.subarray(0, trial.baseline.length).equals(trial.baseline), "Previously acknowledged history changed");
	const entries = records(trial);
	const starts = entries.filter((e) => e.customType === "openfrost.turn-start.v1").map((e) => e.data.turnId);
	assert.equal(starts.length, committed ? 2 : 3);
	assert.equal(new Set(starts).size, starts.length, "Retry reused a turn ID");
	const users = entries.filter((e) => e.message?.role === "user");
	assert.deepEqual(users.map((e) => e.id), starts);
	assert.deepEqual(users.map((e) => e.message.content[0].text), committed ? [previousPrompt, faultPrompt] : [previousPrompt, faultPrompt, faultPrompt]);
	assert.equal(entries.filter((e) => e.customType === "openfrost.turn-end.v1").length, 2);
	assertSaved(entries, starts.at(-1), finalAnswer);
}

// Keep at most two installed previews active, including on smaller Windows runners.
async function runPhase(trials, phase) {
	for (let i = 0; i < trials.length; i += 2) {
		const batch = trials.slice(i, i + 2);
		const results = await Promise.allSettled(batch.map(phase));
		for (const [index, result] of results.entries()) {
			if (result.status === "rejected") throw new Error(`${phase.name}: ${batch[index].name}`, { cause: result.reason });
		}
	}
}

const trials = [];
for (const [fault, count] of [["acceptance", 20], ["mid-stream", 20], ["before-commit", 20], ["after-commit", 20], ["ENOSPC", 1], ["EROFS", 1]]) {
	for (let i = 1; i <= count; i++) {
		const name = `${fault}-${i}`;
		trials.push({ name, fault, project: join(root, name, "project"), home: join(root, name, "home") });
	}
}
let passed = false;
try {
	await runPhase(trials, interrupt);
	console.log("Injected 80 crashes and 2 storage errors. Waiting for project lock expiry.");
	// One real lease-expiry interval for all dead processes, without editing their locks.
	await delay(11_500);
	await runPhase(trials, reopen);
	for (const fault of new Set(trials.map((trial) => trial.fault))) {
		console.log(`${fault}: ${trials.filter((trial) => trial.fault === fault).length} passed`);
	}
	passed = true;
} catch (error) {
	console.error(error);
	console.error(`Retained matrix evidence in ${root}`);
} finally {
	for (const trial of trials) await trial.provider?.close();
}
if (passed) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
// ConPTY handles can outlive SIGKILL even after node-pty reports exit.
process.stdout.write("", () => process.exit(passed ? 0 : 1));
