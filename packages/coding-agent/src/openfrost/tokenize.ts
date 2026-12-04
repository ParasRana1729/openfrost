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

export interface QueryToken {
	token: string;
	isIdentifier: boolean;
}

/** Extract normalized search tokens and identifier flags from a user query. */
export function tokenizeQuery(query: string): QueryToken[] {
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

/** Extract normalized searchable tokens (including split identifier parts) from candidate text. */
export function tokenizeCandidateText(text: string): Set<string> {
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
