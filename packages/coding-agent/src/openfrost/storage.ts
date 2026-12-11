import { createHash, randomUUID } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmdirSync,
	type Stats,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { lockSync } from "proper-lockfile";

const LOCK_OWNER_FILENAME = "owner";
const LOCK_OWNER_MAX_BYTES = 256n;
const QUARANTINE_DIRNAME = "quarantine";
const MIN_STALE_MS = 2_000;
const DEFAULT_STALE_MS = 10_000;

export interface OpenProjectStorageOptions {
	/** Lock staleness threshold in ms (clamped to >= 2000 by proper-lockfile). Defaults to 10,000. */
	staleMs?: number;
	/** Heartbeat update interval in ms. Defaults to proper-lockfile's stale / 2. */
	updateMs?: number;
	/** Optional callback invoked if the lease becomes compromised. */
	onCompromised?: (error: Error) => void;
}

export interface ProjectStorageLease {
	directory: string;
	/** Verify this process still holds an active, uncompromised lock; marks compromised and throws if not. */
	assertActive: () => void;
	/** Check whether the lease is still active without throwing. */
	isActive: () => boolean;
	/** Subscribe to asynchronous lock compromise notifications; returns an unsubscribe function. */
	onCompromised: (listener: (error: Error) => void) => () => void;
	/** Release the lock only if still owned by this lease; safe no-op if already released or compromised. */
	release: () => void;
}

export type SessionRecoveryAction = "tail-repaired" | "header-quarantined";

export interface SessionRecoveryDiagnostic {
	type: "warning";
	action: SessionRecoveryAction;
	file: string;
	preservedPath: string;
	message: string;
}

export interface RecoverProjectSessionsOptions {
	/** Optional lease check invoked before any repair or quarantine write. */
	assertLease?: () => void;
}

interface LockDirIdentity {
	dev: bigint;
	ino: bigint;
	birthtimeNs: bigint;
	ownerDev: bigint;
	ownerIno: bigint;
}

interface StaleCandidate {
	dev: bigint;
	ino: bigint;
	birthtimeNs: bigint;
	mtimeNs: bigint;
	ownerToken: string | null;
}

type LeasePhase = "acquiring" | "active" | "compromised" | "released";

function createLockError(message: string, code: string): Error & { code: string } {
	return Object.assign(new Error(message), { code });
}

function collectCreatedDirectoriesToFsync(firstCreated: string, targetDir: string): string[] {
	const dirs: string[] = [];
	const stopAt = resolve(firstCreated);
	let current = resolve(targetDir);
	while (true) {
		dirs.push(current);
		if (current === stopAt) {
			const parent = dirname(current);
			if (parent !== current) dirs.push(parent);
			break;
		}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return dirs.reverse();
}

/** Fsync a directory entry on POSIX platforms so renames and directory creations survive crashes. */
export function fsyncDirectory(dirPath: string): void {
	if (process.platform === "win32") return;
	const fd = openSync(dirPath, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function fsyncDirectories(dirPaths: readonly string[]): void {
	if (process.platform === "win32") return;
	const seen = new Set<string>();
	for (const dirPath of dirPaths) {
		const resolved = resolve(dirPath);
		if (seen.has(resolved)) continue;
		seen.add(resolved);
		fsyncDirectory(resolved);
	}
}

function readOwnerToken(ownerPath: string): { stat: BigIntStats; token: string } | null {
	let stat: BigIntStats;
	try {
		stat = lstatSync(ownerPath, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	if (!stat.isFile()) {
		throw createLockError("Project lock owner marker is not a regular file.", "ELOCKED");
	}
	if (stat.size > LOCK_OWNER_MAX_BYTES) {
		throw createLockError("Project lock owner marker has unexpected size.", "ELOCKED");
	}
	let fd: number;
	try {
		fd = openSync(ownerPath, "r");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	try {
		const fdStat = fstatSync(fd, { bigint: true });
		if (fdStat.dev !== stat.dev || fdStat.ino !== stat.ino || !fdStat.isFile()) {
			throw createLockError("Project lock owner marker changed while reading.", "ELOCKED");
		}
		const buffer = Buffer.alloc(Number(fdStat.size));
		let offset = 0;
		while (offset < buffer.length) {
			const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
			if (read === 0) break;
			offset += read;
		}
		return { stat: fdStat, token: buffer.subarray(0, offset).toString("utf8") };
	} finally {
		closeSync(fd);
	}
}

function toError(value: unknown, fallbackMessage: string): Error {
	if (value instanceof Error) return value;
	return new Error(typeof value === "string" && value ? value : fallbackMessage);
}

const WINDOWS_PIPE_DIRECTORY = "\\\\.\\pipe\\";
let windowsOwnerPipe: string | undefined;

function createLeaseId(): string {
	const leaseId = `${process.pid}:${randomUUID()}`;
	if (process.platform !== "win32") return leaseId;
	if (!windowsOwnerPipe) {
		// Windows removes this process-specific name on exit, even after a forced termination.
		const name = `openfrost-owner-${randomUUID()}`;
		const server = createServer((socket) => socket.destroy()).listen(WINDOWS_PIPE_DIRECTORY + name);
		if (!server.listening) {
			server.once("error", () => {}); // A failed pipe bind also reports its error on the next tick.
			throw new Error("Could not establish the Windows project lock owner.");
		}
		server.unref();
		windowsOwnerPipe = name;
	}
	return `${leaseId}:${windowsOwnerPipe}`;
}

function ownerIsRunning(token: string): boolean {
	if (process.platform === "win32") {
		const pipe = /:(openfrost-owner-[a-f0-9-]{36})$/.exec(token)?.[1];
		// Inspect the namespace without connecting: a suspended owner cannot service connections.
		if (pipe) return readdirSync(WINDOWS_PIPE_DIRECTORY).includes(pipe);
	}
	const pid = Number(/^([1-9][0-9]*):/.exec(token)?.[1]);
	if (!Number.isSafeInteger(pid) || pid > 2_147_483_647) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// Treat a process that exists but cannot be signaled as a live owner.
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		if (code === "EPERM") return true;
		throw error;
	}
}

export function projectId(cwd: string): string {
	return createHash("sha256").update(cwd).digest("hex");
}

export function openProjectStorage(
	home: string,
	cwd: string,
	options?: OpenProjectStorageOptions,
): ProjectStorageLease {
	return openStorageLease(join(home, "projects", projectId(cwd)), options);
}

export function openStorageLease(directory: string, options?: OpenProjectStorageOptions): ProjectStorageLease {
	const firstCreated = mkdirSync(directory, { recursive: true, mode: 0o700 });
	if (firstCreated) {
		fsyncDirectories(collectCreatedDirectoriesToFsync(firstCreated, directory));
	}
	const canonicalDirectory = realpathSync(directory);
	const lockPath = `${canonicalDirectory}.lock`;
	const resolvedLockPath = resolve(lockPath);
	const ownerPath = join(lockPath, LOCK_OWNER_FILENAME);
	const leaseId = createLeaseId();
	const effectiveStaleMs = Math.max(options?.staleMs ?? DEFAULT_STALE_MS, MIN_STALE_MS);

	let phase: LeasePhase = "acquiring";
	let identity: LockDirIdentity | undefined;
	let staleCandidate: StaleCandidate | undefined;
	let compromisedError: Error | undefined;
	const listeners = new Set<(error: Error) => void>();
	if (options?.onCompromised) listeners.add(options.onCompromised);

	const markCompromised = (cause: unknown): Error => {
		const error = toError(cause, "Project storage lock was compromised.");
		if (phase === "compromised") return compromisedError ?? error;
		phase = "compromised";
		compromisedError = Object.assign(new Error(error.message), { code: "ECOMPROMISED", cause: error });
		for (const listener of listeners) {
			try {
				listener(compromisedError);
			} catch {
				// Listener failures must not mask fail-closed state transitions.
			}
		}
		return compromisedError;
	};

	const assertTargetIsLockPath = (target: string): void => {
		if (resolve(target) !== resolvedLockPath) {
			throw createLockError(`Unexpected lock path: ${target}`, "EACCES");
		}
	};

	const verifyActiveLock = (checkStaleness: boolean): void => {
		if (phase === "released") {
			throw createLockError("Project storage lock has been released.", "ERELEASED");
		}
		if (phase === "compromised") {
			throw compromisedError ?? createLockError("Project storage lock was compromised.", "ECOMPROMISED");
		}
		if (!identity) {
			throw markCompromised(new Error("Project storage lock identity is missing."));
		}

		let dirStat: BigIntStats;
		try {
			dirStat = lstatSync(lockPath, { bigint: true });
		} catch (error) {
			throw markCompromised(error);
		}
		if (
			!dirStat.isDirectory() ||
			dirStat.dev !== identity.dev ||
			dirStat.ino !== identity.ino ||
			dirStat.birthtimeNs !== identity.birthtimeNs
		) {
			throw markCompromised(new Error("Project storage lock directory identity changed."));
		}

		let owner: { stat: BigIntStats; token: string } | null;
		try {
			owner = readOwnerToken(ownerPath);
		} catch (error) {
			throw markCompromised(error);
		}
		if (
			!owner ||
			owner.stat.dev !== identity.ownerDev ||
			owner.stat.ino !== identity.ownerIno ||
			owner.token !== leaseId
		) {
			throw markCompromised(new Error("Project storage lock ownership was lost."));
		}

		if (checkStaleness) {
			const mtimeMs = Number(dirStat.mtimeNs / 1_000_000n);
			if (mtimeMs < Date.now() - effectiveStaleMs) {
				throw markCompromised(new Error("Project storage lock lease expired."));
			}
		}
	};

	// proper-lockfile's sync adapter calls mkdirSync, realpathSync, statSync, rmdirSync, utimesSync,
	// and its onExit handler calls rmdirSync directly. Guarding every touch point prevents deleting
	// or updating a lock directory that has been superseded by another owner.
	const customFs = {
		realpathSync(target: string): string {
			return realpathSync(target);
		},
		mkdirSync(target: string, modeOrOptions?: Parameters<typeof mkdirSync>[1]): string | undefined {
			assertTargetIsLockPath(target);
			const created = mkdirSync(target, modeOrOptions ?? { mode: 0o700 });
			try {
				writeFileSync(ownerPath, leaseId, { flag: "wx", mode: 0o600, flush: true });
				const dirStat = lstatSync(target, { bigint: true });
				const ownerStat = lstatSync(ownerPath, { bigint: true });
				if (!dirStat.isDirectory() || !ownerStat.isFile()) {
					throw new Error("Project storage lock identity check failed after creation.");
				}
				identity = {
					dev: dirStat.dev,
					ino: dirStat.ino,
					birthtimeNs: dirStat.birthtimeNs,
					ownerDev: ownerStat.dev,
					ownerIno: ownerStat.ino,
				};
				phase = "active";
				staleCandidate = undefined;
				return created;
			} catch (error) {
				try {
					unlinkSync(ownerPath);
				} catch {
					// Best-effort cleanup of partially initialized lock directory.
				}
				try {
					rmdirSync(target);
				} catch {
					// Best-effort cleanup of partially initialized lock directory.
				}
				throw error;
			}
		},
		statSync(target: string): Stats {
			assertTargetIsLockPath(target);
			if (phase === "acquiring") {
				const stBig = lstatSync(target, { bigint: true });
				if (stBig.isSymbolicLink() || !stBig.isDirectory()) {
					throw createLockError("Project lock path is not a directory.", "ELOCKED");
				}
				const owner = readOwnerToken(ownerPath);
				staleCandidate = {
					dev: stBig.dev,
					ino: stBig.ino,
					birthtimeNs: stBig.birthtimeNs,
					mtimeNs: stBig.mtimeNs,
					ownerToken: owner ? owner.token : null,
				};
				return statSync(target);
			}
			if (phase !== "active") {
				throw createLockError("Project storage lock is no longer active.", "ENOENT");
			}
			try {
				verifyActiveLock(false);
			} catch {
				// ENOENT causes proper-lockfile's heartbeat to mark the lock ECOMPROMISED immediately.
				throw createLockError("Project storage lock ownership lost.", "ENOENT");
			}
			return statSync(target);
		},
		utimesSync(target: string, atime: Date | string | number, mtime: Date | string | number): void {
			assertTargetIsLockPath(target);
			if (phase !== "active") {
				throw createLockError("Project storage lock is no longer active.", "ENOENT");
			}
			try {
				verifyActiveLock(false);
			} catch {
				throw createLockError("Project storage lock ownership lost.", "ENOENT");
			}
			utimesSync(target, atime, mtime);
		},
		rmdirSync(target: string): void {
			assertTargetIsLockPath(target);
			if (phase === "compromised" || phase === "released") {
				return;
			}
			if (phase === "acquiring") {
				if (!staleCandidate) {
					throw createLockError("Refusing stale lock cleanup without inspected directory identity.", "ELOCKED");
				}
				const stBig = lstatSync(target, { bigint: true });
				if (
					!stBig.isDirectory() ||
					stBig.dev !== staleCandidate.dev ||
					stBig.ino !== staleCandidate.ino ||
					stBig.birthtimeNs !== staleCandidate.birthtimeNs ||
					stBig.mtimeNs !== staleCandidate.mtimeNs
				) {
					throw createLockError("Lock directory changed during stale cleanup.", "ELOCKED");
				}
				const entries = readdirSync(target);
				if (entries.length > 1 || (entries.length === 1 && entries[0] !== LOCK_OWNER_FILENAME)) {
					throw createLockError("Lock directory contains unexpected entries.", "ELOCKED");
				}
				if (entries.length === 1) {
					const owner = readOwnerToken(ownerPath);
					if (!owner || staleCandidate.ownerToken === null || owner.token !== staleCandidate.ownerToken) {
						throw createLockError("Lock directory owner changed during stale cleanup.", "ELOCKED");
					}
					// A suspended writer could be between a lease check and a disk write.
					// Its stale heartbeat alone cannot transfer ownership to another process.
					if (ownerIsRunning(owner.token)) {
						throw createLockError("Stale project lock still has a live owner.", "ELOCKED");
					}
					unlinkSync(ownerPath);
				}
				rmdirSync(target);
				staleCandidate = undefined;
				return;
			}

			// phase === "active": verify we still own this exact directory and token before removing.
			try {
				verifyActiveLock(false);
			} catch {
				return;
			}
			try {
				const entries = readdirSync(target);
				if (entries.length > 1 || (entries.length === 1 && entries[0] !== LOCK_OWNER_FILENAME)) {
					return;
				}
				if (entries.length === 1) {
					const owner = readOwnerToken(ownerPath);
					if (!owner || owner.token !== leaseId) {
						markCompromised(new Error("Project storage lock owner changed during release."));
						return;
					}
					unlinkSync(ownerPath);
				}
				rmdirSync(target);
				phase = "released";
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					phase = "released";
					return;
				}
				throw error;
			}
		},
	};

	let rawRelease: () => void;
	try {
		rawRelease = lockSync(canonicalDirectory, {
			stale: effectiveStaleMs,
			...(options?.updateMs !== undefined ? { update: options.updateMs } : {}),
			realpath: false,
			fs: customFs,
			onCompromised: (err) => {
				markCompromised(err);
			},
		});
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ELOCKED") {
			const message = "This project is open in another preview. Close it or retry after ten seconds if it crashed.";
			// proper-lockfile identifies contention with the locked file. The filesystem adapter also
			// rejects invalid lock entries with ELOCKED, without reporting contention for those entries.
			if ("file" in error && error.file === canonicalDirectory) throw createLockError(message, "ELOCKED");
			throw new Error(message, { cause: error });
		}
		throw error;
	}

	return {
		directory: canonicalDirectory,
		assertActive: () => {
			verifyActiveLock(true);
		},
		isActive: () => {
			if (phase !== "active") return false;
			try {
				verifyActiveLock(true);
				return true;
			} catch {
				return false;
			}
		},
		onCompromised: (listener: (error: Error) => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		release: () => {
			if (phase === "released" || phase === "compromised") return;
			try {
				rawRelease();
			} catch (error) {
				const code = (error as NodeJS.ErrnoException | undefined)?.code;
				if (code !== "ERELEASED" && code !== "ENOTACQUIRED") {
					throw error;
				}
			} finally {
				if (phase === "active") {
					phase = "released";
				}
			}
		},
	};
}

function isValidSessionHeader(value: unknown): value is { type: "session"; id: string } {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as { type?: unknown; id?: unknown };
	return record.type === "session" && typeof record.id === "string" && record.id.length > 0;
}

type SessionFileInspection =
	| { status: "ok" }
	| { status: "broken-header" }
	| { status: "torn-tail"; complete: boolean; boundary: number };

function inspectSessionFileBytes(bytes: Buffer): SessionFileInspection {
	const utf8 = new TextDecoder("utf-8", { fatal: true });
	let headerStatus: "pending" | "valid" | "broken" = "pending";
	let offset = 0;

	while (offset < bytes.length) {
		const newlineIndex = bytes.indexOf(10, offset);
		const isTerminated = newlineIndex !== -1;
		const lineEnd = isTerminated ? newlineIndex : bytes.length;
		const lineBytes = bytes.subarray(offset, lineEnd);
		offset = isTerminated ? newlineIndex + 1 : bytes.length;

		let lineText: string;
		try {
			lineText = utf8.decode(lineBytes);
		} catch {
			if (headerStatus === "pending") {
				headerStatus = "broken";
				break;
			}
			continue;
		}

		if (!lineText.trim()) continue;

		let parsed: unknown;
		try {
			parsed = JSON.parse(lineText);
		} catch {
			continue;
		}

		if (headerStatus === "pending") {
			headerStatus = isValidSessionHeader(parsed) ? "valid" : "broken";
			break;
		}
	}

	if (headerStatus !== "valid") {
		return { status: "broken-header" };
	}

	if (bytes[bytes.length - 1] === 10) {
		return { status: "ok" };
	}

	const boundary = bytes.lastIndexOf(10) + 1;
	const suffix = bytes.subarray(boundary);
	let complete = false;
	try {
		JSON.parse(utf8.decode(suffix));
		complete = true;
	} catch {
		complete = false;
	}
	return { status: "torn-tail", complete, boundary };
}

/**
 * Recover unterminated session tails and quarantine non-empty session files with damaged headers.
 * Exact original bytes are preserved in `.bak` files or under `quarantine/`.
 */
export function recoverProjectSessions(
	directory: string,
	options?: RecoverProjectSessionsOptions,
): SessionRecoveryDiagnostic[] {
	const diagnostics: SessionRecoveryDiagnostic[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (!entry.name.endsWith(".jsonl")) continue;
		const file = join(directory, entry.name);
		if (!entry.isFile())
			throw new Error(`Move the non-file session entry ${file} out of this project before reopening.`);

		const fd = openSync(file, "r");
		try {
			const { size } = fstatSync(fd);
			if (!size) continue;
			// Ordinary sessions need only a header prefix and the final LF.
			// Read the whole file only for a suspected failure or unusually long header.
			const prefix = Buffer.allocUnsafe(Math.min(size, 4096));
			const bytesRead = readSync(fd, prefix, 0, prefix.length, 0);
			const newline = prefix.subarray(0, bytesRead).indexOf(10);
			if (newline >= 0 && inspectSessionFileBytes(prefix.subarray(0, newline + 1)).status === "ok") {
				const lastByte = Buffer.allocUnsafe(1);
				if (readSync(fd, lastByte, 0, 1, size - 1) === 1 && lastByte[0] === 10) continue;
			}
		} finally {
			closeSync(fd);
		}

		const bytes = readFileSync(file);
		const inspection = inspectSessionFileBytes(bytes);
		if (inspection.status === "ok") continue;

		if (inspection.status === "broken-header") {
			options?.assertLease?.();
			const quarantineDir = join(directory, QUARANTINE_DIRNAME);
			const firstCreated = mkdirSync(quarantineDir, { recursive: true, mode: 0o700 });
			const quarantinedName = `${entry.name}.${randomUUID()}.quarantine`;
			const quarantinedPath = join(quarantineDir, quarantinedName);
			renameSync(file, quarantinedPath);
			if (firstCreated) {
				fsyncDirectories([...collectCreatedDirectoriesToFsync(firstCreated, quarantineDir), directory]);
			} else {
				fsyncDirectories([quarantineDir, directory]);
			}
			diagnostics.push({
				type: "warning",
				action: "header-quarantined",
				file,
				preservedPath: quarantinedPath,
				message: `Quarantined a damaged session header (${entry.name}). Original bytes are in ${QUARANTINE_DIRNAME}/${quarantinedName}.`,
			});
			continue;
		}

		options?.assertLease?.();
		const backup = `${file}.${randomUUID()}.bak`;
		writeFileSync(backup, bytes, { flag: "wx", mode: 0o600, flush: true });
		const replacement = `${backup}.tmp`;
		const recovered = inspection.complete
			? Buffer.concat([bytes, Buffer.from("\n")])
			: bytes.subarray(0, inspection.boundary);
		writeFileSync(replacement, recovered, { flag: "wx", mode: 0o600, flush: true });
		renameSync(replacement, file);
		fsyncDirectory(directory);
		diagnostics.push({
			type: "warning",
			action: "tail-repaired",
			file,
			preservedPath: backup,
			message: `Recovered a torn session tail. Original bytes are in ${basename(backup)}.`,
		});
	}
	return diagnostics;
}
