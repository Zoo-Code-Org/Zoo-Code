import * as fs from "fs/promises"
import * as path from "path"

import type { Mock } from "vitest"
import type { ExtensionContext, Uri } from "vscode"
import { window } from "vscode"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

import type { ClineProvider } from "../../../core/webview/ClineProvider"
import type { SecretStorageService } from "../SecretStorageService"

import type { McpHub as McpHubType, McpConnection, ConnectedMcpConnection, DisconnectedMcpConnection } from "../McpHub"
import { ServerConfigSchema, McpHub } from "../McpHub"
import { McpOAuthClientProvider } from "../McpOAuthClientProvider"
import { OAUTH_FLOW_TIMEOUT_MS } from "../constants"
import { t } from "../../../i18n"

type McpHubPrivate = {
	watchMcpSettingsFile: () => Promise<void>
	connectToServer: (name: string, config: unknown, source?: "global" | "project") => Promise<void>
	deleteConnection: (name: string, source?: "global" | "project") => Promise<void>
	setupFileWatcher: (name: string, config: unknown, source?: "global" | "project") => void
	fileWatchers: Map<string, { close: Mock }[]>
	appendErrorMessage: (connection: unknown, error: string) => void
}

// Mock fs/promises before importing anything that uses it.
// Named exports and the default export must share the same vi.fn() instances so that
// `import * as fs` (used by McpHub.ts) and `import fs` (default) both see the same mocks.
vi.mock("fs/promises", () => {
	const access = vi.fn().mockResolvedValue(undefined)
	const writeFile = vi.fn().mockResolvedValue(undefined)
	const readFile = vi.fn().mockResolvedValue("{}")
	const unlink = vi.fn().mockResolvedValue(undefined)
	const rename = vi.fn().mockResolvedValue(undefined)
	const lstat = vi.fn().mockImplementation(() => Promise.resolve({ isDirectory: () => true }))
	const mkdir = vi.fn().mockResolvedValue(undefined)
	const shared = { access, writeFile, readFile, unlink, rename, lstat, mkdir }
	return { default: shared, ...shared }
})

// Import safeWriteJson to use in mocks

// Mock safeWriteJson
vi.mock("../../../utils/safeWriteJson", () => ({
	safeWriteJson: vi.fn(
		async (
			filePath: string,
			data: unknown,
			options?: { merge?: (existing: unknown, incoming: unknown) => unknown },
		) => {
			// Instead of trying to write to the file system, just call fs.writeFile mock
			// This avoids the complex file locking and temp file operations.
			// When a merge callback is provided, honor it: read the current on-disk
			// content via the fs.readFile mock (simulating the read under the lock)
			// and let the callback decide the final value.
			let value = data
			if (options?.merge) {
				let existing: unknown = null
				try {
					const fs = await import("fs/promises")
					existing = JSON.parse(await fs.readFile(filePath, "utf8"))
				} catch (error) {
					// Mirror the production safeWriteJson merge contract: only ENOENT
					// and SyntaxError are recoverable; an EACCES or I/O failure must
					// reject before the merge callback runs.
					// unknown-safe narrowing: no cast on the caught value (the "in"
					// check narrows to object & Record<"code", unknown>).
					const code =
						error && typeof error === "object" && "code" in error && typeof error.code === "string"
							? error.code
							: undefined
					if (!(error instanceof SyntaxError) && code !== "ENOENT") {
						throw error
					}
					existing = null
				}
				value = options.merge(existing, data)
			}
			const fs = await import("fs/promises")
			return fs.writeFile(filePath, JSON.stringify(value), "utf8")
		},
	),
}))

vi.mock("delay", () => ({ default: vi.fn().mockResolvedValue(undefined) }))

vi.mock("vscode", () => ({
	workspace: {
		createFileSystemWatcher: vi.fn().mockReturnValue({
			onDidChange: vi.fn(),
			onDidCreate: vi.fn(),
			onDidDelete: vi.fn(),
			dispose: vi.fn(),
		}),
		onDidSaveTextDocument: vi.fn(),
		onDidChangeWorkspaceFolders: vi.fn(),
		workspaceFolders: [],
	},
	window: {
		showErrorMessage: vi.fn(),
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
		createTextEditorDecorationType: vi.fn().mockReturnValue({
			dispose: vi.fn(),
		}),
		withProgress: vi.fn().mockImplementation((_options: any, task: any) => {
			const progress = { report: vi.fn() }
			const tokenListeners: Array<() => void> = []
			const cancellationToken = {
				isCancellationRequested: false,
				onCancellationRequested: vi.fn((cb: () => void) => {
					tokenListeners.push(cb)
					return { dispose: vi.fn() }
				}),
				_fire: () => tokenListeners.forEach((cb) => cb()),
			}
			return task(progress, cancellationToken)
		}),
	},
	ProgressLocation: {
		Notification: 15,
	},
	Disposable: {
		from: vi.fn(),
	},
}))
vi.mock("../../../core/webview/ClineProvider")

// Mock the MCP SDK modules
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
	StdioClientTransport: vi.fn(),
	getDefaultEnvironment: vi.fn().mockReturnValue({ PATH: "/usr/bin" }),
}))

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
	Client: vi.fn(),
}))

// Mock the MCP SDK modules.
// StreamableHTTPError must be a real class here: the session-expiry recovery
// in McpHub.callTool uses `error instanceof StreamableHTTPError`, and the
// recovery tests construct their 404s with the same (mocked) class.
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
	StreamableHTTPClientTransport: vi.fn(),
	StreamableHTTPError: class StreamableHTTPError extends Error {
		code: number
		constructor(code: number, message: string) {
			super(`Streamable HTTP error: ${message}`)
			this.code = code
		}
	},
}))

vi.mock("../McpOAuthClientProvider", () => ({
	McpOAuthClientProvider: {
		create: vi.fn(),
		isKnownNonOAuth: vi.fn().mockReturnValue(false),
		clearNonOAuthCache: vi.fn(),
	},
}))

// Mock chokidar
vi.mock("chokidar", () => ({
	default: {
		watch: vi.fn().mockReturnValue({
			on: vi.fn().mockReturnThis(),
			close: vi.fn(),
		}),
	},
}))

describe("McpHub", () => {
	let mcpHub: McpHubType
	let mockProvider: Partial<ClineProvider>

	// Store original console methods
	const originalConsoleError = console.error
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")

	beforeEach(async () => {
		vi.clearAllMocks()

		// Mock console.error to suppress error messages during tests
		console.error = vi.fn()

		const mockUri: Uri = {
			scheme: "file",
			authority: "",
			path: "/test/path",
			query: "",
			fragment: "",
			fsPath: "/test/path",
			with: vi.fn(),
			toJSON: vi.fn(),
		}

		mockProvider = {
			ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
			ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
			postMessageToWebview: vi.fn(),
			getState: vi.fn().mockResolvedValue({ mcpEnabled: true }),
			context: {
				subscriptions: [],
				workspaceState: {} as any,
				globalState: {} as any,
				secrets: {} as any,
				extensionUri: mockUri,
				extensionPath: "/test/path",
				storagePath: "/test/storage",
				globalStoragePath: "/test/global-storage",
				environmentVariableCollection: {} as any,
				extension: {
					id: "test-extension",
					extensionUri: mockUri,
					extensionPath: "/test/path",
					extensionKind: 1,
					isActive: true,
					packageJSON: {
						version: "1.0.0",
					},
					activate: vi.fn(),
					exports: undefined,
				} as any,
				asAbsolutePath: (path: string) => path,
				storageUri: mockUri,
				globalStorageUri: mockUri,
				logUri: mockUri,
				extensionMode: 1,
				logPath: "/test/path",
				languageModelAccessInformation: {} as any,
			} as ExtensionContext,
		}

		// Mock fs.readFile for initial settings
		vi.mocked(fs.readFile).mockResolvedValue(
			JSON.stringify({
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["allowed-tool"],
						disabledTools: ["disabled-tool"],
					},
				},
			}),
		)

		mcpHub = new McpHub(mockProvider as ClineProvider)
		await mcpHub.waitUntilReady()
	})

	afterEach(() => {
		// Restore original console methods
		console.error = originalConsoleError
		// Restore original platform
		if (originalPlatform) {
			Object.defineProperty(process, "platform", originalPlatform)
		}
	})

	it("should log settings watcher startup failures", async () => {
		const watcherError = new Error("watcher startup failed")
		const watchSpy = vi
			.spyOn(McpHub.prototype as unknown as McpHubPrivate, "watchMcpSettingsFile")
			.mockRejectedValueOnce(watcherError)
		vi.mocked(console.error).mockClear()

		const failingHub = new McpHub(mockProvider as ClineProvider)
		await failingHub.waitUntilReady()
		await Promise.resolve()

		expect(console.error).toHaveBeenCalledWith("[McpHub] Failed to watch MCP settings file:", watcherError)
		await failingHub.dispose()
		watchSpy.mockRestore()
	})

	describe("getMcpSettingsFilePath", () => {
		it("preserves a config written by a concurrent process during initial creation (#1371)", async () => {
			const settingsPath = path.join("/mock/settings/path", "mcp_settings.json")
			const concurrentConfig = {
				mcpServers: {
					"concurrent-server": { type: "stdio", command: "node", args: ["server.js"] },
				},
			}

			// Window A's existence check sees the settings file as absent...
			// (One-shot overrides: the factory defaults apply to all other tests.)
			vi.mocked(fs.access).mockRejectedValueOnce(
				Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
			)
			// ...but by the time the locked read runs (safeWriteJson merge),
			// window B's config is already on disk.
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(concurrentConfig))

			const returnedPath = await mcpHub.getMcpSettingsFilePath()

			expect(returnedPath).toBe(settingsPath)
			// The creation write must carry the concurrent config, not the empty stub.
			expect(fs.writeFile).toHaveBeenCalledTimes(1)
			const [writtenPath, writtenData] = vi.mocked(fs.writeFile).mock.calls[0]
			expect(writtenPath).toBe(settingsPath)
			expect(JSON.parse(writtenData as string)).toEqual(concurrentConfig)
		})

		it("writes the default stub when no settings file exists yet", async () => {
			const settingsPath = path.join("/mock/settings/path", "mcp_settings.json")

			// Existence check and the locked read both see an absent file.
			vi.mocked(fs.access).mockRejectedValueOnce(
				Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
			)
			vi.mocked(fs.readFile).mockRejectedValueOnce(
				Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
			)

			const returnedPath = await mcpHub.getMcpSettingsFilePath()

			expect(returnedPath).toBe(settingsPath)
			expect(fs.writeFile).toHaveBeenCalledTimes(1)
			const [writtenPath, writtenData] = vi.mocked(fs.writeFile).mock.calls[0]
			expect(writtenPath).toBe(settingsPath)
			expect(JSON.parse(writtenData as string)).toEqual({ mcpServers: {} })
		})

		it("writes the default stub when the existing content has no mcpServers object", async () => {
			// Existence check sees an absent file, but the locked read finds content
			// that does not carry a mcpServers object (e.g. a torn or foreign write).
			vi.mocked(fs.access).mockRejectedValueOnce(
				Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
			)
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ someOtherKey: true }))

			await mcpHub.getMcpSettingsFilePath()

			expect(fs.writeFile).toHaveBeenCalledTimes(1)
			const [, writtenData] = vi.mocked(fs.writeFile).mock.calls[0]
			expect(JSON.parse(writtenData as string)).toEqual({ mcpServers: {} })
		})

		it("writes the default stub when the existing mcpServers value is not an object", async () => {
			vi.mocked(fs.access).mockRejectedValueOnce(
				Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
			)
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ mcpServers: "corrupted" }))

			await mcpHub.getMcpSettingsFilePath()

			expect(fs.writeFile).toHaveBeenCalledTimes(1)
			const [, writtenData] = vi.mocked(fs.writeFile).mock.calls[0]
			expect(JSON.parse(writtenData as string)).toEqual({ mcpServers: {} })
		})

		it("writes the default stub when the existing mcpServers value is an array", async () => {
			// Arrays satisfy `typeof === "object"`; an mcpServers map must be a
			// plain object, so an array is invalid and replaced by the stub
			// instead of being preserved and rejected by McpSettingsSchema later.
			vi.mocked(fs.access).mockRejectedValueOnce(
				Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
			)
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ mcpServers: [] }))

			await mcpHub.getMcpSettingsFilePath()

			expect(fs.writeFile).toHaveBeenCalledTimes(1)
			const [, writtenData] = vi.mocked(fs.writeFile).mock.calls[0]
			expect(JSON.parse(writtenData as string)).toEqual({ mcpServers: {} })
		})

		it("writes the default stub when the existing mcpServers value is null", async () => {
			const settingsPath = path.join("/mock/settings/path", "mcp_settings.json")

			// `typeof null === "object"` and `!Array.isArray(null)` both hold, so only
			// the truthy check on mcpServers stops a null map from being written back
			// to disk: McpSettingsSchema (z.record) rejects `{ mcpServers: null }` on
			// the next load, so the stub must replace it instead of preserving it.
			vi.mocked(fs.access).mockRejectedValueOnce(
				Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
			)
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ mcpServers: null }))

			const returnedPath = await mcpHub.getMcpSettingsFilePath()

			expect(returnedPath).toBe(settingsPath)
			expect(fs.writeFile).toHaveBeenCalledTimes(1)
			const [, writtenData] = vi.mocked(fs.writeFile).mock.calls[0]
			expect(JSON.parse(writtenData as string)).toEqual({ mcpServers: {} })
		})

		it("writes the default stub when the locked read encounters malformed JSON", async () => {
			const settingsPath = path.join("/mock/settings/path", "mcp_settings.json")

			// A torn or foreign write leaves the file unparseable. JSON.parse throws
			// SyntaxError, which the safeWriteJson merge contract treats as a
			// recoverable absence (existing = null) rather than an I/O failure — the
			// stub is written and creation succeeds.
			vi.mocked(fs.access).mockRejectedValueOnce(
				Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
			)
			vi.mocked(fs.readFile).mockResolvedValueOnce("{ mcpServers: not-json")

			const returnedPath = await mcpHub.getMcpSettingsFilePath()

			expect(returnedPath).toBe(settingsPath)
			expect(fs.writeFile).toHaveBeenCalledTimes(1)
			const [, writtenData] = vi.mocked(fs.writeFile).mock.calls[0]
			expect(JSON.parse(writtenData as string)).toEqual({ mcpServers: {} })
		})

		it("rejects creation when the locked read fails with an I/O error (EACCES)", async () => {
			vi.mocked(fs.access).mockRejectedValueOnce(
				Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
			)
			// The locked read fails with a real I/O error (not ENOENT): the
			// safeWriteJson mock mirrors the production contract — reject before
			// the merge callback runs instead of treating the file as absent.
			vi.mocked(fs.readFile).mockRejectedValueOnce(
				Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
			)

			await expect(mcpHub.getMcpSettingsFilePath()).rejects.toThrow("EACCES: permission denied")
			expect(fs.writeFile).not.toHaveBeenCalled()
		})
	})

	describe("static OAuth connection wiring", () => {
		it("passes static OAuth options, performs discovery, and skips dynamic registration", async () => {
			const streamableModule = await import("@modelcontextprotocol/sdk/client/streamableHttp.js")
			const StreamableHTTPClientTransport = streamableModule.StreamableHTTPClientTransport as ReturnType<
				typeof vi.fn
			>
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>
			const mockAuthProvider = {
				registerClientIfNeeded: vi.fn(),
				close: vi.fn().mockResolvedValue(undefined),
			}
			vi.mocked(McpOAuthClientProvider.create).mockResolvedValue(
				mockAuthProvider as unknown as McpOAuthClientProvider,
			)
			const mockTransport = { close: vi.fn().mockResolvedValue(undefined) }
			StreamableHTTPClientTransport.mockImplementation(function () {
				return mockTransport as unknown as StreamableHTTPClientTransport
			})
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn(),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				} as unknown as Client
			})
			const secretStorage = {
				hasOAuthData: vi.fn().mockResolvedValue(false),
			} as unknown as SecretStorageService
			const oauth = {
				clientId: "registered-client",
				scope: "openid offline_access",
				redirectUri: "http://localhost:33418/callback",
				resource: false as const,
			}
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"static-oauth-server": {
							type: "streamable-http",
							url: "https://example.com/mcp",
							oauth,
						},
					},
				}),
			)

			const hub = new McpHub(mockProvider as ClineProvider, secretStorage)
			await hub.waitUntilReady()

			expect(McpOAuthClientProvider.create).toHaveBeenCalledWith(
				"https://example.com/mcp",
				secretStorage,
				"static-oauth-server",
				{ skipDiscovery: false, ...oauth },
			)
			expect(mockAuthProvider.registerClientIfNeeded).not.toHaveBeenCalled()
			expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(
				new URL("https://example.com/mcp"),
				expect.objectContaining({ authProvider: mockAuthProvider }),
			)
		})

		it.each([
			{
				label: "a static client forces discovery despite the non-OAuth cache",
				clientId: "registered-client",
				hasStoredData: false,
				knownNonOAuth: true,
				expectedSkip: false,
			},
			{
				label: "a dynamic client skips discovery for a known non-OAuth server",
				clientId: undefined,
				hasStoredData: false,
				knownNonOAuth: true,
				expectedSkip: true,
			},
			{
				label: "stored OAuth data forces discovery despite the non-OAuth cache",
				clientId: undefined,
				hasStoredData: true,
				knownNonOAuth: true,
				expectedSkip: false,
			},
			{
				label: "an uncached dynamic server performs discovery",
				clientId: undefined,
				hasStoredData: false,
				knownNonOAuth: false,
				expectedSkip: false,
			},
		])("computes skipDiscovery: $label", async ({ clientId, hasStoredData, knownNonOAuth, expectedSkip }) => {
			const streamableModule = await import("@modelcontextprotocol/sdk/client/streamableHttp.js")
			const StreamableHTTPClientTransport = streamableModule.StreamableHTTPClientTransport as ReturnType<
				typeof vi.fn
			>
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>
			const mockAuthProvider = {
				registerClientIfNeeded: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
			}
			vi.mocked(McpOAuthClientProvider.create).mockResolvedValue(
				mockAuthProvider as unknown as McpOAuthClientProvider,
			)
			StreamableHTTPClientTransport.mockImplementation(function () {
				return { close: vi.fn().mockResolvedValue(undefined) } as unknown as StreamableHTTPClientTransport
			})
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn(),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				} as unknown as Client
			})
			const hasOAuthData = vi.fn().mockResolvedValue(hasStoredData)
			const secretStorage = { hasOAuthData } as unknown as SecretStorageService
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"oauth-server": {
							type: "streamable-http",
							url: "https://example.com/mcp",
							...(clientId ? { oauth: { clientId } } : {}),
						},
					},
				}),
			)
			vi.mocked(McpOAuthClientProvider.isKnownNonOAuth).mockReturnValue(knownNonOAuth)

			try {
				const hub = new McpHub(mockProvider as ClineProvider, secretStorage)
				await hub.waitUntilReady()

				expect(hasOAuthData).toHaveBeenCalledWith("https://example.com/mcp", clientId)
				expect(McpOAuthClientProvider.create).toHaveBeenCalledWith(
					"https://example.com/mcp",
					secretStorage,
					"oauth-server",
					expect.objectContaining({ skipDiscovery: expectedSkip }),
				)
				// Dynamic registration runs only for a dynamic client that performed discovery.
				if (!clientId && !expectedSkip) {
					expect(mockAuthProvider.registerClientIfNeeded).toHaveBeenCalled()
				} else {
					expect(mockAuthProvider.registerClientIfNeeded).not.toHaveBeenCalled()
				}
			} finally {
				vi.mocked(McpOAuthClientProvider.isKnownNonOAuth).mockReturnValue(false)
			}
		})

		it("closes a static OAuth provider when the hub is disposed during provider creation", async () => {
			const streamableModule = await import("@modelcontextprotocol/sdk/client/streamableHttp.js")
			const StreamableHTTPClientTransport = streamableModule.StreamableHTTPClientTransport as ReturnType<
				typeof vi.fn
			>
			// Both constructor passes (global + project) park on the same
			// pending provider promise, so the dispose lands while provider
			// creation is genuinely in flight.
			let resolveProvider!: (provider: McpOAuthClientProvider) => void
			const providerPromise = new Promise<McpOAuthClientProvider>((resolve) => {
				resolveProvider = resolve
			})
			vi.mocked(McpOAuthClientProvider.create)
				.mockReturnValueOnce(providerPromise)
				.mockReturnValueOnce(providerPromise)
			const mockAuthProvider = {
				registerClientIfNeeded: vi.fn(),
				close: vi.fn().mockResolvedValue(undefined),
			} as unknown as McpOAuthClientProvider
			const secretStorage = {
				hasOAuthData: vi.fn().mockResolvedValue(false),
			} as unknown as SecretStorageService
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"static-oauth-server": {
							type: "streamable-http",
							url: "https://example.com/mcp",
							oauth: { clientId: "registered-client" },
						},
					},
				}),
			)

			const hub = new McpHub(mockProvider as ClineProvider, secretStorage)
			await vi.waitFor(() => expect(McpOAuthClientProvider.create).toHaveBeenCalled())
			await hub.dispose()
			resolveProvider(mockAuthProvider)
			await hub.waitUntilReady()

			// Each pass closed the provider it had created; no transport was
			// ever constructed for a disposed hub.
			expect(mockAuthProvider.close).toHaveBeenCalled()
			expect(StreamableHTTPClientTransport).not.toHaveBeenCalled()
		})
	})

	describe("Discriminated union type handling", () => {
		it("should create connected connections with proper type", async () => {
			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(function () {
				return mockClient
			})

			// Mock the config file read BEFORE creating McpHub to avoid racing
			// the constructor's initializeGlobalMcpServers()
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"union-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create McpHub and wait for constructor init to complete
			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "union-test-server")
			expect(connection).toBeDefined()

			// Type guard check - connected connections should have client and transport
			if (connection && connection.type === "connected") {
				expect(connection.client).toBeDefined()
				expect(connection.transport).toBeDefined()
				expect(connection.server.status).toBe("connected")
			} else {
				throw new Error("Connection should be of type 'connected'")
			}
		})

		it("should create disconnected connections for disabled servers", async () => {
			// Mock the config file read BEFORE creating McpHub to avoid racing
			// the constructor's initializeGlobalMcpServers()
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-union-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			// Create McpHub and wait for constructor init to complete
			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "disabled-union-server")
			expect(connection).toBeDefined()

			// Type guard check - disconnected connections should have null client and transport
			if (connection && connection.type === "disconnected") {
				expect(connection.client).toBeNull()
				expect(connection.transport).toBeNull()
				expect(connection.server.status).toBe("disconnected")
				expect(connection.server.disabled).toBe(true)
			} else {
				throw new Error("Connection should be of type 'disconnected'")
			}
		})

		it("should handle type narrowing correctly in callTool", async () => {
			// Mock fs.readFile to return empty config so no servers are initialized
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {},
				}),
			)

			// Create McpHub and wait for constructor init to complete
			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Clear any connections that might have been created
			mcpHub.connections = []

			// Directly set up a connected connection
			const connectedConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({ command: "node", args: ["test.js"] }),
					status: "connected",
					source: "global",
					errorHistory: [],
				} as any,
				client: {
					request: vi.fn().mockResolvedValue({ result: "success" }),
				} as any,
				transport: {} as any,
			}

			// Add the connected connection
			mcpHub.connections = [connectedConnection]

			// Call tool should work with connected server
			const result = await mcpHub.callTool("test-server", "test-tool", {})
			expect(result).toEqual({ result: "success" })
			expect(connectedConnection.client.request).toHaveBeenCalled()

			// Now test with a disconnected connection
			const disconnectedConnection: DisconnectedMcpConnection = {
				type: "disconnected",
				server: {
					name: "disabled-server",
					config: JSON.stringify({ command: "node", args: ["test.js"], disabled: true }),
					status: "disconnected",
					disabled: true,
					source: "global",
					errorHistory: [],
				} as any,
				client: null,
				transport: null,
			}

			// Replace connections with disconnected one
			mcpHub.connections = [disconnectedConnection]

			// Call tool should fail with disconnected server
			await expect(mcpHub.callTool("disabled-server", "test-tool", {})).rejects.toThrow(
				"No connection found for server: disabled-server",
			)
		})
	})

	describe("File watcher cleanup", () => {
		it("should clean up file watchers when server is disabled", async () => {
			// Get the mocked chokidar
			const chokidar = (await import("chokidar")).default
			const mockWatcher = {
				on: vi.fn().mockReturnThis(),
				close: vi.fn(),
			}
			vi.mocked(chokidar.watch).mockReturnValue(mockWatcher as any)

			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(function () {
				return mockClient
			})

			// Create server with watchPaths
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"watcher-test-server": {
							command: "node",
							args: ["test.js"],
							watchPaths: ["/path/to/watch"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Verify watcher was created
			expect(chokidar.watch).toHaveBeenCalledWith(["/path/to/watch"], expect.any(Object))

			// Now disable the server
			await mcpHub.toggleServerDisabled("watcher-test-server", true)

			// Verify watcher was closed
			expect(mockWatcher.close).toHaveBeenCalled()
		})

		it("should clean up all file watchers when server is deleted", async () => {
			// Get the mocked chokidar
			const chokidar = (await import("chokidar")).default
			const mockWatcher1 = {
				on: vi.fn().mockReturnThis(),
				close: vi.fn(),
			}
			const mockWatcher2 = {
				on: vi.fn().mockReturnThis(),
				close: vi.fn(),
			}

			// Return different watchers for different paths
			let watcherIndex = 0
			vi.mocked(chokidar.watch).mockImplementation(() => {
				return (watcherIndex++ === 0 ? mockWatcher1 : mockWatcher2) as any
			})

			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(function () {
				return mockClient
			})

			// Create server with multiple watchPaths
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"multi-watcher-server": {
							command: "node",
							args: ["test.js", "build/index.js"], // This will create a watcher for build/index.js
							watchPaths: ["/path/to/watch1", "/path/to/watch2"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Verify watchers were created
			expect(chokidar.watch).toHaveBeenCalled()

			// Delete the connection (this should clean up all watchers)
			await mcpHub.deleteConnection("multi-watcher-server")

			// Verify all watchers were closed
			expect(mockWatcher1.close).toHaveBeenCalled()
			expect(mockWatcher2.close).toHaveBeenCalled()
		})

		it("should not create file watchers for disabled servers on initialization", async () => {
			// Get the mocked chokidar
			const chokidar = (await import("chokidar")).default

			// Create disabled server with watchPaths
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-watcher-server": {
							command: "node",
							args: ["test.js"],
							watchPaths: ["/path/to/watch"],
							disabled: true,
						},
					},
				}),
			)

			vi.mocked(chokidar.watch).mockClear()

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Verify no watcher was created for disabled server
			expect(chokidar.watch).not.toHaveBeenCalled()
		})
	})

	describe("DisableReason enum usage", () => {
		it("should use MCP_DISABLED reason when MCP is globally disabled", async () => {
			// Mock provider with mcpEnabled: false
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: false })

			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"mcp-disabled-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "mcp-disabled-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")
			expect(connection?.server.status).toBe("disconnected")

			// The server should not be marked as disabled individually
			expect(connection?.server.disabled).toBeUndefined()
		})

		it("should use SERVER_DISABLED reason when server is individually disabled", async () => {
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"server-disabled-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "server-disabled-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")
			expect(connection?.server.status).toBe("disconnected")
			expect(connection?.server.disabled).toBe(true)
		})

		it("should handle both disable reasons correctly", async () => {
			// First test with MCP globally disabled
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: false })

			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"both-reasons-server": {
							command: "node",
							args: ["test.js"],
							disabled: true, // Server is also individually disabled
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Find the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "both-reasons-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")

			// When MCP is globally disabled, it takes precedence
			// The server's individual disabled state should be preserved
			expect(connection?.server.disabled).toBe(true)
		})
	})

	describe("Null safety improvements", () => {
		it("should handle null client safely in disconnected connections", async () => {
			// Mock fs.readFile to return a disabled server config
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"null-safety-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Wait for initialization
			await mcpHub.waitUntilReady()

			// The server should be created as a disconnected connection with null client/transport
			const connection = mcpHub.connections.find((conn) => conn.server.name === "null-safety-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")

			// Type guard to ensure it's a disconnected connection
			if (connection?.type === "disconnected") {
				expect(connection.client).toBeNull()
				expect(connection.transport).toBeNull()
			}

			// Try to call tool on disconnected server
			await expect(mcpHub.callTool("null-safety-server", "test-tool", {})).rejects.toThrow(
				"No connection found for server: null-safety-server",
			)

			// Try to read resource on disconnected server
			await expect(mcpHub.readResource("null-safety-server", "test-uri")).rejects.toThrow(
				"No connection found for server: null-safety-server",
			)
		})

		it("should handle connection type checks safely", async () => {
			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(function () {
				return mockClient
			})

			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"type-check-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Get the connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "type-check-server")
			expect(connection).toBeDefined()

			// Safe type checking
			if (connection?.type === "connected") {
				expect(connection.client).toBeDefined()
				expect(connection.transport).toBeDefined()
			} else if (connection?.type === "disconnected") {
				expect(connection.client).toBeNull()
				expect(connection.transport).toBeNull()
			}
		})

		it("should handle missing connections safely", async () => {
			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Try operations on non-existent server
			await expect(mcpHub.callTool("non-existent-server", "test-tool", {})).rejects.toThrow(
				"No connection found for server: non-existent-server",
			)

			await expect(mcpHub.readResource("non-existent-server", "test-uri")).rejects.toThrow(
				"No connection found for server: non-existent-server",
			)
		})

		it("should handle connection deletion safely", async () => {
			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(function () {
				return mockClient
			})

			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"delete-safety-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Delete the connection
			await mcpHub.deleteConnection("delete-safety-server")

			// Verify connection is removed
			const connection = mcpHub.connections.find((conn) => conn.server.name === "delete-safety-server")
			expect(connection).toBeUndefined()

			// Verify transport and client were closed
			expect(mockTransport.close).toHaveBeenCalled()
			expect(mockClient.close).toHaveBeenCalled()
		})
	})

	describe("toggleToolAlwaysAllow", () => {
		it("should add tool to always allow list when enabling", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: [],
					},
				},
			}

			// Mock reading initial config
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Set up mock connection without alwaysAllow
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					source: "global",
				} as any,
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			await mcpHub.toggleToolAlwaysAllow("test-server", "global", "new-tool", true)

			// Verify the config was updated correctly
			const writeCalls = vi.mocked(fs.writeFile).mock.calls
			expect(writeCalls.length).toBeGreaterThan(0)

			// Find the write call
			const callToUse = writeCalls[writeCalls.length - 1]
			expect(callToUse).toBeTruthy()

			// The path might be normalized differently on different platforms,
			// so we'll just check that we have a call with valid content
			const writtenConfig = JSON.parse(callToUse[1] as string)
			expect(writtenConfig.mcpServers).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"]).toBeDefined()
			expect(Array.isArray(writtenConfig.mcpServers["test-server"].alwaysAllow)).toBe(true)
			expect(writtenConfig.mcpServers["test-server"].alwaysAllow).toContain("new-tool")
		})

		it("should remove tool from always allow list when disabling", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["existing-tool"],
					},
				},
			}

			// Mock reading initial config
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					alwaysAllow: ["existing-tool"],
					source: "global",
				} as any,
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			await mcpHub.toggleToolAlwaysAllow("test-server", "global", "existing-tool", false)

			// Verify the config was updated correctly
			const writeCalls = vi.mocked(fs.writeFile).mock.calls
			expect(writeCalls.length).toBeGreaterThan(0)

			// Find the write call
			const callToUse = writeCalls[writeCalls.length - 1]
			expect(callToUse).toBeTruthy()

			// The path might be normalized differently on different platforms,
			// so we'll just check that we have a call with valid content
			const writtenConfig = JSON.parse(callToUse[1] as string)
			expect(writtenConfig.mcpServers).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"]).toBeDefined()
			expect(Array.isArray(writtenConfig.mcpServers["test-server"].alwaysAllow)).toBe(true)
			expect(writtenConfig.mcpServers["test-server"].alwaysAllow).not.toContain("existing-tool")
		})

		it("should initialize alwaysAllow if it does not exist", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
					},
				},
			}

			// Mock reading initial config
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					alwaysAllow: [],
					source: "global",
				} as any,
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			await mcpHub.toggleToolAlwaysAllow("test-server", "global", "new-tool", true)

			// Verify the config was updated with initialized alwaysAllow
			// Find the write call with the normalized path
			const normalizedSettingsPath = "/mock/settings/path/cline_mcp_settings.json"
			const writeCalls = vi.mocked(fs.writeFile).mock.calls

			// Find the write call with the normalized path
			const writeCall = writeCalls.find((call: any) => call[0] === normalizedSettingsPath)
			const callToUse = writeCall || writeCalls[0]

			const writtenConfig = JSON.parse(callToUse[1] as string)
			expect(writtenConfig.mcpServers["test-server"].alwaysAllow).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"].alwaysAllow).toContain("new-tool")
		})

		it("should mark all tools as always allowed when wildcard is present", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["*"],
					},
				},
			}

			// Mock reading config - needs to return for every read
			vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig))

			// Set up mock connection with tools
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					source: "global",
				} as any,
				client: {
					request: vi.fn().mockResolvedValue({
						tools: [
							{ name: "tool1", description: "Tool 1" },
							{ name: "tool2", description: "Tool 2" },
							{ name: "tool3", description: "Tool 3" },
						],
					}),
				} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Fetch tools list to test wildcard matching
			const tools = await mcpHub["fetchToolsList"]("test-server", "global")

			// All tools should be marked as always allowed
			expect(tools.length).toBe(3)
			expect(tools[0].alwaysAllow).toBe(true)
			expect(tools[1].alwaysAllow).toBe(true)
			expect(tools[2].alwaysAllow).toBe(true)
		})

		it("should support both wildcard and specific tool names in alwaysAllow", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["*", "specific-tool"],
					},
				},
			}

			// Mock reading config - needs to return for every read
			vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig))

			// Set up mock connection with tools
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					source: "global",
				} as any,
				client: {
					request: vi.fn().mockResolvedValue({
						tools: [
							{ name: "tool1", description: "Tool 1" },
							{ name: "specific-tool", description: "Specific Tool" },
						],
					}),
				} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Fetch tools list
			const tools = await mcpHub["fetchToolsList"]("test-server", "global")

			// All tools should be marked as always allowed due to wildcard
			expect(tools.length).toBe(2)
			expect(tools[0].alwaysAllow).toBe(true)
			expect(tools[1].alwaysAllow).toBe(true)
		})

		it("should only allow specific tools when no wildcard is present", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						alwaysAllow: ["allowed-tool"],
					},
				},
			}

			// Mock reading config - needs to return for every read
			vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockConfig))

			// Set up mock connection with tools
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					source: "global",
				} as any,
				client: {
					request: vi.fn().mockResolvedValue({
						tools: [
							{ name: "allowed-tool", description: "Allowed Tool" },
							{ name: "not-allowed-tool", description: "Not Allowed Tool" },
						],
					}),
				} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Fetch tools list
			const tools = await mcpHub["fetchToolsList"]("test-server", "global")

			// Only the specifically allowed tool should be marked as always allowed
			expect(tools.length).toBe(2)
			expect(tools[0].alwaysAllow).toBe(true) // allowed-tool
			expect(tools[1].alwaysAllow).toBe(false) // not-allowed-tool
		})
	})

	describe("toggleToolEnabledForPrompt", () => {
		it("should add tool to disabledTools list when enabling", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						disabledTools: [],
					},
				},
			}

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: "test-server-config",
					status: "connected",
					source: "global",
				},
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Mock reading initial config
			;(fs.readFile as Mock).mockResolvedValueOnce(JSON.stringify(mockConfig))

			await mcpHub.toggleToolEnabledForPrompt("test-server", "global", "new-tool", false)

			// Verify the config was updated correctly
			const writeCalls = (fs.writeFile as Mock).mock.calls
			expect(writeCalls.length).toBeGreaterThan(0)

			// Find the write call
			const callToUse = writeCalls[writeCalls.length - 1]
			expect(callToUse).toBeTruthy()

			// The path might be normalized differently on different platforms,
			// so we'll just check that we have a call with valid content
			const writtenConfig = JSON.parse(callToUse[1])
			expect(writtenConfig.mcpServers).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"]).toBeDefined()
			expect(Array.isArray(writtenConfig.mcpServers["test-server"].enabledForPrompt)).toBe(false)
			expect(writtenConfig.mcpServers["test-server"].disabledTools).toContain("new-tool")
		})

		it("should remove tool from disabledTools list when disabling", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						disabledTools: ["existing-tool"],
					},
				},
			}

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: "test-server-config",
					status: "connected",
					source: "global",
				},
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Mock reading initial config
			;(fs.readFile as Mock).mockResolvedValueOnce(JSON.stringify(mockConfig))

			await mcpHub.toggleToolEnabledForPrompt("test-server", "global", "existing-tool", true)

			// Verify the config was updated correctly
			const writeCalls = (fs.writeFile as Mock).mock.calls
			expect(writeCalls.length).toBeGreaterThan(0)

			// Find the write call
			const callToUse = writeCalls[writeCalls.length - 1]
			expect(callToUse).toBeTruthy()

			// The path might be normalized differently on different platforms,
			// so we'll just check that we have a call with valid content
			const writtenConfig = JSON.parse(callToUse[1])
			expect(writtenConfig.mcpServers).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"]).toBeDefined()
			expect(Array.isArray(writtenConfig.mcpServers["test-server"].enabledForPrompt)).toBe(false)
			expect(writtenConfig.mcpServers["test-server"].disabledTools).not.toContain("existing-tool")
		})

		it("should initialize disabledTools if it does not exist", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
					},
				},
			}

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: "test-server-config",
					status: "connected",
					source: "global",
				},
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			// Mock reading initial config
			;(fs.readFile as Mock).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Call with false because of "true" is default value
			await mcpHub.toggleToolEnabledForPrompt("test-server", "global", "new-tool", false)

			// Verify the config was updated with initialized disabledTools
			// Find the write call with the normalized path
			const normalizedSettingsPath = "/mock/settings/path/cline_mcp_settings.json"
			const writeCalls = (fs.writeFile as Mock).mock.calls

			// Find the write call with the normalized path
			const writeCall = writeCalls.find((call) => call[0] === normalizedSettingsPath)
			const callToUse = writeCall || writeCalls[0]

			const writtenConfig = JSON.parse(callToUse[1])
			expect(writtenConfig.mcpServers["test-server"].disabledTools).toBeDefined()
			expect(writtenConfig.mcpServers["test-server"].disabledTools).toContain("new-tool")
		})
	})

	describe("server disabled state", () => {
		it("should toggle server disabled state", async () => {
			const mockConfig = {
				mcpServers: {
					"test-server": {
						type: "stdio",
						command: "node",
						args: ["test.js"],
						disabled: false,
					},
				},
			}

			// Mock reading initial config
			vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

			// Set up mock connection
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					type: "stdio",
					command: "node",
					args: ["test.js"],
					disabled: false,
					source: "global",
				} as any,
				client: {} as any,
				transport: {} as any,
			}
			mcpHub.connections = [mockConnection]

			await mcpHub.toggleServerDisabled("test-server", true)

			// Verify the config was updated correctly
			// Find the write call with the normalized path
			const normalizedSettingsPath = "/mock/settings/path/cline_mcp_settings.json"
			const writeCalls = vi.mocked(fs.writeFile).mock.calls

			// Find the write call with the normalized path
			const writeCall = writeCalls.find((call: any) => call[0] === normalizedSettingsPath)
			const callToUse = writeCall || writeCalls[0]

			const writtenConfig = JSON.parse(callToUse[1] as string)
			expect(writtenConfig.mcpServers["test-server"].disabled).toBe(true)
		})

		it("should filter out disabled servers from getServers", () => {
			const mockConnections: McpConnection[] = [
				{
					type: "connected",
					server: {
						name: "enabled-server",
						config: "{}",
						status: "connected",
						disabled: false,
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
				{
					type: "disconnected",
					server: {
						name: "disabled-server",
						config: "{}",
						status: "disconnected",
						disabled: true,
					},
					client: null,
					transport: null,
				} as DisconnectedMcpConnection,
			]

			mcpHub.connections = mockConnections
			const servers = mcpHub.getServers()

			expect(servers.length).toBe(1)
			expect(servers[0].name).toBe("enabled-server")
		})

		it("should deduplicate servers by name with project servers taking priority", () => {
			const mockConnections: McpConnection[] = [
				{
					type: "connected",
					server: {
						name: "shared-server",
						config: '{"source":"global"}',
						status: "connected",
						disabled: false,
						source: "global",
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
				{
					type: "connected",
					server: {
						name: "shared-server",
						config: '{"source":"project"}',
						status: "connected",
						disabled: false,
						source: "project",
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
				{
					type: "connected",
					server: {
						name: "unique-global-server",
						config: "{}",
						status: "connected",
						disabled: false,
						source: "global",
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
			]

			mcpHub.connections = mockConnections
			const servers = mcpHub.getServers()

			// Should have 2 servers: deduplicated "shared-server" + "unique-global-server"
			expect(servers.length).toBe(2)

			// Find the shared-server - it should be the project version
			const sharedServer = servers.find((s) => s.name === "shared-server")
			expect(sharedServer).toBeDefined()
			expect(sharedServer!.source).toBe("project")
			expect(sharedServer!.config).toBe('{"source":"project"}')

			// The unique global server should also be present
			const uniqueServer = servers.find((s) => s.name === "unique-global-server")
			expect(uniqueServer).toBeDefined()
		})

		it("should keep global server when no project server with same name exists", () => {
			const mockConnections: McpConnection[] = [
				{
					type: "connected",
					server: {
						name: "global-only-server",
						config: "{}",
						status: "connected",
						disabled: false,
						source: "global",
					},
					client: {} as any,
					transport: {} as any,
				} as ConnectedMcpConnection,
			]

			mcpHub.connections = mockConnections
			const servers = mcpHub.getServers()

			expect(servers.length).toBe(1)
			expect(servers[0].name).toBe("global-only-server")
			expect(servers[0].source).toBe("global")
		})

		it("should prevent calling tools on disabled servers", async () => {
			// Mock fs.readFile to return a disabled server config
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Wait for initialization
			await mcpHub.waitUntilReady()

			// The server should be created as a disconnected connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "disabled-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")
			expect(connection?.server.disabled).toBe(true)

			// Try to call tool on disabled server
			await expect(mcpHub.callTool("disabled-server", "some-tool", {})).rejects.toThrow(
				"No connection found for server: disabled-server",
			)
		})

		it("should prevent reading resources from disabled servers", async () => {
			// Mock fs.readFile to return a disabled server config
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-server": {
							command: "node",
							args: ["test.js"],
							disabled: true,
						},
					},
				}),
			)

			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Wait for initialization
			await mcpHub.waitUntilReady()

			// The server should be created as a disconnected connection
			const connection = mcpHub.connections.find((conn) => conn.server.name === "disabled-server")
			expect(connection).toBeDefined()
			expect(connection?.type).toBe("disconnected")
			expect(connection?.server.disabled).toBe(true)

			// Try to read resource from disabled server
			await expect(mcpHub.readResource("disabled-server", "some/uri")).rejects.toThrow(
				"No connection found for server: disabled-server",
			)
		})
	})

	describe("callTool", () => {
		it("should execute tool successfully", async () => {
			// Mock the connection with a minimal client implementation
			const mockConnection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name: "test-server",
					config: JSON.stringify({}),
					status: "connected" as const,
				},
				client: {
					request: vi.fn().mockResolvedValue({ result: "success" }),
				} as any,
				transport: {
					start: vi.fn(),
					close: vi.fn(),
					stderr: { on: vi.fn() },
				} as any,
			}

			mcpHub.connections = [mockConnection]

			await mcpHub.callTool("test-server", "some-tool", {})

			// Verify the request was made with correct parameters
			expect(mockConnection.client!.request).toHaveBeenCalledWith(
				{
					method: "tools/call",
					params: {
						name: "some-tool",
						arguments: {},
					},
				},
				expect.any(Object),
				expect.objectContaining({ timeout: 60000 }), // Default 60 second timeout
			)
		})

		it("should throw error if server not found", async () => {
			await expect(mcpHub.callTool("non-existent-server", "some-tool", {})).rejects.toThrow(
				"No connection found for server: non-existent-server",
			)
		})

		describe("session expiry recovery (#2481)", () => {
			const expiry404 = () => new StreamableHTTPError(404, "Error POSTing to endpoint: Session not found")

			beforeEach(() => {
				// Earlier suites replace the transport constructor via
				// mockImplementation and never restore it. The recovery guard needs
				// a real `new` instance, so reset the constructor mock here.
				vi.mocked(StreamableHTTPClientTransport).mockReset()
			})

			const makeTransport = (sessionId?: string) => {
				const transport = new StreamableHTTPClientTransport(new URL("https://mcp.example.com/mcp"))
				;(transport as unknown as { sessionId?: string }).sessionId = sessionId
				;(transport as unknown as { close: Mock }).close = vi.fn()
				return transport
			}

			const makeConnection = (client: { request: Mock; close: Mock }, transport: StreamableHTTPClientTransport) =>
				({
					type: "connected",
					server: {
						name: "http-server",
						config: JSON.stringify({ type: "streamable-http", url: "https://mcp.example.com/mcp" }),
						status: "connected",
						source: "global",
						errorHistory: [],
					},
					client,
					transport,
				}) as unknown as ConnectedMcpConnection

			it("rebuilds the connection and retries once when a sessioned tool call gets HTTP 404", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				const oldTransport = makeTransport("sess-old")
				mcpHub.connections = [makeConnection(oldClient, oldTransport)]

				const retryResult = { content: [{ type: "text", text: "recovered" }] }
				const newClient = { request: vi.fn().mockResolvedValue(retryResult), close: vi.fn() }
				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockImplementation(async () => {
						mcpHub.connections = [makeConnection(newClient, makeTransport("sess-new"))]
					})

				const result = await mcpHub.callTool("http-server", "search", { q: "x" })

				expect(result).toStrictEqual(retryResult)
				expect(connectSpy).toHaveBeenCalledTimes(1)
				expect(oldClient.request).toHaveBeenCalledTimes(1)
				expect(newClient.request).toHaveBeenCalledTimes(1)
			})

			it("surfaces a second 404 after one recovery instead of looping", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				const stillBroken = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockImplementation(async () => {
						mcpHub.connections = [makeConnection(stillBroken, makeTransport("sess-new"))]
					})

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow("Session not found")
				expect(connectSpy).toHaveBeenCalledTimes(1)
				expect(stillBroken.request).toHaveBeenCalledTimes(1)
			})

			it("does not rebuild when the transport holds no session id", async () => {
				const client = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				const transport = makeTransport(undefined)
				mcpHub.connections = [makeConnection(client, transport)]
				const connectSpy = vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow("Session not found")
				expect(connectSpy).not.toHaveBeenCalled()
				expect(transport.close).not.toHaveBeenCalled()
			})

			it("does not rebuild on non-404 streamable HTTP errors", async () => {
				const client = {
					request: vi.fn().mockRejectedValue(new StreamableHTTPError(500, "Error POSTing to endpoint: boom")),
					close: vi.fn(),
				}
				const transport = makeTransport("sess-old")
				mcpHub.connections = [makeConnection(client, transport)]
				const connectSpy = vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow("boom")
				expect(connectSpy).not.toHaveBeenCalled()
			})

			it("shares one rebuild between two concurrent expiring calls", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				const retryResult = { content: [{ type: "text", text: "recovered" }] }
				const newClient = { request: vi.fn().mockResolvedValue(retryResult), close: vi.fn() }
				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockImplementation(async () => {
						mcpHub.connections = [makeConnection(newClient, makeTransport("sess-new"))]
					})

				const [first, second] = await Promise.all([
					mcpHub.callTool("http-server", "search", { q: "1" }),
					mcpHub.callTool("http-server", "search", { q: "2" }),
				])

				expect(first).toStrictEqual(retryResult)
				expect(second).toStrictEqual(retryResult)
				expect(connectSpy).toHaveBeenCalledTimes(1)
				expect(newClient.request).toHaveBeenCalledTimes(2)
			})

			it("does not delete stored OAuth data during recovery (real reconnect path)", async () => {
				const secretStorage = {
					hasOAuthData: vi.fn().mockResolvedValue(false),
					deleteOAuthData: vi.fn().mockResolvedValue(undefined),
				} as unknown as SecretStorageService
				const hub = new McpHub(mockProvider as ClineProvider, secretStorage)
				await hub.waitUntilReady()

				// Exercise the REAL connectToServer: only the SDK and storage
				// boundaries are mocked, so an OAuth deletion inside the
				// reconnect helper would fail this test.
				const streamableModule = await import("@modelcontextprotocol/sdk/client/streamableHttp.js")
				const TransportCtor = streamableModule.StreamableHTTPClientTransport as ReturnType<typeof vi.fn>
				const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
				const ClientCtor = clientModule.Client as ReturnType<typeof vi.fn>

				// Per-instance mock transports; Object.create keeps the
				// recovery guard's `instanceof` check true.
				const transports: { close: Mock }[] = []
				TransportCtor.mockReset()
				TransportCtor.mockImplementation(function () {
					const instance = Object.create(StreamableHTTPClientTransport.prototype as object) as unknown as {
						close: Mock
					}
					instance.close = vi.fn().mockResolvedValue(undefined)
					transports.push(instance)
					return instance as unknown as StreamableHTTPClientTransport
				})
				ClientCtor.mockImplementation(function () {
					return {
						connect: vi.fn().mockResolvedValue(undefined),
						close: vi.fn().mockResolvedValue(undefined),
						getInstructions: vi.fn(),
						request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
					} as unknown as Client
				})
				const mockAuthProvider = {
					registerClientIfNeeded: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
				}
				vi.mocked(McpOAuthClientProvider.create).mockResolvedValue(
					mockAuthProvider as unknown as McpOAuthClientProvider,
				)

				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				hub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				await hub.callTool("http-server", "search", { q: "x" })

				// Proof the reconnect ran through the real helper: discovery
				// created a provider for the server URL and registered it.
				expect(McpOAuthClientProvider.create).toHaveBeenCalledWith(
					"https://mcp.example.com/mcp",
					secretStorage,
					"http-server",
					expect.objectContaining({ skipDiscovery: false }),
				)
				expect(mockAuthProvider.registerClientIfNeeded).toHaveBeenCalledTimes(1)
				expect(secretStorage.deleteOAuthData).not.toHaveBeenCalled()
				expect(window.showInformationMessage).not.toHaveBeenCalled()
			})

			it("marks the server disconnected and surfaces the error when the rebuild fails", async () => {
				// Exercise the REAL connectToServer setup path: only the SDK
				// boundary is mocked, and its connect rejects. Production
				// setup records the error on its own entry; the test must not
				// copy that logic.
				const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
				const ClientCtor = clientModule.Client as ReturnType<typeof vi.fn>
				ClientCtor.mockImplementation(function () {
					return {
						connect: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
						close: vi.fn().mockResolvedValue(undefined),
						getInstructions: vi.fn(),
						request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
					} as unknown as Client
				})
				vi.mocked(McpOAuthClientProvider.create).mockResolvedValue({
					registerClientIfNeeded: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
				} as unknown as McpOAuthClientProvider)

				const secretStorage = {
					hasOAuthData: vi.fn().mockResolvedValue(false),
					deleteOAuthData: vi.fn().mockResolvedValue(undefined),
				} as unknown as SecretStorageService
				const hub = new McpHub(mockProvider as ClineProvider, secretStorage)
				await hub.waitUntilReady()

				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				hub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				await expect(hub.callTool("http-server", "search", { q: "x" })).rejects.toThrow("ECONNREFUSED")
				const conn = hub.connections[0] as unknown as {
					server: { status: string; errorHistory: { message: string }[] }
				}
				expect(conn.server.status).toBe("disconnected")
				expect(conn.server.errorHistory.some((e) => e.message.includes("ECONNREFUSED"))).toBe(true)
			})

			it("surfaces a dedicated error when the connection is gone after the rebuild", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer").mockImplementation(async () => {
					mcpHub.connections = []
				})

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Failed to reconnect to server http-server after session expiry",
				)
			})

			it("reuses a connection another caller already rebuilt without rebuilding again", async () => {
				const retryResult = { content: [{ type: "text", text: "recovered" }] }
				const newClient = { request: vi.fn().mockResolvedValue(retryResult), close: vi.fn() }
				const connectSpy = vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")

				// The stale call's 404 lands after another caller finished the
				// rebuild: the request itself swaps in the fresh connection
				// before rejecting, mirroring the production race.
				const oldClient = {
					request: vi.fn().mockImplementation(async () => {
						mcpHub.connections = [makeConnection(newClient, makeTransport("sess-new"))]
						throw expiry404()
					}),
					close: vi.fn(),
				}
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				const result = await mcpHub.callTool("http-server", "search", { q: "x" })

				expect(result).toStrictEqual(retryResult)
				expect(connectSpy).not.toHaveBeenCalled()
				expect(newClient.request).toHaveBeenCalledTimes(1)
			})

			it("lets a late 404 caller piggyback on the in-flight rebuild instead of failing", async () => {
				const retryResult = { content: [{ type: "text", text: "recovered" }] }
				const newClient = { request: vi.fn().mockResolvedValue(retryResult), close: vi.fn() }
				const connectSpy = vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")

				// Both callers send on the stale connection and park until this
				// test rejects them, so both 404s race the rebuild window.
				const pending = new Map<string, (e: unknown) => void>()
				const oldClient = {
					request: vi.fn().mockImplementation(
						(message: { params: { arguments: { q: string } } }) =>
							new Promise((_resolve, reject) => {
								pending.set(message.params.arguments.q, reject)
							}),
					),
					close: vi.fn(),
				}
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				let markDeleted!: () => void
				const deleted = new Promise<void>((resolve) => {
					markDeleted = resolve
				})
				let releaseRebuild!: () => void
				const rebuildGate = new Promise<void>((resolve) => {
					releaseRebuild = resolve
				})
				vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer").mockImplementation(async () => {
					// Production order: the stale entry is removed while the
					// re-initialize handshake is still in flight.
					mcpHub.connections = []
					markDeleted()
					await rebuildGate
					mcpHub.connections = [makeConnection(newClient, makeTransport("sess-new"))]
				})

				const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
				const first = mcpHub.callTool("http-server", "search", { q: "1" })
				const second = mcpHub.callTool("http-server", "search", { q: "2" })

				pending.get("1")?.(expiry404())
				await deleted

				// The second 404 now lands inside the rebuild window: the stale
				// entry is gone, so this caller must ride the shared flight.
				pending.get("2")?.(expiry404())
				await flush()
				await flush()

				releaseRebuild()

				expect(await first).toStrictEqual(retryResult)
				expect(await second).toStrictEqual(retryResult)
				expect(connectSpy).toHaveBeenCalledTimes(1)
				expect(newClient.request).toHaveBeenCalledTimes(2)
			})

			it("does not retry on a rebuilt connection that is present but disconnected", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				// A rebuild can resolve while leaving an entry whose transport
				// already closed (status disconnected) or a placeholder (type
				// disconnected); retrying on either surfaces a raw SDK error
				// instead of the recovery failure.
				vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer").mockImplementation(async () => {
					const conn = makeConnection({ request: vi.fn(), close: vi.fn() }, makeTransport("sess-new"))
					;(conn.server as { status: string }).status = "disconnected"
					mcpHub.connections = [conn]
				})

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Failed to reconnect to server http-server after session expiry",
				)
			})

			it("does not retry on a placeholder connection left by the rebuild", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer").mockImplementation(async () => {
					const conn = makeConnection({ request: vi.fn(), close: vi.fn() }, makeTransport("sess-new"))
					;(conn as unknown as { type: string }).type = "disconnected"
					mcpHub.connections = [conn]
				})

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Failed to reconnect to server http-server after session expiry",
				)
			})

			it("does not dispatch the retry on a replacement that is still connecting", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				// OAuth-pending rebuild: connectToServer resolves while the
				// replacement is still "connecting"; dispatching tools/call on
				// that client would hit an initialize that never completed.
				const pendingClient = { request: vi.fn().mockResolvedValue({ ok: true }), close: vi.fn() }
				vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer").mockImplementation(async () => {
					const conn = makeConnection(pendingClient, makeTransport("sess-new"))
					;(conn.server as { status: string }).status = "connecting"
					mcpHub.connections = [conn]
				})

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Failed to reconnect to server http-server after session expiry",
				)
				expect(pendingClient.request).not.toHaveBeenCalled()
			})

			it("does not dispatch the retry on a replacement the user disabled during the rebuild", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				// toggleServerDisabled during connect keeps the connecting client
				// and only flips the flag; a later dispatch must not accept it.
				const disabledClient = { request: vi.fn().mockResolvedValue({ ok: true }), close: vi.fn() }
				vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer").mockImplementation(async () => {
					const conn = makeConnection(disabledClient, makeTransport("sess-new"))
					;(conn.server as unknown as { status: string }).status = "connected"
					;(conn.server as unknown as { disabled: boolean }).disabled = true
					mcpHub.connections = [conn]
				})

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Failed to reconnect to server http-server after session expiry",
				)
				expect(disabledClient.request).not.toHaveBeenCalled()
			})

			it("does not mark a settings-refresh replacement disconnected when the rebuild fails", async () => {
				const secretStorage = {
					hasOAuthData: vi.fn().mockResolvedValue(false),
					deleteOAuthData: vi.fn().mockResolvedValue(undefined),
				} as unknown as SecretStorageService
				const hub = new McpHub(mockProvider as ClineProvider, secretStorage)
				await hub.waitUntilReady()

				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				hub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				// The settings refresh installs a healthy replacement while the
				// failing attempt is still in flight; the failure handlers must
				// leave it connected and let the retry land on it.
				const resultB = { content: [{ type: "text", text: "from-refresh" }] }
				const clientB = { request: vi.fn().mockResolvedValue(resultB), close: vi.fn() }
				const connB = makeConnection(clientB, makeTransport("sess-b"))

				const streamableModule = await import("@modelcontextprotocol/sdk/client/streamableHttp.js")
				const TransportCtor = streamableModule.StreamableHTTPClientTransport as ReturnType<typeof vi.fn>
				const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
				const ClientCtor = clientModule.Client as ReturnType<typeof vi.fn>
				TransportCtor.mockReset()
				TransportCtor.mockImplementation(function () {
					const instance = Object.create(StreamableHTTPClientTransport.prototype as object)
					return instance as unknown as StreamableHTTPClientTransport
				})
				const attemptClient = {
					connect: vi.fn().mockImplementation(async () => {
						// The settings refresh lands while the attempt is in flight.
						hub.connections = [connB]
						throw new Error("ECONNREFUSED-A")
					}),
					close: vi.fn(),
				}
				ClientCtor.mockReset()
				ClientCtor.mockImplementation(function () {
					return attemptClient as unknown as Client
				})
				vi.mocked(McpOAuthClientProvider.create).mockResolvedValue({
					close: vi.fn().mockResolvedValue(undefined),
				} as unknown as McpOAuthClientProvider)

				// The rebuild failure propagates as the original error, and the
				// healthy replacement stays connected with no error appended.
				await expect(hub.callTool("http-server", "search", { q: "x" })).rejects.toThrow("ECONNREFUSED-A")
				expect((connB.server as unknown as { status: string }).status).toBe("connected")
				expect((connB.server as unknown as { errorHistory: unknown[] }).errorHistory).toStrictEqual([])
			})

			it("notifies the webview again when recovery succeeds", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				const newClient = { request: vi.fn().mockResolvedValue({ ok: true }), close: vi.fn() }
				vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer").mockImplementation(async () => {
					mcpHub.connections = [makeConnection(newClient, makeTransport("sess-new"))]
				})

				// The message holds live server references, so snapshot the
				// status at call time.
				const notices: (string | undefined)[] = []
				;(mockProvider.postMessageToWebview as unknown as Mock).mockImplementation(
					async (message: { mcpServers?: { status: string }[] }) => {
						notices.push(message.mcpServers?.[0]?.status)
					},
				)

				await mcpHub.callTool("http-server", "search", { q: "x" })

				// The real notification method runs: one "connecting" notice at
				// rebuild start, one terminal "connected" notice after it resolves.
				expect(notices).toStrictEqual(["connecting", "connected"])
			})

			it("notifies the webview when the rebuild fails and surfaces the original error", async () => {
				// The REAL connectToServer setup runs: the SDK client's connect
				// rejects, and production setup records the failure itself.
				const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
				const ClientCtor = clientModule.Client as ReturnType<typeof vi.fn>
				ClientCtor.mockImplementation(function () {
					return {
						connect: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
						close: vi.fn().mockResolvedValue(undefined),
						getInstructions: vi.fn(),
						request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
					} as unknown as Client
				})
				vi.mocked(McpOAuthClientProvider.create).mockResolvedValue({
					registerClientIfNeeded: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
				} as unknown as McpOAuthClientProvider)

				const secretStorage = {
					hasOAuthData: vi.fn().mockResolvedValue(false),
					deleteOAuthData: vi.fn().mockResolvedValue(undefined),
				} as unknown as SecretStorageService
				const hub = new McpHub(mockProvider as ClineProvider, secretStorage)
				await hub.waitUntilReady()

				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				hub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				// The message holds live server references, so snapshot the
				// status at call time.
				const notices: (string | undefined)[] = []
				;(mockProvider.postMessageToWebview as unknown as Mock).mockImplementation(
					async (message: { mcpServers?: { status: string }[] }) => {
						notices.push(message.mcpServers?.[0]?.status)
					},
				)

				await expect(hub.callTool("http-server", "search", { q: "x" })).rejects.toThrow("ECONNREFUSED")

				// The real notification method runs: "connecting" at rebuild
				// start, terminal "disconnected" after the rebuild fails.
				expect(notices).toStrictEqual(["connecting", "disconnected"])
			})

			it("keeps the original recovery error when the final notification fails", async () => {
				const secretStorage = {
					hasOAuthData: vi.fn().mockResolvedValue(false),
					deleteOAuthData: vi.fn().mockResolvedValue(undefined),
				} as unknown as SecretStorageService
				const hub = new McpHub(mockProvider as ClineProvider, secretStorage)
				await hub.waitUntilReady()

				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				hub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				vi.spyOn(
					hub as unknown as { notifyWebviewOfServerChanges: () => Promise<void> },
					"notifyWebviewOfServerChanges",
				)
					.mockResolvedValueOnce(undefined)
					.mockRejectedValueOnce(new Error("webview gone"))
				// The REAL connectToServer setup runs: the SDK client's connect
				// rejects, and production setup records the failure itself.
				const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
				const ClientCtor = clientModule.Client as ReturnType<typeof vi.fn>
				ClientCtor.mockImplementation(function () {
					return {
						connect: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
						close: vi.fn().mockResolvedValue(undefined),
						getInstructions: vi.fn(),
						request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
					} as unknown as Client
				})
				vi.mocked(McpOAuthClientProvider.create).mockResolvedValue({
					registerClientIfNeeded: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
				} as unknown as McpOAuthClientProvider)

				await expect(hub.callTool("http-server", "search", { q: "x" })).rejects.toThrow("ECONNREFUSED")
			})

			it("returns the reconnect error when a settings refresh replaced the server config during recovery", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				// The settings refresh lands during the recovery notify wait:
				// the entry under the same name+source now points at another
				// endpoint, so the original arguments must not reach it.
				vi.spyOn(
					mcpHub as unknown as { notifyWebviewOfServerChanges: () => Promise<void> },
					"notifyWebviewOfServerChanges",
				).mockImplementation(async () => {
					mcpHub.connections = [
						makeConnection(
							{ request: vi.fn().mockResolvedValue({ ok: true }), close: vi.fn() },
							makeTransport("sess-b"),
						),
					]
					const replaced = mcpHub.connections[0] as unknown as { server: { config: string } }
					replaced.server.config = JSON.stringify({
						type: "streamable-http",
						url: "https://mcp.example.net/mcp",
					})
				})
				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockResolvedValue(undefined)

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Failed to reconnect to server http-server after session expiry",
				)
				expect(
					(mcpHub.connections[0] as unknown as { client: { request: Mock } }).client.request,
				).not.toHaveBeenCalled()
				expect(connectSpy).not.toHaveBeenCalled()
			})

			it("does not rebuild for a 404 on a request that sent no session id", async () => {
				// SDK 1.32.2 stores the 404 response's Mcp-Session-Id before it
				// checks the response status. The guard must read the session
				// id the POST sent, not the post-error transport id.
				const statelessClient = {
					request: vi.fn().mockImplementation(async () => {
						const conn = mcpHub.connections[0] as unknown as { transport: { sessionId?: string } }
						conn.transport.sessionId = "sess-from-404-header"
						throw expiry404()
					}),
					close: vi.fn(),
				}
				mcpHub.connections = [makeConnection(statelessClient, makeTransport(undefined))]
				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockResolvedValue(undefined)

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Error POSTing to endpoint",
				)
				expect(connectSpy).not.toHaveBeenCalled()
				expect(statelessClient.request).toHaveBeenCalledTimes(1)
			})

			it("does not reconnect when the hub is disposed during the recovery notify wait", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				let releaseNotify!: () => void
				const notifyGate = new Promise<void>((resolve) => {
					releaseNotify = resolve
				})
				vi.spyOn(
					mcpHub as unknown as { notifyWebviewOfServerChanges: () => Promise<void> },
					"notifyWebviewOfServerChanges",
				).mockImplementation(() => notifyGate)
				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockResolvedValue(undefined)

				const call = mcpHub.callTool("http-server", "search", { q: "x" })
				await new Promise((resolve) => setTimeout(resolve, 0))
				await mcpHub.dispose()
				releaseNotify()

				await expect(call).rejects.toThrow("Failed to reconnect to server http-server after session expiry")
				expect(connectSpy).not.toHaveBeenCalled()
				expect(vi.mocked(McpOAuthClientProvider.create)).not.toHaveBeenCalled()
			})

			it("closes the auth provider and cancels the OAuth watcher when the user disabled the server during recovery", async () => {
				const authProvider = {
					close: vi.fn().mockResolvedValue(undefined),
				} as unknown as McpOAuthClientProvider
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				const conn = makeConnection(oldClient, makeTransport("sess-old"))
				;(conn as unknown as { authProvider?: McpOAuthClientProvider }).authProvider = authProvider
				mcpHub.connections = [conn]

				// The disable lands during the notify wait, like the settings
				// replacement above.
				vi.spyOn(
					mcpHub as unknown as { notifyWebviewOfServerChanges: () => Promise<void> },
					"notifyWebviewOfServerChanges",
				).mockImplementation(async () => {
					;(mcpHub.connections[0] as unknown as { server: { disabled: boolean } }).server.disabled = true
				})
				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockResolvedValue(undefined)
				const unsubscribe = vi.fn()
				const abortHandle = setTimeout(() => undefined, 60_000)
				;(
					mcpHub as unknown as {
						_oauthWatchers: Map<string, { unsubscribe: () => void; abortHandle: NodeJS.Timeout }>
					}
				)._oauthWatchers.set("http-server:global", { unsubscribe, abortHandle })

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Failed to reconnect to server http-server after session expiry",
				)
				expect(connectSpy).not.toHaveBeenCalled()
				expect(authProvider.close).toHaveBeenCalledTimes(1)
				expect(unsubscribe).toHaveBeenCalledTimes(1)
				expect(
					(mcpHub as unknown as { _oauthWatchers: Map<string, unknown> })._oauthWatchers.has(
						"http-server:global",
					),
				).toBe(false)
				clearTimeout(abortHandle)
			})

			it("settles the tool call within its timeout when the recovery wait stalls", async () => {
				const stalledConfig = JSON.stringify({
					type: "streamable-http",
					url: "https://mcp.example.com/mcp",
					timeout: 1,
				})
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				const conn = makeConnection(oldClient, makeTransport("sess-old"))
				;(conn as unknown as { server: { config: string } }).server.config = stalledConfig
				mcpHub.connections = [conn]

				// The rebuild stalls (an OAuth registration endpoint without a
				// deadline); the call must settle at its own timeout anyway.
				vi.spyOn(
					mcpHub as unknown as { notifyWebviewOfServerChanges: () => Promise<void> },
					"notifyWebviewOfServerChanges",
				).mockImplementation(() => new Promise(() => undefined))
				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockImplementation(() => new Promise(() => undefined))

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Timed out waiting for session recovery on server http-server",
				)
				expect(connectSpy).not.toHaveBeenCalled()
			})

			it("bounds the recovery wait by the remaining timeout budget", async () => {
				const stalledConfig = JSON.stringify({
					type: "streamable-http",
					url: "https://mcp.example.com/mcp",
					timeout: 1,
				})
				const oldClient = {
					request: vi
						.fn()
						.mockImplementation(
							() => new Promise((_resolve, reject) => setTimeout(() => reject(expiry404()), 600)),
						),
					close: vi.fn(),
				}
				const conn = makeConnection(oldClient, makeTransport("sess-old"))
				;(conn as unknown as { server: { config: string } }).server.config = stalledConfig
				mcpHub.connections = [conn]

				// The rebuild stalls after a 404 that arrived late: the deadline
				// must consume the budget the call has left, not restart a full
				// timeout.
				vi.spyOn(
					mcpHub as unknown as { notifyWebviewOfServerChanges: () => Promise<void> },
					"notifyWebviewOfServerChanges",
				).mockImplementation(() => new Promise(() => undefined))
				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockImplementation(() => new Promise(() => undefined))

				const startedAt = Date.now()
				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Timed out waiting for session recovery on server http-server",
				)
				expect(Date.now() - startedAt).toBeLessThan(1500)
				expect(connectSpy).not.toHaveBeenCalled()
			}, 5000)

			it("lets the freshness skip precede the disabled-entry cleanup", async () => {
				const authProvider = {
					close: vi.fn().mockResolvedValue(undefined),
				} as unknown as McpOAuthClientProvider
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				const oldConn = makeConnection(oldClient, makeTransport("sess-old"))
				;(oldConn as unknown as { authProvider?: McpOAuthClientProvider }).authProvider = authProvider
				mcpHub.connections = [oldConn]

				// The entry is disabled and replaced during the notify wait. The
				// freshness skip runs first: the disabled cleanup belongs to the
				// replaced entry and must not run on the old one.
				vi.spyOn(
					mcpHub as unknown as { notifyWebviewOfServerChanges: () => Promise<void> },
					"notifyWebviewOfServerChanges",
				).mockImplementation(async () => {
					;(oldConn as unknown as { server: { disabled: boolean } }).server.disabled = true
					mcpHub.connections = [
						makeConnection(
							{ request: vi.fn().mockResolvedValue({ ok: true }), close: vi.fn() },
							makeTransport("sess-b"),
						),
					]
					const replaced = mcpHub.connections[0] as unknown as { server: { config: string } }
					replaced.server.config = JSON.stringify({
						type: "streamable-http",
						url: "https://mcp.example.net/mcp",
					})
				})
				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockResolvedValue(undefined)

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Failed to reconnect to server http-server after session expiry",
				)
				expect(connectSpy).not.toHaveBeenCalled()
				expect(authProvider.close).not.toHaveBeenCalled()
			})

			it("starts the rebuild even when the connecting notification fails", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				const retryResult = { content: [{ type: "text", text: "recovered" }] }
				const newClient = { request: vi.fn().mockResolvedValue(retryResult), close: vi.fn() }
				vi.spyOn(
					mcpHub as unknown as { notifyWebviewOfServerChanges: () => Promise<void> },
					"notifyWebviewOfServerChanges",
				).mockRejectedValueOnce(new Error("webview gone"))
				vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer").mockImplementation(async () => {
					mcpHub.connections = [makeConnection(newClient, makeTransport("sess-new"))]
				})

				const result = await mcpHub.callTool("http-server", "search", { q: "x" })
				expect(result).toStrictEqual(retryResult)
				expect(newClient.request).toHaveBeenCalledTimes(1)
			})

			it.each([
				{
					label: "removes the server entry",
					mutate: () => {
						mcpHub.connections = []
					},
				},
			])("skips the rebuild when a settings update during the notify wait $label", async ({ mutate }) => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockResolvedValue(undefined)
				vi.spyOn(
					mcpHub as unknown as { notifyWebviewOfServerChanges: () => Promise<void> },
					"notifyWebviewOfServerChanges",
				).mockImplementation(async () => {
					mutate()
				})

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Failed to reconnect to server http-server after session expiry",
				)
				expect(connectSpy).not.toHaveBeenCalled()
			})

			it("lands the entry on disconnected when the user disables during recovery and reconnects on enable", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				const oldTransport = makeTransport("sess-old")
				mcpHub.connections = [makeConnection(oldClient, oldTransport)]

				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockResolvedValue(undefined)
				let toggled = false
				const notices: (string | undefined)[] = []
				vi.spyOn(
					mcpHub as unknown as { notifyWebviewOfServerChanges: () => Promise<void> },
					"notifyWebviewOfServerChanges",
				).mockImplementation(async () => {
					// Snapshot the entry status the webview would see at every
					// notify call: only the disabled branch's terminal notify
					// can observe "disconnected", so its removal goes red here.
					notices.push(
						(mcpHub.connections[0] as unknown as { server: { status: string } } | undefined)?.server
							?.status,
					)
					if (!toggled) {
						toggled = true
						// The real disable path runs while recovery waits on the
						// notification boundary.
						await mcpHub.toggleServerDisabled("http-server", true, "global")
					}
				})

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Failed to reconnect to server http-server after session expiry",
				)

				// The recovery cleanup closed the expired transport and landed
				// the entry on "disconnected"; the rebuild itself never ran.
				expect(oldTransport.close).toHaveBeenCalledTimes(1)
				const conn = mcpHub.connections[0] as unknown as { server: { status: string } }
				expect(conn.server.status).toBe("disconnected")
				expect(notices).toContain("disconnected")
				expect(connectSpy).not.toHaveBeenCalled()

				// A later enable reconnects the server.
				vi.mocked(fs.readFile).mockResolvedValue(
					JSON.stringify({
						mcpServers: {
							"http-server": {
								type: "streamable-http",
								url: "https://mcp.example.com/mcp",
								disabled: false,
							},
						},
					}),
				)
				await mcpHub.toggleServerDisabled("http-server", false, "global")
				expect(connectSpy).toHaveBeenCalledTimes(1)
			})

			it("marks the entry disconnected with the error when the stored config fails to parse during recovery", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				const conn = makeConnection(oldClient, makeTransport("sess-old"))
				// Corrupt stored config: JSON.parse throws inside the rebuild
				// before connectToServer can own (and later delete) the entry.
				;(conn.server as unknown as { config: string }).config = "{not-json"
				mcpHub.connections = [conn]

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow()

				// The rebuild catch marks the still-owned entry "disconnected"
				// with the parse error appended; it must not stay on "connecting".
				const after = mcpHub.connections[0] as unknown as {
					server: { status: string; errorHistory: string[] }
				}
				expect(after.server.status).toBe("disconnected")
				expect(after.server.errorHistory.length).toBeGreaterThan(0)
			})

			it("skips the rebuild when the settings update replaces the connection entry", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockResolvedValue(undefined)
				vi.spyOn(
					mcpHub as unknown as { notifyWebviewOfServerChanges: () => Promise<void> },
					"notifyWebviewOfServerChanges",
				).mockImplementation(async () => {
					// updateServerConnections installs a fresh object mid-flight;
					// the retained reference is no longer the registry entry.
					const replacement = {
						...makeConnection({ request: vi.fn(), close: vi.fn() }, makeTransport("sess-x")),
						type: "disconnected",
					} as unknown as ConnectedMcpConnection
					mcpHub.connections = [replacement]
				})

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow(
					"Failed to reconnect to server http-server after session expiry",
				)
				expect(connectSpy).not.toHaveBeenCalled()
			})

			it("retries on the original global server when a same-named project server appears during recovery", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				const resultGlobal = { content: [{ type: "text", text: "global" }] }
				const resultProject = { content: [{ type: "text", text: "project" }] }
				const globalClient = { request: vi.fn().mockResolvedValue(resultGlobal), close: vi.fn() }
				const projectClient = { request: vi.fn().mockResolvedValue(resultProject), close: vi.fn() }
				const globalConn = makeConnection(globalClient, makeTransport("sess-new"))
				const projectBase = makeConnection(projectClient, makeTransport("sess-proj"))
				const projectConn = {
					...projectBase,
					server: { ...projectBase.server, source: "project" },
				} as unknown as ConnectedMcpConnection

				vi.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer").mockImplementation(async () => {
					mcpHub.connections = [globalConn, projectConn]
				})

				const result = await mcpHub.callTool("http-server", "search", { q: "x" })

				expect(result).toStrictEqual(resultGlobal)
				expect(projectClient.request.mock.calls).toStrictEqual([])
				expect(globalClient.request).toHaveBeenCalledTimes(1)
			})

			it("pins the global source for a legacy connection whose server.source is undefined", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				const legacyConn = makeConnection(oldClient, makeTransport("sess-old"))
				;(legacyConn.server as unknown as { source?: "global" | "project" }).source = undefined
				mcpHub.connections = [legacyConn]

				const result = { content: [{ type: "text", text: "recovered" }] }
				const newClient = { request: vi.fn().mockResolvedValue(result), close: vi.fn() }
				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockImplementation(async () => {
						mcpHub.connections = [makeConnection(newClient, makeTransport("sess-new"))]
					})

				const recovered = await mcpHub.callTool("http-server", "search", { q: "x" })

				expect(recovered).toStrictEqual(result)
				expect(connectSpy.mock.calls[0][2]).toBe("global")
			})

			it("starts no rebuild on a disposed hub", async () => {
				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				await mcpHub.dispose()
				// A recovery attempt racing the shutdown still holds its stale
				// entry: the rebuild must not start, notify, or reconnect.
				mcpHub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]
				const connectSpy = vi
					.spyOn(mcpHub as unknown as McpHubPrivate, "connectToServer")
					.mockResolvedValue(undefined)
				const notifySpy = vi
					.spyOn(
						mcpHub as unknown as { notifyWebviewOfServerChanges: () => Promise<void> },
						"notifyWebviewOfServerChanges",
					)
					.mockResolvedValue(undefined)

				await expect(mcpHub.callTool("http-server", "search", { q: "x" })).rejects.toThrow()
				expect(connectSpy).not.toHaveBeenCalled()
				expect(notifySpy).not.toHaveBeenCalled()
			})

			it("closes the fresh transport when dispose lands during the rebuild handshake", async () => {
				const secretStorage = {
					hasOAuthData: vi.fn().mockResolvedValue(false),
					deleteOAuthData: vi.fn().mockResolvedValue(undefined),
				} as unknown as SecretStorageService
				const hub = new McpHub(mockProvider as ClineProvider, secretStorage)
				await hub.waitUntilReady()

				const streamableModule = await import("@modelcontextprotocol/sdk/client/streamableHttp.js")
				const TransportCtor = streamableModule.StreamableHTTPClientTransport as ReturnType<typeof vi.fn>
				const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
				const ClientCtor = clientModule.Client as ReturnType<typeof vi.fn>

				let releaseRegister!: () => void
				const registerGate = new Promise<void>((resolve) => {
					releaseRegister = resolve
				})
				// Per-instance mock transports. Object.create keeps
				// `instanceof StreamableHTTPClientTransport` true: the recovery
				// guard checks the transport's class. The instance built during
				// the rebuild is the LAST one in the array.
				const transports: { close: Mock }[] = []
				TransportCtor.mockReset()
				TransportCtor.mockImplementation(function () {
					const instance = Object.create(StreamableHTTPClientTransport.prototype as object) as unknown as {
						close: Mock
					}
					instance.close = vi.fn().mockResolvedValue(undefined)
					transports.push(instance)
					return instance as unknown as StreamableHTTPClientTransport
				})
				const freshClient = {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn(),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
				ClientCtor.mockImplementation(function () {
					return freshClient as unknown as Client
				})
				const createdProviders: { close: Mock }[] = []
				vi.mocked(McpOAuthClientProvider.create).mockImplementation(async () => {
					const provider = {
						registerClientIfNeeded: vi.fn().mockImplementation(() => registerGate),
						close: vi.fn().mockResolvedValue(undefined),
					}
					createdProviders.push(provider as unknown as { close: Mock })
					return provider as unknown as McpOAuthClientProvider
				})

				const oldClient = { request: vi.fn().mockRejectedValue(expiry404()), close: vi.fn() }
				hub.connections = [makeConnection(oldClient, makeTransport("sess-old"))]

				const call = hub.callTool("http-server", "search", { q: "x" })
				await vi.waitFor(() => expect(McpOAuthClientProvider.create).toHaveBeenCalledTimes(1))

				// The hub shuts down while the rebuild awaits registration.
				await hub.dispose()
				releaseRegister()

				await expect(call).rejects.toThrow("Failed to reconnect to server http-server after session expiry")
				// The transport the rebuild created is closed and the hub is
				// left with no connection.
				const freshTransport = transports[transports.length - 1]
				expect(transports.length).toBeGreaterThanOrEqual(2)
				expect(freshTransport.close).toHaveBeenCalledTimes(1)
				expect(freshClient.close).toHaveBeenCalledTimes(1)
				expect(hub.connections).toStrictEqual([])
				// Disposal also closed the provider the rebuild had created.
				expect(createdProviders.length).toBeGreaterThanOrEqual(1)
				expect(createdProviders[createdProviders.length - 1].close).toHaveBeenCalledTimes(1)
			})
		})

		describe("file watcher scoping", () => {
			const watcherConfig = { type: "stdio", command: "node", args: [], watchPaths: ["/tmp/watch-scope"] }

			it("keys watchers by name and source so a scoped delete keeps the other source", async () => {
				const hub = mcpHub as unknown as McpHubPrivate
				// Distinct watcher objects per chokidar.watch call: the close
				// assertions pin the watcher objects, not just the map keys.
				const chokidar = (await import("chokidar")).default
				const watchers: { close: Mock }[] = []
				const makeWatcher = () => {
					const watcher = { on: vi.fn().mockReturnThis(), close: vi.fn() }
					watchers.push(watcher as unknown as { close: Mock })
					return watcher
				}
				;(chokidar.watch as unknown as Mock)
					.mockImplementationOnce(makeWatcher)
					.mockImplementationOnce(makeWatcher)
				hub.setupFileWatcher("dup-server", watcherConfig, "global")
				hub.setupFileWatcher("dup-server", watcherConfig, "project")
				const dupKeys = () => [...hub.fileWatchers.keys()].filter((key) => key.startsWith("dup-server:"))
				expect(dupKeys().sort()).toStrictEqual(["dup-server:global", "dup-server:project"])
				const [globalWatcher, projectWatcher] = watchers

				// Recovering (or disabling) the project server must not close the
				// same-named global server's watchers.
				await mcpHub.deleteConnection("dup-server", "project")
				expect(dupKeys()).toStrictEqual(["dup-server:global"])
				expect(projectWatcher.close).toHaveBeenCalledTimes(1)
				expect(globalWatcher.close).not.toHaveBeenCalled()

				// An unscoped delete removes both sources and closes the rest.
				await mcpHub.deleteConnection("dup-server")
				expect(dupKeys()).toStrictEqual([])
				expect(globalWatcher.close).toHaveBeenCalledTimes(1)
				expect(projectWatcher.close).toHaveBeenCalledTimes(1)
			})
		})

		describe("static OAuth configuration", () => {
			it("accepts static OAuth settings for streamable HTTP", () => {
				const result = ServerConfigSchema.parse({
					type: "streamable-http",
					url: "https://mcp.example.com/mcp",
					oauth: {
						clientId: "registered-client",
						scope: "openid profile offline_access",
						redirectUri: "http://localhost:33418/callback",
						resource: false,
					},
				})

				expect(result.oauth).toEqual({
					clientId: "registered-client",
					scope: "openid profile offline_access",
					redirectUri: "http://localhost:33418/callback",
					resource: false,
				})
			})

			it("accepts a static client without other OAuth settings", () => {
				const result = ServerConfigSchema.parse({
					type: "streamable-http",
					url: "https://mcp.example.com/mcp",
					oauth: { clientId: "registered-client" },
				})

				expect(result.oauth).toEqual({ clientId: "registered-client" })
			})

			it.each([
				{ type: "stdio", command: "test", oauth: { clientId: "client" } },
				{ type: "sse", url: "https://mcp.example.com/sse", oauth: { clientId: "client" } },
				{ type: "streamable-http", url: "https://mcp.example.com/mcp", oauth: { clientId: "" } },
				{
					type: "streamable-http",
					url: "https://mcp.example.com/mcp",
					oauth: { clientId: "client", resource: "invalid" },
				},
				{
					type: "streamable-http",
					url: "https://mcp.example.com/mcp",
					oauth: { clientId: "client", resource: true },
				},
				{ type: "streamable-http", url: "https://mcp.example.com/mcp", oauth: { resource: false } },
			])("rejects invalid OAuth configuration: $type", (config) => {
				expect(() => ServerConfigSchema.parse(config)).toThrow()
			})
		})

		describe("timeout configuration", () => {
			it("should validate timeout values", () => {
				// Test valid timeout values
				const validConfig = {
					type: "stdio",
					command: "test",
					timeout: 60,
				}
				expect(() => ServerConfigSchema.parse(validConfig)).not.toThrow()

				// Test invalid timeout values
				const invalidConfigs = [
					{ type: "stdio", command: "test", timeout: 0 }, // Too low
					{ type: "stdio", command: "test", timeout: 3601 }, // Too high
					{ type: "stdio", command: "test", timeout: -1 }, // Negative
				]

				invalidConfigs.forEach((config) => {
					expect(() => ServerConfigSchema.parse(config)).toThrow()
				})
			})

			it("should use default timeout of 60 seconds if not specified", async () => {
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						config: JSON.stringify({ type: "stdio", command: "test" }), // No timeout specified
						status: "connected",
					},
					client: {
						request: vi.fn().mockResolvedValue({ content: [] }),
					} as any,
					transport: {} as any,
				}

				mcpHub.connections = [mockConnection]
				await mcpHub.callTool("test-server", "test-tool")

				expect(mockConnection.client!.request).toHaveBeenCalledWith(
					expect.anything(),
					expect.anything(),
					expect.objectContaining({ timeout: 60000 }), // 60 seconds in milliseconds
				)
			})

			it("should apply configured timeout to tool calls", async () => {
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						config: JSON.stringify({ type: "stdio", command: "test", timeout: 120 }), // 2 minutes
						status: "connected",
					},
					client: {
						request: vi.fn().mockResolvedValue({ content: [] }),
					} as any,
					transport: {} as any,
				}

				mcpHub.connections = [mockConnection]
				await mcpHub.callTool("test-server", "test-tool")

				expect(mockConnection.client!.request).toHaveBeenCalledWith(
					expect.anything(),
					expect.anything(),
					expect.objectContaining({ timeout: 120000 }), // 120 seconds in milliseconds
				)
			})
		})

		describe("updateServerTimeout", () => {
			it("should update server timeout in settings file", async () => {
				const mockConfig = {
					mcpServers: {
						"test-server": {
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 60,
						},
					},
				}

				// Mock reading initial config
				vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

				// Set up mock connection
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						type: "stdio",
						command: "node",
						args: ["test.js"],
						timeout: 60,
						source: "global",
					} as any,
					client: {} as any,
					transport: {} as any,
				}
				mcpHub.connections = [mockConnection]

				await mcpHub.updateServerTimeout("test-server", 120)

				// Verify the config was updated correctly
				// Find the write call with the normalized path
				const normalizedSettingsPath = "/mock/settings/path/cline_mcp_settings.json"
				const writeCalls = vi.mocked(fs.writeFile).mock.calls

				// Find the write call with the normalized path
				const writeCall = writeCalls.find((call: any) => call[0] === normalizedSettingsPath)
				const callToUse = writeCall || writeCalls[0]

				const writtenConfig = JSON.parse(callToUse[1] as string)
				expect(writtenConfig.mcpServers["test-server"].timeout).toBe(120)
			})

			it("should fallback to default timeout when config has invalid timeout", async () => {
				const mockConfig = {
					mcpServers: {
						"test-server": {
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 60,
						},
					},
				}

				// Mock initial read
				vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

				// Set up mock connection before updating
				const mockConnectionInitial: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						type: "stdio",
						command: "node",
						args: ["test.js"],
						timeout: 60,
						source: "global",
					} as any,
					client: {
						request: vi.fn().mockResolvedValue({ content: [] }),
					} as any,
					transport: {} as any,
				}
				mcpHub.connections = [mockConnectionInitial]

				// Update with invalid timeout
				await mcpHub.updateServerTimeout("test-server", 3601)

				// Config is written
				expect(fs.writeFile).toHaveBeenCalled()

				// Setup connection with invalid timeout
				const mockConnectionInvalid: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						config: JSON.stringify({
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 3601, // Invalid timeout
						}),
						status: "connected",
					},
					client: {
						request: vi.fn().mockResolvedValue({ content: [] }),
					} as any,
					transport: {} as any,
				}

				mcpHub.connections = [mockConnectionInvalid]

				// Call tool - should use default timeout
				await mcpHub.callTool("test-server", "test-tool")

				// Verify default timeout was used
				expect(mockConnectionInvalid.client!.request).toHaveBeenCalledWith(
					expect.anything(),
					expect.anything(),
					expect.objectContaining({ timeout: 60000 }), // Default 60 seconds
				)
			})

			it("should accept valid timeout values", async () => {
				const mockConfig = {
					mcpServers: {
						"test-server": {
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 60,
						},
					},
				}

				vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

				// Set up mock connection
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						type: "stdio",
						command: "node",
						args: ["test.js"],
						timeout: 60,
						source: "global",
					} as any,
					client: {} as any,
					transport: {} as any,
				}
				mcpHub.connections = [mockConnection]

				// Test valid timeout values
				const validTimeouts = [1, 60, 3600]
				for (const timeout of validTimeouts) {
					await mcpHub.updateServerTimeout("test-server", timeout)
					expect(fs.writeFile).toHaveBeenCalled()
					vi.clearAllMocks() // Reset for next iteration
					;(fs.readFile as any).mockResolvedValueOnce(JSON.stringify(mockConfig))
				}
			})

			it("should notify webview after updating timeout", async () => {
				const mockConfig = {
					mcpServers: {
						"test-server": {
							type: "stdio",
							command: "node",
							args: ["test.js"],
							timeout: 60,
						},
					},
				}

				vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(mockConfig))

				// Set up mock connection
				const mockConnection: ConnectedMcpConnection = {
					type: "connected",
					server: {
						name: "test-server",
						type: "stdio",
						command: "node",
						args: ["test.js"],
						timeout: 60,
						source: "global",
					} as any,
					client: {} as any,
					transport: {} as any,
				}
				mcpHub.connections = [mockConnection]

				await mcpHub.updateServerTimeout("test-server", 120)

				expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
					expect.objectContaining({
						type: "mcpServers",
					}),
				)
			})
		})
	})

	describe("MCP global enable/disable", () => {
		beforeEach(() => {
			// Clear all mocks before each test
			vi.clearAllMocks()
		})

		it("should disconnect all servers when MCP is toggled from enabled to disabled", async () => {
			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			const mockClient = {
				connect: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				getInstructions: vi.fn().mockReturnValue("test instructions"),
				request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
			}

			Client.mockImplementation(function () {
				return mockClient
			})

			// Start with MCP enabled
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: true })

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"toggle-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create McpHub and let it initialize with MCP enabled
			const mcpHub = new McpHub(mockProvider as ClineProvider)
			await mcpHub.waitUntilReady()

			// Verify server is connected
			const connectedServer = mcpHub.connections.find((conn) => conn.server.name === "toggle-test-server")
			expect(connectedServer).toBeDefined()
			expect(connectedServer!.server.status).toBe("connected")
			expect(connectedServer!.client).toBeDefined()
			expect(connectedServer!.transport).toBeDefined()

			// Now simulate toggling MCP to disabled
			mockProvider.getState = vi.fn().mockResolvedValue({ mcpEnabled: false })

			// Manually trigger what would happen when MCP is disabled
			// (normally this would be triggered by the webview message handler)
			const existingConnections = [...mcpHub.connections]
			for (const conn of existingConnections) {
				await mcpHub.deleteConnection(conn.server.name, conn.server.source)
			}
			await mcpHub.refreshAllConnections()

			// Verify server is now tracked but disconnected
			const disconnectedServer = mcpHub.connections.find((conn) => conn.server.name === "toggle-test-server")
			expect(disconnectedServer).toBeDefined()
			expect(disconnectedServer!.server.status).toBe("disconnected")
			expect(disconnectedServer!.client).toBeNull()
			expect(disconnectedServer!.transport).toBeNull()

			// Verify close was called on the original client and transport
			expect(mockClient.close).toHaveBeenCalled()
			expect(mockTransport.close).toHaveBeenCalled()
		})

		it("should not connect to servers when MCP is globally disabled", async () => {
			// Mock provider with mcpEnabled: false
			const disabledMockProvider = {
				ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				postMessageToWebview: vi.fn(),
				getState: vi.fn().mockResolvedValue({ mcpEnabled: false }),
				context: mockProvider.context,
			}

			// Mock the config file read with a different server name to avoid conflicts
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"disabled-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create a new McpHub instance with disabled MCP
			const mcpHub = new McpHub(disabledMockProvider as unknown as ClineProvider)

			// Wait for initialization
			await mcpHub.waitUntilReady()

			// Find the disabled-test-server
			const disabledServer = mcpHub.connections.find((conn) => conn.server.name === "disabled-test-server")

			// Verify that the server is tracked but not connected
			expect(disabledServer).toBeDefined()
			expect(disabledServer!.server.status).toBe("disconnected")
			expect(disabledServer!.client).toBeNull()
			expect(disabledServer!.transport).toBeNull()
		})

		it("should connect to servers when MCP is globally enabled", async () => {
			// Clear all mocks
			vi.clearAllMocks()

			// Mock StdioClientTransport
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>

			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function () {
				return mockTransport
			})

			// Mock Client
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			const Client = clientModule.Client as ReturnType<typeof vi.fn>

			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			// Mock provider with mcpEnabled: true
			const enabledMockProvider = {
				ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				postMessageToWebview: vi.fn(),
				getState: vi.fn().mockResolvedValue({ mcpEnabled: true }),
				context: mockProvider.context,
			}

			// Mock the config file read with a different server name
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"enabled-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create a new McpHub instance with enabled MCP
			const mcpHub = new McpHub(enabledMockProvider as unknown as ClineProvider)

			// Wait for initialization
			await mcpHub.waitUntilReady()

			// Find the enabled-test-server
			const enabledServer = mcpHub.connections.find((conn) => conn.server.name === "enabled-test-server")

			// Verify that the server is connected
			expect(enabledServer).toBeDefined()
			expect(enabledServer!.server.status).toBe("connected")
			expect(enabledServer!.client).toBeDefined()
			expect(enabledServer!.transport).toBeDefined()

			// Verify StdioClientTransport was called
			expect(StdioClientTransport).toHaveBeenCalled()
		})

		it("should handle refreshAllConnections when MCP is disabled", async () => {
			// Mock provider with mcpEnabled: false
			const disabledMockProvider = {
				ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				postMessageToWebview: vi.fn(),
				getState: vi.fn().mockResolvedValue({ mcpEnabled: false }),
				context: mockProvider.context,
			}

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"refresh-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create McpHub with disabled MCP
			const mcpHub = new McpHub(disabledMockProvider as unknown as ClineProvider)
			await mcpHub.waitUntilReady()

			// Clear previous calls
			vi.clearAllMocks()

			// Call refreshAllConnections
			await mcpHub.refreshAllConnections()

			// Verify that servers are tracked but not connected
			const server = mcpHub.connections.find((conn) => conn.server.name === "refresh-test-server")
			expect(server).toBeDefined()
			expect(server!.server.status).toBe("disconnected")
			expect(server!.client).toBeNull()
			expect(server!.transport).toBeNull()

			// Verify postMessageToWebview was called to update the UI
			expect(disabledMockProvider.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "mcpServers",
				}),
			)
		})

		it("should skip restarting connection when MCP is disabled", async () => {
			// Mock provider with mcpEnabled: false
			const disabledMockProvider = {
				ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				ensureMcpServersDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
				postMessageToWebview: vi.fn(),
				getState: vi.fn().mockResolvedValue({ mcpEnabled: false }),
				context: mockProvider.context,
			}

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"restart-test-server": {
							command: "node",
							args: ["test.js"],
						},
					},
				}),
			)

			// Create McpHub with disabled MCP
			const mcpHub = new McpHub(disabledMockProvider as unknown as ClineProvider)
			await mcpHub.waitUntilReady()

			// Set isConnecting to false to ensure it's properly reset
			mcpHub.isConnecting = false

			// Try to restart a connection
			await mcpHub.restartConnection("restart-test-server")

			// Verify that isConnecting was reset to false
			expect(mcpHub.isConnecting).toBe(false)

			// Verify that the server remains disconnected
			const server = mcpHub.connections.find((conn) => conn.server.name === "restart-test-server")
			expect(server).toBeDefined()
			expect(server!.server.status).toBe("disconnected")
			expect(server!.client).toBeNull()
			expect(server!.transport).toBeNull()
		})
	})

	describe("Windows command wrapping", () => {
		let StdioClientTransport: ReturnType<typeof vi.fn>
		let Client: ReturnType<typeof vi.fn>

		beforeEach(async () => {
			// Reset mocks
			vi.clearAllMocks()

			// Get references to the mocked constructors
			const stdioModule = await import("@modelcontextprotocol/sdk/client/stdio.js")
			const clientModule = await import("@modelcontextprotocol/sdk/client/index.js")
			StdioClientTransport = stdioModule.StdioClientTransport as ReturnType<typeof vi.fn>
			Client = clientModule.Client as ReturnType<typeof vi.fn>

			// Mock Windows platform
			Object.defineProperty(process, "platform", {
				value: "win32",
				writable: true,
				enumerable: true,
				configurable: true,
			})
		})

		it("should wrap commands with cmd.exe on Windows", async () => {
			// Mock StdioClientTransport
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function (config: any) {
				// Verify that cmd.exe wrapping is applied
				expect(config.command).toBe("cmd.exe")
				expect(config.args).toEqual([
					"/c",
					"npx",
					"-y",
					"@modelcontextprotocol/server-filesystem",
					"/test/path",
				])
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-npx-server": {
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-filesystem", "/test/path"],
						},
					},
				}),
			)

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Wait for initialization
			await mcpHub.waitUntilReady()

			// Verify StdioClientTransport was called with wrapped command
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "cmd.exe",
					args: ["/c", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/test/path"],
				}),
			)
		})

		it("should not wrap commands on non-Windows platforms", async () => {
			// Mock non-Windows platform
			Object.defineProperty(process, "platform", {
				value: "darwin",
				writable: true,
				enumerable: true,
				configurable: true,
			})

			// Mock StdioClientTransport
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function (config: any) {
				// Verify that no cmd.exe wrapping is applied
				expect(config.command).toBe("npx")
				expect(config.args).toEqual(["-y", "@modelcontextprotocol/server-filesystem", "/test/path"])
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			// Mock the config file read
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-npx-server": {
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-filesystem", "/test/path"],
						},
					},
				}),
			)

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Wait for initialization
			await mcpHub.waitUntilReady()

			// Verify StdioClientTransport was called without wrapping
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "npx",
					args: ["-y", "@modelcontextprotocol/server-filesystem", "/test/path"],
				}),
			)
		})

		it("should not double-wrap commands that are already cmd.exe", async () => {
			// Mock Windows platform
			Object.defineProperty(process, "platform", {
				value: "win32",
				writable: true,
				enumerable: true,
				configurable: true,
			})

			// Mock StdioClientTransport
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function (config: any) {
				// Verify that cmd.exe is not double-wrapped
				expect(config.command).toBe("cmd.exe")
				expect(config.args).toEqual(["/c", "echo", "test"])
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			// Mock the config file read with cmd.exe already as command
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-cmd-server": {
							command: "cmd.exe",
							args: ["/c", "echo", "test"],
						},
					},
				}),
			)

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Wait for initialization
			await mcpHub.waitUntilReady()

			// Verify StdioClientTransport was called without double-wrapping
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "cmd.exe",
					args: ["/c", "echo", "test"],
				}),
			)
		})

		it("should handle npx.ps1 scenario from node version managers", async () => {
			// Mock Windows platform
			Object.defineProperty(process, "platform", {
				value: "win32",
				writable: true,
				enumerable: true,
				configurable: true,
			})

			// Mock StdioClientTransport to simulate the ENOENT error without wrapping
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			let callCount = 0
			StdioClientTransport.mockImplementation(function (config: any) {
				callCount++
				// First call would fail with ENOENT if not wrapped
				// Second call should be wrapped with cmd.exe
				if (callCount === 1) {
					// This simulates what would happen without wrapping
					expect(config.command).toBe("cmd.exe")
					expect(config.args[0]).toBe("/c")
					expect(config.args[1]).toBe("npx")
				}
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			// Mock the config file read - simulating fnm/nvm-windows scenario
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-fnm-npx-server": {
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-example"],
							env: {
								// Simulate fnm environment
								FNM_DIR: "C:\\Users\\test\\.fnm",
								FNM_NODE_DIST_MIRROR: "https://nodejs.org/dist",
								FNM_ARCH: "x64",
							},
						},
					},
				}),
			)

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Wait for initialization
			await mcpHub.waitUntilReady()

			// Verify that the command was wrapped with cmd.exe
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "cmd.exe",
					args: ["/c", "npx", "-y", "@modelcontextprotocol/server-example"],
					env: expect.objectContaining({
						FNM_DIR: "C:\\Users\\test\\.fnm",
						FNM_NODE_DIST_MIRROR: "https://nodejs.org/dist",
						FNM_ARCH: "x64",
					}),
				}),
			)
		})

		it("should handle case-insensitive cmd command check", async () => {
			// Mock Windows platform
			Object.defineProperty(process, "platform", {
				value: "win32",
				writable: true,
				enumerable: true,
				configurable: true,
			})

			// Mock StdioClientTransport
			const mockTransport = {
				start: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
				stderr: {
					on: vi.fn(),
				},
				onerror: null,
				onclose: null,
			}

			StdioClientTransport.mockImplementation(function (config: any) {
				// Verify that CMD (uppercase) is not double-wrapped
				expect(config.command).toBe("CMD")
				expect(config.args).toEqual(["/c", "echo", "test"])
				return mockTransport
			})

			// Mock Client
			Client.mockImplementation(function () {
				return {
					connect: vi.fn().mockResolvedValue(undefined),
					close: vi.fn().mockResolvedValue(undefined),
					getInstructions: vi.fn().mockReturnValue("test instructions"),
					request: vi.fn().mockResolvedValue({ tools: [], resources: [], resourceTemplates: [] }),
				}
			})

			// Mock the config file read with CMD (uppercase) as command
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					mcpServers: {
						"test-cmd-uppercase-server": {
							command: "CMD",
							args: ["/c", "echo", "test"],
						},
					},
				}),
			)

			// Create a new McpHub instance
			const mcpHub = new McpHub(mockProvider as ClineProvider)

			// Wait for initialization
			await mcpHub.waitUntilReady()

			// Verify StdioClientTransport was called without double-wrapping
			expect(StdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					command: "CMD",
					args: ["/c", "echo", "test"],
				}),
			)
		})
	})

	describe("_initiateOAuthFlow with persistent notification", () => {
		const serverName = "oauth-server"
		const serverUrl = "https://example.com/mcp"
		const source = "global" as const
		const config = ServerConfigSchema.parse({ type: "streamable-http", url: serverUrl })

		let mockAuthProvider: any
		let mockTransport: any
		let mockConnection: any
		let mockSecretStorage: any
		let vsc: any

		beforeEach(async () => {
			vi.clearAllMocks()
			vsc = await import("vscode")

			mockAuthProvider = {
				openBrowser: vi.fn().mockResolvedValue(undefined),
				waitForAuthCode: vi.fn().mockResolvedValue("auth-code-123"),
				exchangeCodeForTokens: vi.fn().mockResolvedValue(undefined),
				close: vi.fn().mockResolvedValue(undefined),
			}

			mockTransport = {}

			mockConnection = {
				server: {
					status: "connecting",
					config: JSON.stringify(config),
					name: serverName,
				},
			}

			mockSecretStorage = {
				getOAuthData: vi.fn().mockResolvedValue(null),
				onDidChange: vi.fn().mockImplementation(() => vi.fn()),
			}
			;(mcpHub as any).secretStorage = mockSecretStorage

			vi.spyOn(mcpHub as any, "deleteConnection").mockResolvedValue(undefined)
			vi.spyOn(mcpHub as any, "connectToServer").mockResolvedValue(undefined)
			vi.spyOn(mcpHub as any, "notifyWebviewOfServerChanges").mockResolvedValue(undefined)
			vi.spyOn(mcpHub as any, "findConnection").mockReturnValue(mockConnection)
			vi.spyOn(mcpHub as any, "validateServerConfig").mockReturnValue(config)
			vi.spyOn(mcpHub as any, "appendErrorMessage").mockReturnValue(undefined)
		})

		afterEach(() => {
			vi.useRealTimers()
		})

		it("should use withProgress for persistent notification", async () => {
			vsc.window.showInformationMessage.mockResolvedValueOnce(t("mcp:oauth.flow.authenticateButton") as any)
			vi.spyOn(mcpHub as any, "_completeOAuthFlow").mockResolvedValue(undefined)

			await (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			expect(vsc.window.withProgress).toHaveBeenCalledWith(
				expect.objectContaining({
					location: vsc.ProgressLocation.Notification,
					cancellable: true,
				}),
				expect.any(Function),
			)
		})

		it("should update progress bar hint when toast is dismissed without clicking Authenticate", async () => {
			let capturedProgress: any
			vsc.window.withProgress.mockImplementationOnce((_options: any, task: any) => {
				capturedProgress = { report: vi.fn() }
				const cancellationToken = {
					isCancellationRequested: false,
					onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })),
					_fire: vi.fn(),
				}
				return task(capturedProgress, cancellationToken)
			})

			vsc.window.showInformationMessage.mockResolvedValueOnce(undefined as any)
			vi.useFakeTimers()

			const flowPromise = (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			await vi.advanceTimersByTimeAsync(OAUTH_FLOW_TIMEOUT_MS)
			await flowPromise

			expect(vsc.window.showInformationMessage).toHaveBeenCalledTimes(1)
			expect(capturedProgress.report).toHaveBeenCalledWith({
				message: t("mcp:oauth.flow.dismissedHint"),
			})
		})

		it("should resolve when cross-window tokens arrive", async () => {
			vsc.window.showInformationMessage.mockImplementation(() => {
				return new Promise(() => {})
			})

			mockSecretStorage.onDidChange.mockImplementation((_key: string, cb: () => void) => {
				queueMicrotask(() => {
					mockSecretStorage.getOAuthData.mockResolvedValue({
						expires_at: Date.now() + 10 * 60 * 1000,
					})
					cb()
				})
				return vi.fn()
			})

			await (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			expect(mockAuthProvider.close).toHaveBeenCalled()
			expect((mcpHub as any).deleteConnection).toHaveBeenCalledWith(serverName, source)
			expect((mcpHub as any).connectToServer).toHaveBeenCalled()
		})

		it("should skip flow when valid tokens already exist", async () => {
			mockSecretStorage.getOAuthData.mockResolvedValue({
				expires_at: Date.now() + 10 * 60 * 1000,
			})

			await (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			expect(vsc.window.withProgress).not.toHaveBeenCalled()
			expect(mockAuthProvider.close).toHaveBeenCalled()
			expect((mcpHub as any).deleteConnection).toHaveBeenCalledWith(serverName, source)
			expect((mcpHub as any).connectToServer).toHaveBeenCalled()
		})

		it("should disconnect and flag error when user cancels the OAuth flow", async () => {
			// Override withProgress for this test to capture the cancellation token
			let capturedCancellationToken: any
			vsc.window.withProgress.mockImplementationOnce((_options: any, task: any) => {
				const progress = { report: vi.fn() }
				const tokenListeners: Array<() => void> = []
				capturedCancellationToken = {
					isCancellationRequested: false,
					onCancellationRequested: vi.fn((cb: () => void) => {
						tokenListeners.push(cb)
						return { dispose: vi.fn() }
					}),
					_fire: () => tokenListeners.forEach((cb) => cb()),
				}
				return task(progress, capturedCancellationToken)
			})

			const flowPromise = (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			// Wait for withProgress to be invoked: getOAuthData must resolve first,
			// then the continuation calls withProgress synchronously, setting capturedCancellationToken.
			await vi.waitFor(() => expect(capturedCancellationToken).toBeDefined())
			capturedCancellationToken._fire()

			await flowPromise

			expect(mockConnection.server.status).toBe("disconnected")
			expect((mcpHub as any).appendErrorMessage).toHaveBeenCalled()
			expect(mockAuthProvider.close).toHaveBeenCalled()
		})

		it("should handle a token that is already cancelled at listener registration time", async () => {
			// Regression: VS Code's CancellationToken.onCancellationRequested() fires the
			// callback synchronously inside the registration call when the token is already
			// cancelled. If cleanup() captures `const cancellationDisposable = onCancellationRequested(...)`
			// from outer scope, the callback runs while that binding is still in the temporal
			// dead zone and accessing it throws ReferenceError. cleanup() must therefore
			// receive the disposable as a parameter and the cancellation callback must invoke
			// cleanup() without it.
			vsc.window.withProgress.mockImplementationOnce((_options: any, task: any) => {
				const progress = { report: vi.fn() }
				const cancellationToken = {
					isCancellationRequested: true,
					// Fire synchronously during registration — simulates an already-cancelled
					// token in real VS Code.
					onCancellationRequested: vi.fn((cb: () => void) => {
						cb()
						return { dispose: vi.fn() }
					}),
				}
				return task(progress, cancellationToken)
			})

			await expect(
				(mcpHub as any)._initiateOAuthFlow(
					serverName,
					source,
					config,
					mockAuthProvider,
					mockTransport,
					mockConnection,
				),
			).resolves.toBeUndefined()

			expect(mockConnection.server.status).toBe("disconnected")
			expect((mcpHub as any).appendErrorMessage).toHaveBeenCalled()
			expect(mockAuthProvider.close).toHaveBeenCalled()

			// Pin the watcher-after-cleanup race: when the cancellation callback fires
			// synchronously during onCancellationRequested(...) registration, cleanup()
			// runs before the _oauthWatchers.set() that would have added the entry.
			// If the registration happens AFTER the callback is installed, the entry
			// is added after disposal and remains orphaned in the map. Registering the
			// watcher BEFORE installing the callback ensures cleanup() finds and
			// deletes it cleanly.
			expect((mcpHub as any)._oauthWatchers.has(`${serverName}:${source}`)).toBe(false)
		})

		it("should disconnect and flag error when OAuth flow times out", async () => {
			vi.useFakeTimers()
			vsc.window.showInformationMessage.mockImplementation(() => {
				return new Promise(() => {})
			})

			const flowPromise = (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			await vi.advanceTimersByTimeAsync(OAUTH_FLOW_TIMEOUT_MS)
			await flowPromise

			expect(mockConnection.server.status).toBe("disconnected")
			expect((mcpHub as any).appendErrorMessage).toHaveBeenCalled()
			expect(mockAuthProvider.close).toHaveBeenCalled()
		})

		it("should dispose the cancellation listener when the OAuth flow times out", async () => {
			vi.useFakeTimers()
			const mockDispose = vi.fn()
			vsc.window.withProgress.mockImplementationOnce((_options: any, task: any) => {
				const progress = { report: vi.fn() }
				const cancellationToken = {
					isCancellationRequested: false,
					onCancellationRequested: vi.fn(() => ({ dispose: mockDispose })),
				}
				return task(progress, cancellationToken)
			})
			vsc.window.showInformationMessage.mockImplementation(() => new Promise(() => {}))

			const flowPromise = (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			await vi.advanceTimersByTimeAsync(OAUTH_FLOW_TIMEOUT_MS)
			await flowPromise

			// cleanup(cancellationDisposable) inside the timeout handler must dispose the listener
			expect(mockDispose).toHaveBeenCalled()
		})

		it("should resolve without calling _completeOAuthFlow when tokens exist at click time", async () => {
			// Tokens are present when Authenticate is clicked (click-time guard in the loop).
			// First call (pre-withProgress early-return check) returns null so withProgress runs.
			// Second call (after click) returns valid tokens, exercising the click-time guard.
			vsc.window.showInformationMessage.mockResolvedValueOnce(t("mcp:oauth.flow.authenticateButton") as any)
			mockSecretStorage.getOAuthData
				.mockResolvedValueOnce(null) // pre-check: no tokens yet, flow proceeds to withProgress
				.mockResolvedValue({ expires_at: Date.now() + 10 * 60 * 1000 }) // at click time

			const completeOAuthSpy = vi.spyOn(mcpHub as any, "_completeOAuthFlow")

			await (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			expect(completeOAuthSpy).not.toHaveBeenCalled()
			expect(mockAuthProvider.close).toHaveBeenCalled()
			expect((mcpHub as any).deleteConnection).toHaveBeenCalledWith(serverName, source)
			expect((mcpHub as any).connectToServer).toHaveBeenCalled()
		})

		it("should resolve cleanly even when _completeOAuthFlow throws", async () => {
			vsc.window.showInformationMessage.mockResolvedValueOnce(t("mcp:oauth.flow.authenticateButton") as any)
			vi.spyOn(mcpHub as any, "_completeOAuthFlow").mockRejectedValue(new Error("network failure"))

			await expect(
				(mcpHub as any)._initiateOAuthFlow(
					serverName,
					source,
					config,
					mockAuthProvider,
					mockTransport,
					mockConnection,
				),
			).resolves.toBeUndefined()
		})

		it("should record the callback error and disconnect when waitForAuthCode rejects", async () => {
			vsc.window.showInformationMessage.mockResolvedValueOnce(t("mcp:oauth.flow.authenticateButton"))
			// The provider reports a callback listener failure, such as a timeout before the user authenticated.
			mockAuthProvider.waitForAuthCode.mockRejectedValueOnce(new Error("Callback timeout"))

			await mcpHub["_initiateOAuthFlow"](
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			expect(mockAuthProvider.openBrowser).toHaveBeenCalledTimes(1)
			expect(mockAuthProvider.exchangeCodeForTokens).not.toHaveBeenCalled()
			expect(mockAuthProvider.close).toHaveBeenCalled()
			expect(mockConnection.server.status).toBe("disconnected")
			expect(mcpHub["appendErrorMessage"]).toHaveBeenCalledTimes(1)
			expect(mcpHub["appendErrorMessage"]).toHaveBeenCalledWith(mockConnection, "Callback timeout")
			expect(mcpHub["connectToServer"]).not.toHaveBeenCalled()
		})

		it("should disconnect and flag error when Cancel is pressed after Authenticate is clicked", async () => {
			// Simulate: user clicks Authenticate in the toast, then cancels via the progress bar
			// while waitForAuthCode is still pending.
			let capturedCancellationToken: any
			vsc.window.withProgress.mockImplementationOnce((_options: any, task: any) => {
				const progress = { report: vi.fn() }
				const tokenListeners: Array<() => void> = []
				capturedCancellationToken = {
					isCancellationRequested: false,
					onCancellationRequested: vi.fn((cb: () => void) => {
						tokenListeners.push(cb)
						return { dispose: vi.fn() }
					}),
					_fire: () => {
						capturedCancellationToken.isCancellationRequested = true
						tokenListeners.forEach((cb) => cb())
					},
				}
				return task(progress, capturedCancellationToken)
			})

			// Toast resolves immediately with Authenticate clicked
			vsc.window.showInformationMessage.mockResolvedValueOnce(t("mcp:oauth.flow.authenticateButton") as any)
			mockSecretStorage.getOAuthData.mockResolvedValue(null) // no pre-existing tokens

			// waitForAuthCode never resolves — simulates browser waiting for the callback
			mockAuthProvider.waitForAuthCode.mockReturnValue(new Promise(() => {}))

			const flowPromise = (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			// Let the flow advance: getOAuthData resolves, withProgress runs,
			// showInformationMessage resolves (Authenticate clicked), getOAuthData
			// re-checked (null), cleanup() called, _completeOAuthFlow entered,
			// openBrowser() called, then waitForAuthCode blocks.
			await new Promise((r) => setTimeout(r, 0))

			// Fire Cancel on the progress bar while waitForAuthCode is blocked
			capturedCancellationToken._fire()

			await flowPromise

			expect(mockConnection.server.status).toBe("disconnected")
			expect((mcpHub as any).appendErrorMessage).toHaveBeenCalledWith(
				mockConnection,
				t("mcp:oauth.flow.cancelled"),
			)
			expect(mockAuthProvider.close).toHaveBeenCalled()
		})

		it("should close the provider when the hub is disposed during the initial token read", async () => {
			let resolveTokenRead!: (value: null) => void
			mockSecretStorage.getOAuthData.mockReturnValueOnce(
				new Promise<null>((resolve) => {
					resolveTokenRead = resolve
				}),
			)

			const flowPromise = mcpHub["_initiateOAuthFlow"](
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)
			mcpHub["isDisposed"] = true
			resolveTokenRead(null)
			await flowPromise

			expect(mockAuthProvider.close).toHaveBeenCalledTimes(1)
			expect(vsc.window.withProgress).not.toHaveBeenCalled()
		})

		it("should not reconnect when hub is disposed while cross-window tokens arrive", async () => {
			vi.useFakeTimers()
			vsc.window.showInformationMessage.mockImplementation(() => {
				return new Promise(() => {})
			})

			mockSecretStorage.onDidChange.mockImplementation((_key: string, cb: () => void) => {
				queueMicrotask(() => {
					// Dispose the hub before the token callback runs
					;(mcpHub as any).isDisposed = true
					mockSecretStorage.getOAuthData.mockResolvedValue({
						expires_at: Date.now() + 10 * 60 * 1000,
					})
					cb()
				})
				return vi.fn()
			})

			const flowPromise = (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			// Timeout to unblock the flow (watcher bailed due to isDisposed)
			await vi.advanceTimersByTimeAsync(OAUTH_FLOW_TIMEOUT_MS)
			await flowPromise

			expect((mcpHub as any).connectToServer).not.toHaveBeenCalled()
		})

		it("should not reconnect when cross-window watcher fires but token is missing or expired", async () => {
			vi.useFakeTimers()
			vsc.window.showInformationMessage.mockImplementation(() => {
				return new Promise(() => {})
			})

			// onDidChange fires immediately (simulates a storage event during the read gap)
			// but getOAuthData returns undefined — no valid token written.
			mockSecretStorage.onDidChange.mockImplementation((_key: string, cb: () => void) => {
				cb() // fires synchronously — sets crossWindowTokenWritten flag
				return vi.fn()
			})
			mockSecretStorage.getOAuthData.mockResolvedValue(undefined)

			const flowPromise = (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			// Advance past the timeout so the flow can settle
			await vi.advanceTimersByTimeAsync(OAUTH_FLOW_TIMEOUT_MS)
			await flowPromise

			// Should NOT have tried to reconnect — the watcher fired but no valid token exists
			expect((mcpHub as any).connectToServer).not.toHaveBeenCalledWith(serverName, expect.anything(), source)
		})

		it("should reconnect when cross-window token is written while getOAuthData is in-flight", async () => {
			// This covers the race: onDidChange fires BEFORE getOAuthData resolves.
			// The flag causes a second read which finds the now-valid token.
			let resolveGetOAuthData!: (value: any) => void
			mockSecretStorage.getOAuthData
				// First call (during the race window) — delayed, returns undefined
				.mockImplementationOnce(
					() =>
						new Promise((r) => {
							resolveGetOAuthData = r
						}),
				)
				// Second call (after watcher fires) — valid token available
				.mockResolvedValueOnce({ expires_at: Date.now() + 10 * 60 * 1000 })

			// Watcher fires synchronously before getOAuthData resolves
			mockSecretStorage.onDidChange.mockImplementation((_key: string, cb: () => void) => {
				cb()
				return vi.fn()
			})

			const flowPromise = (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			// Now let the first getOAuthData resolve with undefined
			resolveGetOAuthData(undefined)
			await flowPromise

			expect(mockAuthProvider.close).toHaveBeenCalled()
			expect((mcpHub as any).deleteConnection).toHaveBeenCalledWith(serverName, source)
			expect((mcpHub as any).connectToServer).toHaveBeenCalled()
			expect(vsc.window.withProgress).not.toHaveBeenCalled()
		})

		it("should cancel the previous watcher when called again for the same server", async () => {
			vi.useFakeTimers()
			vsc.window.showInformationMessage.mockImplementation(() => {
				return new Promise(() => {})
			})

			// Start first flow (intentionally not awaited — the second call orphans it)
			;(mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			// Flush microtasks: getOAuthData resolves, then withProgress fires synchronously
			// (registering the watcher) — no tick-counting needed.
			await vi.advanceTimersByTimeAsync(0)
			expect((mcpHub as any)._oauthWatchers.size).toBe(1)
			const firstEntry = (mcpHub as any)._oauthWatchers.get(`${serverName}:${source}`)

			// Start second flow for the same server — should tear down the first watcher
			const secondFlow = (mcpHub as any)._initiateOAuthFlow(
				serverName,
				source,
				config,
				mockAuthProvider,
				mockTransport,
				mockConnection,
			)

			await vi.advanceTimersByTimeAsync(0)
			// Still exactly one watcher for this server key
			expect((mcpHub as any)._oauthWatchers.size).toBe(1)
			// The first watcher's unsubscribe must have been called before replacement
			expect(firstEntry.unsubscribe).toHaveBeenCalledOnce()
			// Watcher entry was replaced (second flow's entry, not first)
			const secondEntry = (mcpHub as any)._oauthWatchers.get(`${serverName}:${source}`)
			expect(secondEntry).not.toBe(firstEntry)

			// Advance past timeout so the second flow resolves
			await vi.advanceTimersByTimeAsync(OAUTH_FLOW_TIMEOUT_MS)
			await secondFlow
		})
	})
})
