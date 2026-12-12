// Evaluate the packaged /jobs task manager through the installed terminal and loopback provider.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import {
	quit,
	requestText,
	send,
	startProvider,
	until,
	watch,
	withScenario,
	writeSseChunk,
} from "./openfrost-preview-smoke.mjs";

const SCENARIOS = ["priority", "detach", "controls", "consent-layout"];
const USAGE = `Usage: node scripts/openfrost-preview-jobs.mjs <installed-openfrost-bundle-js> <node-pty-module-dir> [--scenario <${SCENARIOS.join("|")}|all>] [--json <report-path>]`;
const SECRET = "fixture-secret-never-in-transcript";
const AMBIENT_MARKER = "AMBIENT_CONTENT_MUST_BE_ABSENT";
const UNSELECTED_MARKER = "UNSELECTED_FILE_CONTENT_MUST_BE_ABSENT";
const RUBRIC_CRITERIA = [
	"RUBRIC_CRITERION_CLARITY",
	"RUBRIC_CRITERION_EVIDENCE",
	"RUBRIC_CRITERION_NEXT_STEPS",
];
const REPORT_PATHS = ["reports/report-1.md", "reports/report-2.md", "reports/report-3.md"];
const REPORT_MARKERS = ["REPORT_1_MARKER_ALPHA", "REPORT_2_MARKER_BETA", "REPORT_3_MARKER_GAMMA"];
const DEADLINE_MARKER = "DEADLINE_TOMORROW_MARKER";
const REVIEW_INSTRUCTION = "Give each author feedback against this rubric.";
const QUESTION_TEXT = "What's due tomorrow?";
const FIXED_TIME_ZONE = "UTC";
const FIXED_TODAY = "2026-12-07";
const FIXED_TOMORROW = "2026-12-08";
const FIXED_EPOCH_MS = Date.parse(`${FIXED_TODAY}T12:00:00.000Z`);
const STATIC_MENU_ITEMS = new Set(["Review reports", "Ask with priority", "Ask in queue", "Refresh", "Close"]);
const UUID_PATTERN = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

export function parseCli(argv) {
	const parsed = parseArgs({
		args: argv,
		options: {
			help: { type: "boolean", short: "h" },
			scenario: { type: "string", multiple: true },
			json: { type: "string" },
		},
		allowPositionals: true,
	});
	if (parsed.values.help) {
		console.log(USAGE);
		process.exit(0);
	}
	const [entry, ptyModule, extra] = parsed.positionals;
	if (!entry || !ptyModule || extra) {
		throw new Error(`Pass the installed JS entry and the path to a node-pty installation.\n${USAGE}`);
	}
	const selected = new Set();
	if (!parsed.values.scenario?.length) {
		for (const name of SCENARIOS) selected.add(name);
	} else {
		for (const raw of parsed.values.scenario) {
			const parts = raw.split(",").map((part) => part.trim());
			if (parts.some((part) => !part)) {
				throw new Error(`Invalid --scenario value ${JSON.stringify(raw)}.\n${USAGE}`);
			}
			for (const part of parts) {
				if (part === "all") {
					for (const name of SCENARIOS) selected.add(name);
				} else if (SCENARIOS.includes(part)) {
					selected.add(part);
				} else {
					throw new Error(`Unknown scenario ${JSON.stringify(part)}. Expected ${SCENARIOS.join(", ")}, or all.\n${USAGE}`);
				}
			}
		}
	}
	return {
		entry,
		ptyModule,
		jsonPath: parsed.values.json,
		scenarios: SCENARIOS.filter((name) => selected.has(name)),
	};
}

function formatDateInTimeZone(date, timeZone) {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(date);
}

function addDays(date, days) {
	return new Date(date.getTime() + days * 86_400_000);
}

function createDatePreloadEnv(root, { timeZone = FIXED_TIME_ZONE, fixedEpochMs = FIXED_EPOCH_MS } = {}) {
	const preloadPath = join(root, "date-preload.mjs");
	writeFileSync(
		preloadPath,
		[
			"const offsetMs = Number(process.env.OPENFROST_TEST_OFFSET_MS);",
			"if (Number.isFinite(offsetMs)) {",
			"\tconst RealDate = Date;",
			"\tconst shiftedNow = () => RealDate.now() + offsetMs;",
			"\tfunction FixedDate(...args) {",
			"\t\tif (!(this instanceof FixedDate)) return new RealDate(shiftedNow()).toString();",
			"\t\treturn args.length === 0 ? new RealDate(shiftedNow()) : new RealDate(...args);",
			"\t}",
			"\tFixedDate.now = shiftedNow;",
			"\tFixedDate.parse = RealDate.parse;",
			"\tFixedDate.UTC = RealDate.UTC;",
			"\tObject.setPrototypeOf(FixedDate, RealDate);",
			"\tFixedDate.prototype = RealDate.prototype;",
			"\tglobalThis.Date = FixedDate;",
			"}",
			"",
		].join("\n"),
	);
	const offsetMs = fixedEpochMs - Date.now();
	return {
		TZ: timeZone,
		NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
		OPENFROST_TEST_OFFSET_MS: String(offsetMs),
	};
}

/**
 * Strip VT sequences while turning cursor-addressed alt-screen row jumps into newlines.
 */
export function cleanTerminalLines(raw) {
	const withBreaks = raw
		.replace(/\x1b\[(?:\d+(?:;\d+)?)?H(?:\x1b\[\d*K)?/g, "\n")
		.replace(/\x1b\[\d*[AB](?:\r?\x1b\[\d*K)?/g, "\n")
		.replace(/\x1b\[\d*G(?:\x1b\[\d*K)?/g, "\n")
		.replace(/\r\x1b\[\d*K/g, "\n")
		.replace(/\r(?!\n)/g, "\n");
	return stripVTControlCharacters(withBreaks);
}

function latestHighlightedOption(rawSlice) {
	const clean = cleanTerminalLines(rawSlice);
	const matches = [...clean.matchAll(/^[ \t]*→[ \t]*([^\r\n]+)$/gm)];
	return matches.at(-1)?.[1]?.trim() ?? "";
}

function matchesOption(option, matcher) {
	if (!option) return false;
	if (typeof matcher === "string") return option.includes(matcher);
	if (matcher instanceof RegExp) return matcher.test(option);
	return matcher(option);
}

function createGate() {
	let resolveGate;
	let released = false;
	const promise = new Promise((resolve) => {
		resolveGate = resolve;
	});
	return {
		promise,
		release: () => {
			if (released) return;
			released = true;
			resolveGate();
		},
	};
}

function parseMenuOptions(cleanText) {
	const options = [];
	for (const line of cleanText.split(/\r?\n/)) {
		const match = /^[ \t]*(?:→| {2,})[ \t]*(\S[^\r\n]*)$/.exec(line);
		if (!match) continue;
		const text = match[1].trim();
		if (!text || text.startsWith("↑↓") || text.startsWith("(") || /^[─━═-]+$/.test(text)) continue;
		options.push(text);
	}
	return options;
}

function findJobLabels(cleanText) {
	const seen = new Set();
	const labels = [];
	for (const option of parseMenuOptions(cleanText)) {
		if (STATIC_MENU_ITEMS.has(option) || seen.has(option) || !UUID_PATTERN.test(option)) continue;
		seen.add(option);
		labels.push(option);
	}
	return labels;
}

function classifyJobRequest(body, { expectedFiles, todayStr, timeZone }) {
	assert.equal(body.tools?.length ?? 0, 0, "Job model request must grant zero tools");

	const allTexts = requestText(body).join("\n");
	assert(!allTexts.includes(SECRET), "Provider API key must never appear in request");
	assert(!allTexts.includes(AMBIENT_MARKER), "Ambient project file content must be absent");
	assert(!allTexts.includes(UNSELECTED_MARKER), "Unselected project file content must be absent");

	const userMessage = body.messages?.findLast((message) => message.role === "user");
	assert(userMessage, "Job model request missing user message");
	const userText =
		typeof userMessage.content === "string"
			? userMessage.content
			: (userMessage.content ?? []).map((part) => part.text ?? "").join("");

	let payload;
	try {
		payload = JSON.parse(userText);
	} catch (error) {
		throw new Error(`Expected JSON user message payload, got ${JSON.stringify(userText.slice(0, 300))}`, {
			cause: error,
		});
	}

	if (payload && typeof payload === "object" && "rubric" in payload && "report" in payload) {
		assert.equal(payload.instruction, REVIEW_INSTRUCTION, "Review request instruction mismatch");
		assert.equal(payload.rubric?.path, "rubric.md", "Review request rubric path mismatch");
		assert.equal(payload.rubric?.text, expectedFiles["rubric.md"], "Review request rubric text mismatch");
		assert.equal(
			Buffer.byteLength(payload.rubric.text, "utf8"),
			Buffer.byteLength(expectedFiles["rubric.md"], "utf8"),
			"Review request rubric byte length mismatch",
		);

		const reportIdx = REPORT_PATHS.indexOf(payload.report?.path);
		assert(reportIdx >= 0, `Unexpected review report path: ${JSON.stringify(payload.report?.path)}`);
		const expectedReportText = expectedFiles[payload.report.path];
		assert.equal(payload.report.text, expectedReportText, `Report ${reportIdx + 1} text mismatch`);
		assert.equal(
			Buffer.byteLength(payload.report.text, "utf8"),
			Buffer.byteLength(expectedReportText, "utf8"),
			`Report ${reportIdx + 1} byte length mismatch`,
		);
		for (let other = 0; other < REPORT_MARKERS.length; other++) {
			if (other !== reportIdx) {
				assert(!allTexts.includes(REPORT_MARKERS[other]), `Report ${reportIdx + 1} leaked ${REPORT_MARKERS[other]}`);
			}
		}
		assert(!allTexts.includes(DEADLINE_MARKER), `Report ${reportIdx + 1} leaked schedule content`);
		return { kind: `report-${reportIdx + 1}`, reportIndex: reportIdx + 1, payload };
	}

	if (payload && typeof payload === "object" && "schedule" in payload && "question" in payload) {
		assert.equal(payload.question, QUESTION_TEXT, "Question text mismatch");
		assert.equal(payload.localDate, todayStr, "Question localDate mismatch");
		assert.equal(payload.timeZone, timeZone, "Question timeZone mismatch");
		assert(
			typeof payload.submittedAt === "string" && Number.isFinite(Date.parse(payload.submittedAt)),
			`Question submittedAt invalid: ${JSON.stringify(payload.submittedAt)}`,
		);
		assert.equal(payload.schedule?.path, "schedule.md", "Question schedule path mismatch");
		assert.equal(payload.schedule?.text, expectedFiles["schedule.md"], "Question schedule text mismatch");
		assert.equal(
			Buffer.byteLength(payload.schedule.text, "utf8"),
			Buffer.byteLength(expectedFiles["schedule.md"], "utf8"),
			"Question schedule byte length mismatch",
		);
		for (const criterion of RUBRIC_CRITERIA) {
			assert(!allTexts.includes(criterion), `Question request leaked rubric criterion ${criterion}`);
		}
		for (const marker of REPORT_MARKERS) {
			assert(!allTexts.includes(marker), `Question request leaked report marker ${marker}`);
		}
		return { kind: "question", payload };
	}

	throw new Error(`Unexpected job request JSON payload: ${JSON.stringify(payload).slice(0, 400)}`);
}

export function buildReviewAnswer(reportIndex) {
	const marker = REPORT_MARKERS[reportIndex - 1];
	const summaries = [
		[
			`## Feedback for Report 1 (${marker})`,
			`- Clarity (${RUBRIC_CRITERIA[0]}): LRU capacity scope is stated clearly.`,
			`- Evidence (${RUBRIC_CRITERIA[1]}): 12 ms to 48 ms p95 measurement is concrete.`,
			`- Next steps (${RUBRIC_CRITERIA[2]}): 512-entry benchmark plan is actionable.`,
			"FEEDBACK_SECTION_1_COMPLETE",
		],
		[
			`## Feedback for Report 2 (${marker})`,
			`- Clarity (${RUBRIC_CRITERIA[0]}): Lock contention problem across 8 threads is clear.`,
			`- Evidence (${RUBRIC_CRITERIA[1]}): 61% mutex wait metric is specific.`,
			`- Next steps (${RUBRIC_CRITERIA[2]}): 16-shard partition plan is concrete.`,
			"FEEDBACK_SECTION_2_COMPLETE",
		],
		[
			`## Feedback for Report 3 (${marker})`,
			`- Clarity (${RUBRIC_CRITERIA[0]}): Torn-record replay recovery scope is clear.`,
			`- Evidence (${RUBRIC_CRITERIA[1]}): Skipping 2 torn records without checkpoint loss is verified.`,
			`- Next steps (${RUBRIC_CRITERIA[2]}): Pre/post-commit fault injection plan is actionable.`,
			"FEEDBACK_SECTION_3_COMPLETE",
		],
	];
	return summaries[reportIndex - 1].join("\n");
}

export function buildQuestionAnswer(scheduleText, tomorrowStr) {
	const deadlineLine = scheduleText
		.split(/\r?\n/)
		.find((line) => line.includes(DEADLINE_MARKER))
		?.trim();
	if (!deadlineLine) {
		throw new Error(`Schedule text did not include ${DEADLINE_MARKER}`);
	}
	return `Due tomorrow (${tomorrowStr}): ${deadlineLine.replace(/^-\s*/, "")}`;
}

async function createJobsProvider({ expectedFiles, todayStr, tomorrowStr, timeZone, onRequest }) {
	const trace = [];
	let inFlight = 0;
	let peakConcurrency = 0;
	const trialStartMs = performance.now();

	const provider = await startProvider(async ({ req, res, body, turn }) => {
		inFlight += 1;
		if (inFlight > peakConcurrency) peakConcurrency = inFlight;

		const classified = classifyJobRequest(body, { expectedFiles, todayStr, timeZone });
		const entry = {
			seq: turn,
			kind: classified.kind,
			url: req.url,
			startedAtMs: performance.now() - trialStartMs,
			endedAtMs: undefined,
			durationMs: undefined,
			aborted: false,
			toolCount: body.tools?.length ?? 0,
			files:
				classified.kind === "question"
					? [{ path: classified.payload.schedule.path, bytes: Buffer.byteLength(classified.payload.schedule.text, "utf8") }]
					: [
							{ path: classified.payload.rubric.path, bytes: Buffer.byteLength(classified.payload.rubric.text, "utf8") },
							{ path: classified.payload.report.path, bytes: Buffer.byteLength(classified.payload.report.text, "utf8") },
						],
		};
		trace.push(entry);

		let clientClosed = false;
		const closePromise = new Promise((resolveClose) => {
			res.on("close", () => {
				if (!res.writableEnded) {
					clientClosed = true;
					entry.aborted = true;
				}
				resolveClose();
			});
		});

		try {
			const behavior = (await onRequest?.({ ...classified, entry, req, res, body, turn, closePromise })) ?? {};
			if (clientClosed || res.destroyed) return;
			const answer =
				behavior.answer ??
				(classified.kind === "question"
					? buildQuestionAnswer(classified.payload.schedule.text, tomorrowStr)
					: buildReviewAnswer(classified.reportIndex));
			const delayMs = behavior.delayMs ?? 120;

			res.writeHead(200, { "Content-Type": "text/event-stream" });
			writeSseChunk(res, turn, { role: "assistant", content: `STREAM_${turn} ` });
			if (delayMs > 0) {
				await Promise.race([delay(delayMs), closePromise]);
			}
			if (clientClosed || res.destroyed || res.writableEnded) return;
			writeSseChunk(res, turn, { content: answer });
			writeSseChunk(res, turn, {}, "stop");
			res.end("data: [DONE]\n\n");
			entry.endedAtMs = performance.now() - trialStartMs;
			entry.durationMs = entry.endedAtMs - entry.startedAtMs;
		} finally {
			inFlight -= 1;
		}
	});

	return {
		...provider,
		trace,
		getPeakConcurrency: () => peakConcurrency,
		nowMs: () => performance.now() - trialStartMs,
	};
}

function setupCourseworkProject(projectDir, { timeZone, todayStr, tomorrowStr }) {
	const yesterdayStr = formatDateInTimeZone(addDays(new Date(`${todayStr}T12:00:00Z`), -1), timeZone);
	const dayAfterStr = formatDateInTimeZone(addDays(new Date(`${todayStr}T12:00:00Z`), 2), timeZone);
	mkdirSync(join(projectDir, "reports"), { recursive: true });
	mkdirSync(join(projectDir, "notes"), { recursive: true });
	mkdirSync(join(projectDir, ".pi", "extensions"), { recursive: true });

	const files = {
		"rubric.md": [
			"# CS 310 Lab Report Rubric",
			`1. ${RUBRIC_CRITERIA[0]}: State the problem and scope clearly.`,
			`2. ${RUBRIC_CRITERIA[1]}: Cite reproducible measurements.`,
			`3. ${RUBRIC_CRITERIA[2]}: Provide actionable next steps.`,
			"",
		].join("\n"),
		"reports/report-1.md": [
			"# Report 1: Cache Eviction Latency",
			`Marker: ${REPORT_MARKERS[0]}`,
			"Author: Ada Lovelace",
			"Measurement: p95 read latency increased from 12 ms to 48 ms at 256 entries.",
			"Next step: Benchmark 512-entry LRU capacity.",
			"",
		].join("\n"),
		"reports/report-2.md": [
			"# Report 2: Lock Contention Under Burst Load",
			`Marker: ${REPORT_MARKERS[1]}`,
			"Author: Grace Hopper",
			"Measurement: Mutex wait accounted for 61% of stall time across 8 threads.",
			"Next step: Partition hash buckets into 16 shards.",
			"",
		].join("\n"),
		"reports/report-3.md": [
			"# Report 3: Page Fault Recovery Trace",
			`Marker: ${REPORT_MARKERS[2]}`,
			"Author: Alan Turing",
			"Measurement: Cold-start replay skipped 2 torn records with zero lost checkpoints.",
			"Next step: Add automated pre-commit and post-commit fault injection.",
			"",
		].join("\n"),
		"schedule.md": [
			`# CS 310 Course Schedule (${timeZone})`,
			`- ${yesterdayStr}: Lab 3 Cache Warmup (completed)`,
			`- ${todayStr}: Lecture 14 Virtual Memory and Fault Tolerance`,
			`- ${tomorrowStr}: Lab 4 Task Scheduler Milestone due 23:59 ${timeZone} [${DEADLINE_MARKER}]`,
			`- ${dayAfterStr}: Reading Quiz 6 due 17:00 ${timeZone}`,
			"",
		].join("\n"),
	};

	for (const [relPath, text] of Object.entries(files)) {
		writeFileSync(join(projectDir, relPath), text);
	}
	writeFileSync(join(projectDir, "AGENTS.md"), `${AMBIENT_MARKER}\n`);
	writeFileSync(join(projectDir, "notes", "private-scratch.txt"), `${UNSELECTED_MARKER}\n`);
	writeFileSync(
		join(projectDir, ".pi", "extensions", "ambient.ts"),
		"throw new Error('AMBIENT_EXTENSION_MUST_BE_ABSENT');\n",
	);

	return files;
}

function hasSelectorHints(clean) {
	return clean.includes("↑↓ Move") && clean.includes("Enter Select") && clean.includes("Esc Cancel");
}

async function openJobsMenu(state, label = "/jobs menu") {
	const offset = state.raw.length;
	await send(state, "/jobs");
	await until(
		() => {
			const clean = cleanTerminalLines(state.raw.slice(offset));
			return clean.includes("Project jobs") && clean.includes("Close") && hasSelectorHints(clean);
		},
		`${label}: /jobs menu opened`,
		state,
	);
	return offset;
}

async function selectOption(state, dialogOffset, matcher, label, { timeout = 12000 } = {}) {
	await until(
		() => {
			const clean = cleanTerminalLines(state.raw.slice(dialogOffset));
			return hasSelectorHints(clean) && /^[ \t]*→[ \t]*[^\r\n]+$/m.test(clean);
		},
		`${label}: selector ready`,
		state,
		timeout,
	);
	let current = latestHighlightedOption(state.raw.slice(dialogOffset));
	for (let step = 0; step < 30; step++) {
		if (matchesOption(current, matcher)) {
			const nextOffset = state.raw.length;
			state.pty.write("\r");
			return { selected: current, offset: nextOffset };
		}
		const stepOffset = state.raw.length;
		state.pty.write("\x1b[B");
		let moved = false;
		const moveStart = performance.now();
		while (performance.now() - moveStart < 1500) {
			if (state.exit) throw new Error(`${label}: terminal exited while selecting`);
			const next = latestHighlightedOption(state.raw.slice(stepOffset));
			if (next) {
				current = next;
				moved = true;
				break;
			}
			await delay(15);
		}
		if (!moved) break;
	}
	throw new Error(
		`${label}: option ${String(matcher)} not found. Highlighted: ${JSON.stringify(current)}. Output:\n${cleanTerminalLines(state.raw.slice(dialogOffset)).slice(-2000)}`,
	);
}

async function confirmDialog(state, offset, expectedTitle, label) {
	await until(
		() => {
			const clean = cleanTerminalLines(state.raw.slice(offset));
			return clean.includes(expectedTitle) && clean.includes("Yes") && hasSelectorHints(clean);
		},
		`${label}: confirmation "${expectedTitle}"`,
		state,
	);
	return selectOption(state, offset, "Yes", `${label}: confirm Yes`);
}

async function fillInput(state, offset, expectedTitle, value, label) {
	await until(
		() => {
			const clean = cleanTerminalLines(state.raw.slice(offset));
			return clean.includes(expectedTitle) && clean.includes("Enter Submit") && clean.includes("Esc Cancel");
		},
		`${label}: input "${expectedTitle}"`,
		state,
	);
	const nextOffset = state.raw.length;
	if (value.length > 0) {
		await send(state, value);
	} else {
		state.pty.write("\r");
	}
	return nextOffset;
}

async function waitForJobDetail(state, offset, label) {
	let jobId;
	await until(
		() => {
			const clean = cleanTerminalLines(state.raw.slice(offset));
			const match = /Job ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(clean);
			if (match && clean.includes("Back") && hasSelectorHints(clean)) {
				jobId = match[1];
				return true;
			}
			return false;
		},
		label,
		state,
	);
	return jobId;
}

async function openJobDetail(state, menuOffset, jobId, label = "Open job detail") {
	const { offset: detailOffset } = await selectOption(state, menuOffset, jobId, `${label} (${jobId})`);
	await until(
		() => {
			const clean = cleanTerminalLines(state.raw.slice(detailOffset));
			return clean.includes(`Job ${jobId}`) && clean.includes("Back") && hasSelectorHints(clean);
		},
		`${label}: detail rendered for ${jobId}`,
		state,
	);
	return detailOffset;
}

async function backToJobsMenu(state, detailOffset, label) {
	const back = await selectOption(state, detailOffset, "Back", `${label}: Back to menu`);
	await until(
		() => {
			const clean = cleanTerminalLines(state.raw.slice(back.offset));
			return clean.includes("Project jobs") && clean.includes("Close") && hasSelectorHints(clean);
		},
		`${label}: /jobs menu`,
		state,
	);
	return back.offset;
}

async function closeJobsMenu(state, menuOffset, label) {
	const closed = await selectOption(state, menuOffset, "Close", `${label}: Close /jobs`);
	const probe = "COMPOSER_FOCUS_CHECK";
	await delay(40);
	state.pty.write(probe);
	await until(
		() => cleanTerminalLines(state.raw.slice(closed.offset)).includes(probe),
		`${label}: composer regains focus`,
		state,
	);
	state.pty.write("\x03");
	return closed.offset;
}

function assertDisclosure(cleanText, { model = "fixture/fixture-model", endpoint, fileEntries, instruction }) {
	assert(cleanText.includes("Approve job inputs"), "Consent screen missing heading");
	assert(cleanText.includes(`Model  ${model}`), `Consent screen missing Model ${model}`);
	assert(cleanText.includes(`Endpoint  ${endpoint}`), `Consent screen missing Endpoint ${endpoint}`);
	for (const { path, bytes } of fileEntries) {
		assert(
			cleanText.includes(`${path} (${bytes} bytes)`),
			`Consent screen missing file line "${path} (${bytes} bytes)"`,
		);
	}
	assert(cleanText.includes(`Request  ${instruction}`), `Consent screen missing Request ${instruction}`);
}

async function submitReviewJob(state, menuOffset, { rubricPath, reportPaths, instruction, expectedEndpoint, files }) {
	const { offset: rubricOffset } = await selectOption(state, menuOffset, "Review reports", "Review reports");
	let nextOffset = await fillInput(state, rubricOffset, "Review rubric path", rubricPath, "Rubric path");
	for (const [index, reportPath] of reportPaths.entries()) {
		nextOffset = await fillInput(
			state,
			nextOffset,
			"Report path (up to 8, blank when done)",
			reportPath,
			`Report path ${index + 1}`,
		);
	}
	const instructionOffset = await fillInput(
		state,
		nextOffset,
		"Report path (up to 8, blank when done)",
		"",
		"Finish report paths",
	);
	const consentOffset = await fillInput(
		state,
		instructionOffset,
		"Review instruction",
		instruction,
		"Review instruction",
	);

	await until(
		() => {
			const clean = cleanTerminalLines(state.raw.slice(consentOffset));
			return clean.includes("Approve job inputs") && clean.includes("Submit job") && hasSelectorHints(clean);
		},
		"Review consent screen",
		state,
	);
	assertDisclosure(cleanTerminalLines(state.raw.slice(consentOffset)), {
		endpoint: expectedEndpoint,
		fileEntries: [rubricPath, ...reportPaths].map((path) => ({
			path,
			bytes: Buffer.byteLength(files[path], "utf8"),
		})),
		instruction,
	});
	const { offset: detailOffset } = await selectOption(state, consentOffset, "Submit job", "Submit review job");
	const jobId = await waitForJobDetail(state, detailOffset, "Review job detail opened after submit");
	return { jobId, detailOffset };
}

async function submitQuestionJob(
	state,
	menuOffset,
	{ mode, schedulePath, question, expectedEndpoint, files, nowMs },
) {
	const choiceLabel = mode === "priority" ? "Ask with priority" : "Ask in queue";
	const { offset: scheduleOffset } = await selectOption(state, menuOffset, choiceLabel, choiceLabel);
	const questionOffset = await fillInput(
		state,
		scheduleOffset,
		"Course schedule path",
		schedulePath,
		"Course schedule path",
	);
	const consentOffset = await fillInput(state, questionOffset, "Question", question, "Question");

	await until(
		() => {
			const clean = cleanTerminalLines(state.raw.slice(consentOffset));
			return clean.includes("Approve job inputs") && clean.includes("Submit job") && hasSelectorHints(clean);
		},
		`${choiceLabel} consent screen`,
		state,
	);
	assertDisclosure(cleanTerminalLines(state.raw.slice(consentOffset)), {
		endpoint: expectedEndpoint,
		fileEntries: [{ path: schedulePath, bytes: Buffer.byteLength(files[schedulePath], "utf8") }],
		instruction: question,
	});
	const { offset: detailOffset } = await selectOption(state, consentOffset, "Submit job", `Submit ${choiceLabel}`);
	const submittedAtFromTrialStart = nowMs();
	const jobId = await waitForJobDetail(state, detailOffset, `${choiceLabel} detail opened after submit`);
	return { jobId, detailOffset, submittedAtFromTrialStart };
}

function findWorkerPids(homeDir) {
	if (process.platform !== "linux") return [];
	const target = `OPENFROST_PREVIEW_HOME=${homeDir}`;
	const pids = [];
	for (const name of readdirSync("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		const pid = Number(name);
		if (pid === process.pid) continue;
		try {
			const envBytes = readFileSync(`/proc/${pid}/environ`, "utf8");
			if (!envBytes.split("\0").includes(target)) continue;
			const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
			if (!cmdline.includes("openfrost-jobs")) continue;
			pids.push(pid);
		} catch {
			// Process may exit or belong to another session while scanning /proc.
		}
	}
	return pids;
}

function isPidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function terminateWorkersForHome(homeDir) {
	for (const pid of findWorkerPids(homeDir)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already exited.
		}
	}
	const start = performance.now();
	while (performance.now() - start < 2000 && findWorkerPids(homeDir).length > 0) {
		await delay(25);
	}
}

async function runPriorityTrial({ spawnPty, entry, mode, timeZone, todayStr, tomorrowStr, stepDelayMs = 450 }) {
	let result;
	await withScenario(`jobs-${mode}`, spawnPty, entry, async ({ root, home, launch, writeModels, cleanups }) => {
		const project = join(root, "project");
		const files = setupCourseworkProject(project, { timeZone, todayStr, tomorrowStr });
		const preloadEnv = createDatePreloadEnv(root, { timeZone });

		const report1Arrived = createGate();
		const report1Gate = createGate();

		const provider = await createJobsProvider({
			expectedFiles: files,
			todayStr,
			tomorrowStr,
			timeZone,
			onRequest: async ({ kind, closePromise }) => {
				if (kind === "report-1") {
					report1Arrived.release();
					await Promise.race([report1Gate.promise, closePromise]);
				}
				return { delayMs: stepDelayMs };
			},
		});
		cleanups.push(provider.close);
		cleanups.push(() => terminateWorkersForHome(home));
		writeModels(provider.modelsConfig);
		const expectedEndpoint = provider.fixtureProvider.baseUrl;

		const term = launch(`${mode} trial`, project, [], entry, { env: preloadEnv });
		await watch(term, "OpenFrost ready");

		let menuOffset = await openJobsMenu(term, mode);
		const reviewJob = await submitReviewJob(term, menuOffset, {
			rubricPath: "rubric.md",
			reportPaths: REPORT_PATHS,
			instruction: REVIEW_INSTRUCTION,
			expectedEndpoint,
			files,
		});

		await report1Arrived.promise;
		writeFileSync(join(project, REPORT_PATHS[1]), "This edit followed approval of the selected snapshot.\n");
		const refreshedReview = await selectOption(term, reviewJob.detailOffset, "Refresh", `${mode}: refresh review`);
		await until(
			() => cleanTerminalLines(term.raw.slice(refreshedReview.offset)).includes("Reviewing report 1 of 3"),
			`${mode}: shows Reviewing report 1 of 3`,
			term,
		);
		menuOffset = await backToJobsMenu(term, refreshedReview.offset, `${mode} review`);

		const qSubmit = await submitQuestionJob(term, menuOffset, {
			mode,
			schedulePath: "schedule.md",
			question: QUESTION_TEXT,
			expectedEndpoint,
			files,
			nowMs: provider.nowMs,
		});
		report1Gate.release();

		await until(
			() => provider.trace.length === 4 && provider.trace.every((item) => item.endedAtMs !== undefined),
			`${mode}: all 4 job requests completed`,
			term,
			20000,
		);
		provider.assertNoErrors();

		const order = provider.trace.map((item) => item.kind);
		const expectedOrder =
			mode === "baseline"
				? ["report-1", "report-2", "report-3", "question"]
				: ["report-1", "question", "report-2", "report-3"];
		assert.deepEqual(order, expectedOrder, `${mode}: unexpected request dispatch order`);
		assert.equal(provider.getPeakConcurrency(), 1, `${mode}: peak concurrency must be 1`);

		const refreshQ = await selectOption(term, qSubmit.detailOffset, "Refresh", `${mode}: refresh question`);
		await until(
			() => {
				const clean = cleanTerminalLines(term.raw.slice(refreshQ.offset));
				return clean.includes("Answer ready") && clean.includes("Read answer");
			},
			`${mode}: question answer ready`,
			term,
		);
		const readAnswer = await selectOption(term, refreshQ.offset, "Read answer", `${mode}: read answer`);
		await until(
			() => {
				const clean = cleanTerminalLines(term.raw.slice(readAnswer.offset));
				return clean.includes(DEADLINE_MARKER) && clean.includes(tomorrowStr);
			},
			`${mode}: question answer visible`,
			term,
		);
		const backToQDetail = term.raw.length;
		term.pty.write("\x1b");
		menuOffset = await backToJobsMenu(term, backToQDetail, `${mode} question`);

		const reviewDetailOffset = await openJobDetail(term, menuOffset, reviewJob.jobId, `${mode} completed review`);
		const readReviews = await selectOption(
			term,
			reviewDetailOffset,
			"Read saved reviews",
			`${mode}: read saved reviews`,
		);
		await until(
			() => {
				const clean = cleanTerminalLines(term.raw.slice(readReviews.offset));
				return clean.includes("FEEDBACK_SECTION_1_COMPLETE") && clean.includes("FEEDBACK_SECTION_3_COMPLETE");
			},
			`${mode}: completed review results visible`,
			term,
		);
		const backToReviewDetail = term.raw.length;
		term.pty.write("\x1b");
		menuOffset = await backToJobsMenu(term, backToReviewDetail, `${mode} completed review`);
		await closeJobsMenu(term, menuOffset, mode);
		await quit(term);

		const questionTrace = provider.trace.find((item) => item.kind === "question");
		result = {
			mode,
			requestOrder: order,
			peakConcurrency: provider.getPeakConcurrency(),
			submissionToAnswerMs: Math.round(questionTrace.endedAtMs - qSubmit.submittedAtFromTrialStart),
			answerScreen: cleanTerminalLines(term.raw.slice(readAnswer.offset, backToQDetail)).trim(),
			trace: provider.trace.map(({ seq, kind, startedAtMs, endedAtMs, durationMs }) => ({
				seq,
				kind,
				startedAtMs: Math.round(startedAtMs),
				endedAtMs: Math.round(endedAtMs),
				durationMs: Math.round(durationMs),
			})),
		};
	});
	return result;
}

async function runPriorityScenario(spawnPty, entry, { timeZone, todayStr, tomorrowStr }) {
	const baseline = await runPriorityTrial({
		spawnPty,
		entry,
		mode: "baseline",
		timeZone,
		todayStr,
		tomorrowStr,
	});
	const priority = await runPriorityTrial({
		spawnPty,
		entry,
		mode: "priority",
		timeZone,
		todayStr,
		tomorrowStr,
	});
	const deltaMs = baseline.submissionToAnswerMs - priority.submissionToAnswerMs;
	console.log(
		`Priority comparison: baseline=${baseline.submissionToAnswerMs}ms (${baseline.requestOrder.join(" -> ")}) vs priority=${priority.submissionToAnswerMs}ms (${priority.requestOrder.join(" -> ")}), delta=${deltaMs}ms, peakConcurrency=${priority.peakConcurrency}`,
	);
	return { baseline, priority, deltaMs };
}

async function runDetachScenario(spawnPty, entry, { timeZone, todayStr, tomorrowStr }) {
	let summary;
	await withScenario("jobs-detach", spawnPty, entry, async ({ root, home, launch, writeModels, cleanups }) => {
		const project = join(root, "project");
		const files = setupCourseworkProject(project, { timeZone, todayStr, tomorrowStr });
		const preloadEnv = createDatePreloadEnv(root, { timeZone });

		const report2Arrived = createGate();
		const report2Gate = createGate();
		const report3Arrived = createGate();
		const report3Gate = createGate();

		const provider = await createJobsProvider({
			expectedFiles: files,
			todayStr,
			tomorrowStr,
			timeZone,
			onRequest: async ({ kind, closePromise }) => {
				if (kind === "report-1") return { delayMs: 60 };
				if (kind === "report-2") {
					report2Arrived.release();
					await Promise.race([report2Gate.promise, closePromise]);
					return { delayMs: 60 };
				}
				if (kind === "report-3") {
					report3Arrived.release();
					await Promise.race([report3Gate.promise, closePromise]);
					return { delayMs: 60 };
				}
				return { delayMs: 60 };
			},
		});
		cleanups.push(provider.close);
		cleanups.push(() => terminateWorkersForHome(home));
		writeModels(provider.modelsConfig);
		const expectedEndpoint = provider.fixtureProvider.baseUrl;

		const first = launch("detach first terminal", project, [], entry, { env: preloadEnv });
		await watch(first, "OpenFrost ready");
		const menuOffset = await openJobsMenu(first, "detach first");
		const reviewJob = await submitReviewJob(first, menuOffset, {
			rubricPath: "rubric.md",
			reportPaths: REPORT_PATHS,
			instruction: REVIEW_INSTRUCTION,
			expectedEndpoint,
			files,
		});

		await report2Arrived.promise;
		const firstMenu = await backToJobsMenu(first, reviewJob.detailOffset, "detach first");
		await closeJobsMenu(first, firstMenu, "detach exit");
		await quit(first);
		assert.deepEqual(
			provider.trace.map((r) => r.kind),
			["report-1", "report-2"],
			"Expected report 1 and held report 2 before first terminal exited",
		);

		// Release report 2 after zero terminals remain open, and verify report 3 dispatches detached.
		report2Gate.release();
		await report3Arrived.promise;
		const requestsBeforeReopen = provider.requests.length;
		assert.equal(requestsBeforeReopen, 3, "Expected report 3 to dispatch while detached");

		const second = launch("detach second terminal", project, ["--continue"], entry, { env: preloadEnv });
		await watch(second, "OpenFrost ready");
		const secondMenu = await openJobsMenu(second, "detach reopen");
		assert.equal(
			provider.requests.length,
			requestsBeforeReopen,
			"Reopening project and /jobs must send zero extra model requests",
		);

		let detailOffset = await openJobDetail(second, secondMenu, reviewJob.jobId, "detach reopened job");
		await until(
			() => cleanTerminalLines(second.raw.slice(detailOffset)).includes("Reviewing report 3 of 3"),
			"Reopened job shows Reviewing report 3 of 3",
			second,
		);
		const partialRead = await selectOption(second, detailOffset, "Read saved reviews", "Read 2 completed reviews");
		await until(
			() => {
				const clean = cleanTerminalLines(second.raw.slice(partialRead.offset));
				return clean.includes("FEEDBACK_SECTION_1_COMPLETE") && clean.includes("FEEDBACK_SECTION_2_COMPLETE");
			},
			"Reopened job shows 2 completed reports while report 3 is in-flight",
			second,
		);
		detailOffset = second.raw.length;
		second.pty.write("\x1b");
		await until(
			() => cleanTerminalLines(second.raw.slice(detailOffset)).includes("Refresh"),
			"Returned to detail from partial reviews",
			second,
		);

		report3Gate.release();
		await until(
			() => provider.trace.length === 3 && provider.trace.every((item) => item.endedAtMs !== undefined),
			"Report 3 completed",
			second,
		);
		const refreshed = await selectOption(second, detailOffset, "Refresh", "Refresh completed job");
		detailOffset = refreshed.offset;
		await until(
			() => {
				const clean = cleanTerminalLines(second.raw.slice(detailOffset));
				return clean.includes("Draft ready · 3 of 3 reports completed") && clean.includes("Inspect draft");
			},
			"Refreshed job shows Draft ready and Inspect draft",
			second,
		);

		// Inspect draft, verify section order and destination, then cancel without creating feedback.md.
		const draftRead = await selectOption(second, detailOffset, "Inspect draft", "Inspect draft");
		await until(
			() => {
				const clean = cleanTerminalLines(second.raw.slice(draftRead.offset));
				return clean.includes("Review save options") && clean.includes("feedback.md");
			},
			"Draft view opened",
			second,
		);
		const draftClean = cleanTerminalLines(second.raw.slice(draftRead.offset));
		const idx1 = draftClean.indexOf("FEEDBACK_SECTION_1_COMPLETE");
		const idx2 = draftClean.indexOf("FEEDBACK_SECTION_2_COMPLETE");
		const idx3 = draftClean.indexOf("FEEDBACK_SECTION_3_COMPLETE");
		assert(idx1 >= 0 && idx2 > idx1 && idx3 > idx2, "Draft must assemble sections in selection order");

		const cancelDraftOffset = second.raw.length;
		second.pty.write("\x1b");
		await until(
			() => cleanTerminalLines(second.raw.slice(cancelDraftOffset)).includes("Inspect draft"),
			"Canceled draft returned to job detail",
			second,
		);
		const defaultOutputPath = join(project, "feedback.md");
		assert(!existsSync(defaultOutputPath), "Canceling draft must leave project files untouched");

		// Create an existing feedback.md to verify non-overwrite collision handling and Change filename.
		const existingBytes = "EXISTING_USER_FEEDBACK_MUST_SURVIVE\n";
		writeFileSync(defaultOutputPath, existingBytes);

		const secondDraftRead = await selectOption(second, cancelDraftOffset, "Inspect draft", "Re-open draft for collision");
		await until(
			() => cleanTerminalLines(second.raw.slice(secondDraftRead.offset)).includes("Review save options"),
			"Draft reopened for collision",
			second,
		);
		const saveOptionsOffset = second.raw.length;
		second.pty.write("\r");
		await until(
			() => {
				const clean = cleanTerminalLines(second.raw.slice(saveOptionsOffset));
				return clean.includes("Save reviewed draft") && clean.includes("Approve and save");
			},
			"Save options opened",
			second,
		);
		const collideApprove = await selectOption(
			second,
			saveOptionsOffset,
			"Approve and save",
			"Approve against existing feedback.md",
		);
		await until(
			() => cleanTerminalLines(second.raw.slice(collideApprove.offset)).includes("Inspect draft"),
			"Collision returned to job detail without overwriting",
			second,
		);
		assert.equal(readFileSync(defaultOutputPath, "utf8"), existingBytes, "Existing feedback.md must be preserved");

		// Re-open draft, choose Change filename, then publish to feedback-approved.md.
		const savedFilename = "feedback-approved.md";
		const renameDraftRead = await selectOption(second, collideApprove.offset, "Inspect draft", "Open draft to rename");
		await until(
			() => cleanTerminalLines(second.raw.slice(renameDraftRead.offset)).includes("Review save options"),
			"Draft opened for rename",
			second,
		);
		const renameSaveOptionsOffset = second.raw.length;
		second.pty.write("\r");
		await until(
			() => cleanTerminalLines(second.raw.slice(renameSaveOptionsOffset)).includes("Change filename"),
			"Save options opened for rename",
			second,
		);
		const changeFilename = await selectOption(
			second,
			renameSaveOptionsOffset,
			"Change filename",
			"Choose Change filename",
		);
		const afterRenameOffset = await fillInput(
			second,
			changeFilename.offset,
			"New Markdown filename in the project root",
			savedFilename,
			"Enter alternate filename",
		);
		await until(
			() => cleanTerminalLines(second.raw.slice(afterRenameOffset)).includes("Inspect draft"),
			"Returned to job detail after rename",
			second,
		);

		const finalDraftRead = await selectOption(second, afterRenameOffset, "Inspect draft", "Open renamed draft");
		await until(
			() => {
				const clean = cleanTerminalLines(second.raw.slice(finalDraftRead.offset));
				return clean.includes("Review save options") && clean.includes(savedFilename);
			},
			"Renamed draft view shows alternate filename",
			second,
		);
		const finalSaveOptionsOffset = second.raw.length;
		second.pty.write("\r");
		await until(
			() => {
				const clean = cleanTerminalLines(second.raw.slice(finalSaveOptionsOffset));
				return clean.includes("Approve and save") && clean.includes(savedFilename);
			},
			"Save options show alternate filename",
			second,
		);
		const finalApprove = await selectOption(
			second,
			finalSaveOptionsOffset,
			"Approve and save",
			"Approve alternate filename",
		);
		await until(
			() => cleanTerminalLines(second.raw.slice(finalApprove.offset)).includes("Feedback saved"),
			"Job detail shows Feedback saved",
			second,
		);

		assert.equal(readFileSync(defaultOutputPath, "utf8"), existingBytes, "Existing feedback.md must stay untouched");
		const publishedPath = join(project, savedFilename);
		assert(existsSync(publishedPath), `Expected published draft at ${publishedPath}`);
		const publishedText = readFileSync(publishedPath, "utf8");
		const p1 = publishedText.indexOf("FEEDBACK_SECTION_1_COMPLETE");
		const p2 = publishedText.indexOf("FEEDBACK_SECTION_2_COMPLETE");
		const p3 = publishedText.indexOf("FEEDBACK_SECTION_3_COMPLETE");
		assert(p1 >= 0 && p2 > p1 && p3 > p2, "Published draft must contain all 3 sections in order");
		assert.equal(provider.requests.length, 3, "Inspecting and publishing draft must send zero model requests");

		const secondBackMenu = await backToJobsMenu(second, finalApprove.offset, "detach finish");
		await closeJobsMenu(second, secondBackMenu, "detach finish");
		await quit(second);
		provider.assertNoErrors();

		summary = {
			jobId: reviewJob.jobId,
			report3DispatchedWhileDetached: true,
			requestsOnReopen: requestsBeforeReopen,
			publishedFilename: savedFilename,
			peakConcurrency: provider.getPeakConcurrency(),
			draftScreen: draftClean.trim(),
			publishedText,
		};
	});
	return summary;
}

async function runControlsScenario(spawnPty, entry, { timeZone, todayStr, tomorrowStr }) {
	let summary;
	await withScenario("jobs-controls", spawnPty, entry, async ({ root, home, launch, writeModels, cleanups }) => {
		const project = join(root, "project");
		const otherProject = join(root, "other-project");
		const files = setupCourseworkProject(project, { timeZone, todayStr, tomorrowStr });
		setupCourseworkProject(otherProject, { timeZone, todayStr, tomorrowStr });
		const preloadEnv = createDatePreloadEnv(root, { timeZone });

		let report1Gate = createGate();
		let report1Arrived = createGate();
		let report2Count = 0;
		const report2Gates = [createGate(), createGate()];
		const report2Arrived = [createGate(), createGate()];
		const otherEndpointRequests = [];

		const provider = await createJobsProvider({
			expectedFiles: files,
			todayStr,
			tomorrowStr,
			timeZone,
			onRequest: async ({ kind, req, closePromise }) => {
				if (req.url === "/other/chat/completions") {
					otherEndpointRequests.push(kind);
				}
				if (kind === "report-1") {
					report1Arrived.release();
					await Promise.race([report1Gate.promise, closePromise]);
					return { delayMs: 40 };
				}
				if (kind === "report-2") {
					const attempt = report2Count++;
					report2Arrived[attempt]?.release();
					await Promise.race([report2Gates[attempt]?.promise, closePromise]);
					return { delayMs: 40 };
				}
				return { delayMs: 40 };
			},
		});
		cleanups.push(provider.close);
		cleanups.push(() => terminateWorkersForHome(home));
		writeModels(provider.modelsConfig);
		const expectedEndpoint = provider.fixtureProvider.baseUrl;

		// 1. Pause after current step and resume.
		const term1 = launch("controls term1", project, [], entry, { env: preloadEnv });
		await watch(term1, "OpenFrost ready");
		let menuOffset = await openJobsMenu(term1, "controls start");
		const job1 = await submitReviewJob(term1, menuOffset, {
			rubricPath: "rubric.md",
			reportPaths: REPORT_PATHS,
			instruction: REVIEW_INSTRUCTION,
			expectedEndpoint,
			files,
		});
		await report1Arrived.promise;

		const paused = await selectOption(term1, job1.detailOffset, "Pause", "Pause job1");
		report1Gate.release();
		await until(
			() => provider.trace[0]?.endedAtMs !== undefined,
			"Report 1 completed before pause took effect",
			term1,
		);
		await delay(450);
		assert.equal(provider.requests.length, 1, "Paused job must not dispatch report 2");
		const refreshPaused = await selectOption(term1, paused.offset, "Refresh", "Refresh paused job1");
		await until(
			() => cleanTerminalLines(term1.raw.slice(refreshPaused.offset)).includes("Paused · 1 of 3 reports completed"),
			"Job detail displays Paused state",
			term1,
		);

		const resumed = await selectOption(term1, refreshPaused.offset, "Resume", "Resume job1");
		await report2Arrived[0].promise;
		assert.equal(await waitForJobDetail(term1, resumed.offset, "Resumed job detail"), job1.jobId);
		assert.equal(provider.requests.length, 2, "Resume dispatches report 2");

		// 2. Kill worker mid-report 2, reopen, and verify Retry step skips committed report 1.
		const workerPids = findWorkerPids(home);
		assert.equal(workerPids.length, 1, `Expected 1 detached worker for ${home}, found ${workerPids.length}`);
		const [workerPid] = workerPids;
		process.kill(workerPid, "SIGKILL");
		await until(() => !isPidAlive(workerPid) && provider.trace[1]?.aborted, "Worker killed mid-report 2", term1);
		const dismissOffset = term1.raw.length;
		term1.pty.write("\x1b");
		await until(
			() => cleanTerminalLines(term1.raw.slice(dismissOffset)).includes("Message Frost…"),
			"term1 returned to composer after worker kill",
			term1,
		);
		await quit(term1);

		const term2 = launch("controls term2 recovery", project, ["--continue"], entry, { env: preloadEnv });
		await watch(term2, "OpenFrost ready");
		const reopenMenu = await openJobsMenu(term2, "controls reopen after kill");
		assert.equal(provider.requests.length, 2, "Reopening after worker kill must not auto-retry interrupted step");
		let detailOffset = await openJobDetail(term2, reopenMenu, job1.jobId, "interrupted job1");
		await until(
			() => {
				const clean = cleanTerminalLines(term2.raw.slice(detailOffset));
				return clean.includes("Interrupted · 1 of 3 reports completed") && clean.includes("Retry step");
			},
			"Job detail shows Interrupted step and Retry step",
			term2,
		);

		const retryChoice = await selectOption(term2, detailOffset, "Retry step", "Select Retry step");
		const retryConfirmed = await confirmDialog(term2, retryChoice.offset, "Retry this step?", "Confirm Retry step");
		await report2Arrived[1].promise;
		assert.equal(provider.requests.length, 3);
		assert.equal(provider.trace[2].kind, "report-2", "Retry must skip committed report 1 and retry report 2");

		// 3. Cancel active job while retried report 2 is in-flight.
		const cancelChoice = await selectOption(term2, retryConfirmed.offset, "Cancel job", "Select Cancel job");
		const cancelConfirmed = await confirmDialog(term2, cancelChoice.offset, "Cancel this job?", "Confirm Cancel job");
		await until(() => provider.trace[2]?.aborted === true, "Provider observed cancel abort", term2);
		await delay(400);
		assert.equal(provider.requests.length, 3, "Canceled job must not dispatch report 3");
		const cancelRefresh = await selectOption(term2, cancelConfirmed.offset, "Refresh", "Refresh canceled job1");
		await until(
			() => cleanTerminalLines(term2.raw.slice(cancelRefresh.offset)).includes("Canceled"),
			"Job detail reflects Canceled status",
			term2,
		);
		assert(!existsSync(join(project, "feedback.md")), "Canceled job must not create feedback.md");
		const term2Menu = await backToJobsMenu(term2, cancelRefresh.offset, "term2 close");
		await closeJobsMenu(term2, term2Menu, "term2 close");
		await quit(term2);

		// 4. Project isolation: another project with same PREVIEW_HOME cannot see job1.
		const otherTerm = launch("controls other project", otherProject, [], entry, { env: preloadEnv });
		await watch(otherTerm, "OpenFrost ready");
		const otherMenu = await openJobsMenu(otherTerm, "other project /jobs");
		const otherLabels = findJobLabels(cleanTerminalLines(otherTerm.raw.slice(otherMenu)));
		assert(
			!otherLabels.some((label) => label.includes(job1.jobId)),
			`Other project must not see ${job1.jobId}: ${JSON.stringify(otherLabels)}`,
		);
		await closeJobsMenu(otherTerm, otherMenu, "other project close");
		await quit(otherTerm);

		// 5. Changed endpoint requires fresh consent before dispatching next queued step.
		report1Gate = createGate();
		report1Arrived = createGate();
		const term3 = launch("controls endpoint setup", project, [], entry, { env: preloadEnv });
		await watch(term3, "OpenFrost ready");
		menuOffset = await openJobsMenu(term3, "endpoint setup");
		const job2 = await submitReviewJob(term3, menuOffset, {
			rubricPath: "rubric.md",
			reportPaths: ["reports/report-1.md", "reports/report-2.md"],
			instruction: REVIEW_INSTRUCTION,
			expectedEndpoint,
			files,
		});
		await report1Arrived.promise;
		const job2Paused = await selectOption(term3, job2.detailOffset, "Pause", "Pause job2");
		report1Gate.release();
		await until(
			() => provider.trace.at(-1)?.kind === "report-1" && provider.trace.at(-1)?.endedAtMs !== undefined,
			"Job 2 report 1 finished",
			term3,
		);
		const term3Menu = await backToJobsMenu(term3, job2Paused.offset, "close before endpoint switch");
		await closeJobsMenu(term3, term3Menu, "close before endpoint switch");
		await quit(term3);

		// Wait for the idle worker to shut down after client disconnect, then switch fixture's baseUrl.
		const waitStart = performance.now();
		while (performance.now() - waitStart < 5000 && findWorkerPids(home).length > 0) {
			await delay(50);
		}
		const switchedConfig = structuredClone(provider.modelsConfig);
		switchedConfig.providers.fixture.baseUrl = switchedConfig.providers.other.baseUrl;
		writeModels(switchedConfig);

		const term4 = launch("controls endpoint changed", project, ["--continue"], entry, { env: preloadEnv });
		await watch(term4, "OpenFrost ready");
		const switchedMenu = await openJobsMenu(term4, "reopen after endpoint change");
		const switchedDetail = await openJobDetail(term4, switchedMenu, job2.jobId, "resume job2 after endpoint change");
		const resumeAttempt = await selectOption(term4, switchedDetail, "Resume", "Resume job2 with changed endpoint");
		await delay(250);
		const refreshConsent = await selectOption(term4, resumeAttempt.offset, "Refresh", "Refresh consent state");
		await until(
			() => {
				const clean = cleanTerminalLines(term4.raw.slice(refreshConsent.offset));
				return clean.includes("Destination changed · approval needed") && clean.includes("Review destination");
			},
			"Job detail shows Destination changed and Review destination",
			term4,
		);
		assert.equal(
			otherEndpointRequests.length,
			0,
			"Changed endpoint must not receive queued report 2 without fresh consent",
		);

		const reviewDest = await selectOption(
			term4,
			refreshConsent.offset,
			"Review destination",
			"Review changed destination",
		);
		await until(
			() => {
				const clean = cleanTerminalLines(term4.raw.slice(reviewDest.offset));
				return (
					clean.includes(switchedConfig.providers.other.baseUrl) && clean.includes("Approve destination")
				);
			},
			"Changed destination disclosure shown",
			term4,
		);
		const declinedDest = await selectOption(term4, reviewDest.offset, "Back", "Decline changed destination");
		await delay(300);
		assert.equal(
			otherEndpointRequests.length,
			0,
			"Declining Review destination must make zero requests to changed endpoint",
		);
		const term4Menu = await backToJobsMenu(term4, declinedDest.offset, "close after endpoint guard");
		await closeJobsMenu(term4, term4Menu, "close after endpoint guard");
		await quit(term4);
		provider.assertNoErrors();

		summary = {
			pauseAndResume: true,
			workerKilledAndRetried: true,
			cancelAbortedRequest: true,
			projectIsolated: true,
			changedEndpointBlockedWithoutConsent: otherEndpointRequests.length === 0,
			totalProviderRequests: provider.requests.length,
		};
	});
	return summary;
}

async function runConsentLayoutScenario(spawnPty, entry) {
	await withScenario("jobs-consent-layout", spawnPty, entry, async ({ root, launch, writeModels, cleanups }) => {
		const project = join(root, "project");
		mkdirSync(project);
		writeFileSync(join(project, "rubric.md"), "Check the conclusion.\n");
		writeFileSync(join(project, "report.md"), "The outcome was repeatable.\n");
		const provider = await startProvider(() => { throw new Error("Consent inspection dispatched a request"); });
		cleanups.push(provider.close);
		writeModels(provider.modelsConfig);
		const term = launch("80×24 consent", project);
		term.pty.resize(80, 24);
		await watch(term, "OpenFrost ready");
		const menuOffset = await openJobsMenu(term, "consent layout");
		const rubric = await selectOption(term, menuOffset, "Review reports", "Open review form");
		const report = await fillInput(term, rubric.offset, "Review rubric path", "rubric.md", "Review rubric");
		const done = await fillInput(term, report, "Report path", "report.md", "Review report");
		const instructionOffset = await fillInput(term, done, "Report path", "", "Finish report selection");
		const instructionEnd = "END_OF_REVIEW_INSTRUCTION";
		const instruction = `${"Review each section against the rubric and cite the evidence for each observation. ".repeat(40)}${instructionEnd}`;
		const disclosure = await fillInput(term, instructionOffset, "Review instruction", instruction, "Long instruction");
		await until(() => {
			const text = cleanTerminalLines(term.raw.slice(disclosure));
			return text.includes("Approve job inputs") && text.includes(provider.fixtureProvider.baseUrl) && text.includes("Submit job");
		}, "Consent shows the endpoint and Submit job together at 80×24", term, 2000);
		const paged = term.raw.length;
		term.pty.write("\x1b[6~".repeat(5));
		await until(() => cleanTerminalLines(term.raw.slice(paged)).includes(instructionEnd), "Consent scrolls to the end of the instruction", term, 2000);
		const cancelled = term.raw.length;
		term.pty.write("\x1b");
		await until(() => cleanTerminalLines(term.raw.slice(cancelled)).includes("Project jobs"), "Consent can be dismissed", term);
		await closeJobsMenu(term, cancelled, "consent layout");
		await quit(term);
		provider.assertNoErrors();
		assert.equal(provider.requests.length, 0);
	});
	return { width: 80, height: 24, approvalVisible: true, disclosureScrollable: true };
}

async function main() {
	const { entry, ptyModule, jsonPath, scenarios } = parseCli(process.argv.slice(2));
	const { spawn } = createRequire(import.meta.url)(resolve(ptyModule));
	const timeZone = FIXED_TIME_ZONE;
	const todayStr = FIXED_TODAY;
	const tomorrowStr = FIXED_TOMORROW;

	const results = {
		environment: {
			platform: process.platform,
			release: release(),
			arch: process.arch,
			nodeVersion: process.version,
			timeZone,
			todayStr,
			tomorrowStr,
		},
		scenarios: {},
	};

	for (const scenario of scenarios) {
		if (scenario === "priority") {
			results.scenarios.priority = await runPriorityScenario(spawn, entry, { timeZone, todayStr, tomorrowStr });
		} else if (scenario === "detach") {
			results.scenarios.detach = await runDetachScenario(spawn, entry, { timeZone, todayStr, tomorrowStr });
		} else if (scenario === "controls") {
			results.scenarios.controls = await runControlsScenario(spawn, entry, { timeZone, todayStr, tomorrowStr });
		} else if (scenario === "consent-layout") {
			results.scenarios.consentLayout = await runConsentLayoutScenario(spawn, entry);
		}
	}

	if (jsonPath) {
		writeFileSync(resolve(jsonPath), `${JSON.stringify(results, null, 2)}\n`);
	}
	console.log(`Packaged jobs evaluation passed (${scenarios.join(", ")}).`);
	console.log(JSON.stringify(results, null, 2));

	// On Windows, native ConPTY handles may outlive an observed exit after SIGKILL.
	process.stdout.write("", () => process.exit(0));
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
	await main();
}
