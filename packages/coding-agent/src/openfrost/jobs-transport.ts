import { spawn } from "node:child_process";
import { lstatSync, mkdirSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
	JOB_ID_PATTERN,
	type JobDetails,
	type JobDisclosure,
	type JobRequest,
	type JobResponse,
	type JobSummary,
} from "./jobs-types.ts";
import { sanitizeSkillText } from "./skills.ts";
import { projectId } from "./storage.ts";

export const JOBS_WORKER_FLAG = "--jobs-worker";
export const JOBS_WORKER_LEASE_BUSY = 75;
const VERSION = 1;
const REQUEST_LIMIT = 64 * 1024;
const RESPONSE_LIMIT = 8 * 1024 * 1024;
const STDERR_CAPTURE_LIMIT = 4 * 1024;
const MAX_DIAGNOSTIC_CHARS = 300;
const DISCONNECTED = "Job worker disconnected. Reopen /jobs to check saved work.";

const id = Type.String({ pattern: JOB_ID_PATTERN });
const ref = Type.String({ minLength: 1, maxLength: 512 });
const path = Type.String({ minLength: 1, maxLength: 4096 });
const instruction = Type.String({ minLength: 1, maxLength: 4096, pattern: "\\S" });
const model = Type.Object({ provider: ref, id: ref });
const recipient = Type.Object({ provider: ref, id: ref, endpoint: Type.String(), identity: Type.String() });
const submission = Type.Union([
	Type.Object({
		kind: Type.Literal("review"),
		rubric: path,
		reports: Type.Array(path, { minItems: 1 }),
		instruction,
		model,
	}),
	Type.Object({ kind: Type.Literal("question"), schedule: path, instruction, model, priority: Type.Boolean() }),
]);
const requestSchema = Type.Object({
	version: Type.Literal(VERSION),
	request: Type.Union([
		Type.Object({ kind: Type.Literal("list") }),
		Type.Object({ kind: Type.Literal("prepare"), submission }),
		Type.Object({
			kind: Type.Union(
				["submit", "inspect", "pause", "resume", "retry", "cancel", "prepare-consent"].map((kind) =>
					Type.Literal(kind),
				),
			),
			id,
		}),
		Type.Object({ kind: Type.Literal("consent"), id, recipient }),
		Type.Object({ kind: Type.Literal("rename"), id, name: Type.String({ maxLength: 120 }) }),
		Type.Object({ kind: Type.Literal("approve"), id, token: id }),
	]),
});
const responseSchema = Type.Object({
	version: Type.Literal(VERSION),
	response: Type.Union([
		Type.Object({ kind: Type.Literal("ok"), value: Type.Unknown() }),
		Type.Object({ kind: Type.Literal("error"), message: Type.String() }),
	]),
});

export function jobsSocketPath(agentDir: string, project: string): string {
	const uid = process.getuid?.();
	if (process.platform !== "linux" || uid === undefined) throw new Error("Project jobs are available on Linux.");
	const directory = `/tmp/openfrost-jobs-${uid}`;
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const stats = lstatSync(directory);
	if (!stats.isDirectory() || stats.uid !== uid || (stats.mode & 0o077) !== 0) {
		throw new Error("The OpenFrost jobs socket directory must be private and owned by your user.");
	}
	return join(directory, `${projectId(`${agentDir}\0${project}`)}.sock`);
}

export function readJobFrames(socket: Socket, limit: number, onFrame: (line: string) => void): void {
	let pending = "";
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		pending += chunk;
		let end = pending.indexOf("\n");
		while (end !== -1 && end <= limit && !socket.destroyed) {
			const line = pending.slice(0, end);
			pending = pending.slice(end + 1);
			onFrame(line);
			end = pending.indexOf("\n");
		}
		if (pending.length > limit) socket.destroy();
	});
}

export function parseJobRequest(line: string): JobRequest {
	const value: unknown = JSON.parse(line);
	if (!Value.Check(requestSchema, value))
		throw new Error("Invalid jobs request. Reopen /jobs using the same preview version.");
	// The tagged request schema above validates the wire format before dispatch.
	return value.request as JobRequest;
}

export function serveJobRequests(
	socket: Socket,
	handle: (request: JobRequest) => Promise<JobResponse>,
	dispatch: () => void,
): void {
	let busy = false;
	socket.on("error", () => socket.destroy());
	readJobFrames(socket, REQUEST_LIMIT, (line) => {
		if (busy) {
			socket.destroy();
			return;
		}
		busy = true;
		void Promise.resolve()
			.then(() => handle(parseJobRequest(line)))
			.then(
				(value) => ({ kind: "ok", value }),
				(error: unknown) => ({
					kind: "error",
					message: error instanceof Error ? error.message : "Job request failed.",
				}),
			)
			.then((response) => {
				busy = false;
				if (!socket.destroyed) socket.write(`${JSON.stringify({ version: VERSION, response })}\n`);
				dispatch();
			});
	});
}

type Response<Request extends JobRequest> = Request["kind"] extends "list"
	? JobSummary[]
	: Request["kind"] extends "prepare" | "prepare-consent"
		? JobDisclosure
		: JobDetails;

export class JobsClient {
	private readonly socket: Socket;
	private request: ReturnType<typeof Promise.withResolvers<unknown>> | undefined;

	constructor(socket: Socket) {
		this.socket = socket;
		socket.on("close", () => this.request?.reject(new Error(DISCONNECTED)));
		socket.on("error", () => socket.destroy());
		readJobFrames(socket, RESPONSE_LIMIT, (line) => {
			try {
				const value: unknown = JSON.parse(line);
				if (!Value.Check(responseSchema, value) || !this.request) throw new Error(DISCONNECTED);
				if (value.response.kind === "ok") this.request.resolve(value.response.value);
				else this.request.reject(new Error(value.response.message));
			} catch {
				socket.destroy();
			}
		});
	}

	async send<Request extends JobRequest>(request: Request): Promise<Response<Request>> {
		if (this.socket.destroyed || this.request) throw new Error(DISCONNECTED);
		const frame = JSON.stringify({ version: VERSION, request });
		if (frame.length > REQUEST_LIMIT) throw new Error("The job form exceeds its input limit.");
		const pending = Promise.withResolvers<unknown>();
		this.request = pending;
		const timeout = setTimeout(() => this.socket.destroy(), 25_000);
		try {
			this.socket.write(`${frame}\n`);
			return (await pending.promise) as Response<Request>;
		} finally {
			clearTimeout(timeout);
			this.request = undefined;
		}
	}

	close(): void {
		this.socket.destroy();
	}
}

async function connect(path: string): Promise<JobsClient | undefined> {
	const socket = createConnection(path);
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => socket.destroy(new Error(DISCONNECTED)), 1_000);
		const failed = (error: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(undefined);
			else reject(error);
		};
		socket.once("error", failed);
		socket.once("connect", () => {
			clearTimeout(timer);
			socket.off("error", failed);
			resolve(new JobsClient(socket));
		});
	});
}

function sanitizeJobsDiagnostic(text: string): string {
	const redacted = sanitizeSkillText(stripVTControlCharacters(text))
		.replace(
			/(\b[A-Z0-9_]+_(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|PASSWORD)\b\s*[:=]\s*)(["']?)([^\s"']+?)(?=[.,;:!?)]*(?:\s|$)|["'])/giu,
			"$1$2<redacted>",
		)
		.replace(/^OpenFrost:\s*/u, "")
		.trim();
	if (redacted.length <= MAX_DIAGNOSTIC_CHARS) return redacted;
	return `${redacted.slice(0, MAX_DIAGNOSTIC_CHARS - 1).trimEnd()}…`;
}

export async function openJobsClient(agentDir: string, project: string): Promise<JobsClient> {
	const path = jobsSocketPath(agentDir, project);
	const existing = await connect(path);
	if (existing) return existing;
	const executable = process.argv[1];
	if (!executable) throw new Error("Launch /jobs from openfrost-preview.");
	const deadline = performance.now() + 8_000;
	while (performance.now() < deadline) {
		const worker = spawn(process.execPath, [executable, JOBS_WORKER_FLAG], {
			cwd: project,
			detached: true,
			stdio: ["ignore", "ignore", "pipe"],
		});
		worker.unref();

		let diagnostic = "";
		const stderr = worker.stderr;
		stderr?.setEncoding("utf8").on("data", (chunk: string) => {
			diagnostic += chunk.slice(0, STDERR_CAPTURE_LIMIT - diagnostic.length);
		});
		stderr?.on("error", () => {});

		const closed = Promise.withResolvers<void>();
		let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
		let spawnError: Error | undefined;
		worker.once("error", (error) => {
			spawnError = error;
			closed.resolve();
		});
		worker.once("close", (code, signal) => {
			exit = { code, signal };
			closed.resolve();
		});

		try {
			do {
				const client = await connect(path);
				if (client) return client;
				if (exit || spawnError) break;
				await Promise.race([closed.promise, delay(100)]);
			} while (performance.now() < deadline);

			if (exit?.code !== JOBS_WORKER_LEASE_BUSY) {
				const detail = sanitizeJobsDiagnostic(spawnError?.message ?? diagnostic);
				if (detail) throw new Error(`Could not start the job worker: ${detail}`);
				const status = exit?.signal ?? exit?.code;
				const suffix = status == null ? "" : ` (${exit?.signal ? "signal" : "exit code"} ${status})`;
				throw new Error(
					`Could not start the job worker${suffix}. Check preview home permissions and reopen /jobs.`,
				);
			}
		} finally {
			stderr?.destroy();
		}

		// The lease holder may still be starting, or its lease may be about to expire after a crash.
		const retryAt = Math.min(deadline, performance.now() + 800);
		while (performance.now() < retryAt) {
			await delay(100);
			const client = await connect(path);
			if (client) return client;
		}
	}
	throw new Error("The project job worker is still holding its lease. Reopen /jobs to try again.");
}
