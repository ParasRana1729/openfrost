import { join } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionUIContext } from "../core/extensions/types.ts";
import { keyHint } from "../modes/interactive/components/keybinding-hints.ts";
import { type JobsClient, openJobsClient } from "./jobs-transport.ts";
import {
	type JobDetails,
	type JobDisclosure,
	type JobSubmission,
	type JobSummary,
	MAX_JOB_REPORTS,
} from "./jobs-types.ts";

const REVIEW = "Review reports";
const PRIORITY_QUESTION = "Ask with priority";
const QUEUED_QUESTION = "Ask in queue";
type SubmissionAction = typeof REVIEW | typeof PRIORITY_QUESTION | typeof QUEUED_QUESTION;
const REFRESH = "Refresh";
const BACK = "Back";
const CANCEL = "Cancel job";
const PERMISSION_DIALOG = { blockedKind: "permission" } as const;

function visible(text: string): string {
	return text.replace(/[\p{Cf}]|[^\P{Cc}\n]/gu, (value) => `\\u{${value.codePointAt(0)!.toString(16)}}`);
}

function progress(job: JobSummary): string {
	const completed = `${job.completed} of ${job.total} reports completed`;
	switch (job.state) {
		case "running":
			if (job.kind === "question") return "Answering question";
			return `Reviewing report ${job.completed + 1} of ${job.total}${job.pauseRequested ? " (pause requested)" : ""}`;
		case "queued":
			return job.kind === "review" ? `Queued · ${completed}` : "Question queued";
		case "draft":
			return `Draft ready · ${completed}`;
		case "published":
			return "Feedback saved";
		case "publishing":
			return "Saving feedback";
		case "completed":
			return "Answer ready";
		case "consent":
			return "Destination changed · approval needed";
		case "interrupted":
			return `Interrupted${job.kind === "review" ? ` · ${completed}` : ""}`;
		case "failed":
			return `Step failed${job.kind === "review" ? ` · ${completed}` : ""}`;
		case "paused":
			return `Paused${job.kind === "review" ? ` · ${completed}` : ""}`;
		case "canceled":
			return "Canceled";
	}
}

function disclosureText(proposal: JobDisclosure): string {
	const { recipient, files, instruction } = proposal;
	return visible(
		[
			"Approve job inputs",
			`Model  ${recipient.provider}/${recipient.id}`,
			`Endpoint  ${recipient.endpoint}`,
			...files.map(({ path, bytes }) => `${path} (${bytes} bytes)`),
			`Request  ${instruction}`,
		].join("\n"),
	);
}

async function collectSubmission(
	ctx: ExtensionCommandContext,
	action: SubmissionAction,
): Promise<JobSubmission | undefined> {
	if (!ctx.model) {
		ctx.ui.notify("Choose a configured model with /model before creating a job.", "warning");
		return;
	}
	const model = { provider: ctx.model.provider, id: ctx.model.id };
	if (action !== REVIEW) {
		const schedule = await ctx.ui.input("Course schedule path");
		if (!schedule?.trim()) return;
		const instruction = await ctx.ui.input("Question");
		if (instruction?.trim())
			return { kind: "question", schedule, instruction, model, priority: action === PRIORITY_QUESTION };
		return;
	}
	const rubric = await ctx.ui.input("Review rubric path");
	if (!rubric?.trim()) return;
	const reports: string[] = [];
	while (reports.length < MAX_JOB_REPORTS) {
		const path = await ctx.ui.input(`Report path (up to ${MAX_JOB_REPORTS}, blank when done)`);
		if (path === undefined) return;
		if (!path.trim()) break;
		reports.push(path);
	}
	if (!reports.length) {
		ctx.ui.notify("Choose at least one report.", "warning");
		return;
	}
	const instruction = await ctx.ui.input("Review instruction");
	if (instruction?.trim()) return { kind: "review", rubric, reports, instruction, model };
}

async function submitJob(
	client: JobsClient,
	ctx: ExtensionCommandContext,
	action: SubmissionAction,
): Promise<string | undefined> {
	const submission = await collectSubmission(ctx, action);
	if (!submission) return;
	const proposal = await client.send({ kind: "prepare", submission });
	const choice = await ctx.ui.select(disclosureText(proposal), ["Cancel", "Submit job"], PERMISSION_DIALOG);
	if (choice !== "Submit job") return;
	try {
		const job = await client.send({ kind: "submit", id: proposal.id });
		ctx.ui.notify(`Job saved · ${job.id}`);
		return job.id;
	} catch (error) {
		ctx.ui.notify(`Check /jobs for submission ${proposal.id} before submitting again.`, "warning");
		throw error;
	}
}

async function readResult(ui: ExtensionUIContext, title: string, text: string, next: string): Promise<boolean> {
	return ui.custom<boolean>((tui, theme, keybindings, done) => {
		const heading = new Text(theme.fg("accent", visible(title)), 1, 0);
		const contents = new Text(visible(text), 1, 0);
		let offset = 0;
		let pageSize = 1;
		return {
			capturesViewportInput: true,
			render(width) {
				const header = heading.render(width);
				pageSize = Math.max(1, tui.terminal.rows - header.length - 8);
				const lines = contents.render(width);
				offset = Math.max(0, Math.min(offset, lines.length - pageSize));
				const hints = new Text(
					theme.fg("muted", `${keyHint("tui.select.confirm", next)}  ${keyHint("tui.select.cancel", "Back")}`),
					1,
					0,
				);
				const position =
					lines.length > pageSize
						? new Text(
								theme.fg(
									"muted",
									`Lines ${offset + 1}–${Math.min(offset + pageSize, lines.length)} of ${lines.length} · ${keyHint("tui.select.pageDown", "next page")}`,
								),
								1,
								0,
							).render(width)
						: [];
				return [...header, "", ...lines.slice(offset, offset + pageSize), "", ...position, ...hints.render(width)];
			},
			invalidate() {
				heading.invalidate();
				contents.invalidate();
			},
			handleInput(data) {
				if (keybindings.matches(data, "tui.select.confirm")) return done(true);
				if (keybindings.matches(data, "tui.select.cancel")) return done(false);
				if (keybindings.matches(data, "tui.select.up")) offset--;
				if (keybindings.matches(data, "tui.select.down")) offset++;
				if (keybindings.matches(data, "tui.select.pageUp")) offset -= pageSize;
				if (keybindings.matches(data, "tui.select.pageDown")) offset += pageSize;
				tui.requestRender();
			},
		};
	});
}

async function reviewDraft(
	client: JobsClient,
	ui: ExtensionUIContext,
	project: string,
	job: JobDetails,
): Promise<void> {
	if (!job.draft) return;
	const { name, text, token } = job.draft;
	const destination = join(project, name);
	if (!(await readResult(ui, `Draft for ${job.id}\nDestination  ${destination}`, text, "Review save options"))) return;
	if (job.state === "published") return;
	const choice = await ui.select(
		visible(`Save reviewed draft\n${destination}`),
		[BACK, "Change filename", "Approve and save"],
		PERMISSION_DIALOG,
	);
	if (choice === "Change filename") {
		const newName = await ui.input("New Markdown filename in the project root");
		if (newName?.trim()) await client.send({ kind: "rename", id: job.id, name: newName });
	} else if (choice === "Approve and save") {
		const result = await client.send({ kind: "approve", id: job.id, token });
		if (result.state === "published") ui.notify(visible(`Saved ${destination}`));
		else ui.notify(visible(`${name} already exists. Inspect the draft and choose Change filename.`), "warning");
	}
}

function detailActions(job: JobDetails): string[] {
	const actions = [REFRESH, BACK];
	if (job.results.length) actions.push(job.kind === "question" ? "Read answer" : "Read saved reviews");
	if (job.draft) actions.push("Inspect draft");
	if (job.state === "queued" || (job.state === "running" && !job.pauseRequested)) actions.push("Pause");
	if (job.state === "paused") actions.push("Resume");
	if (job.state === "interrupted" || job.state === "failed") actions.push("Retry step");
	if (job.state === "consent") actions.push("Review destination");
	if (!["canceled", "completed", "published", "publishing"].includes(job.state)) actions.push(CANCEL);
	return actions;
}

async function showJob(client: JobsClient, ctx: ExtensionCommandContext, id: string): Promise<void> {
	const ui = ctx.ui;
	for (;;) {
		const job = await client.send({ kind: "inspect", id });
		const action = await ui.select(`Job ${id}\n${progress(job)}`, detailActions(job));
		if (!action || action === BACK) return;
		try {
			switch (action) {
				case "Pause":
					await client.send({ kind: "pause", id });
					break;
				case "Resume":
					await client.send({ kind: "resume", id });
					break;
				case "Retry step":
					if (
						await ui.confirm("Retry this step?", "The provider may already have processed the previous attempt.")
					) {
						await client.send({ kind: "retry", id });
					}
					break;
				case CANCEL:
					if (
						await ui.confirm("Cancel this job?", "Any active request will be stopped. A draft will be discarded.")
					) {
						await client.send({ kind: "cancel", id });
					}
					break;
				case "Review destination": {
					const proposal = await client.send({ kind: "prepare-consent", id });
					const choice = await ui.select(
						disclosureText(proposal),
						[BACK, "Approve destination"],
						PERMISSION_DIALOG,
					);
					if (choice === "Approve destination")
						await client.send({ kind: "consent", id, recipient: proposal.recipient });
					break;
				}
				case "Inspect draft":
					await reviewDraft(client, ui, ctx.cwd, job);
					break;
				case "Read answer":
				case "Read saved reviews":
					await readResult(
						ui,
						action,
						job.results.map(({ label, text }) => `${label}\n\n${text}`).join("\n\n"),
						BACK,
					);
					break;
			}
		} catch (error) {
			notifyError(ui, error);
		}
	}
}

function notifyError(ui: ExtensionUIContext, error: unknown): void {
	ui.notify(visible(error instanceof Error ? error.message : "The project jobs request failed."), "error");
}

export function registerJobs(pi: ExtensionAPI, project: string, agentDir: string): void {
	pi.registerCommand("jobs", {
		description: "Review reports, ask priority questions, or open saved project jobs",
		handler: async (_args, ctx) => {
			let client: JobsClient | undefined;
			try {
				client = await openJobsClient(agentDir, project);
				for (;;) {
					const jobs = await client.send({ kind: "list" });
					const labels = jobs.map((job) => `${job.id} · ${progress(job)}`);
					const action = await ctx.ui.select("Project jobs", [
						REVIEW,
						PRIORITY_QUESTION,
						QUEUED_QUESTION,
						REFRESH,
						...labels,
						"Close",
					]);
					if (!action || action === "Close") return;
					if (action === REFRESH) continue;
					try {
						const id =
							action === REVIEW || action === PRIORITY_QUESTION || action === QUEUED_QUESTION
								? await submitJob(client, ctx, action)
								: jobs[labels.indexOf(action)]?.id;
						if (id) await showJob(client, ctx, id);
					} catch (error) {
						notifyError(ctx.ui, error);
					}
				}
			} catch (error) {
				notifyError(ctx.ui, error);
			} finally {
				client?.close();
			}
		},
	});
}
