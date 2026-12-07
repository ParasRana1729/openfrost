import { constants } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "../core/model-runtime.ts";
import type { Job, JobInput, JobModel, JobRecipient } from "./jobs-types.ts";
import type { projectFileAccess } from "./project-files.ts";
import { recipientFor } from "./turn-lifecycle.ts";

const MAX_INPUT_BYTES = 32 * 1024;

export async function snapshotJobInput(
	openFile: ReturnType<typeof projectFileAccess>["openFile"],
	project: string,
	input: string,
): Promise<JobInput> {
	const path = resolve(project, input);
	const name = relative(project, path);
	const file = await openFile(path, constants.O_RDONLY).catch((error: unknown) => {
		if (error instanceof Error && "code" in error && error.code === "ECOMPROMISED") throw error;
		throw new Error(`Cannot open ${input}. Choose a regular file inside the current project.`);
	});
	try {
		const tooLarge = () => new Error(`${name} exceeds the 32 KiB limit for each job input.`);
		if ((await file.stat()).size > MAX_INPUT_BYTES) throw tooLarge();
		const buffer = Buffer.alloc(MAX_INPUT_BYTES + 1);
		let length = 0;
		while (length < buffer.length) {
			const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
			if (!bytesRead) break;
			length += bytesRead;
		}
		if (length > MAX_INPUT_BYTES) throw tooLarge();
		try {
			return {
				path: name,
				text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length)),
			};
		} catch {
			throw new Error(`${name} must contain valid UTF-8 text.`);
		}
	} finally {
		await file.close();
	}
}

export function jobRecipient(model: Model<Api>): JobRecipient {
	const endpoint = new URL(model.baseUrl);
	endpoint.username = "";
	endpoint.password = "";
	endpoint.search = "";
	endpoint.hash = "";
	return { provider: model.provider, id: model.id, endpoint: endpoint.href, identity: recipientFor(model) };
}

export function sameJobRecipient(left: JobRecipient, right: JobRecipient): boolean {
	return left.provider === right.provider && left.id === right.id && left.identity === right.identity;
}

export async function resolveJobModel(agentDir: string, ref: JobModel, signal: AbortSignal) {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		allowModelNetwork: false,
		signal,
	}).catch(() => {
		throw new Error("Could not load the preview model configuration. Check models.json and auth.json.");
	});
	const model = runtime.getPhysicalModel(ref.provider, ref.id);
	if (!model) throw new Error("The job model is unavailable. Restore its preview configuration and retry.");
	const auth = await runtime.getAuth(model, { signal }).catch(() => undefined);
	if (!auth) throw new Error("Configure the job model credential in the preview home, then retry.");
	const effective = auth.auth.baseUrl ? { ...model, baseUrl: auth.auth.baseUrl } : model;
	return { runtime, model, recipient: jobRecipient(effective) };
}

export function jobPrompt(job: Job): string {
	const { work, instruction } = job;
	if (work.kind === "review") {
		return JSON.stringify({ instruction, rubric: work.rubric, report: work.reports[job.nextStep] });
	}
	return JSON.stringify({
		question: instruction,
		submittedAt: work.submittedAt,
		localDate: work.localDate,
		timeZone: work.timeZone,
		schedule: work.schedule,
	});
}
