import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createProvider, envApiKeyAuth, type Model, type RefreshModelsContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { ModelRuntime } from "../core/model-runtime.ts";

export const AMD_TOKEN_FACTORY_ID = "amd-token-factory";
const AMD_BASE_URL = "https://developer.amd.com.cn/radeon/api/v1";
const AMD_KEY_ENV = "RADEON_API_KEY";
const CATALOG_MAX_AGE_MS = 5 * 60 * 1000;
const catalogSchema = Type.Object({ data: Type.Array(Type.Unknown()) });
const entrySchema = Type.Object({
	id: Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:/-]*(?![\\s\\S])" }),
	name: Type.Optional(Type.String()),
	architecture: Type.Object({
		input_modalities: Type.Array(Type.String()),
		output_modalities: Type.Array(Type.String()),
	}),
	context_length: Type.Integer({ minimum: 1 }),
	providers: Type.Optional(
		Type.Array(
			Type.Object({
				streaming: Type.Optional(Type.Boolean()),
				reasoning: Type.Optional(Type.Boolean()),
			}),
		),
	),
});

function amdTokenFactoryProvider() {
	const provider = createProvider<"openai-completions">({
		id: AMD_TOKEN_FACTORY_ID,
		name: "AMD Radeon Token Factory",
		baseUrl: AMD_BASE_URL,
		auth: { apiKey: envApiKeyAuth("AMD Radeon Token Factory API key", [AMD_KEY_ENV]) },
		models: [],
		api: openAICompletionsApi(),
		fetchModels: async ({ credential, signal }) => {
			if (credential?.type !== "api_key") throw new Error(`Set ${AMD_KEY_ENV} to use AMD Radeon Token Factory.`);
			const response = await fetch(`${AMD_BASE_URL}/models`, {
				headers: { accept: "application/json", authorization: `Bearer ${credential.key}` },
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
			});
			if (!response.ok) throw new Error(`AMD Radeon Token Factory model catalog returned HTTP ${response.status}.`);
			const catalog: unknown = await response.json();
			if (!Value.Check(catalogSchema, catalog)) throw new Error("Invalid AMD Radeon Token Factory model catalog.");

			const models: Model<"openai-completions">[] = [];
			let validEntries = 0;
			for (const entry of catalog.data) {
				if (!Value.Check(entrySchema, entry)) continue;
				validEntries++;
				const { input_modalities: input, output_modalities: output } = entry.architecture;
				if (!input.includes("text") || !output.includes("text")) continue;
				if (entry.providers?.length && entry.providers.every((backend) => backend.streaming === false)) continue;
				const name = stripVTControlCharacters(entry.name ?? "")
					.replace(/\s+/gu, " ")
					.replace(/[\p{Cc}\p{Cf}]/gu, "")
					.trim();
				models.push({
					id: entry.id,
					name: name || entry.id,
					api: "openai-completions",
					provider: AMD_TOKEN_FACTORY_ID,
					baseUrl: AMD_BASE_URL,
					input: input.includes("image") ? ["text", "image"] : ["text"],
					reasoning: entry.providers?.some((backend) => backend.reasoning === true) ?? false,
					thinkingLevelMap: { minimal: null, high: null },
					contextWindow: entry.context_length,
					maxTokens: Math.min(entry.context_length, 8_192),
					// AMD lists usage in Token Factory points, while OpenFrost reports dollar costs.
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					compat: { maxTokensField: "max_tokens", supportsDeveloperRole: false, supportsStore: false },
				});
			}
			if (catalog.data.length > 0 && validEntries === 0) {
				throw new Error("Invalid AMD Radeon Token Factory model catalog entries.");
			}
			return models;
		},
	});
	const refreshModels = provider.refreshModels;
	return {
		...provider,
		async refreshModels(context: RefreshModelsContext) {
			if (context.allowNetwork) {
				// The cache was restored in the offline phase. Never send an alternate endpoint's key to AMD.
				if (context.baseUrl?.replace(/\/$/u, "") !== AMD_BASE_URL) return;
				const checkedAt = context.stored?.checkedAt;
				if (!context.force && checkedAt !== undefined && Date.now() - checkedAt < CATALOG_MAX_AGE_MS) return;
			}
			await refreshModels?.(context);
		},
	};
}

export function createPreviewModelRuntime(agentDir: string, signal: AbortSignal): Promise<ModelRuntime> {
	return ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		allowModelNetwork: false,
		directCatalogProviders: [amdTokenFactoryProvider()],
		signal,
	});
}
