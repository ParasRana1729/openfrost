import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AuthContext, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

async function loadModulesWithDisabledCommands() {
	vi.resetModules();
	const resolveConfigValue = await import("../src/core/resolve-config-value.ts");
	resolveConfigValue.disableConfigCommands();
	const [authStorage, providerComposer, modelConfig, modelRuntime, modelRegistry, authCheck, cliArgs] =
		await Promise.all([
			import("../src/core/auth-storage.ts"),
			import("../src/core/provider-composer.ts"),
			import("../src/core/model-config.ts"),
			import("../src/core/model-runtime.ts"),
			import("../src/core/model-registry.ts"),
			import("../src/cli/auth-check.ts"),
			import("../src/cli/args.ts"),
		]);
	return {
		resolveConfigValue,
		authStorage,
		providerComposer,
		modelConfig,
		modelRuntime,
		modelRegistry,
		authCheck,
		cliArgs,
	};
}

function toPosixPath(path: string): string {
	return path.replace(/\\/g, "/").replace(/"/g, '\\"');
}

describe("disabled shell-backed config commands", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-disabled-commands-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		vi.resetModules();
		vi.restoreAllMocks();
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true });
	});

	test("disables command resolution and clears pre-cached commands while keeping literal and env values", async () => {
		vi.resetModules();
		const resolveConfigValue = await import("../src/core/resolve-config-value.ts");
		const markerFile = join(tempDir, "ran.txt");
		const command = `!sh -c 'echo ran > "${toPosixPath(markerFile)}"; echo cached-secret'`;

		expect(resolveConfigValue.isConfigCommandsEnabled()).toBe(true);
		expect(resolveConfigValue.resolveConfigValue(command)).toBe("cached-secret");
		expect(readFileSync(markerFile, "utf-8").trim()).toBe("ran");
		rmSync(markerFile);

		resolveConfigValue.disableConfigCommands();
		expect(resolveConfigValue.isConfigCommandsEnabled()).toBe(false);

		expect(resolveConfigValue.resolveConfigValue(command)).toBeUndefined();
		expect(resolveConfigValue.resolveConfigValueUncached(command)).toBeUndefined();
		expect(resolveConfigValue.isConfigValueConfigured(command)).toBe(false);
		expect(() => resolveConfigValue.resolveConfigValueOrThrow(command, "test key")).toThrow(
			"Shell-backed configuration is disabled.",
		);
		expect(() => resolveConfigValue.resolveHeadersOrThrow({ "x-secret": command }, "test")).toThrow(
			"Shell-backed configuration is disabled.",
		);
		expect(resolveConfigValue.resolveHeaders({ "x-secret": command, "x-ok": "literal" })).toEqual({
			"x-ok": "literal",
		});
		expect(existsSync(markerFile)).toBe(false);

		process.env.TEST_DISABLED_CMD_ENV = "env-secret";
		try {
			expect(resolveConfigValue.resolveConfigValue("literal-secret")).toBe("literal-secret");
			expect(resolveConfigValue.resolveConfigValue("$TEST_DISABLED_CMD_ENV")).toBe("env-secret");
			expect(resolveConfigValue.resolveConfigValue("$!escaped-literal")).toBe("!escaped-literal");
			expect(resolveConfigValue.isConfigValueConfigured("$TEST_DISABLED_CMD_ENV")).toBe(true);
			expect(resolveConfigValue.isConfigValueConfigured("$!escaped-literal")).toBe(true);
		} finally {
			delete process.env.TEST_DISABLED_CMD_ENV;
		}
	});

	test("AuthStorage and ReadOnlyAuthStorage treat stored command keys as unavailable without executing them", async () => {
		const { authStorage, modelRuntime, modelRegistry, authCheck, cliArgs } = await loadModulesWithDisabledCommands();
		const markerFile = join(tempDir, "stored-cmd.txt");
		const command = `!sh -c 'echo ran > "${toPosixPath(markerFile)}"; echo secret'`;
		const authPath = join(tempDir, "auth.json");
		const modelsPath = join(tempDir, "models.json");

		process.env.TEST_STORED_ENV_KEY = "env-stored-secret";
		try {
			writeFileSync(
				authPath,
				JSON.stringify({
					"cmd-stored": { type: "api_key", key: command },
					"lit-stored": { type: "api_key", key: "literal-stored-secret" },
					"env-stored": { type: "api_key", key: "$TEST_STORED_ENV_KEY" },
					"scoped-stored": {
						type: "api_key",
						key: "$SCOPED_KEY",
						env: { SCOPED_KEY: "scoped-stored-secret" },
					},
				}),
			);
			writeFileSync(
				modelsPath,
				JSON.stringify({
					providers: {
						"cmd-stored": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							models: [{ id: "m1" }],
						},
						"lit-stored": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							models: [{ id: "m1" }],
						},
						"env-stored": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							models: [{ id: "m1" }],
						},
						"scoped-stored": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							models: [{ id: "m1" }],
						},
					},
				}),
			);

			const rwStore = authStorage.AuthStorage.create(authPath);
			const roStore = new authStorage.ReadOnlyAuthStorage(authPath);

			expect(await rwStore.read("cmd-stored")).toEqual({ type: "api_key", key: undefined });
			expect(await roStore.read("cmd-stored")).toEqual({ type: "api_key", key: undefined });
			expect(await roStore.read("lit-stored")).toEqual({ type: "api_key", key: "literal-stored-secret" });
			expect(await roStore.read("env-stored")).toEqual({ type: "api_key", key: "env-stored-secret" });
			expect(await roStore.read("scoped-stored")).toEqual({
				type: "api_key",
				key: "scoped-stored-secret",
				env: { SCOPED_KEY: "scoped-stored-secret" },
			});
			expect(existsSync(markerFile)).toBe(false);

			const runtime = await modelRuntime.ModelRuntime.create({
				credentials: rwStore,
				modelsPath,
				modelsStore: new InMemoryModelsStore(),
				allowModelNetwork: false,
			});
			const registry = new modelRegistry.ModelRegistry(runtime);

			expect(runtime.hasConfiguredAuth("cmd-stored")).toBe(false);
			expect(await runtime.checkAuth("cmd-stored")).toBeUndefined();
			expect(runtime.getProviderAuthStatus("cmd-stored")).toEqual({ configured: false, source: "stored" });
			expect(registry.getAvailable().some((model) => model.provider === "cmd-stored")).toBe(false);

			for (const providerId of ["lit-stored", "env-stored", "scoped-stored"]) {
				expect(runtime.hasConfiguredAuth(providerId)).toBe(true);
				expect(runtime.getProviderAuthStatus(providerId)).toEqual({ configured: true, source: "stored" });
				expect(registry.getAvailable().some((model) => model.provider === providerId)).toBe(true);
			}

			const roRuntime = await modelRuntime.ModelRuntime.create({
				credentials: roStore,
				modelsPath,
				modelsStore: new InMemoryModelsStore(),
				allowModelNetwork: false,
			});
			expect(
				await authCheck.checkProviderAuth(cliArgs.parseArgs(["--provider", "cmd-stored"]), roRuntime, {
					refresh: true,
				}),
			).toEqual({
				status: "not_ready",
				provider: "cmd-stored",
				reason: "credentials_not_configured",
			});
			expect(
				await authCheck.checkProviderAuth(cliArgs.parseArgs(["--provider", "lit-stored"]), roRuntime, {
					refresh: true,
				}),
			).toEqual({
				status: "ready",
				provider: "lit-stored",
				authType: "api_key",
			});
			expect(existsSync(markerFile)).toBe(false);
		} finally {
			delete process.env.TEST_STORED_ENV_KEY;
		}
	});

	test("marks disabled shell-backed models.json and extension keys unavailable while keeping supported keys and async auth context", async () => {
		const { authStorage, providerComposer, modelConfig, modelRuntime, modelRegistry } =
			await loadModulesWithDisabledCommands();
		const modelsPath = join(tempDir, "models.json");
		const authPath = join(tempDir, "auth.json");
		writeFileSync(authPath, JSON.stringify({ "stored-overrides-cmd": { type: "api_key", key: "stored-key" } }));
		process.env.TEST_SUPPORTED_MODELS_ENV = "env-key";
		try {
			writeFileSync(
				modelsPath,
				JSON.stringify({
					providers: {
						"cmd-key": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							apiKey: "!echo secret",
							authHeader: true,
							models: [{ id: "m1" }],
						},
						"stored-overrides-cmd": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							apiKey: "!echo secret",
							models: [{ id: "m1" }],
						},
						"env-key": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							apiKey: "$TEST_SUPPORTED_MODELS_ENV",
							models: [{ id: "m1" }],
						},
					},
				}),
			);

			const runtime = await modelRuntime.ModelRuntime.create({
				authPath,
				modelsPath,
				modelsStore: new InMemoryModelsStore(),
				allowModelNetwork: false,
			});
			runtime.registerProvider("ext-cmd-key", {
				baseUrl: "https://example.test/v1",
				api: "openai-completions",
				apiKey: "!echo ext-secret",
				models: [
					{
						id: "m1",
						name: "m1",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 1000,
						maxTokens: 100,
					},
				],
			});
			await runtime.refresh({ allowNetwork: false });
			const registry = new modelRegistry.ModelRegistry(runtime);

			for (const providerId of ["cmd-key", "ext-cmd-key"]) {
				expect(runtime.hasConfiguredAuth(providerId)).toBe(false);
				expect(await runtime.checkAuth(providerId)).toBeUndefined();
				expect(runtime.getProviderAuthStatus(providerId)).toEqual({ configured: false });
				expect(registry.getAvailable().some((model) => model.provider === providerId)).toBe(false);
				expect(await registry.getApiKeyForProvider(providerId)).toBeUndefined();
				await expect(runtime.getAuth(providerId)).rejects.toMatchObject({
					code: "auth",
					cause: expect.objectContaining({ message: "Shell-backed configuration is disabled." }),
				});
				const model = registry.find(providerId, "m1")!;
				expect(await registry.getApiKeyAndHeaders(model)).toEqual({
					ok: false,
					error: "Shell-backed configuration is disabled.",
				});
			}

			expect(runtime.hasConfiguredAuth("stored-overrides-cmd")).toBe(true);
			expect(runtime.getProviderAuthStatus("stored-overrides-cmd")).toEqual({
				configured: true,
				source: "stored",
			});
			expect(await registry.getApiKeyForProvider("stored-overrides-cmd")).toBe("stored-key");

			expect(runtime.hasConfiguredAuth("env-key")).toBe(true);
			expect(runtime.getProviderAuthStatus("env-key")).toEqual({
				configured: true,
				source: "environment",
				label: "TEST_SUPPORTED_MODELS_ENV",
			});
			expect(await registry.getApiKeyForProvider("env-key")).toBe("env-key");

			// Preserve async AuthContext.env resolution for supported env-backed keys and headers.
			const asyncConfigPath = join(tempDir, "async-models.json");
			writeFileSync(
				asyncConfigPath,
				JSON.stringify({
					providers: {
						"async-provider": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							apiKey: "$ASYNC_CTX_KEY",
							headers: { "x-async": "$ASYNC_CTX_HEADER" },
							models: [{ id: "m1" }],
						},
					},
				}),
			);
			const config = await modelConfig.ModelConfig.load(asyncConfigPath);
			const composed = providerComposer.composeModelProvider("async-provider", undefined, config, undefined);
			const asyncCtx: AuthContext = {
				env: async (name) => {
					await Promise.resolve();
					if (name === "ASYNC_CTX_KEY") return "async-secret-key";
					if (name === "ASYNC_CTX_HEADER") return "async-header-value";
					return undefined;
				},
				fileExists: async () => false,
			};
			const signal = new AbortController().signal;
			expect(await composed.auth.apiKey?.check?.({ ctx: asyncCtx, signal })).toEqual({
				type: "api_key",
				source: "configured API key",
			});
			expect(await composed.auth.apiKey?.resolve({ ctx: asyncCtx, signal })).toEqual({
				auth: { apiKey: "async-secret-key", headers: { "x-async": "async-header-value" } },
				source: "configured API key",
			});
			// Also verify credentials store untouched
			expect(await authStorage.AuthStorage.inMemory().list()).toEqual([]);
		} finally {
			delete process.env.TEST_SUPPORTED_MODELS_ENV;
		}
	});

	test("marks providers and models with disabled shell-backed required headers unavailable consistently", async () => {
		const { authStorage, modelRuntime, modelRegistry } = await loadModulesWithDisabledCommands();
		const modelsPath = join(tempDir, "models.json");
		const authPath = join(tempDir, "auth.json");
		writeFileSync(
			authPath,
			JSON.stringify({
				"stored-with-cmd-header": { type: "api_key", key: "stored-key" },
				anthropic: {
					type: "oauth",
					access: "oauth-access",
					refresh: "oauth-refresh",
					expires: Date.now() + 60_000,
				},
				"openai-codex": {
					type: "oauth",
					access: "codex-access",
					refresh: "codex-refresh",
					expires: Date.now() + 60_000,
				},
			}),
		);
		process.env.OPENAI_API_KEY = "ambient-openai-key";
		try {
			writeFileSync(
				modelsPath,
				JSON.stringify({
					providers: {
						"literal-with-cmd-header": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							apiKey: "literal-key",
							headers: { "x-required": "!echo header-secret" },
							models: [{ id: "m1" }],
						},
						"stored-with-cmd-header": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							headers: { "x-required": "!echo header-secret" },
							models: [{ id: "m1" }],
						},
						"keyless-with-cmd-header": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							headers: { "x-required": "!echo header-secret" },
							models: [{ id: "m1" }],
						},
						openai: {
							headers: { "x-required": "!echo header-secret" },
						},
						anthropic: {
							headers: { "x-required": "!echo header-secret" },
						},
						"openai-codex": {
							headers: { "x-required": "!echo header-secret" },
						},
						"per-model-header": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							apiKey: "literal-key",
							models: [
								{ id: "blocked", headers: { "x-model": "!echo model-secret" } },
								{ id: "allowed", headers: { "x-model": "literal-header" } },
							],
						},
						"override-model-header": {
							baseUrl: "https://example.test/v1",
							api: "openai-completions",
							apiKey: "literal-key",
							models: [{ id: "blocked" }, { id: "allowed" }],
							modelOverrides: {
								blocked: { headers: { "x-override": "!echo override-secret" } },
							},
						},
					},
				}),
			);

			const runtime = await modelRuntime.ModelRuntime.create({
				credentials: authStorage.AuthStorage.create(authPath),
				modelsPath,
				modelsStore: new InMemoryModelsStore(),
				allowModelNetwork: false,
			});
			runtime.registerProvider("ext-cmd-header", {
				baseUrl: "https://example.test/v1",
				api: "openai-completions",
				apiKey: "literal-key",
				headers: { "x-required": "!echo ext-header-secret" },
				models: [
					{
						id: "m1",
						name: "m1",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 1000,
						maxTokens: 100,
					},
				],
			});
			const registry = new modelRegistry.ModelRegistry(runtime);
			// Registration rebuilds the model snapshot before its background refresh completes.
			expect(
				registry
					.getAvailable()
					.filter((model) => model.provider === "per-model-header")
					.map((model) => model.id),
			).toEqual(["allowed"]);
			await runtime.refresh({ allowNetwork: false });

			for (const providerId of ["literal-with-cmd-header", "keyless-with-cmd-header", "openai", "ext-cmd-header"]) {
				expect(runtime.hasConfiguredAuth(providerId)).toBe(false);
				expect(await runtime.checkAuth(providerId)).toBeUndefined();
				expect(runtime.getProviderAuthStatus(providerId)).toEqual({ configured: false });
				expect(registry.getAvailable().some((model) => model.provider === providerId)).toBe(false);
				const model = runtime.getModels(providerId)[0]!;
				expect(await registry.getApiKeyAndHeaders(model)).toEqual({
					ok: false,
					error: "Shell-backed configuration is disabled.",
				});
			}

			for (const providerId of ["stored-with-cmd-header", "anthropic", "openai-codex"]) {
				expect(runtime.hasConfiguredAuth(providerId)).toBe(false);
				expect(await runtime.checkAuth(providerId)).toBeUndefined();
				expect(runtime.getProviderAuthStatus(providerId)).toEqual({ configured: false, source: "stored" });
				expect(registry.getAvailable().some((model) => model.provider === providerId)).toBe(false);
				const model = runtime.getModels(providerId)[0]!;
				expect(await registry.getApiKeyAndHeaders(model)).toEqual({
					ok: false,
					error: "Shell-backed configuration is disabled.",
				});
			}

			// Model-level disabled header excludes only the affected model and rejects requests for it.
			expect(
				registry
					.getAvailable()
					.filter((model) => model.provider === "per-model-header")
					.map((model) => model.id),
			).toEqual(["allowed"]);
			expect(await registry.getApiKeyAndHeaders(registry.find("per-model-header", "blocked")!)).toEqual({
				ok: false,
				error: "Shell-backed configuration is disabled.",
			});
			expect(await registry.getApiKeyAndHeaders(registry.find("per-model-header", "allowed")!)).toEqual({
				ok: true,
				apiKey: "literal-key",
				headers: { "x-model": "literal-header" },
			});

			expect(
				registry
					.getAvailable()
					.filter((model) => model.provider === "override-model-header")
					.map((model) => model.id),
			).toEqual(["allowed"]);
			expect(await registry.getApiKeyAndHeaders(registry.find("override-model-header", "blocked")!)).toEqual({
				ok: false,
				error: "Shell-backed configuration is disabled.",
			});
			expect(await registry.getApiKeyAndHeaders(registry.find("override-model-header", "allowed")!)).toEqual({
				ok: true,
				apiKey: "literal-key",
			});
		} finally {
			delete process.env.OPENAI_API_KEY;
		}
	});

	test("normal Pi retains shell-backed keys, headers, and ReadOnlyAuthStorage behavior when not disabled", async () => {
		vi.resetModules();
		const [resolveConfigValue, authStorage, providerComposer, modelRuntime, modelRegistry] = await Promise.all([
			import("../src/core/resolve-config-value.ts"),
			import("../src/core/auth-storage.ts"),
			import("../src/core/provider-composer.ts"),
			import("../src/core/model-runtime.ts"),
			import("../src/core/model-registry.ts"),
		]);
		expect(resolveConfigValue.isConfigCommandsEnabled()).toBe(true);

		const authPath = join(tempDir, "normal-auth.json");
		const modelsPath = join(tempDir, "normal-models.json");
		writeFileSync(authPath, JSON.stringify({ "stored-cmd": { type: "api_key", key: "!echo stored-cmd-secret" } }));
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"config-cmd": {
						baseUrl: "https://example.test/v1",
						api: "openai-completions",
						apiKey: "!echo config-cmd-key",
						headers: { "x-cmd": "!echo config-cmd-header" },
						models: [{ id: "m1" }],
					},
					"stored-cmd": {
						baseUrl: "https://example.test/v1",
						api: "openai-completions",
						models: [{ id: "m1" }],
					},
				},
			}),
		);

		const roStore = new authStorage.ReadOnlyAuthStorage(authPath);
		expect(await roStore.read("stored-cmd")).toEqual({ type: "api_key", key: "!echo stored-cmd-secret" });

		expect(providerComposer.configuredRequestAuthStatus({ apiKey: "!echo config-cmd-key" }, undefined)).toEqual({
			configured: true,
			source: "models_json_command",
		});

		const runtime = await modelRuntime.ModelRuntime.create({
			credentials: authStorage.AuthStorage.create(authPath),
			modelsPath,
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
		});
		const registry = new modelRegistry.ModelRegistry(runtime);

		expect(runtime.hasConfiguredAuth("config-cmd")).toBe(true);
		expect(runtime.getProviderAuthStatus("config-cmd")).toEqual({
			configured: true,
			source: "models_json_command",
		});
		expect(await registry.getApiKeyAndHeaders(registry.find("config-cmd", "m1")!)).toEqual({
			ok: true,
			apiKey: "config-cmd-key",
			headers: { "x-cmd": "config-cmd-header" },
		});
		expect(runtime.hasConfiguredAuth("stored-cmd")).toBe(true);
		expect(await registry.getApiKeyForProvider("stored-cmd")).toBe("stored-cmd-secret");
	});
});
