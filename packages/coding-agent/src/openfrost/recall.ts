import { isOutcomeForgotten, type ProjectSkillStore, readProjectSkillStore } from "./skills.ts";
import { type QueryToken, tokenizeCandidateText, tokenizeQuery } from "./tokenize.ts";
import {
	compareNewestFirst,
	readProjectVerifiedOutcomes,
	readVerifiedOutcomeByTurn,
	type VerifiedOutcome,
} from "./verified-outcomes.ts";

export { type QueryToken, tokenizeCandidateText, tokenizeQuery };

export type RecalledOutcome = {
	sessionId: string;
	turnId: string;
	answerId: string;
	text: string;
	source: { label: string; text: string; sha256: string };
};

export interface FindVerifiedOutcomeOptions {
	skillStore?: ProjectSkillStore;
	isExcluded?: (outcome: VerifiedOutcome) => boolean;
}

export interface ReadVerifiedOutcomeOptions {
	skillStore?: ProjectSkillStore;
}

interface ScoredCandidate {
	outcome: VerifiedOutcome;
	score: number;
	matchedCount: number;
}

/** Find one deterministic, relevant verified outcome from prior sessions in the canonical project. */
export async function findVerifiedOutcome(
	sessionDir: string,
	cwd: string,
	query: string,
	currentSessionId: string,
	options?: FindVerifiedOutcomeOptions,
): Promise<RecalledOutcome | undefined> {
	if (!sessionDir || !cwd || !query) return undefined;
	const queryTokens = tokenizeQuery(query);
	if (queryTokens.length === 0) return undefined;

	const skillStore = options?.skillStore ?? readProjectSkillStore(sessionDir, cwd);
	const outcomes = await readProjectVerifiedOutcomes(sessionDir, cwd, {
		excludeSessionId: currentSessionId,
	});
	let best: ScoredCandidate | undefined;

	for (const outcome of outcomes) {
		if (isOutcomeForgotten(skillStore, outcome.sessionId, outcome.turnId, outcome.verificationRecordId)) {
			continue;
		}
		if (options?.isExcluded?.(outcome)) continue;
		const scored = scoreOutcome(outcome, queryTokens);
		if (!scored) continue;
		if (!best || compareScoredCandidates(scored, best) < 0) {
			best = scored;
		}
	}

	return best ? toRecalledOutcome(best.outcome) : undefined;
}

/** Read one verified outcome and its validated source snapshot by session ID and turn ID. */
export async function readVerifiedOutcome(
	sessionDir: string,
	cwd: string,
	sessionId: string,
	turnId: string,
	options?: ReadVerifiedOutcomeOptions,
): Promise<RecalledOutcome | undefined> {
	const skillStore = options?.skillStore ?? readProjectSkillStore(sessionDir, cwd);
	const outcome = await readVerifiedOutcomeByTurn(sessionDir, cwd, sessionId, turnId);
	if (!outcome || isOutcomeForgotten(skillStore, outcome.sessionId, outcome.turnId, outcome.verificationRecordId)) {
		return undefined;
	}
	return toRecalledOutcome(outcome);
}

function toRecalledOutcome(outcome: VerifiedOutcome): RecalledOutcome {
	return {
		sessionId: outcome.sessionId,
		turnId: outcome.turnId,
		answerId: outcome.answerId,
		text: outcome.text,
		source: outcome.source,
	};
}

function scoreOutcome(outcome: VerifiedOutcome, queryTokens: QueryToken[]): ScoredCandidate | undefined {
	const outcomeTokens = tokenizeCandidateText(outcome.text);
	const sourceTokens = tokenizeCandidateText(`${outcome.source.label}\n${outcome.source.text}`);
	const turnTokens = tokenizeCandidateText(`${outcome.promptText}\n${outcome.answerText}`);

	let score = 0;
	let matchedCount = 0;
	let matchedIdentifier = false;

	for (const { token, isIdentifier } of queryTokens) {
		const inOutcome = outcomeTokens.has(token);
		const inSource = sourceTokens.has(token);
		const inTurn = turnTokens.has(token);
		if (!inOutcome && !inSource && !inTurn) continue;

		matchedCount++;
		if (isIdentifier) matchedIdentifier = true;

		const baseWeight = 1 + Math.min(token.length, 16) / 8 + (isIdentifier ? 2 : 0);
		const fieldBonus = (inOutcome ? 3 : 0) + (inSource ? 2 : 0) + (inTurn ? 1 : 0);
		score += baseWeight + fieldBonus;
	}

	if (matchedCount === 0) return undefined;
	if (queryTokens.length >= 2 && matchedCount < 2 && !matchedIdentifier && matchedCount / queryTokens.length < 0.5) {
		return undefined;
	}

	return { outcome, score, matchedCount };
}

function compareScoredCandidates(left: ScoredCandidate, right: ScoredCandidate): number {
	if (left.score !== right.score) return right.score - left.score;
	if (left.matchedCount !== right.matchedCount) return right.matchedCount - left.matchedCount;
	if (left.outcome.timestampMs !== right.outcome.timestampMs) {
		return right.outcome.timestampMs - left.outcome.timestampMs;
	}
	const sessionCmp = compareNewestFirst(left.outcome.sessionId, right.outcome.sessionId);
	if (sessionCmp !== 0) return sessionCmp;
	return compareNewestFirst(left.outcome.turnId, right.outcome.turnId);
}
