import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { findVerifiedOutcome, readVerifiedOutcome } from "../src/openfrost/recall.ts";
import {
	type AuthoredSkillDraftInput,
	applyAuthoredSkillDraft,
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
	type ProjectSkillStore,
	parseEditableProcedure,
	proposeSkillUpdate,
	readProjectSkillStore,
	redactCredentials,
	redactEvidenceText,
	revertSkillVersion,
	SKILL_STORE_FILENAME,
	sanitizeSkillProcedure,
	summarizeSkillsForReview,
	syncProjectSkills,
} from "../src/openfrost/skills.ts";
import { projectId } from "../src/openfrost/storage.ts";
import {
	inspectLatestTurnForVerification,
	MODEL_REVIEW_SOURCE_LABEL,
	readProjectVerifiedOutcomes,
	readVerifiedOutcomeByTurn,
	recordVerifiedOutcomeV2,
	TURN_END_TYPE,
	TURN_START_TYPE,
	VERIFICATION_SOURCE_LABEL,
	VERIFIED_OUTCOME_TYPE,
	VERIFIED_OUTCOME_V2_TYPE,
	type VerifiedOutcome,
	validateEvidenceText,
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
		expect(afterForgetOutcome.forgottenOutcomeKeys).not.toContain(secondOutcome.verificationRecordId);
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

	it("records model-review, user-report, and default v2 source labels without changing v2 data structure", async () => {
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const appendSavedTurn = (prompt: string, answer: string) => {
			const turnId = session.appendMessage(userMsg(prompt));
			session.appendCustomEntry(TURN_START_TYPE, {
				turnId,
				provider: "openai-completions",
				model: "fixture-model",
			});
			const answerId = session.appendMessage(assistantMsg(answer));
			session.appendCustomEntry(TURN_END_TYPE, { turnId, status: "saved", answerId });
			const eligibility = inspectLatestTurnForVerification(session, alphaDir);
			expect(eligibility.kind).toBe("eligible");
			if (eligibility.kind !== "eligible") throw new Error("Expected eligible turn");
			return eligibility.candidate;
		};

		const c1 = appendSavedTurn("Check model review origin", "Fixed with retry.");
		const r1 = recordVerifiedOutcomeV2({
			session,
			cwd: alphaDir,
			expected: c1,
			outcomeText: "Retried transient error and verified test pass.",
			evidenceText: "vitest: 4 passed (4)",
			evidenceOrigin: "model-review",
			assertLease: () => {},
			isStorageFailed: () => false,
			appendCustomEntry: (type, data) => session.appendCustomEntry(type, data),
		});
		expect(r1.kind).toBe("saved");
		if (r1.kind === "saved") {
			expect(Object.keys(r1.data).sort()).toEqual([
				"answerId",
				"projectId",
				"sessionId",
				"source",
				"text",
				"turnEndId",
				"turnId",
			]);
			expect(Object.keys(r1.data.source).sort()).toEqual(["label", "sha256", "text"]);
			expect(r1.data.source.label).toBe(MODEL_REVIEW_SOURCE_LABEL);
			const decoded = await readVerifiedOutcomeByTurn(alphaSessionDir, alphaDir, c1.sessionId, c1.turnId);
			expect(decoded?.source.label).toBe(MODEL_REVIEW_SOURCE_LABEL);
		}

		const c2 = appendSavedTurn("Check user report origin", "Updated lock config.");
		const r2 = recordVerifiedOutcomeV2({
			session,
			cwd: alphaDir,
			expected: c2,
			outcomeText: "Confirmed lock contention stopped.",
			evidenceText: "User reported clean run.",
			evidenceOrigin: "user-report",
			assertLease: () => {},
			isStorageFailed: () => false,
			appendCustomEntry: (type, data) => session.appendCustomEntry(type, data),
		});
		expect(r2.kind).toBe("saved");
		if (r2.kind === "saved") {
			expect(r2.data.source.label).toBe("User-reported verification evidence");
		}

		const c3 = appendSavedTurn("Check default pasted origin", "Pinned version.");
		const r3 = recordVerifiedOutcomeV2({
			session,
			cwd: alphaDir,
			expected: c3,
			outcomeText: "Verified clean install.",
			evidenceText: "npm ci exited 0",
			assertLease: () => {},
			isStorageFailed: () => false,
			appendCustomEntry: (type, data) => session.appendCustomEntry(type, data),
		});
		expect(r3.kind).toBe("saved");
		if (r3.kind === "saved") {
			expect(r3.data.source.label).toBe(VERIFICATION_SOURCE_LABEL);
		}
	});

	it("redacts credentials and evidence control characters while preserving tabs and newlines", () => {
		const raw = [
			"  https://alice:topsecret@repo.example.com/pkg.git  ",
			"HTTPS://bob:pw123@example.org/api",
			"Header: Bearer tok_abc.123-XYZ   Basic dXNlcjpwYXNz",
			"Authorization: Bearer super-secret-token",
			"sk-1234567890abcdef",
			"api_key=my_secret_123, password=\"hunter2\" token: 'tok999'",
		].join("\r\n");

		const redactedCreds = redactCredentials(raw);
		expect(redactedCreds).toContain("\r\n");
		expect(redactedCreds).toContain("  https://<redacted>@repo.example.com/pkg.git  ");
		expect(redactedCreds).toContain("https://<redacted>@example.org/api");
		expect(redactedCreds).toContain("Header: Bearer <redacted>   Basic <redacted>");
		expect(redactedCreds).not.toContain("super-secret-token");
		expect(redactedCreds).not.toContain("sk-1234567890abcdef");
		expect(redactedCreds).toContain("api_key=<redacted>");
		expect(redactedCreds).toContain('password="<redacted>"');
		expect(redactedCreds).toContain("token: '<redacted>'");

		const rawEvidence = "ok\tBearer secret-tok\r\n\tline2\x1b[31mred\x07\u200b\u202e\r";
		const cleanedEvidence = redactEvidenceText(rawEvidence);
		expect(cleanedEvidence).toBe("ok\tBearer <redacted>\n\tline2\\u{1b}[31mred\\u{7}\\u{200b}\\u{202e}\\u{d}");
		expect(cleanedEvidence).not.toContain("\r");
		expect(cleanedEvidence).not.toContain("secret-tok");
		expect(validateEvidenceText(cleanedEvidence).ok).toBe(true);

		const sanitizedProc = sanitizeSkillProcedure({
			title: "  Fix\twith Bearer secret-tok\x1b[0m  ",
			trigger: "",
			prerequisites: ["", "token=abc123"],
			steps: ["   ", ...Array.from({ length: 15 }, (_, idx) => `Step ${idx + 1} sk-abcdefghijklmnop`)],
			verification: "   ",
		});
		expect(sanitizedProc.title).toBe("Fix with Bearer <redacted>\\u{1b}[0m");
		expect(sanitizedProc.trigger).toBe(sanitizedProc.title);
		expect(sanitizedProc.prerequisites).toEqual(["token=<redacted>"]);
		expect(sanitizedProc.steps).toHaveLength(12);
		expect(sanitizedProc.steps[0]).toBe("Step 1 <redacted>");
		expect(sanitizedProc.verification).toBe("Confirm the verified outcome succeeds.");
	});

	it("redacts compound OAuth fields including snake_case, kebab-case, and camelCase", () => {
		const input = [
			"access_token=ya29.secret_access",
			'accessToken="ya29.camel_access"',
			"refresh_token: '1//refresh_secret'",
			"refreshToken=1//camel_refresh,",
			'{"client_secret":"cs_snake","clientSecret":"cs_camel"}',
			"client-secret=cs_kebab",
		].join("\n");

		expect(redactCredentials(input)).toBe(
			[
				"access_token=<redacted>",
				'accessToken="<redacted>"',
				"refresh_token: '<redacted>'",
				"refreshToken=<redacted>,",
				'{"client_secret":"<redacted>","clientSecret":"<redacted>"}',
				"client-secret=<redacted>",
			].join("\n"),
		);
	});

	it("summarizes approved, pending, and disabled skills for review while excluding forgotten and declined-only entries", () => {
		const pid = projectId(alphaDir);
		const baseProv = {
			projectId: pid,
			sessionId: "sess-1",
			turnId: "turn-1",
			answerId: "ans-1",
			verificationRecordId: "rec-1",
			sourceLabel: MODEL_REVIEW_SOURCE_LABEL,
			sourceSha256: "a".repeat(64),
			timestampMs: 1000,
		};
		const store: ProjectSkillStore = {
			version: 1,
			projectId: pid,
			forgottenOutcomeKeys: [],
			skills: [
				{
					skillId: "approved-with-pending-update",
					projectId: pid,
					originSessionId: "sess-1",
					originTurnId: "turn-1",
					activeVersion: 1,
					versions: [
						{
							version: 1,
							procedure: {
								title: "Approved\x1b title",
								trigger: "When Bearer sec123 fails",
								prerequisites: ["In workspace"],
								steps: ["Step\twith token=abc"],
								verification: "Check 1",
							},
							provenance: baseProv,
							sourceVerificationId: "rec-1",
							draftDigest: "b".repeat(64),
							status: "approved",
							createdAt: "2026-01-01T00:00:00.000Z",
							approvedAt: "2026-01-01T00:00:01.000Z",
						},
					],
					pendingProposal: {
						proposalId: "prop-2",
						baseVersion: 1,
						targetVersion: 2,
						procedure: {
							title: "Unapproved v2 title",
							trigger: "Unapproved v2 trigger",
							prerequisites: ["In workspace"],
							steps: ["Unapproved v2 step"],
							verification: "Check 2",
						},
						provenance: baseProv,
						sourceVerificationId: "rec-2",
						draftDigest: "c".repeat(64),
						createdAt: "2026-01-01T00:01:00.000Z",
					},
					declinedProposals: [],
				},
				{
					skillId: "pending-only",
					projectId: pid,
					originSessionId: "sess-1",
					originTurnId: "turn-2",
					versions: [],
					pendingProposal: {
						proposalId: "prop-pending",
						targetVersion: 1,
						procedure: {
							title: "Pending sk-12345678901234",
							trigger: "When pending\x07",
							prerequisites: ["In workspace"],
							steps: ["Run check\nnow"],
							verification: "Verify",
						},
						provenance: baseProv,
						sourceVerificationId: "rec-3",
						draftDigest: "d".repeat(64),
						createdAt: "2026-01-01T00:02:00.000Z",
					},
					declinedProposals: [],
				},
				{
					skillId: "disabled-skill",
					projectId: pid,
					originSessionId: "sess-1",
					originTurnId: "turn-3",
					versions: [
						{
							version: 1,
							procedure: {
								title: "Disabled title",
								trigger: "Disabled trigger",
								prerequisites: ["In workspace"],
								steps: ["Disabled step"],
								verification: "Verify disabled",
							},
							provenance: baseProv,
							sourceVerificationId: "rec-4",
							draftDigest: "e".repeat(64),
							status: "disabled",
							createdAt: "2026-01-01T00:03:00.000Z",
							approvedAt: "2026-01-01T00:03:01.000Z",
							disabledAt: "2026-01-01T00:04:00.000Z",
						},
					],
					declinedProposals: [],
				},
				{
					skillId: "declined-only",
					projectId: pid,
					originSessionId: "sess-1",
					originTurnId: "turn-4",
					versions: [],
					declinedProposals: [
						{
							proposalId: "prop-dec",
							procedure: {
								title: "Declined",
								trigger: "Declined",
								prerequisites: ["In workspace"],
								steps: ["Declined step"],
								verification: "Verify",
							},
							provenance: baseProv,
							sourceVerificationId: "rec-5",
							draftDigest: "f".repeat(64),
							declinedAt: "2026-01-01T00:05:00.000Z",
						},
					],
				},
				{
					skillId: "forgotten-skill",
					projectId: pid,
					originSessionId: "sess-1",
					originTurnId: "turn-5",
					versions: [],
					declinedProposals: [],
					forgotten: true,
					forgottenAt: "2026-01-01T00:06:00.000Z",
				},
			],
		};

		expect(summarizeSkillsForReview(store)).toEqual([
			{
				skillId: "approved-with-pending-update",
				status: "approved",
				title: "Approved\\u{1b} title",
				trigger: "When Bearer <redacted> fails",
				steps: ["Step with token=<redacted>"],
			},
			{
				skillId: "pending-only",
				status: "pending",
				title: "Pending <redacted>",
				trigger: "When pending\\u{7}",
				steps: ["Run check now"],
			},
			{
				skillId: "disabled-skill",
				status: "disabled",
				title: "Disabled title",
				trigger: "Disabled trigger",
				steps: ["Disabled step"],
			},
		]);
	});

	it("applies authored drafts directly with lease, forgotten, edit, active-match, and update-proposal guards", async () => {
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const t1 = session.appendMessage(userMsg("Fix port conflict"));
		session.appendCustomEntry(TURN_START_TYPE, { turnId: t1, provider: "p", model: "m" });
		const a1 = session.appendMessage(assistantMsg("Bind ephemeral port 0."));
		const e1 = session.appendCustomEntry(TURN_END_TYPE, { turnId: t1, status: "saved", answerId: a1 });
		const rec1 = session.appendCustomEntry(VERIFIED_OUTCOME_V2_TYPE, {
			projectId: projectId(alphaDir),
			sessionId: session.getSessionId(),
			turnId: t1,
			answerId: a1,
			turnEndId: e1,
			text: "Bound port 0 and ran tests.",
			source: {
				label: MODEL_REVIEW_SOURCE_LABEL,
				text: "10 passed",
				sha256: createHash("sha256").update("10 passed", "utf8").digest("hex"),
			},
		});
		const outcome1 = (await readVerifiedOutcomeByTurn(alphaSessionDir, alphaDir, session.getSessionId(), t1))!;

		// Lost lease rejects before touching store.
		expect(() =>
			applyAuthoredSkillDraft(
				alphaSessionDir,
				alphaDir,
				outcome1,
				{
					procedure: {
						title: "Use ephemeral port 0",
						trigger: "When EADDRINUSE occurs",
						prerequisites: ["Test harness supports random port"],
						steps: ["Listen on port 0 with Bearer secret-tok"],
						verification: "Test suite passes without EADDRINUSE",
					},
				},
				() => {
					throw new Error("Lease lost");
				},
			),
		).toThrow(/Lease lost/);

		// Creates sanitized pending draft under derived skillId.
		const afterCreate = applyAuthoredSkillDraft(
			alphaSessionDir,
			alphaDir,
			outcome1,
			{
				procedure: {
					title: "Use ephemeral port 0",
					trigger: "When EADDRINUSE occurs",
					prerequisites: ["Test harness supports random port"],
					steps: ["Listen on port 0 with Bearer secret-tok"],
					verification: "Test suite passes without EADDRINUSE",
				},
			},
			() => {},
		);
		expect(afterCreate.skills).toHaveLength(1);
		const skill1 = afterCreate.skills[0]!;
		expect(skill1.activeVersion).toBeUndefined();
		expect(skill1.pendingProposal?.provenance.verificationRecordId).toBe(rec1);
		expect(skill1.pendingProposal?.procedure.steps).toEqual(["Listen on port 0 with Bearer <redacted>"]);
		expect(readFileSync(join(alphaSessionDir, SKILL_STORE_FILENAME), "utf8")).not.toContain("secret-tok");

		// Re-applying same outcome is skipped (isAlreadyProcessed).
		const afterReapply = applyAuthoredSkillDraft(
			alphaSessionDir,
			alphaDir,
			outcome1,
			{
				procedure: {
					title: "Different title ignored",
					trigger: "Ignored",
					prerequisites: ["Ignored"],
					steps: ["Ignored"],
					verification: "Ignored",
				},
			},
			() => {},
		);
		expect(afterReapply.skills[0]!.pendingProposal?.proposalId).toBe(skill1.pendingProposal?.proposalId);

		// Approve v1, then propose an update from a second turn targeting skill1.skillId.
		approveSkillProposal(alphaSessionDir, alphaDir, skill1.skillId, () => {});

		const t2 = session.appendMessage(userMsg("Port conflict in IPv6 tests"));
		session.appendCustomEntry(TURN_START_TYPE, { turnId: t2, provider: "p", model: "m" });
		const a2 = session.appendMessage(assistantMsg("Bind 127.0.0.1:0 explicitly."));
		const e2 = session.appendCustomEntry(TURN_END_TYPE, { turnId: t2, status: "saved", answerId: a2 });
		const rec2 = session.appendCustomEntry(VERIFIED_OUTCOME_V2_TYPE, {
			projectId: projectId(alphaDir),
			sessionId: session.getSessionId(),
			turnId: t2,
			answerId: a2,
			turnEndId: e2,
			text: "Bound 127.0.0.1:0 and verified IPv6 suite.",
			source: {
				label: MODEL_REVIEW_SOURCE_LABEL,
				text: "12 passed",
				sha256: createHash("sha256").update("12 passed", "utf8").digest("hex"),
			},
		});
		const outcome2 = (await readVerifiedOutcomeByTurn(alphaSessionDir, alphaDir, session.getSessionId(), t2))!;

		// Matching active procedure skips without creating an empty update proposal even across turns.
		const afterMatchingActive = applyAuthoredSkillDraft(
			alphaSessionDir,
			alphaDir,
			outcome2,
			{
				targetSkillId: skill1.skillId,
				procedure: {
					title: "Use ephemeral port 0",
					trigger: "When EADDRINUSE occurs",
					prerequisites: ["Test harness supports random port"],
					steps: ["Listen on port 0 with Bearer secret-tok"],
					verification: "Test suite passes without EADDRINUSE",
				},
			},
			() => {},
		);
		expect(afterMatchingActive.skills[0]!.pendingProposal).toBeUndefined();

		// Different procedure creates pending v2 update while leaving v1 active until approved.
		const afterUpdate = applyAuthoredSkillDraft(
			alphaSessionDir,
			alphaDir,
			outcome2,
			{
				targetSkillId: skill1.skillId,
				procedure: {
					title: "Use ephemeral IPv4 loopback port 0",
					trigger: "When EADDRINUSE occurs",
					prerequisites: ["Test harness supports random port"],
					steps: ["Listen on 127.0.0.1:0"],
					verification: "Test suite passes on IPv4 and IPv6 hosts",
				},
			},
			() => {},
		);
		expect(afterUpdate.skills).toHaveLength(1);
		expect(afterUpdate.skills[0]!.activeVersion).toBe(1);
		expect(getActiveSkillVersion(afterUpdate.skills[0]!)?.procedure.steps).toEqual([
			"Listen on port 0 with Bearer <redacted>",
		]);
		expect(afterUpdate.skills[0]!.pendingProposal).toMatchObject({
			baseVersion: 1,
			targetVersion: 2,
			sourceVerificationId: rec2,
		});

		// Subsequent 3-arg sync recognizes outcome2 as already processed on skill1 (no duplicate skill).
		const syncAfterUpdate = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(syncAfterUpdate.changed).toBe(false);
		expect(syncAfterUpdate.store.skills).toHaveLength(1);

		approveSkillProposal(alphaSessionDir, alphaDir, skill1.skillId, () => {});
		expect(readProjectSkillStore(alphaSessionDir, alphaDir).skills[0]!.activeVersion).toBe(2);

		// Owner edit proposal (`edit:...`) is preserved when applyAuthoredSkillDraft targets the same skill.
		const afterManualEdit = proposeSkillUpdate(
			alphaSessionDir,
			alphaDir,
			skill1.skillId,
			{
				title: "Owner edited title",
				trigger: "When EADDRINUSE occurs",
				prerequisites: ["Test harness supports random port"],
				steps: ["Owner custom step"],
				verification: "Owner verification",
			},
			() => {},
		);
		const editProposalId = afterManualEdit.skills[0]!.pendingProposal?.proposalId;
		const outcomeEditBypass: VerifiedOutcome = {
			projectId: projectId(alphaDir),
			sessionId: session.getSessionId(),
			turnId: "turn-edit-guard",
			answerId: "ans-edit-guard",
			verificationRecordId: "rec-edit-guard",
			text: "Attempted overwrite",
			promptText: "Prompt",
			answerText: "Answer",
			source: {
				label: MODEL_REVIEW_SOURCE_LABEL,
				text: "ok",
				sha256: createHash("sha256").update("ok", "utf8").digest("hex"),
			},
			timestampMs: Date.now(),
		};
		const afterGuardedApply = applyAuthoredSkillDraft(
			alphaSessionDir,
			alphaDir,
			outcomeEditBypass,
			{
				targetSkillId: skill1.skillId,
				procedure: {
					title: "Should not clobber owner edit",
					trigger: "Never",
					prerequisites: ["None"],
					steps: ["Nope"],
					verification: "Nope",
				},
			},
			() => {},
		);
		expect(afterGuardedApply.skills[0]!.pendingProposal?.proposalId).toBe(editProposalId);
		expect(afterGuardedApply.skills[0]!.pendingProposal?.procedure.title).toBe("Owner edited title");

		// Forgotten outcome is skipped even if passed to applyAuthoredSkillDraft.
		const t3 = session.appendMessage(userMsg("Fix forgotten turn"));
		session.appendCustomEntry(TURN_START_TYPE, { turnId: t3, provider: "p", model: "m" });
		const a3 = session.appendMessage(assistantMsg("Applied fix 3."));
		const e3 = session.appendCustomEntry(TURN_END_TYPE, { turnId: t3, status: "saved", answerId: a3 });
		session.appendCustomEntry(VERIFIED_OUTCOME_V2_TYPE, {
			projectId: projectId(alphaDir),
			sessionId: session.getSessionId(),
			turnId: t3,
			answerId: a3,
			turnEndId: e3,
			text: "Fixed 3.",
			source: {
				label: MODEL_REVIEW_SOURCE_LABEL,
				text: "ok",
				sha256: createHash("sha256").update("ok", "utf8").digest("hex"),
			},
		});
		const outcome3 = (await readVerifiedOutcomeByTurn(alphaSessionDir, alphaDir, session.getSessionId(), t3))!;
		await forgetOutcome(alphaSessionDir, alphaDir, outcome3.sessionId, outcome3.turnId, () => {});

		const afterForgotten = applyAuthoredSkillDraft(
			alphaSessionDir,
			alphaDir,
			outcome3,
			{
				procedure: {
					title: "Should not revive",
					trigger: "Never",
					prerequisites: ["None"],
					steps: ["Nope"],
					verification: "Nope",
				},
			},
			() => {},
		);
		expect(afterForgotten.skills.filter((s) => !s.forgotten)).toHaveLength(1);

		// Forgotten targetSkillId falls back to derived skillId for a non-forgotten outcome.
		forgetSkill(alphaSessionDir, alphaDir, skill1.skillId, () => {});
		const syntheticOutcome: VerifiedOutcome = {
			projectId: projectId(alphaDir),
			sessionId: session.getSessionId(),
			turnId: "turn-fallback",
			answerId: "ans-fallback",
			verificationRecordId: "rec-fallback",
			text: "Fallback verified.",
			promptText: "Fallback prompt",
			answerText: "Fallback answer",
			source: {
				label: MODEL_REVIEW_SOURCE_LABEL,
				text: "ok",
				sha256: createHash("sha256").update("ok", "utf8").digest("hex"),
			},
			timestampMs: Date.now(),
		};
		const afterFallback = applyAuthoredSkillDraft(
			alphaSessionDir,
			alphaDir,
			syntheticOutcome,
			{
				targetSkillId: skill1.skillId,
				procedure: {
					title: "Fallback drafted skill",
					trigger: "When fallback occurs",
					prerequisites: ["In canonical project workspace"],
					steps: ["Apply fallback"],
					verification: "Verify fallback",
				},
			},
			() => {},
		);
		expect(afterFallback.skills.filter((s) => !s.forgotten)).toHaveLength(1);
		expect(afterFallback.skills.find((s) => !s.forgotten)?.pendingProposal?.procedure.title).toBe(
			"Fallback drafted skill",
		);
	});

	it("syncs authoredDrafts keyed by turn key or record id with targeted updates, decline handling, and idempotence", async () => {
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const addV2Outcome = (prompt: string, answer: string, outcomeText: string) => {
			const turnId = session.appendMessage(userMsg(prompt));
			session.appendCustomEntry(TURN_START_TYPE, { turnId, provider: "p", model: "m" });
			const answerId = session.appendMessage(assistantMsg(answer));
			const turnEndId = session.appendCustomEntry(TURN_END_TYPE, { turnId, status: "saved", answerId });
			const recordId = session.appendCustomEntry(VERIFIED_OUTCOME_V2_TYPE, {
				projectId: projectId(alphaDir),
				sessionId: session.getSessionId(),
				turnId,
				answerId,
				turnEndId,
				text: outcomeText,
				source: {
					label: MODEL_REVIEW_SOURCE_LABEL,
					text: "verified ok",
					sha256: createHash("sha256").update("verified ok", "utf8").digest("hex"),
				},
			});
			return { sessionId: session.getSessionId(), turnId, recordId };
		};

		const o1 = addV2Outcome("Prompt 1", "Raw answer 1", "Outcome 1");
		const o2 = addV2Outcome("Prompt 2", "Raw answer 2", "Outcome 2");
		const o3 = addV2Outcome("Prompt 3", "1. Fallback step.", "Outcome 3");

		const authoredDrafts = new Map<string, AuthoredSkillDraftInput>([
			[
				`${o1.sessionId}:${o1.turnId}`,
				{
					procedure: {
						title: "Authored skill one",
						trigger: "When prompt 1 happens",
						prerequisites: ["Repo checked out"],
						steps: ["Run authored step 1 with api_key=leak1"],
						verification: "Verify step 1",
					},
				},
			],
			[
				o2.recordId,
				{
					procedure: {
						title: "Authored skill two",
						trigger: "When prompt 2 happens",
						prerequisites: ["Repo checked out"],
						steps: ["Run authored step 2"],
						verification: "Verify step 2",
					},
				},
			],
		]);

		const firstSync = await syncProjectSkills(alphaSessionDir, alphaDir, () => {}, authoredDrafts);
		expect(firstSync.changed).toBe(true);
		expect(firstSync.addedDrafts).toBe(3);
		expect(firstSync.addedUpdates).toBe(0);

		const s1 = firstSync.store.skills.find((s) => s.originTurnId === o1.turnId)!;
		const s2 = firstSync.store.skills.find((s) => s.originTurnId === o2.turnId)!;
		const s3 = firstSync.store.skills.find((s) => s.originTurnId === o3.turnId)!;
		expect(s1.pendingProposal?.procedure.title).toBe("Authored skill one");
		expect(s1.pendingProposal?.procedure.steps).toEqual(["Run authored step 1 with api_key=<redacted>"]);
		expect(s2.pendingProposal?.procedure.title).toBe("Authored skill two");
		expect(s3.pendingProposal?.procedure.steps).toEqual(["Fallback step.", "Outcome 3"]);

		// Idempotence when resynced with same authoredDrafts and with 3 args.
		const repeatAuthored = await syncProjectSkills(alphaSessionDir, alphaDir, () => {}, authoredDrafts);
		expect(repeatAuthored.changed).toBe(false);
		expect(repeatAuthored.addedDrafts).toBe(0);
		expect(repeatAuthored.addedUpdates).toBe(0);
		const repeatPlain = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(repeatPlain.changed).toBe(false);

		// Approve s1, then add outcome o4 targeting s1; also verify pending skill update on s2 stays idempotent.
		approveSkillProposal(alphaSessionDir, alphaDir, s1.skillId, () => {});
		const o4 = addV2Outcome("Prompt 4", "Refined answer 1", "Refined outcome 1");
		const o5 = addV2Outcome("Prompt 5", "Refined answer 2", "Refined outcome 2");
		authoredDrafts.set(`${o4.sessionId}:${o4.turnId}`, {
			targetSkillId: s1.skillId,
			procedure: {
				title: "Authored skill one v2",
				trigger: "When prompt 1 or 4 happens",
				prerequisites: ["Repo checked out", "Node 20+"],
				steps: ["Run refined step 1"],
				verification: "Verify refined step 1",
			},
		});
		authoredDrafts.set(o5.recordId, {
			targetSkillId: s2.skillId,
			procedure: {
				title: "Authored skill two updated while pending",
				trigger: "When prompt 2 or 5 happens",
				prerequisites: ["Repo checked out"],
				steps: ["Run refined step 2"],
				verification: "Verify refined step 2",
			},
		});

		const updateSync = await syncProjectSkills(alphaSessionDir, alphaDir, () => {}, authoredDrafts);
		expect(updateSync.changed).toBe(true);
		expect(updateSync.addedUpdates).toBe(1);
		expect(updateSync.addedDrafts).toBe(1);
		expect(updateSync.store.skills).toHaveLength(3);

		const updatedS1 = updateSync.store.skills.find((s) => s.skillId === s1.skillId)!;
		expect(updatedS1.activeVersion).toBe(1);
		expect(updatedS1.pendingProposal?.baseVersion).toBe(1);
		expect(updatedS1.pendingProposal?.targetVersion).toBe(2);
		expect(updatedS1.pendingProposal?.procedure.title).toBe("Authored skill one v2");

		const updatedS2 = updateSync.store.skills.find((s) => s.skillId === s2.skillId)!;
		expect(updatedS2.pendingProposal?.procedure.title).toBe("Authored skill two updated while pending");

		// Reprocessing with authoredDrafts and with 3 args remains strictly idempotent.
		expect((await syncProjectSkills(alphaSessionDir, alphaDir, () => {}, authoredDrafts)).changed).toBe(false);
		const afterPlainResync = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(afterPlainResync.changed).toBe(false);
		expect(
			afterPlainResync.store.skills.find((s) => s.skillId === s2.skillId)?.pendingProposal?.procedure.title,
		).toBe("Authored skill two updated while pending");

		// Declining targeted update on s1 prevents revival on resync while preserving v1.
		declineSkillProposal(alphaSessionDir, alphaDir, s1.skillId, () => {});
		const afterDecline = await syncProjectSkills(alphaSessionDir, alphaDir, () => {}, authoredDrafts);
		expect(afterDecline.changed).toBe(false);
		const declinedS1 = afterDecline.store.skills.find((s) => s.skillId === s1.skillId)!;
		expect(declinedS1.activeVersion).toBe(1);
		expect(declinedS1.pendingProposal).toBeUndefined();

		// Forgotten outcome stays excluded even when matched in authoredDrafts.
		const o6 = addV2Outcome("Prompt 6", "Answer 6", "Outcome 6");
		authoredDrafts.set(`${o6.sessionId}:${o6.turnId}`, {
			procedure: {
				title: "Should stay forgotten",
				trigger: "Never",
				prerequisites: ["Repo checked out"],
				steps: ["Never step"],
				verification: "Never verify",
			},
		});
		await forgetOutcome(alphaSessionDir, alphaDir, o6.sessionId, o6.turnId, () => {});
		const afterForgetSync = await syncProjectSkills(alphaSessionDir, alphaDir, () => {}, authoredDrafts);
		expect(afterForgetSync.changed).toBe(false);
		expect(afterForgetSync.addedDrafts).toBe(0);
	});

	it("scopes dedupe and sync ordering to sessionId + verificationRecordId across sessions", async () => {
		const pid = projectId(alphaDir);
		const sharedRecId = "sharedrec1";
		const secondRecId = "sharedrec2";
		const src1 = makeSource("s1.log", "ERROR S1\n");
		const src2 = makeSource("s2.log", "ERROR S2\n");
		const writeJsonlSession = (filename: string, sessionId: string, lines: Record<string, unknown>[]) => {
			writeFileSync(
				join(alphaSessionDir, filename),
				`${[
					{ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: alphaDir },
					...lines,
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n")}\n`,
			);
		};

		// Session 1 (older filename) has two outcomes on the same turn: sharedRecId then sharedRec2 with identical timestampMs.
		writeJsonlSession("2026-01-01T00-00-00-000Z_sess-one.jsonl", "sess-one", [
			{
				type: "message",
				id: "t1",
				parentId: null,
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: "Fix issue one", timestamp: 1000 },
			},
			{
				type: "custom",
				customType: TURN_START_TYPE,
				id: "ts1",
				parentId: "t1",
				timestamp: "2026-01-01T00:00:02.000Z",
				data: { turnId: "t1", provider: "p", model: "m", source: src1 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "ts1",
				timestamp: "2026-01-01T00:00:03.000Z",
				message: { role: "assistant", content: [{ type: "text", text: "Apply fix 1." }], stopReason: "stop" },
			},
			{
				type: "custom",
				customType: TURN_END_TYPE,
				id: "te1",
				parentId: "a1",
				timestamp: "2026-01-01T00:00:04.000Z",
				data: { turnId: "t1", status: "saved", answerId: "a1" },
			},
			{
				type: "custom",
				customType: VERIFIED_OUTCOME_TYPE,
				id: sharedRecId,
				parentId: "te1",
				timestamp: "2026-01-01T00:00:05.000Z",
				data: {
					projectId: pid,
					sessionId: "sess-one",
					turnId: "t1",
					answerId: "a1",
					sourceSha256: src1.sha256,
					text: "Older outcome in sess-one.",
				},
			},
			{
				type: "custom",
				customType: VERIFIED_OUTCOME_TYPE,
				id: secondRecId,
				parentId: sharedRecId,
				timestamp: "2026-01-01T00:00:05.000Z",
				data: {
					projectId: pid,
					sessionId: "sess-one",
					turnId: "t1",
					answerId: "a1",
					sourceSha256: src1.sha256,
					text: "Newer outcome in sess-one.",
				},
			},
		]);

		// Sync sess-one first so its skill has pendingProposal at sharedRec2.
		const initial = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(initial.store.skills).toHaveLength(1);
		expect(initial.store.skills[0]!.pendingProposal?.provenance.verificationRecordId).toBe(secondRecId);

		// Session 2 (newer filename, scanned earlier at index 0) reuses the exact same entry IDs sharedRec2 and sharedRec1.
		writeJsonlSession("2026-01-02T00-00-00-000Z_sess-two.jsonl", "sess-two", [
			{
				type: "message",
				id: "t2",
				parentId: null,
				timestamp: "2026-01-02T00:00:01.000Z",
				message: { role: "user", content: "Fix issue two", timestamp: 2000 },
			},
			{
				type: "custom",
				customType: TURN_START_TYPE,
				id: "ts2",
				parentId: "t2",
				timestamp: "2026-01-02T00:00:02.000Z",
				data: { turnId: "t2", provider: "p", model: "m", source: src2 },
			},
			{
				type: "message",
				id: "a2",
				parentId: "ts2",
				timestamp: "2026-01-02T00:00:03.000Z",
				message: { role: "assistant", content: [{ type: "text", text: "Apply fix 2." }], stopReason: "stop" },
			},
			{
				type: "custom",
				customType: TURN_END_TYPE,
				id: "te2",
				parentId: "a2",
				timestamp: "2026-01-02T00:00:04.000Z",
				data: { turnId: "t2", status: "saved", answerId: "a2" },
			},
			{
				type: "custom",
				customType: VERIFIED_OUTCOME_V2_TYPE,
				id: secondRecId,
				parentId: "te2",
				timestamp: "2026-01-02T00:00:05.000Z",
				data: {
					projectId: pid,
					sessionId: "sess-two",
					turnId: "t2",
					answerId: "a2",
					turnEndId: "te2",
					text: "Independent outcome in sess-two.",
					source: {
						label: MODEL_REVIEW_SOURCE_LABEL,
						text: "sess-two passed",
						sha256: createHash("sha256").update("sess-two passed", "utf8").digest("hex"),
					},
				},
			},
		]);

		// sess-two must not be deduped against sess-one's sharedRec2, and sess-one must not regress to sharedRec1.
		const syncedBoth = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(syncedBoth.addedDrafts).toBe(1);
		expect(syncedBoth.store.skills).toHaveLength(2);
		const skillOne = syncedBoth.store.skills.find((s) => s.originSessionId === "sess-one")!;
		const skillTwo = syncedBoth.store.skills.find((s) => s.originSessionId === "sess-two")!;
		expect(skillOne.pendingProposal?.provenance.verificationRecordId).toBe(secondRecId);
		expect(skillOne.pendingProposal?.procedure.steps).toContain("Newer outcome in sess-one.");
		expect(skillTwo.pendingProposal?.provenance.verificationRecordId).toBe(secondRecId);
		expect(skillTwo.pendingProposal?.procedure.steps).toContain("Independent outcome in sess-two.");

		const resync = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(resync.changed).toBe(false);
	});

	it("preserves unrelated outcome provenance and does not forget unrelated outcomes when forgetting a skill origin outcome", async () => {
		const session = SessionManager.create(alphaDir, alphaSessionDir);
		const addV2 = (prompt: string, answer: string, text: string) => {
			const turnId = session.appendMessage(userMsg(prompt));
			session.appendCustomEntry(TURN_START_TYPE, { turnId, provider: "p", model: "m" });
			const answerId = session.appendMessage(assistantMsg(answer));
			const turnEndId = session.appendCustomEntry(TURN_END_TYPE, { turnId, status: "saved", answerId });
			const verificationRecordId = session.appendCustomEntry(VERIFIED_OUTCOME_V2_TYPE, {
				projectId: projectId(alphaDir),
				sessionId: session.getSessionId(),
				turnId,
				answerId,
				turnEndId,
				text,
				source: {
					label: MODEL_REVIEW_SOURCE_LABEL,
					text: `${text} evidence`,
					sha256: createHash("sha256").update(`${text} evidence`, "utf8").digest("hex"),
				},
			});
			return { sessionId: session.getSessionId(), turnId, verificationRecordId };
		};

		const origin = addV2("Origin prompt", "Origin answer", "Origin outcome");
		const update = addV2("Followup prompt", "Followup answer", "Followup outcome");
		const originOutcome = (await readVerifiedOutcomeByTurn(
			alphaSessionDir,
			alphaDir,
			origin.sessionId,
			origin.turnId,
		))!;
		const updateOutcome = (await readVerifiedOutcomeByTurn(
			alphaSessionDir,
			alphaDir,
			update.sessionId,
			update.turnId,
		))!;

		const created = applyAuthoredSkillDraft(
			alphaSessionDir,
			alphaDir,
			originOutcome,
			{
				procedure: {
					title: "Shared skill v1",
					trigger: "When shared bug occurs",
					prerequisites: ["In workspace"],
					steps: ["Origin step"],
					verification: "Origin check",
				},
			},
			() => {},
		);
		const skillId = created.skills[0]!.skillId;
		approveSkillProposal(alphaSessionDir, alphaDir, skillId, () => {});

		// Target an authored update from a second outcome onto the same skill, and keep it as v2 approved.
		applyAuthoredSkillDraft(
			alphaSessionDir,
			alphaDir,
			updateOutcome,
			{
				targetSkillId: skillId,
				procedure: {
					title: "Shared skill v2",
					trigger: "When shared bug occurs",
					prerequisites: ["In workspace", "Updated prereq"],
					steps: ["Followup step"],
					verification: "Followup check",
				},
			},
			() => {},
		);
		approveSkillProposal(alphaSessionDir, alphaDir, skillId, () => {});

		// Forget the origin outcome: origin v1 and origin keys are forgotten, while update v2 and its provenance remain intact.
		const afterForgetOrigin = await forgetOutcome(
			alphaSessionDir,
			alphaDir,
			origin.sessionId,
			origin.turnId,
			() => {},
		);
		const updatedSkill = afterForgetOrigin.skills.find((s) => s.skillId === skillId)!;
		expect(updatedSkill.forgotten).toBeUndefined();
		expect(updatedSkill.activeVersion).toBe(2);
		expect(updatedSkill.versions).toHaveLength(1);
		expect(updatedSkill.versions[0]!.provenance).toMatchObject({
			sessionId: update.sessionId,
			turnId: update.turnId,
			verificationRecordId: update.verificationRecordId,
		});
		expect(isOutcomeForgotten(afterForgetOrigin, origin.sessionId, origin.turnId, origin.verificationRecordId)).toBe(
			true,
		);
		expect(isOutcomeForgotten(afterForgetOrigin, update.sessionId, update.turnId, update.verificationRecordId)).toBe(
			false,
		);
		expect(afterForgetOrigin.forgottenOutcomeKeys).not.toContain(update.verificationRecordId);
		expect(await readVerifiedOutcome(alphaSessionDir, alphaDir, origin.sessionId, origin.turnId)).toBeUndefined();
		expect((await readVerifiedOutcome(alphaSessionDir, alphaDir, update.sessionId, update.turnId))?.text).toBe(
			"Followup outcome",
		);
		expect(findMatchingApprovedSkill(alphaSessionDir, alphaDir, "shared bug")?.activeVersion.version).toBe(2);

		// Re-syncing does not revive origin or duplicate update.
		const afterResync = await syncProjectSkills(alphaSessionDir, alphaDir, () => {});
		expect(afterResync.changed).toBe(false);
		expect(afterResync.store.skills).toHaveLength(1);

		// Also verify forgetting origin when the unrelated outcome is in pendingProposal clears baseVersion cleanly.
		const originPending = addV2("Pending origin", "Answer A", "Origin pending outcome");
		const updatePending = addV2("Pending update", "Answer B", "Update pending outcome");
		const originPendingOutcome = (await readVerifiedOutcomeByTurn(
			alphaSessionDir,
			alphaDir,
			originPending.sessionId,
			originPending.turnId,
		))!;
		const updatePendingOutcome = (await readVerifiedOutcomeByTurn(
			alphaSessionDir,
			alphaDir,
			updatePending.sessionId,
			updatePending.turnId,
		))!;
		const pendingBaseStore = applyAuthoredSkillDraft(
			alphaSessionDir,
			alphaDir,
			originPendingOutcome,
			{
				procedure: {
					title: "Pending base v1",
					trigger: "When pending base occurs",
					prerequisites: ["In workspace"],
					steps: ["Pending base step"],
					verification: "Pending base check",
				},
			},
			() => {},
		);
		const pendingSkillId = pendingBaseStore.skills.find((s) => s.originTurnId === originPending.turnId)!.skillId;
		approveSkillProposal(alphaSessionDir, alphaDir, pendingSkillId, () => {});
		applyAuthoredSkillDraft(
			alphaSessionDir,
			alphaDir,
			updatePendingOutcome,
			{
				targetSkillId: pendingSkillId,
				procedure: {
					title: "Pending update v2",
					trigger: "When pending update occurs",
					prerequisites: ["In workspace"],
					steps: ["Pending update step"],
					verification: "Pending update check",
				},
			},
			() => {},
		);
		const afterForgetPendingOrigin = await forgetOutcome(
			alphaSessionDir,
			alphaDir,
			originPending.sessionId,
			originPending.turnId,
			() => {},
		);
		const keptPendingSkill = afterForgetPendingOrigin.skills.find((s) => s.skillId === pendingSkillId)!;
		expect(keptPendingSkill.forgotten).toBeUndefined();
		expect(keptPendingSkill.activeVersion).toBeUndefined();
		expect(keptPendingSkill.versions).toEqual([]);
		expect(keptPendingSkill.pendingProposal?.baseVersion).toBeUndefined();
		expect(keptPendingSkill.pendingProposal?.provenance.verificationRecordId).toBe(
			updatePending.verificationRecordId,
		);
		expect(
			isOutcomeForgotten(
				afterForgetPendingOrigin,
				updatePending.sessionId,
				updatePending.turnId,
				updatePending.verificationRecordId,
			),
		).toBe(false);
	});

	it("recovers approved and unmarked pending authored drafts by exact session+turn outside bounded general discovery", async () => {
		// Create an older session file that will sit outside the 256-file general discovery window.
		const oldSession = SessionManager.create(alphaDir, alphaSessionDir);
		const oldFile = oldSession.getSessionFile()!;
		const addSavedTurn = (prompt: string, answer: string, outcomeText: string, approvedSkillProposalId?: string) => {
			const turnId = oldSession.appendMessage(userMsg(prompt));
			oldSession.appendCustomEntry(TURN_START_TYPE, { turnId, provider: "p", model: "m" });
			const answerId = oldSession.appendMessage(assistantMsg(answer));
			oldSession.appendCustomEntry(TURN_END_TYPE, { turnId, status: "saved", answerId });
			const eligibility = inspectLatestTurnForVerification(oldSession, alphaDir);
			if (eligibility.kind !== "eligible") throw new Error("Expected eligible turn");
			const saved = recordVerifiedOutcomeV2({
				session: oldSession,
				cwd: alphaDir,
				expected: eligibility.candidate,
				outcomeText,
				evidenceText: "ok",
				evidenceOrigin: "model-review",
				approvedSkillProposalId,
				assertLease: () => {},
				isStorageFailed: () => false,
				appendCustomEntry: (type, data) => oldSession.appendCustomEntry(type, data),
			});
			if (saved.kind !== "saved") throw new Error("Expected saved outcome");
			return { sessionId: oldSession.getSessionId(), turnId };
		};

		const approvedRef = addSavedTurn(
			"Old approved prompt",
			"Old approved answer",
			"Old approved outcome",
			"prop-approved",
		);
		const unmarkedPendingRef = addSavedTurn(
			"Old unmarked pending prompt",
			"Old unmarked pending answer",
			"Old unmarked pending outcome",
			"prop-unmarked-pending",
		);
		const mismatchedRef = addSavedTurn(
			"Old mismatched prompt",
			"Old mismatched answer",
			"Old mismatched outcome",
			"prop-different",
		);
		const plainUnmarkedRef = addSavedTurn("Old plain prompt", "Old plain answer", "Old plain outcome");

		// Rename the old session file to an older timestamp and add 260 newer sessions so general discovery excludes it.
		const agedFile = join(alphaSessionDir, `2020-01-01T00-00-00-000Z_${oldSession.getSessionId()}.jsonl`);
		writeFileSync(agedFile, readFileSync(oldFile));
		rmSync(oldFile);
		for (let i = 0; i < 260; i++) {
			const fillerId = `filler-${String(i).padStart(3, "0")}`;
			const fillerName = `2026-06-01T00-00-${String(Math.floor(i / 60)).padStart(2, "0")}-${String(i % 60).padStart(2, "0")}-000Z_${fillerId}.jsonl`;
			writeFileSync(
				join(alphaSessionDir, fillerName),
				`${JSON.stringify({
					type: "session",
					version: 3,
					id: fillerId,
					timestamp: "2026-06-01T00:00:00.000Z",
					cwd: alphaDir,
				})}\n`,
			);
		}

		// Confirm bounded general discovery cannot see oldSession.
		const generalDiscovered = await readProjectVerifiedOutcomes(alphaSessionDir, alphaDir);
		expect(generalDiscovered.some((o) => o.sessionId === oldSession.getSessionId())).toBe(false);

		const authoredDrafts = new Map<string, AuthoredSkillDraftInput>([
			[
				"prop-approved",
				{
					procedure: {
						title: "Recovered approved draft",
						trigger: "When old approved issue happens",
						prerequisites: ["Repo checked out"],
						steps: ["Run recovered approved step"],
						verification: "Verify approved step",
					},
				},
			],
			[
				"prop-unmarked-pending",
				{
					procedure: {
						title: "Recovered unmarked pending draft",
						trigger: "When old unmarked pending issue happens",
						prerequisites: ["Repo checked out"],
						steps: ["Run unmarked pending step"],
						verification: "Verify unmarked pending step",
					},
				},
			],
			[
				"prop-unapproved",
				{
					procedure: {
						title: "Unapproved proposal must not apply",
						trigger: "Never",
						prerequisites: ["Repo checked out"],
						steps: ["Never step"],
						verification: "Never verify",
					},
				},
			],
		]);

		const synced = await syncProjectSkills(alphaSessionDir, alphaDir, () => {}, authoredDrafts, [
			approvedRef,
			unmarkedPendingRef,
			mismatchedRef,
			plainUnmarkedRef,
			approvedRef, // duplicate ref should not double-apply
		]);

		expect(synced.changed).toBe(true);
		expect(synced.resolvedAuthoredProposalIds.sort()).toEqual(["prop-approved", "prop-unmarked-pending"]);

		const recoveredApproved = synced.store.skills.find((s) => s.originTurnId === approvedRef.turnId);
		const recoveredUnmarked = synced.store.skills.find((s) => s.originTurnId === unmarkedPendingRef.turnId);
		const mismatchedSkill = synced.store.skills.find((s) => s.originTurnId === mismatchedRef.turnId);
		const plainSkill = synced.store.skills.find((s) => s.originTurnId === plainUnmarkedRef.turnId);

		expect(recoveredApproved?.pendingProposal?.procedure.title).toBe("Recovered approved draft");
		expect(recoveredUnmarked?.pendingProposal?.procedure.title).toBe("Recovered unmarked pending draft");
		// Mismatched approvedSkillProposalId is skipped cleanly (neither unapproved draft nor generic fallback applied).
		expect(mismatchedSkill).toBeUndefined();
		// Unmarked outcome without approvedSkillProposalId never claims prop-unapproved.
		expect(plainSkill?.pendingProposal?.procedure.title).not.toBe("Unapproved proposal must not apply");

		// Re-syncing remains idempotent while still reporting already-applied proposal IDs for pending cleanup.
		const resync = await syncProjectSkills(alphaSessionDir, alphaDir, () => {}, authoredDrafts, [
			approvedRef,
			unmarkedPendingRef,
		]);
		expect(resync.changed).toBe(false);
		expect(resync.addedDrafts).toBe(0);
		expect(resync.resolvedAuthoredProposalIds.sort()).toEqual(["prop-approved", "prop-unmarked-pending"]);
	});
});

function proposeFailLease(sessionDir: string, cwd: string, skillId: string): void {
	declineSkillProposal(sessionDir, cwd, skillId, () => {
		throw new Error("Lease lost");
	});
}
