// Install both tarballs over the same npm prefix and continue the same project session across each switch.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { VirtualTerminal } from "../packages/tui/test/virtual-terminal.ts";
import {
	projectSessions,
	quit,
	requestText,
	send,
	sendStreamResponse,
	startProvider,
	until,
	watch,
	withScenario,
} from "./openfrost-preview-smoke.mjs";

const [priorPath, candidatePath, ptyModule, expectedPriorHash] = process.argv.slice(2);
assert(
	process.env.npm_execpath && priorPath && candidatePath && ptyModule && /^[a-f0-9]{64}$/i.test(expectedPriorHash ?? ""),
	"Usage: npm exec -- node scripts/openfrost-preview-rollback.mjs <preview.2.tgz> <candidate.tgz> <node-pty-dir> <preview.2-sha256>",
);
const prior = resolve(priorPath);
const candidate = resolve(candidatePath);
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
assert.equal(sha256(prior), expectedPriorHash.toLowerCase(), "Preview.2 installer checksum mismatch");
console.log("Preview.2 installer SHA-256", expectedPriorHash.toLowerCase());
console.log("Candidate installer SHA-256", sha256(candidate));

const { spawn } = createRequire(import.meta.url)(resolve(ptyModule));
await withScenario("rollback", spawn, undefined, async ({ root, home, launch, cleanups, writeModels }) => {
	const prefix = join(root, "prefix");
	const project = join(root, "project");
	mkdirSync(prefix);
	mkdirSync(project);
	const npm = (...args) =>
		execFileSync(process.execPath, [process.env.npm_execpath, ...args], { encoding: "utf8", cwd: root }).trim();
	const packageDir = join(npm("root", "--global", "--prefix", prefix), "openfrost-preview");
	const entry = join(packageDir, "dist/bundle/openfrost-preview.js");
	function install(archive) {
		npm("install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", "--ignore-scripts", archive);
		const { version } = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
		const reported = execFileSync(process.execPath, [entry, "--version"], { encoding: "utf8", cwd: project }).trim();
		if (archive === prior) {
			assert.equal(version, "0.1.0-preview.2");
			assert(reported.startsWith(`OpenFrost ${version} · Pi `), reported);
		} else {
			assert.equal(reported, `OpenFrost ${version}`);
		}
		const digest = sha256(entry);
		console.log("Installed", version, "entry SHA-256", digest);
		return digest;
	}

	const prompts = ["Diagnose the fixture", "Continue after upgrade", "Continue after rollback"];
	const answers = ["Prior saved answer", "Candidate saved answer", "Rollback saved answer"];
	const source = "Fixture evidence for E_CANCEL.";
	const outcome = "Verified E_CANCEL fix with notes.log";
	writeFileSync(join(project, "notes.log"), source);
	const provider = await startProvider(async ({ req, res, body, prompt, turn }) => {
		const history = requestText(body).join("\n");
		assert(history.includes(source));
		assert(prompt.includes(prompts[turn - 1]), "Unexpected request at turn " + turn);
		if (turn === 2) assert.equal(req.url, "/other/chat/completions");
		for (const previous of answers.slice(0, turn - 1)) assert(history.includes(previous), "Missing history: " + previous);
		await sendStreamResponse(res, turn, { answer: answers[turn - 1] });
	});
	writeModels(provider.modelsConfig);
	cleanups.push(provider.close);

	const priorEntryHash = install(prior);
	const first = launch("clean preview.2", project, [], entry);
	await watch(first, "OpenFrost ready");
	await send(first, "/attach notes.log");
	await watch(first, "Selected notes.log");
	await send(first, prompts[0]);
	await watch(first, "Send selected source?");
	first.pty.write("\r");
	await watch(first, answers[0]);
	await watch(first, "Last turn: saved");
	await send(first, "/outcome " + outcome);
	await watch(first, "Verify this outcome?");
	first.pty.write("\r");
	await watch(first, "Verified outcome saved");
	await quit(first);
	const sessions = projectSessions(home, project);
	assert.equal(sessions.length, 1);
	const [session] = sessions;
	const priorBytes = readFileSync(session);
	const id = JSON.parse(priorBytes.toString("utf8").split("\n")[0]).id;
	assert(priorBytes.includes(outcome));

	const candidateEntryHash = install(candidate);
	assert.notEqual(candidateEntryHash, priorEntryHash);
	const upgraded = launch("upgraded", project, [], entry, { model: "other/fixture-model" });
	await watch(upgraded, "OpenFrost ready");
	await send(upgraded, "/resume");
	await watch(upgraded, prompts[0]);
	upgraded.pty.write("\r");
	await watch(upgraded, "Resumed session");
	await watch(upgraded, answers[0]);
	assert.equal(provider.requests.length, 1, "Reopen must send zero requests");
	await send(upgraded, prompts[1]);
	await watch(upgraded, "Share session history?");
	assert.equal(provider.requests.length, 1, "History requires consent at the new endpoint");
	upgraded.pty.write("\r");
	await watch(upgraded, answers[1]);
	await watch(upgraded, "Last turn: saved");
	await quit(upgraded);
	const candidateBytes = readFileSync(session);
	assert.deepEqual(candidateBytes.subarray(0, priorBytes.length), priorBytes);
	const skillsPath = join(dirname(session), "skills.json");
	const skills = readFileSync(skillsPath);
	assert(skills.includes(outcome), "Candidate must retain the draft derived from the verified outcome");

	assert.equal(install(prior), priorEntryHash);
	const rolledBack = launch("rolled back", project, ["--session", id], entry);
	const screen = new VirtualTerminal(120, 40);
	rolledBack.pty.onData((data) => screen.write(data));
	await watch(rolledBack, answers[1]);
	await watch(rolledBack, "Last turn: saved");
	assert.equal(provider.requests.length, 2);
	await send(rolledBack, "/outcomes");
	const outcomeVisible = () => screen.getViewport().some((line) => line.includes(outcome));
	await until(outcomeVisible, "Verified outcome visible after rollback", rolledBack);
	rolledBack.pty.write("\x1b");
	await until(() => !outcomeVisible(), "Outcome editor closed", rolledBack);
	const rollbackOffset = rolledBack.raw.length;
	await send(rolledBack, prompts[2]);
	await watch(rolledBack, answers[2]);
	await until(() => rolledBack.raw.slice(rollbackOffset).includes("Last turn: saved"), "New rollback turn saved", rolledBack);
	await quit(rolledBack);
	const rollbackBytes = readFileSync(session);
	assert.deepEqual(rollbackBytes.subarray(0, candidateBytes.length), candidateBytes);
	assert.deepEqual(readFileSync(skillsPath), skills);

	assert.equal(install(candidate), candidateEntryHash);
	const restored = launch("re-upgraded", project, ["--continue"], entry);
	await watch(restored, answers[2]);
	await watch(restored, "Last turn: saved");
	await quit(restored);

	provider.assertNoErrors();
	assert.deepEqual(projectSessions(home, project), [session]);
	const finalBytes = readFileSync(session);
	assert.deepEqual(finalBytes.subarray(0, rollbackBytes.length), rollbackBytes);
	const records = finalBytes.toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
	const ends = records.filter((record) => record.customType === "openfrost.turn-end.v1");
	assert.deepEqual(ends.map((end) => end.data.status), ["saved", "saved", "saved"]);
	assert.equal(new Set(ends.map((end) => end.data.turnId)).size, 3);
	assert.deepEqual(readFileSync(skillsPath), skills);
	assert.equal(provider.requests.length, 3);
	console.log("Same-prefix rollback passed. One session, three explicit requests, three saved turns, preserved outcome and skill draft.");
});
// As in the smoke CLI, ConPTY handles can outlive the verified child exits.
if (process.platform === "win32") process.stdout.write("", () => process.exit(0));
