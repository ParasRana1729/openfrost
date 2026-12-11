import { constants, realpathSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { isPathWithin } from "../utils/paths.ts";

function pathDenied(): Error {
	return new Error("Permission denied. OpenFrost can access regular files inside the current project only.");
}

export function projectFileAccess(cwd: string, agentDir: string, assertLease: () => void) {
	const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;
	// Native realpath expands Windows short names that the caller's paths can retain.
	const projectRoot = process.platform === "win32" ? realpathSync.native(cwd) : cwd;
	const privateRoot = process.platform === "win32" ? realpathSync.native(agentDir) : agentDir;

	async function checkPath(path: string, finalType: "file" | "directory", allowMissing = false): Promise<void> {
		assertLease();
		if (!isPathWithin(cwd, path) || isPathWithin(agentDir, path)) throw pathDenied();
		const suffix = relative(cwd, path);
		if (!suffix) {
			if (finalType === "file") throw pathDenied();
			return;
		}

		const parts = suffix.split(sep);
		let candidate = cwd;
		for (const [index, part] of parts.entries()) {
			if (
				process.platform === "win32" &&
				(part.includes(":") ||
					/[. ]$/u.test(part) ||
					/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(part))
			) {
				throw pathDenied();
			}
			candidate = join(candidate, part);
			const stats = await lstat(candidate).catch((error: unknown) => {
				if (allowMissing && error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
				throw error;
			});
			if (!stats) continue;
			if (stats.isSymbolicLink()) throw pathDenied();
			const needsDirectory = index < parts.length - 1 || finalType === "directory";
			if (needsDirectory ? !stats.isDirectory() : !stats.isFile() || stats.nlink !== 1) {
				throw pathDenied();
			}
			const actual = await realpath(candidate);
			if (!isPathWithin(projectRoot, actual) || isPathWithin(privateRoot, actual)) throw pathDenied();
		}
	}

	async function openFile(path: string, flags: number, create = false) {
		await checkPath(path, "file", create);
		const file = await open(path, flags | noFollow | (create ? constants.O_CREAT : 0), 0o666);
		try {
			const stats = await file.stat();
			if (!stats.isFile() || stats.nlink !== 1) throw pathDenied();
			if (process.platform === "linux") {
				const actual = await realpath(`/proc/self/fd/${file.fd}`);
				if (actual !== path || !isPathWithin(cwd, actual) || isPathWithin(agentDir, actual)) throw pathDenied();
			}
			assertLease();
			return file;
		} catch (error) {
			await file.close();
			throw error;
		}
	}
	return { checkPath, openFile };
}
