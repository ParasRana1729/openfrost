import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { openProjectStorage, projectId, recoverProjectSessions } from "../src/openfrost/storage.ts";
import { userMsg } from "./utilities.ts";

describe("OpenFrost project storage lease and recovery", () => {
	let tempRoot: string;
	let homeDir: string;
	let projectDir: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "openfrost-storage-test-"));
		homeDir = join(tempRoot, "home");
		projectDir = join(tempRoot, "project");
		mkdirSync(projectDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	describe("lease ownership, compromise detection, safe cleanup, and crash recovery", () => {
		it("acquires a project lock with owner identity and rejects concurrent openers", () => {
			const lease = openProjectStorage(homeDir, projectDir);
			try {
				expect(lease.isActive()).toBe(true);
				expect(() => lease.assertActive()).not.toThrow();

				const lockDir = `${lease.directory}.lock`;
				expect(existsSync(join(lockDir, "owner"))).toBe(true);

				expect(() => openProjectStorage(homeDir, projectDir)).toThrow(/open in another preview/i);
			} finally {
				lease.release();
			}

			expect(lease.isActive()).toBe(false);
			expect(() => lease.assertActive()).toThrow();
			expect(existsSync(`${lease.directory}.lock`)).toBe(false);
			// Release is idempotent.
			expect(() => lease.release()).not.toThrow();
		});

		it("fails closed when lock directory is replaced by another owner and does not delete the new owner lock", () => {
			const compromisedEvents: Error[] = [];
			const first = openProjectStorage(homeDir, projectDir, {
				onCompromised: (err) => compromisedEvents.push(err),
			});
			const lockDir = `${first.directory}.lock`;
			const ownerFile = join(lockDir, "owner");

			// Simulate lock takeover by a second process after a stall/external removal.
			rmSync(lockDir, { recursive: true, force: true });
			const second = openProjectStorage(homeDir, projectDir);
			const secondOwner = readFileSync(ownerFile, "utf8");

			try {
				expect(first.isActive()).toBe(false);
				expect(() => first.assertActive()).toThrow(/ownership|identity/i);
				expect(compromisedEvents).toHaveLength(1);

				// Safe cleanup: releasing the compromised lease must NOT delete the second owner's lock.
				expect(() => first.release()).not.toThrow();
				expect(existsSync(lockDir)).toBe(true);
				expect(readFileSync(ownerFile, "utf8")).toBe(secondOwner);
				expect(second.isActive()).toBe(true);
			} finally {
				second.release();
			}
			expect(existsSync(lockDir)).toBe(false);
		});

		it("fails closed when the owner marker is tampered with or removed", () => {
			const lease = openProjectStorage(homeDir, projectDir);
			const lockDir = `${lease.directory}.lock`;
			const ownerFile = join(lockDir, "owner");

			writeFileSync(ownerFile, "foreign-owner-token");
			expect(lease.isActive()).toBe(false);
			expect(() => lease.assertActive()).toThrow();

			// Guarded release refuses to remove a lock directory whose owner token does not match.
			lease.release();
			expect(existsSync(lockDir)).toBe(true);
			expect(readFileSync(ownerFile, "utf8")).toBe("foreign-owner-token");

			// Same when owner marker is removed entirely.
			rmSync(lockDir, { recursive: true, force: true });
			const second = openProjectStorage(homeDir, projectDir);
			const secondLockDir = `${second.directory}.lock`;
			unlinkSync(join(secondLockDir, "owner"));
			expect(() => second.assertActive()).toThrow();
			second.release();
			expect(existsSync(secondLockDir)).toBe(true);
		});

		it("fails closed when the lock lease mtime is older than the stale threshold", () => {
			const lease = openProjectStorage(homeDir, projectDir, { staleMs: 2_000, updateMs: 1_500 });
			const lockDir = `${lease.directory}.lock`;
			try {
				const past = new Date(Date.now() - 10_000);
				utimesSync(lockDir, past, past);
				expect(() => openProjectStorage(homeDir, projectDir, { staleMs: 2_000 })).toThrow(
					/open in another preview/i,
				);
				expect(lease.isActive()).toBe(false);
				expect(() => lease.assertActive()).toThrow(/expired/i);
			} finally {
				lease.release();
			}
			// Guarded release refuses to delete an already-expired lock that another waiter might be claiming.
			expect(existsSync(lockDir)).toBe(true);
		});

		it("detects compromise asynchronously via heartbeat without crashing and keeps foreign locks safe", async () => {
			const lease = openProjectStorage(homeDir, projectDir, { staleMs: 2_000, updateMs: 1_000 });
			const lockDir = `${lease.directory}.lock`;
			let second: ReturnType<typeof openProjectStorage> | undefined;

			try {
				const compromisedPromise = new Promise<Error>((resolve) => {
					lease.onCompromised(resolve);
				});

				rmSync(lockDir, { recursive: true, force: true });
				second = openProjectStorage(homeDir, projectDir, { staleMs: 2_000 });
				const secondOwner = readFileSync(join(lockDir, "owner"), "utf8");

				const err = await compromisedPromise;
				expect(err).toBeInstanceOf(Error);
				expect(lease.isActive()).toBe(false);
				expect(() => lease.assertActive()).toThrow();

				lease.release();
				expect(existsSync(lockDir)).toBe(true);
				expect(readFileSync(join(lockDir, "owner"), "utf8")).toBe(secondOwner);
			} finally {
				lease.release();
				second?.release();
			}
		});

		it("recovers from stale crashed lock directories both with and without an owner marker", () => {
			const storageDir = join(homeDir, "projects", projectId(projectDir));
			mkdirSync(storageDir, { recursive: true });
			const lockDir = `${storageDir}.lock`;
			mkdirSync(lockDir, { recursive: true });
			writeFileSync(join(lockDir, "owner"), "crashed-lease-id");
			const staleTime = new Date(Date.now() - 20_000);
			utimesSync(lockDir, staleTime, staleTime);

			const recovered = openProjectStorage(homeDir, projectDir);
			try {
				expect(recovered.isActive()).toBe(true);
				expect(readFileSync(join(lockDir, "owner"), "utf8")).not.toBe("crashed-lease-id");
			} finally {
				recovered.release();
			}

			// Also recovers an empty legacy stale lock directory.
			mkdirSync(lockDir, { recursive: true });
			utimesSync(lockDir, staleTime, staleTime);
			const legacyRecovered = openProjectStorage(homeDir, projectDir);
			try {
				expect(legacyRecovered.isActive()).toBe(true);
			} finally {
				legacyRecovered.release();
			}
		});

		it.skipIf(process.platform !== "win32")("recovers a stale Windows lease after its PID is reused (#79)", () => {
			const lease = openProjectStorage(homeDir, projectDir);
			const lockDir = `${lease.directory}.lock`;
			const token = readFileSync(join(lockDir, "owner"), "utf8");
			lease.release();
			expect(token).toMatch(/:openfrost-owner-[a-f0-9-]{36}$/);
			mkdirSync(lockDir);
			// The PID still resolves, but the previous process's pipe disappeared with it.
			writeFileSync(
				join(lockDir, "owner"),
				token.replace(/[^:]+$/, "openfrost-owner-00000000-0000-0000-0000-000000000000"),
			);
			const staleTime = new Date(Date.now() - 20_000);
			utimesSync(lockDir, staleTime, staleTime);
			const recovered = openProjectStorage(homeDir, projectDir);
			try {
				expect(recovered.isActive()).toBe(true);
			} finally {
				recovered.release();
			}
		});

		it.skipIf(process.platform !== "win32")("leaves a legacy PID:UUID lock intact on EPERM (#79)", () => {
			const directory = join(homeDir, "projects", projectId(projectDir));
			const lock = `${directory}.lock`;
			mkdirSync(lock, { recursive: true });
			const token = "12345:5373c441-8ca6-4b65-a26a-ab58895a2d2d";
			writeFileSync(join(lock, "owner"), token);
			const stale = new Date(Date.now() - 20_000);
			utimesSync(lock, stale, stale);
			const probe = vi.spyOn(process, "kill").mockImplementationOnce(() => {
				throw Object.assign(new Error("Access denied"), { code: "EPERM" });
			});
			try {
				expect(() => openProjectStorage(homeDir, projectDir)).toThrow(/open in another preview/i);
				expect(probe).toHaveBeenCalledWith(12345, 0);
				expect(readFileSync(join(lock, "owner"), "utf8")).toBe(token);
			} finally {
				probe.mockRestore();
			}
		});

		it("refuses to clean up a stale lock directory that contains unexpected user files", () => {
			const storageDir = join(homeDir, "projects", projectId(projectDir));
			mkdirSync(storageDir, { recursive: true });
			const lockDir = `${storageDir}.lock`;
			mkdirSync(lockDir, { recursive: true });
			const unexpectedFile = join(lockDir, "keep-me.txt");
			writeFileSync(unexpectedFile, "important");
			const staleTime = new Date(Date.now() - 20_000);
			utimesSync(lockDir, staleTime, staleTime);

			expect(() => openProjectStorage(homeDir, projectDir)).toThrow(/open in another preview/i);
			expect(readFileSync(unexpectedFile, "utf8")).toBe("important");
		});

		it("fails closed when the lock path is replaced with a file or symlink", () => {
			const storageDir = join(homeDir, "projects", projectId(projectDir));
			mkdirSync(storageDir, { recursive: true });
			const lockPath = `${storageDir}.lock`;
			const decoyDir = join(tempRoot, "decoy");
			mkdirSync(decoyDir, { recursive: true });

			try {
				symlinkSync(decoyDir, lockPath, "junction");
			} catch {
				writeFileSync(lockPath, "not-a-directory");
			}

			expect(() => openProjectStorage(homeDir, projectDir)).toThrow(/open in another preview/i);
			expect(existsSync(decoyDir)).toBe(true);
		});
	});

	describe("SessionManager write guard enforcement", () => {
		it("blocks writes and rolls back memory when the storage lease is compromised", () => {
			const lease = openProjectStorage(homeDir, projectDir);
			let second: ReturnType<typeof openProjectStorage> | undefined;
			try {
				const session = SessionManager.create(projectDir, lease.directory, {
					durableWrites: true,
					writeGuard: lease.assertActive,
				});
				const firstId = session.appendMessage(userMsg("persisted question"));
				const sessionFile = session.getSessionFile()!;
				const beforeCompromise = readFileSync(sessionFile, "utf8");

				// Simulate another process taking over the lock.
				rmSync(`${lease.directory}.lock`, { recursive: true, force: true });
				second = openProjectStorage(homeDir, projectDir);

				expect(() => session.appendCustomEntry("openfrost.outcome", { ok: true })).toThrow();
				expect(() => session.appendMessage(userMsg("must not write"))).toThrow();

				expect(readFileSync(sessionFile, "utf8")).toBe(beforeCompromise);
				expect(session.getLeafId()).toBe(firstId);
				expect(session.getEntries().map((e) => e.id)).toEqual([firstId]);
			} finally {
				lease.release();
				second?.release();
			}
		});

		it("enforces writeGuard during SessionManager.open repairs and empty-file initialization", () => {
			const lease = openProjectStorage(homeDir, projectDir);
			try {
				const emptyFile = join(lease.directory, "empty.jsonl");
				writeFileSync(emptyFile, "");

				const unterminatedFile = join(lease.directory, "unterminated.jsonl");
				const unterminatedBytes =
					'{"type":"session","version":3,"id":"s1","timestamp":"2026-01-01T00:00:00Z","cwd":"' +
					projectDir.replace(/\\/g, "\\\\") +
					'"}\n{"type":"message","id":"m1","parentId":null,"timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}';
				writeFileSync(unterminatedFile, unterminatedBytes);

				// Compromise the lease before opening.
				rmSync(`${lease.directory}.lock`, { recursive: true, force: true });

				expect(() =>
					SessionManager.open(emptyFile, lease.directory, undefined, {
						durableWrites: true,
						writeGuard: lease.assertActive,
					}),
				).toThrow();
				expect(readFileSync(emptyFile, "utf8")).toBe("");

				expect(() =>
					SessionManager.open(unterminatedFile, lease.directory, undefined, {
						durableWrites: true,
						writeGuard: lease.assertActive,
					}),
				).toThrow();
				expect(readFileSync(unterminatedFile, "utf8")).toBe(unterminatedBytes);
			} finally {
				lease.release();
			}
		});
	});

	describe("broken header quarantine and structured diagnostics", () => {
		it("quarantines broken-header files while preserving exact bytes and returning structured diagnostics", () => {
			const lease = openProjectStorage(homeDir, projectDir);
			try {
				const validHeader = JSON.stringify({
					type: "session",
					version: 3,
					id: "healthy-session",
					timestamp: "2026-01-01T00:00:00Z",
					cwd: projectDir,
				});
				const healthyFile = join(lease.directory, "healthy.jsonl");
				writeFileSync(healthyFile, `${validHeader}\n`);

				const brokenCases: Array<{ name: string; bytes: Buffer }> = [
					{ name: "truncated-header.jsonl", bytes: Buffer.from('{"type":"session","id":', "utf8") },
					{ name: "malformed-line.jsonl", bytes: Buffer.from("not json at all\n", "utf8") },
					{ name: "invalid-utf8.jsonl", bytes: Buffer.from([0xff, 0xfe, 0xfd, 0x0a]) },
					{
						name: "non-session-json.jsonl",
						bytes: Buffer.from('{"type":"message","id":"1"}\n', "utf8"),
					},
					{
						name: "empty-id-header.jsonl",
						bytes: Buffer.from('{"type":"session","id":""}\n', "utf8"),
					},
					{
						name: "corrupt-first-then-msg.jsonl",
						bytes: Buffer.from('{"type":"session","id":\n{"type":"message","id":"1"}\n', "utf8"),
					},
				];

				for (const item of brokenCases) {
					writeFileSync(join(lease.directory, item.name), item.bytes);
				}

				const tornFile = join(lease.directory, "torn-tail.jsonl");
				const tornBytes = Buffer.from(`${validHeader}\n{"type":"custom","torn":`, "utf8");
				writeFileSync(tornFile, tornBytes);

				const diagnostics = recoverProjectSessions(lease.directory, { assertLease: lease.assertActive });

				expect(diagnostics).toHaveLength(brokenCases.length + 1);

				const quarantined = diagnostics.filter((d) => d.action === "header-quarantined");
				expect(quarantined).toHaveLength(brokenCases.length);
				for (const item of brokenCases) {
					const originalPath = join(lease.directory, item.name);
					expect(existsSync(originalPath)).toBe(false);
					const diag = quarantined.find((d) => d.file === originalPath);
					expect(diag).toBeDefined();
					expect(diag?.type).toBe("warning");
					expect(diag?.preservedPath).toContain(`${join(lease.directory, "quarantine")}`);
					expect(diag?.preservedPath.endsWith(".jsonl")).toBe(false);
					expect(readFileSync(diag!.preservedPath)).toEqual(item.bytes);
					expect(diag?.message).toContain(item.name);
				}

				const repaired = diagnostics.filter((d) => d.action === "tail-repaired");
				expect(repaired).toHaveLength(1);
				expect(repaired[0]?.type).toBe("warning");
				expect(repaired[0]?.file).toBe(tornFile);
				expect(readFileSync(repaired[0]!.preservedPath)).toEqual(tornBytes);
				expect(readFileSync(tornFile, "utf8")).toBe(`${validHeader}\n`);

				// Healthy session remains intact and resumable.
				expect(existsSync(healthyFile)).toBe(true);
				const resumed = SessionManager.continueRecent(projectDir, lease.directory);
				expect(resumed.getSessionId()).toBe("healthy-session");
			} finally {
				lease.release();
			}
		});

		it("preserves a complete final entry that is missing only a newline", () => {
			const lease = openProjectStorage(homeDir, projectDir);
			try {
				const brokenFile = join(lease.directory, "broken.jsonl");
				writeFileSync(brokenFile, "corrupt-header");
				const validHeader = JSON.stringify({
					type: "session",
					version: 3,
					id: "s-tail",
					timestamp: "2026-01-01T00:00:00Z",
					cwd: projectDir,
				});
				const tailFile = join(lease.directory, "tail.jsonl");
				writeFileSync(tailFile, `${validHeader}\n{"type":"custom","customType":"k"}`);

				const diagnostics = recoverProjectSessions(lease.directory);
				const repaired = diagnostics.find((diagnostic) => diagnostic.action === "tail-repaired");
				expect(repaired?.preservedPath).toMatch(/tail\.jsonl\..+\.bak$/);
				expect(readFileSync(tailFile, "utf8")).toBe(`${validHeader}\n{"type":"custom","customType":"k"}\n`);
				expect(existsSync(brokenFile)).toBe(false);
				const quarantineEntries = readdirSync(join(lease.directory, "quarantine"));
				expect(quarantineEntries).toHaveLength(1);
				expect(readFileSync(join(lease.directory, "quarantine", quarantineEntries[0]!), "utf8")).toBe(
					"corrupt-header",
				);
			} finally {
				lease.release();
			}
		});

		it("refuses recovery mutations when assertLease throws", () => {
			const lease = openProjectStorage(homeDir, projectDir);
			try {
				const brokenFile = join(lease.directory, "broken.jsonl");
				writeFileSync(brokenFile, "corrupt");
				rmSync(`${lease.directory}.lock`, { recursive: true, force: true });

				expect(() => recoverProjectSessions(lease.directory, { assertLease: lease.assertActive })).toThrow();
				expect(existsSync(brokenFile)).toBe(true);
				expect(existsSync(join(lease.directory, "quarantine"))).toBe(false);
			} finally {
				lease.release();
			}
		});
	});
});
