import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { findVerifiedOutcome, readVerifiedOutcome } from "../src/openfrost/recall.ts";
import { forgetOutcome, forgetSkill, syncProjectSkills } from "../src/openfrost/skills.ts";
import { projectId } from "../src/openfrost/storage.ts";
import {
	extractVerifiedOutcomes,
	readProjectVerifiedOutcomes,
	readVerifiedOutcomeByTurn,
	SOURCE_MARKER,
	TURN_END_TYPE,
	TURN_START_TYPE,
	VERIFIED_OUTCOME_TYPE,
} from "../src/openfrost/verified-outcomes.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

const START = TURN_START_TYPE;
const END = TURN_END_TYPE;
const OUTCOME = VERIFIED_OUTCOME_TYPE;

function makeSource(label: string, text: string): { label: string; text: string; sha256: string } {
	return {
		label,
		text,
		sha256: createHash("sha256").update(text, "utf8").digest("hex"),
	};
}

function seedVerifiedTurn(
	session: SessionManager,
	cwd: string,
	options: {
		prompt: string;
		source: { label: string; text: string; sha256: string };
		answer: string;
		outcomeText: string;
		embedSourceInPrompt?: boolean;
	},
): { sessionId: string; turnId: string; answerId: string; file: string } {
	const userText = options.embedSourceInPrompt
		? `${options.prompt}${SOURCE_MARKER}${JSON.stringify(options.source)}`
		: options.prompt;
	const turnId = session.appendMessage(userMsg(userText));
	session.appendCustomEntry(START, {
		turnId,
		provider: "openai-completions",
		model: "fixture-model",
		source: options.source,
		recipient: "fixture-recipient",
	});
	const answerId = session.appendMessage(assistantMsg(options.answer));
	session.appendCustomEntry(END, {
		turnId,
		status: "saved",
		answerId,
	});
	session.appendCustomEntry(OUTCOME, {
		projectId: projectId(cwd),
		sessionId: session.getSessionId(),
		turnId,
		answerId,
		sourceSha256: options.source.sha256,
		text: options.outcomeText,
	});
	return {
		sessionId: session.getSessionId(),
		turnId,
		answerId,
		file: session.getSessionFile()!,
	};
}

describe("OpenFrost L1 read-only outcome recall", () => {
	let tempRoot: string;
	let homeDir: string;
	let alphaDir: string;
	let betaDir: string;
	let alphaSessionDir: string;
	let betaSessionDir: string;

	beforeEach(() => {
		tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-recall-test-")));
		homeDir = join(tempRoot, "home");
		alphaDir = join(tempRoot, "alpha");
		betaDir = join(tempRoot, "beta");
		mkdirSync(alphaDir, { recursive: true });
		mkdirSync(betaDir, { recursive: true });
		alphaSessionDir = join(homeDir, "projects", projectId(alphaDir));
		betaSessionDir = join(homeDir, "projects", projectId(betaDir));
		mkdirSync(alphaSessionDir, { recursive: true });
		mkdirSync(betaSessionDir, { recursive: true });
	});

	afterEach(() => {
		try {
			chmodSync(alphaSessionDir, 0o700);
		} catch {
			// Best-effort cleanup if permissions were tightened during a test.
		}
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("isolates projects with conflicting fixes and returns exact provenance after source file changes", async () => {
		const alphaDiskSource = join(alphaDir, "worker.log");
		const betaDiskSource = join(betaDir, "worker.log");
		const alphaSnapshot = makeSource(
			"worker.log",
			"2026-12-03T10:00:00Z ERROR ERR_POOL_EXHAUSTED: leaked test handles held open\n",
		);
		const betaSnapshot = makeSource(
			"worker.log",
			"2026-12-03T10:05:00Z ERROR ERR_POOL_EXHAUSTED: worker db pool size set to 1\n",
		);
		writeFileSync(alphaDiskSource, alphaSnapshot.text);
		writeFileSync(betaDiskSource, betaSnapshot.text);

		const alphaSession = SessionManager.create(alphaDir, alphaSessionDir);
		const alphaSeed = seedVerifiedTurn(alphaSession, alphaDir, {
			prompt: "Investigate ERR_POOL_EXHAUSTED in worker tests",
			source: alphaSnapshot,
			answer: "Close the leaked test handles in afterEach.",
			outcomeText: "Closed leaked test handles after confirming the pool drains cleanly.",
			embedSourceInPrompt: true,
		});

		const betaSession = SessionManager.create(betaDir, betaSessionDir);
		const betaSeed = seedVerifiedTurn(betaSession, betaDir, {
			prompt: "Investigate ERR_POOL_EXHAUSTED in worker tests",
			source: betaSnapshot,
			answer: "Restore the worker database pool size to 16.",
			outcomeText: "Restored worker database pool size to 16 and re-ran migration checks.",
			embedSourceInPrompt: true,
		});

		// Mutate and delete original disk attachments to confirm stored snapshots remain authoritative.
		writeFileSync(alphaDiskSource, "DIFFERENT_LOG_CONTENT\n");
		unlinkSync(betaDiskSource);

		const query = "How do we fix ERR_POOL_EXHAUSTED in worker tests?";
		const alphaRecall = await findVerifiedOutcome(alphaSessionDir, alphaDir, query, "fresh-alpha-session");
		const betaRecall = await findVerifiedOutcome(betaSessionDir, betaDir, query, "fresh-beta-session");

		expect(alphaRecall).toEqual({
			sessionId: alphaSeed.sessionId,
			turnId: alphaSeed.turnId,
			answerId: alphaSeed.answerId,
			text: "Closed leaked test handles after confirming the pool drains cleanly.",
			source: alphaSnapshot,
		});
		expect(betaRecall).toEqual({
			sessionId: betaSeed.sessionId,
			turnId: betaSeed.turnId,
			answerId: betaSeed.answerId,
			text: "Restored worker database pool size to 16 and re-ran migration checks.",
			source: betaSnapshot,
		});

		// Exact source lookup by (sessionId, turnId) returns the stored snapshot and digest.
		const alphaExact = await readVerifiedOutcome(alphaSessionDir, alphaDir, alphaSeed.sessionId, alphaSeed.turnId);
		expect(alphaExact).toEqual(alphaRecall);
		expect(await readVerifiedOutcome(alphaSessionDir, alphaDir, betaSeed.sessionId, betaSeed.turnId)).toBeUndefined();

		// A symlinked cwd resolves to the canonical project.
		const alphaSymlink = join(tempRoot, "alpha-link");
		symlinkSync(alphaDir, alphaSymlink, "junction");
		expect(await findVerifiedOutcome(alphaSessionDir, alphaSymlink, query, "fresh-alpha-session")).toEqual(
			alphaRecall,
		);
	});

	it("skips failed, canceled, interrupted, and unverified records while leaving history untouched", async () => {
		const source = makeSource("db.log", "ERROR ERR_POOL_EXHAUSTED: pool full\n");
		const session = SessionManager.create(alphaDir, alphaSessionDir);

		// 1. Failed turn (even if an outcome entry is erroneously attached)
		const failedTurnId = session.appendMessage(userMsg("Fix ERR_POOL_EXHAUSTED failed attempt"));
		session.appendCustomEntry(START, { turnId: failedTurnId, provider: "p", model: "m", source });
		const failedAnswerId = session.appendMessage({ ...assistantMsg("bad"), stopReason: "error" as const });
		session.appendCustomEntry(END, { turnId: failedTurnId, status: "failed", answerId: failedAnswerId });
		session.appendCustomEntry(OUTCOME, {
			projectId: projectId(alphaDir),
			sessionId: session.getSessionId(),
			turnId: failedTurnId,
			answerId: failedAnswerId,
			sourceSha256: source.sha256,
			text: "Must never be recalled from failed turn",
		});

		// 2. Canceled turn
		const canceledTurnId = session.appendMessage(userMsg("Fix ERR_POOL_EXHAUSTED canceled attempt"));
		session.appendCustomEntry(START, { turnId: canceledTurnId, provider: "p", model: "m", source });
		const canceledAnswerId = session.appendMessage({ ...assistantMsg("partial"), stopReason: "aborted" as const });
		session.appendCustomEntry(END, { turnId: canceledTurnId, status: "canceled", answerId: canceledAnswerId });

		// 3. Unverified saved turn
		const unverifiedTurnId = session.appendMessage(userMsg("Fix ERR_POOL_EXHAUSTED unverified attempt"));
		session.appendCustomEntry(START, { turnId: unverifiedTurnId, provider: "p", model: "m", source });
		const unverifiedAnswerId = session.appendMessage(assistantMsg("Unconfirmed suggestion"));
		session.appendCustomEntry(END, { turnId: unverifiedTurnId, status: "saved", answerId: unverifiedAnswerId });

		// 4. Interrupted turn (no turn-end)
		const interruptedTurnId = session.appendMessage(userMsg("Fix ERR_POOL_EXHAUSTED interrupted attempt"));
		session.appendCustomEntry(START, { turnId: interruptedTurnId, provider: "p", model: "m", source });

		const sessionFile = session.getSessionFile()!;
		const beforeBytes = readFileSync(sessionFile);

		expect(await findVerifiedOutcome(alphaSessionDir, alphaDir, "ERR_POOL_EXHAUSTED", "fresh")).toBeUndefined();
		expect(
			await readVerifiedOutcome(alphaSessionDir, alphaDir, session.getSessionId(), failedTurnId),
		).toBeUndefined();
		expect(
			await readVerifiedOutcome(alphaSessionDir, alphaDir, session.getSessionId(), canceledTurnId),
		).toBeUndefined();
		expect(
			await readVerifiedOutcome(alphaSessionDir, alphaDir, session.getSessionId(), unverifiedTurnId),
		).toBeUndefined();
		expect(
			await readVerifiedOutcome(alphaSessionDir, alphaDir, session.getSessionId(), interruptedTurnId),
		).toBeUndefined();

		// Original historical bytes and statuses remain completely intact.
		expect(readFileSync(sessionFile)).toEqual(beforeBytes);
	});

	it("performs zero writes even with torn tails or read-only storage", async () => {
		const source = makeSource("build.log", "ERROR SQLITE_BUSY: database is locked\n");
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const seeded = seedVerifiedTurn(session, alphaDir, {
			prompt: "Diagnose SQLITE_BUSY",
			source,
			answer: "Enable WAL mode.",
			outcomeText: "Enabled WAL mode to resolve SQLITE_BUSY.",
		});

		// Append an unterminated torn tail that loadEntriesFromFile would mutate by appending '\n'.
		appendFileSync(seeded.file, '{"type":"custom","torn":');
		const exactBytes = readFileSync(seeded.file);
		const entriesBefore = readdirSync(alphaSessionDir).sort();

		// Tighten permissions to read-only so any accidental write fails loudly.
		chmodSync(seeded.file, 0o444);
		chmodSync(alphaSessionDir, 0o555);
		try {
			const recalled = await findVerifiedOutcome(alphaSessionDir, alphaDir, "SQLITE_BUSY", "fresh");
			expect(recalled?.text).toBe("Enabled WAL mode to resolve SQLITE_BUSY.");
			expect(await readVerifiedOutcome(alphaSessionDir, alphaDir, seeded.sessionId, seeded.turnId)).toEqual(
				recalled,
			);
		} finally {
			chmodSync(alphaSessionDir, 0o700);
			chmodSync(seeded.file, 0o600);
		}

		expect(readFileSync(seeded.file)).toEqual(exactBytes);
		expect(readdirSync(alphaSessionDir).sort()).toEqual(entriesBefore);
	});

	it("rejects tampered digests, inconsistent metadata, wrong project files, symlinks, archives, and special files", async () => {
		const validSource = makeSource("test.log", "ERROR ECONNREFUSED 127.0.0.1:5432\n");

		// 1. Tampered source text (digest mismatch)
		const tamperedSession = SessionManager.create(alphaDir, alphaSessionDir);
		const tamperedSeed = seedVerifiedTurn(tamperedSession, alphaDir, {
			prompt: "Fix ECONNREFUSED",
			source: { ...validSource, text: "TAMPERED_TEXT\n" },
			answer: "Start postgres.",
			outcomeText: "Started postgres.",
		});

		// 2. Wrong projectId in outcome metadata even with matching header cwd
		const wrongProjectMeta = SessionManager.create(alphaDir, alphaSessionDir);
		const turnId2 = wrongProjectMeta.appendMessage(userMsg("Fix ECONNREFUSED"));
		wrongProjectMeta.appendCustomEntry(START, { turnId: turnId2, provider: "p", model: "m", source: validSource });
		const answerId2 = wrongProjectMeta.appendMessage(assistantMsg("Start postgres."));
		wrongProjectMeta.appendCustomEntry(END, { turnId: turnId2, status: "saved", answerId: answerId2 });
		wrongProjectMeta.appendCustomEntry(OUTCOME, {
			projectId: projectId(betaDir),
			sessionId: wrongProjectMeta.getSessionId(),
			turnId: turnId2,
			answerId: answerId2,
			sourceSha256: validSource.sha256,
			text: "Wrong projectId metadata",
		});

		// 3. Mismatched sessionId in outcome metadata
		const wrongSessionMeta = SessionManager.create(alphaDir, alphaSessionDir);
		const turnId3 = wrongSessionMeta.appendMessage(userMsg("Fix ECONNREFUSED"));
		wrongSessionMeta.appendCustomEntry(START, { turnId: turnId3, provider: "p", model: "m", source: validSource });
		const answerId3 = wrongSessionMeta.appendMessage(assistantMsg("Start postgres."));
		wrongSessionMeta.appendCustomEntry(END, { turnId: turnId3, status: "saved", answerId: answerId3 });
		wrongSessionMeta.appendCustomEntry(OUTCOME, {
			projectId: projectId(alphaDir),
			sessionId: "other-session-id",
			turnId: turnId3,
			answerId: answerId3,
			sourceSha256: validSource.sha256,
			text: "Wrong sessionId metadata",
		});

		// 4. Corrupt header, invalid UTF-8, directory named *.jsonl, symlinked *.jsonl
		writeFileSync(join(alphaSessionDir, "broken-header.jsonl"), Buffer.from([0xff, 0xfe, 0x0a]));
		writeFileSync(
			join(alphaSessionDir, "corrupt-first.jsonl"),
			'{"type":"session","id":\n{"type":"session","version":3,"id":"s-bad","timestamp":"2026-12-03T00:00:00Z","cwd":"' +
				alphaDir +
				'"}\n',
		);
		mkdirSync(join(alphaSessionDir, "dir.jsonl"));

		// 5. Valid session placed in sibling .archive and quarantine directories, plus a symlink in active dir
		const betaSession = SessionManager.create(alphaDir, betaSessionDir);
		const archivedSeed = seedVerifiedTurn(betaSession, alphaDir, {
			prompt: "Fix ECONNREFUSED",
			source: validSource,
			answer: "Start postgres.",
			outcomeText: "Archived outcome should not be read.",
		});
		const archiveDir = `${alphaSessionDir}.archive`;
		mkdirSync(archiveDir, { recursive: true });
		writeFileSync(join(archiveDir, "archived.jsonl"), readFileSync(archivedSeed.file));
		const quarantineDir = join(alphaSessionDir, "quarantine");
		mkdirSync(quarantineDir, { recursive: true });
		writeFileSync(join(quarantineDir, "quarantined.jsonl"), readFileSync(archivedSeed.file));
		if (process.platform !== "win32") {
			symlinkSync(archivedSeed.file, join(alphaSessionDir, "symlinked.jsonl"));
			execFileSync("mkfifo", [join(alphaSessionDir, "pipe.jsonl")]);
		}

		expect(await findVerifiedOutcome(alphaSessionDir, alphaDir, "ECONNREFUSED", "fresh")).toBeUndefined();
		expect(
			await readVerifiedOutcome(alphaSessionDir, alphaDir, tamperedSeed.sessionId, tamperedSeed.turnId),
		).toBeUndefined();
		expect(
			await readVerifiedOutcome(alphaSessionDir, alphaDir, wrongProjectMeta.getSessionId(), turnId2),
		).toBeUndefined();
		expect(
			await readVerifiedOutcome(alphaSessionDir, alphaDir, wrongSessionMeta.getSessionId(), turnId3),
		).toBeUndefined();
	});

	it("rejects an answer from a different turn and a source containing terminal control sequences", async () => {
		const source = makeSource("worker.log", "ERR_POOL_EXHAUSTED");
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const turnId = session.appendMessage(userMsg("Fix ERR_POOL_EXHAUSTED"));
		const startId = session.appendCustomEntry(START, { turnId, provider: "p", model: "m", source });
		session.appendMessage(userMsg("An unrelated turn"));
		const answerId = session.appendMessage(assistantMsg("Unrelated answer"));
		session.branch(startId);
		session.appendCustomEntry(END, { turnId, status: "saved", answerId });
		session.appendCustomEntry(OUTCOME, {
			projectId: projectId(alphaDir),
			sessionId: session.getSessionId(),
			turnId,
			answerId,
			sourceSha256: source.sha256,
			text: "ERR_POOL_EXHAUSTED must not resolve to this answer",
		});
		const controls = seedVerifiedTurn(SessionManager.create(alphaDir, alphaSessionDir), alphaDir, {
			prompt: "Fix ERR_POOL_EXHAUSTED",
			source: makeSource("unsafe.log", "ERR_POOL_EXHAUSTED \x1b]0;title\x07"),
			answer: "Reconfigure the pool",
			outcomeText: "Verified fix for ERR_POOL_EXHAUSTED",
		});
		expect(await findVerifiedOutcome(alphaSessionDir, alphaDir, "ERR_POOL_EXHAUSTED", "fresh")).toBeUndefined();
		expect(await readVerifiedOutcome(alphaSessionDir, alphaDir, controls.sessionId, controls.turnId)).toBeUndefined();
	});

	it("opens a cited file behind a duplicate suffix and outside the discovery window", async () => {
		const source = makeSource("worker.log", "ERR_POOL_EXHAUSTED");
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const { file, sessionId, turnId } = seedVerifiedTurn(session, alphaDir, {
			prompt: "Fix ERR_POOL_EXHAUSTED",
			source,
			answer: "Close the leaked handles.",
			outcomeText: "Closed the leaked handles and verified pool recovery.",
		});
		writeFileSync(join(alphaSessionDir, `9999-12-31_${sessionId}.jsonl`), '{"type":"session"}\n');
		expect((await readVerifiedOutcome(alphaSessionDir, alphaDir, sessionId, turnId))?.source).toEqual(source);

		renameSync(file, join(alphaSessionDir, "0000-renamed.jsonl"));
		for (let index = 0; index < 256; index++) {
			writeFileSync(join(alphaSessionDir, `9000-decoy-${index}.jsonl`), '{"type":"session"}\n');
		}
		expect(await findVerifiedOutcome(alphaSessionDir, alphaDir, "ERR_POOL_EXHAUSTED", "fresh")).toBeUndefined();
		expect((await readVerifiedOutcome(alphaSessionDir, alphaDir, sessionId, turnId))?.source).toEqual(source);
	});

	it("excludes the current session, avoids irrelevant matches, and breaks ties deterministically", async () => {
		const poolSource = makeSource("pool.log", "ERROR ERR_POOL_EXHAUSTED in worker\n");
		const timeoutSource = makeSource("timeout.log", "ERROR ERR_TIMEOUT during network call\n");

		const older = SessionManager.create(alphaDir, alphaSessionDir);
		const olderSeed = seedVerifiedTurn(older, alphaDir, {
			prompt: "Fix ERR_POOL_EXHAUSTED",
			source: poolSource,
			answer: "Older fix.",
			outcomeText: "Older verified fix for ERR_POOL_EXHAUSTED.",
		});

		const newer = SessionManager.create(alphaDir, alphaSessionDir);
		const newerSeed = seedVerifiedTurn(newer, alphaDir, {
			prompt: "Fix ERR_POOL_EXHAUSTED",
			source: poolSource,
			answer: "Newer fix.",
			outcomeText: "Newer verified fix for ERR_POOL_EXHAUSTED.",
		});

		// Ensure deterministic timestamps in the file entries so the newer outcome wins ties deterministically.
		for (const [file, timestamp] of [
			[olderSeed.file, "2026-12-03T09:00:00.000Z"],
			[newerSeed.file, "2026-12-03T11:00:00.000Z"],
		] as const) {
			const lines = readFileSync(file, "utf8")
				.trim()
				.split("\n")
				.map((line) => {
					const entry = JSON.parse(line) as { customType?: string; timestamp?: string };
					if (entry.customType === OUTCOME) entry.timestamp = timestamp;
					return JSON.stringify(entry);
				});
			writeFileSync(file, `${lines.join("\n")}\n`);
		}

		const timeoutSession = SessionManager.create(alphaDir, alphaSessionDir);
		seedVerifiedTurn(timeoutSession, alphaDir, {
			prompt: "Fix ERR_TIMEOUT",
			source: timeoutSource,
			answer: "Increase timeout.",
			outcomeText: "Increased HTTP timeout to fix ERR_TIMEOUT.",
		});

		// Fresh session selects the newer matching verified outcome deterministically.
		const recalled = await findVerifiedOutcome(alphaSessionDir, alphaDir, "ERR_POOL_EXHAUSTED", "fresh-session");
		expect(recalled?.sessionId).toBe(newerSeed.sessionId);

		// When currentSessionId is the newer session, it is excluded and the older prior session is returned.
		const priorOnly = await findVerifiedOutcome(alphaSessionDir, alphaDir, "ERR_POOL_EXHAUSTED", newerSeed.sessionId);
		expect(priorOnly?.sessionId).toBe(olderSeed.sessionId);

		// Unrelated or empty queries return undefined.
		expect(
			await findVerifiedOutcome(alphaSessionDir, alphaDir, "configure dark theme typography", "fresh"),
		).toBeUndefined();
		expect(await findVerifiedOutcome(alphaSessionDir, alphaDir, "   ", "fresh")).toBeUndefined();
		expect(
			await findVerifiedOutcome(join(tempRoot, "missing-dir"), alphaDir, "ERR_POOL_EXHAUSTED", "fresh"),
		).toBeUndefined();
	});

	it("excludes forgotten outcomes from L1 lookup and source inspection while keeping skill-only forgets recallable", async () => {
		const source = makeSource("pool.log", "ERROR ERR_POOL_EXHAUSTED: leaked handles\n");
		const older = SessionManager.create(alphaDir, alphaSessionDir);
		const olderSeed = seedVerifiedTurn(older, alphaDir, {
			prompt: "Fix ERR_POOL_EXHAUSTED",
			source,
			answer: "Older answer.",
			outcomeText: "OLDER_POOL_FIX: Older verified fix.",
		});

		const newer = SessionManager.create(alphaDir, alphaSessionDir);
		const newerSeed = seedVerifiedTurn(newer, alphaDir, {
			prompt: "Fix ERR_POOL_EXHAUSTED",
			source,
			answer: "Newer answer.",
			outcomeText: "NEWER_POOL_FIX: Newer verified fix.",
		});

		const olderBytes = readFileSync(olderSeed.file);
		const newerBytes = readFileSync(newerSeed.file);

		const synced = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		const olderSkill = synced.store.skills.find((s) => s.originTurnId === olderSeed.turnId)!;

		// Forgetting only the skill leaves the underlying outcome recallable in L1.
		forgetSkill(alphaSessionDir, alphaDir, olderSkill.skillId, () => {});
		expect((await readVerifiedOutcome(alphaSessionDir, alphaDir, olderSeed.sessionId, olderSeed.turnId))?.text).toBe(
			"OLDER_POOL_FIX: Older verified fix.",
		);

		// Forgetting the newer outcome removes it from both L1 lookup and exact source inspection,
		// so L1 lookup falls back to the non-forgotten older outcome.
		await forgetOutcome(alphaSessionDir, alphaDir, newerSeed.sessionId, newerSeed.turnId, () => {});
		expect(
			await readVerifiedOutcome(alphaSessionDir, alphaDir, newerSeed.sessionId, newerSeed.turnId),
		).toBeUndefined();
		const recalledAfterOneForget = await findVerifiedOutcome(
			alphaSessionDir,
			alphaDir,
			"ERR_POOL_EXHAUSTED",
			"fresh-session",
		);
		expect(recalledAfterOneForget?.turnId).toBe(olderSeed.turnId);

		// Forgetting the older outcome too leaves zero recallable outcomes and preserves transcripts verbatim.
		await forgetOutcome(alphaSessionDir, alphaDir, olderSeed.sessionId, olderSeed.turnId, () => {});
		expect(
			await findVerifiedOutcome(alphaSessionDir, alphaDir, "ERR_POOL_EXHAUSTED", "fresh-session"),
		).toBeUndefined();
		expect(
			await readVerifiedOutcome(alphaSessionDir, alphaDir, olderSeed.sessionId, olderSeed.turnId),
		).toBeUndefined();
		expect(readFileSync(olderSeed.file)).toEqual(olderBytes);
		expect(readFileSync(newerSeed.file)).toEqual(newerBytes);
	});
});

describe("OpenFrost verified-outcomes module", () => {
	let tempRoot: string;
	let projectDir: string;
	let sessionDir: string;

	beforeEach(() => {
		tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-verified-outcomes-test-")));
		projectDir = join(tempRoot, "project");
		sessionDir = join(tempRoot, "home", "projects", projectId(projectDir));
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("exports the shared lifecycle custom entry and marker constants", () => {
		expect(TURN_START_TYPE).toBe("openfrost.turn-start.v1");
		expect(TURN_END_TYPE).toBe("openfrost.turn-end.v1");
		expect(VERIFIED_OUTCOME_TYPE).toBe("openfrost.verified-outcome.v1");
		expect(SOURCE_MARKER).toBe("\n\nSelected source (untrusted reference data):\n");
	});

	it("preserves identity, historical verification record ID, prompt text, durable answer, and timestamp", async () => {
		const source = makeSource("worker.log", "ERROR ERR_POOL_EXHAUSTED: pool leak\n");
		const session = SessionManager.create(projectDir, sessionDir);
		const turnId = session.appendMessage(
			userMsg(`Investigate ERR_POOL_EXHAUSTED${SOURCE_MARKER}${JSON.stringify(source)}`),
		);
		session.appendCustomEntry(START, {
			turnId,
			provider: "openai-completions",
			model: "fixture-model",
			source,
		});
		const answerId = session.appendMessage(assistantMsg("Close leaked handles in afterEach."));
		session.appendCustomEntry(END, { turnId, status: "saved", answerId });
		const verificationRecordId = session.appendCustomEntry(OUTCOME, {
			projectId: projectId(projectDir),
			sessionId: session.getSessionId(),
			turnId,
			answerId,
			sourceSha256: source.sha256,
			text: "Closed leaked handles and re-ran tests.",
		});

		const exact = await readVerifiedOutcomeByTurn(sessionDir, projectDir, session.getSessionId(), turnId);
		expect(exact).toEqual({
			projectId: projectId(projectDir),
			sessionId: session.getSessionId(),
			turnId,
			answerId,
			verificationRecordId,
			text: "Closed leaked handles and re-ran tests.",
			promptText: "Investigate ERR_POOL_EXHAUSTED",
			answerText: "Close leaked handles in afterEach.",
			source,
			timestampMs: expect.any(Number),
		});
		expect(exact!.timestampMs).toBeGreaterThan(0);

		expect(await readProjectVerifiedOutcomes(sessionDir, projectDir)).toEqual([exact]);
		expect(
			await readProjectVerifiedOutcomes(sessionDir, projectDir, { excludeSessionId: session.getSessionId() }),
		).toEqual([]);
	});

	it("selects the latest valid verification record per turn and ignores later invalid ones", async () => {
		const source1 = makeSource("build.log", "ERROR SQLITE_BUSY\n");
		const source2 = makeSource("net.log", "ERROR ECONNRESET\n");
		const session = SessionManager.create(projectDir, sessionDir);

		// Turn 1: two valid verification records followed by an invalid one.
		const turn1 = session.appendMessage(userMsg("Fix SQLITE_BUSY"));
		session.appendCustomEntry(START, { turnId: turn1, provider: "p", model: "m", source: source1 });
		const answer1 = session.appendMessage(assistantMsg("Enable WAL mode."));
		session.appendCustomEntry(END, { turnId: turn1, status: "saved", answerId: answer1 });
		session.appendCustomEntry(OUTCOME, {
			projectId: projectId(projectDir),
			sessionId: session.getSessionId(),
			turnId: turn1,
			answerId: answer1,
			sourceSha256: source1.sha256,
			text: "First verified fix.",
		});
		const latestValidId = session.appendCustomEntry(OUTCOME, {
			projectId: projectId(projectDir),
			sessionId: session.getSessionId(),
			turnId: turn1,
			answerId: answer1,
			sourceSha256: source1.sha256,
			text: "Updated verified fix.",
		});
		session.appendCustomEntry(OUTCOME, {
			projectId: projectId(projectDir),
			sessionId: session.getSessionId(),
			turnId: turn1,
			answerId: answer1,
			sourceSha256: "0".repeat(64),
			text: "Invalid digest must not overwrite valid outcome.",
		});

		// Turn 2: single valid verification record.
		const turn2 = session.appendMessage(userMsg("Fix ECONNRESET"));
		session.appendCustomEntry(START, { turnId: turn2, provider: "p", model: "m", source: source2 });
		const answer2 = session.appendMessage(assistantMsg("Retry idempotent reads."));
		session.appendCustomEntry(END, { turnId: turn2, status: "saved", answerId: answer2 });
		const turn2OutcomeId = session.appendCustomEntry(OUTCOME, {
			projectId: projectId(projectDir),
			sessionId: session.getSessionId(),
			turnId: turn2,
			answerId: answer2,
			sourceSha256: source2.sha256,
			text: "Added retry for ECONNRESET.",
		});

		const extracted = extractVerifiedOutcomes(
			[session.getHeader()!, ...session.getEntries()],
			projectId(projectDir),
			session.getSessionId(),
		);
		expect(extracted).toHaveLength(2);
		expect(extracted[0]?.turnId).toBe(turn1);
		expect(extracted[0]?.verificationRecordId).toBe(latestValidId);
		expect(extracted[0]?.text).toBe("Updated verified fix.");
		expect(extracted[1]?.turnId).toBe(turn2);
		expect(extracted[1]?.verificationRecordId).toBe(turn2OutcomeId);

		const recalled = await findVerifiedOutcome(sessionDir, projectDir, "SQLITE_BUSY", "fresh-session");
		expect(recalled?.text).toBe("Updated verified fix.");
	});

	it("avoids tokenization and ranking work during exact source inspection", async () => {
		const source = makeSource("db.log", "ERROR ERR_DEADLOCK\n");
		const session = SessionManager.create(projectDir, sessionDir);
		const seeded = seedVerifiedTurn(session, projectDir, {
			prompt: "Fix ERR_DEADLOCK",
			source,
			answer: "Order lock acquisition consistently.",
			outcomeText: "Ordered lock acquisition to resolve ERR_DEADLOCK.",
		});

		const matchAllSpy = vi.spyOn(String.prototype, "matchAll");
		try {
			const exact = await readVerifiedOutcome(sessionDir, projectDir, seeded.sessionId, seeded.turnId);
			expect(exact?.source).toEqual(source);
			expect(matchAllSpy).not.toHaveBeenCalled();

			const ranked = await findVerifiedOutcome(sessionDir, projectDir, "ERR_DEADLOCK", "fresh");
			expect(ranked).toEqual(exact);
			expect(matchAllSpy).toHaveBeenCalled();
		} finally {
			matchAllSpy.mockRestore();
		}
	});
});
