// Exercise ambiguous acknowledgements and storage failures through the packaged job worker.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const dispatched = [];
let onProviderRequest = async ({ res, turn, label }) => {
	await sendStreamResponse(res, turn, { delayMs: 50, answer: `Feedback saved for ${label}.` });
};
const provider = await startProvider(async ({ req, res, body, turn, prompt }) => {
	const payload = JSON.parse(prompt);
	const label = payload.report ? `review:${payload.report.path}` : `question:${payload.question}`;
	dispatched.push(label);
	await onProviderRequest({ req, res, body, turn, payload, label });
});

async function untilAsync(predicate, label, timeout = 12000) {
	const start = performance.now();
	while (!(await predicate())) {
		if (performance.now() - start > timeout) {
			throw new Error(`${label} failed`);
		}
		await delay(25);
	}
	console.log(`${label} (${Math.round(performance.now() - start)} ms)`);
}

function createGate() {
	let release;
	let released = false;
	const promise = new Promise((resolveGate) => {
		release = resolveGate;
	});
	return {
		promise,
		release: () => {
			if (released) return;
			released = true;
			release();
		},
	};
}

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
	writeFileSync(join(project, "third.md"), "The lab recorded three passes.\n");
	writeFileSync(join(project, "fourth.md"), "The lab calibrated four sensors.\n");
	writeFileSync(join(project, "fifth.md"), "The lab verified five readings.\n");
	writeFileSync(join(project, "schedule.md"), "2026-12-08 Submit lab summary.\n");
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

async function submitJob(trial, submission) {
	return withConnection(trial, async (send) => {
		const { id } = await send({ kind: "prepare", submission });
		return send({ kind: "submit", id });
	});
}

const MODEL = { provider: "fixture", id: "fixture-model" };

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

async function checkCheckpointKill(trial) {
	const { exit } = await startWorker(trial, trial.fault);
	const before = dispatched.length;
	const { id } = await submitJob(trial, {
		kind: "review", rubric: "rubric.md", reports: ["first.md", "second.md"], instruction: "Check the rubric.", model: MODEL,
	});
	assert.equal((await exit)[1], "SIGKILL");
	const killedRequests = dispatched.slice(before);
	if (trial.fault === "before-first-checkpoint") {
		assert.deepEqual(killedRequests, ["review:first.md"]);
	} else if (trial.fault === "after-result-checkpoint") {
		assert.deepEqual(killedRequests, ["review:first.md"]);
		const saved = JSON.parse(readFileSync(join(trial.records, `${id}.json`), "utf8"));
		assert.equal(saved.state, "queued");
		assert.equal(saved.nextStep, 1);
	} else {
		assert.deepEqual(killedRequests, ["review:first.md", "review:second.md"]);
	}
	await delay(3200);
	await startWorker(trial);
	if (trial.fault === "after-result-checkpoint") {
		await untilAsync(async () => {
			const job = await withConnection(trial, (send) => send({ kind: "inspect", id }));
			return job.state === "draft";
		}, "resumed draft after checkpoint");
		assert.deepEqual(dispatched.slice(before), ["review:first.md", "review:second.md"], "Committed step 1 must not replay");
	} else if (trial.fault === "after-draft-checkpoint") {
		const restored = await withConnection(trial, (send) => send({ kind: "inspect", id }));
		assert.equal(restored.state, "draft");
		assert.equal(restored.completed, 2);
		assert.deepEqual(dispatched.slice(before), ["review:first.md", "review:second.md"], "Committed draft must not replay");
	} else {
		const expectedCompleted = trial.fault === "before-result-checkpoint" ? 1 : 0;
		const restored = await withConnection(trial, (send) => send({ kind: "inspect", id }));
		assert.equal(restored.state, "interrupted");
		assert.equal(restored.completed, expectedCompleted);
		assert.equal(dispatched.length - before, killedRequests.length, "Restart must not auto-replay uncommitted step");
		await withConnection(trial, (send) => send({ kind: "retry", id }));
		await untilAsync(async () => {
			const job = await withConnection(trial, (send) => send({ kind: "inspect", id }));
			return job.state === "draft";
		}, "retried draft");
		const expectedTotal =
			trial.fault === "before-result-checkpoint"
				? ["review:first.md", "review:second.md", "review:second.md"]
				: ["review:first.md", "review:first.md", "review:second.md"];
		assert.deepEqual(dispatched.slice(before), expectedTotal, "Retry must not replay committed steps");
	}
	const done = await withConnection(trial, (send) => send({ kind: "inspect", id }));
	assert.equal(done.completed, 2);
	assert(done.draft?.text.includes("Feedback saved for review:first.md."));
	assert(done.draft?.text.includes("Feedback saved for review:second.md."));
}

async function checkQueueNoJump(trial) {
	const arrived = createGate();
	const releaseFirst = createGate();
	onProviderRequest = async ({ res, turn, label }) => {
		if (label === "review:first.md") {
			arrived.release();
			await releaseFirst.promise;
		}
		await sendStreamResponse(res, turn, { delayMs: 25, answer: `Done ${label}.` });
	};
	try {
		await startWorker(trial);
		const before = dispatched.length;
		await submitJob(trial, { kind: "review", rubric: "rubric.md", reports: ["first.md", "second.md"], instruction: "R1", model: MODEL });
		await arrived.promise;
		await submitJob(trial, { kind: "question", schedule: "schedule.md", instruction: "Queued question", model: MODEL, priority: false });
		await submitJob(trial, { kind: "review", rubric: "rubric.md", reports: ["third.md"], instruction: "R2", model: MODEL });
		releaseFirst.release();
		await until(() => dispatched.length === before + 4, "no-jump requests dispatched");
		await untilAsync(async () => {
			const jobs = await withConnection(trial, (send) => send({ kind: "list" }));
			return jobs.every((job) => job.state === "draft" || job.state === "completed");
		}, "no-jump jobs completed");
		assert.deepEqual(
			dispatched.slice(before),
			["review:first.md", "review:second.md", "question:Queued question", "review:third.md"],
			"Later review must not jump earlier Ask in queue question",
		);
	} finally {
		releaseFirst.release();
		onProviderRequest = async ({ res, turn, label }) => {
			await sendStreamResponse(res, turn, { delayMs: 50, answer: `Feedback saved for ${label}.` });
		};
	}
}

async function checkQueueRoundRobinAndPriority(trial) {
	const arrived = createGate();
	const releaseFirst = createGate();
	onProviderRequest = async ({ res, turn, label }) => {
		if (label === "review:first.md") {
			arrived.release();
			await releaseFirst.promise;
		}
		await sendStreamResponse(res, turn, { delayMs: 25, answer: `Done ${label}.` });
	};
	try {
		await startWorker(trial);
		const before = dispatched.length;
		await submitJob(trial, { kind: "review", rubric: "rubric.md", reports: ["first.md", "second.md"], instruction: "R1", model: MODEL });
		await arrived.promise;
		await submitJob(trial, { kind: "review", rubric: "rubric.md", reports: ["third.md", "fourth.md"], instruction: "R2", model: MODEL });
		await submitJob(trial, { kind: "question", schedule: "schedule.md", instruction: "Queued question", model: MODEL, priority: false });
		await submitJob(trial, { kind: "review", rubric: "rubric.md", reports: ["fifth.md"], instruction: "R3", model: MODEL });
		await submitJob(trial, { kind: "question", schedule: "schedule.md", instruction: "Priority question", model: MODEL, priority: true });
		releaseFirst.release();
		await untilAsync(async () => {
			const jobs = await withConnection(trial, (send) => send({ kind: "list" }));
			return jobs.length === 5 && jobs.every((job) => job.state === "draft" || job.state === "completed");
		}, "round-robin and priority jobs completed");
		assert.deepEqual(
			dispatched.slice(before),
			[
				"review:first.md",
				"question:Priority question",
				"review:third.md",
				"review:second.md",
				"review:fourth.md",
				"question:Queued question",
				"review:fifth.md",
			],
			"Priority question, round-robin cohort, and queue barrier must all hold",
		);
	} finally {
		releaseFirst.release();
		onProviderRequest = async ({ res, turn, label }) => {
			await sendStreamResponse(res, turn, { delayMs: 50, answer: `Feedback saved for ${label}.` });
		};
	}
}

async function checkQueuePauseAndRecovery(trial) {
	const r1Arrived = createGate();
	const releaseR1 = createGate();
	const r0Arrived = createGate();
	const releaseR0 = createGate();
	onProviderRequest = async ({ res, turn, label }) => {
		if (label === "review:first.md") {
			r1Arrived.release();
			await releaseR1.promise;
		} else if (label === "review:fourth.md") {
			r0Arrived.release();
			await releaseR0.promise;
		}
		await sendStreamResponse(res, turn, { delayMs: 25, answer: `Done ${label}.` });
	};
	try {
		await startWorker(trial);
		const beforePause = dispatched.length;
		const r1 = await submitJob(trial, { kind: "review", rubric: "rubric.md", reports: ["first.md", "second.md"], instruction: "R1", model: MODEL });
		await r1Arrived.promise;
		const q1 = await submitJob(trial, { kind: "question", schedule: "schedule.md", instruction: "Paused queue check", model: MODEL, priority: false });
		const r2 = await submitJob(trial, { kind: "review", rubric: "rubric.md", reports: ["third.md"], instruction: "R2", model: MODEL });
		await withConnection(trial, (send) => send({ kind: "pause", id: r1.id }));
		releaseR1.release();
		await untilAsync(async () => {
			const jobs = await withConnection(trial, (send) => send({ kind: "list" }));
			const byId = new Map(jobs.map((job) => [job.id, job]));
			return (
				byId.get(r1.id)?.state === "paused" &&
				byId.get(q1.id)?.state === "completed" &&
				byId.get(r2.id)?.state === "draft"
			);
		}, "paused R1 yielded to queued question and R2");
		await withConnection(trial, (send) => send({ kind: "resume", id: r1.id }));
		await untilAsync(async () => (await withConnection(trial, (send) => send({ kind: "inspect", id: r1.id }))).state === "draft", "resumed R1 completed");
		assert.deepEqual(dispatched.slice(beforePause), [
			"review:first.md",
			"question:Paused queue check",
			"review:third.md",
			"review:second.md",
		]);
		for (const { child, exit } of trial.children) {
			child.kill("SIGTERM");
			await exit;
		}
		trial.children.length = 0;

		// Recovery check: R1 completes step 1 (bumping its round-robin order past Q and R2) while R0 runs, then worker restarts.
		const r1bArrived = createGate();
		const releaseR1b = createGate();
		onProviderRequest = async ({ res, turn, label }) => {
			if (label === "review:first.md") {
				r1bArrived.release();
				await releaseR1b.promise;
			} else if (label === "review:fourth.md") {
				r0Arrived.release();
				await releaseR0.promise;
			}
			await sendStreamResponse(res, turn, { delayMs: 25, answer: `Done ${label}.` });
		};
		await startWorker(trial);
		const beforeRestart = dispatched.length;
		const r1b = await submitJob(trial, { kind: "review", rubric: "rubric.md", reports: ["first.md", "second.md"], instruction: "R1b", model: MODEL });
		await r1bArrived.promise;
		const r0 = await submitJob(trial, { kind: "review", rubric: "rubric.md", reports: ["fourth.md", "fifth.md"], instruction: "R0", model: MODEL });
		const q2 = await submitJob(trial, { kind: "question", schedule: "schedule.md", instruction: "Recovery queue check", model: MODEL, priority: false });
		const r2b = await submitJob(trial, { kind: "review", rubric: "rubric.md", reports: ["third.md"], instruction: "R2b", model: MODEL });
		releaseR1b.release();
		await r0Arrived.promise;
		await untilAsync(async () => (await withConnection(trial, (send) => send({ kind: "inspect", id: r1b.id }))).completed === 1, "R1b committed step 1");
		for (const { child, exit } of trial.children) {
			child.kill("SIGTERM");
			await exit;
		}
		trial.children.length = 0;
		releaseR0.release();

		onProviderRequest = async ({ res, turn, label }) => {
			await sendStreamResponse(res, turn, { delayMs: 25, answer: `Done ${label}.` });
		};
		await startWorker(trial);
		await untilAsync(async () => {
			const jobs = await withConnection(trial, (send) => send({ kind: "list" }));
			const byId = new Map(jobs.map((job) => [job.id, job]));
			return (
				byId.get(r0.id)?.state === "interrupted" &&
				byId.get(r1b.id)?.state === "draft" &&
				byId.get(q2.id)?.state === "completed" &&
				byId.get(r2b.id)?.state === "draft"
			);
		}, "recovered queue completed in order");
		assert.deepEqual(
			dispatched.slice(beforeRestart),
			["review:first.md", "review:fourth.md", "review:second.md", "question:Recovery queue check", "review:third.md"],
			"Recovered worker must preserve earlier review before question and question before later review",
		);
	} finally {
		releaseR1.release();
		releaseR0.release();
		onProviderRequest = async ({ res, turn, label }) => {
			await sendStreamResponse(res, turn, { delayMs: 50, answer: `Feedback saved for ${label}.` });
		};
	}
}

async function checkQueueLegacyRecords(trial) {
	await startWorker(trial);
	const { recipient } = await withConnection(trial, (send) =>
		send({
			kind: "prepare",
			submission: { kind: "question", schedule: "schedule.md", instruction: "probe", model: MODEL, priority: false },
		}),
	);
	for (const { child, exit } of trial.children) {
		child.kill("SIGTERM");
		await exit;
	}
	trial.children.length = 0;

	const writeLegacy = (record) => {
		const path = join(trial.records, `${record.id}.json`);
		writeFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
		chmodSync(path, 0o600);
	};
	const r1Id = randomUUID();
	const qId = randomUUID();
	const r2Id = randomUUID();
	// R1 completed step 1 before upgrade, so its legacy round-robin order (4) exceeds Q (2) and R2 (3).
	writeLegacy({
		version: 1,
		id: r1Id,
		state: "queued",
		priority: "review",
		order: 4,
		createdAt: 1000,
		work: {
			kind: "review",
			rubric: { path: "rubric.md", text: "Name one verifiable fact.\n" },
			reports: [
				{ path: "first.md", text: "The lab ran five trials.\n" },
				{ path: "second.md", text: "The lab recorded two failures.\n" },
			],
		},
		instruction: "Legacy R1",
		recipient,
		steps: [{ attempts: 1, result: "Prior step 1" }, { attempts: 0 }],
		nextStep: 1,
	});
	writeLegacy({
		version: 1,
		id: qId,
		state: "queued",
		priority: "after-reviews",
		order: 2,
		createdAt: 1001,
		work: {
			kind: "question",
			schedule: { path: "schedule.md", text: "2026-12-08 Submit lab summary.\n" },
			submittedAt: "2026-12-07T12:00:00.000Z",
			localDate: "2026-12-07",
			timeZone: "UTC",
		},
		instruction: "Legacy question",
		recipient,
		steps: [{ attempts: 0 }],
		nextStep: 0,
	});
	writeLegacy({
		version: 1,
		id: r2Id,
		state: "queued",
		priority: "review",
		order: 3,
		createdAt: 1002,
		work: {
			kind: "review",
			rubric: { path: "rubric.md", text: "Name one verifiable fact.\n" },
			reports: [{ path: "third.md", text: "The lab recorded three passes.\n" }],
		},
		instruction: "Legacy R2",
		recipient,
		steps: [{ attempts: 0 }],
		nextStep: 0,
	});
	const before = dispatched.length;
	await startWorker(trial);
	await untilAsync(async () => {
		const jobs = await withConnection(trial, (send) => send({ kind: "list" }));
		const byId = new Map(jobs.map((job) => [job.id, job]));
		return (
			byId.get(r1Id)?.state === "draft" &&
			byId.get(qId)?.state === "completed" &&
			byId.get(r2Id)?.state === "draft"
		);
	}, "legacy records completed");
	assert.deepEqual(
		dispatched.slice(before),
		["review:second.md", "question:Legacy question", "review:third.md"],
		"Legacy records without submittedOrder must preserve R1 -> Q -> R2",
	);
}

const CHECKS = [
	["before-publication", checkPublication],
	["after-publication", checkPublication],
	["ENOSPC", checkStorageFailure],
	["before-first-checkpoint", checkCheckpointKill],
	["before-result-checkpoint", checkCheckpointKill],
	["after-result-checkpoint", checkCheckpointKill],
	["after-draft-checkpoint", checkCheckpointKill],
	["queue-no-jump", checkQueueNoJump],
	["queue-round-robin-and-priority", checkQueueRoundRobinAndPriority],
	["queue-pause-recovery", checkQueuePauseAndRecovery],
	["queue-legacy-records", checkQueueLegacyRecords],
];

let passed = false;
try {
	for (const [fault, check] of CHECKS) {
		const trial = trialFor(fault);
		try {
			await check(trial);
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
