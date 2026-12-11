import { constants } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { projectFileAccess } from "../src/openfrost/project-files.ts";

test("Windows project file access resolves aliases for the project and its private data", async () => {
	const root = await mkdtemp(join(tmpdir(), "openfrost-project-files-"));
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	try {
		const actualProject = join(root, "Long Project Name");
		const actualPrivateHome = join(actualProject, "private");
		const project = join(root, "WORKSP~1");
		const privateHome = join(root, "DATAHO~1");
		await mkdir(actualPrivateHome, { recursive: true });
		await symlink(actualProject, project, "junction");
		await symlink(actualPrivateHome, privateHome, "junction");
		await writeFile(join(actualProject, "notes.txt"), "project notes");
		await writeFile(join(actualPrivateHome, "models.json"), "{}");

		// Directory aliases exercise the same lexical versus native path comparison as Windows short names.
		Object.defineProperty(process, "platform", { value: "win32" });
		const { openFile } = projectFileAccess(project, privateHome, () => {});
		const file = await openFile(join(project, "notes.txt"), constants.O_RDONLY);
		try {
			expect(await file.readFile("utf8")).toBe("project notes");
		} finally {
			await file.close();
		}
		await expect(openFile(join(project, "private", "models.json"), constants.O_RDONLY)).rejects.toThrow(
			"Permission denied",
		);
	} finally {
		if (platform) Object.defineProperty(process, "platform", platform);
		await rm(root, { recursive: true, force: true });
	}
});
