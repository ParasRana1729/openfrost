import { constants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import type { ExtensionAPI } from "../core/extensions/types.ts";
import {
	allToolNames,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ToolName,
} from "../core/tools/index.ts";
import { resolveToCwd } from "../core/tools/path-utils.ts";
import { editRenderers } from "../core/tools/renderers/edit.ts";
import { projectFileAccess } from "./project-files.ts";

const MODES = [
	{ label: "Chat only", tools: [] },
	{ label: "Read only", tools: ["read"] },
	{ label: "Workspace write", tools: ["read", "edit", "write"] },
] satisfies { label: string; tools: ToolName[] }[];

const workspaceTools = new Set<ToolName>(MODES.flatMap((mode) => mode.tools));
export const excludedPreviewTools = [...allToolNames].filter((name) => !workspaceTools.has(name));

export function registerPermissions(pi: ExtensionAPI, cwd: string, agentDir: string, assertLease: () => void): void {
	let current = MODES[0];
	const { checkPath, openFile } = projectFileAccess(cwd, agentDir, assertLease);

	async function readFile(path: string): Promise<Buffer> {
		const file = await openFile(path, constants.O_RDONLY);
		try {
			return await file.readFile();
		} finally {
			await file.close();
		}
	}

	async function writeFile(path: string, content: string, create: boolean): Promise<void> {
		const file = await openFile(path, constants.O_WRONLY, create);
		try {
			await file.truncate();
			await file.writeFile(content, "utf8");
		} finally {
			await file.close();
		}
	}

	const read = createReadToolDefinition(cwd, {
		operations: {
			resolvePath: resolveToCwd,
			access: (path) => checkPath(path, "file"),
			readFile,
			async *createReadStream(path) {
				const file = await openFile(path, constants.O_RDONLY);
				try {
					const { size } = await file.stat();
					if (size > 0) yield* file.createReadStream({ end: size - 1, autoClose: false });
				} finally {
					await file.close();
				}
			},
		},
	});
	const edit = createEditToolDefinition(cwd, {
		operations: {
			async access(path) {
				await checkPath(path, "file");
				await access(path, constants.R_OK | constants.W_OK);
			},
			readFile,
			writeFile: (path, content) => writeFile(path, content, false),
		},
	});
	const write = createWriteToolDefinition(cwd, {
		operations: {
			async mkdir(path) {
				await checkPath(path, "directory", true);
				await mkdir(path, { recursive: true });
			},
			writeFile: (path, content) => writeFile(path, content, true),
		},
	});
	pi.registerTool({
		...read,
		defaultActive: false,
		description: "Read a text file inside the current project. Use offset and limit to read part of a large file.",
	});
	pi.registerTool({
		...edit,
		defaultActive: false,
		renderCall: (args, theme, context) =>
			// The default preview reads from disk before the tool's permission checks.
			editRenderers.renderCall(args, theme, { ...context, argsComplete: false }),
	});
	pi.registerTool({ ...write, defaultActive: false });

	pi.on("session_start", (_event, ctx) => {
		pi.setActiveTools(current.tools);
		ctx.ui.setStatus("openfrost-permission", `Permissions: ${current.label}`);
	});
	pi.on("tool_call", (event) => {
		if (!current.tools.some((name) => name === event.toolName)) {
			return { block: true, reason: "Permission denied. Use /permissions to change file access." };
		}
	});
	pi.registerCommand("permissions", {
		description: "Choose OpenFrost file permissions",
		handler: async (_args, ctx) => {
			if (!ctx.isIdle()) {
				ctx.ui.notify("Wait for the current turn to settle before changing permissions.", "warning");
				return;
			}
			const labels = MODES.map((mode) => (mode === current ? `${mode.label} (current)` : mode.label));
			const selection = await ctx.ui.select(
				[
					"Choose permissions",
					"Chat only blocks file access.",
					"Read only allows reading project files.",
					"Workspace write also allows editing, creating and overwriting project files.",
					"",
					"File tool results are sent to the model and saved in this session.",
				].join("\n"),
				labels,
				{ blockedKind: "permission" },
			);
			if (selection === undefined) return;
			const mode = MODES[labels.indexOf(selection)];
			if (!mode || mode === current) return;
			assertLease();
			pi.setActiveTools(mode.tools);
			current = mode;
			ctx.ui.setStatus("openfrost-permission", `Permissions: ${current.label}`);
		},
	});
}
