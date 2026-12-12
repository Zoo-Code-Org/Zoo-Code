import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import type { LockOptions } from "proper-lockfile"

import type { ClineProvider } from "../../../core/webview/ClineProvider"
import type { DisconnectedMcpConnection } from "../McpHub"
import type { McpServer } from "@roo-code/types"

import { GlobalFileNames } from "../../../shared/globalFileNames"
import { McpHub } from "../McpHub"
import { safeWriteJson } from "../../../utils/safeWriteJson"

// McpHub loads the vscode module at import time. Watcher setup is skipped
// because Vitest runs with NODE_ENV=test; the stub only keeps the module
// graph loadable.
vi.mock("vscode", () => ({
	workspace: {
		createFileSystemWatcher: vi.fn().mockReturnValue({
			onDidChange: vi.fn(),
			onDidCreate: vi.fn(),
			onDidDelete: vi.fn(),
			dispose: vi.fn(),
		}),
		onDidChangeWorkspaceFolders: vi.fn(),
		workspaceFolders: [],
	},
	window: {
		showErrorMessage: vi.fn(),
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
	},
	ProgressLocation: { Notification: 15 },
	Disposable: { from: vi.fn() },
}))

// Pass-through wrapper on the real proper-lockfile lock, so production
// safeWriteJson and the competing writer below serialize on the real advisory
// lock. The optional interpose step runs just before one lock is taken, which
// places the concurrent window's commit between the mutator's unlocked read
// and the write safeWriteJson performs under that lock.
vi.mock("proper-lockfile", async () => {
	const actual = await vi.importActual<typeof import("proper-lockfile")>("proper-lockfile")
	let interpose: (() => Promise<void>) | undefined
	const instrumented = vi.fn(async (filePath: string, options?: LockOptions) => {
		if (interpose) {
			const step = interpose
			interpose = undefined
			await step()
		}
		return actual.lock(filePath, options)
	})
	return {
		...actual,
		lock: instrumented,
		setInterpose: (fn?: () => Promise<void>) => {
			interpose = fn
		},
	}
})

type LockMockExtras = { setInterpose: (fn?: () => Promise<void>) => void }

const setInterpose = async (fn?: () => Promise<void>) => {
	// The mock factory adds setInterpose to the module exports; the extra cast
	// reaches it through the real module type.
	const lockModule = (await import("proper-lockfile")) as unknown as typeof import("proper-lockfile") & LockMockExtras
	lockModule.setInterpose(fn)
}

type WrittenSettings = { mcpServers: Record<string, Record<string, unknown>> }

const makeServerConfig = (overrides: Record<string, unknown> = {}) => ({
	type: "stdio",
	command: "node",
	args: ["server.js"],
	timeout: 100,
	alwaysAllow: [] as string[],
	disabledTools: [] as string[],
	...overrides,
})

const fakeConnection = (name: string, config: Record<string, unknown>): DisconnectedMcpConnection => ({
	type: "disconnected",
	server: {
		name,
		config: JSON.stringify(config),
		status: "disconnected",
		source: "global",
	} satisfies McpServer,
	client: null,
	transport: null,
})

// Window B writes like a lock-aware competing process: it merges its update
// into the content it reads under the advisory lock, so its commit is
// complete before the writer under test takes the lock.
const writeAsCompetingWindow = (
	settingsPath: string,
	apply: (servers: Record<string, Record<string, unknown>>) => void,
): Promise<void> =>
	safeWriteJson(
		settingsPath,
		{ replaced: true },
		{
			prettyPrint: true,
			merge: (existing) => {
				const fresh = (existing ?? { mcpServers: {} }) as WrittenSettings
				apply(fresh.mcpServers)
				return { mcpServers: fresh.mcpServers }
			},
		},
	)

// Bracket access to the private mutator; the class API only exposes the
// toggle wrappers around it.
type PrivateMutators = {
	updateServerConfig: (
		serverName: string,
		configUpdate: Record<string, unknown>,
		source?: "global" | "project",
	) => Promise<void>
}

type ExpectedState = {
	// undefined means the mutator deletes the alpha entry entirely.
	alphaTimeout: number | undefined
	alphaAlwaysAllow?: string[]
	alphaDisabledTools?: string[]
	betaTimeout: number
	betaDisabled?: boolean
}

type RmwCase = [string, (hub: McpHub, settings: string) => Promise<void>, ExpectedState]

const rmwCases: RmwCase[] = [
	[
		"updateServerConfig merges into the content read under the lock",
		async (hub: McpHub, settings: string) => {
			await setInterpose(() =>
				writeAsCompetingWindow(settings, (servers) => {
					servers.alpha = { ...servers.alpha, alwaysAllow: ["x", "q"] }
				}),
			)
			await (hub as unknown as PrivateMutators).updateServerConfig("alpha", { timeout: 200 }, "global")
		},
		{
			alphaTimeout: 200,
			alphaAlwaysAllow: ["x", "q"],
			alphaDisabledTools: [],
			betaTimeout: 100,
		},
	],
	[
		"deleteServer deletes from the content read under the lock",
		async (hub: McpHub, settings: string) => {
			await setInterpose(() =>
				writeAsCompetingWindow(settings, (servers) => {
					servers.beta = { ...servers.beta, timeout: 300 }
				}),
			)
			await hub.deleteServer("alpha", "global")
		},
		{
			alphaTimeout: undefined,
			betaTimeout: 300,
		},
	],
	[
		"updateServerToolList adds to the list read under the lock (other list)",
		async (hub: McpHub, settings: string) => {
			await setInterpose(() =>
				writeAsCompetingWindow(settings, (servers) => {
					servers.alpha = { ...servers.alpha, disabledTools: ["d"] }
				}),
			)
			await hub.toggleToolAlwaysAllow("alpha", "global", "y", true)
		},
		{
			alphaTimeout: 100,
			alphaAlwaysAllow: ["x", "y"],
			alphaDisabledTools: ["d"],
			betaTimeout: 100,
		},
	],
	[
		"updateServerToolList adds to the list read under the lock (same list)",
		async (hub: McpHub, settings: string) => {
			await setInterpose(() =>
				writeAsCompetingWindow(settings, (servers) => {
					servers.alpha = { ...servers.alpha, alwaysAllow: ["x", "z"] }
				}),
			)
			await hub.toggleToolAlwaysAllow("alpha", "global", "y", true)
		},
		{
			alphaTimeout: 100,
			alphaAlwaysAllow: ["x", "z", "y"],
			alphaDisabledTools: [],
			betaTimeout: 100,
		},
	],
	[
		"updateServerToolList keeps a commit to another server",
		async (hub: McpHub, settings: string) => {
			await setInterpose(() =>
				writeAsCompetingWindow(settings, (servers) => {
					servers.beta = { ...servers.beta, timeout: 300 }
				}),
			)
			await hub.toggleToolAlwaysAllow("alpha", "global", "y", true)
		},
		{
			alphaTimeout: 100,
			alphaAlwaysAllow: ["x", "y"],
			alphaDisabledTools: [],
			betaTimeout: 300,
		},
	],
]

type RemovalCase = [
	string,
	(servers: Record<string, Record<string, unknown>>) => void,
	(hub: McpHub) => Promise<void>,
	string[],
	string[],
]

const rmwRemovalCases: RemovalCase[] = [
	[
		"removal merges with a concurrent addition (alwaysAllow)",
		(servers) => {
			servers.alpha = { ...servers.alpha, alwaysAllow: ["x", "y", "z"] }
		},
		async (hub) => hub.toggleToolAlwaysAllow("alpha", "global", "y", false),
		["x", "z"],
		["x", "y"],
	],
	[
		"removal merges with a concurrent addition (disabledTools)",
		(servers) => {
			servers.alpha = { ...servers.alpha, disabledTools: ["x", "y", "z"] }
		},
		async (hub) => hub.toggleToolEnabledForPrompt("alpha", "global", "y", true),
		["x", "y"],
		["x", "z"],
	],
]

describe("McpHub settings read-modify-write under the shared file lock (#2173)", () => {
	let tempDir: string
	let settingsPath: string
	let mcpHub: McpHub
	let mockProvider: Partial<ClineProvider>

	beforeEach(async () => {
		vi.clearAllMocks()

		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-hub-rmw-"))
		settingsPath = path.join(tempDir, GlobalFileNames.mcpSettings)

		mockProvider = {
			cwd: tempDir,
			ensureSettingsDirectoryExists: vi.fn().mockResolvedValue(tempDir),
			postMessageToWebview: vi.fn().mockResolvedValue(undefined),
			getState: vi.fn().mockResolvedValue({ mcpEnabled: true }),
		}

		mcpHub = new McpHub(mockProvider as ClineProvider)
		await mcpHub.waitUntilReady()
		await setInterpose(undefined)
	})

	afterEach(async () => {
		await setInterpose(undefined)
		await mcpHub.dispose()
		await fs.rm(tempDir, { recursive: true, force: true })
	})

	// Seed two servers after the constructor's initialization pass, so
	// initialization never connects to them, and attach matching disconnected
	// connections so the mutators find them without a connect attempt.
	const seedTwoServers = async (alphaOverrides: Record<string, unknown> = {}): Promise<void> => {
		await fs.writeFile(
			settingsPath,
			JSON.stringify(
				{
					mcpServers: {
						alpha: makeServerConfig({ alwaysAllow: ["x"], ...alphaOverrides }),
						beta: makeServerConfig(),
					},
				},
				null,
				"\t",
			),
			"utf8",
		)
		mcpHub.connections = [
			fakeConnection("alpha", makeServerConfig({ alwaysAllow: ["x"], ...alphaOverrides })),
			fakeConnection("beta", makeServerConfig()),
		]
	}

	const readSettingsFile = async (): Promise<WrittenSettings> =>
		JSON.parse(await fs.readFile(settingsPath, "utf8")) as WrittenSettings

	it("keeps a concurrent window's committed update when updateServerConfig writes", async () => {
		await seedTwoServers()

		// The counterexample trace of McpSettingsLock.tla: window A reads the
		// file, window B reads it, window A commits its update under the
		// lock, window B commits from its pre-lock snapshot and erases the
		// update window A committed. The interpose step runs at window A's
		// lock acquisition, which is after its unlocked read and before its
		// locked write.
		await setInterpose(() =>
			writeAsCompetingWindow(settingsPath, (servers) => {
				servers.beta = { ...servers.beta, timeout: 300 }
			}),
		)

		await (mcpHub as unknown as PrivateMutators).updateServerConfig("alpha", { timeout: 200 }, "global")

		const written = await readSettingsFile()
		expect(written.mcpServers.alpha?.timeout).toBe(200)
		// The concurrent window's commit must survive window A's write.
		expect(written.mcpServers.beta?.timeout).toBe(300)
	})

	it("refuses a write whose locked read finds corrupt content and releases the lock", async () => {
		await seedTwoServers()

		// The unlocked read at the top of the mutator sees valid content; the
		// locked read inside safeWriteJson finds the file corrupted by a
		// concurrent writer in between. The mutator must reject, and the
		// advisory lock must be released, or every later write to the file
		// would hang.
		await setInterpose(async () => {
			await fs.writeFile(settingsPath, "not json {{{", "utf8")
		})

		await expect(
			(mcpHub as unknown as PrivateMutators).updateServerConfig("alpha", { timeout: 200 }, "global"),
		).rejects.toThrow("Invalid config structure")

		// The advisory lock was released: the next lock-aware write succeeds.
		await writeAsCompetingWindow(settingsPath, (servers) => {
			servers.beta = { ...servers.beta, timeout: 300 }
		})
		const written = await readSettingsFile()
		expect(written.mcpServers.beta?.timeout).toBe(300)
	})

	it.each(rmwCases)("%s", async (_name, act, expected) => {
		await seedTwoServers()
		await act(mcpHub, settingsPath)

		const written = await readSettingsFile()
		if (expected.alphaTimeout === undefined) {
			// The mutator deletes the alpha entry; the whole key must be gone.
			expect(written.mcpServers.alpha).toBeUndefined()
		} else {
			expect(written.mcpServers.alpha?.timeout).toBe(expected.alphaTimeout)
			expect(written.mcpServers.alpha?.alwaysAllow).toStrictEqual(expected.alphaAlwaysAllow ?? ["x"])
			expect(written.mcpServers.alpha?.disabledTools).toStrictEqual(expected.alphaDisabledTools ?? [])
		}
		expect(written.mcpServers.beta?.timeout).toBe(expected.betaTimeout)
		if (expected.betaDisabled !== undefined) {
			expect(written.mcpServers.beta?.disabled).toBe(expected.betaDisabled)
		}
	})

	it.each(rmwRemovalCases)("%s", async (_name, applyConcurrent, act, expectedAllow, expectedDisabled) => {
		await seedTwoServers({ alwaysAllow: ["x", "y"], disabledTools: ["x", "y"] })

		await setInterpose(() => writeAsCompetingWindow(settingsPath, applyConcurrent))
		await act(mcpHub)

		const written = await readSettingsFile()
		expect(written.mcpServers.alpha?.alwaysAllow).toStrictEqual(expectedAllow)
		expect(written.mcpServers.alpha?.disabledTools).toStrictEqual(expectedDisabled)
		expect(written.mcpServers.beta?.timeout).toBe(100)
	})

	it("rejects a partial update when the other window deleted the server under the lock", async () => {
		await seedTwoServers()

		await setInterpose(() =>
			writeAsCompetingWindow(settingsPath, (servers) => {
				delete servers.alpha
			}),
		)

		await expect(
			(mcpHub as unknown as PrivateMutators).updateServerConfig("alpha", { timeout: 200 }, "global"),
		).rejects.toThrow("no longer exists")

		const written = await readSettingsFile()
		expect(written.mcpServers.alpha).toBeUndefined()
		expect(written.mcpServers.beta?.timeout).toBe(100)
	})

	it("applies a concurrent disable to the runtime and blocks callTool", async () => {
		await seedTwoServers()

		await setInterpose(() =>
			writeAsCompetingWindow(settingsPath, (servers) => {
				servers.beta = { ...servers.beta, disabled: true }
			}),
		)
		await (mcpHub as unknown as PrivateMutators).updateServerConfig("alpha", { timeout: 200 }, "global")

		const beta = mcpHub.connections.find((conn) => conn.server.name === "beta")
		expect(beta?.server.disabled).toBe(true)
		await expect(mcpHub.callTool("beta", "someTool")).rejects.toThrow("No connection found for server: beta")
	})
})
