// Measure input through the installed terminal and a loopback streaming provider.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { VirtualTerminal } from "../packages/tui/test/virtual-terminal.ts";
import {
	quit,
	send,
	sendHeartbeatStream,
	sendStreamResponse,
	startProvider,
	until,
	withScenario,
	writeSseChunk,
} from "./openfrost-preview-smoke.mjs";

const [entry, ptyModule] = process.argv.slice(2);
assert(entry && ptyModule, "Pass the installed bundle path and node-pty module directory.");
const require = createRequire(import.meta.url);
const { spawn } = require(resolve(ptyModule));
const { version: ptyVersion } = require(join(resolve(ptyModule), "package.json"));
console.log(process.platform, release(), process.arch, process.version, "node-pty", ptyVersion);

const seedLines = 1100;
const streamDurationMs = 60_000;
const seed = Array.from({ length: seedLines }, (_, i) => `Seed line ${i + 1}`).join("\n");
const draft = "Xq7b4".repeat(20);
let streamStart;
let streamEnd;
const disconnects = new Set();
await withScenario("latency", spawn, entry, async ({ root, launch, cleanups, writeModels }) => {
	const provider = await startProvider(async ({ res, prompt, turn, body }) => {
		if (prompt === "Seed transcript") {
			await sendStreamResponse(res, turn, { answer: seed });
		} else if (prompt === "Stream for a minute") {
			const history = body.messages.find((message) => message.role === "assistant").content;
			const text = typeof history === "string" ? history : history.map((part) => part.text).join("");
			assert(text.includes(seed), "The streaming turn must follow all 1,100 saved lines");
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			writeSseChunk(res, turn, { role: "assistant", content: "Start of timed stream\n" });
			streamStart = performance.now();
			for (let line = 1; performance.now() - streamStart < streamDurationMs; line++) {
				await delay(150);
				if (res.destroyed) return;
				writeSseChunk(res, turn, { content: "Streaming line " + line + "\n" });
			}
			writeSseChunk(res, turn, {}, "stop");
			res.end("data: [DONE]\n\n");
			streamEnd = performance.now();
		} else if (prompt.startsWith("Cancel trial ")) {
			sendHeartbeatStream(res, turn, () => {
				if (!res.writableEnded) disconnects.add(turn);
			});
		} else {
			assert.equal(prompt, draft, "The provider must receive all 100 measured edits verbatim");
			await sendStreamResponse(res, turn);
		}
	});
	cleanups.push(provider.close);
	// Leave room for the seed and the entire 60-second stream without auto-compaction.
	provider.fixtureProvider.models[0].contextWindow = 128000;
	writeModels(provider.modelsConfig);

	function open(project) {
		const screen = new VirtualTerminal(120, 40);
		const started = performance.now();
		const state = launch("latency", project);
		state.pty.onData((data) => screen.write(data));
		// Read the rendered cells. ConPTY can emit just the changed character or cursor movement.
		async function visible(matches, label, timeout = 10000) {
			const deadline = performance.now() + timeout;
			while (true) {
				const lines = screen.getViewport();
				if (matches(lines)) return performance.now();
				if (state.exit || performance.now() >= deadline) throw new Error(label + "\n" + lines.join("\n"));
				await delay(4);
			}
		}
		const text = (marker, timeout) => visible((lines) => lines.some((line) => line.includes(marker)), marker, timeout);
		return { state, started, visible, text };
	}

	const warm = join(root, "warm");
	mkdirSync(warm);
	const launches = [];
	for (let i = 0; i <= 30; i++) {
		const term = open(warm);
		await term.text("OpenFrost ready");
		term.state.pty.write("Z");
		const edited = await term.visible((lines) => lines.some((line) => line.trim() === "Z"), "First editable input");
		if (i > 0) launches.push(edited - term.started);
		term.state.pty.write("\x15");
		await quit(term.state);
	}
	assert.equal(provider.requests.length, 0);

	const project = join(root, "stream");
	mkdirSync(project);
	const stream = open(project);
	await stream.text("OpenFrost ready");
	await send(stream.state, "Seed transcript");
	await stream.text("Last turn: saved");
	await send(stream.state, "Stream for a minute");
	await stream.text("Start of timed stream");
	await stream.text("Streaming line 1");
	const edits = [];
	for (let i = 0; i < draft.length; i++) {
		await delay(Math.max(0, streamStart + i * 570 - performance.now()));
		const expected = draft.slice(0, i + 1);
		const typed = performance.now();
		stream.state.pty.write(draft[i]);
		const rendered = await stream.visible((lines) => lines.some((line) => line.trim() === expected), "Draft " + expected);
		assert.equal(streamEnd, undefined, "Edit finished after the stream");
		edits.push(rendered - typed);
	}
	await stream.text("Last turn: saved", streamDurationMs + 5000);
	assert(streamEnd - streamStart >= streamDurationMs);
	stream.state.pty.write("\r");
	await stream.text("ANSWER_COMPLETE");
	await stream.text("Last turn: saved");
	await quit(stream.state);

	const cancelProject = join(root, "cancel");
	mkdirSync(cancelProject);
	const cancel = open(cancelProject);
	await cancel.text("OpenFrost ready");
	const cancellations = [];
	for (let i = 1; i <= 30; i++) {
		const turn = provider.requests.length + 1;
		await send(cancel.state, "Cancel trial " + i);
		await cancel.text("STREAM_" + turn);
		await cancel.text("Streaming");
		const pressed = performance.now();
		cancel.state.pty.write("\x1b");
		cancellations.push((await cancel.text("Last turn: canceled")) - pressed);
		await until(() => disconnects.has(turn), "Provider disconnected turn " + turn, cancel.state);
	}
	await quit(cancel.state);
	provider.assertNoErrors();
	assert.equal(provider.requests.length, 33);
	assert.equal(disconnects.size, 30);
	console.log(
		"Loopback stream duration (ms)", streamEnd - streamStart,
		"saved seed lines", seedLines,
		"disconnected requests", disconnects.size,
	);

	const results = [
		["Warm launch", launches, 2000],
		["Visible edit", edits, 100],
		["Visible cancel", cancellations, 250],
	].map(([name, samples, targetMs]) => {
		const p95 = samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
		console.log(name, "samples (ms)", samples.map((v) => v.toFixed(2)).join(" "), "p95", p95.toFixed(2), "target", targetMs);
		return { name, p95, targetMs };
	});
	for (const { name, p95, targetMs } of results) assert(p95 <= targetMs, name + " exceeded its p95 target");
});
// As in the smoke CLI, ConPTY handles can outlive the verified child exits.
if (process.platform === "win32") process.stdout.write("", () => process.exit(0));
