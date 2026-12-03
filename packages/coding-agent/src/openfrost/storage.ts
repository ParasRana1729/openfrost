import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	fstatSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { lockSync } from "proper-lockfile";

export function projectId(cwd: string): string {
	return createHash("sha256").update(cwd).digest("hex");
}

export function openProjectStorage(home: string, cwd: string): { directory: string; release: () => void } {
	const directory = join(home, "projects", projectId(cwd));
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	try {
		const release = lockSync(directory, { stale: 10_000 });
		return { directory, release };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOCKED") {
			throw new Error("This project is open in another preview. Close it or retry after ten seconds if it crashed.");
		}
		throw error;
	}
}

/** Repair only an unterminated final row. Keep the exact original bytes for inspection. */
export function repairSessionTails(directory: string): string[] {
	const repaired: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (!entry.name.endsWith(".jsonl")) continue;
		const file = join(directory, entry.name);
		if (!entry.isFile())
			throw new Error(`Move the non-file session entry ${file} out of this project before reopening.`);
		const fd = openSync(file, "r");
		try {
			const { size } = fstatSync(fd);
			const lastByte = Buffer.alloc(1);
			if (!size || (readSync(fd, lastByte, 0, 1, size - 1) === 1 && lastByte[0] === 10)) continue;
		} finally {
			closeSync(fd);
		}
		const bytes = readFileSync(file);

		const boundary = bytes.lastIndexOf(10) + 1;
		const suffix = bytes.subarray(boundary);
		let complete = false;
		try {
			JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(suffix));
			complete = true;
		} catch {
			if (boundary === 0)
				throw new Error(`Damaged session header in ${file}. Its original bytes are available there.`);
		}

		const backup = `${file}.${randomUUID()}.bak`;
		writeFileSync(backup, bytes, { flag: "wx", mode: 0o600, flush: true });
		const replacement = `${backup}.tmp`;
		const recovered = complete ? Buffer.concat([bytes, Buffer.from("\n")]) : bytes.subarray(0, boundary);
		writeFileSync(replacement, recovered, { flag: "wx", mode: 0o600, flush: true });
		renameSync(replacement, file);
		if (process.platform !== "win32") {
			const directoryFd = openSync(directory, "r");
			try {
				fsyncSync(directoryFd);
			} finally {
				closeSync(directoryFd);
			}
		}
		repaired.push(basename(backup));
	}
	return repaired;
}
