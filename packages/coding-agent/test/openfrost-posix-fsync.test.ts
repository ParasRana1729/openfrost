import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userMsg } from "./utilities.ts";

const fsControl = {
	simulatePosixDirSync: false,
	fsyncedDirs: [] as string[],
	failFsyncOnDir: undefined as string | undefined,
};

function createTrackedFs(actual: typeof import("node:fs")) {
	const dirFds = new Map<number, string>();
	let syntheticFd = 900_000;

	return {
		...actual,
		openSync(
			path: Parameters<typeof actual.openSync>[0],
			flags: Parameters<typeof actual.openSync>[1],
			mode?: number,
		) {
			if (fsControl.simulatePosixDirSync && flags === "r" && typeof path === "string") {
				const stat = actual.statSync(path);
				if (stat.isDirectory()) {
					const fd = syntheticFd++;
					dirFds.set(fd, resolve(path));
					return fd;
				}
			}
			return mode !== undefined ? actual.openSync(path, flags, mode) : actual.openSync(path, flags);
		},
		fsyncSync(fd: number) {
			const dirPath = dirFds.get(fd);
			if (dirPath !== undefined) {
				if (fsControl.failFsyncOnDir && resolve(fsControl.failFsyncOnDir) === dirPath) {
					throw Object.assign(new Error(`Simulated EIO fsync failure on ${dirPath}`), { code: "EIO" });
				}
				fsControl.fsyncedDirs.push(dirPath);
				return;
			}
			return actual.fsyncSync(fd);
		},
		closeSync(fd: number) {
			if (dirFds.has(fd)) {
				dirFds.delete(fd);
				return;
			}
			return actual.closeSync(fd);
		},
	};
}

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return createTrackedFs(actual);
});

vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs")>();
	return createTrackedFs(actual);
});

const { SessionManager } = await import("../src/core/session-manager.ts");
const { openProjectStorage, recoverProjectSessions } = await import("../src/openfrost/storage.ts");

describe("POSIX directory fsync durability and error propagation", () => {
	const originalPlatform = process.platform;
	let tempRoot: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "openfrost-posix-fsync-"));
		fsControl.simulatePosixDirSync = true;
		fsControl.fsyncedDirs = [];
		fsControl.failFsyncOnDir = undefined;
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
	});

	afterEach(() => {
		Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		fsControl.simulatePosixDirSync = false;
		fsControl.fsyncedDirs = [];
		fsControl.failFsyncOnDir = undefined;
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("fsyncs newly created parent directories and session directory before acknowledging the first save", () => {
		const projectDir = join(tempRoot, "project");
		const nestedSessionDir = join(tempRoot, "new-parent", "sub", "sessions");
		const session = SessionManager.create(projectDir, nestedSessionDir);
		session.requireDurableWrites();

		// Setup entries alone do not create the file yet.
		session.appendModelChange("anthropic", "claude-sonnet-4-5");
		expect(fsControl.fsyncedDirs).toEqual([]);

		// First conversation message creates the file and must fsync all newly created dirs + parent.
		session.appendMessage(userMsg("first durable turn"));

		const synced = new Set(fsControl.fsyncedDirs);
		expect(synced.has(resolve(tempRoot))).toBe(true);
		expect(synced.has(resolve(join(tempRoot, "new-parent")))).toBe(true);
		expect(synced.has(resolve(join(tempRoot, "new-parent", "sub")))).toBe(true);
		expect(synced.has(resolve(nestedSessionDir))).toBe(true);
	});

	it("propagates directory fsync errors on first save without leaving an unacknowledged file or stale memory", () => {
		const projectDir = join(tempRoot, "project");
		const sessionDir = join(tempRoot, "sessions");
		const session = SessionManager.create(projectDir, sessionDir);
		session.requireDurableWrites();
		const setupId = session.appendModelChange("anthropic", "claude-sonnet-4-5");

		fsControl.failFsyncOnDir = sessionDir;
		expect(() => session.appendMessage(userMsg("unacknowledged turn"))).toThrow(/EIO/);

		const sessionFile = session.getSessionFile()!;
		// Unacknowledged file is cleaned up and memory is rolled back.
		expect(() => readFileSync(sessionFile)).toThrow();
		expect(session.getLeafId()).toBe(setupId);
		expect(session.getEntries().map((e) => e.id)).toEqual([setupId]);

		// Clearing the transient fsync fault allows a clean retry.
		fsControl.failFsyncOnDir = undefined;
		const savedId = session.appendMessage(userMsg("recovered durable turn"));
		expect(session.getLeafId()).toBe(savedId);
		expect(readFileSync(sessionFile, "utf8")).toContain("recovered durable turn");
	});

	it("fsyncs newly created parent directories in openProjectStorage and propagates errors", () => {
		const homeDir = join(tempRoot, "fresh-home");
		const projectDir = join(tempRoot, "project");
		const lease = openProjectStorage(homeDir, projectDir);
		try {
			const synced = new Set(fsControl.fsyncedDirs);
			expect(synced.has(resolve(tempRoot))).toBe(true);
			expect(synced.has(resolve(homeDir))).toBe(true);
			expect(synced.has(resolve(join(homeDir, "projects")))).toBe(true);
			expect(synced.has(resolve(lease.directory))).toBe(true);
		} finally {
			lease.release();
		}

		// Directory fsync errors during quarantine are respected, not swallowed.
		const home2 = join(tempRoot, "home2");
		const lease2 = openProjectStorage(home2, projectDir);
		try {
			const brokenFile = join(lease2.directory, "broken.jsonl");
			const quarantineDir = join(lease2.directory, "quarantine");
			writeFileSync(brokenFile, "broken");
			fsControl.failFsyncOnDir = quarantineDir;
			expect(() => recoverProjectSessions(lease2.directory)).toThrow(/EIO/);
		} finally {
			lease2.release();
		}
	});
});
