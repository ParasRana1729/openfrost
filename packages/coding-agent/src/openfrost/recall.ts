import { isOutcomeForgotten, readProjectSkillStore } from "./skills.ts";
import {
	compareNewestFirst,
	readProjectVerifiedOutcomes,
	readVerifiedOutcomeByTurn,
	type VerifiedOutcome,
} from "./verified-outcomes.ts";

const MAX_QUERY_CHARS = 4_096;
const MAX_QUERY_TOKENS = 48;
const MAX_INDEX_TEXT_CHARS = 32 * 1024;

const TOKEN_RE = /[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)*/gu;

const STOP_WORDS = new Set([
	"a",
	"about",
	"after",
	"all",
	"an",
	"and",
	"any",
	"are",
	"as",
	"at",
	"be",
	"been",
	"before",
	"being",
	"between",
	"both",
	"but",
	"by",
	"can",
	"could",
	"did",
	"do",
	"does",
	"during",
	"each",
	"few",
	"for",
	"from",
	"further",
	"had",
	"has",
	"have",
	"here",
	"how",
	"if",
	"in",
	"into",
	"is",
	"it",
	"its",
	"just",
	"may",
	"me",
	"might",
	"more",
	"most",
	"my",
	"no",
	"nor",
	"not",
	"of",
	"off",
	"on",
	"once",
	"only",
	"or",
	"other",
	"our",
	"out",
	"over",
	"own",
	"same",
	"should",
	"so",
	"some",
	"such",
	"than",
	"that",
	"the",
	"their",
	"then",
	"there",
	"these",
	"they",
	"this",
	"those",
	"through",
	"to",
	"too",
	"under",
	"until",
	"up",
	"very",
	"was",
	"we",
	"were",
	"what",
	"when",
	"where",
	"which",
	"while",
	"who",
	"why",
	"will",
	"with",
	"would",
	"you",
	"your",
]);

export type RecalledOutcome = {
	sessionId: string;
	turnId: string;
	answerId: string;
	text: string;
	source: { label: string; text: string; sha256: string };
};

interface QueryToken {
	token: string;
	isIdentifier: boolean;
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
): Promise<RecalledOutcome | undefined> {
	if (!sessionDir || !cwd || !query) return undefined;
	const queryTokens = tokenizeQuery(query);
	if (queryTokens.length === 0) return undefined;

	const skillStore = readProjectSkillStore(sessionDir, cwd);
	const outcomes = await readProjectVerifiedOutcomes(sessionDir, cwd, {
		excludeSessionId: currentSessionId,
	});
	let best: ScoredCandidate | undefined;

	for (const outcome of outcomes) {
		if (isOutcomeForgotten(skillStore, outcome.sessionId, outcome.turnId, outcome.verificationRecordId)) {
			continue;
		}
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
): Promise<RecalledOutcome | undefined> {
	const skillStore = readProjectSkillStore(sessionDir, cwd);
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

function tokenizeQuery(query: string): QueryToken[] {
	const byToken = new Map<string, QueryToken>();
	const bounded = query.slice(0, MAX_QUERY_CHARS);

	for (const match of bounded.matchAll(TOKEN_RE)) {
		const raw = match[0];
		const lower = raw.toLowerCase();
		if (lower.length < 2 || STOP_WORDS.has(lower)) continue;

		const isAllCaps = raw !== lower && raw === raw.toUpperCase() && /\p{L}/u.test(raw);
		const isIdentifier = isAllCaps || /[._0-9-]/.test(lower);
		const existing = byToken.get(lower);
		if (existing) {
			if (isIdentifier) existing.isIdentifier = true;
			continue;
		}
		byToken.set(lower, { token: lower, isIdentifier });
		if (byToken.size >= MAX_QUERY_TOKENS) break;
	}

	return [...byToken.values()];
}

function tokenizeCandidateText(text: string): Set<string> {
	const tokens = new Set<string>();
	const bounded = text.slice(0, MAX_INDEX_TEXT_CHARS);

	for (const match of bounded.matchAll(TOKEN_RE)) {
		const lower = match[0].toLowerCase();
		if (lower.length >= 2 && !STOP_WORDS.has(lower)) {
			tokens.add(lower);
		}
		if (/[._-]/.test(lower)) {
			for (const part of lower.split(/[._-]+/)) {
				if (part.length >= 2 && !STOP_WORDS.has(part)) {
					tokens.add(part);
				}
			}
		}
	}

	return tokens;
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
