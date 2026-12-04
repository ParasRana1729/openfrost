// #79: a stale heartbeat must not transfer a live writer's project, even with a legacy Windows marker.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { projectSessions, quit, send, sendStreamResponse, startProvider, until, watch, withScenario } from "./openfrost-preview-smoke.mjs";

const [candidate, ptyModule, legacyBundle] = process.argv.slice(2);
assert(candidate && ptyModule, "Pass the installed candidate, node-pty directory and optionally an installed PID:UUID preview.");
const { spawn } = createRequire(import.meta.url)(resolve(ptyModule));
const preload = new URL("./fixtures/openfrost-append-fault.mjs", import.meta.url).href;

for (const format of ["pipe", "legacy"]) {
	let parkNext = true;
	function spawnPreview(exe, args, options) {
		if (!parkNext) return spawn(exe, args, options);
		parkNext = false;
		return spawn(exe, ["--import", preload, ...args], {
			...options, env: { ...options.env, OPENFROST_FIXTURE_FAULT: "park-at-acceptance" },
		});
	}
	await withScenario(`stale-${format}`, spawnPreview, candidate, async ({ root, home, launch, writeModels, cleanups }) => {
		const project = join(root, "project");
		mkdirSync(project);
		const provider = await startProvider(({ res, turn }) => sendStreamResponse(res, turn, { answer: "PRESERVED_ANSWER" }));
		cleanups.push(provider.close);
		writeModels(provider.modelsConfig);
		const writer = launch("writer", project, [], format === "legacy" ? legacyBundle ?? candidate : candidate);
		await watch(writer, "OpenFrost ready");
		await send(writer, "Save this baseline");
		await watch(writer, "Last turn: saved");
		await send(writer, "Interrupt before dispatch");
		await until(() => existsSync(join(home, "fault-hit")), "Writer parked after durable acceptance", writer);

		const [file] = projectSessions(home, project);
		const original = readFileSync(file);
		const lock = `${dirname(file)}.lock`;
		const owner = join(lock, "owner");
		let marker = readFileSync(owner, "utf8");
		const [pid, uuid, pipe] = marker.split(":");
		assert.equal(Number(pid), writer.pty.pid);
		assert.match(uuid, /^[0-9a-f-]{36}$/);
		if (format === "legacy" && !legacyBundle) {
			// PR CI has only the candidate. Present the exact older disk record while the writer is parked.
			marker = `${pid}:${uuid}`;
			writeFileSync(owner, marker);
		} else if (format === "legacy") {
			assert.equal(marker, `${pid}:${uuid}`);
		} else {
			assert.match(pipe, /^openfrost-owner-/);
		}
		await until(() => Date.now() - statSync(lock).mtimeMs > 10_500, "Live lock past its 10-second lease", writer, 15_000);
		const denied = launch("competing opener", project, ["--continue"]);
		await until(() => denied.exit !== undefined, "Competing opener exited", denied);
		assert.notEqual(denied.exit.exitCode, 0);
		assert.match(denied.raw, /project is open in another preview/i);
		assert.equal(writer.exit, undefined);
		assert.equal(readFileSync(owner, "utf8"), marker);
		assert.deepEqual(readFileSync(file), original);
		assert.equal(provider.requests.length, 1);

		process.kill(writer.pty.pid, "SIGKILL");
		await until(() => writer.exit !== undefined, "Writer exited", writer);
		assert.equal(readFileSync(owner, "utf8"), marker, "Recovery must start with the abandoned lock still present");
		const resumed = launch("after writer exit", project, ["--continue"]);
		await watch(resumed, "Last turn: interrupted");
		await watch(resumed, "PRESERVED_ANSWER");
		assert.notEqual(readFileSync(owner, "utf8"), marker);
		await quit(resumed);
		assert.deepEqual(projectSessions(home, project), [file]);
		assert(readFileSync(file).subarray(0, original.length).equals(original));
		assert.equal(provider.requests.length, 1, "Reopen must not replay the interrupted prompt");
		provider.assertNoErrors();
		console.log(`${format}: live takeover refused; abandoned lock recovered, transcript preserved, zero replay`);
	});
}
process.stdout.write("", () => process.exit(0));
