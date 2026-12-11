export const MAX_JOB_REPORTS = 8;
export const JOB_ID_PATTERN = "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$";

export function validJobFilename(name: string): boolean {
	return /^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,115}\.md$/u.test(name) && Buffer.byteLength(name) <= 255;
}

export type JobModel = { provider: string; id: string };
export type JobRecipient = JobModel & { endpoint: string; identity: string };
export type JobInput = { path: string; text: string };
export type JobPriority = "priority" | "review" | "after-reviews";

export type JobWork =
	| { kind: "review"; rubric: JobInput; reports: JobInput[] }
	| { kind: "question"; schedule: JobInput; submittedAt: string; localDate: string; timeZone: string };

export const JOB_STATES = [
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
] as const;
export type JobState = (typeof JOB_STATES)[number];

export type Draft = {
	text: string;
	name: string;
	token: string;
	stage?: { name: string; dev: string; ino: string };
};

export type Job = {
	version: 1;
	id: string;
	state: JobState;
	priority: JobPriority;
	order: number;
	submittedOrder?: number;
	createdAt: number;
	work: JobWork;
	instruction: string;
	recipient: JobRecipient;
	steps: { attempts: number; result?: string }[];
	nextStep: number;
	pauseRequested?: boolean;
	draft?: Draft;
};

export type JobSummary = {
	id: string;
	kind: JobWork["kind"];
	state: JobState;
	completed: number;
	total: number;
	pauseRequested?: boolean;
};

export type JobDetails = JobSummary & {
	results: { label: string; text: string }[];
	draft?: Pick<Draft, "name" | "text" | "token">;
};

export type JobSubmission =
	| { kind: "review"; rubric: string; reports: string[]; instruction: string; model: JobModel }
	| { kind: "question"; schedule: string; instruction: string; model: JobModel; priority: boolean };

export type JobDisclosure = {
	id: string;
	files: { path: string; bytes: number }[];
	instruction: string;
	recipient: JobRecipient;
};

export type JobRequest =
	| { kind: "list" }
	| { kind: "prepare"; submission: JobSubmission }
	| { kind: "submit" | "inspect" | "pause" | "resume" | "retry" | "cancel" | "prepare-consent"; id: string }
	| { kind: "consent"; id: string; recipient: JobRecipient }
	| { kind: "rename"; id: string; name: string }
	| { kind: "approve"; id: string; token: string };

export type JobResponse = JobSummary[] | JobDetails | JobDisclosure;
