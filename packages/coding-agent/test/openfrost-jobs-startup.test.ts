import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jobsSocketPath, openJobsClient, serveJobRequests } from "../src/openfrost/jobs-transport.ts";
import { openStorageLease, projectId } from "../src/openfrost/storage.ts";

const OPENFROST_ENTRY = fileURLToPath(new URL("../src/openfrost.ts", import.meta.url));
const PREVIEW_ENTRY = new URL("../src/openfrost/preview.ts", import.meta.url).href;

function withArgv1<T>(executable: string, fn: () => Promise<T>): Promise<T> {
	const previous = process.argv[1];
	process.argv[1] = executable;
	return fn().finally(() => {
		process.argv[1] = previous;
	});
}

function withSpawnCounter<T>(logPath: string, fn: () => Promise<T>): Promise<T> {
	const preload = join(dirname(logPath), "spawn-counter.mjs");
	writeFileSync(
		preload,
		[
			'import { appendFileSync } from "node:fs";',
			'if (process.argv.includes("--jobs-worker")) {',
			`  appendFileSync(${JSON.stringify(logPath)}, \`\${process.pid}\\n\`);`,
			"}",
		].join("\n"),
	);
	const prev = process.env.NODE_OPTIONS;
	process.env.NODE_OPTIONS = prev
		? `${prev} --import=${pathToFileURL(preload).href}`
		: `--import=${pathToFileURL(preload).href}`;
	return fn().finally(() => {
		if (prev === undefined) delete process.env.NODE_OPTIONS;
		else process.env.NODE_OPTIONS = prev;
	});
}

describe.skipIf(process.platform !== "linux")("OpenFrost jobs worker startup", () => {
	const savedHome = process.env.OPENFROST_PREVIEW_HOME;
	let tempRoot: string;
	let homeDir: string;
	let projectDir: string;
	let socketPath: string;

	beforeEach(() => {
		tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-jobs-startup-")));
		homeDir = join(tempRoot, "home");
		projectDir = join(tempRoot, "project");
		mkdirSync(homeDir, { recursive: true, mode: 0o700 });
		mkdirSync(projectDir, { recursive: true });
		process.env.OPENFROST_PREVIEW_HOME = homeDir;
		socketPath = jobsSocketPath(homeDir, projectDir);
	});

	afterEach(() => {
		if (savedHome === undefined) delete process.env.OPENFROST_PREVIEW_HOME;
		else process.env.OPENFROST_PREVIEW_HOME = savedHome;
		const ownerFile = join(homeDir, "jobs", `${projectId(projectDir)}.lock`, "owner");
		if (existsSync(ownerFile)) {
			try {
				const ownerPid = Number(/^([1-9][0-9]*):/.exec(readFileSync(ownerFile, "utf8"))?.[1]);
				if (Number.isSafeInteger(ownerPid) && ownerPid !== process.pid) process.kill(ownerPid, "SIGKILL");
			} catch {
				// Ignore cleanup errors.
			}
		}
		try {
			rmSync(socketPath, { force: true });
		} catch {
			// Ignore socket cleanup errors.
		}
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("fails fast on deterministic non-zero worker exit without repeating spawns and surfaces bounded redacted diagnostics", async () => {
		const spawnLog = join(tempRoot, "spawns.log");
		const workerScript = join(tempRoot, "failing-worker.mjs");
		const hugeTail = "Z".repeat(8192);
		writeFileSync(
			workerScript,
			[
				'import { appendFileSync } from "node:fs";',
				`appendFileSync(${JSON.stringify(spawnLog)}, \`\${process.pid}\\n\`);`,
				"console.error(",
				'  "\\x1b[31mOpenFrost:\\x1b[0m ENOTDIR at https://alice:topsecret@example.com/v1 " +',
				'  "Bearer bearer_secret_123 sk-1234567890abcdef1234 OPENAI_API_KEY=raw_secret_val\\r\\n\\u202e" +',
				`  ${JSON.stringify(hugeTail)}`,
				");",
				"process.exit(1);",
			].join("\n"),
		);

		const startMs = performance.now();
		let caught: unknown;
		try {
			await withArgv1(workerScript, () => openJobsClient(homeDir, projectDir));
		} catch (error) {
			caught = error;
		}
		const elapsedMs = performance.now() - startMs;

		const spawns = readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean);
		expect(spawns).toHaveLength(1);
		expect(elapsedMs).toBeLessThan(2_500);
		expect(caught).toBeInstanceOf(Error);
		const message = (caught as Error).message;
		expect(message).toContain("ENOTDIR");
		expect(message.length).toBeLessThanOrEqual(400);
		expect(message).not.toContain("topsecret");
		expect(message).not.toContain("bearer_secret_123");
		expect(message).not.toContain("sk-1234567890abcdef1234");
		expect(message).not.toContain("raw_secret_val");
		expect(message).not.toMatch(/[\x00-\x1f\x7f\u202e]/);
	});

	it.each([
		{ entry: "jobs directory", error: /ENOTDIR/ },
		{ entry: "jobs socket", error: /socket path is occupied/ },
		{ entry: "jobs lock", error: /open in another preview/ },
	])(
		"fails fast when a file occupies the $entry path",
		async ({ entry, error }) => {
			const directory = join(homeDir, "jobs");
			let occupiedPath = directory;
			if (entry === "jobs socket") occupiedPath = socketPath;
			if (entry === "jobs lock") {
				mkdirSync(directory);
				occupiedPath = join(directory, `${projectId(projectDir)}.lock`);
			}
			writeFileSync(occupiedPath, "occupied by a file");
			const spawnLog = join(tempRoot, "real-spawns.log");

			await expect(
				withSpawnCounter(spawnLog, () => withArgv1(OPENFROST_ENTRY, () => openJobsClient(homeDir, projectDir))),
			).rejects.toThrow(error);
			expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(1);
		},
		20_000,
	);

	it("connects to a delayed winner after a worker exits on lease contention", async () => {
		const directory = join(homeDir, "jobs", projectId(projectDir));
		const lease = openStorageLease(directory, { staleMs: 2_000 });
		const server = createServer((socket) =>
			serveJobRequests(
				socket,
				async () => [],
				() => {},
			),
		);
		const contender = join(tempRoot, "contender.mjs");
		const exitLog = join(tempRoot, "contender-exits.log");
		const spawnLog = join(tempRoot, "contender-spawns.log");
		writeFileSync(
			contender,
			[
				'import { appendFileSync } from "node:fs";',
				`import { startOpenFrost } from ${JSON.stringify(PREVIEW_ENTRY)};`,
				'await startOpenFrost(["--jobs-worker"]);',
				`appendFileSync(${JSON.stringify(exitLog)}, String(process.exitCode) + "\\n");`,
			].join("\n"),
		);
		const opening = withSpawnCounter(spawnLog, () => withArgv1(contender, () => openJobsClient(homeDir, projectDir)));
		void opening.catch(() => {});
		try {
			await vi.waitFor(() => expect(existsSync(exitLog)).toBe(true), { timeout: 8_000 });
			await delay(100);
			server.listen(socketPath);
			await once(server, "listening");

			const client = await opening;
			try {
				expect(await client.send({ kind: "list" })).toEqual([]);
			} finally {
				client.close();
			}
			expect(readFileSync(exitLog, "utf8").trim()).toBe("75");
			expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(1);
		} finally {
			lease.release();
			server.close();
			(await opening.catch(() => undefined))?.close();
		}
	}, 20_000);

	it("recovers once an expired crashed worker lease clears", async () => {
		const lockDir = join(homeDir, "jobs", `${projectId(projectDir)}.lock`);
		mkdirSync(lockDir, { recursive: true, mode: 0o700 });
		writeFileSync(join(lockDir, "owner"), "999999:crashed-worker");
		const recent = new Date(Date.now() - 1200);
		utimesSync(lockDir, recent, recent);

		const client = await withArgv1(OPENFROST_ENTRY, () => openJobsClient(homeDir, projectDir));
		try {
			expect(await client.send({ kind: "list" })).toEqual([]);
		} finally {
			client.close();
		}
		expect(existsSync(socketPath)).toBe(true);
	}, 20_000);
});
