import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { findVerifiedOutcome, readVerifiedOutcome } from "../src/openfrost/recall.ts";
import {
	approveSkillProposal,
	declineSkillProposal,
	diffSkillProcedures,
	disableSkillVersion,
	findMatchingApprovedSkill,
	findSessionTranscriptPath,
	forgetOutcome,
	forgetSkill,
	formatAppliedSkill,
	formatEditableProcedure,
	formatSkillInspection,
	getActiveSkillVersion,
	isOutcomeForgotten,
	markSkillPrerequisitesVerified,
	parseEditableProcedure,
	proposeSkillUpdate,
	readProjectSkillStore,
	revertSkillVersion,
	SKILL_STORE_FILENAME,
	syncProjectSkills,
} from "../src/openfrost/skills.ts";
import { projectId } from "../src/openfrost/storage.ts";
import {
	TURN_END_TYPE,
	TURN_START_TYPE,
	VERIFICATION_SOURCE_LABEL,
	VERIFIED_OUTCOME_TYPE,
	VERIFIED_OUTCOME_V2_TYPE,
} from "../src/openfrost/verified-outcomes.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

function makeSource(label: string, text: string): { label: string; text: string; sha256: string } {
	return {
		label,
		text,
		sha256: createHash("sha256").update(text, "utf8").digest("hex"),
	};
}

function seedVerifiedOutcome(
	session: SessionManager,
	cwd: string,
	options: {
		prompt: string;
		source: { label: string; text: string; sha256: string };
		answer: string;
		outcomeText: string;
	},
): { sessionId: string; turnId: string; answerId: string; verificationRecordId: string; file: string } {
	const turnId = session.appendMessage(userMsg(options.prompt));
	session.appendCustomEntry(TURN_START_TYPE, {
		turnId,
		provider: "openai-completions",
		model: "fixture-model",
		source: options.source,
		recipient: "fixture-recipient",
	});
	const answerId = session.appendMessage(assistantMsg(options.answer));
	session.appendCustomEntry(TURN_END_TYPE, {
		turnId,
		status: "saved",
		answerId,
	});
	const verificationRecordId = session.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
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
		verificationRecordId,
		file: session.getSessionFile()!,
	};
}

describe("OpenFrost L2 skill drafting and review store", () => {
	let tempRoot: string;
	let homeDir: string;
	let alphaDir: string;
	let betaDir: string;
	let alphaSessionDir: string;
	let betaSessionDir: string;

	beforeEach(() => {
		tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-skills-test-")));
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
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("discovers verified outcomes outside model execution into one inspectable draft without modifying transcripts", async () => {
		const source = makeSource("worker.log", "ERROR ERR_POOL_EXHAUSTED: leaked test handles\n");
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const seeded = seedVerifiedOutcome(session, alphaDir, {
			prompt: "Investigate ERR_POOL_EXHAUSTED\x1b]0;evil\x07 with Authorization: Bearer super-secret-token",
			source,
			answer: "1. Close leaked handles in afterEach.\n2. Re-run the pool test suite.",
			outcomeText: "Closed leaked handles in afterEach with api_key=fixture-secret-value.",
		});

		// Add an unverified turn and a failed turn to confirm only valid verified outcomes produce drafts.
		const failedTurnId = session.appendMessage(userMsg("Failed ERR_POOL_EXHAUSTED attempt"));
		session.appendCustomEntry(TURN_START_TYPE, { turnId: failedTurnId, provider: "p", model: "m", source });
		const failedAnswerId = session.appendMessage({ ...assistantMsg("bad"), stopReason: "error" as const });
		session.appendCustomEntry(TURN_END_TYPE, { turnId: failedTurnId, status: "failed", answerId: failedAnswerId });

		// Seed another project's outcome to verify isolation.
		const betaSession = SessionManager.create(betaDir, betaSessionDir);
		seedVerifiedOutcome(betaSession, betaDir, {
			prompt: "Investigate ERR_POOL_EXHAUSTED in beta",
			source: makeSource("beta.log", "ERROR ERR_POOL_EXHAUSTED beta\n"),
			answer: "Increase beta pool size.",
			outcomeText: "Beta fix.",
		});

		const originalTranscriptBytes = readFileSync(seeded.file);

		const first = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(first.addedDrafts).toBe(1);
		expect(first.changed).toBe(true);
		expect(first.store.projectId).toBe(projectId(alphaDir));
		expect(first.store.skills).toHaveLength(1);

		const skill = first.store.skills[0]!;
		expect(skill.activeVersion).toBeUndefined();
		expect(skill.versions).toEqual([]);
		expect(skill.declinedProposals).toEqual([]);
		expect(skill.pendingProposal).toBeDefined();

		const proposal = skill.pendingProposal!;
		expect(proposal.targetVersion).toBe(1);
		expect(proposal.procedure.trigger).toContain("ERR_POOL_EXHAUSTED");
		expect(proposal.procedure.prerequisites.length).toBeGreaterThan(0);
		expect(proposal.procedure.steps).toEqual([
			"Close leaked handles in afterEach.",
			"Re-run the pool test suite.",
			"Closed leaked handles in afterEach with api_key=<redacted>.",
		]);
		expect(proposal.procedure.verification).toContain("Closed leaked handles");
		expect(proposal.provenance).toEqual({
			projectId: projectId(alphaDir),
			sessionId: seeded.sessionId,
			turnId: seeded.turnId,
			answerId: seeded.answerId,
			verificationRecordId: seeded.verificationRecordId,
			sourceLabel: "worker.log",
			sourceSha256: source.sha256,
			timestampMs: expect.any(Number),
		});

		// Credentials and terminal control sequences must never be persisted raw.
		const diskJson = readFileSync(join(alphaSessionDir, SKILL_STORE_FILENAME), "utf8");
		expect(diskJson).not.toContain("super-secret-token");
		expect(diskJson).not.toContain("fixture-secret-value");
		expect(diskJson).not.toContain("\x1b");
		expect(diskJson).not.toContain("\x07");

		// Reprocessing the same verification produces one draft and no extra changes.
		const second = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(second.addedDrafts).toBe(0);
		expect(second.addedUpdates).toBe(0);
		expect(second.changed).toBe(false);
		expect(second.store.skills).toHaveLength(1);
		expect(readProjectSkillStore(alphaSessionDir, alphaDir)).toEqual(second.store);

		// Source transcript bytes remain completely intact.
		expect(readFileSync(seeded.file)).toEqual(originalTranscriptBytes);
	});

	it("persists approval and rejection across restarts, keeps declined drafts inactive, and enforces lease checks", async () => {
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const approvedSeed = seedVerifiedOutcome(session, alphaDir, {
			prompt: "Fix SQLITE_BUSY",
			source: makeSource("sqlite.log", "ERROR SQLITE_BUSY\n"),
			answer: "Enable WAL mode.",
			outcomeText: "Enabled WAL mode.",
		});
		const declinedSeed = seedVerifiedOutcome(session, alphaDir, {
			prompt: "Fix flaky port binding",
			source: makeSource("net.log", "ERROR EADDRINUSE\n"),
			answer: "Retry on port 0.",
			outcomeText: "Bound ephemeral port 0.",
		});
		const originalBytes = readFileSync(approvedSeed.file);

		const initial = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(initial.store.skills).toHaveLength(2);
		const approveTarget = initial.store.skills.find((s) => s.originTurnId === approvedSeed.turnId)!;
		const declineTarget = initial.store.skills.find((s) => s.originTurnId === declinedSeed.turnId)!;

		const afterApprove = approveSkillProposal(alphaSessionDir, alphaDir, approveTarget.skillId, () => {});
		const approvedSkill = afterApprove.skills.find((s) => s.skillId === approveTarget.skillId)!;
		expect(approvedSkill.activeVersion).toBe(1);
		expect(approvedSkill.pendingProposal).toBeUndefined();
		expect(approvedSkill.versions).toHaveLength(1);
		expect(getActiveSkillVersion(approvedSkill)?.procedure.steps).toContain("Enabled WAL mode.");

		const afterDecline = declineSkillProposal(alphaSessionDir, alphaDir, declineTarget.skillId, () => {});
		const declinedSkill = afterDecline.skills.find((s) => s.skillId === declineTarget.skillId)!;
		expect(declinedSkill.activeVersion).toBeUndefined();
		expect(declinedSkill.pendingProposal).toBeUndefined();
		expect(declinedSkill.versions).toEqual([]);
		expect(declinedSkill.declinedProposals).toHaveLength(1);
		expect(getActiveSkillVersion(declinedSkill)).toBeUndefined();

		// Simulate restart: reload from disk and reprocess the exact same verifications.
		const reloaded = readProjectSkillStore(alphaSessionDir, alphaDir);
		expect(reloaded).toEqual(afterDecline);
		const resynced = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(resynced.changed).toBe(false);
		expect(resynced.addedDrafts).toBe(0);
		expect(resynced.store.skills.find((s) => s.skillId === approveTarget.skillId)?.activeVersion).toBe(1);
		expect(resynced.store.skills.find((s) => s.skillId === declineTarget.skillId)?.pendingProposal).toBeUndefined();
		expect(resynced.store.skills.find((s) => s.skillId === declineTarget.skillId)?.activeVersion).toBeUndefined();

		// Compromised lease refuses mutations without altering persisted store.
		const storeBefore = readFileSync(join(alphaSessionDir, SKILL_STORE_FILENAME));
		expect(() => proposeFailLease(alphaSessionDir, alphaDir, approveTarget.skillId)).toThrow(/Lease lost/);
		expect(readFileSync(join(alphaSessionDir, SKILL_STORE_FILENAME))).toEqual(storeBefore);

		// Corrupt skill store fails closed.
		writeFileSync(join(alphaSessionDir, SKILL_STORE_FILENAME), "{corrupt");
		expect(() => readProjectSkillStore(alphaSessionDir, alphaDir)).toThrow();
		expect(readFileSync(approvedSeed.file)).toEqual(originalBytes);
	});

	it("keeps an updated verification as a proposal until reviewed with visible differences from the approved version", async () => {
		const source = makeSource("sqlite.log", "ERROR SQLITE_BUSY\n");
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const seeded = seedVerifiedOutcome(session, alphaDir, {
			prompt: "Fix SQLITE_BUSY",
			source,
			answer: "Enable WAL mode.",
			outcomeText: "Enabled WAL mode.",
		});

		const firstSync = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		const skillId = firstSync.store.skills[0]!.skillId;
		approveSkillProposal(alphaSessionDir, alphaDir, skillId, () => {});

		// Append an updated verified outcome on the same turn.
		session.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
			projectId: projectId(alphaDir),
			sessionId: seeded.sessionId,
			turnId: seeded.turnId,
			answerId: seeded.answerId,
			sourceSha256: source.sha256,
			text: "Enabled WAL mode and set busy_timeout=5000.",
		});
		const originalBytesAfterUpdate = readFileSync(seeded.file);

		const updateSync = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(updateSync.addedDrafts).toBe(0);
		expect(updateSync.addedUpdates).toBe(1);
		expect(updateSync.changed).toBe(true);

		const skillWithProposal = updateSync.store.skills[0]!;
		expect(skillWithProposal.activeVersion).toBe(1);
		expect(getActiveSkillVersion(skillWithProposal)?.procedure.verification).toContain("Enabled WAL mode.");
		expect(skillWithProposal.pendingProposal).toMatchObject({
			baseVersion: 1,
			targetVersion: 2,
		});

		const diff = diffSkillProcedures(
			getActiveSkillVersion(skillWithProposal)!.procedure,
			skillWithProposal.pendingProposal!.procedure,
		);
		expect(diff).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ field: "Steps", kind: "removed", text: "Enabled WAL mode." }),
				expect.objectContaining({
					field: "Steps",
					kind: "added",
					text: "Enabled WAL mode and set busy_timeout=5000.",
				}),
				expect.objectContaining({ field: "Verification", kind: "removed" }),
				expect.objectContaining({ field: "Verification", kind: "added" }),
			]),
		);

		const inspection = formatSkillInspection(skillWithProposal);
		expect(inspection).toContain("Changes from approved v1:");
		expect(inspection).toContain("- Steps: Enabled WAL mode.");
		expect(inspection).toContain("+ Steps: Enabled WAL mode and set busy_timeout=5000.");
		expect(inspection).toContain(`/recall-source ${seeded.sessionId} ${seeded.turnId}`);

		// Reprocessing the update again does not duplicate the proposal or override v1.
		const resync = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(resync.changed).toBe(false);
		expect(resync.store.skills[0]!.activeVersion).toBe(1);
		expect(resync.store.skills[0]!.pendingProposal?.proposalId).toBe(skillWithProposal.pendingProposal?.proposalId);

		// Declining the update keeps v1 active and survives restart/reprocess.
		declineSkillProposal(alphaSessionDir, alphaDir, skillId, () => {});
		const afterDeclineResync = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(afterDeclineResync.changed).toBe(false);
		expect(afterDeclineResync.store.skills[0]!.activeVersion).toBe(1);
		expect(afterDeclineResync.store.skills[0]!.pendingProposal).toBeUndefined();

		// Proposing a direct procedure update leaves v1 active until approved, then promotes to v2 keeping v1 history.
		const activeV1 = getActiveSkillVersion(afterDeclineResync.store.skills[0]!)!;
		const edited = proposeSkillUpdate(
			alphaSessionDir,
			alphaDir,
			skillId,
			{
				...activeV1.procedure,
				prerequisites: [...activeV1.procedure.prerequisites, "SQLite >= 3.35"],
			},
			() => {},
		);
		expect(edited.skills[0]!.activeVersion).toBe(1);
		expect(edited.skills[0]!.pendingProposal?.baseVersion).toBe(1);
		expect(edited.skills[0]!.pendingProposal?.targetVersion).toBe(2);

		const promoted = approveSkillProposal(alphaSessionDir, alphaDir, skillId, () => {});
		expect(promoted.skills[0]!.activeVersion).toBe(2);
		expect(promoted.skills[0]!.versions.map((v) => v.version)).toEqual([1, 2]);
		expect(readFileSync(seeded.file)).toEqual(originalBytesAfterUpdate);
	});

	it.each([approveSkillProposal, declineSkillProposal])(
		"defers a superseding verification until the owner finishes review with $name",
		async (review) => {
			const source = makeSource("sqlite.log", "ERROR SQLITE_BUSY\n");
			const session = SessionManager.create(alphaDir, alphaSessionDir);
			const seeded = seedVerifiedOutcome(session, alphaDir, {
				prompt: "Fix SQLITE_BUSY",
				source,
				answer: "Enable WAL mode.",
				outcomeText: "Enabled WAL mode.",
			});
			const sync = () => syncProjectSkills(alphaSessionDir, alphaDir, () => {});
			const skill = (await sync()).store.skills[0]!;
			const edited = proposeSkillUpdate(
				alphaSessionDir,
				alphaDir,
				skill.skillId,
				{ ...skill.pendingProposal!.procedure, verification: "Check the journal mode explicitly." },
				() => {},
			).skills[0]!.pendingProposal;
			const updated = session.appendCustomEntry(VERIFIED_OUTCOME_TYPE, {
				projectId: projectId(alphaDir),
				sessionId: seeded.sessionId,
				turnId: seeded.turnId,
				answerId: seeded.answerId,
				sourceSha256: source.sha256,
				text: "Enabled WAL mode and set busy_timeout=5000.",
			});

			expect((await sync()).store.skills[0]!.pendingProposal).toEqual(edited);
			review(alphaSessionDir, alphaDir, skill.skillId, () => {});
			expect((await sync()).store.skills[0]!.pendingProposal?.provenance.verificationRecordId).toBe(updated);
			expect((await sync()).changed).toBe(false);
		},
	);

	it("disables versions, reverts to reviewed versions, and blocks reverting to disabled versions", async () => {
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const seeded = seedVerifiedOutcome(session, alphaDir, {
			prompt: "Fix SQLITE_BUSY",
			source: makeSource("sqlite.log", "ERROR SQLITE_BUSY\n"),
			answer: "Enable WAL mode.",
			outcomeText: "Enabled WAL mode.",
		});
		const originalBytes = readFileSync(seeded.file);

		const synced = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		const skillId = synced.store.skills[0]!.skillId;
		const v1Store = approveSkillProposal(alphaSessionDir, alphaDir, skillId, () => {});
		const v1 = getActiveSkillVersion(v1Store.skills[0]!)!;

		proposeSkillUpdate(
			alphaSessionDir,
			alphaDir,
			skillId,
			{
				...v1.procedure,
				steps: [...v1.procedure.steps, "Set synchronous=NORMAL."],
				verification: "Confirm WAL mode and synchronous=NORMAL.",
			},
			() => {},
		);
		const v2Store = approveSkillProposal(alphaSessionDir, alphaDir, skillId, () => {});
		expect(v2Store.skills[0]!.activeVersion).toBe(2);

		// Disable active v2 -> no active version remains; v1 is not silently re-activated.
		const disabledStore = disableSkillVersion(alphaSessionDir, alphaDir, skillId, 2, () => {});
		const afterDisable = disabledStore.skills[0]!;
		expect(afterDisable.activeVersion).toBeUndefined();
		expect(getActiveSkillVersion(afterDisable)).toBeUndefined();
		expect(findMatchingApprovedSkill(alphaSessionDir, alphaDir, "Fix SQLITE_BUSY")).toBeUndefined();
		expect(afterDisable.versions.find((v) => v.version === 2)?.status).toBe("disabled");
		expect(afterDisable.versions.find((v) => v.version === 2)?.disabledAt).toEqual(expect.any(String));
		expect(afterDisable.versions.find((v) => v.version === 1)?.status).toBe("approved");

		// Disabled version cannot be reverted to.
		expect(() => revertSkillVersion(alphaSessionDir, alphaDir, skillId, 2, () => {})).toThrow(/disabled/i);

		// Proposing an edit while all active versions are disabled advances targetVersion past maxVersion (v3, not v1).
		const editedWhileDisabled = proposeSkillUpdate(
			alphaSessionDir,
			alphaDir,
			skillId,
			{
				...v1.procedure,
				verification: "Verify busy_timeout=5000.",
			},
			() => {},
		);
		expect(editedWhileDisabled.skills[0]!.pendingProposal?.targetVersion).toBe(3);

		// Reverting to reviewed v1 restores v1 as active, updates pending proposal baseVersion, and survives restart.
		const revertedStore = revertSkillVersion(alphaSessionDir, alphaDir, skillId, 1, () => {});
		const afterRevert = revertedStore.skills[0]!;
		expect(afterRevert.activeVersion).toBe(1);
		expect(getActiveSkillVersion(afterRevert)?.version).toBe(1);
		expect(findMatchingApprovedSkill(alphaSessionDir, alphaDir, "Fix SQLITE_BUSY")?.activeVersion.version).toBe(1);
		expect(afterRevert.pendingProposal?.baseVersion).toBe(1);
		expect(formatSkillInspection(afterRevert)).toContain("Changes from approved v1:");

		const reloaded = readProjectSkillStore(alphaSessionDir, alphaDir);
		expect(reloaded).toEqual(revertedStore);
		expect(readFileSync(seeded.file)).toEqual(originalBytes);

		// Lease loss rejects disable and revert without changing disk state.
		const diskBefore = readFileSync(join(alphaSessionDir, SKILL_STORE_FILENAME));
		expect(() =>
			disableSkillVersion(alphaSessionDir, alphaDir, skillId, 1, () => {
				throw new Error("Lease lost");
			}),
		).toThrow(/Lease lost/);
		expect(() =>
			revertSkillVersion(alphaSessionDir, alphaDir, skillId, 1, () => {
				throw new Error("Lease lost");
			}),
		).toThrow(/Lease lost/);
		expect(readFileSync(join(alphaSessionDir, SKILL_STORE_FILENAME))).toEqual(diskBefore);
	});

	it("forgets skills and outcomes without leaving searchable material, prevents revival, and isolates projects", async () => {
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const firstOutcome = seedVerifiedOutcome(session, alphaDir, {
			prompt: "Fix ERR_ALPHA_ONE",
			source: makeSource("one.log", "ERROR ERR_ALPHA_ONE\n"),
			answer: "1. Clear lock one.\n2. Restart service one.",
			outcomeText: "UNIQUE_SKILL_SECRET_ONE: Cleared lock one.",
		});
		const secondOutcome = seedVerifiedOutcome(session, alphaDir, {
			prompt: "Fix ERR_ALPHA_TWO",
			source: makeSource("two.log", "ERROR ERR_ALPHA_TWO\n"),
			answer: "1. Clear lock two.\n2. Restart service two.",
			outcomeText: "UNIQUE_OUTCOME_SECRET_TWO: Cleared lock two.",
		});
		const betaSession = SessionManager.create(betaDir, betaSessionDir);
		const betaSeed = seedVerifiedOutcome(betaSession, betaDir, {
			prompt: "Fix ERR_BETA_ONLY",
			source: makeSource("beta.log", "ERROR ERR_BETA_ONLY\n"),
			answer: "Restart beta.",
			outcomeText: "BETA_SECRET_NEVER_FORGOTTEN_BY_ALPHA",
		});
		const alphaTranscriptBytes = readFileSync(firstOutcome.file);
		const betaTranscriptBytes = readFileSync(betaSeed.file);

		const synced = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		const skillOne = synced.store.skills.find((s) => s.originTurnId === firstOutcome.turnId)!;
		const skillTwo = synced.store.skills.find((s) => s.originTurnId === secondOutcome.turnId)!;
		approveSkillProposal(alphaSessionDir, alphaDir, skillOne.skillId, () => {});
		markSkillPrerequisitesVerified(alphaSessionDir, alphaDir, skillOne.skillId, 1, () => {});
		approveSkillProposal(alphaSessionDir, alphaDir, skillTwo.skillId, () => {});

		// Forget skill one explicitly: clears procedure/versions/proposals/prerequisites from skills.json, leaves transcript and L1 outcome intact.
		const afterForgetSkill = forgetSkill(alphaSessionDir, alphaDir, skillOne.skillId, () => {});
		const forgottenOne = afterForgetSkill.skills.find((s) => s.skillId === skillOne.skillId)!;
		expect(forgottenOne.forgotten).toBe(true);
		expect(forgottenOne.activeVersion).toBeUndefined();
		expect(forgottenOne.versions).toEqual([]);
		expect(forgottenOne.pendingProposal).toBeUndefined();
		expect(forgottenOne.declinedProposals).toEqual([]);
		expect(forgottenOne.verifiedPrerequisites).toBeUndefined();
		expect(getActiveSkillVersion(forgottenOne)).toBeUndefined();
		expect(findMatchingApprovedSkill(alphaSessionDir, alphaDir, "ERR_ALPHA_ONE")).toBeUndefined();
		expect((await findVerifiedOutcome(alphaSessionDir, alphaDir, "ERR_ALPHA_ONE", "fresh"))?.turnId).toBe(
			firstOutcome.turnId,
		);

		const storeTextAfterSkillForget = readFileSync(join(alphaSessionDir, SKILL_STORE_FILENAME), "utf8");
		expect(storeTextAfterSkillForget).not.toContain("UNIQUE_SKILL_SECRET_ONE");
		expect(storeTextAfterSkillForget).not.toContain("Clear lock one.");
		expect(storeTextAfterSkillForget).not.toContain("one.log");

		// Forget outcome two explicitly: clears derived skill AND records outcome keys in forgottenOutcomeKeys.
		const afterForgetOutcome = await forgetOutcome(
			alphaSessionDir,
			alphaDir,
			secondOutcome.sessionId,
			secondOutcome.turnId,
			() => {},
		);
		const forgottenTwo = afterForgetOutcome.skills.find((s) => s.skillId === skillTwo.skillId)!;
		expect(forgottenTwo.forgotten).toBe(true);
		expect(forgottenTwo.versions).toEqual([]);
		expect(forgottenTwo.verifiedPrerequisites).toBeUndefined();
		expect(afterForgetOutcome.forgottenOutcomeKeys).toContain(`${secondOutcome.sessionId}:${secondOutcome.turnId}`);
		expect(afterForgetOutcome.forgottenOutcomeKeys).toContain(secondOutcome.verificationRecordId);
		expect(await findVerifiedOutcome(alphaSessionDir, alphaDir, "ERR_ALPHA_TWO", "fresh")).toBeUndefined();

		const storeTextAfterOutcomeForget = readFileSync(join(alphaSessionDir, SKILL_STORE_FILENAME), "utf8");
		expect(storeTextAfterOutcomeForget).not.toContain("UNIQUE_OUTCOME_SECRET_TWO");
		expect(storeTextAfterOutcomeForget).not.toContain("Clear lock two.");
		expect(storeTextAfterOutcomeForget).not.toContain("two.log");

		// Cross-project forgetOutcome is refused and leaves alpha store untouched.
		await expect(
			forgetOutcome(alphaSessionDir, alphaDir, betaSeed.sessionId, betaSeed.turnId, () => {}),
		).rejects.toThrow(/No verified outcome found/);

		// Reopening and resyncing after restart never revives forgotten skill or outcome.
		const resyncAfterRestart = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(resyncAfterRestart.changed).toBe(false);
		expect(resyncAfterRestart.addedDrafts).toBe(0);
		expect(resyncAfterRestart.store.skills.every((s) => s.forgotten === true)).toBe(true);

		// Transcript files remain untouched on disk and discoverable by sessionId.
		expect(findSessionTranscriptPath(alphaSessionDir, firstOutcome.sessionId)).toBe(firstOutcome.file);
		expect(readFileSync(firstOutcome.file)).toEqual(alphaTranscriptBytes);
		expect(readFileSync(betaSeed.file)).toEqual(betaTranscriptBytes);

		// Corrupt forgottenOutcomeKeys fails closed.
		writeFileSync(
			join(alphaSessionDir, SKILL_STORE_FILENAME),
			JSON.stringify({ version: 1, projectId: projectId(alphaDir), skills: [], forgottenOutcomeKeys: "bad" }),
		);
		expect(() => readProjectSkillStore(alphaSessionDir, alphaDir)).toThrow();
	});

	it("round-trips editable procedures and rejects malformed procedure edits", () => {
		const procedure = {
			title: "Fix SQLITE_BUSY",
			trigger: "When encountering: Fix SQLITE_BUSY",
			prerequisites: ["In canonical project workspace", "SQLite >= 3.35"],
			steps: ["Enable WAL mode.", "Set busy_timeout=5000."],
			verification: "Confirm concurrent writes succeed.",
		};
		const formatted = formatEditableProcedure(procedure);
		expect(parseEditableProcedure(formatted)).toEqual({ ok: true, procedure });
		expect(parseEditableProcedure("Title: Only title")).toEqual({
			ok: false,
			error: expect.stringContaining("Trigger"),
		});
	});

	it("matches only approved project-scoped skills, keeps unapproved updates inactive, and tracks changed prerequisites", async () => {
		const source = makeSource("sqlite.log", "ERROR SQLITE_BUSY\n");
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const seeded = seedVerifiedOutcome(session, alphaDir, {
			prompt: "Fix SQLITE_BUSY in worker store",
			source,
			answer: "1. Enable WAL mode.\n2. Set busy_timeout=5000.",
			outcomeText: "Enabled WAL mode for SQLITE_BUSY.",
		});

		const betaSession = SessionManager.create(betaDir, betaSessionDir);
		const betaSeeded = seedVerifiedOutcome(betaSession, betaDir, {
			prompt: "Fix SQLITE_BUSY in beta store",
			source: makeSource("beta-sqlite.log", "ERROR SQLITE_BUSY beta\n"),
			answer: "Increase beta lock retries.",
			outcomeText: "Beta lock retries.",
		});

		const synced = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		const alphaSkillId = synced.store.skills[0]!.skillId;
		await syncProjectSkills(betaSessionDir, betaDir, () => {});

		// Pending drafts are never matched for reuse.
		expect(findMatchingApprovedSkill(alphaSessionDir, alphaDir, "How do I fix SQLITE_BUSY?")).toBeUndefined();

		// Approve v1 in alpha; beta stays pending and isolated.
		approveSkillProposal(alphaSessionDir, alphaDir, alphaSkillId, () => {});
		const matchV1 = findMatchingApprovedSkill(alphaSessionDir, alphaDir, "Fix SQLITE_BUSY in worker store");
		expect(matchV1).toBeDefined();
		expect(matchV1!.skill.skillId).toBe(alphaSkillId);
		expect(matchV1!.activeVersion.version).toBe(1);
		expect(matchV1!.prerequisiteChange).toBeUndefined();
		expect(findMatchingApprovedSkill(betaSessionDir, betaDir, "Fix SQLITE_BUSY in worker store")).toBeUndefined();

		const appliedText = formatAppliedSkill(matchV1!.skill, matchV1!.activeVersion);
		expect(appliedText).toContain(`(v1)`);
		expect(appliedText).toContain(alphaSkillId);
		expect(appliedText).toContain("Enable WAL mode.");
		expect(appliedText).toContain(`/recall-source ${seeded.sessionId} ${seeded.turnId}`);

		// Verify prerequisites for v1, then propose an unapproved update with changed steps & prerequisites.
		const afterVerifyV1 = markSkillPrerequisitesVerified(alphaSessionDir, alphaDir, alphaSkillId, 1, () => {});
		expect(afterVerifyV1.skills[0]!.verifiedPrerequisites?.version).toBe(1);

		const v1Procedure = matchV1!.activeVersion.procedure;
		proposeSkillUpdate(
			alphaSessionDir,
			alphaDir,
			alphaSkillId,
			{
				...v1Procedure,
				prerequisites: [...v1Procedure.prerequisites, "SQLite >= 3.35"],
				steps: ["UNAPPROVED_V2_STEP"],
			},
			() => {},
		);

		// Unapproved update leaves reviewed v1 active without v2 prerequisite change or v2 steps.
		const stillV1 = findMatchingApprovedSkill(alphaSessionDir, alphaDir, "Fix SQLITE_BUSY in worker store");
		expect(stillV1?.activeVersion.version).toBe(1);
		expect(stillV1?.prerequisiteChange).toBeUndefined();
		expect(stillV1?.activeVersion.procedure.steps).not.toContain("UNAPPROVED_V2_STEP");

		// Approving v2 activates v2 and flags changed prerequisites until verified.
		approveSkillProposal(alphaSessionDir, alphaDir, alphaSkillId, () => {});
		const matchV2 = findMatchingApprovedSkill(alphaSessionDir, alphaDir, "Fix SQLITE_BUSY in worker store");
		expect(matchV2?.activeVersion.version).toBe(2);
		expect(matchV2?.prerequisiteChange).toEqual({
			previousPrerequisites: v1Procedure.prerequisites,
			currentPrerequisites: [...v1Procedure.prerequisites, "SQLite >= 3.35"],
		});

		// Lease failure blocks prerequisite verification writes.
		expect(() =>
			markSkillPrerequisitesVerified(alphaSessionDir, alphaDir, alphaSkillId, 2, () => {
				throw new Error("Lease lost");
			}),
		).toThrow(/Lease lost/);
		expect(
			findMatchingApprovedSkill(alphaSessionDir, alphaDir, "Fix SQLITE_BUSY in worker store")?.prerequisiteChange,
		).toBeDefined();

		markSkillPrerequisitesVerified(alphaSessionDir, alphaDir, alphaSkillId, 2, () => {});
		const verifiedV2 = findMatchingApprovedSkill(alphaSessionDir, alphaDir, "Fix SQLITE_BUSY in worker store");
		expect(verifiedV2?.activeVersion.version).toBe(2);
		expect(verifiedV2?.prerequisiteChange).toBeUndefined();

		// Declined beta draft never matches as a skill, while its independent verified L1 outcome remains available until explicitly forgotten.
		const betaStore = readProjectSkillStore(betaSessionDir, betaDir);
		const betaSkillId = betaStore.skills[0]!.skillId;
		const declinedBetaStore = declineSkillProposal(betaSessionDir, betaDir, betaSkillId, () => {});
		expect(findMatchingApprovedSkill(betaSessionDir, betaDir, "Fix SQLITE_BUSY in beta store")).toBeUndefined();
		expect(isOutcomeForgotten(declinedBetaStore, betaSeeded.sessionId, betaSeeded.turnId)).toBe(false);
		expect(
			(await findVerifiedOutcome(betaSessionDir, betaDir, "Fix SQLITE_BUSY in beta store", "fresh"))?.turnId,
		).toBe(betaSeeded.turnId);
		expect((await readVerifiedOutcome(betaSessionDir, betaDir, betaSeeded.sessionId, betaSeeded.turnId))?.text).toBe(
			"Beta lock retries.",
		);
	});

	it("drafts one inactive skill from a v2 text-only outcome without raw evidence and forgets cleanly", async () => {
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const turnId = session.appendMessage(userMsg("Fix ERR_V2_SKILL in worker"));
		session.appendCustomEntry(TURN_START_TYPE, {
			turnId,
			provider: "openai-completions",
			model: "fixture-model",
		});
		const answerId = session.appendMessage(assistantMsg("1. Set poolTimeoutMs=5000.\n2. Re-run worker tests."));
		const turnEndId = session.appendCustomEntry(TURN_END_TYPE, { turnId, status: "saved", answerId });
		const rawEvidence = "RAW_EVIDENCE_PRIVATE_EXCERPT: worker passed 12/12 in 140ms\n";
		const v2RecordId = session.appendCustomEntry(VERIFIED_OUTCOME_V2_TYPE, {
			projectId: projectId(alphaDir),
			sessionId: session.getSessionId(),
			turnId,
			answerId,
			turnEndId,
			text: "Set poolTimeoutMs=5000 and verified 12/12 worker tests pass.",
			source: {
				label: VERIFICATION_SOURCE_LABEL,
				text: rawEvidence,
				sha256: createHash("sha256").update(rawEvidence, "utf8").digest("hex"),
			},
		});
		const originalBytes = readFileSync(session.getSessionFile()!);

		const synced1 = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(synced1.addedDrafts).toBe(1);
		expect(synced1.store.skills).toHaveLength(1);
		const skill = synced1.store.skills[0]!;
		expect(skill.activeVersion).toBeUndefined();
		expect(skill.pendingProposal?.provenance.verificationRecordId).toBe(v2RecordId);
		expect(skill.pendingProposal?.provenance.sourceLabel).toBe(VERIFICATION_SOURCE_LABEL);

		const storeDisk = readFileSync(join(alphaSessionDir, SKILL_STORE_FILENAME), "utf8");
		expect(storeDisk).not.toContain("RAW_EVIDENCE_PRIVATE_EXCERPT");

		const synced2 = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(synced2.changed).toBe(false);
		expect(synced2.addedDrafts).toBe(0);

		await forgetOutcome(alphaSessionDir, alphaDir, session.getSessionId(), turnId, () => {});
		expect(await readVerifiedOutcome(alphaSessionDir, alphaDir, session.getSessionId(), turnId)).toBeUndefined();
		const syncedAfterForget = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(syncedAfterForget.addedDrafts).toBe(0);
		expect(readFileSync(session.getSessionFile()!)).toEqual(originalBytes);
	});
});

function proposeFailLease(sessionDir: string, cwd: string, skillId: string): void {
	declineSkillProposal(sessionDir, cwd, skillId, () => {
		throw new Error("Lease lost");
	});
}
