// npx vitest core/webview/__tests__/webviewMessageHandler.spec.ts

import type { Mock } from "vitest"
import { defaultModeSlug } from "../../../shared/modes"

// Mock dependencies - must come before imports
vi.mock("../../../api/providers/fetchers/modelCache")
// The refactor routes model-list fetches through an ApiHandler built by buildApiHandler.
// Mock it so the handler is a lightweight double instead of a real provider (which would
// require credentials and other un-mocked collaborators).
vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn().mockReturnValue({
		getModel: vi.fn().mockReturnValue({ id: "claude-3-sonnet" }),
	}),
}))
vi.mock("../../../services/zoo-code-auth", () => ({
	disconnectZooCode: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("../../../api/providers/fetchers/lmstudio", () => ({
	getLMStudioModels: vi.fn(),
}))

vi.mock("../../../integrations/theme/getTheme", () => ({
	getTheme: vi.fn().mockResolvedValue({}),
}))

vi.mock("../../../integrations/openai-codex/oauth", () => ({
	openAiCodexOAuthManager: {
		getAccessToken: vi.fn(),
		getAccountId: vi.fn(),
	},
}))

vi.mock("../../../integrations/openai-codex/rate-limits", () => ({
	fetchOpenAiCodexRateLimitInfo: vi.fn(),
}))

vi.mock("../../../services/command/commands", () => ({
	getCommands: vi.fn(),
}))

vi.mock("../../../services/destructive-command-guard", () => ({
	ensureDcgInstalled: vi.fn(),
}))

vi.mock("@anthropic-ai/vertex-sdk", () => ({
	AnthropicVertex: vi.fn(),
}))

vi.mock("google-auth-library", () => ({
	GoogleAuth: vi.fn(),
}))

vi.mock("ollama", () => ({
	Ollama: vi.fn(),
}))

// Mock the diagnosticsHandler module
vi.mock("../diagnosticsHandler", () => ({
	generateErrorDiagnostics: vi.fn().mockResolvedValue({ success: true, filePath: "/tmp/diagnostics.json" }),
}))

vi.mock("../rulesMessageHandler", () => ({
	handleRequestRules: vi.fn(),
	handleCreateRule: vi.fn(),
	handleDeleteRule: vi.fn(),
	handleOpenRuleFile: vi.fn(),
	handleOpenRulesDirectory: vi.fn(),
}))

vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		hasInstance: vi.fn().mockReturnValue(false),
		instance: {
			updateTelemetryState: vi.fn(),
			captureTelemetrySettingsChanged: vi.fn(),
		},
	},
}))

import type { ModelRecord } from "@roo-code/types"
import * as vsCodeLmProvider from "../../../api/providers/vscode-lm"
import * as copilotProvider from "../../../api/providers/github-copilot"

import { webviewMessageHandler } from "../webviewMessageHandler"
import { registerCopilotModelBroadcast } from "../../../services/language-models/copilotModelBroadcast"
import type { ClineProvider } from "../ClineProvider"
import { experimentDefault } from "../../../shared/experiments"
import { flushModels, getModels } from "../../../api/providers/fetchers/modelCache"
import { getLMStudioModels } from "../../../api/providers/fetchers/lmstudio"
import { getCommands } from "../../../services/command/commands"
import { ensureDcgInstalled } from "../../../services/destructive-command-guard"
import {
	handleCreateRule,
	handleDeleteRule,
	handleOpenRuleFile,
	handleOpenRulesDirectory,
	handleRequestRules,
} from "../rulesMessageHandler"
const { openAiCodexOAuthManager } = await import("../../../integrations/openai-codex/oauth")
const { fetchOpenAiCodexRateLimitInfo } = await import("../../../integrations/openai-codex/rate-limits")

const mockGetModels = getModels as Mock<typeof getModels>
const mockFlushModels = flushModels as Mock<typeof flushModels>
const mockGetLMStudioModels = getLMStudioModels as Mock<typeof getLMStudioModels>
const mockGetCommands = vi.mocked(getCommands)
const mockGetAccessToken = vi.mocked(openAiCodexOAuthManager.getAccessToken)
const mockGetAccountId = vi.mocked(openAiCodexOAuthManager.getAccountId)
const mockFetchOpenAiCodexRateLimitInfo = vi.mocked(fetchOpenAiCodexRateLimitInfo)

// Mock ClineProvider
const mockClineProvider = {
	getState: vi.fn(),
	postMessageToWebview: vi.fn(),
	customModesManager: {
		getCustomModes: vi.fn(),
		deleteCustomMode: vi.fn(),
	},
	context: {
		extensionPath: "/mock/extension/path",
		globalStorageUri: { fsPath: "/mock/global/storage" },
	},
	// The per-view write path; deleteCustomMode routes its mode reset through it.
	setValue: vi.fn(),
	// deleteCustomMode also clears the same slug out of every other live view's per-view state.
	clearViewLocalModeForDeletedSlug: vi.fn().mockResolvedValue(undefined),
	contextProxy: {
		context: {
			extensionPath: "/mock/extension/path",
			globalStorageUri: { fsPath: "/mock/global/storage" },
		},
		setValue: vi.fn(),
		getValue: vi.fn(),
	},
	log: vi.fn(),
	postStateToWebview: vi.fn(),
	resolveWebviewThemeFixtureProbe: vi.fn(),
	// deleteApiConfiguration is routed through deleteProviderProfile, which needs the
	// manager only to resolve the entry the caller named.
	providerSettingsManager: {
		listConfig: vi.fn(),
		deleteConfig: vi.fn(),
	},
	deleteProviderProfile: vi.fn().mockResolvedValue(undefined),
	activateProviderProfile: vi.fn().mockResolvedValue(undefined),
	settleProviderProfileMutations: vi.fn().mockResolvedValue(undefined),
	getCurrentTask: vi.fn(),
	getTaskWithId: vi.fn(),
	createTaskWithHistoryItem: vi.fn(),
	renameTaskWithId: vi.fn(),
	getSkillsManager: vi.fn(),
	cwd: "/mock/workspace",
} as unknown as ClineProvider

// A promise this test releases by hand: park one awaited collaborator on it, run the assertions
// that must hold while it is still pending, then release it and await the handler. Every other
// double in this spec resolves on its own, so an invocation-order comparison between two mocks
// proves only that the two calls happened in that order - it also holds for a handler that never
// awaited the first one. Parking the awaited call is what makes the ordering provable.
function deferred() {
	let release!: () => void
	const promise = new Promise<void>((resolve) => {
		release = resolve
	})
	return { promise, release }
}

describe("webviewMessageHandler - Copilot authentication", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockClineProvider.getState = vi.fn().mockResolvedValue({ apiConfiguration: {} })
	})
	afterEach(() => vi.restoreAllMocks())

	it("reports the account before models finish loading without exposing a token", async () => {
		vi.spyOn(copilotProvider, "connectGitHubCopilot").mockImplementation(
			async (onAuthenticated?: (account: string) => Promise<void>) => {
				await onAuthenticated?.("Test User")
				return { account: "Test User", models: [] }
			},
		)
		await webviewMessageHandler(mockClineProvider, { type: "githubCopilotSignIn" })
		expect(mockClineProvider.postMessageToWebview).toHaveBeenNthCalledWith(1, {
			type: "githubCopilotModels",
			githubCopilotAccount: "Test User",
		})
		expect(mockClineProvider.postMessageToWebview).toHaveBeenNthCalledWith(2, {
			type: "githubCopilotSignInResult",
			githubCopilotAccount: "Test User",
			vsCodeLmModels: [],
		})
		expect(JSON.stringify(vi.mocked(mockClineProvider.postMessageToWebview).mock.calls)).not.toContain(
			"accessToken",
		)
		expect(mockClineProvider.contextProxy.setValue).not.toHaveBeenCalled()
	})

	it("returns sign-in errors to the requesting control", async () => {
		vi.spyOn(copilotProvider, "connectGitHubCopilot").mockRejectedValue(new Error("Sign-in cancelled"))
		await webviewMessageHandler(mockClineProvider, { type: "githubCopilotSignIn" })
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "githubCopilotSignInResult",
			error: "Sign-in cancelled",
		})
	})

	it("uses a fresh session for the reconnect command", async () => {
		const connect = vi
			.spyOn(copilotProvider, "connectGitHubCopilot")
			.mockResolvedValue({ account: "New User", models: [] })
		await webviewMessageHandler(mockClineProvider, { type: "githubCopilotReconnect" })
		expect(connect).toHaveBeenCalledWith(expect.any(Function), true)
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "githubCopilotSignInResult",
			githubCopilotAccount: "New User",
			vsCodeLmModels: [],
		})
	})

	it("drops a stale sign-in that completes after a newer reconnect", async () => {
		let finishSignIn!: (value: { account: string; models: [] }) => void
		let finishReconnect!: (value: { account: string; models: [] }) => void
		vi.spyOn(copilotProvider, "connectGitHubCopilot")
			.mockImplementationOnce(() => new Promise((resolve) => (finishSignIn = resolve)))
			.mockImplementationOnce(() => new Promise((resolve) => (finishReconnect = resolve)))

		const signIn = webviewMessageHandler(mockClineProvider, { type: "githubCopilotSignIn" })
		const reconnect = webviewMessageHandler(mockClineProvider, { type: "githubCopilotReconnect" })

		// The newer request finishes first, then the older one arrives late.
		finishReconnect({ account: "New User", models: [] })
		await reconnect
		finishSignIn({ account: "Old User", models: [] })
		await signIn

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledTimes(1)
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "githubCopilotSignInResult",
			githubCopilotAccount: "New User",
			vsCodeLmModels: [],
		})
	})

	it("drops a stale sign-in failure that arrives after a newer success", async () => {
		let failSignIn!: (reason: Error) => void
		let finishReconnect!: (value: { account: string; models: [] }) => void
		vi.spyOn(copilotProvider, "connectGitHubCopilot")
			.mockImplementationOnce(() => new Promise((_resolve, reject) => (failSignIn = reject)))
			.mockImplementationOnce(() => new Promise((resolve) => (finishReconnect = resolve)))

		const signIn = webviewMessageHandler(mockClineProvider, { type: "githubCopilotSignIn" })
		const reconnect = webviewMessageHandler(mockClineProvider, { type: "githubCopilotReconnect" })

		finishReconnect({ account: "New User", models: [] })
		await reconnect
		failSignIn(new Error("Sign-in cancelled"))
		await signIn

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledTimes(1)
		expect(mockClineProvider.postMessageToWebview).not.toHaveBeenCalledWith(
			expect.objectContaining({ error: expect.anything() }),
		)
	})

	it("answers every view that signs in, since only a view's own newer request makes its older one stale", async () => {
		const otherView = {
			...mockClineProvider,
			postMessageToWebview: vi.fn(),
		} as unknown as ClineProvider
		let finishFirst!: (value: { account: string; models: [] }) => void
		let finishSecond!: (value: { account: string; models: [] }) => void
		vi.spyOn(copilotProvider, "connectGitHubCopilot")
			.mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
			.mockImplementationOnce(() => new Promise((resolve) => (finishSecond = resolve)))

		const first = webviewMessageHandler(mockClineProvider, { type: "githubCopilotSignIn" })
		const second = webviewMessageHandler(otherView, { type: "githubCopilotSignIn" })
		finishSecond({ account: "Second User", models: [] })
		finishFirst({ account: "First User", models: [] })
		await Promise.all([first, second])

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "githubCopilotSignInResult", githubCopilotAccount: "First User" }),
		)
		expect(otherView.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "githubCopilotSignInResult", githubCopilotAccount: "Second User" }),
		)
	})

	it("opens VS Code's account management and never signs out itself", async () => {
		const open = vi.spyOn(copilotProvider, "openGitHubAccountManagement").mockResolvedValue(undefined)
		await webviewMessageHandler(mockClineProvider, { type: "githubCopilotManageAccount" })
		expect(open).toHaveBeenCalledOnce()
		expect(mockClineProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("logs, rather than surfacing, a failure to open account management", async () => {
		vi.spyOn(copilotProvider, "openGitHubAccountManagement").mockRejectedValue(new Error("command missing"))
		await webviewMessageHandler(mockClineProvider, { type: "githubCopilotManageAccount" })
		expect(mockClineProvider.log).toHaveBeenCalledWith(expect.stringContaining("command missing"))
	})

	it("reports a non-Error sign-in failure as text", async () => {
		vi.spyOn(copilotProvider, "connectGitHubCopilot").mockRejectedValue("denied")
		await webviewMessageHandler(mockClineProvider, { type: "githubCopilotSignIn" })
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "githubCopilotSignInResult",
			error: "denied",
		})
	})

	it("logs a non-Error failure to open account management", async () => {
		vi.spyOn(copilotProvider, "openGitHubAccountManagement").mockRejectedValue("no such command")
		await webviewMessageHandler(mockClineProvider, { type: "githubCopilotManageAccount" })
		expect(mockClineProvider.log).toHaveBeenCalledWith(expect.stringContaining("no such command"))
	})

	describe("legacy VS Code LM model requests", () => {
		it("lists the host's models as before and never looks up a GitHub account", async () => {
			const account = vi.spyOn(copilotProvider, "getGitHubCopilotAccount")
			const copilotModels = vi.spyOn(copilotProvider, "getGitHubCopilotModels")
			const models = vi.spyOn(vsCodeLmProvider, "getVsCodeLmModels").mockResolvedValue([])

			await webviewMessageHandler(mockClineProvider, { type: "requestVsCodeLmModels" })

			expect(models).toHaveBeenCalledWith()
			expect(account).not.toHaveBeenCalled()
			expect(copilotModels).not.toHaveBeenCalled()
			expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
				type: "vsCodeLmModels",
				vsCodeLmModels: [],
			})
		})
	})

	it("restores a signed-in account during passive model refresh", async () => {
		vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue("Test User")
		vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockResolvedValue([])
		await webviewMessageHandler(mockClineProvider, {
			type: "requestVsCodeLmModels",
			apiConfiguration: { apiProvider: providerIdentifiers.githubCopilot },
		})
		expect(copilotProvider.getGitHubCopilotModels).toHaveBeenCalled()
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "githubCopilotModels",
			githubCopilotAccount: "Test User",
			vsCodeLmModels: [],
		})
	})

	it("drops the early account update of a sign-in that a newer one has superseded", async () => {
		let supersededCallback!: (account: string) => Promise<void>
		let finishSupersededSignIn!: (value: { account: string; models: [] }) => void
		vi.spyOn(copilotProvider, "connectGitHubCopilot")
			.mockImplementationOnce((onAuthenticated) => {
				supersededCallback = onAuthenticated!
				return new Promise((resolve) => (finishSupersededSignIn = resolve))
			})
			.mockResolvedValueOnce({ account: "New User", models: [] })

		const superseded = webviewMessageHandler(mockClineProvider, { type: "githubCopilotSignIn" })
		await webviewMessageHandler(mockClineProvider, { type: "githubCopilotReconnect" })
		await supersededCallback("Old User")
		finishSupersededSignIn({ account: "Old User", models: [] })
		await superseded

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "githubCopilotSignInResult",
			githubCopilotAccount: "New User",
			vsCodeLmModels: [],
		})
	})

	it("publishes the early account update of a sign-in that is still the newest", async () => {
		let callback!: (account: string) => Promise<void>
		let finish!: (value: { account: string; models: [] }) => void
		vi.spyOn(copilotProvider, "connectGitHubCopilot").mockImplementation((onAuthenticated) => {
			callback = onAuthenticated!
			return new Promise((resolve) => (finish = resolve))
		})

		const signIn = webviewMessageHandler(mockClineProvider, { type: "githubCopilotSignIn" })
		await callback("Test User")

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "githubCopilotModels",
			githubCopilotAccount: "Test User",
		})
		finish({ account: "Test User", models: [] })
		await signIn
	})

	it("reports no account as null, so the webview clears a stale sign-in rather than keeping it", async () => {
		vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue(undefined)
		vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockResolvedValue([])
		await webviewMessageHandler(mockClineProvider, {
			type: "requestVsCodeLmModels",
			apiConfiguration: { apiProvider: providerIdentifiers.githubCopilot },
		})
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "githubCopilotModels",
			githubCopilotAccount: null,
			vsCodeLmModels: [],
		})
	})

	describe("passive refresh racing a sign-in", () => {
		const passiveRequest = () =>
			webviewMessageHandler(mockClineProvider, {
				type: "requestVsCodeLmModels",
				apiConfiguration: { apiProvider: providerIdentifiers.githubCopilot },
			})
		const signedInResult = {
			type: "githubCopilotSignInResult",
			githubCopilotAccount: "New User",
			vsCodeLmModels: [],
		}

		it("discards a refresh that began before a sign-in which finished first", async () => {
			let finishModels!: (models: []) => void
			vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue(undefined)
			vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockImplementation(
				() => new Promise((resolve) => (finishModels = resolve)),
			)
			vi.spyOn(copilotProvider, "connectGitHubCopilot").mockResolvedValue({ account: "New User", models: [] })

			const refresh = passiveRequest()
			await webviewMessageHandler(mockClineProvider, { type: "githubCopilotSignIn" })
			finishModels([])
			await refresh

			expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledTimes(1)
			expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith(signedInResult)
		})

		it("discards a refresh whose model lookup fails after a newer sign-in", async () => {
			let failModels!: (reason: Error) => void
			vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue(undefined)
			vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockImplementation(
				() => new Promise((_resolve, reject) => (failModels = reject)),
			)
			vi.spyOn(copilotProvider, "connectGitHubCopilot").mockResolvedValue({ account: "New User", models: [] })

			const refresh = passiveRequest()
			await webviewMessageHandler(mockClineProvider, { type: "githubCopilotSignIn" })
			failModels(new Error("host busy"))
			await refresh

			expect(mockClineProvider.postMessageToWebview).not.toHaveBeenCalledWith(
				expect.objectContaining({ error: expect.anything() }),
			)
		})

		it("discards a refresh that began during a sign-in and ended after it", async () => {
			let finishSignIn!: (value: { account: string; models: [] }) => void
			let finishModels!: (models: []) => void
			vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue(undefined)
			vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockImplementation(
				() => new Promise((resolve) => (finishModels = resolve)),
			)
			vi.spyOn(copilotProvider, "connectGitHubCopilot").mockImplementation(
				() => new Promise((resolve) => (finishSignIn = resolve)),
			)

			const signIn = webviewMessageHandler(mockClineProvider, { type: "githubCopilotSignIn" })
			const refresh = passiveRequest()
			finishSignIn({ account: "New User", models: [] })
			await signIn
			finishModels([])
			await refresh

			expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledTimes(1)
			expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith(signedInResult)
		})

		it("does not make a pending sign-in stale by starting a refresh", async () => {
			let finishSignIn!: (value: { account: string; models: [] }) => void
			vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue(undefined)
			vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockResolvedValue([])
			vi.spyOn(copilotProvider, "connectGitHubCopilot").mockImplementation(
				() => new Promise((resolve) => (finishSignIn = resolve)),
			)

			const signIn = webviewMessageHandler(mockClineProvider, { type: "githubCopilotSignIn" })
			await passiveRequest()
			finishSignIn({ account: "New User", models: [] })
			await signIn

			expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith(signedInResult)
		})

		it("still answers a refresh when no sign-in happened meanwhile", async () => {
			vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue("Test User")
			vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockResolvedValue([])

			await passiveRequest()

			expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
				type: "githubCopilotModels",
				githubCopilotAccount: "Test User",
				vsCodeLmModels: [],
			})
		})

		it("discards an older refresh that finishes after a newer one, even with no sign-in", async () => {
			const finishers: Array<(models: Array<{ id: string }>) => void> = []
			vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue("Test User")
			vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockImplementation(
				() => new Promise((resolve) => finishers.push(resolve as (models: Array<{ id: string }>) => void)),
			)

			const older = passiveRequest()
			const newer = passiveRequest()
			await vi.waitFor(() => expect(finishers).toHaveLength(2))

			finishers[1]([{ id: "newer" }])
			await newer
			finishers[0]([{ id: "older" }])
			await older

			const posted = vi.mocked(mockClineProvider.postMessageToWebview).mock.calls.map(([message]) => message)
			expect(posted).toEqual([
				{ type: "githubCopilotModels", githubCopilotAccount: "Test User", vsCodeLmModels: [{ id: "newer" }] },
			])
		})

		it("discards an older refresh's error that arrives after a newer refresh succeeded", async () => {
			const settlers: Array<{
				resolve: (models: Array<{ id: string }>) => void
				reject: (error: Error) => void
			}> = []
			vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue("Test User")
			vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockImplementation(
				() =>
					new Promise((resolve, reject) =>
						settlers.push({ resolve: resolve as (models: Array<{ id: string }>) => void, reject }),
					),
			)

			const older = passiveRequest()
			const newer = passiveRequest()
			await vi.waitFor(() => expect(settlers).toHaveLength(2))

			settlers[1].resolve([{ id: "newer" }])
			await newer
			settlers[0].reject(new Error("host busy"))
			await older

			const posted = vi.mocked(mockClineProvider.postMessageToWebview).mock.calls.map(([message]) => message)
			expect(posted).toEqual([
				{ type: "githubCopilotModels", githubCopilotAccount: "Test User", vsCodeLmModels: [{ id: "newer" }] },
			])
		})

		it("keeps one view's refresh from discarding another view's refresh", async () => {
			const otherView = { ...mockClineProvider, postMessageToWebview: vi.fn() } as unknown as ClineProvider
			let finishFirst!: (models: Array<{ id: string }>) => void
			let calls = 0
			vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue("Test User")
			vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockImplementation(() =>
				++calls === 1
					? new Promise((resolve) => (finishFirst = resolve as (models: Array<{ id: string }>) => void))
					: Promise.resolve([{ id: "other-view" }] as never),
			)

			const refresh = passiveRequest()
			await vi.waitFor(() => expect(calls).toBe(1))
			await webviewMessageHandler(otherView, {
				type: "requestVsCodeLmModels",
				apiConfiguration: { apiProvider: providerIdentifiers.githubCopilot },
			})
			finishFirst([{ id: "first-view" }])
			await refresh

			const posted = vi.mocked(mockClineProvider.postMessageToWebview).mock.calls.map(([message]) => message)
			expect(posted).toEqual([
				{
					type: "githubCopilotModels",
					githubCopilotAccount: "Test User",
					vsCodeLmModels: [{ id: "first-view" }],
				},
			])
		})

		it("discards a manual refresh that a host model-change broadcast overtook", async () => {
			let finishManual!: (models: Array<{ id: string }>) => void
			vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue("Test User")
			vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockImplementation(
				() => new Promise((resolve) => (finishManual = resolve as (models: Array<{ id: string }>) => void)),
			)
			let notifyHost!: () => void
			const broadcast = registerCopilotModelBroadcast({
				getTargets: () => [mockClineProvider],
				log: vi.fn(),
				debounceMs: 0,
				subscribe: (listener: () => void) => {
					notifyHost = listener
					return { dispose: () => {} }
				},
				fetchModels: async () => [{ id: "new-from-host" }] as never,
				fetchAccount: async () => "Test User",
			})
			try {
				// A manual refresh starts first and is still waiting on the host.
				const manual = passiveRequest()
				await vi.waitFor(() => expect(finishManual).toBeDefined())

				// The host then reports new models, and the broadcast delivers them.
				notifyHost()
				await vi.waitFor(() => expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledTimes(1))

				// The manual refresh finishes last, with the older list.
				finishManual([{ id: "old-from-manual" }])
				await manual

				const posted = vi.mocked(mockClineProvider.postMessageToWebview).mock.calls.map(([message]) => message)
				expect(posted).toEqual([
					{
						type: "githubCopilotModels",
						githubCopilotAccount: "Test User",
						vsCodeLmModels: [{ id: "new-from-host" }],
					},
				])
			} finally {
				broadcast.dispose()
			}
		})

		describe("a broadcast that does not deliver", () => {
			const pendingManual = () => {
				let finishManual!: (models: Array<{ id: string }>) => void
				vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue("Test User")
				vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockImplementation(
					() => new Promise((resolve) => (finishManual = resolve as (models: Array<{ id: string }>) => void)),
				)
				return { finish: (models: Array<{ id: string }>) => finishManual(models) }
			}
			const broadcastWith = (fetchModels: () => Promise<never>) => {
				let notifyHost!: () => void
				const registration = registerCopilotModelBroadcast({
					getTargets: () => [mockClineProvider],
					log: vi.fn(),
					debounceMs: 0,
					subscribe: (listener: () => void) => {
						notifyHost = listener
						return { dispose: () => {} }
					},
					fetchModels,
					fetchAccount: async () => "Test User",
				})
				return { notify: () => notifyHost(), registration }
			}
			const expectManualReplyDelivered = () =>
				expect(
					vi.mocked(mockClineProvider.postMessageToWebview).mock.calls.map(([message]) => message),
				).toEqual([
					{
						type: "githubCopilotModels",
						githubCopilotAccount: "Test User",
						vsCodeLmModels: [{ id: "manual" }],
					},
				])

			it("still delivers a manual refresh when the broadcast's lookup fails", async () => {
				const manualLookup = pendingManual()
				const { notify, registration } = broadcastWith(() => Promise.reject(new Error("host busy")))
				try {
					const manual = passiveRequest()
					await vi.waitFor(() => expect(copilotProvider.getGitHubCopilotModels).toHaveBeenCalled())
					notify()
					await new Promise((resolve) => setTimeout(resolve, 0))

					manualLookup.finish([{ id: "manual" }])
					await manual

					// Otherwise the view's refresh spinner never clears and its buttons stay disabled.
					expectManualReplyDelivered()
				} finally {
					registration.dispose()
				}
			})

			it("still delivers a manual refresh when a newer broadcast supersedes the first and both fail", async () => {
				const manualLookup = pendingManual()
				const { notify, registration } = broadcastWith(() => Promise.reject(new Error("host busy")))
				try {
					const manual = passiveRequest()
					await vi.waitFor(() => expect(copilotProvider.getGitHubCopilotModels).toHaveBeenCalled())
					notify()
					notify()
					await new Promise((resolve) => setTimeout(resolve, 0))

					manualLookup.finish([{ id: "manual" }])
					await manual

					expectManualReplyDelivered()
				} finally {
					registration.dispose()
				}
			})
		})

		it("reports a thrown account lookup as an error, so the webview keeps its account label", async () => {
			vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockRejectedValue(new Error("auth unavailable"))
			vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockResolvedValue([])

			await passiveRequest()

			// No githubCopilotAccount field: the webview leaves its label alone rather than clearing it.
			expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
				type: "githubCopilotModels",
				error: "auth unavailable",
			})
		})

		it("keeps one view's sign-in from discarding another view's refresh", async () => {
			const otherView = { ...mockClineProvider, postMessageToWebview: vi.fn() } as unknown as ClineProvider
			vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue("Test User")
			vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockResolvedValue([])
			vi.spyOn(copilotProvider, "connectGitHubCopilot").mockResolvedValue({ account: "Other", models: [] })

			const refresh = passiveRequest()
			await webviewMessageHandler(otherView, { type: "githubCopilotSignIn" })
			await refresh

			expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({ type: "githubCopilotModels", githubCopilotAccount: "Test User" }),
			)
		})
	})

	it("reports a model discovery failure that is not an Error as text", async () => {
		vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue("Test User")
		vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockRejectedValue("quota exceeded")
		await webviewMessageHandler(mockClineProvider, {
			type: "requestVsCodeLmModels",
			apiConfiguration: { apiProvider: providerIdentifiers.githubCopilot },
		})
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "githubCopilotModels",
			error: "quota exceeded",
		})
	})

	it("shows model discovery errors instead of silently returning an empty list", async () => {
		vi.spyOn(copilotProvider, "getGitHubCopilotAccount").mockResolvedValue("Test User")
		vi.spyOn(copilotProvider, "getGitHubCopilotModels").mockRejectedValue(new Error("Model access denied"))
		await webviewMessageHandler(mockClineProvider, {
			type: "requestVsCodeLmModels",
			apiConfiguration: { apiProvider: providerIdentifiers.githubCopilot },
		})
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "githubCopilotModels",
			error: "Model access denied",
		})
	})
})

describe("webviewMessageHandler - theme fixture probes", () => {
	const originalProbeSetting = process.env.ROO_CODE_THEME_FIXTURE_PROBE
	const themeFixture = {
		themeId: "Default Dark Modern",
		bodyClass: "vscode-dark",
		variables: { "--vscode-foreground": "#cccccc" },
	}

	beforeEach(() => {
		vi.clearAllMocks()
		process.env.ROO_CODE_THEME_FIXTURE_PROBE = "1"
	})

	afterEach(() => {
		if (originalProbeSetting === undefined) {
			delete process.env.ROO_CODE_THEME_FIXTURE_PROBE
		} else {
			process.env.ROO_CODE_THEME_FIXTURE_PROBE = originalProbeSetting
		}
	})

	it("resolves a complete response when probing is enabled", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "themeFixtureProbeResponse",
			requestId: "request-1",
			themeFixture,
		})

		expect(mockClineProvider.resolveWebviewThemeFixtureProbe).toHaveBeenCalledWith("request-1", themeFixture)
	})

	it("ignores incomplete or disabled responses", async () => {
		await webviewMessageHandler(mockClineProvider, { type: "themeFixtureProbeResponse" })
		delete process.env.ROO_CODE_THEME_FIXTURE_PROBE
		await webviewMessageHandler(mockClineProvider, {
			type: "themeFixtureProbeResponse",
			requestId: "request-1",
			themeFixture,
		})

		expect(mockClineProvider.resolveWebviewThemeFixtureProbe).not.toHaveBeenCalled()
	})
})

import { changeLanguage, t } from "../../../i18n"

vi.mock("vscode", () => {
	const showInformationMessage = vi.fn()
	const showErrorMessage = vi.fn()
	const openTextDocument = vi.fn().mockResolvedValue({})
	const showTextDocument = vi.fn().mockResolvedValue(undefined)

	return {
		window: {
			showInformationMessage,
			showErrorMessage,
			showTextDocument,
		},
		workspace: {
			workspaceFolders: [{ uri: { fsPath: "/mock/workspace" } }],
			openTextDocument,
			getConfiguration: vi.fn(() => ({ get: vi.fn() })),
		},
		commands: {
			executeCommand: vi.fn().mockResolvedValue(undefined),
		},
		env: {
			isTelemetryEnabled: true,
		},
	}
})

vi.mock("../../../i18n", () => ({
	changeLanguage: vi.fn(),
	t: vi.fn((key: string, args?: Record<string, any>) => {
		// For the delete confirmation with rules, we need to return the interpolated string
		if (key === "common:confirmation.delete_custom_mode_with_rules" && args) {
			return `Are you sure you want to delete this ${args.scope} mode?\n\nThis will also delete the associated rules folder at:\n${args.rulesFolderPath}`
		}
		// Return the translated value for "Yes"
		if (key === "common:answers.yes") {
			return "Yes"
		}
		// Return the translated value for "Cancel"
		if (key === "common:answers.cancel") {
			return "Cancel"
		}
		return key
	}),
}))

vi.mock("fs/promises", () => {
	const mockRm = vi.fn().mockResolvedValue(undefined)
	const mockMkdir = vi.fn().mockResolvedValue(undefined)
	const mockReadFile = vi.fn().mockResolvedValue("[]")
	const mockWriteFile = vi.fn().mockResolvedValue(undefined)

	return {
		default: {
			rm: mockRm,
			mkdir: mockMkdir,
			readFile: mockReadFile,
			writeFile: mockWriteFile,
		},
		rm: mockRm,
		mkdir: mockMkdir,
		readFile: mockReadFile,
		writeFile: mockWriteFile,
	}
})

import * as vscode from "vscode"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as fsUtils from "../../../utils/fs"
import { getWorkspacePath } from "../../../utils/path"
import { ensureSettingsDirectoryExists } from "../../../utils/globalContext"
import { generateErrorDiagnostics } from "../diagnosticsHandler"
import type { ModeConfig } from "@roo-code/types"

vi.mock("../../../utils/fs")
vi.mock("../../../utils/path")
vi.mock("../../../utils/globalContext")

vi.mock("../../mentions/resolveImageMentions", () => ({
	resolveImageMentions: vi.fn(async ({ text, images }: { text: string; images?: string[] }) => ({
		text,
		images: [...(images ?? []), "data:image/png;base64,from-mention"],
	})),
}))

import { resolveImageMentions } from "../../mentions/resolveImageMentions"
import { Terminal } from "../../../integrations/terminal/Terminal"
import { TerminalRegistry } from "../../../integrations/terminal/TerminalRegistry"
import { providerIdentifiers, retiredProviderIdentifiers } from "@roo-code/types/provider-identifiers"

describe("webviewMessageHandler - requestLmStudioModels", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockGetLMStudioModels.mockReset()
		mockClineProvider.getState = vi.fn().mockResolvedValue({
			apiConfiguration: {
				lmStudioModelId: "model-1",
				lmStudioBaseUrl: "http://localhost:1234",
			},
		})
	})

	it("successfully fetches models from LMStudio", async () => {
		const mockModels: ModelRecord = {
			"model-1": {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsPromptCache: false,
				description: "Test model 1",
			},
			"model-2": {
				maxTokens: 8192,
				contextWindow: 16384,
				supportsPromptCache: false,
				description: "Test model 2",
			},
		}

		mockGetModels.mockResolvedValue(mockModels)

		await webviewMessageHandler(mockClineProvider, {
			type: "requestLmStudioModels",
		})

		expect(mockGetModels).toHaveBeenCalledWith(
			{
				provider: providerIdentifiers.lmstudio,
				baseUrl: "http://localhost:1234",
			},
			expect.anything(),
		)

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "lmStudioModels",
			lmStudioModels: mockModels,
		})
	})

	it("prefers the request payload base URL over persisted settings", async () => {
		mockGetLMStudioModels.mockResolvedValue({})

		await webviewMessageHandler(mockClineProvider, {
			type: "requestLmStudioModels",
			values: { baseUrl: "http://127.0.0.1:4321" },
		})

		expect(mockGetLMStudioModels).toHaveBeenCalledWith("http://127.0.0.1:4321")
		expect(mockGetModels).not.toHaveBeenCalled()
	})

	it("treats an empty-string base URL as an explicit preview request", async () => {
		mockGetLMStudioModels.mockResolvedValue({})

		await webviewMessageHandler(mockClineProvider, {
			type: "requestLmStudioModels",
			values: { baseUrl: "" },
		})

		expect(mockGetLMStudioModels).toHaveBeenCalledWith("")
		expect(mockGetModels).not.toHaveBeenCalled()
	})
})

describe("webviewMessageHandler - image mentions", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockClineProvider.getState = vi.fn().mockResolvedValue({
			maxImageFileSize: 5,
			maxTotalImageSize: 20,
		})
	})

	it("should resolve image mentions for askResponse payloads", async () => {
		const mockHandleWebviewAskResponse = vi.fn()
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
			cwd: "/mock/workspace",
			rooIgnoreController: undefined,
			handleWebviewAskResponse: mockHandleWebviewAskResponse,
		} as any)

		await webviewMessageHandler(mockClineProvider, {
			type: "askResponse",
			askResponse: "messageResponse",
			text: "See @/img.png",
			images: [],
		})

		expect(vi.mocked(resolveImageMentions)).toHaveBeenCalled()
		// Omitted segments fail closed, so the text is all generated.
		expect(mockHandleWebviewAskResponse).toHaveBeenCalledWith(
			"messageResponse",
			"See @/img.png",
			["data:image/png;base64,from-mention"],
			[{ text: "See @/img.png", source: "generated" }],
		)
	})
})

describe("webviewMessageHandler - requestOllamaModels", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockFlushModels.mockReset()
		mockFlushModels.mockResolvedValue(undefined)
		mockGetModels.mockReset()
		mockClineProvider.getState = vi.fn().mockResolvedValue({
			apiConfiguration: {
				ollamaModelId: "model-1",
				ollamaBaseUrl: "http://localhost:1234",
			},
		})
	})

	it("successfully fetches models from Ollama", async () => {
		const mockModels: ModelRecord = {
			"model-1": {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsPromptCache: false,
				description: "Test model 1",
			},
			"model-2": {
				maxTokens: 8192,
				contextWindow: 16384,
				supportsPromptCache: false,
				description: "Test model 2",
			},
		}

		mockGetModels.mockResolvedValue(mockModels)

		await webviewMessageHandler(mockClineProvider, {
			type: "requestOllamaModels",
		})

		expect(mockGetModels).toHaveBeenCalledWith(
			{
				provider: providerIdentifiers.ollama,
				baseUrl: "http://localhost:1234",
			},
			expect.anything(),
		)

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "ollamaModels",
			ollamaModels: mockModels,
		})
	})

	it("posts empty models response when no models are found", async () => {
		mockGetModels.mockResolvedValue({})

		await webviewMessageHandler(mockClineProvider, {
			type: "requestOllamaModels",
		})

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "ollamaModels",
			ollamaModels: {},
		})
	})

	it("posts empty models response with error message and logs to output on fetch failure", async () => {
		mockGetModels.mockRejectedValue(new Error("Connection refused"))

		await webviewMessageHandler(mockClineProvider, {
			type: "requestOllamaModels",
		})

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "ollamaModels",
			ollamaModels: {},
			error: "Connection refused",
		})

		expect(mockClineProvider.log).toHaveBeenCalledWith(
			"[requestOllamaModels] Failed to read models for http://localhost:1234: Connection refused",
		)
	})

	it("distinguishes a model cache refresh failure from a model read failure", async () => {
		mockFlushModels.mockRejectedValue(new Error("Cache write failed"))

		await webviewMessageHandler(mockClineProvider, {
			type: "requestOllamaModels",
			values: { baseUrl: "https://ollama.example.com" },
		})

		expect(mockGetModels).not.toHaveBeenCalled()
		expect(mockClineProvider.log).toHaveBeenCalledWith(
			"[requestOllamaModels] Failed to refresh model cache for https://ollama.example.com: Cache write failed",
		)
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "ollamaModels",
			ollamaModels: {},
			error: "Cache write failed",
		})
	})

	it("uses baseUrl from message values over saved state", async () => {
		const mockModels: ModelRecord = {
			"remote-model": {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsPromptCache: false,
				description: "Remote model",
			},
		}

		mockGetModels.mockResolvedValue(mockModels)

		await webviewMessageHandler(mockClineProvider, {
			type: "requestOllamaModels",
			values: {
				baseUrl: "https://ollama.example.com",
				apiKey: "secret-key",
			},
		})

		// Should use the URL from message values, not the saved state
		expect(mockFlushModels).toHaveBeenCalledWith(
			{
				provider: providerIdentifiers.ollama,
				baseUrl: "https://ollama.example.com",
				apiKey: "secret-key",
			},
			expect.anything(),
			true,
		)
		expect(mockGetModels).toHaveBeenCalledWith(
			{
				provider: providerIdentifiers.ollama,
				baseUrl: "https://ollama.example.com",
				apiKey: "secret-key",
			},
			expect.anything(),
		)

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "ollamaModels",
			ollamaModels: mockModels,
		})
	})
})

describe("webviewMessageHandler - requestRouterModels", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockClineProvider.getState = vi.fn().mockResolvedValue({
			apiConfiguration: {
				openRouterApiKey: "openrouter-key",
				requestyApiKey: "requesty-key",
				litellmApiKey: "litellm-key",
				litellmBaseUrl: "http://localhost:4000",
			},
		})
	})

	it("successfully fetches models from all providers", async () => {
		const mockModels: ModelRecord = {
			"model-1": {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsPromptCache: false,
				description: "Test model 1",
			},
			"model-2": {
				maxTokens: 8192,
				contextWindow: 16384,
				supportsPromptCache: false,
				description: "Test model 2",
			},
		}

		mockGetModels.mockResolvedValue(mockModels)

		await webviewMessageHandler(mockClineProvider, {
			type: "requestRouterModels",
		})

		// Verify getModels was called for each provider
		expect(mockGetModels).toHaveBeenCalledWith({ provider: providerIdentifiers.openrouter }, expect.anything())
		expect(mockGetModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.requesty, apiKey: "requesty-key" },
			expect.anything(),
		)
		expect(mockGetModels).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: providerIdentifiers.unbound,
			}),
			expect.anything(),
		)
		expect(mockGetModels).toHaveBeenCalledWith({ provider: providerIdentifiers.vercelAiGateway }, expect.anything())
		expect(mockGetModels).toHaveBeenCalledWith(
			{
				provider: providerIdentifiers.litellm,
				apiKey: "litellm-key",
				baseUrl: "http://localhost:4000",
			},
			expect.anything(),
		)
		// Opencode Go's /models endpoint is public, so it is fetched like the other no-auth routers.
		expect(mockGetModels).toHaveBeenCalledWith(
			expect.objectContaining({ provider: providerIdentifiers.opencodeGo }),
			expect.anything(),
		)
		// Kenari's /models endpoint is public, so it is fetched like the other no-auth routers.
		expect(mockGetModels).toHaveBeenCalledWith(
			expect.objectContaining({ provider: providerIdentifiers.kenari }),
			expect.anything(),
		)
		// NanoGPT's detailed catalog is public and may optionally be scoped by a key.
		expect(mockGetModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.nanogpt, apiKey: undefined },
			expect.anything(),
		)

		// Verify response was sent
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "routerModels",
			routerModels: {
				openrouter: mockModels,
				requesty: mockModels,
				unbound: mockModels,
				"vercel-ai-gateway": mockModels,
				"zoo-gateway": mockModels,
				litellm: mockModels,
				ollama: {},
				lmstudio: {},
				poe: {},
				deepseek: {},
				moonshot: {},
				"opencode-go": mockModels,
				kenari: mockModels,
				nanogpt: mockModels,
				"kimi-code": {},
				friendli: mockModels,
			},
			values: undefined,
		})
	})

	it("fetches Opencode Go models without an API key (public /models endpoint, regression for empty picker)", async () => {
		mockClineProvider.getState = vi.fn().mockResolvedValue({
			apiConfiguration: {
				openRouterApiKey: "openrouter-key",
				// Deliberately no opencodeGoApiKey — the endpoint is public.
			},
		})

		const mockModels: ModelRecord = {
			"glm-5.1": {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsPromptCache: false,
				description: "GLM 5.1",
			},
		}
		mockGetModels.mockResolvedValue(mockModels)

		await webviewMessageHandler(mockClineProvider, { type: "requestRouterModels" })

		// Must be fetched despite no configured key, forwarding apiKey: undefined.
		expect(mockGetModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.opencodeGo, apiKey: undefined },
			expect.anything(),
		)

		const routerModelsCall = (mockClineProvider.postMessageToWebview as any).mock.calls.find(
			([msg]: [{ type: string }]) => msg.type === "routerModels",
		)
		expect(routerModelsCall?.[0].routerModels["opencode-go"]).toEqual(mockModels)
	})

	it("flushes and fetches Opencode Go models when an explicit API key is supplied", async () => {
		mockClineProvider.getState = vi.fn().mockResolvedValue({
			apiConfiguration: {},
		})
		mockGetModels.mockResolvedValue({
			"opencode/model": {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsPromptCache: false,
				description: "Opencode model",
			},
		})

		await webviewMessageHandler(mockClineProvider, {
			type: "requestRouterModels",
			values: {
				provider: providerIdentifiers.opencodeGo,
				opencodeGoApiKey: "fresh-key",
			},
		})

		expect(mockFlushModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.opencodeGo, apiKey: "fresh-key" },
			expect.anything(),
			true,
		)
		expect(mockGetModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.opencodeGo, apiKey: "fresh-key" },
			expect.anything(),
		)
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "routerModels",
			routerModels: {
				"opencode-go": {
					"opencode/model": expect.objectContaining({ description: "Opencode model" }),
				},
			},
			values: { provider: providerIdentifiers.opencodeGo },
		})
	})

	it("flushes and fetches Kenari models when an explicit API key is supplied", async () => {
		mockClineProvider.getState = vi.fn().mockResolvedValue({
			apiConfiguration: {},
		})
		mockGetModels.mockResolvedValue({
			"glm-5-2": {
				maxTokens: 32768,
				contextWindow: 1048576,
				supportsPromptCache: false,
				description: "Kenari model",
			},
		})

		await webviewMessageHandler(mockClineProvider, {
			type: "requestRouterModels",
			values: {
				provider: providerIdentifiers.kenari,
				kenariApiKey: "fresh-kenari-key",
			},
		})

		expect(mockFlushModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.kenari, apiKey: "fresh-kenari-key" },
			expect.anything(),
			true,
		)
		expect(mockGetModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.kenari, apiKey: "fresh-kenari-key" },
			expect.anything(),
		)
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "routerModels",
			routerModels: {
				kenari: {
					"glm-5-2": expect.objectContaining({ description: "Kenari model" }),
				},
			},
			values: { provider: providerIdentifiers.kenari },
		})
	})

	it("fetches NanoGPT publicly without an API key", async () => {
		mockClineProvider.getState = vi.fn().mockResolvedValue({ apiConfiguration: {} })
		mockGetModels.mockResolvedValue({
			"openai/gpt-5.6-sol": { maxTokens: 128000, contextWindow: 1050000, supportsPromptCache: false },
		})

		await webviewMessageHandler(mockClineProvider, {
			type: "requestRouterModels",
			values: { provider: providerIdentifiers.nanogpt },
		})

		expect(mockGetModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.nanogpt, apiKey: undefined },
			expect.anything(),
		)
		expect(mockFlushModels).not.toHaveBeenCalled()
	})

	it("fetches only Friendli when the provider filter is friendli", async () => {
		mockClineProvider.getState = vi.fn().mockResolvedValue({ apiConfiguration: {} })
		mockGetModels.mockResolvedValue({
			"zai-org/GLM-5.2": { maxTokens: 131072, contextWindow: 1000000, supportsPromptCache: true },
		})

		await webviewMessageHandler(mockClineProvider, {
			type: "requestRouterModels",
			values: { provider: providerIdentifiers.friendli },
		})

		expect(mockGetModels).toHaveBeenCalledTimes(1)
		expect(mockGetModels).toHaveBeenCalledWith({ provider: providerIdentifiers.friendli }, expect.anything())
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "routerModels",
			routerModels: {
				friendli: {
					"zai-org/GLM-5.2": expect.objectContaining({ contextWindow: 1000000 }),
				},
			},
			values: { provider: providerIdentifiers.friendli },
		})
	})

	it("prefers an unsaved NanoGPT key and refreshes the matching key-scoped cache", async () => {
		mockClineProvider.getState = vi.fn().mockResolvedValue({
			apiConfiguration: { nanoGptApiKey: "saved-key" },
		})
		mockGetModels.mockResolvedValue({
			"openai/gpt-5.6-sol": { maxTokens: 128000, contextWindow: 1050000, supportsPromptCache: false },
		})

		await webviewMessageHandler(mockClineProvider, {
			type: "requestRouterModels",
			values: { provider: providerIdentifiers.nanogpt, nanoGptApiKey: "unsaved-key" },
		})

		expect(mockFlushModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.nanogpt, apiKey: "unsaved-key" },
			expect.anything(),
			true,
		)
		expect(mockGetModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.nanogpt, apiKey: "unsaved-key" },
			expect.anything(),
		)
	})

	it("uses the saved NanoGPT key for manual refresh", async () => {
		mockClineProvider.getState = vi.fn().mockResolvedValue({
			apiConfiguration: { nanoGptApiKey: "saved-key" },
		})
		mockGetModels.mockResolvedValue({})

		await webviewMessageHandler(mockClineProvider, {
			type: "requestRouterModels",
			values: { provider: providerIdentifiers.nanogpt, refresh: true },
		})

		expect(mockFlushModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.nanogpt, apiKey: "saved-key" },
			expect.anything(),
			true,
		)
		expect(mockGetModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.nanogpt, apiKey: "saved-key" },
			expect.anything(),
		)
	})

	it("handles LiteLLM models with values from message when config is missing", async () => {
		mockClineProvider.getState = vi.fn().mockResolvedValue({
			apiConfiguration: {
				openRouterApiKey: "openrouter-key",
				requestyApiKey: "requesty-key",
				// Missing litellm config
			},
		})

		const mockModels: ModelRecord = {
			"model-1": {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsPromptCache: false,
				description: "Test model 1",
			},
		}

		mockGetModels.mockResolvedValue(mockModels)

		await webviewMessageHandler(mockClineProvider, {
			type: "requestRouterModels",
			values: {
				litellmApiKey: "message-litellm-key",
				litellmBaseUrl: "http://message-url:4000",
			},
		})

		// Verify LiteLLM was called with values from message
		expect(mockGetModels).toHaveBeenCalledWith(
			{
				provider: providerIdentifiers.litellm,
				apiKey: "message-litellm-key",
				baseUrl: "http://message-url:4000",
			},
			expect.anything(),
		)
	})

	it("skips LiteLLM when both config and message values are missing", async () => {
		mockClineProvider.getState = vi.fn().mockResolvedValue({
			apiConfiguration: {
				openRouterApiKey: "openrouter-key",
				requestyApiKey: "requesty-key",
				// Missing litellm config
			},
		})

		const mockModels: ModelRecord = {
			"model-1": {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsPromptCache: false,
				description: "Test model 1",
			},
		}

		mockGetModels.mockResolvedValue(mockModels)

		await webviewMessageHandler(mockClineProvider, {
			type: "requestRouterModels",
			// No values provided
		})

		// Verify LiteLLM was NOT called
		expect(mockGetModels).not.toHaveBeenCalledWith(
			expect.objectContaining({
				provider: providerIdentifiers.litellm,
			}),
			expect.anything(),
		)

		// Verify response includes empty object for LiteLLM
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "routerModels",
			routerModels: {
				openrouter: mockModels,
				requesty: mockModels,
				unbound: mockModels,
				"vercel-ai-gateway": mockModels,
				"zoo-gateway": mockModels,
				litellm: {},
				ollama: {},
				lmstudio: {},
				poe: {},
				deepseek: {},
				moonshot: {},
				"opencode-go": mockModels,
				kenari: mockModels,
				nanogpt: mockModels,
				"kimi-code": {},
				friendli: mockModels,
			},
			values: undefined,
		})
	})

	it("handles individual provider failures gracefully", async () => {
		const mockModels: ModelRecord = {
			"model-1": {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsPromptCache: false,
				description: "Test model 1",
			},
		}

		// Mock some providers to succeed and others to fail
		mockGetModels
			.mockResolvedValueOnce(mockModels) // openrouter
			.mockRejectedValueOnce(new Error("Requesty API error")) // requesty
			.mockResolvedValueOnce(mockModels) // unbound
			.mockResolvedValueOnce(mockModels) // vercel-ai-gateway
			.mockResolvedValueOnce(mockModels) // zoo-gateway
			.mockRejectedValueOnce(new Error("LiteLLM connection failed")) // litellm
			.mockResolvedValueOnce(mockModels) // opencode-go
			.mockResolvedValueOnce(mockModels) // kenari
			.mockResolvedValueOnce(mockModels) // nanogpt

		await webviewMessageHandler(mockClineProvider, {
			type: "requestRouterModels",
		})

		// Verify error messages were sent for failed providers (these come first)
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "singleRouterModelFetchResponse",
			success: false,
			error: "Requesty API error",
			values: { provider: providerIdentifiers.requesty },
		})

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "singleRouterModelFetchResponse",
			success: false,
			error: "LiteLLM connection failed",
			values: { provider: providerIdentifiers.litellm },
		})

		// Verify final routerModels response includes successful providers and empty objects for failed ones
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "routerModels",
			routerModels: {
				openrouter: mockModels,
				requesty: {},
				unbound: mockModels,
				"vercel-ai-gateway": mockModels,
				"zoo-gateway": mockModels,
				litellm: {},
				ollama: {},
				lmstudio: {},
				poe: {},
				deepseek: {},
				moonshot: {},
				"opencode-go": mockModels,
				kenari: mockModels,
				nanogpt: mockModels,
				"kimi-code": {},
				friendli: mockModels,
			},
			values: undefined,
		})
	})

	it("handles Error objects and string errors correctly", async () => {
		// Mock providers to fail with different error types
		mockGetModels
			.mockRejectedValueOnce(new Error("Structured error message")) // openrouter
			.mockRejectedValueOnce(new Error("Requesty API error")) // requesty
			.mockRejectedValueOnce(new Error("Unbound error")) // unbound
			.mockRejectedValueOnce(new Error("Vercel AI Gateway error")) // vercel-ai-gateway
			.mockRejectedValueOnce(new Error("Zoo Gateway error")) // zoo-gateway
			.mockRejectedValueOnce(new Error("LiteLLM connection failed")) // litellm

		await webviewMessageHandler(mockClineProvider, {
			type: "requestRouterModels",
		})

		// Verify error handling for different error types
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "singleRouterModelFetchResponse",
			success: false,
			error: "Structured error message",
			values: { provider: providerIdentifiers.openrouter },
		})

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "singleRouterModelFetchResponse",
			success: false,
			error: "Requesty API error",
			values: { provider: providerIdentifiers.requesty },
		})

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "singleRouterModelFetchResponse",
			success: false,
			error: "Unbound error",
			values: { provider: providerIdentifiers.unbound },
		})

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "singleRouterModelFetchResponse",
			success: false,
			error: "Vercel AI Gateway error",
			values: { provider: providerIdentifiers.vercelAiGateway },
		})

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "singleRouterModelFetchResponse",
			success: false,
			error: "LiteLLM connection failed",
			values: { provider: providerIdentifiers.litellm },
		})
	})

	it("returns an explicit removal error for requestRooModels", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "requestRooModels",
		})

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "singleRouterModelFetchResponse",
			success: false,
			error: "Roo Code Router has been removed. Please select and configure a different provider.",
			values: { provider: retiredProviderIdentifiers.roo },
		})
	})

	it("prefers message values over config values for LiteLLM", async () => {
		const mockModels: ModelRecord = {}
		mockGetModels.mockResolvedValue(mockModels)

		await webviewMessageHandler(mockClineProvider, {
			type: "requestRouterModels",
			values: {
				litellmApiKey: "message-key",
				litellmBaseUrl: "http://message-url",
			},
		})

		// Verify message values take precedence over saved config (current unsaved field state wins)
		expect(mockGetModels).toHaveBeenCalledWith(
			{
				provider: providerIdentifiers.litellm,
				apiKey: "message-key", // From message.values
				baseUrl: "http://message-url", // From message.values
			},
			expect.anything(),
		)
	})
})

describe("webviewMessageHandler - requestOpenAiCodexRateLimits", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockGetAccessToken.mockResolvedValue(null)
		mockGetAccountId.mockResolvedValue(null)
	})

	it("posts error when not authenticated", async () => {
		await webviewMessageHandler(mockClineProvider, { type: "requestOpenAiCodexRateLimits" } as any)

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "openAiCodexRateLimits",
			error: "Not authenticated with OpenAI Codex",
		})
	})

	it("posts values when authenticated", async () => {
		mockGetAccessToken.mockResolvedValue("token")
		mockGetAccountId.mockResolvedValue("acct_123")
		mockFetchOpenAiCodexRateLimitInfo.mockResolvedValue({
			primary: { usedPercent: 10, resetsAt: 1700000000000 },
			fetchedAt: 1700000000000,
		})

		await webviewMessageHandler(mockClineProvider, { type: "requestOpenAiCodexRateLimits" } as any)

		expect(mockFetchOpenAiCodexRateLimitInfo).toHaveBeenCalledWith("token", { accountId: "acct_123" })
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "openAiCodexRateLimits",
			values: {
				primary: { usedPercent: 10, resetsAt: 1700000000000 },
				fetchedAt: 1700000000000,
			},
		})
	})
})

describe("webviewMessageHandler - deleteApiConfiguration", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(mockClineProvider.providerSettingsManager.listConfig).mockResolvedValue([])
		vi.mocked(mockClineProvider.deleteProviderProfile).mockResolvedValue(undefined)
	})

	it("routes the deletion through deleteProviderProfile instead of the manager", async () => {
		const profileToDelete = { name: "old-profile", id: "old-id", apiProvider: providerIdentifiers.openrouter }
		// A survivor is listed ahead of the target on purpose: the handler has to pick out the profile
		// the webview named from everything the store returns, so taking the first entry - or taking
		// the target from a list of one - cannot pass this test by coincidence.
		vi.mocked(mockClineProvider.providerSettingsManager.listConfig).mockResolvedValue([
			{ name: "other-profile", id: "other-id", apiProvider: providerIdentifiers.openrouter },
			profileToDelete,
		])
		vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(t("common:answers.yes") as never)

		await webviewMessageHandler(mockClineProvider, { type: "deleteApiConfiguration", text: "old-profile" })

		// ClineProvider.deleteProviderProfile is where the profile list, every live view's pin
		// and overlay, the closed views' persisted pins, the last-profile guard, and the
		// compensation for a half-finished deletion live. Deleting the manager record here and
		// activating a survivor afterwards left every one of those surfaces naming a profile
		// that no longer exists, and never wrote the survivor's settings to the shared store.
		expect(mockClineProvider.deleteProviderProfile).toHaveBeenCalledWith(profileToDelete)
		expect(mockClineProvider.providerSettingsManager.deleteConfig).not.toHaveBeenCalled()
		expect(mockClineProvider.activateProviderProfile).not.toHaveBeenCalled()
	})

	it("reports the failure when the routed deletion rejects", async () => {
		const profileToDelete = { name: "only-profile", id: "only-id", apiProvider: providerIdentifiers.zooGateway }
		vi.mocked(mockClineProvider.providerSettingsManager.listConfig).mockResolvedValue([profileToDelete])
		vi.mocked(mockClineProvider.deleteProviderProfile).mockRejectedValue(
			new Error("You cannot delete the last profile"),
		)
		vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(t("common:answers.yes") as never)

		await webviewMessageHandler(mockClineProvider, { type: "deleteApiConfiguration", text: "only-profile" })

		expect(mockClineProvider.log).toHaveBeenCalledWith(
			expect.stringContaining("You cannot delete the last profile"),
		)
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(t("common:errors.delete_api_config"))
	})
})

describe("webviewMessageHandler - deleteCustomMode", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(getWorkspacePath).mockReturnValue("/mock/workspace")
		vi.mocked(vscode.window.showErrorMessage).mockResolvedValue(undefined)
		vi.mocked(ensureSettingsDirectoryExists).mockResolvedValue("/mock/global/storage/.roo")
	})

	it("should delete a project mode and its rules folder", async () => {
		const slug = "test-project-mode"
		const rulesFolderPath = path.join("/mock/workspace", ".roo", `rules-${slug}`)

		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([
			{
				name: "Test Project Mode",
				slug,
				roleDefinition: "Test Role",
				groups: [],
				source: "project",
			} as ModeConfig,
		])
		vi.mocked(fsUtils.fileExistsAtPath).mockResolvedValue(true)
		vi.mocked(mockClineProvider.customModesManager.deleteCustomMode).mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, { type: "deleteCustomMode", slug })

		// The confirmation dialog is now handled in the webview, so we don't expect showInformationMessage to be called
		expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
		expect(mockClineProvider.customModesManager.deleteCustomMode).toHaveBeenCalledWith(slug)
		expect(fs.rm).toHaveBeenCalledWith(rulesFolderPath, { recursive: true, force: true })
		// The reset back to the default mode has to go through the provider's per-view write
		// path. The deprecated ContextProxy helper it replaces skips the view-local buffer, so a
		// view that pinned the deleted mode keeps it in getState() and in any task it starts.
		expect(mockClineProvider.setValue).toHaveBeenCalledWith("mode", defaultModeSlug)
		expect(mockClineProvider.contextProxy.setValue).not.toHaveBeenCalled()
	})

	it("clears the deleted mode out of every other live view's per-view state", async () => {
		const slug = "test-sibling-mode"
		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([
			{ name: "Test Sibling Mode", slug, roleDefinition: "Test Role", groups: [] } as ModeConfig,
		])
		vi.mocked(fsUtils.fileExistsAtPath).mockResolvedValue(false)
		vi.mocked(mockClineProvider.customModesManager.deleteCustomMode).mockResolvedValue(undefined)
		vi.mocked(mockClineProvider.setValue).mockResolvedValue(undefined)
		// Hold the acting view's own write open on a gate this test releases. The resolved double
		// let the whole handler settle inside one microtask drain, so the invocation-order pair said
		// only that the two calls were logged in that order: it held for a handler that fired the
		// write, moved on without awaiting it, and cleared the siblings in the same run. Parking the
		// write makes the handler wait on the assertion line below.
		const gate = deferred()
		vi.mocked(mockClineProvider.setValue).mockImplementationOnce(() => gate.promise)

		// Kick the handler off without awaiting it. Every other double in this test resolves, so
		// nothing rejects while the gate is closed, and the await below surfaces any failure.
		const handled = webviewMessageHandler(mockClineProvider, { type: "deleteCustomMode", slug })

		await vi.waitFor(() => {
			expect(mockClineProvider.setValue).toHaveBeenCalledWith("mode", defaultModeSlug)
		})
		// The acting view is still inside its write, so the siblings have not been touched yet.
		expect(mockClineProvider.clearViewLocalModeForDeletedSlug).not.toHaveBeenCalled()

		gate.release()
		await handled

		// The acting view moves to the default through setValue above. That write does not reach
		// a sibling that pinned the slug: its getState() would keep reporting a deleted mode and a
		// task created there would store it, so the handler fans the clear out only once its own
		// write has settled.
		expect(mockClineProvider.clearViewLocalModeForDeletedSlug).toHaveBeenCalledWith(slug)
	})

	it("keeps the shared mode on a slug that exists when the per-view write fails", async () => {
		const slug = "test-failed-view-write-mode"
		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([
			{ name: "Test Failed View Write Mode", slug, roleDefinition: "Test Role", groups: [] } as ModeConfig,
		])
		vi.mocked(fsUtils.fileExistsAtPath).mockResolvedValue(false)
		vi.mocked(mockClineProvider.customModesManager.deleteCustomMode).mockResolvedValue(undefined)
		// The provider write rolls the shared store back to what it captured before the write -
		// here the slug that was just deleted - and rethrows. The handler has to log, put the
		// shared mode back on a slug that exists, and still run the post and the fan-out below.
		// Once: the shared rejection must not leak into the tests that follow, which reuse this double.
		vi.mocked(mockClineProvider.setValue).mockRejectedValueOnce(new Error("per-view write failed"))

		await webviewMessageHandler(mockClineProvider, { type: "deleteCustomMode", slug })

		expect(mockClineProvider.log).toHaveBeenCalledWith(
			expect.stringContaining("Failed to write the default mode after deleting"),
		)
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("mode", defaultModeSlug)
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalled()
		expect(mockClineProvider.clearViewLocalModeForDeletedSlug).toHaveBeenCalledWith(slug)
		expect(
			vi.mocked(mockClineProvider.clearViewLocalModeForDeletedSlug).mock.invocationCallOrder[0],
		).toBeGreaterThan(vi.mocked(mockClineProvider.setValue).mock.invocationCallOrder[0])
	})

	it("still clears every other live view when the acting view's refresh fails", async () => {
		const slug = "test-failed-refresh-mode"
		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([
			{ name: "Test Failed Refresh Mode", slug, roleDefinition: "Test Role", groups: [] } as ModeConfig,
		])
		vi.mocked(fsUtils.fileExistsAtPath).mockResolvedValue(false)
		vi.mocked(mockClineProvider.customModesManager.deleteCustomMode).mockResolvedValue(undefined)
		vi.mocked(mockClineProvider.setValue).mockResolvedValue(undefined)
		// The acting view's own refresh is what fails here. Once: the rejection must not leak into
		// the tests that follow, which reuse this double.
		vi.mocked(mockClineProvider.postStateToWebview).mockRejectedValueOnce(new Error("webview is gone"))

		await webviewMessageHandler(mockClineProvider, { type: "deleteCustomMode", slug })

		expect(mockClineProvider.log).toHaveBeenCalledWith(
			expect.stringContaining("Refreshing the acting view failed after deleting"),
		)
		// That refresh only reaches the acting view. A sibling that pinned the slug keeps reporting a
		// mode that no longer exists until the fan-out clears it, so a failed refresh of one view is
		// no reason to skip the cleanup of all the others: the handler logs it and carries on, and
		// this await is itself the assertion that the rejection was contained rather than thrown at
		// the caller.
		expect(mockClineProvider.clearViewLocalModeForDeletedSlug).toHaveBeenCalledWith(slug)
	})

	it("should delete a global mode and its rules folder", async () => {
		const slug = "test-global-mode"
		const homeDir = os.homedir()
		const rulesFolderPath = path.join(homeDir, ".roo", `rules-${slug}`)

		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([
			{
				name: "Test Global Mode",
				slug,
				roleDefinition: "Test Role",
				groups: [],
				source: "global",
			} as ModeConfig,
		])
		vi.mocked(fsUtils.fileExistsAtPath).mockResolvedValue(true)
		vi.mocked(mockClineProvider.customModesManager.deleteCustomMode).mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, { type: "deleteCustomMode", slug })

		// The confirmation dialog is now handled in the webview, so we don't expect showInformationMessage to be called
		expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
		expect(mockClineProvider.customModesManager.deleteCustomMode).toHaveBeenCalledWith(slug)
		expect(fs.rm).toHaveBeenCalledWith(rulesFolderPath, { recursive: true, force: true })
	})

	it("should only delete the mode when rules folder does not exist", async () => {
		const slug = "test-mode-no-rules"
		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([
			{
				name: "Test Mode No Rules",
				slug,
				roleDefinition: "Test Role",
				groups: [],
				source: "project",
			} as ModeConfig,
		])
		vi.mocked(fsUtils.fileExistsAtPath).mockResolvedValue(false)
		vi.mocked(mockClineProvider.customModesManager.deleteCustomMode).mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, { type: "deleteCustomMode", slug })

		// The confirmation dialog is now handled in the webview, so we don't expect showInformationMessage to be called
		expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
		expect(mockClineProvider.customModesManager.deleteCustomMode).toHaveBeenCalledWith(slug)
		expect(fs.rm).not.toHaveBeenCalled()
	})

	it("should handle errors when deleting rules folder", async () => {
		const slug = "test-mode-error"
		const rulesFolderPath = path.join("/mock/workspace", ".roo", `rules-${slug}`)
		const error = new Error("Permission denied")

		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([
			{
				name: "Test Mode Error",
				slug,
				roleDefinition: "Test Role",
				groups: [],
				source: "project",
			} as ModeConfig,
		])
		vi.mocked(fsUtils.fileExistsAtPath).mockResolvedValue(true)
		vi.mocked(mockClineProvider.customModesManager.deleteCustomMode).mockResolvedValue(undefined)
		vi.mocked(fs.rm).mockRejectedValue(error)

		await webviewMessageHandler(mockClineProvider, { type: "deleteCustomMode", slug })

		expect(mockClineProvider.customModesManager.deleteCustomMode).toHaveBeenCalledWith(slug)
		expect(fs.rm).toHaveBeenCalledWith(rulesFolderPath, { recursive: true, force: true })
		// Verify error message is shown to the user
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
			t("common:errors.delete_rules_folder_failed", {
				rulesFolderPath,
				error: error.message,
			}),
		)
		// No error response is sent anymore - we just continue with deletion
		expect(mockClineProvider.postMessageToWebview).not.toHaveBeenCalled()
	})
})

describe("webviewMessageHandler - message dialog preferences", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		// Mock a current Cline instance
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
			taskId: "test-task-id",
			apiConversationHistory: [],
			clineMessages: [],
		} as any)
		// Reset getValue mock
		vi.mocked(mockClineProvider.contextProxy.getValue).mockReturnValue(false)
	})

	describe("deleteMessage", () => {
		it("should always show dialog for delete confirmation", async () => {
			vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
				clineMessages: [],
				apiConversationHistory: [],
			} as any) // Mock current cline with proper structure

			await webviewMessageHandler(mockClineProvider, {
				type: "deleteMessage",
				value: 123456789, // Changed from messageTs to value
			})

			expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
				type: "showDeleteMessageDialog",
				messageTs: 123456789,
				hasCheckpoint: false,
			})
		})
	})

	describe("submitEditedMessage", () => {
		it("should always show dialog for edit confirmation", async () => {
			vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
				clineMessages: [],
				apiConversationHistory: [],
			} as any) // Mock current cline with proper structure

			await webviewMessageHandler(mockClineProvider, {
				type: "submitEditedMessage",
				value: 123456789,
				editedMessageContent: "edited content",
			})

			expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				messageTs: 123456789,
				text: "edited content",
				hasCheckpoint: false,
				images: undefined,
			})
		})
	})
})

describe("webviewMessageHandler - mcpEnabled", () => {
	let mockMcpHub: any

	beforeEach(() => {
		vi.clearAllMocks()

		// Create a mock McpHub instance
		mockMcpHub = {
			handleMcpEnabledChange: vi.fn().mockResolvedValue(undefined),
		}

		// Ensure provider exposes getMcpHub and returns our mock
		;(mockClineProvider as any).getMcpHub = vi.fn().mockReturnValue(mockMcpHub)
	})

	it("delegates enable=true to McpHub and posts updated state", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { mcpEnabled: true },
		})

		expect((mockClineProvider as any).getMcpHub).toHaveBeenCalledTimes(1)
		expect(mockMcpHub.handleMcpEnabledChange).toHaveBeenCalledTimes(1)
		expect(mockMcpHub.handleMcpEnabledChange).toHaveBeenCalledWith(true)
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)
	})

	it("delegates enable=false to McpHub and posts updated state", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { mcpEnabled: false },
		})

		expect((mockClineProvider as any).getMcpHub).toHaveBeenCalledTimes(1)
		expect(mockMcpHub.handleMcpEnabledChange).toHaveBeenCalledTimes(1)
		expect(mockMcpHub.handleMcpEnabledChange).toHaveBeenCalledWith(false)
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)
	})

	it("handles missing McpHub instance gracefully and still posts state", async () => {
		;(mockClineProvider as any).getMcpHub = vi.fn().mockReturnValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { mcpEnabled: true },
		})

		expect((mockClineProvider as any).getMcpHub).toHaveBeenCalledTimes(1)
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)
	})
})

describe("webviewMessageHandler - destructiveCommandGuardEnabled", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(ensureDcgInstalled).mockResolvedValue("/mock/global/storage/dcg")
	})

	it("installs and persists destructive command guard when enabled", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { destructiveCommandGuardEnabled: true },
		})

		expect(ensureDcgInstalled).toHaveBeenCalledWith("/mock/global/storage")
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("destructiveCommandGuardEnabled", true)
		expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
	})

	it("disables the setting and reports an installation failure", async () => {
		vi.mocked(ensureDcgInstalled).mockRejectedValue(new Error("checksum mismatch"))

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { destructiveCommandGuardEnabled: true },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("destructiveCommandGuardEnabled", false)
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
			"common:errors.destructiveCommandGuard.enableFailed",
		)
	})

	it("disables the setting when DCG is unavailable for the current platform", async () => {
		vi.mocked(ensureDcgInstalled).mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { destructiveCommandGuardEnabled: true },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("destructiveCommandGuardEnabled", false)
		expect(t).toHaveBeenCalledWith("common:errors.destructiveCommandGuard.unavailable")
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("common:errors.destructiveCommandGuard.unavailable")
		expect(t).not.toHaveBeenCalledWith("common:errors.destructiveCommandGuard.enableFailed", expect.anything())
	})

	it("reports non-Error installation failures", async () => {
		vi.mocked(ensureDcgInstalled).mockRejectedValue("download unavailable")

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { destructiveCommandGuardEnabled: true },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("destructiveCommandGuardEnabled", false)
		expect(t).toHaveBeenCalledWith("common:errors.destructiveCommandGuard.enableFailed", {
			error: "download unavailable",
		})
	})

	it("persists disabled state without trying to install", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { destructiveCommandGuardEnabled: false },
		})

		expect(ensureDcgInstalled).not.toHaveBeenCalled()
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("destructiveCommandGuardEnabled", false)
	})
})

// A plain boolean needs no normalization branch in the updateSettings loop,
// so this pins the generic persistence path: every polarity, including an
// explicit unset (undefined), must reach ContextProxy verbatim rather than
// being defaulted away.
it("persists alwaysDenyUnapprovedCommands through the generic updateSettings loop", async () => {
	vi.clearAllMocks()

	await webviewMessageHandler(mockClineProvider, {
		type: "updateSettings",
		updatedSettings: { alwaysDenyUnapprovedCommands: true },
	})

	expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("alwaysDenyUnapprovedCommands", true)
	expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)

	vi.clearAllMocks()
	await webviewMessageHandler(mockClineProvider, {
		type: "updateSettings",
		updatedSettings: { alwaysDenyUnapprovedCommands: false },
	})

	expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("alwaysDenyUnapprovedCommands", false)
	expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)

	vi.clearAllMocks()
	await webviewMessageHandler(mockClineProvider, {
		type: "updateSettings",
		updatedSettings: { alwaysDenyUnapprovedCommands: undefined },
	})

	expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("alwaysDenyUnapprovedCommands", undefined)
	expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)
})

// The registered viewStates map is host-owned: ClineProvider.setValues drops a caller-supplied map
// because the provider rewrites that map from a full read of it. This loop writes through ContextProxy
// directly, so the same key has to be dropped here too - a webview-supplied map would replace every
// view's durable selection, not just this view's, and an unset would erase the map.
it("ignores a webview-supplied viewStates map in the generic updateSettings loop", async () => {
	vi.clearAllMocks()

	await webviewMessageHandler(mockClineProvider, {
		type: "updateSettings",
		updatedSettings: {
			viewStates: { "crafted-view": { mode: "ask" } },
			alwaysDenyUnapprovedCommands: true,
		},
	})

	expect(mockClineProvider.contextProxy.setValue).not.toHaveBeenCalledWith("viewStates", expect.anything())
	expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("alwaysDenyUnapprovedCommands", true)
	expect(mockClineProvider.log).toHaveBeenCalledWith(
		expect.stringContaining("Ignored a webview-supplied viewStates map"),
	)
})

// An unset is the shape that erases the stored map: ContextProxy reads an undefined value as a delete
// (ContextProxy.ts:464-466 for secrets; globalState.update(key, undefined) deletes, which the repo relies
// on at :173, :280-282, :305 and :346), and expect.anything() cannot see it because it excludes
// undefined and null - so the matcher in the case above is not enough on its own, and the call itself
// has to be pinned here. The asymmetry to copy when extending this family: the provider-side test is
// erase-safe because it asserts on the stored state, while this double is a bare setValue mock and so
// must pin the call and its value, exactly as the case above pins the unset shape for another key.
it("ignores an unset viewStates map in the generic updateSettings loop", async () => {
	vi.clearAllMocks()

	await webviewMessageHandler(mockClineProvider, {
		type: "updateSettings",
		updatedSettings: { viewStates: undefined, alwaysDenyUnapprovedCommands: true },
	})

	expect(mockClineProvider.contextProxy.setValue).not.toHaveBeenCalledWith("viewStates", undefined)
	expect(mockClineProvider.contextProxy.setValue).not.toHaveBeenCalledWith("viewStates", expect.anything())
	expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("alwaysDenyUnapprovedCommands", true)
	expect(mockClineProvider.log).toHaveBeenCalledWith(
		expect.stringContaining("Ignored a webview-supplied viewStates map"),
	)
})

// Both allowlists are normalized by the same branch, so both are held to the
// same contract.
describe.each(["allowedReadFiles", "allowedWriteFiles"] as const)("webviewMessageHandler - %s", (key) => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("persists the configured patterns", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { [key]: ["notes.md", "docs/scratch/**"] },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith(key, ["notes.md", "docs/scratch/**"])
	})

	it("drops entries that cannot name a file", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			// The double assertion stands in for an untyped payload: the message
			// arrives as JSON from the webview, so a non-string can reach the
			// handler even though the type says otherwise. That is what the
			// handler's `typeof` filter is there to catch, so the test has to be
			// able to express it.
			updatedSettings: { [key]: ["notes.md", "", "   ", 42 as unknown as string] },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith(key, ["notes.md"])
	})

	// Whitespace is significant in gitignore syntax, so it must survive saving.
	it("keeps whitespace within a pattern", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { [key]: [" notes.md", "my notes.md", "notes.md\\ "] },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith(key, [
			" notes.md",
			"my notes.md",
			"notes.md\\ ",
		])
	})

	it("persists an empty list when the setting is cleared", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { [key]: [] },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith(key, [])
	})

	// Unlike allowed/denied commands, these settings have no
	// workspace-configuration counterpart, so nothing should be written to VS
	// Code settings.
	it("does not write to the VS Code workspace configuration", async () => {
		const update = vi.fn()
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({ update } as never)

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { [key]: ["notes.md"] },
		})

		expect(update).not.toHaveBeenCalled()
	})
})

describe("webviewMessageHandler - allowlists together", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("persists both allowlists from one save", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { allowedReadFiles: ["read.md"], allowedWriteFiles: ["write.md"] },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("allowedReadFiles", ["read.md"])
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("allowedWriteFiles", ["write.md"])
	})
})

describe("webviewMessageHandler - terminalProfile", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		Terminal.setTerminalProfile(undefined)
	})

	afterEach(() => {
		Terminal.setTerminalProfile(undefined)
		vi.restoreAllMocks()
	})

	it("normalizes and persists a saved terminalProfile, then closes stale idle terminals", async () => {
		const closeIdleTerminalsSpy = vi.spyOn(TerminalRegistry, "closeIdleTerminals").mockImplementation(() => {})

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { terminalProfile: " Git Bash " },
		})

		expect(Terminal.getTerminalProfile()).toBe("Git Bash")
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("terminalProfile", "Git Bash")
		expect(closeIdleTerminalsSpy).toHaveBeenCalledTimes(1)
	})

	it("does not close idle terminals when hydration sends the unchanged profile", async () => {
		Terminal.setTerminalProfile("Git Bash")
		const closeIdleTerminalsSpy = vi.spyOn(TerminalRegistry, "closeIdleTerminals").mockImplementation(() => {})

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { terminalProfile: " Git Bash " },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("terminalProfile", "Git Bash")
		expect(closeIdleTerminalsSpy).not.toHaveBeenCalled()
	})

	it("clears the persisted profile when SettingsView sends the empty-string sentinel", async () => {
		Terminal.setTerminalProfile("Git Bash")
		const closeIdleTerminalsSpy = vi.spyOn(TerminalRegistry, "closeIdleTerminals").mockImplementation(() => {})

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { terminalProfile: "" },
		})

		expect(Terminal.getTerminalProfile()).toBeUndefined()
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("terminalProfile", undefined)
		expect(closeIdleTerminalsSpy).toHaveBeenCalledTimes(1)
	})

	it("does not close idle terminals when the empty-string sentinel leaves the profile unset", async () => {
		const closeIdleTerminalsSpy = vi.spyOn(TerminalRegistry, "closeIdleTerminals").mockImplementation(() => {})

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { terminalProfile: "" },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("terminalProfile", undefined)
		expect(closeIdleTerminalsSpy).not.toHaveBeenCalled()
	})

	it("treats non-string terminalProfile values as unset", async () => {
		Terminal.setTerminalProfile("Git Bash")
		const closeIdleTerminalsSpy = vi.spyOn(TerminalRegistry, "closeIdleTerminals").mockImplementation(() => {})

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { terminalProfile: 42 as any },
		})

		expect(Terminal.getTerminalProfile()).toBeUndefined()
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("terminalProfile", undefined)
		expect(closeIdleTerminalsSpy).toHaveBeenCalledTimes(1)
	})
})

describe("webviewMessageHandler - requestTerminalProfiles", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("posts available profile names", async () => {
		vi.spyOn(Terminal, "getAvailableProfileNames").mockReturnValue(["Git Bash", "bash"])

		await webviewMessageHandler(mockClineProvider, { type: "requestTerminalProfiles" })

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "terminalProfiles",
			profiles: ["Git Bash", "bash"],
		})
	})

	it("posts an empty array when profile discovery throws", async () => {
		vi.spyOn(Terminal, "getAvailableProfileNames").mockImplementation(() => {
			throw new Error("config error")
		})

		await webviewMessageHandler(mockClineProvider, { type: "requestTerminalProfiles" })

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "terminalProfiles",
			profiles: [],
		})
	})
})

describe("webviewMessageHandler - openTerminalProfilePicker", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("executes the VS Code selectDefaultShell command", async () => {
		await webviewMessageHandler(mockClineProvider, { type: "openTerminalProfilePicker" })
		expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.terminal.selectDefaultShell")
	})
})

describe("webviewMessageHandler - requestCommands", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("includes skill slug commands and dedupes duplicate skill names while preserving first skill entry", async () => {
		mockGetCommands.mockResolvedValue([])

		const getTaskMode = vi.fn().mockResolvedValue("code")
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
			cwd: "/mock/workspace",
			getTaskMode,
		} as unknown as ReturnType<ClineProvider["getCurrentTask"]>)

		const getSkillsForMode = vi.fn().mockReturnValue([
			{
				name: "skill-slug-entry",
				description: "Primary skill slug",
				path: "/mock/.roo/skills/skill-slug-entry/SKILL.md",
				source: "project",
				modeSlugs: ["code"],
			},
			{
				name: "skill-slug-entry",
				description: "Duplicate skill slug",
				path: "/mock/.roo/skills/duplicate-skill/SKILL.md",
				source: "global",
				modeSlugs: ["code"],
			},
			{
				name: "another-skill-slug",
				description: "Another skill-generated command",
				path: "/mock/.roo/skills/another-skill-slug/SKILL.md",
				source: "global",
				modeSlugs: ["code"],
			},
		])

		vi.mocked(mockClineProvider.getSkillsManager).mockReturnValue({
			getSkillsForMode,
		} as unknown as ReturnType<ClineProvider["getSkillsManager"]>)

		await webviewMessageHandler(mockClineProvider, { type: "requestCommands" })

		const commandMessageCall = vi
			.mocked(mockClineProvider.postMessageToWebview)
			.mock.calls.find(([postedMessage]) => postedMessage.type === "commands")
		expect(commandMessageCall).toBeDefined()

		const commandMessage = commandMessageCall?.[0]
		expect(commandMessage?.commands).toEqual(
			expect.arrayContaining([
				{
					name: "skill-slug-entry",
					source: "project",
					filePath: "/mock/.roo/skills/skill-slug-entry/SKILL.md",
					description: "Primary skill slug",
				},
				{
					name: "another-skill-slug",
					source: "global",
					filePath: "/mock/.roo/skills/another-skill-slug/SKILL.md",
					description: "Another skill-generated command",
				},
			]),
		)

		expect(commandMessage?.commands?.filter((command) => command.name === "skill-slug-entry")).toHaveLength(1)
	})

	it("adds skill-backed command entries without overriding existing command names", async () => {
		mockGetCommands.mockResolvedValue([
			{
				name: "deploy",
				content: "existing command",
				source: "project",
				filePath: "/mock/workspace/.roo/commands/deploy.md",
				description: "Deploy command",
				argumentHint: "staging | production",
			},
		])

		const getTaskMode = vi.fn().mockResolvedValue("code")
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
			cwd: "/mock/workspace",
			getTaskMode,
		} as unknown as ReturnType<ClineProvider["getCurrentTask"]>)

		const getSkillsForMode = vi.fn().mockReturnValue([
			{
				name: "deploy",
				description: "Deploy skill",
				path: "/mock/.roo/skills/deploy/SKILL.md",
				source: "global",
				modeSlugs: ["code"],
			},
			{
				name: "skill-only",
				description: "Skill-generated command",
				path: "/mock/.roo/skills/skill-only/SKILL.md",
				source: "project",
				modeSlugs: ["code"],
			},
		])

		vi.mocked(mockClineProvider.getSkillsManager).mockReturnValue({
			getSkillsForMode,
		} as unknown as ReturnType<ClineProvider["getSkillsManager"]>)

		await webviewMessageHandler(mockClineProvider, { type: "requestCommands" })

		expect(getSkillsForMode).toHaveBeenCalledWith("code")

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "commands",
			commands: expect.arrayContaining([
				{
					name: "deploy",
					source: "project",
					filePath: "/mock/workspace/.roo/commands/deploy.md",
					description: "Deploy command",
					argumentHint: "staging | production",
				},
				{
					name: "skill-only",
					source: "project",
					filePath: "/mock/.roo/skills/skill-only/SKILL.md",
					description: "Skill-generated command",
				},
			]),
		})

		const commandMessageCall = vi
			.mocked(mockClineProvider.postMessageToWebview)
			.mock.calls.find(([postedMessage]) => postedMessage.type === "commands")
		expect(commandMessageCall).toBeDefined()

		const commandMessage = commandMessageCall?.[0]
		expect(commandMessage?.commands?.filter((command) => command.name === "deploy")).toHaveLength(1)
	})

	it("preserves existing behavior when skills manager is unavailable", async () => {
		mockGetCommands.mockResolvedValue([
			{
				name: "build",
				content: "build command",
				source: "built-in",
				filePath: "<built-in:build>",
				description: "Build command",
				argumentHint: "target",
			},
		])

		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
			cwd: "/mock/workspace",
		} as unknown as ReturnType<ClineProvider["getCurrentTask"]>)

		vi.mocked(mockClineProvider.getSkillsManager).mockReturnValue(undefined)

		await webviewMessageHandler(mockClineProvider, { type: "requestCommands" })

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "commands",
			commands: [
				{
					name: "build",
					source: "built-in",
					filePath: "<built-in:build>",
					description: "Build command",
					argumentHint: "target",
				},
			],
		})
	})
})

describe("webviewMessageHandler - rules", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue(undefined)
		;(mockClineProvider as any).cwd = "/mock/workspace"
	})

	it("routes rules management messages with the current workspace", async () => {
		const messages = [
			{ type: "requestRules" },
			{ type: "createRule", values: { scope: "project", kind: "generic", fileName: "new.md" } },
			{ type: "deleteRule", values: { scope: "project", kind: "generic", relativePath: "old.md" } },
			{ type: "openRuleFile", values: { scope: "global", kind: "generic", relativePath: "global.md" } },
			{ type: "openRulesDirectory", values: { scope: "project", kind: "mode", modeSlug: "code" } },
		] as const

		for (const message of messages) {
			await webviewMessageHandler(mockClineProvider, message as any)
		}

		expect(handleRequestRules).toHaveBeenCalledWith(mockClineProvider, "/mock/workspace")
		expect(handleCreateRule).toHaveBeenCalledWith(mockClineProvider, "/mock/workspace", messages[1])
		expect(handleDeleteRule).toHaveBeenCalledWith(mockClineProvider, "/mock/workspace", messages[2])
		expect(handleOpenRuleFile).toHaveBeenCalledWith(mockClineProvider, "/mock/workspace", messages[3])
		expect(handleOpenRulesDirectory).toHaveBeenCalledWith(mockClineProvider, "/mock/workspace", messages[4])
	})

	it("uses the active task cwd when routing rule messages", async () => {
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
			cwd: "/mock/task-workspace",
		} as unknown as ReturnType<ClineProvider["getCurrentTask"]>)

		const message = { type: "requestRules" } as const
		await webviewMessageHandler(mockClineProvider, message as any)

		expect(handleRequestRules).toHaveBeenCalledWith(mockClineProvider, "/mock/task-workspace")
	})
})

describe("webviewMessageHandler - downloadErrorDiagnostics", () => {
	beforeEach(() => {
		vi.clearAllMocks()

		// Ensure contextProxy has a globalStorageUri for the handler
		;(mockClineProvider as any).contextProxy.globalStorageUri = { fsPath: "/mock/global/storage" }

		// Provide a current task with a stable ID
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
			taskId: "test-task-id",
		} as any)
	})

	it("calls generateErrorDiagnostics with correct parameters", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "downloadErrorDiagnostics",
			values: {
				timestamp: "2025-01-01T00:00:00.000Z",
				version: "1.2.3",
				provider: "test-provider",
				model: "test-model",
				details: "Sample error details",
			},
		} as any)

		// Verify generateErrorDiagnostics was called with the correct parameters
		expect(generateErrorDiagnostics).toHaveBeenCalledTimes(1)
		expect(generateErrorDiagnostics).toHaveBeenCalledWith({
			taskId: "test-task-id",
			globalStoragePath: "/mock/global/storage",
			values: {
				timestamp: "2025-01-01T00:00:00.000Z",
				version: "1.2.3",
				provider: "test-provider",
				model: "test-model",
				details: "Sample error details",
			},
			log: expect.any(Function),
		})
	})

	it("shows error when no active task", async () => {
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue(null as any)

		await webviewMessageHandler(mockClineProvider, {
			type: "downloadErrorDiagnostics",
			values: {},
		} as any)

		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("No active task to generate diagnostics for")
		expect(generateErrorDiagnostics).not.toHaveBeenCalled()
	})
})

describe("zooCodeSignOut", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("disconnects Zoo Code and clears tokens from all Zoo Gateway profiles", async () => {
		const { disconnectZooCode } = await import("../../../services/zoo-code-auth")
		const upsertProviderProfile = vi.fn().mockResolvedValue(undefined)
		const saveConfig = vi.fn().mockResolvedValue(undefined)

		;(mockClineProvider as any).contextProxy = {
			...mockClineProvider.contextProxy,
			getProviderSettings: vi.fn().mockReturnValue({ apiProvider: providerIdentifiers.zooGateway }),
			getValues: vi.fn().mockReturnValue({ currentApiConfigName: "Zoo Gateway" }),
		}
		;(mockClineProvider as any).providerSettingsManager = {
			listConfig: vi.fn().mockResolvedValue([
				{ name: "Zoo Gateway", apiProvider: providerIdentifiers.zooGateway },
				{ name: "Backup Zoo", apiProvider: providerIdentifiers.zooGateway },
			]),
			getProfile: vi
				.fn()
				.mockResolvedValueOnce({
					apiProvider: providerIdentifiers.zooGateway,
					zooSessionToken: "token-active",
					zooGatewayModelId: "anthropic/claude-sonnet-4",
				})
				.mockResolvedValueOnce({
					apiProvider: providerIdentifiers.zooGateway,
					zooSessionToken: "token-backup",
				}),
			saveConfig,
		}
		;(mockClineProvider as any).upsertProviderProfile = upsertProviderProfile

		await webviewMessageHandler(mockClineProvider, { type: "zooCodeSignOut" })

		expect(disconnectZooCode).toHaveBeenCalled()
		expect(upsertProviderProfile).toHaveBeenCalledWith(
			"Zoo Gateway",
			expect.not.objectContaining({ zooSessionToken: expect.anything() }),
			true,
		)
		expect(saveConfig).toHaveBeenCalledWith(
			"Backup Zoo",
			expect.not.objectContaining({ zooSessionToken: expect.anything() }),
		)
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalled()
	})

	it("still clears the in-memory handler when the active profile token is already empty on disk", async () => {
		const upsertProviderProfile = vi.fn().mockResolvedValue(undefined)

		;(mockClineProvider as any).contextProxy = {
			...mockClineProvider.contextProxy,
			getProviderSettings: vi.fn().mockReturnValue({ apiProvider: providerIdentifiers.zooGateway }),
			getValues: vi.fn().mockReturnValue({ currentApiConfigName: "Zoo Gateway" }),
		}
		;(mockClineProvider as any).providerSettingsManager = {
			listConfig: vi
				.fn()
				.mockResolvedValue([{ name: "Zoo Gateway", apiProvider: providerIdentifiers.zooGateway }]),
			getProfile: vi.fn().mockResolvedValue({
				apiProvider: providerIdentifiers.zooGateway,
				zooGatewayModelId: "anthropic/claude-sonnet-4",
			}),
			saveConfig: vi.fn(),
		}
		;(mockClineProvider as any).upsertProviderProfile = upsertProviderProfile

		await webviewMessageHandler(mockClineProvider, { type: "zooCodeSignOut" })

		expect(upsertProviderProfile).toHaveBeenCalledWith(
			"Zoo Gateway",
			expect.not.objectContaining({ zooSessionToken: expect.anything() }),
			true,
		)
	})
})

describe("webviewMessageHandler - renameApiConfiguration", () => {
	// Double assertion: the spec-wide provider double only declares the members
	// most tests drive; this structural widening keeps these tests free of any.
	const provider = mockClineProvider as unknown as {
		providerSettingsManager: {
			getProfile: ReturnType<typeof vi.fn>
			saveConfig: ReturnType<typeof vi.fn>
			deleteConfig: ReturnType<typeof vi.fn>
			hasConfig: ReturnType<typeof vi.fn>
			// Only the failed-activation compensation reaches for the manager's own current-profile
			// selection, so these stay optional: the doubles in the rest of this suite never
			// provide them, and only the two activation-failure tests below do.
			getCurrentProfileName?: ReturnType<typeof vi.fn>
			activateProfile?: ReturnType<typeof vi.fn>
		}
		repointViewLocalStateAfterProfileRename: ReturnType<typeof vi.fn>
		activateProviderProfile: ReturnType<typeof vi.fn>
		settleProviderProfileMutations: ReturnType<typeof vi.fn>
		// Only the compensation decision reaches for the durable store: the abandoned
		// activation's outcome is read from the shared selection, not from the rejection.
		context: { globalState: { get: ReturnType<typeof vi.fn> } }
	}
	// Capture the pre-suite values for the members this suite reassigns:
	// vi.clearAllMocks() only resets call history - it never restores property
	// assignments, so without this restore the rename doubles leak into every
	// later suite in this file.
	const originalRenameMembers = {
		providerSettingsManager: provider.providerSettingsManager,
		repointViewLocalStateAfterProfileRename: provider.repointViewLocalStateAfterProfileRename,
		activateProviderProfile: provider.activateProviderProfile,
		settleProviderProfileMutations: provider.settleProviderProfileMutations,
		context: mockClineProvider.context,
	}

	afterEach(() => {
		Object.assign(mockClineProvider, originalRenameMembers)
	})

	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("re-points views pinned to the old name before the old name is deleted", async () => {
		const deleteConfig = vi.fn().mockResolvedValue(undefined)
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id", apiProvider: providerIdentifiers.anthropic }),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig,
		}
		// Park the re-point on a gate this test releases. Both doubles used to push into one array,
		// and an array that reads repoint-then-delete is exactly what a handler that never awaited
		// the re-point produces as well: each double settled on its own before the next statement
		// ran, so the marker order proved nothing about the awaits. A pending promise is what makes
		// the handler wait here.
		const gate = deferred()
		const repoint = vi.fn().mockImplementation(() => gate.promise)
		provider.repointViewLocalStateAfterProfileRename = repoint
		provider.activateProviderProfile = vi.fn().mockResolvedValue(undefined)

		// Kick the handler off without awaiting it. Every other double in this test resolves, so
		// nothing rejects while the gate is closed, and the await below surfaces any failure.
		const handled = webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		await vi.waitFor(() => {
			expect(repoint).toHaveBeenCalledWith("old-profile", "new-profile", {
				apiProvider: providerIdentifiers.anthropic,
				id: "profile-id",
			})
		})
		// The re-point is still pending. Until it lands, the old name is the record a pinned view
		// is still reading, so the delete may not have started.
		expect(deleteConfig).not.toHaveBeenCalled()

		gate.release()
		await handled

		// The re-point must finish before the deletion: a pinned view switches while the old name
		// still resolves, instead of dangling for a window.
		expect(deleteConfig).toHaveBeenCalledWith("old-profile")
		expect(provider.activateProviderProfile).toHaveBeenCalledWith({ name: "new-profile" })
	})

	it("waits for an abandoned activation to settle before compensating a failed rename", async () => {
		const deleteConfig = vi.fn().mockResolvedValue(undefined)
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id", apiProvider: providerIdentifiers.anthropic }),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig,
		}
		provider.repointViewLocalStateAfterProfileRename = vi.fn().mockResolvedValue(undefined)
		// A mutation that outlives its caller timeout rejects the caller and keeps running: that is
		// the only way an activation can still select the new name after this handler has already
		// been told the activation failed.
		provider.activateProviderProfile = vi.fn().mockRejectedValue(new Error("Provider profile mutation timed out"))
		const gate = deferred()
		const settle = vi.fn().mockImplementation(() => gate.promise)
		provider.settleProviderProfileMutations = settle

		const handled = webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		await vi.waitFor(() => {
			expect(settle).toHaveBeenCalled()
		})
		// The drain is still pending, so an activation that was never aborted can still commit
		// newName. Deleting the record it is about to select would leave the selection naming a
		// profile that no longer resolves.
		expect(deleteConfig).not.toHaveBeenCalledWith("new-profile")

		gate.release()
		await handled

		expect(deleteConfig).toHaveBeenCalledWith("new-profile")
	})

	it("reads the shared selection only after the drain, so a commit during the drain is seen", async () => {
		const saveConfig = vi.fn().mockResolvedValue(undefined)
		const deleteConfig = vi.fn().mockResolvedValue(undefined)
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id", apiProvider: providerIdentifiers.anthropic }),
			saveConfig,
			deleteConfig,
			getCurrentProfileName: vi.fn().mockResolvedValue("new-profile"),
			activateProfile: vi.fn().mockResolvedValue(undefined),
		}
		provider.repointViewLocalStateAfterProfileRename = vi.fn().mockResolvedValue(undefined)
		provider.activateProviderProfile = vi.fn().mockRejectedValue(new Error("Provider profile mutation timed out"))
		const gate = deferred()
		const settle = vi.fn().mockImplementation(() => gate.promise)
		provider.settleProviderProfileMutations = settle
		// A getter that always returns the renamed profile cannot tell an early read from a late one:
		// a handler that read before the drain would decide the same way by accident. The stored value
		// is therefore held on the old name while the drain is pending, and only the abandoned
		// activation moves it - so the decision has to follow the drain to be correct.
		let sharedSelection = "old-profile"
		let selectionReads = 0
		provider.context = {
			globalState: {
				get: vi.fn((key: string) => {
					if (key !== "currentApiConfigName") {
						return undefined
					}
					selectionReads += 1
					return sharedSelection
				}),
			},
		}
		const handled = webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		try {
			await vi.waitFor(() => {
				expect(settle).toHaveBeenCalled()
			})
			expect(selectionReads).toBe(0)
			expect(saveConfig).not.toHaveBeenCalledWith("old-profile", expect.anything())
			expect(deleteConfig).not.toHaveBeenCalledWith("new-profile")
			// The abandoned activation finishes while the drain is pending and moves the shared
			// selection onto the renamed profile; the read that follows the drain has to see it.
			sharedSelection = "new-profile"
		} finally {
			// Released and awaited on every path. Measured on the row as it stood: with a failing
			// assertion above the release the flow stayed pending for the rest of the file - a marker
			// row at the end of the file still saw it unsettled, 2 failed in the run - while the same
			// failing assertion in this shape let it settle, 1 failed (1550-probe-3a-prefix-failingassert
			// and 1550-probe-3b-postfix-failingassert). A failing assertion must not leave a rename flow
			// parked on the drain, because the doubles it acts on belong to whichever row runs next.
			gate.release()
			await handled
		}
		// The drain has now covered the abandoned mutation, and the read that follows it sees
		// the commit: the rename is live, so compensation must not restore the old record or
		// drop the record the selection is naming.
		expect(sharedSelection).toBe("new-profile")
		expect(selectionReads).toBe(1)
		expect(saveConfig).not.toHaveBeenCalledWith("old-profile", expect.anything())
		expect(deleteConfig).not.toHaveBeenCalledWith("new-profile")
	})
	it("keeps the rename when the abandoned activation committed after the drain", async () => {
		const saveConfig = vi.fn().mockResolvedValue(undefined)
		const deleteConfig = vi.fn().mockResolvedValue(undefined)
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id", apiProvider: providerIdentifiers.anthropic }),
			saveConfig,
			deleteConfig,
			getCurrentProfileName: vi.fn().mockResolvedValue("new-profile"),
			activateProfile: vi.fn().mockResolvedValue(undefined),
		}
		provider.repointViewLocalStateAfterProfileRename = vi.fn().mockResolvedValue(undefined)
		provider.activateProviderProfile = vi.fn().mockRejectedValue(new Error("activation timed out"))
		provider.settleProviderProfileMutations = vi.fn().mockResolvedValue(undefined)
		// The abandonment was its own timeout, not a failure to commit: by the time the drain
		// returns the switch has finished, and the durable shared selection names the renamed
		// profile. Compensating here would delete the very record the selection is naming and
		// leave every view pointing at a profile that does not resolve.
		provider.context = { globalState: { get: vi.fn().mockReturnValue("new-profile") } }
		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		expect(deleteConfig).not.toHaveBeenCalledWith("new-profile")
		expect(saveConfig).not.toHaveBeenCalledWith("old-profile", expect.anything())
		expect(provider.repointViewLocalStateAfterProfileRename).not.toHaveBeenCalledWith(
			"new-profile",
			"old-profile",
			expect.anything(),
		)
	})

	it("compensates when the drain settles with the selection still on the old name", async () => {
		const saveConfig = vi.fn().mockResolvedValue(undefined)
		const deleteConfig = vi.fn().mockResolvedValue(undefined)
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id", apiProvider: providerIdentifiers.anthropic }),
			saveConfig,
			deleteConfig,
			getCurrentProfileName: vi.fn().mockResolvedValue("new-profile"),
			activateProfile: vi.fn().mockResolvedValue(undefined),
		}
		provider.repointViewLocalStateAfterProfileRename = vi.fn().mockResolvedValue(undefined)
		provider.activateProviderProfile = vi.fn().mockRejectedValue(new Error("activation timed out"))
		provider.settleProviderProfileMutations = vi.fn().mockResolvedValue(undefined)
		// Control for the row above: the same timeout, the same settled drain, and a shared
		// selection that never moved. Without this row the keep-branch above would pass on an
		// unreadable store as well, and the read would prove nothing about the outcome.
		provider.context = { globalState: { get: vi.fn().mockReturnValue("old-profile") } }
		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		expect(saveConfig).toHaveBeenCalledWith("old-profile", expect.objectContaining({ id: "profile-id" }))
		expect(deleteConfig).toHaveBeenCalledWith("new-profile")
	})

	it("keeps the new record when another view selects it while the rollback holds the old record", async () => {
		// The pre-rename record is written back before anything is removed, so parking that write
		// holds the rollback open. The flow then sits between the read that followed the drain and
		// the read that guards the removal - exactly the window another view can commit its own
		// selection into. The selection therefore changes while the rollback is in progress, not at
		// the moment the guard reads it.
		const restoreHold = deferred()
		const saveConfig = vi.fn((name: string) => {
			if (name === "old-profile") {
				return restoreHold.promise
			}
			return Promise.resolve(undefined)
		})
		const deleteConfig = vi.fn().mockResolvedValue(undefined)
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id", apiProvider: providerIdentifiers.anthropic }),
			saveConfig,
			deleteConfig,
			getCurrentProfileName: vi.fn().mockResolvedValue("new-profile"),
			activateProfile: vi.fn().mockResolvedValue(undefined),
		}
		provider.repointViewLocalStateAfterProfileRename = vi.fn().mockResolvedValue(undefined)
		provider.activateProviderProfile = vi.fn().mockRejectedValue(new Error("activation timed out"))
		provider.settleProviderProfileMutations = vi.fn().mockResolvedValue(undefined)
		// The drain settles with the selection still on the old name, so compensation starts. A sibling
		// activation then finishes and commits the shared selection onto the renamed profile - it does
		// not rewrite the record, so the ownership check inside the removal still passes. Dropping the
		// record would leave that selection naming a profile that no longer resolves, so the read that
		// guards the removal has to see the newer value.
		let sharedSelection = "old-profile"
		let selectionReads = 0
		provider.context = {
			globalState: {
				get: vi.fn((key: string) => {
					if (key !== "currentApiConfigName") {
						return undefined
					}
					selectionReads += 1
					return sharedSelection
				}),
			},
		}
		const handled = webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		try {
			// The rollback has begun - the old record is being written back - and nothing has been
			// removed yet. Only the read that followed the drain has happened.
			await vi.waitFor(() => {
				expect(saveConfig).toHaveBeenCalledWith("old-profile", expect.objectContaining({ id: "profile-id" }))
			})
			expect(selectionReads).toBe(1)
			expect(deleteConfig).not.toHaveBeenCalledWith("new-profile")
			// A sibling view selects the renamed profile inside that window.
			sharedSelection = "new-profile"
		} finally {
			// The held write is released and the handler awaited on every path, so a failing
			// assertion above cannot leave this flow parked inside the file.
			restoreHold.release()
			await handled
		}
		// The read that guards the removal follows the release, so it sees the newer selection
		// and the destination record is kept.
		expect(selectionReads).toBe(2)
		expect(deleteConfig).not.toHaveBeenCalledWith("new-profile")
		expect(sharedSelection).toBe("new-profile")
	})
	it("restores the pre-rename profile when the activation after a rename fails", async () => {
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id", apiProvider: providerIdentifiers.anthropic }),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn().mockResolvedValue(undefined),
		}
		provider.repointViewLocalStateAfterProfileRename = vi.fn().mockResolvedValue(undefined)
		provider.activateProviderProfile = vi.fn().mockRejectedValue(new Error("activation failed"))
		vi.mocked(mockClineProvider.setValue).mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		// The rename committed (new record stored, old name deleted) and the failed activation's
		// own rollback already put the shared selection, the shared settings, this view's pin and
		// this view's overlay back on old-profile. Writing newName to the shared selection there
		// would pair that name with settings belonging to another profile, so the handler restores
		// the record the rename deleted, pulls the views back to it with that record, and drops the
		// record this rename authored. Every pair stays a pair.
		expect(mockClineProvider.providerSettingsManager.saveConfig).toHaveBeenCalledWith(
			"old-profile",
			expect.objectContaining({ id: "profile-id" }),
		)
		expect(provider.repointViewLocalStateAfterProfileRename).toHaveBeenLastCalledWith(
			"new-profile",
			"old-profile",
			expect.objectContaining({ id: "profile-id" }),
		)
		expect(mockClineProvider.providerSettingsManager.deleteConfig).toHaveBeenCalledWith("new-profile")
		// The rename legitimately deletes old-profile before the activation runs, so the ordering is
		// the assertion that matters: restoring the record before that delete would let the delete
		// undo the restore and leave the selection naming a missing profile again.
		const deleteOldMock = vi.mocked(mockClineProvider.providerSettingsManager.deleteConfig)
		const saveOldMock = vi.mocked(mockClineProvider.providerSettingsManager.saveConfig)
		const deleteOldCall = deleteOldMock.mock.calls.findIndex(([name]) => name === "old-profile")
		const restoreOldCall = saveOldMock.mock.calls.findIndex(([name]) => name === "old-profile")
		// The two indices come from two different mocks, so they are not comparable: which slot
		// deleteConfig used says nothing about when saveConfig ran, and the pair below stays
		// 0-and-1 whichever way the handler orders the two calls. Vitest numbers
		// mock.invocationCallOrder across every call, and that array is parallel to calls, so the
		// index picks the call and the value read from it is the order the events really happened
		// in - the same shape the deleteCustomMode per-view-write-failure test above uses. Ordering
		// across two mocks still cannot show that anything was awaited, so the sibling-cleanup test
		// next to it parks the acting view's write on a gate instead of comparing numbers.
		expect(saveOldMock.mock.invocationCallOrder[restoreOldCall]).toBeGreaterThan(
			deleteOldMock.mock.invocationCallOrder[deleteOldCall],
		)
		// The fallback must not move the shared selection on its own, and it must not resurrect a
		// delete of the name it just restored.
		expect(mockClineProvider.setValue).not.toHaveBeenCalledWith("currentApiConfigName", expect.anything())
	})

	it("moves the manager's own selection back onto the old name before dropping the new record", async () => {
		// One log for every collaborator, in the order the handler actually ran them. The two events
		// whose ordering matters here live on different mocks, and an index into one mock's call array
		// says nothing about the other's; in one shared array both are entries of the same sequence.
		const calls: string[] = []
		// Park the selection move on a gate this test releases. The double used to settle on its
		// own, so the recorded order looked the same whether or not the compensation awaited it -
		// a pending promise is what makes that await observable.
		const gate = deferred()
		const activateProfile = vi.fn(async () => {
			calls.push("activateProfile")
			await gate.promise
		})
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn(async ({ name }: { name: string }) => {
				calls.push(`getProfile:${name}`)
				return { id: "profile-id", apiProvider: providerIdentifiers.anthropic }
			}),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn(async (name: string) => {
				calls.push(`deleteConfig:${name}`)
			}),
			// The rename's activation moved the manager's own current-profile selection onto newName,
			// and the record under that name is the one this rollback is about to drop again.
			getCurrentProfileName: vi.fn(async () => "new-profile"),
			activateProfile,
		}
		provider.repointViewLocalStateAfterProfileRename = vi.fn().mockResolvedValue(undefined)
		provider.activateProviderProfile = vi.fn().mockRejectedValue(new Error("activation failed"))

		const handled = webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		await vi.waitFor(() => {
			expect(provider.activateProviderProfile).toHaveBeenCalledWith({ name: "new-profile" })
			expect(activateProfile).toHaveBeenCalledWith({ name: "old-profile" })
		})
		// The selection move is still pending. Until it lands, the manager still selects the
		// record under newName, so the compensation must not have dropped that record yet.
		expect(calls).not.toContain("deleteConfig:new-profile")

		gate.release()
		await handled
		const selectionIndex = calls.indexOf("activateProfile")
		const dropIndex = calls.indexOf("deleteConfig:new-profile")
		expect(selectionIndex).toBeGreaterThan(-1)
		expect(dropIndex).toBeGreaterThan(selectionIndex)
		// The compensation put the shared selection, the shared settings and this view's pin back on
		// old-profile, then goes on to delete the record under newName. If the manager still selected
		// newName when that delete ran, its own current profile named a record nothing resolves -
		// the next selection read, or the next profile switch, asks the store for a name it cannot
		// answer. So the selection moves first, and only then does the guarded read and the drop.
		expect(calls.slice(selectionIndex, dropIndex)).toEqual(["activateProfile", "getProfile:new-profile"])
		expect(calls).toContain("deleteConfig:old-profile")
	})

	it("leaves a selection that no longer names the new profile alone when the activation fails", async () => {
		const activateProfile = vi.fn().mockResolvedValue(undefined)
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id", apiProvider: providerIdentifiers.anthropic }),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn().mockResolvedValue(undefined),
			// Another view switched the shared selection after this rename ran. A compensation that
			// moved the selection unconditionally would overwrite a choice it does not own.
			getCurrentProfileName: vi.fn(async () => "someone-elses-profile"),
			activateProfile,
		}
		provider.repointViewLocalStateAfterProfileRename = vi.fn().mockResolvedValue(undefined)
		provider.activateProviderProfile = vi.fn().mockRejectedValue(new Error("activation failed"))

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		expect(activateProfile).not.toHaveBeenCalled()
		// Skipping the selection does not skip the rest of the compensation: the old record is
		// restored and the record this rename authored under newName is still dropped.
		expect(provider.providerSettingsManager.saveConfig).toHaveBeenCalledWith(
			"old-profile",
			expect.objectContaining({ id: "profile-id" }),
		)
		expect(provider.providerSettingsManager.deleteConfig).toHaveBeenCalledWith("new-profile")
	})
	it("leaves another rename's record alone when its own compensation runs", async () => {
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			// The store answers newName with a different record than the one this rename
			// wrote: a rename in another webview (its own ProviderSettingsManager instance)
			// stored its own profile under the same name first.
			getProfile: vi.fn(async ({ name }: { name: string }) =>
				name === "new-profile"
					? { id: "other-rename-id", apiProvider: providerIdentifiers.anthropic }
					: { id: "profile-id", apiProvider: providerIdentifiers.anthropic },
			),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn().mockResolvedValue(undefined),
		}
		// Only the forward re-point fails; the compensation's reverse re-point has to succeed
		// for the guard under test to be reached at all.
		provider.repointViewLocalStateAfterProfileRename = vi.fn().mockRejectedValueOnce(new Error("repoint failed"))
		provider.activateProviderProfile = vi.fn().mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		// The compensation re-points the views it moved, but it must not delete a record it
		// never created: the id under newName is not this rename's id.
		expect(provider.repointViewLocalStateAfterProfileRename).toHaveBeenCalledWith("new-profile", "old-profile", {
			id: "profile-id",
			apiProvider: providerIdentifiers.anthropic,
		})
		expect(provider.providerSettingsManager.deleteConfig).not.toHaveBeenCalledWith("new-profile")
		expect(mockClineProvider.log).toHaveBeenCalledWith(
			expect.stringContaining("Rename compensation skipped for 'new-profile'"),
		)
		expect(mockClineProvider.log).toHaveBeenCalledWith(expect.stringContaining("Error rename api configuration"))
	})

	it("rolls the new profile back when the re-point fails", async () => {
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id", apiProvider: providerIdentifiers.anthropic }),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn().mockResolvedValue(undefined),
		}
		const repoint = vi.fn().mockRejectedValueOnce(new Error("repoint failed"))
		provider.repointViewLocalStateAfterProfileRename = repoint
		provider.activateProviderProfile = vi.fn().mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		// A failed re-point must abort before deleting the old name: deleting it
		// while views still pin it would dangle every affected view. The rename's
		// own durable write is rolled back instead - views back to the old name and
		// the new record removed - so a failed rename cannot leave a duplicate.
		expect(repoint).toHaveBeenCalledTimes(2)
		expect(repoint).toHaveBeenLastCalledWith("new-profile", "old-profile", {
			apiProvider: providerIdentifiers.anthropic,
			id: "profile-id",
		})
		expect(provider.providerSettingsManager.deleteConfig).not.toHaveBeenCalledWith("old-profile")
		expect(provider.providerSettingsManager.deleteConfig).toHaveBeenCalledWith("new-profile")
		expect(provider.activateProviderProfile).not.toHaveBeenCalled()
		expect(mockClineProvider.log).toHaveBeenCalledWith(expect.stringContaining("Error rename api configuration"))
	})

	it("restores the old pin and removes the new profile when the deletion fails", async () => {
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id", apiProvider: providerIdentifiers.anthropic }),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn(async (name: string) => {
				if (name === "old-profile") {
					throw new Error("delete failed")
				}
			}),
		}
		const repoint = vi.fn().mockResolvedValue(undefined)
		provider.repointViewLocalStateAfterProfileRename = repoint
		provider.activateProviderProfile = vi.fn().mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		// A half-finished rename must not leave views pinned to the new name while
		// both profiles exist: re-point them back and drop the new record.
		expect(repoint).toHaveBeenCalledWith("new-profile", "old-profile", {
			apiProvider: providerIdentifiers.anthropic,
			id: "profile-id",
		})
		expect(provider.providerSettingsManager.deleteConfig).toHaveBeenCalledWith("new-profile")
		expect(provider.activateProviderProfile).not.toHaveBeenCalled()
		expect(mockClineProvider.log).toHaveBeenCalledWith(expect.stringContaining("Error rename api configuration"))
	})

	it("re-points views with the stored record instead of the raw webview payload", async () => {
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValueOnce({ id: "profile-id" }).mockResolvedValueOnce({
				id: "profile-id",
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "stored-model",
			}),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn().mockResolvedValue(undefined),
		}
		const repoint = vi.fn().mockResolvedValue(undefined)
		provider.repointViewLocalStateAfterProfileRename = repoint
		provider.activateProviderProfile = vi.fn().mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		// saveConfig normalizes the record; the views and task handlers must receive
		// that stored copy, not the raw webview payload with its unvalidated fields.
		expect(repoint).toHaveBeenCalledWith("old-profile", "new-profile", {
			id: "profile-id",
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "stored-model",
		})
	})

	it("rejects a rename onto an existing profile without saving", async () => {
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(true),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id" }),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn().mockResolvedValue(undefined),
		}
		provider.repointViewLocalStateAfterProfileRename = vi.fn().mockResolvedValue(undefined)
		provider.activateProviderProfile = vi.fn().mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "Foo", newName: "foo" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		// The webview's name validation treats a case-only difference from the
		// current profile as the current profile, so a case-only collision would
		// otherwise overwrite the existing record - and the delete-failure rollback
		// would then delete a profile the rename never owned.
		expect(provider.providerSettingsManager.saveConfig).not.toHaveBeenCalled()
		expect(provider.providerSettingsManager.deleteConfig).not.toHaveBeenCalled()
		expect(mockClineProvider.log).toHaveBeenCalledWith(expect.stringContaining("Error rename api configuration"))
	})

	it("removes the new profile when the normalized read-back fails", async () => {
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi
				.fn()
				.mockResolvedValueOnce({ id: "profile-id", apiProvider: providerIdentifiers.anthropic })
				.mockRejectedValueOnce(new Error("read failed")),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn().mockResolvedValue(undefined),
		}
		const repoint = vi.fn().mockResolvedValue(undefined)
		provider.repointViewLocalStateAfterProfileRename = repoint
		provider.activateProviderProfile = vi.fn().mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		// The save landed but the normalized record is unreadable: the new record
		// is removed so the failed rename cannot leave both names resolving to the
		// same id, and no view is re-pointed onto an unverifiable record.
		expect(repoint).not.toHaveBeenCalled()
		expect(provider.providerSettingsManager.deleteConfig).toHaveBeenCalledWith("new-profile")
		expect(provider.activateProviderProfile).not.toHaveBeenCalled()
		expect(mockClineProvider.log).toHaveBeenCalledWith(expect.stringContaining("Error rename api configuration"))
	})

	it("restores the previously stored settings when the deletion fails", async () => {
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi
				.fn()
				.mockResolvedValueOnce({
					id: "profile-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "old-model",
				})
				.mockResolvedValueOnce({
					id: "profile-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "new-model",
				}),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn(async (name: string) => {
				if (name === "old-profile") {
					throw new Error("delete failed")
				}
			}),
		}
		const repoint = vi.fn().mockResolvedValue(undefined)
		provider.repointViewLocalStateAfterProfileRename = repoint
		provider.activateProviderProfile = vi.fn().mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiModelId: "new-model" },
		})

		// Views rolled back to oldName must serve what oldName actually stores: the
		// attempted settings were never persisted under the old name.
		expect(repoint).toHaveBeenLastCalledWith("new-profile", "old-profile", {
			apiProvider: providerIdentifiers.anthropic,
			id: "profile-id",
			apiModelId: "old-model",
		})
	})

	it("logs a failed rename compensation", async () => {
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id", apiProvider: providerIdentifiers.anthropic }),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn(async (name: string) => {
				if (name === "old-profile") {
					throw new Error("delete failed")
				}
			}),
		}
		const repoint = vi.fn(async (from: string) => {
			if (from === "new-profile") {
				throw new Error("compensation failed")
			}
		})
		provider.repointViewLocalStateAfterProfileRename = repoint
		provider.activateProviderProfile = vi.fn().mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		// When the compensation itself fails both names can remain stored; the log
		// must record that, not only the original deletion error.
		expect(mockClineProvider.log).toHaveBeenCalledWith(
			expect.stringContaining("Rename compensation failed after delete rejection"),
		)
		expect(mockClineProvider.log).toHaveBeenCalledWith(expect.stringContaining("Error rename api configuration"))
	})

	it("leaves a newer save under the new name alone when the rename compensates", async () => {
		// saveConfig keeps a profile's id, so a save that another view makes under newName after this
		// rename wrote it carries the same id and different settings. Compensation that only compared
		// ids would delete that newer save.
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi
				.fn()
				.mockResolvedValueOnce({
					id: "profile-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "old-model",
				})
				.mockResolvedValueOnce({
					id: "profile-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "new-model",
				})
				.mockResolvedValueOnce({
					id: "profile-id",
					apiProvider: providerIdentifiers.openai,
					apiModelId: "someone-elses-model",
				}),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn(async (name: string) => {
				if (name === "old-profile") {
					throw new Error("delete failed")
				}
			}),
		}
		provider.repointViewLocalStateAfterProfileRename = vi.fn().mockResolvedValue(undefined)
		provider.activateProviderProfile = vi.fn().mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiModelId: "new-model" },
		})

		// The deletion that triggered the compensation is still attempted, and the rollback re-point
		// still runs, but the record another view saved under newName survives the compensation.
		expect(provider.providerSettingsManager.deleteConfig).toHaveBeenCalledWith("old-profile")
		expect(provider.providerSettingsManager.deleteConfig).not.toHaveBeenCalledWith("new-profile")
		expect(mockClineProvider.log).toHaveBeenCalledWith(
			expect.stringContaining("no longer holds the settings this rename wrote"),
		)
		expect(mockClineProvider.log).toHaveBeenCalledWith(expect.stringContaining("Error rename api configuration"))
	})

	it("still removes the new profile when the stored settings are the ones the rename wrote", async () => {
		// The equality check must not become a blanket refusal: on the ordinary compensation path the
		// stored record is exactly what this rename wrote, so it is still removed.
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi
				.fn()
				.mockResolvedValueOnce({
					id: "profile-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "old-model",
				})
				.mockResolvedValueOnce({
					id: "profile-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "new-model",
				})
				.mockResolvedValueOnce({
					id: "profile-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "new-model",
				}),
			saveConfig: vi.fn().mockResolvedValue(undefined),
			deleteConfig: vi.fn(async (name: string) => {
				if (name === "old-profile") {
					throw new Error("delete failed")
				}
			}),
		}
		provider.repointViewLocalStateAfterProfileRename = vi.fn().mockResolvedValue(undefined)
		provider.activateProviderProfile = vi.fn().mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiModelId: "new-model" },
		})

		expect(provider.providerSettingsManager.deleteConfig).toHaveBeenCalledWith("old-profile")
		expect(provider.providerSettingsManager.deleteConfig).toHaveBeenCalledWith("new-profile")
		expect(mockClineProvider.log).not.toHaveBeenCalledWith(
			expect.stringContaining("no longer holds the settings this rename wrote"),
		)
	})

	it("leaves the rename in place when the drain cannot say whether the activation committed", async () => {
		const saveConfig = vi.fn().mockResolvedValue(undefined)
		const deleteConfig = vi.fn().mockResolvedValue(undefined)
		const repoint = vi.fn().mockResolvedValue(undefined)
		const activateProfile = vi.fn().mockResolvedValue(undefined)
		provider.providerSettingsManager = {
			hasConfig: vi.fn().mockResolvedValue(false),
			getProfile: vi.fn().mockResolvedValue({ id: "profile-id", apiProvider: providerIdentifiers.anthropic }),
			saveConfig,
			deleteConfig,
			getCurrentProfileName: vi.fn().mockResolvedValue("new-profile"),
			activateProfile,
		}
		provider.repointViewLocalStateAfterProfileRename = repoint
		// The rename committed, its re-activation was abandoned by its own mutation timeout, and
		// the drain that would say whether the abandoned writes landed fails as well - so nothing
		// here knows whether the shared selection still names the new name.
		provider.activateProviderProfile = vi.fn().mockRejectedValue(new Error("Provider profile mutation timed out"))
		provider.settleProviderProfileMutations = vi
			.fn()
			.mockRejectedValue(new Error("Provider profile mutation queue timed out"))
		// The durable store is parked on a name other than the renamed one, so a handler that
		// compensated anyway would be visible here: it would write the pre-rename record back and
		// drop the renamed one. The point of this row is that the handler cannot know that, because
		// the drain that reveals it failed.
		const selectionRead = vi.fn().mockReturnValue("old-profile")
		provider.context = { globalState: { get: selectionRead } }

		await webviewMessageHandler(mockClineProvider, {
			type: "renameApiConfiguration",
			values: { oldName: "old-profile", newName: "new-profile" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		// The cause reaches the log together with the decision, so an operator can see why no
		// rollback ran.
		expect(mockClineProvider.log).toHaveBeenCalledWith(
			expect.stringMatching(/Provider profile mutation queue timed out\); skipping compensation/),
		)
		// Not one compensation step ran, and the report below shows all of it at once: the decision
		// read is of the outcome the drain could not deliver, so it is not reached either, and with
		// it the four writes that follow - the pre-rename record written back, the re-point
		// reversed, the settings-manager selection moved back, the renamed record dropped. The name
		// every live view is following keeps resolving.
		expect({
			decisionReads: selectionRead.mock.calls.length,
			restoredRecord: saveConfig.mock.calls.some((call: unknown[]) => call[0] === "old-profile"),
			reversedRepoint: repoint.mock.calls.some((call: unknown[]) => call[0] === "new-profile"),
			selectionRepaired: activateProfile.mock.calls.some(
				(call: unknown[]) => JSON.stringify(call[0]) === JSON.stringify({ name: "old-profile" }),
			),
			renamedRecordDropped: deleteConfig.mock.calls.some((call: unknown[]) => call[0] === "new-profile"),
		}).toEqual({
			decisionReads: 0,
			restoredRecord: false,
			reversedRepoint: false,
			selectionRepaired: false,
			renamedRecordDropped: false,
		})
		// The failure still reaches the caller: this is a failed rename that the user is told
		// about, not a silent one.
		expect(mockClineProvider.log).toHaveBeenCalledWith(expect.stringContaining("Error rename api configuration"))
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringMatching(/rename/i))
	})
})

describe("webviewMessageHandler - kimiCodeSignIn", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.resetModules()
	})

	it("starts OAuth authorization and opens browser", async () => {
		const mockStartAuthorization = vi.fn().mockResolvedValue({
			userCode: "TEST-CODE",
			verificationUri: "https://auth.kimi.com/device",
			expiresAt: Date.now() + 600000,
		})
		const mockWaitForAuthorization = vi.fn().mockResolvedValue({
			type: "kimi-code",
			accessToken: "token",
			refreshToken: "refresh",
			expiresAt: Date.now() + 3600000,
		})

		vi.doMock("../../../integrations/kimi-code/oauth", () => ({
			kimiCodeOAuthManager: {
				startAuthorization: mockStartAuthorization,
				waitForAuthorization: mockWaitForAuthorization,
			},
		}))

		const mockOpenExternal = vi.fn().mockResolvedValue(true)
		;(vscode as any).env = { openExternal: mockOpenExternal }
		;(vscode as any).Uri = { parse: vi.fn((url: string) => url) }

		await webviewMessageHandler(mockClineProvider, { type: "kimiCodeSignIn" })

		expect(mockStartAuthorization).toHaveBeenCalled()
		expect(mockOpenExternal).toHaveBeenCalled()
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalled()
	})

	it("shows success message after successful authorization", async () => {
		const mockStartAuthorization = vi.fn().mockResolvedValue({
			userCode: "TEST-CODE",
			verificationUri: "https://auth.kimi.com/device",
			expiresAt: Date.now() + 600000,
		})
		const mockWaitForAuthorization = vi.fn().mockResolvedValue({
			type: "kimi-code",
			accessToken: "token",
			refreshToken: "refresh",
			expiresAt: Date.now() + 3600000,
		})

		vi.doMock("../../../integrations/kimi-code/oauth", () => ({
			kimiCodeOAuthManager: {
				startAuthorization: mockStartAuthorization,
				waitForAuthorization: mockWaitForAuthorization,
			},
		}))

		const mockOpenExternal = vi.fn().mockResolvedValue(true)
		;(vscode as any).env = { openExternal: mockOpenExternal }
		;(vscode as any).Uri = { parse: vi.fn((url: string) => url) }

		await webviewMessageHandler(mockClineProvider, { type: "kimiCodeSignIn" })
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(vscode.window.showInformationMessage).toHaveBeenCalledWith("Successfully signed in to Kimi Code")
	})

	it("handles authorization failure", async () => {
		const mockStartAuthorization = vi.fn().mockResolvedValue({
			userCode: "TEST-CODE",
			verificationUri: "https://auth.kimi.com/device",
			expiresAt: Date.now() + 600000,
		})
		const mockWaitForAuthorization = vi.fn().mockRejectedValue(new Error("Authorization cancelled"))

		vi.doMock("../../../integrations/kimi-code/oauth", () => ({
			kimiCodeOAuthManager: {
				startAuthorization: mockStartAuthorization,
				waitForAuthorization: mockWaitForAuthorization,
			},
		}))

		const mockOpenExternal = vi.fn().mockResolvedValue(true)
		;(vscode as any).env = { openExternal: mockOpenExternal }
		;(vscode as any).Uri = { parse: vi.fn((url: string) => url) }

		await webviewMessageHandler(mockClineProvider, { type: "kimiCodeSignIn" })
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(mockClineProvider.postStateToWebview).toHaveBeenCalled()
	})

	it("handles startAuthorization error", async () => {
		const mockStartAuthorization = vi.fn().mockRejectedValue(new Error("Network error"))

		vi.doMock("../../../integrations/kimi-code/oauth", () => ({
			kimiCodeOAuthManager: {
				startAuthorization: mockStartAuthorization,
			},
		}))

		await webviewMessageHandler(mockClineProvider, { type: "kimiCodeSignIn" })

		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Kimi Code sign in failed"))
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalled()
	})
})

describe("webviewMessageHandler - kimiCodeSignOut", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.resetModules()
	})

	it("clears credentials and shows success message", async () => {
		const mockClearCredentials = vi.fn().mockResolvedValue(undefined)

		vi.doMock("../../../integrations/kimi-code/oauth", () => ({
			kimiCodeOAuthManager: {
				clearCredentials: mockClearCredentials,
			},
		}))

		await webviewMessageHandler(mockClineProvider, { type: "kimiCodeSignOut" })

		expect(mockClearCredentials).toHaveBeenCalled()
		expect(vscode.window.showInformationMessage).toHaveBeenCalledWith("Signed out from Kimi Code")
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalled()
	})

	it("handles sign out error", async () => {
		const mockClearCredentials = vi.fn().mockRejectedValue(new Error("Clear failed"))

		vi.doMock("../../../integrations/kimi-code/oauth", () => ({
			kimiCodeOAuthManager: {
				clearCredentials: mockClearCredentials,
			},
		}))

		await webviewMessageHandler(mockClineProvider, { type: "kimiCodeSignOut" })

		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("Kimi Code sign out failed.")
	})
})

describe("webviewMessageHandler - telemetrySetting", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(vscode.env).isTelemetryEnabled = true
	})

	// Regression test: TelemetryService.updateTelemetryState must be gated on
	// vscode.env.isTelemetryEnabled in addition to the stored setting, matching
	// extension.ts's onDidChangeTelemetryEnabled listener. Without this AND, a user
	// clicking Accept in the webview could re-enable telemetry even while VS Code's
	// global telemetry toggle is off.
	it("does not enable telemetry when the user accepts but VS Code's global telemetry toggle is off", async () => {
		const { TelemetryService } = await import("@roo-code/telemetry")
		vi.mocked(TelemetryService.hasInstance).mockReturnValue(true)
		vi.mocked(vscode.env).isTelemetryEnabled = false
		vi.mocked(mockClineProvider.contextProxy.getValue).mockReturnValue(undefined)

		await webviewMessageHandler(mockClineProvider, { type: "telemetrySetting", text: "enabled" })

		expect(TelemetryService.instance.updateTelemetryState).toHaveBeenCalledWith(false)
	})

	it("enables telemetry when the user accepts and VS Code's global telemetry toggle is on", async () => {
		const { TelemetryService } = await import("@roo-code/telemetry")
		vi.mocked(TelemetryService.hasInstance).mockReturnValue(true)
		vi.mocked(vscode.env).isTelemetryEnabled = true
		vi.mocked(mockClineProvider.contextProxy.getValue).mockReturnValue(undefined)

		await webviewMessageHandler(mockClineProvider, { type: "telemetrySetting", text: "enabled" })

		expect(TelemetryService.instance.updateTelemetryState).toHaveBeenCalledWith(true)
	})

	it("keeps telemetry disabled when the user declines, regardless of VS Code's global toggle", async () => {
		const { TelemetryService } = await import("@roo-code/telemetry")
		vi.mocked(TelemetryService.hasInstance).mockReturnValue(true)
		vi.mocked(vscode.env).isTelemetryEnabled = true
		vi.mocked(mockClineProvider.contextProxy.getValue).mockReturnValue(undefined)

		await webviewMessageHandler(mockClineProvider, { type: "telemetrySetting", text: "disabled" })

		expect(TelemetryService.instance.updateTelemetryState).toHaveBeenCalledWith(false)
	})

	// Finding #12 regression: without serialization, two concurrent "telemetrySetting" messages
	// each capture their own isOptedIn in a closure and apply it to TelemetryService whenever
	// their own persistence write resolves -- with no ordering guarantee between the two
	// invocations. A slow first write racing a fast second write could let the *first*
	// message's (now-stale) intent win the live telemetry state, even though the *second*
	// message reflects the user's actual final choice.
	it("applies the most recently sent telemetrySetting last, even if an earlier message's write is slower", async () => {
		const { TelemetryService } = await import("@roo-code/telemetry")
		vi.mocked(TelemetryService.hasInstance).mockReturnValue(true)
		vi.mocked(vscode.env).isTelemetryEnabled = true

		// Track the "stored" setting so the second call's getGlobalState read reflects
		// whatever the first call has (or hasn't yet) written -- mirrors ContextProxy's real
		// synchronous stateCache update inside setValue.
		let storedSetting: string | undefined
		vi.mocked(mockClineProvider.contextProxy.getValue).mockImplementation(() => storedSetting)

		let resolveSlowWrite!: () => void
		const slowWrite = new Promise<void>((resolve) => {
			resolveSlowWrite = resolve
		})

		vi.mocked(mockClineProvider.contextProxy.setValue).mockImplementation(async (_key, value) => {
			if (value === "disabled") {
				// First message's write is slow -- resolves only after we explicitly release it
				// below, once the second (fast) message has already been sent.
				await slowWrite
			}
			storedSetting = value as string
		})

		// First message: turn telemetry off (slow write).
		const first = webviewMessageHandler(mockClineProvider, { type: "telemetrySetting", text: "disabled" })

		// Second message: turn telemetry back on (fast write), sent immediately after.
		const second = webviewMessageHandler(mockClineProvider, { type: "telemetrySetting", text: "enabled" })

		// Now let the first message's write proceed.
		resolveSlowWrite()

		await Promise.all([first, second])

		// The user's final, most-recently-sent choice was "enabled" -- the live telemetry
		// state must reflect that, not "disabled" from the stale, slower first message.
		const calls = vi.mocked(TelemetryService.instance.updateTelemetryState).mock.calls
		expect(calls.at(-1)).toEqual([true])
	})

	// The webviewDidLaunch tests below replace these mockClineProvider members with
	// per-test doubles. Snapshot the module-level originals at collection time and
	// restore them in the afterEach below so the launch stubs never leak into other
	// tests of this file.
	// Single structural cast: the class types these members as a method / a
	// readonly property, which cannot be re-assigned to swap in a per-test double.
	const launchSuiteSnapshot = (() => {
		const view = mockClineProvider as {
			getMcpHub: unknown
			providerSettingsManager: unknown
			getStateToPostToWebview: unknown
		}
		return {
			getMcpHub: view.getMcpHub,
			providerSettingsManager: view.providerSettingsManager,
			getStateToPostToWebview: view.getStateToPostToWebview,
		}
	})()

	// CodeRabbit follow-up on the finding #12 fix: webviewDidLaunch's telemetry init read state
	// via an async provider.getStateToPostToWebview().then(...) continuation, outside
	// telemetrySettingQueue -- so it could resolve after a concurrent "telemetrySetting" message
	// and clobber that message's queued (correct) update with a stale value. webviewDidLaunch now
	// reads getGlobalState synchronously and is routed through the same queue.
	it("does not let webviewDidLaunch's telemetry init race and clobber a concurrent telemetrySetting message", async () => {
		const { TelemetryService } = await import("@roo-code/telemetry")
		vi.mocked(TelemetryService.hasInstance).mockReturnValue(true)
		vi.mocked(vscode.env).isTelemetryEnabled = true

		// webviewDidLaunch starts out "unset" (disclosed opt-out default -- opted in). Scoped to
		// the "telemetrySetting" key specifically -- webviewDidLaunch also calls
		// updateGlobalState("customModes", ...) through the same contextProxy mock, which must
		// not clobber storedSetting.
		let storedSetting: string | undefined = "unset"
		vi.mocked(mockClineProvider.contextProxy.getValue).mockImplementation((key: string) =>
			key === "telemetrySetting" ? storedSetting : undefined,
		)
		vi.mocked(mockClineProvider.contextProxy.setValue).mockImplementation(async (key: string, value) => {
			if (key === "telemetrySetting") {
				storedSetting = value as string
			}
		})

		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([])
		const providerForLaunch = mockClineProvider as unknown as {
			getMcpHub: ReturnType<typeof vi.fn>
			providerSettingsManager: { listConfig: ReturnType<typeof vi.fn> }
			getStateToPostToWebview: ReturnType<typeof vi.fn>
		}
		providerForLaunch.getMcpHub = vi.fn().mockReturnValue(undefined)
		providerForLaunch.providerSettingsManager = {
			listConfig: vi.fn().mockResolvedValue(undefined),
		}

		// Deferred-promise handshake instead of setTimeout delays, so ordering is enforced
		// explicitly rather than by racing real clock delays. Signals when webviewDidLaunch has
		// taken its (pre-fix) state snapshot -- only fires under the *old* code path
		// (provider.getStateToPostToWebview().then(...)); the fix never calls it at all.
		let snapshotTaken!: () => void
		const snapshotTakenPromise = new Promise<void>((resolve) => {
			snapshotTaken = resolve
		})
		let releaseSnapshot!: () => void
		const snapshotReleased = new Promise<void>((resolve) => {
			releaseSnapshot = resolve
		})

		// Snapshots storedSetting at call time (mirroring the real ClineProvider building its
		// state object synchronously before any internal awaits), signals it was taken, then
		// waits until the test explicitly releases it -- by which point the concurrent
		// telemetrySetting write below has already landed, making the snapshot genuinely stale
		// once its .then() callback finally runs.
		providerForLaunch.getStateToPostToWebview = vi.fn().mockImplementation(async () => {
			const snapshot = storedSetting
			snapshotTaken()
			await snapshotReleased
			return { telemetrySetting: snapshot }
		})

		// webviewDidLaunch fires first (e.g. webview reload) -- its telemetry init is now queued
		// behind telemetrySettingQueue rather than resolving independently.
		const launch = webviewMessageHandler(mockClineProvider, { type: "webviewDidLaunch" })

		// Wait for webviewDidLaunch to either take its (pre-fix) snapshot, or flush a fixed
		// number of microtask turns as a same-tick fallback for the fixed code path (which never
		// triggers that signal) -- enough for its synchronous prefix (await getCustomModes(),
		// await updateGlobalState()) to run, without relying on a wall-clock timer.
		await Promise.race([
			snapshotTakenPromise,
			(async () => {
				for (let i = 0; i < 10; i++) {
					await Promise.resolve()
				}
			})(),
		])

		// A concurrent "telemetrySetting" message turns telemetry off, and is awaited to
		// completion -- including its own updateTelemetryState(false) call -- *before* the
		// deferred (pre-fix-only) snapshot below is released. Against the pre-fix code, this
		// proves the snapshot it captured earlier ("unset") is genuinely stale by the time its
		// .then() callback finally runs: the user's real, later choice already landed.
		const disable = webviewMessageHandler(mockClineProvider, { type: "telemetrySetting", text: "disabled" })
		await disable

		// Now release the deferred snapshot so a getStateToPostToWebview() call, if the old code
		// path is exercised, resolves (with its already-captured, now-stale value) only after
		// the disable write above has fully landed.
		const snapshotResolved = vi.mocked(providerForLaunch.getStateToPostToWebview).mock.results[0]?.value as
			Promise<unknown> | undefined
		releaseSnapshot()

		await Promise.all([launch, snapshotResolved])

		// webviewDidLaunch's telemetry init is fire-and-forget from the handler's own point of
		// view (the "webviewDidLaunch" case doesn't await it), so even awaiting
		// getStateToPostToWebview() directly isn't enough to observe its .then() callback --
		// flush one more microtask turn for that callback to run.
		await Promise.resolve()

		// The user's explicit "disabled" choice must be the final state -- webviewDidLaunch's
		// queued re-application of the (by-then-stale) "unset"/opted-in state must not run after
		// and override it.
		const calls = vi.mocked(TelemetryService.instance.updateTelemetryState).mock.calls
		expect(calls.at(-1)).toEqual([false])
	})

	// Review finding: webviewDidLaunch's queued telemetry update wasn't awaited by the
	// "webviewDidLaunch" case, so a thrown error inside it was only ever caught by a later,
	// unrelated queue link's leading .catch(() => undefined) -- silently swallowed rather than
	// logged. Now awaited with its own .catch that logs via provider.log.
	it("logs an error via provider.log if the queued telemetry init throws on launch", async () => {
		const { TelemetryService } = await import("@roo-code/telemetry")
		vi.mocked(TelemetryService.hasInstance).mockReturnValue(true)

		vi.mocked(mockClineProvider.contextProxy.getValue).mockImplementation((key: string) => {
			if (key === "telemetrySetting") {
				throw new Error("contextProxy read failed")
			}
			return undefined
		})
		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([])
		const providerForLaunch = mockClineProvider as unknown as {
			getMcpHub: ReturnType<typeof vi.fn>
			providerSettingsManager: { listConfig: ReturnType<typeof vi.fn> }
			getStateToPostToWebview: ReturnType<typeof vi.fn>
		}
		providerForLaunch.getMcpHub = vi.fn().mockReturnValue(undefined)
		providerForLaunch.providerSettingsManager = { listConfig: vi.fn().mockResolvedValue(undefined) }
		providerForLaunch.getStateToPostToWebview = vi.fn().mockResolvedValue({ telemetrySetting: "unset" })

		await webviewMessageHandler(mockClineProvider, { type: "webviewDidLaunch" })

		expect(mockClineProvider.log).toHaveBeenCalledWith(
			expect.stringContaining("Error initializing telemetry state on launch"),
		)
	})

	// CodeRabbit finding: webviewDidLaunch's queued telemetry update called
	// TelemetryService.instance directly, unlike the "telemetrySetting" case a few lines
	// below which checks hasInstance() first. If webviewDidLaunch fires before the service
	// is created (e.g. during activation), TelemetryService.instance throws -- and since
	// this whole chain isn't awaited by the "webviewDidLaunch" case, that throw becomes an
	// unhandled promise rejection instead of a no-op.
	it("does not throw or update telemetry state when webviewDidLaunch fires before TelemetryService exists", async () => {
		const { TelemetryService } = await import("@roo-code/telemetry")
		vi.mocked(TelemetryService.hasInstance).mockReturnValue(false)

		vi.mocked(mockClineProvider.contextProxy.getValue).mockReturnValue("unset")
		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([])
		const providerForLaunch = mockClineProvider as unknown as {
			getMcpHub: ReturnType<typeof vi.fn>
			providerSettingsManager: { listConfig: ReturnType<typeof vi.fn> }
			getStateToPostToWebview: ReturnType<typeof vi.fn>
		}
		providerForLaunch.getMcpHub = vi.fn().mockReturnValue(undefined)
		providerForLaunch.providerSettingsManager = { listConfig: vi.fn().mockResolvedValue(undefined) }
		providerForLaunch.getStateToPostToWebview = vi.fn().mockResolvedValue({ telemetrySetting: "unset" })

		await expect(webviewMessageHandler(mockClineProvider, { type: "webviewDidLaunch" })).resolves.not.toThrow()

		// The queued telemetry update is fire-and-forget from the handler's own point of
		// view -- flush a microtask turn so its .then() callback runs before asserting.
		await Promise.resolve()

		expect(TelemetryService.instance.updateTelemetryState).not.toHaveBeenCalled()
	})

	afterEach(() => {
		const view = mockClineProvider as {
			getMcpHub: unknown
			providerSettingsManager: unknown
			getStateToPostToWebview: unknown
		}
		view.getMcpHub = launchSuiteSnapshot.getMcpHub
		view.providerSettingsManager = launchSuiteSnapshot.providerSettingsManager
		view.getStateToPostToWebview = launchSuiteSnapshot.getStateToPostToWebview
	})
})

describe("webviewMessageHandler - experiments", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("persists dynamicThinkingEffort true merged with the saved experiments", async () => {
		vi.mocked(mockClineProvider.contextProxy.getValue).mockImplementation((key: string) =>
			key === "experiments" ? { preventFocusDisruption: true } : undefined,
		)

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { experiments: { dynamicThinkingEffort: true } },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("experiments", {
			preventFocusDisruption: true,
			dynamicThinkingEffort: true,
		})
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)
	})

	it("persists dynamicThinkingEffort false over a previously enabled value", async () => {
		vi.mocked(mockClineProvider.contextProxy.getValue).mockImplementation((key: string) =>
			key === "experiments" ? { dynamicThinkingEffort: true } : undefined,
		)

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { experiments: { dynamicThinkingEffort: false } },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("experiments", {
			dynamicThinkingEffort: false,
		})
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)
	})

	it("persists the experiment defaults when no experiments are saved yet", async () => {
		vi.mocked(mockClineProvider.contextProxy.getValue).mockReturnValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { experiments: {} },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("experiments", {
			...experimentDefault,
			dynamicThinkingEffort: false,
		})
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)
	})
})

describe("webviewMessageHandler - collapseCommandOutputByDefault", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it.each([true, false, undefined])(
		"persists the output collapse preference (%s) without changing terminal mode",
		async (value) => {
			await webviewMessageHandler(mockClineProvider, {
				type: "updateSettings",
				updatedSettings: { collapseCommandOutputByDefault: value },
			})
			expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith(
				"collapseCommandOutputByDefault",
				value,
			)
			expect(mockClineProvider.contextProxy.setValue).not.toHaveBeenCalledWith(
				"terminalShellIntegrationDisabled",
				expect.anything(),
			)
			expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)
		},
	)
})

describe("updateProfileModel", () => {
	let updateProfileModel: Mock<ClineProvider["updateProfileModel"]>

	beforeEach(() => {
		vi.clearAllMocks()
		updateProfileModel = vi.fn<ClineProvider["updateProfileModel"]>().mockResolvedValue(undefined)
		mockClineProvider.updateProfileModel = updateProfileModel
	})

	it("delegates a valid message to the provider", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateProfileModel",
			text: "my-profile",
			values: {
				expectedProvider: providerIdentifiers.openrouter,
				patch: { openRouterModelId: "a/b", reasoningEffort: null },
			},
		})

		expect(updateProfileModel).toHaveBeenCalledWith("my-profile", providerIdentifiers.openrouter, {
			openRouterModelId: "a/b",
			reasoningEffort: null,
		})
	})

	it.each([
		["missing profile name", { values: { expectedProvider: providerIdentifiers.openrouter, patch: {} } }],
		["missing expectedProvider", { text: "p", values: { patch: {} } }],
		["non-object patch", { text: "p", values: { expectedProvider: providerIdentifiers.openrouter, patch: "x" } }],
		["array patch", { text: "p", values: { expectedProvider: providerIdentifiers.openrouter, patch: [] } }],
		["missing values", { text: "p" }],
	])("ignores a malformed message: %s", async (_label, partial) => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateProfileModel",
			...partial,
		} as unknown as Parameters<typeof webviewMessageHandler>[1])

		expect(updateProfileModel).not.toHaveBeenCalled()
	})
})

describe("webviewMessageHandler - renameTaskWithId", () => {
	beforeEach(() => {
		vi.mocked(mockClineProvider.renameTaskWithId).mockClear()
	})

	it.each([
		["forwards taskId and text", { taskId: "task-1", text: "New name" }, [["task-1", "New name"]]],
		["forwards an empty title so the provider can clear it", { taskId: "task-1", text: "" }, [["task-1", ""]]],
		["skips the call when taskId is missing", { text: "New name" }, []],
	])("%s", async (_label, payload, expectedCalls) => {
		await webviewMessageHandler(mockClineProvider, { type: "renameTaskWithId", ...payload })

		expect(vi.mocked(mockClineProvider.renameTaskWithId).mock.calls).toEqual(expectedCalls)
	})
})

// The display settings are written like any other setting, but the webview is not trusted: a value that its own
// controls cannot produce (a hand-written message) is ignored before anything is done for it.
describe("updateSettings with the display settings", () => {
	const save = (updatedSettings: Record<string, unknown>) =>
		webviewMessageHandler(mockClineProvider, { type: "updateSettings", updatedSettings })

	beforeEach(() => {
		vi.clearAllMocks()
	})

	afterEach(() => {
		vi.mocked(mockClineProvider.contextProxy.setValue).mockReset().mockResolvedValue(undefined)
	})

	it.each([
		["timeFormat", "auto"],
		["timeFormat", "12h"],
		["timeFormat", "24h"],
		["dateFormat", "auto"],
		["dateFormat", "mdy"],
		["dateFormat", "dmy"],
		["dateFormat", "ymd"],
		["showRelativeTimes", true],
		["showRelativeTimes", false],
		["timeFormat", undefined],
		["showRelativeTimes", undefined],
	])("persists %s = %j as it is", async (key, value) => {
		await save({ [key]: value })

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith(key, value)
		expect(mockClineProvider.log).not.toHaveBeenCalled()
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)
	})

	it.each([["de"], ["ja"], ["zh-TW"]])("applies and stores the display language %s", async (language) => {
		await save({ language })

		expect(changeLanguage).toHaveBeenCalledWith(language)
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("language", language)
	})

	it.each([[undefined], [null]])("uses the default language for %s", async (language) => {
		await save({ language })

		expect(changeLanguage).toHaveBeenCalledWith("en")
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("language", "en")
	})

	it.each([
		["timeFormat", "13h"],
		["timeFormat", 24],
		["dateFormat", "dd/mm"],
		["showRelativeTimes", "yes"],
		["language", "xx-not-a-language"],
		["language", 42],
		["language", ""],
	])("ignores %s = %j, and says so in the log", async (key, value) => {
		await save({ [key]: value })

		expect(mockClineProvider.contextProxy.setValue).not.toHaveBeenCalledWith(key, expect.anything())
		expect(changeLanguage).not.toHaveBeenCalled()
		expect(mockClineProvider.log).toHaveBeenCalledWith(`[updateSettings] Ignored an invalid value for ${key}`)
	})

	it("still saves the other settings sent with an invalid display value, and refreshes the webview", async () => {
		await save({ timeFormat: "13h", dateFormat: "ymd", soundEnabled: true })

		expect(mockClineProvider.contextProxy.setValue).not.toHaveBeenCalledWith("timeFormat", expect.anything())
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("dateFormat", "ymd")
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("soundEnabled", true)
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)
	})

	it("is not a transaction: if a write fails, the earlier ones stay, the later ones are not written, and the error is thrown", async () => {
		const failure = new Error("storage unavailable")
		vi.mocked(mockClineProvider.contextProxy.setValue).mockImplementation(async (key) => {
			if (key === "dateFormat") throw failure
		})

		await expect(save({ timeFormat: "24h", dateFormat: "ymd", showRelativeTimes: false })).rejects.toBe(failure)

		const written = vi.mocked(mockClineProvider.contextProxy.setValue).mock.calls.map(([key]) => key)
		expect(written).toEqual(["timeFormat", "dateFormat"])
		// The webview is refreshed even so, to show what is really stored.
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(1)
	})

	describe("the save result", () => {
		const saveWithId = (updatedSettings: Record<string, unknown>, requestId?: string) =>
			webviewMessageHandler(mockClineProvider, { type: "updateSettings", requestId, updatedSettings })
		const saveAs = (updatedSettings: Record<string, unknown>) => saveWithId(updatedSettings, "save-1")

		const results = () =>
			vi
				.mocked(mockClineProvider.postMessageToWebview)
				.mock.calls.map(([message]) => message)
				.filter((message) => message.type === "settingsSaveResult")

		it("reports a stored save, after the state was refreshed", async () => {
			await saveAs({ timeFormat: "24h" })

			expect(results()).toEqual([{ type: "settingsSaveResult", requestId: "save-1", success: true }])
			const [refreshOrder] = vi.mocked(mockClineProvider.postStateToWebview).mock.invocationCallOrder
			const [resultOrder] = vi.mocked(mockClineProvider.postMessageToWebview).mock.invocationCallOrder
			expect(refreshOrder).toBeLessThan(resultOrder)
		})

		it.each([
			["an Error", new Error("storage unavailable"), "storage unavailable"],
			["something that is not an Error", "disk full", "disk full"],
		])("reports a failed save with the reason, for %s, and still throws it", async (_name, failure, reason) => {
			vi.mocked(mockClineProvider.contextProxy.setValue).mockRejectedValue(failure)

			await expect(saveAs({ dateFormat: "ymd" })).rejects.toBe(failure)

			expect(results()).toEqual([
				{ type: "settingsSaveResult", requestId: "save-1", success: false, error: reason },
			])
		})

		it("does nothing, and reports nothing, for a message that carries no settings", async () => {
			await webviewMessageHandler(mockClineProvider, { type: "updateSettings", requestId: "save-1" })

			expect(mockClineProvider.contextProxy.setValue).not.toHaveBeenCalled()
			expect(mockClineProvider.postStateToWebview).not.toHaveBeenCalled()
			expect(results()).toEqual([])
		})

		it("sends no result for a save that has no request id", async () => {
			await saveWithId({ timeFormat: "24h" })

			expect(results()).toEqual([])
		})

		it("still reports a stored save when refreshing the state fails", async () => {
			vi.mocked(mockClineProvider.postStateToWebview).mockRejectedValueOnce(new Error("webview gone"))

			await saveAs({ timeFormat: "24h" })

			expect(results()).toEqual([{ type: "settingsSaveResult", requestId: "save-1", success: true }])
			expect(mockClineProvider.log).toHaveBeenCalledWith(
				"[updateSettings] Could not refresh the webview state: webview gone",
			)
		})

		it("reports a failed save when refreshing the state fails too", async () => {
			vi.mocked(mockClineProvider.contextProxy.setValue).mockRejectedValue(new Error("no"))
			vi.mocked(mockClineProvider.postStateToWebview).mockRejectedValueOnce("webview gone")

			await expect(saveAs({ timeFormat: "24h" })).rejects.toThrow("no")

			expect(results()).toEqual([
				{ type: "settingsSaveResult", requestId: "save-1", success: false, error: "no" },
			])
			expect(mockClineProvider.log).toHaveBeenCalledWith(
				"[updateSettings] Could not refresh the webview state: webview gone",
			)
		})
	})

	it("completes a partial save when the same values are saved again", async () => {
		let failOnce = true
		vi.mocked(mockClineProvider.contextProxy.setValue).mockImplementation(async (key) => {
			if (key === "dateFormat" && failOnce) {
				failOnce = false
				throw new Error("storage unavailable")
			}
		})
		const values = { timeFormat: "24h", dateFormat: "ymd", showRelativeTimes: false }

		await expect(save(values)).rejects.toThrow("storage unavailable")
		vi.mocked(mockClineProvider.contextProxy.setValue).mockClear()
		await save(values)

		const written = vi.mocked(mockClineProvider.contextProxy.setValue).mock.calls.map(([key]) => key)
		expect(written).toEqual(["timeFormat", "dateFormat", "showRelativeTimes"])
		expect(mockClineProvider.postStateToWebview).toHaveBeenCalledTimes(2) // once for the failed save, once for this one
	})

	it("does not take a key that only exists on every object for a display setting", async () => {
		await save({ constructor: "x", toString: "y" })

		expect(mockClineProvider.log).not.toHaveBeenCalled()
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("constructor", "x")
	})
})
