import { WebviewFocusTracker } from "../WebviewFocusTracker"
// npx vitest core/webview/__tests__/ClineProvider.sticky-mode.spec.ts

import * as vscode from "vscode"
import { makeCompositeDisposable } from "../../../test-utils/vscode"
import { TelemetryService } from "@roo-code/telemetry"
import { ClineProvider } from "../ClineProvider"
import { ContextProxy } from "../../config/ContextProxy"
import { Task } from "../../task/Task"
import { RooCodeEventName, type HistoryItem } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

vi.mock("vscode", () => ({
	ExtensionContext: vi.fn(),
	OutputChannel: vi.fn(),
	WebviewView: vi.fn(),
	Disposable: { from: (...subscriptions: vscode.Disposable[]) => makeCompositeDisposable(...subscriptions) },
	Uri: {
		joinPath: vi.fn(),
		file: vi.fn(),
	},
	CodeActionKind: {
		QuickFix: { value: "quickfix" },
		RefactorRewrite: { value: "refactor.rewrite" },
	},
	commands: {
		executeCommand: vi.fn().mockResolvedValue(undefined),
	},
	window: {
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
		showErrorMessage: vi.fn(),
		onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
	},
	workspace: {
		getConfiguration: vi.fn().mockReturnValue({
			get: vi.fn().mockReturnValue([]),
			update: vi.fn(),
		}),
		onDidChangeConfiguration: vi.fn().mockImplementation(() => {
			return {
				dispose: vi.fn(),
			}
		}),
		onDidSaveTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		onDidChangeTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		onDidOpenTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		onDidCloseTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
	},
	env: {
		uriScheme: "vscode",
		language: "en",
		appName: "Visual Studio Code",
	},
	ExtensionMode: {
		Production: 1,
		Development: 2,
		Test: 3,
	},
	version: "1.85.0",
}))

// Create a counter for unique task IDs.
let taskIdCounter = 0

vi.mock("../../task/Task", () => ({
	Task: vi.fn().mockImplementation(function (options) {
		return {
			taskId: options.taskId || `test-task-id-${++taskIdCounter}`,
			saveClineMessages: vi.fn(),
			clineMessages: [],
			apiConversationHistory: [],
			overwriteClineMessages: vi.fn(),
			overwriteApiConversationHistory: vi.fn(),
			abortTask: vi.fn(),
			handleWebviewAskResponse: vi.fn(),
			getTaskNumber: vi.fn().mockReturnValue(0),
			setTaskNumber: vi.fn(),
			setParentTask: vi.fn(),
			setRootTask: vi.fn(),
			emit: vi.fn(),
			parentTask: options.parentTask,
			updateApiConfiguration: vi.fn(),
		}
	}),
}))

vi.mock("../../prompts/sections/custom-instructions")

vi.mock("../../../utils/safeWriteJson")

vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn().mockReturnValue({
		getModel: vi.fn().mockReturnValue({
			id: "claude-3-sonnet",
		}),
	}),
}))

vi.mock("../../../integrations/workspace/WorkspaceTracker", () => ({
	default: vi.fn().mockImplementation(function () {
		return {
			initializeFilePaths: vi.fn(),
			dispose: vi.fn(),
		}
	}),
}))

vi.mock("../../diff/strategies/multi-search-replace", () => ({
	MultiSearchReplaceDiffStrategy: vi.fn().mockImplementation(function () {
		return {
			getName: () => "test-strategy",
			applyDiff: vi.fn(),
		}
	}),
}))

vi.mock("@roo-code/cloud", () => ({
	CloudService: {
		hasInstance: vi.fn().mockReturnValue(true),
		get instance() {
			return {
				isAuthenticated: vi.fn().mockReturnValue(false),
			}
		},
	},
	getRooCodeApiUrl: vi.fn().mockReturnValue("https://app.roocode.com"),
}))

vi.mock("../../../shared/modes", () => ({
	modes: [
		{
			slug: "code",
			name: "Code Mode",
			roleDefinition: "You are a code assistant",
			groups: ["read", "edit"],
		},
		{
			slug: "architect",
			name: "Architect Mode",
			roleDefinition: "You are an architect",
			groups: ["read", "edit"],
		},
	],
	getModeBySlug: vi.fn().mockReturnValue({
		slug: "code",
		name: "Code Mode",
		roleDefinition: "You are a code assistant",
		groups: ["read", "edit"],
	}),
	defaultModeSlug: "code",
}))

vi.mock("../../prompts/system", () => ({
	SYSTEM_PROMPT: vi.fn().mockResolvedValue("mocked system prompt"),
	codeMode: "code",
}))

vi.mock("../../../api/providers/fetchers/modelCache", () => ({
	getModels: vi.fn().mockResolvedValue({}),
	flushModels: vi.fn(),
	getModelsFromCache: vi.fn().mockReturnValue(undefined),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockResolvedValue("Mock file content"),
}))

vi.mock("p-wait-for", () => ({
	default: vi.fn().mockImplementation(async () => Promise.resolve()),
}))

vi.mock("fs/promises", () => ({
	mkdir: vi.fn().mockResolvedValue(undefined),
	writeFile: vi.fn().mockResolvedValue(undefined),
	readFile: vi.fn().mockResolvedValue(""),
	readdir: vi.fn().mockResolvedValue([]),
	unlink: vi.fn().mockResolvedValue(undefined),
	rmdir: vi.fn().mockResolvedValue(undefined),
	access: vi.fn().mockResolvedValue(undefined),
	rm: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../../utils/storage", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../utils/storage")>()
	return {
		...actual,
		getStorageBasePath: vi.fn().mockImplementation((defaultPath: string) => {
			return defaultPath
		}),
		getSettingsDirectoryPath: vi.fn().mockResolvedValue("/test/settings/path"),
		getTaskDirectoryPath: vi.fn().mockResolvedValue("/test/task/path"),
	}
})

vi.mock("@roo-code/telemetry", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@roo-code/telemetry")>()
	return {
		// Keep the real hashDistinctId: getStateToPostToWebview hashes the machine ID
		// before posting it to the webview (issue #830).
		...actual,
		TelemetryService: {
			hasInstance: vi.fn().mockReturnValue(true),
			createInstance: vi.fn(),
			get instance() {
				return {
					trackEvent: vi.fn(),
					trackError: vi.fn(),
					setProvider: vi.fn(),
					captureModeSwitch: vi.fn(),
				}
			},
		},
	}
})

describe("ClineProvider - Sticky Mode", () => {
	let provider: ClineProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockWebviewView: vscode.WebviewView
	let mockPostMessage: any

	async function seedTaskHistory(items: HistoryItem[]) {
		for (const item of items) {
			await provider.taskHistoryStore.upsert(item)
		}
	}

	beforeEach(async () => {
		vi.clearAllMocks()

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		const globalState: Record<string, string | undefined> = {
			mode: "code",
			currentApiConfigName: "test-config",
		}

		const secrets: Record<string, string | undefined> = {}

		mockContext = {
			extensionPath: "/test/path",
			extensionUri: { fsPath: "/test/path" } as vscode.Uri,
			globalState: {
				get: vi.fn().mockImplementation((key: string) => {
					return globalState[key]
				}),
				update: vi.fn().mockImplementation((key: string, value: string | undefined) => {
					globalState[key] = value
					return Promise.resolve()
				}),
				keys: vi.fn().mockImplementation(() => {
					return Object.keys(globalState)
				}),
			},
			secrets: {
				get: vi.fn().mockImplementation((key: string) => {
					return secrets[key]
				}),
				store: vi.fn().mockImplementation((key: string, value: string | undefined) => {
					secrets[key] = value
					return Promise.resolve()
				}),
				delete: vi.fn().mockImplementation((key: string) => {
					delete secrets[key]
					return Promise.resolve()
				}),
			},
			workspaceState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			subscriptions: [],
			extension: {
				packageJSON: { version: "1.0.0" },
			},
			globalStorageUri: {
				fsPath: "/test/storage/path",
			},
		} as unknown as vscode.ExtensionContext

		mockOutputChannel = {
			appendLine: vi.fn(),
			clear: vi.fn(),
			dispose: vi.fn(),
		} as unknown as vscode.OutputChannel

		mockPostMessage = vi.fn()

		mockWebviewView = {
			webview: {
				postMessage: mockPostMessage,
				html: "",
				options: {},
				onDidReceiveMessage: vi.fn(),
				asWebviewUri: vi.fn(),
				cspSource: "vscode-webview://test-csp-source",
			},
			visible: true,
			onDidDispose: vi.fn().mockImplementation(() => {
				return { dispose: vi.fn() }
			}),
			onDidChangeVisibility: vi.fn().mockImplementation(() => {
				return { dispose: vi.fn() }
			}),
		} as unknown as vscode.WebviewView

		provider = new ClineProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockContext),
			new WebviewFocusTracker(),
		)

		// Wait for the async TaskHistoryStore initialization to complete
		await new Promise((resolve) => setTimeout(resolve, 10))

		// Mock getMcpHub method
		provider.getMcpHub = vi.fn().mockReturnValue({
			listTools: vi.fn().mockResolvedValue([]),
			callTool: vi.fn().mockResolvedValue({ content: [] }),
			listResources: vi.fn().mockResolvedValue([]),
			readResource: vi.fn().mockResolvedValue({ contents: [] }),
			getAllServers: vi.fn().mockReturnValue([]),
		})
	})

	describe("handleModeSwitch", () => {
		beforeEach(async () => {
			await provider.resolveWebviewView(mockWebviewView)
		})

		it("checks again when its turn comes, and changes nothing when refused", async () => {
			await provider.addClineToStack(
				new Task({ provider, apiConfiguration: { apiProvider: providerIdentifiers.openrouter } }),
			)
			const setValue = vi.spyOn(provider.contextProxy, "setValue")
			let release!: () => void
			const earlier = provider["enqueueProviderProfileMutation"](
				() => new Promise<void>((resolve) => (release = resolve)),
			)
			const beforeApply = vi.fn(() => {
				throw new Error("the session ended")
			})
			const change = provider.handleModeSwitch("architect", undefined, {
				expectedCurrentTaskId: null,
				beforeApply,
			})
			const refused = expect(change).rejects.toThrow("the session ended")
			await vi.waitFor(() => expect(release).toBeDefined())
			expect(beforeApply).not.toHaveBeenCalled()
			release()
			await earlier
			await refused

			expect(setValue).not.toHaveBeenCalled()
		})

		it("changes nothing when the task that asked for it ended while it waited", async () => {
			const setValue = vi.spyOn(provider.contextProxy, "setValue")
			let release!: () => void
			const earlier = provider["enqueueProviderProfileMutation"](
				() => new Promise<void>((resolve) => (release = resolve)),
			)
			let hasEnded = false
			const guard = { expectedCurrentTaskId: null, ended: () => hasEnded }
			const change = provider.handleModeSwitch("architect", null, guard)
			await vi.waitFor(() => expect(release).toBeDefined())
			hasEnded = true
			release()
			await earlier
			await change
			expect(setValue).not.toHaveBeenCalled()

			hasEnded = false
			await provider.handleModeSwitch("architect", null, guard)
			expect(setValue).toHaveBeenCalledWith("mode", "architect")
		})

		it.each(["../../elsewhere", "a/b", "a\\b", "unknown"])(
			"refuses a switch from outside the chat to %j, which is no mode",
			async (mode) => {
				const modes = await vi.importActual<typeof import("../../../shared/modes")>("../../../shared/modes")
				const { getModeBySlug } = await import("../../../shared/modes")
				vi.mocked(getModeBySlug).mockImplementationOnce(modes.getModeBySlug)
				const beforeApply = vi.fn()
				const setValue = vi.spyOn(provider.contextProxy, "setValue")
				const change = provider.handleModeSwitch(mode, undefined, { expectedCurrentTaskId: null, beforeApply })
				await expect(change).rejects.toThrow("There is no mode")
				expect(beforeApply).not.toHaveBeenCalled()
				expect(setValue).not.toHaveBeenCalled()
			},
		)

		it("keeps the profile when the lock that spared it from the policy check is lifted during the switch", async () => {
			provider["initialModeConfigIds"] = Promise.resolve({ architect: "p" })
			let locked = true
			vi.spyOn(mockContext.workspaceState, "get").mockImplementation((key) =>
				key === "lockApiConfigAcrossModes" ? locked : undefined,
			)
			const saved = { id: "p", name: "blocked", apiProvider: providerIdentifiers.openrouter }
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([saved])
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue(saved)
			const activateProfile = vi
				.spyOn(provider.providerSettingsManager, "activateProfile")
				.mockResolvedValue(saved)
			await provider.handleModeSwitch("architect", undefined, {
				expectedCurrentTaskId: null,
				beforeApply: () => void (locked = false),
			})
			expect(locked).toBe(false)
			expect(activateProfile).not.toHaveBeenCalled()
		})

		it("switches the mode but keeps the profile when the mode's own is edited to a blocked one after the policy check", async () => {
			provider["initialModeConfigIds"] = Promise.resolve({ architect: "p" })
			const allowed = { id: "p", name: "edited", apiProvider: providerIdentifiers.anthropic }
			const blocked = { ...allowed, apiProvider: providerIdentifiers.openrouter }
			const task = new Task({ provider, apiConfiguration: { apiProvider: providerIdentifiers.anthropic } })
			await provider.addClineToStack(task)
			// Only the fields that the mode switch and its refresh read, out of the whole extension state.
			vi.spyOn(provider, "getState").mockResolvedValue({
				mode: "code",
				apiConfiguration: {},
				organizationAllowList: {
					allowAll: false,
					providers: { [providerIdentifiers.anthropic]: { allowAll: true } },
				},
			} as unknown as Awaited<ReturnType<ClineProvider["getState"]>>)
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([allowed])
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue(allowed)
			const activateProfile = vi
				.spyOn(provider.providerSettingsManager, "activateProfile")
				.mockResolvedValue(blocked)
			const setProviderSettings = vi.spyOn(provider.contextProxy, "setProviderSettings")
			await provider.handleModeSwitch("architect", undefined, {
				expectedCurrentTaskId: task.taskId,
				beforeApply: () => {},
			})
			expect(activateProfile).toHaveBeenCalled()
			expect(setProviderSettings).not.toHaveBeenCalled()
			expect(provider.contextProxy.getValue("mode")).toBe("architect")
			expect(task["_taskMode"]).toBe("architect")
		})

		it.each([
			{ profile: "is on another provider", checked: "openrouter", loaded: "openrouter", activates: false },
			{
				profile: "moves to another provider meanwhile",
				checked: "zooGateway",
				loaded: "openrouter",
				activates: true,
			},
			{ profile: "loses its provider meanwhile", checked: "zooGateway", loaded: undefined, activates: true },
			{ profile: "is on that provider", checked: "zooGateway", loaded: "zooGateway", activates: true },
		] as const)(
			"limited to one provider, switches the mode when its profile $profile",
			async ({ checked, loaded, activates }) => {
				provider["initialModeConfigIds"] = Promise.resolve({ architect: "p" })
				const profile = (key?: "openrouter" | "zooGateway") => ({
					id: "p",
					name: "own",
					apiProvider: key && providerIdentifiers[key],
				})
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([profile(checked)])
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue(profile(checked))
				const activateProfile = vi
					.spyOn(provider.providerSettingsManager, "activateProfile")
					.mockResolvedValue(profile(loaded))
				const setProviderSettings = vi.spyOn(provider.contextProxy, "setProviderSettings")
				await provider.handleModeSwitch("architect", undefined, {
					expectedCurrentTaskId: null,
					beforeApply: () => {},
					onlyProvider: providerIdentifiers.zooGateway,
				})
				expect(provider.contextProxy.getValue("mode")).toBe("architect")
				expect(activateProfile.mock.calls.length > 0).toBe(activates)
				expect(setProviderSettings).toHaveBeenCalledTimes(loaded === "zooGateway" ? 1 : 0)
			},
		)

		it("limited to one provider and to the IDE's mode, leaves the open task's own mode alone", async () => {
			const task = new Task({ provider, apiConfiguration: { apiProvider: providerIdentifiers.zooGateway } })
			await provider.addClineToStack(task)
			const own = { id: "p", name: "own", apiProvider: providerIdentifiers.openrouter }
			provider["initialModeConfigIds"] = Promise.resolve({ architect: "p" })
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([own])
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue(own)
			const activateProfile = vi.spyOn(provider.providerSettingsManager, "activateProfile")
			const modeBefore = task["_taskMode"]

			await provider.handleModeSwitch("architect", null, {
				expectedCurrentTaskId: task.taskId,
				onlyProvider: providerIdentifiers.zooGateway,
			})

			expect(provider.contextProxy.getValue("mode")).toBe("architect")
			expect(activateProfile).not.toHaveBeenCalled()
			expect(modeBefore).not.toBe("architect")
			expect(task["_taskMode"]).toBe(modeBefore)
		})

		it.each([
			["the mode is being saved, and undoes the switch", "updateTaskHistory", undefined],
			["the mode is being saved, without bringing back the deleted task", "delete", undefined],
			["the mode's profile is being read, with the switch done", "activateProfile", "architect"],
		] as const)("leaves the IDE to a task that the user opens while %s", async (_when, step, mode) => {
			const options = { provider, apiConfiguration: { apiProvider: providerIdentifiers.openrouter } }
			const [before, opened] = [new Task(options), new Task({ ...options, taskId: "opened" })]
			await provider.addClineToStack(before)
			await seedTaskHistory([
				{
					id: before.taskId,
					ts: 1,
					task: "Task",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
					mode: "ask",
				},
			])
			const own = { id: "p", name: "own", apiProvider: providerIdentifiers.openrouter }
			provider["initialModeConfigIds"] = Promise.resolve({ architect: "p" })
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([own])
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue(own)
			await provider.contextProxy.setValue("currentApiConfigName", "in use")
			const openTask = () => void vi.spyOn(provider, "getCurrentTask").mockReturnValue(opened)
			let storedActive = "in use"
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockImplementation(async (args) => {
				storedActive = "name" in args ? args.name : own.name
				if (step === "activateProfile") openTask()
				return own
			})
			if (step !== "activateProfile") {
				const upsert = provider.taskHistoryStore.upsert.bind(provider.taskHistoryStore)
				vi.spyOn(provider.taskHistoryStore, "upsert").mockImplementationOnce(async (item) => {
					const saved = await upsert(item)
					expect(provider.taskHistoryStore.get(before.taskId)?.mode).toBe("architect")
					if (step === "delete") await provider.taskHistoryStore.delete(before.taskId)
					else await upsert({ ...item, tokensOut: 7 })
					openTask()
					return saved
				})
			}
			const setProviderSettings = vi.spyOn(provider.contextProxy, "setProviderSettings")

			const change = provider.handleModeSwitch("architect", undefined, {
				expectedCurrentTaskId: before.taskId,
				beforeApply: () => {},
			})
			if (mode) await change
			else await expect(change).rejects.toThrow("Another task was opened")

			const stored = provider.taskHistoryStore.get(before.taskId)
			if (step === "delete") expect(stored).toBeUndefined()
			else expect(stored).toMatchObject({ mode: mode ?? "ask", tokensOut: mode ? 0 : 7 })
			expect(before["_taskMode"]).toBe(mode)
			expect(provider.contextProxy.getValue("mode")).toBe(mode)
			expect(setProviderSettings).not.toHaveBeenCalled()
			expect(storedActive).toBe("in use")
			expect(opened["_taskMode"]).not.toBe("architect")
			// Listeners hear of a mode only once the switch can no longer be undone.
			const announced = [RooCodeEventName.TaskModeSwitched, before.taskId, "architect"]
			if (mode) expect(before.emit).toHaveBeenCalledWith(...announced)
			else expect(before.emit).not.toHaveBeenCalledWith(...announced)
		})

		it("keeps a mode the user picked for the task while a switch of it is refused", async () => {
			const options = { provider, apiConfiguration: { apiProvider: providerIdentifiers.openrouter } }
			const [before, opened] = [new Task(options), new Task({ ...options, taskId: "opened" })]
			await provider.addClineToStack(before)
			const usage = { number: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 }
			await seedTaskHistory([{ id: before.taskId, ts: 1, task: "Task", ...usage, mode: "ask" }])
			const upsert = provider.taskHistoryStore.upsert.bind(provider.taskHistoryStore)
			vi.spyOn(provider.taskHistoryStore, "upsert").mockImplementationOnce(async (item) => {
				const saved = await upsert(item)
				await upsert({ ...item, mode: "debug" })
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(opened)
				return saved
			})

			await expect(
				provider.handleModeSwitch("architect", undefined, { expectedCurrentTaskId: before.taskId }),
			).rejects.toThrow("Another task was opened")
			expect(provider.taskHistoryStore.get(before.taskId)?.mode).toBe("debug")
		})

		it.each([
			{ later: undefined, stored: "ask" },
			{ later: "debug", stored: "debug" },
			{ later: "architect", stored: "architect" },
			{ later: "debug", stored: "ask", fails: "before" },
			{ later: "debug", stored: "ask", fails: "after" },
			{ later: "architect", stored: "ask", fails: "after" },
		])(
			"a switch that timed out while it was saved leaves $stored when the later one is $later (fails: $fails)",
			async ({ later, stored, fails }) => {
				const options = { provider, apiConfiguration: { apiProvider: providerIdentifiers.openrouter } }
				const task = new Task(options)
				await provider.addClineToStack(task)
				const usage = { number: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 }
				await seedTaskHistory([{ id: task.taskId, ts: 1, task: "Task", ...usage, mode: "ask" }])
				const save = provider.updateTaskHistory.bind(provider)
				let finishSave!: () => void
				const slow = new Promise<void>((resolve) => (finishSave = resolve))
				let reachedSave!: () => void
				const saving = new Promise<void>((resolve) => (reachedSave = resolve))
				vi.spyOn(provider, "updateTaskHistory").mockImplementationOnce(async (item) => {
					const saved = await save(item)
					reachedSave()
					await slow
					return saved
				})
				const guard = { expectedCurrentTaskId: task.taskId, beforeApply: () => {} }
				const announced: unknown[][] = vi.mocked(task.emit).mock.calls
				const modes = () =>
					announced.filter(([event]) => event === RooCodeEventName.TaskModeSwitched).map((c) => c[2])

				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
				try {
					const refused = expect(provider.handleModeSwitch("architect", undefined, guard)).rejects.toThrow(
						"timed out",
					)
					await saving
					await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
					await refused
				} finally {
					vi.useRealTimers()
				}
				await provider.handleModeSwitch("code", new Task({ ...options, taskId: "other" }))
				const finishRefused = async () => {
					finishSave()
					await vi.waitFor(() =>
						expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
							expect.stringContaining("mutation errored after cancellation"),
						),
					)
				}
				if (fails && later) {
					let failSave!: (error: Error) => void
					const laterSave = new Promise<never>((_resolve, reject) => (failSave = reject))
					const saves = vi.mocked(provider.updateTaskHistory).mockReturnValueOnce(laterSave).mock.calls
					const savesBefore = saves.length
					const failed = expect(provider.handleModeSwitch(later, undefined, guard)).rejects.toThrow(
						"disk full",
					)
					await vi.waitFor(() => expect(saves.length).toBe(savesBefore + 1))
					if (fails === "after") await finishRefused()
					expect(provider.taskHistoryStore.get(task.taskId)?.mode).toBe("architect")
					failSave(new Error("disk full"))
					await failed
					if (fails === "before") await finishRefused()
				} else {
					if (later) await provider.handleModeSwitch(later, undefined, guard)
					await finishRefused()
				}

				const applied = fails ? undefined : later
				expect(provider.taskHistoryStore.get(task.taskId)?.mode).toBe(stored)
				expect(task["_taskMode"]).toBe(applied)
				expect(provider.contextProxy.getValue("mode")).toBe(applied ?? "code")
				expect(modes()).toEqual(applied ? [applied] : [])
			},
		)

		it("reports a refused switch whose stored mode could not be put back", async () => {
			const options = { provider, apiConfiguration: { apiProvider: providerIdentifiers.openrouter } }
			const [before, opened] = [new Task(options), new Task({ ...options, taskId: "opened" })]
			await provider.addClineToStack(before)
			const usage = { number: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 }
			await seedTaskHistory([{ id: before.taskId, ts: 1, task: "Task", ...usage, mode: "ask" }])
			const upsert = provider.taskHistoryStore.upsert.bind(provider.taskHistoryStore)
			vi.spyOn(provider.taskHistoryStore, "upsert").mockImplementationOnce(async (item) => {
				const saved = await upsert(item)
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(opened)
				return saved
			})
			vi.spyOn(provider.taskHistoryStore, "atomicReadAndUpdate").mockRejectedValueOnce(new Error("disk full"))

			await expect(
				provider.handleModeSwitch("architect", undefined, {
					expectedCurrentTaskId: before.taskId,
					beforeApply: () => {},
				}),
			).rejects.toThrow("The refused task keeps 'architect': Error: disk full")
			expect(before["_taskMode"]).not.toBe("architect")
			expect(before.emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskModeSwitched, before.taskId, "architect")
		})

		it("switches the open instance of a task that was restored while the guarded change waited", async () => {
			const options = { provider, apiConfiguration: { apiProvider: providerIdentifiers.openrouter } }
			const before = new Task(options)
			const restored = new Task({ ...options, taskId: before.taskId })
			expect(restored).not.toBe(before)
			expect(restored.taskId).toBe(before.taskId)
			await provider.addClineToStack(before)
			let release!: () => void
			const earlier = provider["enqueueProviderProfileMutation"](
				() => new Promise<void>((resolve) => (release = resolve)),
			)
			const change = provider.handleModeSwitch("architect", undefined, {
				expectedCurrentTaskId: before.taskId,
				beforeApply: () => {},
			})
			await vi.waitFor(() => expect(release).toBeDefined())
			vi.spyOn(provider, "getCurrentTask").mockReturnValue(restored)
			release()
			await earlier
			await change

			expect(restored["_taskMode"]).toBe("architect")
			expect(before["_taskMode"]).not.toBe("architect")
		})

		it("gives the new mode to a copy of the task that was restored while the mode was being saved", async () => {
			const options = { provider, apiConfiguration: { apiProvider: providerIdentifiers.openrouter } }
			const before = new Task(options)
			const restored = new Task({ ...options, taskId: before.taskId })
			await provider.addClineToStack(before)
			await seedTaskHistory([
				{ id: before.taskId, ts: 1, task: "Task", number: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 },
			])
			vi.spyOn(provider, "updateTaskHistory").mockImplementationOnce(async () => {
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(restored)
				return []
			})

			await provider.handleModeSwitch("architect", undefined, {
				expectedCurrentTaskId: before.taskId,
				beforeApply: () => {},
			})

			expect(restored["_taskMode"]).toBe("architect")
		})

		it.each([
			["refuses", "a profile the organization blocks", false, false],
			["applies", "a profile the organization allows", false, true],
			["applies", "a blocked profile that stays unused because the profile is locked", true, false],
		])("%s a remote switch to a mode with %s", async (verdict, _profile, locked, allowed) => {
			const profile = { id: "architect-id", name: "architect-profile" }
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([profile])
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(profile.id)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				...profile,
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "blocked/model",
			})
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				...profile,
				apiProvider: providerIdentifiers.openrouter,
			})
			provider["localModeConfigIds"].set("architect", profile.id)
			vi.mocked(mockContext.workspaceState.get).mockReturnValue(locked)
			const state = await provider.getState()
			vi.spyOn(provider, "getState").mockResolvedValue({
				...state,
				organizationAllowList: { allowAll: allowed, providers: {} },
			})
			const setValue = vi.spyOn(provider.contextProxy, "setValue")
			const beforeApply = vi.fn()

			const change = provider.handleModeSwitch("architect", undefined, {
				expectedCurrentTaskId: null,
				beforeApply,
			})
			if (verdict === "refuses") {
				await expect(change).rejects.toThrow("violated_organization_allowlist")
				expect(beforeApply).not.toHaveBeenCalled()
				expect(setValue).not.toHaveBeenCalled()
			} else {
				await change
				expect(beforeApply).toHaveBeenCalledTimes(1)
				expect(setValue).toHaveBeenCalledWith("mode", "architect")
			}
		})

		it("should save mode to task metadata when switching modes", async () => {
			// Create a mock task
			const mockTask = new Task({
				provider,
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
			})

			// Get the actual taskId from the mock
			const taskId = (mockTask as any).taskId || "test-task-id"

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: taskId,
					ts: Date.now(),
					task: "Test task",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
				},
			])

			// Mock updateTaskHistory to track calls
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Add task to provider stack
			await provider.addClineToStack(mockTask)

			const onTaskModeSwitched = vi.fn()
			provider.on(RooCodeEventName.TaskModeSwitched, onTaskModeSwitched)

			// Switch mode
			await provider.handleModeSwitch("architect")

			expect(onTaskModeSwitched).toHaveBeenCalledExactlyOnceWith(taskId, "architect")

			// Verify mode was updated in global state
			expect(mockContext.globalState.update).toHaveBeenCalledWith("mode", "architect")

			// Verify task history was updated with new mode
			expect(updateTaskHistorySpy).toHaveBeenCalledWith(
				expect.objectContaining({
					id: taskId,
					mode: "architect",
				}),
			)
		})

		it("does not report a mode switch that could not be saved", async () => {
			const task = new Task({ provider, apiConfiguration: { apiProvider: providerIdentifiers.openrouter } })
			await provider.addClineToStack(task)
			const { taskId } = task
			await seedTaskHistory([
				{ id: taskId, ts: 1, task: "Test task", number: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 },
			])
			vi.spyOn(provider, "updateTaskHistory").mockRejectedValue(new Error("disk full"))
			const onTaskModeSwitched = vi.fn()
			provider.on(RooCodeEventName.TaskModeSwitched, onTaskModeSwitched)

			await expect(provider.handleModeSwitch("architect")).rejects.toThrow("disk full")
			expect(onTaskModeSwitched).not.toHaveBeenCalled()
		})

		it("puts the task's earlier mode back when the mode of the IDE cannot be saved", async () => {
			const task = new Task({ provider, apiConfiguration: { apiProvider: providerIdentifiers.openrouter } })
			await provider.addClineToStack(task)
			const usage = { number: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 }
			await seedTaskHistory([{ id: task.taskId, ts: 1, task: "Task", ...usage, mode: "ask" }])
			const storedMode = () => provider.taskHistoryStore.get(task.taskId)?.mode
			const update = vi.mocked(mockContext.globalState.update)
			const save = update.getMockImplementation()!
			await provider.contextProxy.setValue("mode", "ask")
			// VS Code keeps the value in memory although it could not store it.
			update.mockImplementationOnce(async (key, value) => {
				expect([key, storedMode()]).toEqual(["mode", "architect"])
				await save(key, value)
				throw new Error("disk full")
			})
			const onTaskModeSwitched = vi.fn()
			provider.on(RooCodeEventName.TaskModeSwitched, onTaskModeSwitched)

			await expect(provider.handleModeSwitch("architect")).rejects.toThrow("disk full")
			expect(storedMode()).toBe("ask")
			expect(provider.contextProxy.getValue("mode")).toBe("ask")
			expect(mockContext.globalState.get("mode")).toBe("ask")
			expect(task["_taskMode"]).not.toBe("architect")
			expect(onTaskModeSwitched).not.toHaveBeenCalled()

			await provider.handleModeSwitch("architect")
			expect([storedMode(), task["_taskMode"]]).toEqual(["architect", "architect"])
		})

		it.each([{ later: "debug" }, { later: undefined }])(
			"a switch that timed out while the mode of the IDE was saved gives way to a later one ($later)",
			async ({ later }) => {
				const task = new Task({ provider, apiConfiguration: { apiProvider: providerIdentifiers.openrouter } })
				await provider.addClineToStack(task)
				const usage = { number: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 }
				await seedTaskHistory([{ id: task.taskId, ts: 1, task: "Task", ...usage, mode: "ask" }])
				const update = vi.mocked(mockContext.globalState.update)
				const save = update.getMockImplementation()!
				let finishSave!: () => void
				let reachedSave!: () => void
				const slow = new Promise<void>((resolve) => (finishSave = resolve))
				const saving = new Promise<void>((resolve) => (reachedSave = resolve))
				update.mockImplementationOnce(async (key, value) => {
					expect([key, value]).toEqual(["mode", "architect"])
					await save(key, value)
					reachedSave()
					await slow
				})
				const announced: unknown[] = []
				provider.on(RooCodeEventName.TaskModeSwitched, (_taskId, mode) => void announced.push(mode))

				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
				try {
					const timedOut = expect(provider.handleModeSwitch("architect")).rejects.toThrow("timed out")
					await saving
					await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
					await timedOut
				} finally {
					vi.useRealTimers()
				}
				if (later) await provider.handleModeSwitch(later)
				finishSave()
				await new Promise((resolve) => setTimeout(resolve, 20))

				const mode = later ?? "architect"
				expect(task["_taskMode"]).toBe(mode)
				expect(provider.taskHistoryStore.get(task.taskId)?.mode).toBe(mode)
				expect(provider.contextProxy.getValue("mode")).toBe(mode)
				expect(announced).toEqual([mode])
			},
		)

		it("should update task's taskMode property when switching modes", async () => {
			// Create a mock task with initial mode
			const mockTask = {
				taskId: "test-task-id",
				taskMode: "code", // Initial mode
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: mockTask.taskId,
					ts: Date.now(),
					task: "Test task",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
				},
			])

			// Mock updateTaskHistory
			vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Switch mode
			await provider.handleModeSwitch("architect")

			// Verify task's _taskMode property was updated (using private property)
			expect((mockTask as any)._taskMode).toBe("architect")

			// Verify emit was called with taskModeSwitched event
			expect(mockTask.emit).toHaveBeenCalledWith("taskModeSwitched", mockTask.taskId, "architect")
		})

		it("should update task history with new mode when active task exists", async () => {
			// Create a mock task with history
			const mockTask = new Task({
				provider,
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
			})

			// Get the actual taskId from the mock
			const taskId = (mockTask as any).taskId || "test-task-id"

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: taskId,
					ts: Date.now(),
					task: "Test task",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
				},
			])

			// Mock updateTaskHistory to track calls
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Add task to provider stack
			await provider.addClineToStack(mockTask)

			// Switch mode
			await provider.handleModeSwitch("architect")

			// Verify updateTaskHistory was called with mode in the history item
			expect(updateTaskHistorySpy).toHaveBeenCalledWith(
				expect.objectContaining({
					id: taskId,
					mode: "architect",
				}),
			)
		})
	})

	describe("createTaskWithHistoryItem", () => {
		it("should restore mode from history item when reopening task", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with saved mode
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				mode: "architect", // Saved mode
			}

			// Mock updateGlobalState to track mode updates
			const updateGlobalStateSpy = vi.spyOn(provider as any, "updateGlobalState").mockResolvedValue(undefined)

			// Initialize task with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify mode was restored via updateGlobalState
			expect(updateGlobalStateSpy).toHaveBeenCalledWith("mode", "architect")
		})

		it("should use current mode if history item has no saved mode", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Set current mode
			mockContext.globalState.get = vi.fn().mockImplementation((key: string) => {
				if (key === "mode") return "code"
				return undefined
			})

			// Create a history item without saved mode
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				// No mode field
			}

			// Mock getTaskWithId
			vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
				historyItem,
				taskDirPath: "/test/path",
				apiConversationHistoryFilePath: "/test/path/api_history.json",
				uiMessagesFilePath: "/test/path/ui_messages.json",
				apiConversationHistory: [],
			})

			// Mock handleModeSwitch to track calls
			const handleModeSwitchSpy = vi.spyOn(provider, "handleModeSwitch").mockResolvedValue()

			// Initialize task with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify mode was not changed (should use current mode)
			expect(handleModeSwitchSpy).not.toHaveBeenCalled()
		})
	})

	describe("Task metadata persistence", () => {
		it("should include mode in task metadata when creating history items", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Set current mode
			await provider.setValue("mode", "debug")

			// Create a mock task
			const mockTask = new Task({
				provider,
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
			})

			// Get the actual taskId from the mock
			const taskId = (mockTask as any).taskId || "test-task-id"

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: taskId,
					ts: Date.now(),
					task: "Test task",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
				},
			])

			// Mock updateTaskHistory to capture the updated history item
			let updatedHistoryItem: any
			vi.spyOn(provider, "updateTaskHistory").mockImplementation((item) => {
				updatedHistoryItem = item
				return Promise.resolve([item])
			})

			// Add task to provider stack
			await provider.addClineToStack(mockTask)

			// Trigger a mode switch
			await provider.handleModeSwitch("debug")

			// Verify mode was included in the updated history item
			expect(updatedHistoryItem).toBeDefined()
			expect(updatedHistoryItem.mode).toBe("debug")
		})
	})

	describe("Integration with new_task tool", () => {
		it("should preserve parent task mode when creating subtasks", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// This test verifies that when using the new_task tool to create a subtask,
			// the parent task's mode is preserved and not changed by the subtask's mode switch

			// Set initial mode to architect
			await provider.setValue("mode", "architect")

			// Create parent task
			const parentTask = new Task({
				provider,
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
			})

			// Get the actual taskId from the mock
			const parentTaskId = (parentTask as any).taskId || "parent-task-id"

			// Create a simple task history tracking object
			const taskModes: Record<string, string> = {
				[parentTaskId]: "architect", // Parent starts with architect mode
			}

			// Read task metadata from the authoritative store's test double.
			vi.spyOn(provider.taskHistoryStore, "get").mockImplementation((id) => {
				const mode = taskModes[id]
				return mode === undefined
					? undefined
					: {
							id,
							ts: Date.now(),
							task: `Task ${id}`,
							number: 1,
							tokensIn: 0,
							tokensOut: 0,
							totalCost: 0,
							mode,
						}
			})

			// Mock updateTaskHistory to track mode changes
			const updateTaskHistoryMock = vi.spyOn(provider, "updateTaskHistory")
			updateTaskHistoryMock.mockImplementation((item) => {
				// The handleModeSwitch method updates the task history for the current task
				// We should only update the task that matches the item.id
				if (item.id && item.mode !== undefined) {
					taskModes[item.id] = item.mode
				}
				return Promise.resolve([])
			})

			// Add parent task to stack
			await provider.addClineToStack(parentTask)

			// Create a subtask (simulating new_task tool behavior)
			const subtask = new Task({
				provider,
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
				parentTask: parentTask,
			})
			const subtaskId = (subtask as any).taskId || "subtask-id"

			// Initialize subtask with parent's mode
			taskModes[subtaskId] = "architect"

			// Mock getCurrentTask to return the parent task initially
			const getCurrentTaskMock = vi.spyOn(provider, "getCurrentTask")
			getCurrentTaskMock.mockReturnValue(parentTask as any)

			// Add subtask to stack
			await provider.addClineToStack(subtask)

			// Now mock getCurrentTask to return the subtask (simulating stack behavior)
			getCurrentTaskMock.mockReturnValue(subtask as any)

			// Switch subtask to code mode - this should only affect the subtask
			await provider.handleModeSwitch("code")

			// Verify that the parent task's mode is still architect
			expect(taskModes[parentTaskId]).toBe("architect")

			// Verify the subtask has code mode
			expect(taskModes[subtaskId]).toBe("code")
		})
	})

	describe("Error handling", () => {
		it("should handle errors gracefully when saving mode fails", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a mock task that throws on save
			const mockTask = new Task({
				provider,
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
			})
			vi.spyOn(mockTask as any, "saveClineMessages").mockRejectedValue(new Error("Save failed"))

			// Add task to provider stack
			await provider.addClineToStack(mockTask)

			// Switch mode - should not throw
			await expect(provider.handleModeSwitch("architect")).resolves.not.toThrow()

			// Verify mode was still updated in global state
			expect(mockContext.globalState.update).toHaveBeenCalledWith("mode", "architect")
		})

		it("should handle null/undefined mode gracefully", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with null mode
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				mode: null as any, // Invalid mode
			}

			// Mock getTaskWithId
			vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
				historyItem,
				taskDirPath: "/test/path",
				apiConversationHistoryFilePath: "/test/path/api_history.json",
				uiMessagesFilePath: "/test/path/ui_messages.json",
				apiConversationHistory: [],
			})

			// Mock handleModeSwitch to track calls
			const handleModeSwitchSpy = vi.spyOn(provider, "handleModeSwitch").mockResolvedValue()

			// Initialize task with history item - should not throw
			await expect(provider.createTaskWithHistoryItem(historyItem)).resolves.not.toThrow()

			// Verify mode switch was not called with null
			expect(handleModeSwitchSpy).not.toHaveBeenCalledWith(null)
		})

		it("should restore API configuration when restoring task from history with mode", async () => {
			// Setup: Configure different API configs for different modes
			const codeApiConfig = { apiProvider: providerIdentifiers.anthropic, anthropicApiKey: "code-key" }
			const architectApiConfig = { apiProvider: providerIdentifiers.openai, openAiApiKey: "architect-key" }

			// Save API configs
			await provider.upsertProviderProfile("code-config", codeApiConfig)
			await provider.upsertProviderProfile("architect-config", architectApiConfig)

			// Get the config IDs
			const codeConfigId = provider.getProviderProfileEntry("code-config")?.id
			const architectConfigId = provider.getProviderProfileEntry("architect-config")?.id

			// Associate configs with modes
			await provider.providerSettingsManager.setModeConfig("code", codeConfigId!)
			await provider.providerSettingsManager.setModeConfig("architect", architectConfigId!)

			// Start in code mode with code config
			await provider.handleModeSwitch("code")

			// Create a history item with architect mode
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				mode: "architect", // Task was created in architect mode
			}

			// Restore the task from history
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify that the mode was restored
			const state = await provider.getState()
			expect(state.mode).toBe("architect")

			// Verify that the API configuration was also restored
			expect(state.currentApiConfigName).toBe("architect-config")
			expect(state.apiConfiguration.apiProvider).toBe("openai")
		})

		it("should handle mode deletion between sessions", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with a mode that no longer exists
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				mode: "deleted-mode", // Mode that doesn't exist
			}

			// Mock getModeBySlug to return undefined for deleted mode
			const { getModeBySlug } = await import("../../../shared/modes")
			vi.mocked(getModeBySlug).mockReturnValue(undefined)

			// Mock getTaskWithId
			vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
				historyItem,
				taskDirPath: "/test/path",
				apiConversationHistoryFilePath: "/test/path/api_history.json",
				uiMessagesFilePath: "/test/path/ui_messages.json",
				apiConversationHistory: [],
			})

			// Mock handleModeSwitch to track calls
			const handleModeSwitchSpy = vi.spyOn(provider, "handleModeSwitch").mockResolvedValue()

			// Initialize task with history item - should not throw
			await expect(provider.createTaskWithHistoryItem(historyItem)).resolves.not.toThrow()

			// Verify mode switch was not called with deleted mode
			expect(handleModeSwitchSpy).not.toHaveBeenCalledWith("deleted-mode")
		})
	})

	describe("Concurrent mode switches", () => {
		it("should handle concurrent mode switches on the same task", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a mock task
			const mockTask = {
				taskId: "test-task-id",
				_taskMode: "code",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: mockTask.taskId,
					ts: Date.now(),
					task: "Test task",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
				},
			])

			// Mock updateTaskHistory
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Clear previous calls to globalState.update
			vi.mocked(mockContext.globalState.update).mockClear()

			// Simulate concurrent mode switches
			const switches = [
				provider.handleModeSwitch("architect"),
				provider.handleModeSwitch("debug"),
				provider.handleModeSwitch("code"),
			]

			await Promise.all(switches)

			// Find the last mode update call
			const modeCalls = vi.mocked(mockContext.globalState.update).mock.calls.filter((call) => call[0] === "mode")
			const lastModeCall = modeCalls[modeCalls.length - 1]

			// Verify the last mode switch wins
			expect(lastModeCall).toEqual(["mode", "code"])

			// Verify task history was updated with final mode
			const lastCall = updateTaskHistorySpy.mock.calls[updateTaskHistorySpy.mock.calls.length - 1]
			expect(lastCall[0]).toMatchObject({
				id: mockTask.taskId,
				mode: "code",
			})
		})

		it("should handle mode switches during task save operations", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a mock task with slow save operation
			const mockTask = {
				taskId: "test-task-id",
				_taskMode: "code",
				emit: vi.fn(),
				saveClineMessages: vi.fn().mockImplementation(async () => {
					// Simulate slow save
					await new Promise((resolve) => setTimeout(resolve, 100))
				}),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: mockTask.taskId,
					ts: Date.now(),
					task: "Test task",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
					mode: "code",
				},
			])

			// Mock updateTaskHistory
			vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Start a save operation
			const savePromise = mockTask.saveClineMessages()

			// Switch mode during save
			await provider.handleModeSwitch("architect")

			// Wait for save to complete
			await savePromise

			// Task should have the new mode
			expect((mockTask as any)._taskMode).toBe("architect")
		})
	})

	describe("Mode switch failure scenarios", () => {
		it("should handle invalid mode gracefully", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// The provider actually does switch to invalid modes
			// This test should verify that behavior
			const mockTask = {
				taskId: "test-task-id",
				_taskMode: "code",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Clear previous calls
			vi.mocked(mockContext.globalState.update).mockClear()

			// Try to switch to invalid mode - it will actually switch
			await provider.handleModeSwitch("invalid-mode" as any)

			// The mode WILL be updated to invalid-mode (this is the actual behavior)
			expect(mockContext.globalState.update).toHaveBeenCalledWith("mode", "invalid-mode")
		})

		it("should handle errors during mode switch gracefully", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a mock task that throws on emit only for specific events
			let emitCallCount = 0
			const mockTask = {
				taskId: "test-task-id",
				_taskMode: "code",
				emit: vi.fn().mockImplementation((event) => {
					emitCallCount++
					// Only throw on the second emit call (taskModeSwitched event)
					// The first call is for TaskFocused in addClineToStack
					if (emitCallCount === 2 && event === "taskModeSwitched") {
						throw new Error("Emit failed")
					}
				}),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: mockTask.taskId,
					ts: Date.now(),
					task: "Test task",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
				},
			])

			// Mock updateTaskHistory
			vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Mock console.error to suppress error output
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			// Clear previous mock calls to isolate this test
			vi.mocked(mockContext.globalState.update).mockClear()

			// The handleModeSwitch method doesn't catch errors from emit, so it will throw
			// The switch is complete by then, because it is announced only once it is stored.
			await expect(provider.handleModeSwitch("architect")).rejects.toThrow("Emit failed")

			const modeCalls = vi.mocked(mockContext.globalState.update).mock.calls.filter((call) => call[0] === "mode")
			expect(modeCalls).toEqual([["mode", "architect"]])
			expect(provider.updateTaskHistory).toHaveBeenCalledWith(expect.objectContaining({ mode: "architect" }))
			expect(mockTask._taskMode).toBe("architect")

			consoleErrorSpy.mockRestore()
		})

		it("should handle updateTaskHistory failures", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a mock task
			const mockTask = {
				taskId: "test-task-id",
				_taskMode: "code",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: mockTask.taskId,
					ts: Date.now(),
					task: "Test task",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
				},
			])

			// Mock updateTaskHistory to throw error
			vi.spyOn(provider, "updateTaskHistory").mockRejectedValue(new Error("Update failed"))

			// Mock console.error
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			// The updateTaskHistory failure will cause handleModeSwitch to throw
			// This is the actual behavior based on the test failure
			await expect(provider.handleModeSwitch("architect")).rejects.toThrow("Update failed")

			consoleErrorSpy.mockRestore()
		})
	})

	describe("Multiple tasks switching modes simultaneously", () => {
		it("should handle multiple tasks switching modes independently", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create multiple mock tasks
			const task1 = {
				taskId: "task-1",
				_taskMode: "code",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			const task2 = {
				taskId: "task-2",
				_taskMode: "architect",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			const task3 = {
				taskId: "task-3",
				_taskMode: "debug",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add tasks to provider stack
			await provider.addClineToStack(task1 as any)
			await provider.addClineToStack(task2 as any)
			await provider.addClineToStack(task3 as any)

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: task1.taskId,
					ts: Date.now(),
					task: "Task 1",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
					mode: "code",
				},
				{
					id: task2.taskId,
					ts: Date.now(),
					task: "Task 2",
					number: 2,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
					mode: "architect",
				},
				{
					id: task3.taskId,
					ts: Date.now(),
					task: "Task 3",
					number: 3,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
					mode: "debug",
				},
			])

			// Mock updateTaskHistory
			vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Simulate simultaneous mode switches for distinct, explicitly targeted tasks.
			// These lightweight task doubles only implement the members exercised by this test.
			const switch1 = provider.handleModeSwitch("architect", task1 as unknown as Task)
			const switch2 = provider.handleModeSwitch("debug", task2 as unknown as Task)
			const switch3 = provider.handleModeSwitch("code", task3 as unknown as Task)

			await Promise.all([switch1, switch2, switch3])

			// Verify each task was updated with its new mode
			expect(task1._taskMode).toBe("architect")
			expect(task2._taskMode).toBe("debug")
			expect(task3._taskMode).toBe("code")

			// Verify emit was called for each task
			expect(task1.emit).toHaveBeenCalledWith("taskModeSwitched", task1.taskId, "architect")
			expect(task2.emit).toHaveBeenCalledWith("taskModeSwitched", task2.taskId, "debug")
			expect(task3.emit).toHaveBeenCalledWith("taskModeSwitched", task3.taskId, "code")
		})
	})

	describe("Task initialization timing edge cases", () => {
		it("should handle mode restoration during slow task initialization", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with saved mode
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				mode: "architect",
			}

			// Mock getTaskWithId to be slow
			vi.spyOn(provider, "getTaskWithId").mockImplementation(async () => {
				await new Promise((resolve) => setTimeout(resolve, 100))
				return {
					historyItem,
					taskDirPath: "/test/path",
					apiConversationHistoryFilePath: "/test/path/api_history.json",
					uiMessagesFilePath: "/test/path/ui_messages.json",
					apiConversationHistory: [],
				}
			})

			// Clear any previous calls
			vi.clearAllMocks()

			// Start initialization
			const initPromise = provider.createTaskWithHistoryItem(historyItem)

			// Try to switch mode during initialization
			await provider.handleModeSwitch("code")

			// Wait for initialization to complete
			await initPromise

			// Check all mode update calls
			const modeCalls = vi.mocked(mockContext.globalState.update).mock.calls.filter((call) => call[0] === "mode")

			// Based on the actual behavior, the mode switch to "code" happens and persists
			// The history mode restoration doesn't override it
			const lastModeCall = modeCalls[modeCalls.length - 1]
			expect(lastModeCall).toEqual(["mode", "code"])
		})

		it("should handle rapid task switches during mode changes", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create multiple tasks
			const tasks = Array.from({ length: 5 }, (_, i) => ({
				taskId: `task-${i}`,
				_taskMode: "code",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}))

			// Add all tasks to provider
			for (const task of tasks) {
				await provider.addClineToStack(task as any)
			}

			// Mock getCurrentTask
			const getCurrentTaskSpy = vi.spyOn(provider, "getCurrentTask")

			// Rapidly switch between tasks and modes
			const switches: Promise<void>[] = []
			tasks.forEach((task, index) => {
				getCurrentTaskSpy.mockReturnValue(task as any)
				const mode = ["architect", "debug", "code"][index % 3]
				switches.push(provider.handleModeSwitch(mode as any))
			})

			await Promise.all(switches)

			// Each task should have been updated
			tasks.forEach((task) => {
				expect(task.emit).toHaveBeenCalled()
			})
		})
	})
})
