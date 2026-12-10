// Exercise ambiguous acknowledgements and storage failures through the packaged job worker.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { sendStreamResponse, startProvider, until } from "./openfrost-preview-smoke.mjs";

const [bundle, extra] = process.argv.slice(2);
if (process.platform !== "linux" || !bundle || extra) {
	throw new Error("Run on Linux with the installed OpenFrost preview bundle path.");
}
const preload = new URL("./fixtures/openfrost-jobs-fault.mjs", import.meta.url).href;
const root = mkdtempSync(join(tmpdir(), "openfrost-jobs-integrity-"));
const provider = await startProvider(async ({ res, turn }) => {
	await sendStreamResponse(res, turn, { delayMs: 50, answer: "Feedback saved from the loopback fixture." });
});

function digest(text) {
	return createHash("sha256").update(text).digest("hex");
}

async function startWorker(trial, fault) {
	const child = spawn(process.execPath, ["--import", preload, resolve(bundle), "--jobs-worker"], {
		cwd: trial.project,
		env: { PATH: process.env.PATH, OPENFROST_PREVIEW_HOME: trial.home, OPENFROST_JOBS_FIXTURE_FAULT: fault, DO_NOT_TRACK: "1" },
		stdio: ["ignore", "ignore", "pipe"],
	});
	const exit = once(child, "close");
	let diagnostic = "";
	child.stderr.setEncoding("utf8").on("data", (chunk) => {
		diagnostic += chunk;
	});
	trial.children.push({ child, exit });
	const deadline = performance.now() + 8000;
	for (;;) {
		try {
			const socket = createConnection(trial.socket);
			await once(socket, "connect");
			socket.destroy();
			return { exit };
		} catch (error) {
			if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") throw error;
			if (child.exitCode !== null || child.signalCode !== null || performance.now() >= deadline) {
				throw new Error(`Packaged job worker did not start. ${diagnostic}`);
			}
			await delay(40);
		}
	}
}

async function withConnection(trial, run) {
	const socket = createConnection(trial.socket);
	await once(socket, "connect");
	const lines = createInterface({ input: socket, terminal: false });
	const iterator = lines[Symbol.asyncIterator]();
	socket.setTimeout(5000, () => socket.destroy());
	try {
		return await run(async (request, loseReply = false) => {
			const frame = `${JSON.stringify({ version: 1, request })}\n`;
			if (loseReply) {
				// Send the request and disconnect before receiving its acknowledgement.
				await new Promise((done) => socket.end(frame, done));
				return;
			}
			socket.write(frame);
			const line = await iterator.next();
			assert(!line.done, "Worker disconnected before responding");
			const { response } = JSON.parse(line.value);
			if (response.kind === "error") throw new Error(response.message);
			return response.value;
		});
	} finally {
		lines.close();
		socket.destroy();
	}
}

function trialFor(fault) {
	const home = join(root, fault, "home");
	const project = join(root, fault, "coursework");
	mkdirSync(home, { recursive: true, mode: 0o700 });
	mkdirSync(project);
	writeFileSync(join(home, "models.json"), JSON.stringify(provider.modelsConfig));
	writeFileSync(join(project, "rubric.md"), "Name one verifiable fact.\n");
	writeFileSync(join(project, "first.md"), "The lab ran five trials.\n");
	writeFileSync(join(project, "second.md"), "The lab recorded two failures.\n");
	return {
		home,
		project,
		fault,
		output: join(project, "feedback.md"),
		records: join(home, "jobs", digest(project)),
		socket: `/tmp/openfrost-jobs-${process.getuid()}/${digest(`${home}\0${project}`)}.sock`,
		children: [],
	};
}

async function submit(trial, reports) {
	return withConnection(trial, async (send) => {
		const { id } = await send({ kind: "prepare", submission: {
			kind: "review", rubric: "rubric.md", reports, instruction: "Check the rubric.", model: { provider: "fixture", id: "fixture-model" },
		} });
		await send({ kind: "submit", id }, true);
		return id;
	});
}

async function checkPublication(trial) {
	const { exit } = await startWorker(trial, trial.fault);
	const before = provider.requests.length;
	const id = await submit(trial, ["first.md"]);
	const record = join(trial.records, `${id}.json`);
	await until(() => existsSync(record) && JSON.parse(readFileSync(record, "utf8")).state === "draft", "saved review draft");
	const submitted = await withConnection(trial, (send) => send({ kind: "submit", id }));
	assert.equal(submitted.id, id);
	assert.equal(provider.requests.length, before + 1);
	const { draft } = submitted;
	await withConnection(trial, (send) => send({ kind: "approve", id, token: draft.token }, true));
	assert.equal((await exit)[1], "SIGKILL");
	const published = trial.fault === "after-publication";
	assert.equal(existsSync(trial.output), published);
	const inode = published ? statSync(trial.output).ino : undefined;
	// proper-lockfile rounds its initial heartbeat up to the filesystem's timestamp precision.
	await delay(3200);
	await startWorker(trial);
	const restored = await withConnection(trial, (send) => send({ kind: "inspect", id }));
	assert.equal(restored.state, published ? "published" : "draft");
	assert.equal(existsSync(trial.output), published);
	const approval = await withConnection(trial, (send) => send({ kind: "approve", id, token: draft.token }));
	assert.equal(approval.state, "published");
	assert.equal(readFileSync(trial.output, "utf8"), draft.text);
	if (inode !== undefined) assert.equal(statSync(trial.output).ino, inode, "Replayed approval must preserve published file identity");
	assert.equal(provider.requests.length, before + 1);
}

async function checkStorageFailure(trial) {
	const { exit } = await startWorker(trial, trial.fault);
	const before = provider.requests.length;
	await withConnection(trial, async (send) => {
		await assert.rejects(send({ kind: "prepare", submission: {
			kind: "review", rubric: "rubric.md", reports: [...Array(8).fill("first.md"), "too-many.md"],
			instruction: "Check the rubric.", model: { provider: "fixture", id: "fixture-model" },
		} }), /too-many\.md exceeds the 8-report limit/);
	});
	const observer = createConnection(trial.socket);
	let id;
	try {
		await once(observer, "connect");
		const disconnected = once(observer, "close", { signal: AbortSignal.timeout(5000) });
		id = await submit(trial, ["first.md", "second.md"]);
		await until(() => provider.requests.length === before + 1, "first review dispatched");
		await disconnected;
	} finally {
		observer.destroy();
	}
	await exit;
	assert.equal(provider.requests.length, before + 1, "Storage failure must prevent the second dispatch");
	await startWorker(trial);
	const interrupted = await withConnection(trial, (send) => send({ kind: "inspect", id }));
	assert.equal(interrupted.state, "interrupted");
	assert.equal(interrupted.completed, 0);
	assert(!existsSync(trial.output));
}

let passed = false;
try {
	for (const fault of ["before-publication", "after-publication", "ENOSPC"]) {
		const trial = trialFor(fault);
		try {
			await (fault === "ENOSPC" ? checkStorageFailure(trial) : checkPublication(trial));
			console.log(`Jobs integrity passed: ${fault}`);
		} finally {
			for (const { child, exit } of trial.children) {
				child.kill("SIGTERM");
				await exit;
			}
		}
	}
	provider.assertNoErrors();
	passed = true;
} finally {
	await provider.close();
	if (passed) rmSync(root, { recursive: true });
	else console.error(`Jobs integrity evidence: ${root}`);
}
