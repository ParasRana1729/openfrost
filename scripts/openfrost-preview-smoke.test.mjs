import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { evaluateTrialRequest, parseCli, startProvider, stripAnsi } from "./openfrost-preview-smoke.mjs";

test("ConPTY erased gaps separate picker labels from current checkmarks", () => {
	assert.match(stripAnsi("→ Trail\x1b[18X\x1b[18C✓"), /→ Trail +✓/);
	assert.match(stripAnsi("→ Chat only\x1b[X\x1b[C✓"), /→ Chat only +✓/);
	assert.equal(stripAnsi("→ TrailX✓"), "→ TrailX✓");
});

function sendRawRequest(url, { method = "GET", headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const target = new URL(url);
		const req = httpRequest(
			{
				hostname: target.hostname,
				port: target.port,
				path: `${target.pathname}${target.search}`,
				method,
				headers,
			},
			(res) => {
				const chunks = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () => {
					resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString("utf8") });
				});
			},
		);
		req.on("error", reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

function originOf(provider) {
	return new URL(provider.fixtureProvider.baseUrl).origin;
}

test("ignores unrelated loopback root probes without recording errors or model requests", async (t) => {
	const handled = [];
	const provider = await startProvider(async ({ req, res, prompt, turn }) => {
		handled.push({ url: req.url, prompt, turn });
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	});
	t.after(() => provider.close());

	const origin = originOf(provider);
	for (const probe of [
		{ method: "GET", path: "/" },
		{ method: "HEAD", path: "/" },
		{ method: "OPTIONS", path: "/" },
		{ method: "GET", path: "/?probe=1" },
	]) {
		const response = await sendRawRequest(`${origin}${probe.path}`, {
			method: probe.method,
			headers: { "user-agent": "loopback-port-monitor/1.0" },
		});
		assert.equal(response.statusCode, 404);
	}

	assert.equal(provider.requests.length, 0);
	assert.equal(handled.length, 0);
	provider.assertNoErrors();

	const completion = await sendRawRequest(`${origin}/v1/chat/completions`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${provider.fixtureProvider.apiKey}`,
		},
		body: JSON.stringify({ model: "fixture-model", messages: [{ role: "user", content: "hello" }] }),
	});
	const otherCompletion = await sendRawRequest(`${origin}/other/chat/completions`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${provider.modelsConfig.providers.other.apiKey}`,
		},
		body: JSON.stringify({ model: "fixture-model", messages: [{ role: "user", content: "switch" }] }),
	});
	assert.equal(otherCompletion.statusCode, 200);
	assert.equal(provider.requests.length, 2);
	assert.deepEqual(handled, [
		{ url: "/v1/chat/completions", prompt: "hello", turn: 1 },
		{ url: "/other/chat/completions", prompt: "switch", turn: 2 },
	]);
	provider.assertNoErrors();
});

test("still fails assertions for unexpected provider traffic", async (t) => {
	const unexpectedCases = [
		{
			name: "POST to root",
			path: "/",
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
			expected: /Unexpected URL: \//,
		},
		{
			name: "POST to unexpected provider path",
			path: "/v1/responses",
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
			expected: /Unexpected URL: \/v1\/responses/,
		},
		{
			name: "GET to model list endpoint",
			path: "/v1/models",
			method: "GET",
			headers: {},
			expected: /Unexpected URL: \/v1\/models/,
		},
		{
			name: "GET to completions endpoint",
			path: "/v1/chat/completions",
			method: "GET",
			headers: {},
			expected: /Unexpected method: GET \/v1\/chat\/completions/,
		},
		{
			name: "authenticated GET to root",
			path: "/",
			method: "GET",
			headers: { authorization: "Bearer fixture-secret-never-in-transcript" },
			expected: /Unexpected URL: \//,
		},
		{
			name: "OpenAI SDK header GET to root",
			path: "/",
			method: "GET",
			headers: { "x-stainless-lang": "js" },
			expected: /Unexpected URL: \//,
		},
		{
			name: "OpenAI User-Agent GET to root",
			path: "/",
			method: "GET",
			headers: { "user-agent": "OpenAI/JS 4.0.0" },
			expected: /Unexpected URL: \//,
		},
		{
			name: "GET to root with body",
			path: "/",
			method: "GET",
			headers: { "content-type": "application/json", "content-length": "2" },
			body: "{}",
			expected: /Unexpected URL: \//,
		},
		{
			name: "invalid JSON on completions endpoint",
			path: "/v1/chat/completions",
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{not-json",
			expected: SyntaxError,
		},
	];

	for (const testCase of unexpectedCases) {
		await t.test(testCase.name, async (sub) => {
			const provider = await startProvider(async () => {
				assert.fail("Unexpected request must not reach handleRequest");
			});
			sub.after(() => provider.close());

			await assert.rejects(() =>
				sendRawRequest(`${originOf(provider)}${testCase.path}`, {
					method: testCase.method,
					headers: testCase.headers,
					body: testCase.body,
				}),
			);
			assert.throws(() => provider.assertNoErrors(), testCase.expected);
			assert.equal(provider.requests.length, 0);
		});
	}
});

test("parseCli supports dual-mode core/recovery scenarios and learning trials", () => {
	const allParsed = parseCli(["/tmp/bundle.js", "/tmp/node-pty"]);
	assert.deepEqual(allParsed.scenarios, [
		"core",
		"core-no-learning",
		"recall",
		"skills",
		"reuse",
		"trials",
		"verify-outcome",
		"recovery",
		"recovery-no-learning",
	]);

	const subset = parseCli([
		"/tmp/bundle.js",
		"/tmp/node-pty",
		"/tmp/prior.js",
		"--scenario",
		"core-no-learning,trials",
		"--scenario",
		"recovery-no-learning",
	]);
	assert.equal(subset.priorEntry, "/tmp/prior.js");
	assert.deepEqual(subset.scenarios, ["core-no-learning", "trials", "recovery-no-learning"]);
});

test("the trial fixture requires one known procedure in user context", () => {
	const request = (role, content) => ({ messages: [{ role, content }] });
	const fix = "Close leaked test handles in afterEach.";
	assert.equal(evaluateTrialRequest(request("user", "The failure occurs at alpha/pool.ts:42.")), "NEEDS_PROJECT_CONTEXT");
	assert.equal(evaluateTrialRequest(request("system", fix)), "NEEDS_PROJECT_CONTEXT");
	assert.equal(evaluateTrialRequest(request("user", fix)), "VERIFIED_RESULT: " + fix);
	assert.throws(() => evaluateTrialRequest(request("user", fix + " Raise the pool connection limit to 8.")), /Conflicting/);
});
