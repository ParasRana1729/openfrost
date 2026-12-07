import { randomUUID } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { JOB_ID_PATTERN, type Job, type JobState, MAX_JOB_REPORTS, validJobFilename } from "./jobs-types.ts";
import { fsyncDirectory } from "./storage.ts";

const id = Type.String({ pattern: JOB_ID_PATTERN });
const string = Type.String();
const input = Type.Object({ path: string, text: string });
const unsigned = Type.String({ pattern: "^[0-9]+$" });
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const states = [
	"queued",
	"running",
	"paused",
	"interrupted",
	"canceled",
	"failed",
	"consent",
	"draft",
	"publishing",
	"published",
	"completed",
] as const satisfies readonly JobState[];
const schema = Type.Object({
	version: Type.Literal(1),
	id,
	state: Type.Union(states.map((state) => Type.Literal(state))),
	priority: Type.Union([Type.Literal("priority"), Type.Literal("review"), Type.Literal("after-reviews")]),
	order: count,
	createdAt: count,
	work: Type.Union([
		Type.Object({
			kind: Type.Literal("review"),
			rubric: input,
			reports: Type.Array(input, { minItems: 1, maxItems: MAX_JOB_REPORTS }),
		}),
		Type.Object({
			kind: Type.Literal("question"),
			schedule: input,
			submittedAt: string,
			localDate: string,
			timeZone: string,
		}),
	]),
	instruction: string,
	recipient: Type.Object({ provider: string, id: string, endpoint: string, identity: string }),
	steps: Type.Array(Type.Object({ attempts: count, result: Type.Optional(string) }), {
		minItems: 1,
		maxItems: MAX_JOB_REPORTS,
	}),
	nextStep: count,
	pauseRequested: Type.Optional(Type.Boolean()),
	draft: Type.Optional(
		Type.Object({
			text: string,
			name: string,
			token: id,
			stage: Type.Optional(Type.Object({ name: string, dev: unsigned, ino: unsigned })),
		}),
	),
});

function stageName(jobId: string, token: string): string {
	return `.openfrost-stage-${jobId}-${token}.tmp`;
}

function parseRecord(text: string, filename: string): Job {
	const job: unknown = JSON.parse(text);
	if (!Value.Check(schema, job)) throw new Error(`Unsupported or damaged job record ${filename}.`);
	const stepCount = job.work.kind === "review" ? job.work.reports.length : 1;
	const hasDraft = job.state === "draft" || job.state === "publishing" || job.state === "published";
	const done = hasDraft || job.state === "completed";
	if (
		`${job.id}.json` !== filename ||
		job.steps.length !== stepCount ||
		job.nextStep > stepCount ||
		job.steps.some((step, index) => (step.result !== undefined) !== index < job.nextStep) ||
		(job.state !== "canceled" && done !== (job.nextStep === stepCount)) ||
		hasDraft !== (job.draft !== undefined) ||
		(job.state === "publishing" && !job.draft?.stage) ||
		(job.draft &&
			(!validJobFilename(job.draft.name) ||
				(job.draft.stage &&
					(job.state === "draft" || job.draft.stage.name !== stageName(job.id, job.draft.token)))))
	) {
		throw new Error(`Inconsistent job record ${filename}.`);
	}
	return job;
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

function matchesStage(path: string, stage: NonNullable<NonNullable<Job["draft"]>["stage"]>): boolean {
	const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return !!stat?.isFile() && stat.dev.toString() === stage.dev && stat.ino.toString() === stage.ino;
}

export class JobsStorage {
	private readonly directory: string;
	private readonly directoryIdentity: BigIntStats;
	private readonly project: string;
	private readonly projectIdentity: BigIntStats;
	private readonly assertLease: () => void;

	constructor(directory: string, project: string, assertLease: () => void) {
		this.directory = directory;
		this.directoryIdentity = lstatSync(directory, { bigint: true });
		if (!this.directoryIdentity.isDirectory() || (this.directoryIdentity.mode & 0o077n) !== 0n) {
			throw new Error("Job records require a private directory.");
		}
		this.project = project;
		this.projectIdentity = lstatSync(project, { bigint: true });
		this.assertLease = assertLease;
	}

	read(): Job[] {
		this.assertWritable();
		const jobs: Job[] = [];
		const decoder = new TextDecoder("utf-8", { fatal: true });
		for (const file of readdirSync(this.directory)) {
			if (!file.endsWith(".json")) continue;
			const fd = openSync(
				join(this.directory, file),
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
			try {
				const stat = fstatSync(fd);
				if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0)
					throw new Error(`Job record ${file} must be private.`);
				jobs.push(parseRecord(decoder.decode(readFileSync(fd)), file));
			} finally {
				closeSync(fd);
			}
		}
		return jobs;
	}

	save(job: Job): void {
		this.assertWritable();
		const target = join(this.directory, `${job.id}.json`);
		const temporary = `${target}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, `${JSON.stringify(job)}\n`, { flag: "wx", mode: 0o600, flush: true });
			this.assertWritable();
			renameSync(temporary, target);
			fsyncDirectory(this.directory);
		} catch (error) {
			// A failed rename or process crash may leave an ignored private temporary record.
			try {
				unlinkSync(temporary);
			} catch {
				/* Preserve the original storage error. */
			}
			throw error;
		}
	}

	publish(job: Job): void {
		const draft = job.draft;
		if (!draft || job.state !== "draft") return;
		this.withProjectDirectory((root, fd) => {
			const destination = join(root, draft.name);
			if (lstatSync(destination, { throwIfNoEntry: false })) return;
			const name = stageName(job.id, draft.token);
			const stagePath = join(root, name);
			writeFileSync(stagePath, draft.text, { flag: "wx", mode: 0o600, flush: true });
			const staged = lstatSync(stagePath, { bigint: true });
			fsyncSync(fd);
			draft.stage = { name, dev: staged.dev.toString(), ino: staged.ino.toString() };
			job.state = "publishing";
			this.save(job);
			this.assertWritable();
			if (realpathSync(root) !== this.project || !matchesStage(stagePath, draft.stage)) {
				throw new Error("The project or staged draft changed before publication.");
			}
			try {
				linkSync(stagePath, destination);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			this.finishPublication(job, root, fd);
		});
	}

	recoverPublication(job: Job): void {
		const draft = job.draft;
		if (!draft) return;
		this.withProjectDirectory((root, fd) => {
			if (job.state === "publishing") {
				this.finishPublication(job, root, fd);
			} else if (job.state === "published" && draft.stage) {
				const path = join(root, draft.stage.name);
				if (matchesStage(path, draft.stage)) {
					unlinkSync(path);
					fsyncSync(fd);
				}
			} else if (job.state === "draft") {
				// A crash while staging can leave a private file before its inode was recorded.
				const path = join(root, stageName(job.id, draft.token));
				const stat = lstatSync(path, { throwIfNoEntry: false });
				if (stat?.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0) {
					unlinkSync(path);
					fsyncSync(fd);
				}
			}
		});
	}

	private finishPublication(job: Job, root: string, fd: number): void {
		const draft = job.draft;
		const stage = draft?.stage;
		if (!stage) throw new Error("Missing staged draft identity.");
		const stagePath = join(root, stage.name);
		if (matchesStage(join(root, draft.name), stage)) {
			fsyncSync(fd);
			job.state = "published";
			this.save(job);
			if (matchesStage(stagePath, stage)) unlinkSync(stagePath);
		} else {
			if (matchesStage(stagePath, stage)) unlinkSync(stagePath);
			job.state = "draft";
			delete draft.stage;
			this.save(job);
		}
		fsyncSync(fd);
	}

	private assertWritable(): void {
		this.assertLease();
		if (!sameFile(lstatSync(this.directory, { bigint: true }), this.directoryIdentity)) {
			throw new Error("Job records directory changed while the worker was open.");
		}
	}

	private withProjectDirectory(action: (path: string, descriptor: number) => void): void {
		this.assertWritable();
		const fd = openSync(this.project, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
		try {
			// A pinned directory keeps staging, linking, and cleanup on the approved filesystem.
			const root = `/proc/self/fd/${fd}`;
			if (!sameFile(fstatSync(fd, { bigint: true }), this.projectIdentity) || realpathSync(root) !== this.project) {
				throw new Error("The project root changed while the worker was open.");
			}
			action(root, fd);
		} finally {
			closeSync(fd);
		}
	}
}
