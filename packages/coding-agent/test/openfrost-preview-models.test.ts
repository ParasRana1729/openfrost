import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AMD_TOKEN_FACTORY_ID, createPreviewModelRuntime } from "../src/openfrost/preview-models.ts";

const chatEntry = {
	id: "Fixture-Chat",
	name: "Fixture Chat",
	architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
	context_length: 32_768,
	providers: [{ streaming: true, reasoning: true }],
};
const key = "radeon-fixture-key";

describe("OpenFrost AMD model discovery", () => {
	let home: string;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "openfrost-models-"));
		vi.stubEnv("PI_OFFLINE", "1");
		vi.stubEnv("RADEON_API_KEY", key);
		vi.stubEnv("OPENAI_API_KEY", "other-configured-provider");
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		rmSync(home, { force: true, recursive: true });
	});

	it("lists AMD chat models on refresh and restores the catalog on reopen", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
			Response.json({
				data: [
					chatEntry,
					{
						...chatEntry,
						id: "Audio-Only",
						architecture: { input_modalities: ["text"], output_modalities: ["audio"] },
					},
					{ ...chatEntry, id: "No-Stream", providers: [{ streaming: false }] },
				],
			}),
		);
		vi.stubGlobal("fetch", fetch);
		const runtime = await createPreviewModelRuntime(home, AbortSignal.timeout(5_000));
		expect(runtime.getModels(AMD_TOKEN_FACTORY_ID)).toEqual([]);
		expect(fetch).not.toHaveBeenCalled();

		expect((await runtime.refresh()).errors.size).toBe(0);
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			"https://developer.amd.com.cn/radeon/api/v1/models",
			expect.objectContaining({ headers: { accept: "application/json", authorization: `Bearer ${key}` } }),
		);
		const model = runtime.getModel(AMD_TOKEN_FACTORY_ID, chatEntry.id);
		expect(model).toMatchObject({
			name: chatEntry.name,
			api: "openai-completions",
			contextWindow: 32_768,
			input: ["text", "image"],
			reasoning: true,
			compat: { maxTokensField: "max_tokens" },
		});
		expect(runtime.getAvailableSnapshot().filter((entry) => entry.provider === AMD_TOKEN_FACTORY_ID)).toEqual([
			model,
		]);
		expect(readFileSync(join(home, "models-store.json"), "utf8")).not.toContain(key);

		const reopened = await createPreviewModelRuntime(home, AbortSignal.timeout(5_000));
		expect(reopened.getModel(AMD_TOKEN_FACTORY_ID, chatEntry.id)).toEqual(model);
		expect((await reopened.refresh()).errors.size).toBe(0);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("keeps cached models on failure and replaces them after a successful refresh", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(Response.json({ data: [chatEntry] }))
			.mockResolvedValueOnce(new Response("fixture error", { status: 401 }))
			.mockResolvedValueOnce(Response.json({ data: [{ ...chatEntry, id: "Fixture-Chat\n" }] }))
			.mockResolvedValueOnce(Response.json({ data: [{ ...chatEntry, id: "Replacement-Chat" }] }));
		vi.stubGlobal("fetch", fetch);
		const runtime = await createPreviewModelRuntime(home, AbortSignal.timeout(5_000));
		const options = { providers: [AMD_TOKEN_FACTORY_ID], force: true };

		expect((await runtime.refresh(options)).errors.size).toBe(0);
		const rejected = await runtime.refresh(options);
		expect(rejected.errors.get(AMD_TOKEN_FACTORY_ID)?.message).toContain("401");
		expect(runtime.getModels(AMD_TOKEN_FACTORY_ID).map((model) => model.id)).toEqual([chatEntry.id]);

		const malformed = await runtime.refresh(options);
		expect(malformed.errors.get(AMD_TOKEN_FACTORY_ID)?.message).toContain("Invalid");
		expect(runtime.getModels(AMD_TOKEN_FACTORY_ID).map((model) => model.id)).toEqual([chatEntry.id]);

		expect((await runtime.refresh(options)).errors.size).toBe(0);
		expect(runtime.getModels(AMD_TOKEN_FACTORY_ID).map((model) => model.id)).toEqual(["Replacement-Chat"]);
	});

	it("does not request the AMD catalog without credentials", async () => {
		vi.stubEnv("RADEON_API_KEY", undefined);
		const fetch = vi.fn<typeof globalThis.fetch>();
		vi.stubGlobal("fetch", fetch);
		const runtime = await createPreviewModelRuntime(home, AbortSignal.timeout(5_000));
		expect((await runtime.refresh()).errors.size).toBe(0);
		expect(fetch).not.toHaveBeenCalled();
	});
});
