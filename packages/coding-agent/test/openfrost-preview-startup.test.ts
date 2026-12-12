import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { type Api, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import type * as PiTui from "@earendil-works/pi-tui";
import type { Terminal } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../src/config.ts";
import type * as HttpDispatcherModule from "../src/core/http-dispatcher.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import type { SettingsManager } from "../src/core/settings-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { startOpenFrost } from "../src/openfrost/preview.ts";
import type * as OpenFrostStorageModule from "../src/openfrost/storage.ts";

const { FakeTerminal, configureHttpDispatcherSpy, openProjectStorageSpy, recoverProjectSessionsSpy } = vi.hoisted(
	() => {
		class FakeTerminal implements Terminal {
			start(): void {}
			stop(): void {}
			async drainInput(): Promise<void> {}
			write(_data: string): void {}
			get columns(): number {
				return 80;
			}
			get rows(): number {
				return 24;
			}
			get kittyProtocolActive(): boolean {
				return false;
			}
			moveBy(): void {}
			hideCursor(): void {}
			showCursor(): void {}
			clearLine(): void {}
			clearFromCursor(): void {}
			clearScreen(): void {}
			setTitle(): void {}
			setProgress(): void {}
			setProgramStatus(): void {}
		}

		return {
			FakeTerminal,
			configureHttpDispatcherSpy: vi.fn<(timeoutMs?: number) => void>(),
			openProjectStorageSpy: vi.fn<typeof OpenFrostStorageModule.openProjectStorage>(),
			recoverProjectSessionsSpy: vi.fn<typeof OpenFrostStorageModule.recoverProjectSessions>(),
		};
	},
);

vi.mock("@earendil-works/pi-tui", async (importOriginal) => ({
	...(await importOriginal<typeof PiTui>()),
	ProcessTerminal: FakeTerminal,
}));

vi.mock("../src/core/http-dispatcher.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof HttpDispatcherModule>();
	configureHttpDispatcherSpy.mockImplementation((timeoutMs) => actual.configureHttpDispatcher(timeoutMs));
	return {
		...actual,
		configureHttpDispatcher: configureHttpDispatcherSpy,
	};
});

vi.mock("../src/openfrost/storage.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof OpenFrostStorageModule>();
	openProjectStorageSpy.mockImplementation((home, cwd, options) => actual.openProjectStorage(home, cwd, options));
	recoverProjectSessionsSpy.mockImplementation((directory, options) =>
		actual.recoverProjectSessions(directory, options),
	);
	return {
		...actual,
		openProjectStorage: openProjectStorageSpy,
		recoverProjectSessions: recoverProjectSessionsSpy,
	};
});

function errnoError(code: string, message: string): NodeJS.ErrnoException {
	return Object.assign(new Error(message), { code });
}

describe("OpenFrost preview startup", () => {
	const originalCwd = process.cwd();
	const savedEnv = {
		OPENFROST_PREVIEW_HOME: process.env.OPENFROST_PREVIEW_HOME,
		ENV_AGENT_DIR: process.env[ENV_AGENT_DIR],
		ENV_SESSION_DIR: process.env[ENV_SESSION_DIR],
		PI_OFFLINE: process.env.PI_OFFLINE,
		PI_SKIP_VERSION_CHECK: process.env.PI_SKIP_VERSION_CHECK,
	};
	const originalStdinIsTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	const originalStdoutIsTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

	let tempRoot: string;
	let projectDir: string;
	let homeDir: string;
	let chmodRestoreDirs: string[];

	beforeEach(() => {
		tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openfrost-preview-startup-")));
		projectDir = join(tempRoot, "project");
		homeDir = join(tempRoot, "home");
		chmodRestoreDirs = [];
		mkdirSync(projectDir, { recursive: true });
		process.chdir(projectDir);
		process.env.OPENFROST_PREVIEW_HOME = homeDir;
		Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
		Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
		configureHttpDispatcherSpy.mockClear();
		openProjectStorageSpy.mockClear();
		recoverProjectSessionsSpy.mockClear();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		initTheme("dark");
		process.chdir(originalCwd);
		for (const dir of chmodRestoreDirs.reverse()) {
			try {
				chmodSync(dir, 0o700);
			} catch {
				// Ignore cleanup permission restoration errors if directory no longer exists.
			}
		}
		if (savedEnv.OPENFROST_PREVIEW_HOME === undefined) delete process.env.OPENFROST_PREVIEW_HOME;
		else process.env.OPENFROST_PREVIEW_HOME = savedEnv.OPENFROST_PREVIEW_HOME;
		if (savedEnv.ENV_AGENT_DIR === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = savedEnv.ENV_AGENT_DIR;
		if (savedEnv.ENV_SESSION_DIR === undefined) delete process.env[ENV_SESSION_DIR];
		else process.env[ENV_SESSION_DIR] = savedEnv.ENV_SESSION_DIR;
		if (savedEnv.PI_OFFLINE === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = savedEnv.PI_OFFLINE;
		if (savedEnv.PI_SKIP_VERSION_CHECK === undefined) delete process.env.PI_SKIP_VERSION_CHECK;
		else process.env.PI_SKIP_VERSION_CHECK = savedEnv.PI_SKIP_VERSION_CHECK;

		if (originalStdinIsTty) Object.defineProperty(process.stdin, "isTTY", originalStdinIsTty);
		else delete (process.stdin as { isTTY?: boolean }).isTTY;
		if (originalStdoutIsTty) Object.defineProperty(process.stdout, "isTTY", originalStdoutIsTty);
		else delete (process.stdout as { isTTY?: boolean }).isTTY;

		rmSync(tempRoot, { recursive: true, force: true });
	});

	it.each([
		["15;0", "openfrost-dark"],
		["0;15", "openfrost-light"],
	])("renders the OpenFrost header with the palette for COLORFGBG=%s", async (colorFgBg, expectedTheme) => {
		vi.stubEnv("COLORFGBG", colorFgBg);
		const write = vi.spyOn(FakeTerminal.prototype, "write");
		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			try {
				await this.init();
				expect(theme.name).toBe(expectedTheme);
				const output = write.mock.calls.map(([data]) => stripVTControlCharacters(data)).join("");
				expect(output).toContain("Setup required");
				expect(output).not.toContain("OpenFrost ready");
				expect(output).toMatch(/\/resume\s+Resume session/);
				expect(output).toMatch(/\/model\s+Choose model/);
				expect(output).toMatch(/\/jobs\s+Review reports/);
				expect(output).toContain("project");
				expect(output).toContain("❯");
				expect(output).toContain("Draft a message…");
			} finally {
				this.stop();
			}
		});

		await startOpenFrost([]);
	});

	it("resolves HTTP idle timeout 30_000 once via SettingsManager so startup dispatcher, TUI, and SDK agree", async () => {
		let tuiSettingsTimeout: number | undefined;
		let sdkTimeoutMs: number | undefined;

		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			const internal = this as unknown as {
				settingsManager: SettingsManager;
				session: {
					modelRuntime: { streamSimple: (...args: unknown[]) => unknown };
					agent: {
						streamFunction: (model: Model<Api>, context: { messages: [] }, options: unknown) => Promise<unknown>;
					};
				};
				applyRuntimeSettings: () => void;
				stop: () => void;
			};
			tuiSettingsTimeout = internal.settingsManager.getHttpIdleTimeoutMs();
			internal.applyRuntimeSettings();

			vi.spyOn(internal.session.modelRuntime, "streamSimple").mockImplementation((_model, _context, options) => {
				sdkTimeoutMs = (options as { timeoutMs?: number } | undefined)?.timeoutMs;
				const stream = createAssistantMessageEventStream();
				stream.end({
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					api: "openai-completions",
					provider: "fixture",
					model: "fixture-model",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				});
				return stream;
			});

			const dummyModel: Model<Api> = {
				id: "fixture-model",
				name: "Fixture Model",
				api: "openai-completions",
				provider: "fixture",
				baseUrl: "https://fixture.invalid/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 16384,
				maxTokens: 2048,
			};
			await internal.session.agent.streamFunction(dummyModel, { messages: [] }, {});
			internal.stop();
		});

		await startOpenFrost([]);

		expect(configureHttpDispatcherSpy.mock.calls.map(([timeoutMs]) => timeoutMs)).toEqual([30_000, 30_000]);
		expect(tuiSettingsTimeout).toBe(30_000);
		expect(sdkTimeoutMs).toBe(30_000);
	});

	it("explains how to recover when OPENFROST_PREVIEW_HOME or its projects parent is a file", async () => {
		const fileHome = join(tempRoot, "home-file");
		writeFileSync(fileHome, "not-a-directory");
		process.env.OPENFROST_PREVIEW_HOME = fileHome;

		await expect(startOpenFrost([])).rejects.toThrow(/OPENFROST_PREVIEW_HOME.*writable directory/i);

		const projectsAsFileHome = join(tempRoot, "home-with-projects-file");
		mkdirSync(projectsAsFileHome, { recursive: true });
		writeFileSync(join(projectsAsFileHome, "projects"), "not-a-directory");
		process.env.OPENFROST_PREVIEW_HOME = projectsAsFileHome;

		await expect(startOpenFrost([])).rejects.toThrow(/OPENFROST_PREVIEW_HOME.*writable directory/i);
	});

	it.each(["EACCES", "EPERM", "EROFS", "EEXIST"] as const)(
		"translates %s during openProjectStorage into an actionable OPENFROST_PREVIEW_HOME message",
		async (code) => {
			const originalError = errnoError(code, `${code}: permission denied`);
			openProjectStorageSpy.mockImplementationOnce(() => {
				throw originalError;
			});

			let caught: unknown;
			try {
				await startOpenFrost([]);
			} catch (error) {
				caught = error;
			}

			expect(caught).toBeInstanceOf(Error);
			const err = caught as Error;
			expect(err.message).toContain(homeDir);
			expect(err.message).toContain(code);
			expect(err.message).toContain("OPENFROST_PREVIEW_HOME");
			expect(err.message).toMatch(/writable directory/i);
			expect(err.cause).toBe(originalError);
			expect(configureHttpDispatcherSpy).not.toHaveBeenCalled();
		},
	);

	it.skipIf(process.platform === "win32" || process.geteuid?.() === 0)(
		"translates real EACCES from a read-only OPENFROST_PREVIEW_HOME",
		async () => {
			mkdirSync(homeDir, { recursive: true, mode: 0o500 });
			chmodRestoreDirs.push(homeDir);

			let caught: unknown;
			try {
				await startOpenFrost([]);
			} catch (error) {
				caught = error;
			}

			expect(caught).toBeInstanceOf(Error);
			const err = caught as Error;
			expect(err.message).toContain("EACCES");
			expect(err.message).toContain("OPENFROST_PREVIEW_HOME");
			expect(err.message).toMatch(/writable directory/i);
		},
	);

	it("translates EACCES/EPERM/EROFS during session recovery while still releasing the storage lease", async () => {
		let acquiredDir: string | undefined;
		const releaseSpy = vi.fn();
		const realOpen = openProjectStorageSpy.getMockImplementation()!;
		openProjectStorageSpy.mockImplementationOnce((home, cwd, options) => {
			const lease = realOpen(home, cwd, options);
			acquiredDir = lease.directory;
			const realRelease = lease.release;
			return {
				...lease,
				release: () => {
					releaseSpy();
					realRelease();
				},
			};
		});
		recoverProjectSessionsSpy.mockImplementationOnce(() => {
			throw errnoError("EROFS", "EROFS: read-only file system");
		});

		await expect(startOpenFrost([])).rejects.toThrow(/EROFS.*OPENFROST_PREVIEW_HOME.*writable directory/i);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
		expect(acquiredDir).toBeDefined();
		expect(existsSync(`${acquiredDir!}.lock`)).toBe(false);
	});

	it("propagates non-storage-access errors unchanged and cleans up any acquired lease", async () => {
		const releaseSpy = vi.fn();
		const realOpen = openProjectStorageSpy.getMockImplementation()!;
		openProjectStorageSpy.mockImplementationOnce((home, cwd, options) => {
			const lease = realOpen(home, cwd, options);
			const realRelease = lease.release;
			return {
				...lease,
				release: () => {
					releaseSpy();
					realRelease();
				},
			};
		});
		const unexpected = errnoError("ENOSPC", "ENOSPC: no space left on device");
		recoverProjectSessionsSpy.mockImplementationOnce(() => {
			throw unexpected;
		});

		await expect(startOpenFrost([])).rejects.toBe(unexpected);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("explains an asynchronous startup storage failure and releases the project lock", async () => {
		vi.spyOn(ModelRuntime, "create").mockRejectedValueOnce(errnoError("EACCES", "Cannot read provider settings"));
		await expect(startOpenFrost([])).rejects.toThrow(/EACCES.*OPENFROST_PREVIEW_HOME.*writable directory/u);

		const reopen = openProjectStorageSpy(homeDir, projectDir);
		reopen.release();
	});

	it("passes --no-learning through startup without modifying skills.json and shows Learning disabled status", async () => {
		let learningDisabledStatus: string | undefined;
		let outcomeStatus: string | undefined = "initial";
		const setStatusSpy = vi
			.spyOn(
				InteractiveMode.prototype as unknown as {
					setExtensionStatus: (id: string, text: string | undefined) => void;
				},
				"setExtensionStatus",
			)
			.mockImplementation((id, text) => {
				if (id === "openfrost-skills") learningDisabledStatus = text;
				if (id === "openfrost-outcome") outcomeStatus = text;
			});
		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			const internal = this as unknown as {
				bindCurrentSessionExtensions: () => Promise<void>;
				stop: () => void;
			};
			await internal.bindCurrentSessionExtensions();
			internal.stop();
		});

		await startOpenFrost(["--no-learning"]);
		setStatusSpy.mockRestore();
		expect(learningDisabledStatus).toBe("Learning disabled");
		expect(outcomeStatus).toBeUndefined();
	});

	it("reports the OpenFrost 0.2.0 version and help text without Pi references or workspace version leakage", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		await startOpenFrost(["--version"]);
		expect(logSpy).toHaveBeenCalledWith("OpenFrost 0.2.0");

		logSpy.mockClear();
		await startOpenFrost(["--help"]);
		expect(logSpy).toHaveBeenCalledTimes(1);
		const helpOutput = String(logSpy.mock.calls[0]?.[0] ?? "");
		expect(helpOutput).toContain("OpenFrost 0.2.0");
		expect(helpOutput).toContain("Usage: openfrost-preview");
		expect(helpOutput).toContain("/review-outcome");
		expect(helpOutput).toContain("/verify-outcome");
		expect(helpOutput).not.toContain("1.7.0");
		expect(helpOutput).not.toMatch(/\bPi\b/i);
	});

	it("allowlists /verify-outcome and /review-outcome", async () => {
		let allowedCommands: ReadonlySet<string> | undefined;
		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			const internal = this as unknown as {
				options: { allowedSlashCommands?: ReadonlySet<string> };
				stop: () => void;
			};
			allowedCommands = internal.options.allowedSlashCommands;
			internal.stop();
		});
		await startOpenFrost([]);
		expect(allowedCommands?.has("verify-outcome")).toBe(true);
		expect(allowedCommands?.has("review-outcome")).toBe(true);
	});
});
