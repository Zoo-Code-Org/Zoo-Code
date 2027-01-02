import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EventEmitter } from "events"

import { providerIdentifiers, RooCodeEventName, TaskStatus, zooGatewayDefaultModelId } from "@roo-code/types"

import {
	getZooRemoteControlAvailable,
	isZooRemoteControlTaskConsented,
	OpenedTaskFailedError,
	remoteSegments,
	type ZooRemoteControlClient,
	ZooRemoteServerWait,
} from "@roo-code/core"

import { ZooRemoteControlBridge } from "../ZooRemoteControlBridge"

vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: vi.fn(() => ({
			get: vi.fn((_key: string, defaultValue?: boolean) => defaultValue),
			update: vi.fn().mockResolvedValue(undefined),
		})),
		workspaceFolders: [{ uri: { fsPath: "/tmp/project" } }],
	},
	ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
	ExtensionMode: { Production: 1, Development: 2, Test: 3 },
	env: {
		sessionId: "test-session-id",
		appName: "Code",
	},
}))

const tokenChangeListeners = vi.hoisted(() => new Set<() => void>())

vi.mock("../../zoo-code-auth", () => ({
	getCachedZooCodeToken: vi.fn(() => ""),
	getZooCodeBaseUrl: vi.fn(() => "https://www.zoocode.dev"),
	onZooCodeTokenChanged: vi.fn((listener: () => void) => {
		tokenChangeListeners.add(listener)
		return { dispose: () => tokenChangeListeners.delete(listener) }
	}),
}))

/** The auth module calls this after its cached token has changed. */
function fireTokenChange() {
	for (const listener of tokenChangeListeners) listener()
}

import * as vscode from "vscode"
import { getCachedZooCodeToken, getZooCodeBaseUrl } from "../../zoo-code-auth"

const defaultModel = zooGatewayDefaultModelId
const BATCH_SIZES_UNDER_BUDGET = [18, 18, 18, 6]

describe("ZooRemoteControlBridge", () => {
	let api: EventEmitter & {
		sendMessage: ReturnType<typeof vi.fn>
		cancelCurrentTask: ReturnType<typeof vi.fn>
		resumeTask: ReturnType<typeof vi.fn>
	}
	let provider: EventEmitter & {
		contextProxy: { getProviderSettings: ReturnType<typeof vi.fn>; getValue: ReturnType<typeof vi.fn> }
		getCurrentTask: ReturnType<typeof vi.fn>
		handleModeSwitch: ReturnType<typeof vi.fn>
		updateProfileModel?: ReturnType<typeof vi.fn>
		postStateToWebview: ReturnType<typeof vi.fn>
		createTask: ReturnType<typeof vi.fn>
		evictCurrentTask: ReturnType<typeof vi.fn>
		postMessageToWebview: ReturnType<typeof vi.fn>
	}
	let client: {
		postPresence: ReturnType<typeof vi.fn>
		postEvents: ReturnType<typeof vi.fn>
		postSnapshot: ReturnType<typeof vi.fn>
		getCommands: ReturnType<typeof vi.fn>
		ackCommand: ReturnType<typeof vi.fn>
	}
	let sessionActive = false
	let queueMessage: ReturnType<typeof vi.fn>

	beforeEach(() => {
		vi.useFakeTimers()
		vi.clearAllMocks()

		sessionActive = false
		queueMessage = vi.fn()
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
			get: vi.fn((_key: string, defaultValue?: boolean) => defaultValue ?? false),
			update: vi.fn().mockResolvedValue(undefined),
		} as never)

		vi.mocked(getCachedZooCodeToken).mockReturnValue("")

		api = Object.assign(new EventEmitter(), {
			sendMessage: vi.fn().mockResolvedValue(undefined),
			cancelCurrentTask: vi.fn().mockResolvedValue(undefined),
			resumeTask: vi.fn().mockResolvedValue(undefined),
		})

		provider = Object.assign(new EventEmitter(), {
			contextProxy: {
				getProviderSettings: vi.fn(() => ({ apiProvider: providerIdentifiers.openrouter })),
				getValue: vi.fn(),
			},
			getCurrentTask: vi.fn(() => undefined),
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
			createTask: vi.fn().mockResolvedValue({ taskId: "task-1" }),
			evictCurrentTask: vi.fn().mockResolvedValue(undefined),
			postMessageToWebview: vi.fn().mockResolvedValue(undefined),
		})

		client = {
			postPresence: vi.fn().mockResolvedValue({ ok: true, status: 200 }),
			postEvents: vi.fn().mockResolvedValue({ ok: true, status: 200 }),
			postSnapshot: vi.fn().mockResolvedValue({ ok: true, status: 200 }),
			getCommands: vi.fn().mockResolvedValue({ ok: true, status: 200, body: { commands: [] } }),
			ackCommand: vi.fn().mockResolvedValue({ ok: true, status: 200 }),
		}
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("lets only a development build send the token to a plain-HTTP local website", async () => {
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		vi.mocked(getZooCodeBaseUrl).mockReturnValue("http://localhost:3000")
		const fetchFn = vi.fn(async () => new Response(null, { status: 200 }))
		vi.stubGlobal("fetch", fetchFn)
		const presence = { instanceId: "i1", apiProvider: providerIdentifiers.zooGateway, online: true }
		const results = []
		for (const extensionMode of [vscode.ExtensionMode.Production, vscode.ExtensionMode.Development]) {
			const bridge = new ZooRemoteControlBridge({
				api: api as never,
				provider: provider as never,
				context: { extensionMode } as never,
			})
			results.push(await bridge["client"].postPresence(presence))
			bridge.dispose()
		}
		vi.unstubAllGlobals()
		vi.mocked(getZooCodeBaseUrl).mockReturnValue("https://www.zoocode.dev")

		expect(results).toEqual([
			{ ok: false, status: 0 },
			{ ok: true, status: 200 },
		])
		expect(fetchFn).toHaveBeenCalledTimes(1)
	})

	function createBridge() {
		const bridge = new ZooRemoteControlBridge({
			api: api as never,
			provider: provider as never,
			context: {} as never,
			// The bridge only calls the methods that this double has.
			client: client as unknown as ZooRemoteControlClient,
			now: () => Date.now(),
		})
		if (sessionActive) {
			// The user opts in from the task header, which consents the task open at that moment.
			const currentTaskId = (provider.getCurrentTask as () => { taskId?: string } | undefined)()?.taskId
			if (!currentTaskId) {
				provider.getCurrentTask.mockReturnValueOnce({ taskId: "task-1" })
			}
			void bridge.setSessionActive(true, currentTaskId ?? "task-1").catch(() => {})
		}
		return bridge
	}

	let instances = 0
	function useLiveTask(options?: { taskId?: string; pendingAskTs?: number }) {
		const task = {
			taskId: options?.taskId ?? "task-1",
			instanceId: `instance-${(instances += 1)}`,
			lastMessageTs: options?.pendingAskTs,
			clineMessages:
				options?.pendingAskTs === undefined
					? [{ ts: 1, type: "say", say: "text", text: "hello" }]
					: [
							{ ts: options.pendingAskTs, type: "ask", ask: "command", partial: false },
							{ ts: options.pendingAskTs + 1, type: "say", say: "text", text: "status" },
						],
			taskStatus: options?.pendingAskTs === undefined ? TaskStatus.Running : TaskStatus.Interactive,
			abort: false,
			runState: { phase: "running" },
			hasPendingAsk: () => options?.pendingAskTs !== undefined,
			apiConfiguration: { apiProvider: providerIdentifiers.zooGateway },
			handleWebviewAskResponse: vi.fn(),
			submitUserMessage: api.sendMessage,
			messageQueueService: { addMessage: queueMessage },
		}
		provider.getCurrentTask.mockReturnValue(task)
		return task
	}

	/** A task is running again by the time it reports that its ask was answered. */
	function answerAsk(task: ReturnType<typeof useLiveTask>) {
		Object.assign(task, { taskStatus: TaskStatus.Running, hasPendingAsk: () => false })
		api.emit(RooCodeEventName.TaskAskResponded, task.taskId)
	}

	it("does not publish presence on shutdown when the user never opted in", async () => {
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		await bridge.shutdown()
		bridge.dispose()
		expect(client.postPresence).not.toHaveBeenCalled()
	})

	it("stays inactive when remote control is disabled", async () => {
		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		expect(bridge.isActive()).toBe(false)
		expect(client.postPresence).not.toHaveBeenCalled()
		bridge.dispose()
	})

	it("activates when opted in with an eligible Zoo session", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)

		expect(bridge.isActive()).toBe(true)
		expect(client.postPresence).toHaveBeenCalledWith(
			expect.objectContaining({
				instanceId: expect.stringContaining("test-session-id"),
				apiProvider: providerIdentifiers.zooGateway,
				online: true,
				workspacePath: "project",
			}),
		)
		const presence = client.postPresence.mock.calls[0]?.[0] as { workspacePath?: string }
		expect(presence.workspacePath).toBe("project")
		expect(presence.workspacePath).not.toMatch(/[/\\]/)
		bridge.dispose()
	})

	function setWorkspaceFolder(fsPath: string) {
		Object.assign(vscode.workspace, { workspaceFolders: [{ uri: { fsPath } }] })
	}

	it("posts only the workspace folder basename, never an absolute path", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		setWorkspaceFolder("C:\\Users\\alice\\Desktop\\secret-client")

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)

		expect(client.postPresence).toHaveBeenCalledWith(
			expect.objectContaining({
				workspacePath: "secret-client",
			}),
		)
		const presence = client.postPresence.mock.calls[0]?.[0] as { workspacePath?: string }
		expect(presence.workspacePath).not.toMatch(/[/\\]|Users|alice/i)
		bridge.dispose()
		setWorkspaceFolder("/tmp/project")
	})

	it("does not leave a duplicate listener when eligibility drops during activation", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		const bridge = createBridge()
		await Promise.resolve()
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.anthropic,
		})
		provider.emit(RooCodeEventName.ProviderProfileChanged, {
			name: "Anthropic",
			provider: providerIdentifiers.anthropic,
		})
		await vi.advanceTimersByTimeAsync(0)

		expect(bridge.isActive()).toBe(false)
		expect(provider.listenerCount(RooCodeEventName.Message)).toBe(0)
		bridge.dispose()
	})

	it("does not activate when the provider is not eligible", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.anthropic,
		})

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)

		expect(bridge.isActive()).toBe(false)
		bridge.dispose()
	})

	it("switches the model on the current profile and reports the new model", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		const task = useLiveTask()
		let modelId = "zai/glm-5"
		const updateProfileModel = vi.fn(async (...args: unknown[]) => {
			// The provider calls the guard before it saves, so an unchanged profile must pass it.
			;(args[3] as { beforeApply: () => void }).beforeApply()
			modelId = (args[2] as { zooGatewayModelId: string }).zooGatewayModelId
			Object.assign(task.apiConfiguration, { zooGatewayModelId: modelId })
			return true
		})
		Object.assign(provider, {
			getState: vi.fn(async () => ({
				currentApiConfigName: "default",
				mode: "code",
				customModes: [],
				apiConfiguration: { zooGatewayModelId: modelId },
			})),
			updateProfileModel,
		})
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "cmd-model", type: "switch_model", payload: { modelId: "zai/glm-5.1" } }] },
		})

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		client.postPresence.mockClear()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(updateProfileModel).toHaveBeenCalledWith(
			"default",
			providerIdentifiers.zooGateway,
			{
				zooGatewayModelId: "zai/glm-5.1",
				reasoningEffort: null,
				modelMaxTokens: null,
				modelMaxThinkingTokens: null,
			},
			{ expectedCurrentTaskId: "task-1", beforeApply: expect.any(Function) },
		)
		expect(client.postPresence).toHaveBeenCalledWith(expect.objectContaining({ modelId: "zai/glm-5.1" }))
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "cmd-model", status: "acked" })
		bridge.dispose()
	})

	it.each([
		["the open task's own profile", { taskApiConfigName: "task-profile" }, "task-profile", "task-1"],
		["the selected profile when no task is open", undefined, "selected-profile", null],
	])("switches the model on %s", async (_name, ownProfile, profile, expectedTaskId) => {
		const task = Object.assign(useLiveTask(), ownProfile)
		const updateProfileModel = vi.fn().mockResolvedValue(true)
		provider.contextProxy.getValue.mockReturnValue("selected-profile")
		Object.assign(provider, {
			getState: vi.fn(async () => ({ currentApiConfigName: "selected-profile", customModes: [] })),
			updateProfileModel,
		})
		const bridge = await activateEligibleBridge()
		provider.getCurrentTask.mockReturnValue(ownProfile ? task : undefined)
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "m", type: "switch_model", payload: { modelId: "zai/glm-5.1" } }] },
		})
		await vi.advanceTimersByTimeAsync(2_000)

		expect(updateProfileModel).toHaveBeenCalledExactlyOnceWith(
			profile,
			providerIdentifiers.zooGateway,
			expect.objectContaining({ zooGatewayModelId: "zai/glm-5.1" }),
			{ expectedCurrentTaskId: expectedTaskId, beforeApply: expect.any(Function) },
		)
		bridge.dispose()
	})

	it("does not bring back the earlier profile when the user picks another while a model switch waits", async () => {
		const task = Object.assign(useLiveTask(), { taskApiConfigName: "first-profile" })
		const saved = vi.fn()
		Object.assign(provider, {
			getState: vi.fn(async () => ({ currentApiConfigName: "first-profile", customModes: [] })),
			updateProfileModel: vi.fn(async (...args: unknown[]) => {
				task.taskApiConfigName = "picked-in-the-ide"
				;(args[3] as { beforeApply: () => void }).beforeApply()
				saved()
				return true
			}),
		})
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "m", type: "switch_model", payload: { modelId: "zai/glm-5.1" } }] },
		})
		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(saved).not.toHaveBeenCalled()
		expect(client.ackCommand).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ commandId: "m", status: "failed", message: "Another profile is in use now" }),
		)
		bridge.dispose()
	})

	it("keeps the profile picked in the IDE while a model switch waits with no task open", async () => {
		useLiveTask()
		let selected = "first-profile"
		const saved = vi.fn()
		provider.contextProxy.getValue.mockImplementation(() => selected)
		Object.assign(provider, {
			getState: vi.fn(async () => ({ currentApiConfigName: selected, customModes: [] })),
			updateProfileModel: vi.fn(async (...args: unknown[]) => {
				selected = "picked-in-the-ide"
				;(args[3] as { beforeApply: () => void }).beforeApply()
				saved()
				return true
			}),
		})
		const bridge = await activateEligibleBridge()
		provider.getCurrentTask.mockReturnValue(undefined)
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "m", type: "switch_model", payload: { modelId: "zai/glm-5.1" } }] },
		})
		await vi.advanceTimersByTimeAsync(2_000)

		expect(saved).not.toHaveBeenCalled()
		expect(client.ackCommand).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ commandId: "m", status: "failed" }),
		)
		bridge.dispose()
	})

	it.each([
		["terminal_operation", { terminalOperation: "abort", askTs: 7 }],
		["cancel_task", undefined],
		["end_remote_session", undefined],
	] as const)("carries out %s while a slow mode switch holds up the other commands", async (type, payload) => {
		const task = Object.assign(useLiveTask(), {
			clineMessages: [{ ts: 7, type: "ask", ask: "command" }],
			terminalProcesses: new Map([["call", {}]]),
			handleTerminalOperation: vi.fn().mockResolvedValue(undefined),
		})
		provider.handleModeSwitch.mockReturnValue(new Promise(() => {}))
		const bridge = await activateEligibleBridge()
		client.getCommands
			.mockResolvedValueOnce({
				ok: true,
				status: 200,
				body: {
					commands: [
						{ commandId: "slow", type: "switch_mode", payload: { mode: "code" } },
						{ commandId: "waits", type: "message", taskId: "task-1", payload: { text: "hi" } },
					],
				},
			})
			.mockResolvedValueOnce({
				ok: true,
				status: 200,
				body: {
					commands: [
						{ commandId: "waits", type: "message", taskId: "task-1", payload: { text: "hi" } },
						{ commandId: "stop", type, payload, taskId: "task-1" },
					],
				},
			})
		await vi.advanceTimersByTimeAsync(5_000)

		const stopped = {
			terminal_operation: () => expect(task.handleTerminalOperation).toHaveBeenCalledExactlyOnceWith("abort"),
			cancel_task: () => expect(api.cancelCurrentTask).toHaveBeenCalledTimes(1),
			end_remote_session: () => expect(bridge.isSessionActive()).toBe(false),
		}
		stopped[type]()
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "stop", status: "acked" })
		// The message sent after the mode switch still waits for it.
		expect(queueMessage).not.toHaveBeenCalled()
		bridge.dispose()
	})

	it("runs commands in the order they were sent when nothing holds them up", async () => {
		useLiveTask()
		const order: string[] = []
		provider.handleModeSwitch.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 200))
			order.push("mode")
		})
		api.cancelCurrentTask.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 200))
			order.push("cancel")
		})
		api.resumeTask.mockImplementation(async () => void order.push("resume"))
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: {
				commands: [
					{ commandId: "m", type: "switch_mode", payload: { mode: "code" } },
					{ commandId: "c", type: "cancel_task", taskId: "task-1" },
					{ commandId: "r", type: "resume_task", taskId: "task-1" },
				],
			},
		})
		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(3_000)

		expect(order).toEqual(["mode", "cancel", "resume"])
		bridge.dispose()
	})

	it.each([
		{ first: "cancel_task", next: { type: "start_task", payload: { text: "new work" } } },
		{ first: "cancel_task", next: { type: "resume_task", taskId: "task-1" } },
		{ first: "resume_task", next: { type: "cancel_task", taskId: "task-1" } },
	])(
		"applies $next.type sent right after $first, which reopens the task as a new instance",
		async ({ first, next }) => {
			useLiveTask()
			const done: string[] = []
			api.cancelCurrentTask.mockImplementation(async (beforeStop: () => void) => {
				beforeStop()
				done.push("cancel_task")
				useLiveTask()
			})
			api.resumeTask.mockImplementation(async (_taskId: string, options: { beforeReplace: () => void }) => {
				options.beforeReplace()
				done.push("resume_task")
				useLiveTask()
			})
			provider.createTask.mockImplementation(async (...args: unknown[]) => {
				;(args[3] as { beforeReplace: () => void }).beforeReplace()
				done.push("start_task")
				return { taskId: "task-9" }
			})
			client.getCommands.mockResolvedValueOnce({
				ok: true,
				status: 200,
				body: {
					commands: [
						{ commandId: "first", type: first, taskId: "task-1" },
						{ commandId: "next", ...next },
					],
				},
			})
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(3_000)

			expect(done).toEqual([first, next.type])
			expect(client.ackCommand.mock.calls).toEqual([
				[{ commandId: "first", status: "acked" }],
				[{ commandId: "next", status: "acked" }],
			])
			bridge.dispose()
		},
	)

	it("applies a mode to the next task when the user closed the resumed one before the resume was done", async () => {
		useLiveTask()
		api.resumeTask.mockImplementation(async (_taskId: string, options: { beforeReplace: () => void }) => {
			options.beforeReplace()
			useLiveTask()
			provider.emit(RooCodeEventName.TaskFocused, "task-1")
			await new Promise((resolve) => setTimeout(resolve, 1_000))
			provider.getCurrentTask.mockReturnValue(undefined)
			await new Promise((resolve) => setTimeout(resolve, 5_000))
		})
		const bridge = await activateEligibleBridge()
		for (const command of [
			{ commandId: "r", type: "resume_task", taskId: "task-1" },
			{ commandId: "m", type: "switch_mode", payload: { mode: "code" } },
		]) {
			client.getCommands.mockResolvedValueOnce({ ok: true, status: 200, body: { commands: [command] } })
		}
		await vi.advanceTimersByTimeAsync(10_000)

		expect(client.ackCommand.mock.calls).toEqual([
			[{ commandId: "r", status: "acked" }],
			[{ commandId: "m", status: "acked" }],
		])
		expect(provider.handleModeSwitch).toHaveBeenCalledWith(
			"code",
			undefined,
			expect.objectContaining({ expectedCurrentTaskId: null }),
		)
		bridge.dispose()
		expect(provider.listenerCount(RooCodeEventName.TaskFocused)).toBe(0)
	})

	it("lets a start replace the task of an earlier start that was still opening when it arrived", async () => {
		useLiveTask()
		let count = 0
		provider.createTask.mockImplementation(async (...args: unknown[]) => {
			await new Promise((resolve) => setTimeout(resolve, 5_000))
			;(args[3] as { beforeReplace: () => void }).beforeReplace()
			return useLiveTask({ taskId: `started-${(count += 1)}` })
		})
		for (const commandId of ["a", "b"]) {
			client.getCommands.mockResolvedValueOnce({
				ok: true,
				status: 200,
				body: { commands: [{ commandId, type: "start_task", payload: { text: commandId } }] },
			})
		}
		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(4_500)
		// Both have arrived, in separate polls, and the first task has not opened yet.
		expect(client.getCommands.mock.calls.length).toBeGreaterThan(1)
		expect(count).toBe(0)
		await vi.advanceTimersByTimeAsync(10_000)

		expect(client.ackCommand.mock.calls).toEqual([
			[{ commandId: "a", status: "acked" }],
			[{ commandId: "b", status: "acked" }],
		])
		bridge.dispose()
	})

	it("resets the chat before a task started from the dashboard runs, so its first question keeps its buttons", async () => {
		useLiveTask()
		const order: string[] = []
		provider.postMessageToWebview.mockImplementation(async (message: { invoke?: string; action?: string }) => {
			order.push(message.invoke ?? message.action ?? "")
		})
		provider.createTask.mockImplementation(async (...args: unknown[]) => {
			const task = { taskId: "task-9" }
			provider.getCurrentTask.mockReturnValue(task)
			await (args[3] as { beforeRun: (task: unknown) => Promise<void> }).beforeRun(task)
			order.push("task runs")
			return task
		})
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "s", type: "start_task", payload: { text: "go" } }] },
		})
		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(order).toEqual(["chatButtonClicked", "newChat", "task runs"])
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "s", status: "acked" })

		// The task is already open when the chat is reset, so a failed reset must not keep it from running.
		order.length = 0
		provider.postMessageToWebview.mockRejectedValue(new Error("webview gone"))
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "s2", type: "start_task", payload: { text: "go" } }] },
		})
		await vi.advanceTimersByTimeAsync(2_000)
		expect(order).toEqual(["task runs"])
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "s2", status: "acked" })
		bridge.dispose()
	})

	it.each([
		{ opens: "before the reset", sent: [] },
		{ opens: "during the reset", sent: ["chatButtonClicked"] },
	])("leaves the chat of a task the user opens $opens alone", async ({ sent }) => {
		useLiveTask()
		const started = { taskId: "task-9", abandoned: false }
		const openNewer = () => {
			started.abandoned = true
			provider.getCurrentTask.mockReturnValue({ taskId: "newer", clineMessages: [] })
		}
		const order: string[] = []
		provider.postMessageToWebview.mockImplementation(async (message: { invoke?: string; action?: string }) => {
			order.push(message.invoke ?? message.action ?? "")
			openNewer()
		})
		provider.createTask.mockImplementation(async (...args: unknown[]) => {
			provider.getCurrentTask.mockReturnValue(started)
			if (sent.length === 0) openNewer()
			await (args[3] as { beforeRun: (task: unknown) => Promise<void> }).beforeRun(started)
			return started
		})
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "s", type: "start_task", payload: { text: "go" } }] },
		})
		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(provider.createTask).toHaveBeenCalledTimes(1)
		expect(order).toEqual(sent)
		bridge.dispose()
	})

	it.each([
		["start_task", { text: "go" }, () => provider.createTask],
		["resume_task", undefined, () => api.resumeTask],
	] as const)(
		"does not close a shared task that opens while a %s waits behind a slow command",
		async (type, payload, change) => {
			useLiveTask()
			let finishSlow!: () => void
			provider.handleModeSwitch.mockImplementationOnce(
				() => new Promise<void>((resolve) => (finishSlow = resolve)),
			)
			const applied = vi.fn()
			change().mockImplementation(async (...args: unknown[]) => {
				// The provider's own tests cover that it makes this call before it closes anything.
				;(args[args.length - 1] as { beforeReplace: () => void }).beforeReplace()
				applied()
			})
			client.getCommands.mockResolvedValueOnce({
				ok: true,
				status: 200,
				body: {
					commands: [
						{ commandId: "slow", type: "switch_mode", payload: { mode: "architect" } },
						{ commandId: "waits", type, payload, taskId: "task-1" },
					],
				},
			})
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(2_000)
			provider.emit(RooCodeEventName.TaskDelegated, "task-1", "task-2")
			useLiveTask({ taskId: "task-2" })
			finishSlow()
			await vi.advanceTimersByTimeAsync(0)

			expect(change()).toHaveBeenCalledTimes(1)
			expect(applied).not.toHaveBeenCalled()
			expect(client.ackCommand).toHaveBeenCalledWith(
				expect.objectContaining({ commandId: "waits", status: "failed", errorCode: "task_mismatch" }),
			)
			bridge.dispose()
		},
	)

	it("reports a failed model switch to the dashboard instead of acking it", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		useLiveTask()
		Object.assign(provider, {
			getState: vi.fn().mockResolvedValue({ currentApiConfigName: "default", customModes: [] }),
			updateProfileModel: vi.fn().mockResolvedValue(false),
		})
		client.getCommands.mockResolvedValue({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "cmd-model", type: "switch_model", payload: { modelId: "zai/glm-5.1" } }] },
		})

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		await vi.advanceTimersByTimeAsync(2_000)

		expect(client.ackCommand).toHaveBeenCalledWith(
			expect.objectContaining({ commandId: "cmd-model", status: "failed", errorCode: "execution_failed" }),
		)
		expect(client.ackCommand).not.toHaveBeenCalledWith({ commandId: "cmd-model", status: "acked" })
		bridge.dispose()
	})

	it.each([
		["start_task", { text: "go" }, () => provider.createTask],
		["resume_task", undefined, () => api.resumeTask],
		["switch_mode", { mode: "architect" }, () => provider.handleModeSwitch],
		["switch_model", { modelId: "zai/glm-5.1" }, () => provider.updateProfileModel!],
	] as const)("refuses a %s that gets its turn after the user ended the session", async (type, payload, change) => {
		useLiveTask()
		Object.assign(provider, {
			getState: vi.fn(async () => ({ currentApiConfigName: "default", customModes: [] })),
			updateProfileModel: vi.fn(),
		})
		let takeTurn!: () => void
		const turn = new Promise<void>((resolve) => (takeTurn = resolve))
		const applied = vi.fn()
		change().mockImplementation(async (...args: unknown[]) => {
			await turn
			// The provider's own tests cover that it makes this call before it changes anything.
			const last = args[args.length - 1] as
				(() => void) | { beforeReplace?: () => void; beforeApply?: () => void }
			const check = typeof last === "function" ? last : (last.beforeReplace ?? last.beforeApply)
			check!()
			applied()
		})
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "late", type, payload, taskId: "task-1" }] },
		})
		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)
		expect(change()).toHaveBeenCalledTimes(1)

		await bridge.setSessionActive(false)
		takeTurn()
		await vi.advanceTimersByTimeAsync(0)

		expect(applied).not.toHaveBeenCalled()
		expect(client.ackCommand).not.toHaveBeenCalledWith({ commandId: "late", status: "acked" })
		bridge.dispose()
	})

	it("does not share a task whose remote start finishes after the session ended", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		useLiveTask()
		let finishStart: (taskId: string) => void = () => {}
		provider.createTask.mockImplementation(
			() =>
				new Promise<{ taskId: string }>((resolve) => {
					finishStart = (taskId) => resolve({ taskId })
				}),
		)
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "cmd-start", type: "start_task", payload: { text: "go" } }] },
		})

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		await vi.advanceTimersByTimeAsync(2_000)
		expect(provider.createTask).toHaveBeenCalledTimes(1)

		await bridge.setSessionActive(false)
		finishStart("task-2")
		await vi.advanceTimersByTimeAsync(0)

		expect(bridge.isSessionActive()).toBe(false)
		expect(isZooRemoteControlTaskConsented("task-2")).toBe(false)
		bridge.dispose()
	})

	it("uploads no events once the user is no longer eligible", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		useLiveTask()
		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		client.postEvents.mockClear()

		provider.emit(RooCodeEventName.TaskIdle, "task-1")
		provider.contextProxy.getProviderSettings.mockReturnValue({ apiProvider: providerIdentifiers.openrouter })
		await vi.advanceTimersByTimeAsync(2_000)

		expect(client.postEvents).not.toHaveBeenCalled()
		bridge.dispose()
	})

	it("executes a remote message command and acks success", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		useLiveTask()
		client.getCommands.mockResolvedValue({
			ok: true,
			status: 200,
			body: {
				commands: [
					{
						commandId: "cmd-1",
						type: "message",
						taskId: "task-1",
						payload: { text: "hello from remote" },
					},
				],
			},
		})

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		await vi.advanceTimersByTimeAsync(2_000)

		// Nothing is waiting for an answer, so the message is queued like one typed while the agent works.
		expect(queueMessage).toHaveBeenCalledWith(
			"hello from remote",
			undefined,
			[{ text: "hello from remote", source: "remote" }],
			{ remote: true },
		)
		expect(api.sendMessage).not.toHaveBeenCalled()
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "cmd-1", status: "acked" })
		bridge.dispose()
	})

	it("backs off when the remote endpoints return 404", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		client.postPresence.mockResolvedValue({ ok: false, status: 404 })
		client.getCommands.mockResolvedValue({ ok: false, status: 404 })

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		expect(bridge.isActive()).toBe(true)

		client.postPresence.mockClear()
		await vi.advanceTimersByTimeAsync(15_000)
		// Still in 404 backoff window â€” presence should not fire again yet.
		expect(client.postPresence).not.toHaveBeenCalled()

		bridge.dispose()
	})

	it("does not report the connection as available until a request succeeds", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		useLiveTask()
		client.postPresence.mockResolvedValue({ ok: false, status: 500 })
		client.postSnapshot.mockResolvedValue({ ok: false, status: 500 })

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)

		expect(bridge.isActive()).toBe(true)
		expect(getZooRemoteControlAvailable()).toBe(false)
		bridge.dispose()
	})

	it("announces the parent and sends its messages once it is reopened after its subtask returns", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		useLiveTask({ taskId: "task-1" })
		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		useLiveTask({ taskId: "child-1" })
		provider.emit(RooCodeEventName.TaskDelegated, "task-1", "child-1")
		await vi.advanceTimersByTimeAsync(0)
		client.postSnapshot.mockClear()
		client.postPresence.mockClear()

		const parent = useLiveTask({ taskId: "task-1" })
		const saved = parent.clineMessages
		parent.clineMessages = []
		await vi.advanceTimersByTimeAsync(200)
		expect(client.postSnapshot).not.toHaveBeenCalled()

		parent.clineMessages = saved
		await vi.advanceTimersByTimeAsync(1_000)
		expect(client.postSnapshot.mock.calls.map(([body]) => body.taskId)).toEqual(["task-1"])
		expect(client.postPresence.mock.calls.map(([body]) => body.taskId)).toEqual(["task-1"])
		bridge.dispose()
	})

	it("publishes non-partial message events while active", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)

		provider.emit(RooCodeEventName.Message, {
			taskId: "task-1",
			action: "created",
			message: { ts: 1, type: "say", say: "text", text: "hi", partial: false },
		})

		await vi.advanceTimersByTimeAsync(100)

		expect(client.postEvents).toHaveBeenCalledWith(
			expect.stringContaining("test-session-id"),
			expect.arrayContaining([
				expect.objectContaining({
					type: "message",
					taskId: "task-1",
					message: expect.objectContaining({ text: "hi" }),
				}),
			]),
		)
		bridge.dispose()
	})

	it("does not upload another task after the user opts in for one task", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		useLiveTask({ taskId: "task-1" })

		const bridge = createBridge()
		await bridge.setSessionActive(true, "task-1")
		await vi.advanceTimersByTimeAsync(0)
		client.postEvents.mockClear()
		client.postSnapshot.mockClear()

		provider.emit(RooCodeEventName.Message, {
			taskId: "task-2",
			action: "created",
			message: { ts: 2, type: "say", say: "text", text: "other", partial: false },
		})
		useLiveTask({ taskId: "task-2" })
		await bridge["publishSnapshot"]()
		await vi.advanceTimersByTimeAsync(100)

		expect(client.postEvents).not.toHaveBeenCalled()
		expect(client.postSnapshot).not.toHaveBeenCalled()

		provider.emit(RooCodeEventName.Message, {
			taskId: "task-1",
			action: "created",
			message: { ts: 3, type: "say", say: "text", text: "kept", partial: false },
		})
		await vi.advanceTimersByTimeAsync(100)
		expect(client.postEvents).toHaveBeenCalledWith(
			expect.stringContaining("test-session-id"),
			expect.arrayContaining([
				expect.objectContaining({ taskId: "task-1", message: expect.objectContaining({ text: "kept" }) }),
			]),
		)
		bridge.dispose()
	})

	it("does not share a task other than the one whose header asked", async () => {
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		useLiveTask({ taskId: "task-a" })

		const bridge = createBridge()
		await expect(bridge.setSessionActive(true, "task-b")).rejects.toThrow(
			"remote session requires the task that asked for it to be current",
		)
		expect(bridge.isSessionActive()).toBe(false)
		bridge.dispose()
	})

	it("does not start a session when there is no live task", async () => {
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})

		const bridge = createBridge()
		await expect(bridge.setSessionActive(true, "task-1")).rejects.toThrow(
			"remote session requires the task that asked for it to be current",
		)
		expect(bridge.isSessionActive()).toBe(false)
		expect(bridge.isActive()).toBe(false)
		expect(client.postPresence).not.toHaveBeenCalled()
		bridge.dispose()
	})

	it("stops uploading and posts offline presence when the session ends", async () => {
		const bridge = await activateEligibleBridge()
		client.postPresence.mockClear()
		provider.postStateToWebview.mockClear()

		await bridge.setSessionActive(false)
		provider.emit(RooCodeEventName.Message, {
			taskId: "task-1",
			action: "created",
			message: { ts: 1, type: "say", say: "text", text: "hi", partial: false },
		})
		await vi.advanceTimersByTimeAsync(100)

		expect(bridge.isSessionActive()).toBe(false)
		expect(bridge.isActive()).toBe(false)
		expect(client.postEvents).not.toHaveBeenCalled()
		expect(client.postPresence).toHaveBeenCalledWith(expect.objectContaining({ online: false }))
		expect(provider.postStateToWebview).toHaveBeenCalled()
		bridge.dispose()
	})

	it("keeps the session in this window only", async () => {
		const bridge = await activateEligibleBridge()
		const otherWindow = createBridge()
		expect(otherWindow.isSessionActive()).toBe(true)
		sessionActive = false
		const freshWindow = createBridge()
		expect(freshWindow.isSessionActive()).toBe(false)
		otherWindow.dispose()
		freshWindow.dispose()
		bridge.dispose()
	})
	it("does not start a second event post while one is still in flight", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		let releasePost: () => void = () => {}
		const postGate = new Promise<void>((resolve) => {
			releasePost = resolve
		})
		client.postEvents.mockImplementation(() => postGate.then(() => ({ ok: true, status: 200 })))

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		provider.emit(RooCodeEventName.Message, {
			taskId: "task-1",
			action: "created",
			message: { ts: 1, type: "say", say: "text", text: "first", partial: false },
		})
		await vi.advanceTimersByTimeAsync(100)
		provider.emit(RooCodeEventName.Message, {
			taskId: "task-1",
			action: "created",
			message: { ts: 2, type: "say", say: "text", text: "second", partial: false },
		})
		await vi.advanceTimersByTimeAsync(100)
		expect(client.postEvents).toHaveBeenCalledTimes(1)

		releasePost()
		await vi.advanceTimersByTimeAsync(100)
		expect(client.postEvents).toHaveBeenCalledTimes(2)
		bridge.dispose()
	})

	it("deactivates when the session is no longer eligible", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		expect(bridge.isActive()).toBe(true)

		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.openrouter,
		})
		provider.emit(RooCodeEventName.ProviderProfileChanged, {
			name: "OpenRouter",
			provider: providerIdentifiers.openrouter,
		})
		await vi.advanceTimersByTimeAsync(0)

		expect(bridge.isActive()).toBe(false)
		bridge.dispose()
	})

	async function activateEligibleBridge() {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		expect(bridge.isActive()).toBe(true)
		return bridge
	}

	it("approves an ask on the current task, and refuses a second answer to the same ask", async () => {
		const task = useLiveTask({ pendingAskTs: 42 })
		task.handleWebviewAskResponse.mockImplementation(() => (task.hasPendingAsk = () => false))
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: {
				commands: [
					{ commandId: "a1", type: "approve_ask", taskId: "task-1", payload: { text: "ok", askTs: 42 } },
					{ commandId: "d1", type: "deny_ask", taskId: "task-1", payload: { text: "no", askTs: 42 } },
				],
			},
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(task.handleWebviewAskResponse.mock.calls).toEqual([["yesButtonClicked", "ok", [], remoteSegments("ok")]])
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "a1", status: "acked" })
		expect(client.ackCommand).toHaveBeenCalledWith({
			commandId: "d1",
			status: "failed",
			errorCode: "no_pending_ask",
		})
		bridge.dispose()
	})

	it("denies an ask on the current task", async () => {
		const task = useLiveTask({ pendingAskTs: 42 })
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: {
				commands: [{ commandId: "d1", type: "deny_ask", taskId: "task-1", payload: { text: "no", askTs: 42 } }],
			},
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(task.handleWebviewAskResponse).toHaveBeenCalledWith("noButtonClicked", "no", [], remoteSegments("no"))
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "d1", status: "acked" })
		bridge.dispose()
	})

	it("fails ask commands that do not name a task", async () => {
		provider.getCurrentTask.mockReturnValue(undefined)
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: {
				commands: [
					{ commandId: "a1", type: "approve_ask" },
					{ commandId: "d1", type: "deny_ask" },
				],
			},
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(client.ackCommand).toHaveBeenCalledWith({
			commandId: "a1",
			status: "failed",
			errorCode: "missing_task_id",
		})
		expect(client.ackCommand).toHaveBeenCalledWith({
			commandId: "d1",
			status: "failed",
			errorCode: "missing_task_id",
		})
		bridge.dispose()
	})

	it("rejects commands when eligibility is lost mid-flight", async () => {
		client.getCommands.mockImplementation(async () => {
			provider.contextProxy.getProviderSettings.mockReturnValue({
				apiProvider: providerIdentifiers.openrouter,
			})
			return {
				ok: true,
				status: 200,
				body: { commands: [{ commandId: "m1", type: "message", payload: { text: "late" } }] },
			}
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(client.ackCommand).toHaveBeenCalledWith({
			commandId: "m1",
			status: "failed",
			errorCode: "not_eligible",
		})
		bridge.dispose()
	})

	it("cancels, resumes, starts, and switches mode from remote commands", async () => {
		useLiveTask()
		provider.handleModeSwitch = vi.fn().mockResolvedValue(undefined)
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: {
				commands: [
					{ commandId: "c1", type: "cancel_task", taskId: "task-1" },
					{ commandId: "r1", type: "resume_task", taskId: "task-1" },
					{ commandId: "s1", type: "start_task", payload: { text: "new work" } },
					{ commandId: "m1", type: "switch_mode", payload: { mode: "code" } },
				],
			},
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(api.cancelCurrentTask).toHaveBeenCalled()
		expect(api.resumeTask).toHaveBeenCalledWith("task-1", {
			beforeReplace: expect.any(Function),
			onlyProvider: providerIdentifiers.zooGateway,
		})
		// The chat box's start: no relaxed mistake or repetition limits, and the chat view resets.
		// createTask closes the current task itself, once it knows the new one is allowed.
		expect(provider.evictCurrentTask).not.toHaveBeenCalled()
		expect(provider.createTask).toHaveBeenCalledWith("new work", undefined, undefined, {
			segments: remoteSegments("new work"),
			beforeReplace: expect.any(Function),
			beforeRun: expect.any(Function),
		})
		expect(provider.handleModeSwitch).toHaveBeenCalledWith("code", undefined, {
			expectedCurrentTaskId: "task-1",
			beforeApply: expect.any(Function),
			onlyProvider: providerIdentifiers.zooGateway,
		})
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "r1", status: "acked" })
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "s1", status: "acked" })
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "m1", status: "acked" })
		bridge.dispose()
	})

	it("fails resume_task when taskId is missing", async () => {
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "r1", type: "resume_task" }] },
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(client.ackCommand).toHaveBeenCalledWith({
			commandId: "r1",
			status: "failed",
			errorCode: "missing_task_id",
		})
		bridge.dispose()
	})

	it("does not start a task again when the command is delivered in a later session", async () => {
		useLiveTask()
		const start = { commandId: "again", type: "start_task", payload: { text: "go" } }
		const delivery = { ok: true, status: 200, body: { commands: [start] } }
		client.ackCommand.mockResolvedValue({ ok: false, status: 0 })
		client.getCommands.mockResolvedValueOnce(delivery)
		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)
		expect(provider.createTask).toHaveBeenCalledTimes(1)

		await bridge.setSessionActive(false)
		await bridge.setSessionActive(true, "task-1")
		client.ackCommand.mockClear()
		client.getCommands.mockResolvedValueOnce(delivery)
		await vi.advanceTimersByTimeAsync(2_000)

		expect(provider.createTask).toHaveBeenCalledTimes(1)
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "again", status: "acked" })
		bridge.dispose()
	})

	it("refreshes the chat when a remote start fails, because the previous task may already be closed", async () => {
		useLiveTask()
		provider.createTask.mockRejectedValue(new Error("could not create"))
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "bad-start", type: "start_task", payload: { text: "go" } }] },
		})
		const bridge = await activateEligibleBridge()
		// The dashboard must still get the reason for the failed start, not the refresh error.
		provider.postStateToWebview.mockClear().mockRejectedValue(new Error("disk error"))
		await vi.advanceTimersByTimeAsync(2_000)

		expect(provider.postStateToWebview).toHaveBeenCalledTimes(1)
		expect(client.ackCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				commandId: "bad-start",
				status: "failed",
				errorCode: "execution_failed",
				message: "could not create",
			}),
		)
		bridge.dispose()
	})

	it("acks duplicate start_task commandIds without starting another task", async () => {
		client.getCommands
			.mockResolvedValueOnce({
				ok: true,
				status: 200,
				body: {
					commands: [{ commandId: "dup-start", type: "start_task", payload: { text: "first" } }],
				},
			})
			.mockResolvedValueOnce({
				ok: true,
				status: 200,
				body: {
					commands: [{ commandId: "dup-start", type: "start_task", payload: { text: "again" } }],
				},
			})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)
		await vi.advanceTimersByTimeAsync(2_000)

		expect(provider.createTask).toHaveBeenCalledTimes(1)
		expect(provider.createTask).toHaveBeenCalledWith("first", undefined, undefined, {
			segments: remoteSegments("first"),
			beforeReplace: expect.any(Function),
			beforeRun: expect.any(Function),
		})
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "dup-start", status: "acked" })
		bridge.dispose()
	})

	it("acks execution_failed when a command throws", async () => {
		useLiveTask()
		queueMessage.mockImplementationOnce(() => {
			throw new Error("boom")
		})
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "m1", type: "message", taskId: "task-1", payload: { text: "x" } }] },
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(client.ackCommand).toHaveBeenCalledWith({
			commandId: "m1",
			status: "failed",
			errorCode: "execution_failed",
			message: "boom",
		})
		bridge.dispose()
	})

	it("emits lifecycle events while active", async () => {
		const bridge = await activateEligibleBridge()

		provider.emit(RooCodeEventName.TaskInteractive, "task-1")
		provider.emit(RooCodeEventName.TaskIdle, "task-1")
		provider.emit(RooCodeEventName.TaskResumable, "task-1")
		provider.emit(RooCodeEventName.TaskCompleted, "task-1")
		provider.emit(RooCodeEventName.TaskAborted, "task-1")
		provider.emit(RooCodeEventName.TaskModeSwitched, "task-1", "code")

		await vi.advanceTimersByTimeAsync(100)

		expect(client.postEvents).toHaveBeenCalledWith(
			expect.stringContaining("test-session-id"),
			expect.arrayContaining([
				expect.objectContaining({ type: "task_interactive", taskId: "task-1" }),
				expect.objectContaining({ type: "task_idle", taskId: "task-1" }),
				expect.objectContaining({ type: "task_resumable", taskId: "task-1" }),
				expect.objectContaining({ type: "task_completed", taskId: "task-1" }),
				expect.objectContaining({ type: "task_aborted", taskId: "task-1" }),
				expect.objectContaining({ type: "mode_switched", taskId: "task-1", mode: "code" }),
			]),
		)
		bridge.dispose()
	})

	it("re-queues event batches when postEvents fails non-404, after the retry wait", async () => {
		client.postEvents.mockResolvedValue({ ok: false, status: 500 })
		const bridge = await activateEligibleBridge()

		provider.emit(RooCodeEventName.TaskIdle, "task-1")
		await vi.advanceTimersByTimeAsync(100)
		expect(client.postEvents).toHaveBeenCalledTimes(1)

		client.postEvents.mockClear()
		client.postEvents.mockResolvedValue({ ok: true, status: 200 })
		await vi.advanceTimersByTimeAsync(800)
		expect(client.postEvents).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(200)

		expect(client.postEvents).toHaveBeenCalledWith(
			expect.stringContaining("test-session-id"),
			expect.arrayContaining([expect.objectContaining({ type: "task_idle", taskId: "task-1" })]),
		)
		bridge.dispose()
	})

	it("ignores command poll responses that are not ok", async () => {
		client.getCommands.mockResolvedValue({ ok: false, status: 500 })
		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)
		expect(client.ackCommand).not.toHaveBeenCalled()
		bridge.dispose()
	})

	it("sends message commands to the local API", async () => {
		useLiveTask()
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: {
				commands: [{ commandId: "m1", type: "message", taskId: "task-1", payload: { text: "hello" } }],
			},
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(queueMessage).toHaveBeenCalledWith("hello", undefined, [{ text: "hello", source: "remote" }], {
			remote: true,
		})
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "m1", status: "acked" })
		bridge.dispose()
	})

	it("answers follow-ups and can switch mode from the payload", async () => {
		const task = useLiveTask({ pendingAskTs: 42 })
		const order: string[] = []
		api.sendMessage.mockImplementationOnce(async () => {
			order.push("answer")
			task.hasPendingAsk = () => false
		})
		provider.handleModeSwitch = vi.fn(async () => {
			order.push("mode")
		})
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: {
				commands: [
					{
						commandId: "f1",
						type: "answer_followup",
						taskId: "task-1",
						payload: { text: "option a", mode: "architect", askTs: 42 },
					},
				],
			},
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(api.sendMessage).toHaveBeenCalledWith("option a", undefined, undefined, undefined, [
			{ text: "option a", source: "remote" },
		])
		expect(provider.handleModeSwitch).toHaveBeenCalledWith("architect", undefined, {
			expectedCurrentTaskId: "task-1",
			beforeApply: expect.any(Function),
			onlyProvider: providerIdentifiers.zooGateway,
		})
		expect(order).toEqual(["mode", "answer"])
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "f1", status: "acked" })
		bridge.dispose()
	})

	it("fails switch_mode when mode is missing", async () => {
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "m1", type: "switch_mode", payload: {} }] },
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(client.ackCommand).toHaveBeenCalledWith({
			commandId: "m1",
			status: "failed",
			errorCode: "missing_mode",
		})
		bridge.dispose()
	})

	it("ends the session and its consent when a command poll is refused for the account", async () => {
		const bridge = await activateEligibleBridge()
		client.getCommands.mockResolvedValueOnce({ ok: false, status: 403 })
		await vi.advanceTimersByTimeAsync(2_000)
		expect(bridge.isActive()).toBe(false)
		expect(bridge.isSessionActive()).toBe(false)
		expect(isZooRemoteControlTaskConsented("task-1")).toBe(false)
		bridge.dispose()
	})

	it("polls as far apart as the server asks, up to 10 s, and every 2 s when it does not say", async () => {
		const pollsWithin = async (ms: number) => {
			client.getCommands.mockClear()
			await vi.advanceTimersByTimeAsync(ms)
			return client.getCommands.mock.calls.length
		}
		const serve = (nextPollMs?: number) =>
			client.getCommands.mockResolvedValue({ ok: true, status: 200, body: { commands: [], nextPollMs } })
		serve()
		const bridge = await activateEligibleBridge()
		expect(await pollsWithin(12_000)).toBe(6)

		serve(6_000)
		await vi.advanceTimersByTimeAsync(2_000)
		expect(await pollsWithin(12_000)).toBe(2)

		// The first poll that says otherwise takes effect at once.
		serve(2_000)
		await vi.advanceTimersByTimeAsync(6_000)
		expect(await pollsWithin(12_000)).toBe(6)

		serve(3_600_000)
		await vi.advanceTimersByTimeAsync(2_000)
		expect(await pollsWithin(20_000)).toBe(2)

		// So does sharing another task, without ending the session first.
		serve()
		useLiveTask({ taskId: "task-2" })
		void bridge.setSessionActive(true, "task-2").catch(() => {})
		await vi.advanceTimersByTimeAsync(0)
		expect(await pollsWithin(2_000)).toBe(1)

		// A new session starts at the normal pace.
		serve(3_600_000)
		await vi.advanceTimersByTimeAsync(2_000)
		await bridge.setSessionActive(false)
		serve()
		useLiveTask()
		void bridge.setSessionActive(true, "task-1").catch(() => {})
		await vi.advanceTimersByTimeAsync(0)
		expect(await pollsWithin(2_000)).toBe(1)
		bridge.dispose()
	})

	it("polls for a new session at once while a poll of the ended one is still waiting", async () => {
		const bridge = await activateEligibleBridge()
		const settle: (() => void)[] = []
		client.getCommands.mockClear()
		client.getCommands.mockImplementation(
			() =>
				new Promise((resolve) => settle.push(() => resolve({ ok: true, status: 200, body: { commands: [] } }))),
		)
		await vi.advanceTimersByTimeAsync(2_000)
		expect(client.getCommands).toHaveBeenCalledTimes(1)

		await bridge.setSessionActive(false)
		useLiveTask()
		void bridge.setSessionActive(true, "task-1").catch(() => {})
		await vi.advanceTimersByTimeAsync(2_000)
		expect(client.getCommands).toHaveBeenCalledTimes(2)

		// The late answer to the ended session does not let a second poll of the new one start beside the first.
		settle[0]()
		await vi.advanceTimersByTimeAsync(4_000)
		expect(client.getCommands).toHaveBeenCalledTimes(2)
		settle[1]()
		await vi.advanceTimersByTimeAsync(2_000)
		expect(client.getCommands).toHaveBeenCalledTimes(3)
		bridge.dispose()
	})

	it("polls commands again only after the retry wait once the server fails", async () => {
		const bridge = await activateEligibleBridge()
		client.getCommands.mockClear()
		client.getCommands.mockResolvedValue({ ok: false, status: 503 })
		// Polls tick every 2s and skip ticks inside the wait (1s, 2s, 4s, 8s): 2, 4, 6, 10, then 18s.
		await vi.advanceTimersByTimeAsync(17_000)
		expect(client.getCommands).toHaveBeenCalledTimes(4)
		await vi.advanceTimersByTimeAsync(1_000)
		expect(client.getCommands).toHaveBeenCalledTimes(5)
		expect(bridge.isActive()).toBe(true)
		bridge.dispose()
	})

	it("ends the session and its consent when presence is refused for the account", async () => {
		const bridge = await activateEligibleBridge()
		client.postPresence.mockResolvedValueOnce({ ok: false, status: 401 })
		await vi.advanceTimersByTimeAsync(15_000)
		expect(bridge.isActive()).toBe(false)
		expect(isZooRemoteControlTaskConsented("task-1")).toBe(false)
		expect(bridge.isSessionActive()).toBe(false)
		bridge.dispose()
	})

	it("keeps the session through an out-of-credit pause and resumes after it", async () => {
		const bridge = await activateEligibleBridge()
		client.postPresence.mockResolvedValueOnce({ ok: false, status: 402 })
		await vi.advanceTimersByTimeAsync(15_000)
		expect(bridge.isActive()).toBe(true)
		expect(isZooRemoteControlTaskConsented("task-1")).toBe(true)

		client.postEvents.mockClear()
		provider.emit(RooCodeEventName.TaskIdle, "task-1")
		await vi.advanceTimersByTimeAsync(29_000)
		expect(client.postEvents).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1_100)
		expect(sentEvents()).toEqual([expect.objectContaining({ type: "task_idle", taskId: "task-1" })])
		bridge.dispose()
	})

	it("marks the bridge unavailable on command 404 and recovers after backoff", async () => {
		const bridge = await activateEligibleBridge()
		client.getCommands.mockResolvedValueOnce({ ok: false, status: 404 })
		await vi.advanceTimersByTimeAsync(2_000)

		client.getCommands.mockClear()
		client.postPresence.mockClear()
		await vi.advanceTimersByTimeAsync(15_000)
		expect(client.postPresence).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(50_000)
		client.postPresence.mockResolvedValue({ ok: true, status: 200 })
		client.getCommands.mockResolvedValue({ ok: true, status: 200, body: { commands: [] } })
		await vi.advanceTimersByTimeAsync(15_000)
		expect(client.postPresence).toHaveBeenCalled()
		bridge.dispose()
	})

	it("keeps a pause when a command poll sent before it succeeds late", async () => {
		const bridge = await activateEligibleBridge()
		let finish!: (result: { ok: boolean; status: number; body: { commands: [] } }) => void
		client.getCommands.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
		await vi.advanceTimersByTimeAsync(2_000)
		client.postPresence.mockResolvedValueOnce({ ok: false, status: 404 })
		await vi.advanceTimersByTimeAsync(13_000)
		client.getCommands.mockClear()

		finish({ ok: true, status: 200, body: { commands: [] } })
		await vi.advanceTimersByTimeAsync(58_000)
		expect(client.getCommands).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(4_000)
		expect(client.getCommands).toHaveBeenCalled()
		bridge.dispose()
	})

	it("deactivates when command polling returns 403", async () => {
		const bridge = await activateEligibleBridge()
		client.getCommands.mockResolvedValueOnce({ ok: false, status: 403 })
		await vi.advanceTimersByTimeAsync(2_000)
		expect(bridge.isActive()).toBe(false)
		bridge.dispose()
	})

	it("publishes a snapshot when the current task has messages", async () => {
		provider.getCurrentTask.mockReturnValue({
			taskId: "task-snap",
			taskMode: "code",
			clineMessages: [
				{ ts: 1, type: "say", say: "text", text: "hello" },
				{ ts: 2, type: "ask", ask: "tool", text: JSON.stringify({ path: "a.ts", diff: "x" }) },
			],
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(0)

		expect(client.postSnapshot).toHaveBeenCalledWith(
			expect.objectContaining({
				instanceId: expect.stringContaining("test-session-id"),
				taskId: "task-snap",
				mode: "code",
				messages: expect.arrayContaining([expect.objectContaining({ text: "hello" })]),
			}),
		)
		bridge.dispose()
	})

	it("coalesces partial message events and flushes them", async () => {
		const bridge = await activateEligibleBridge()
		client.postEvents.mockClear()

		provider.emit(RooCodeEventName.Message, {
			taskId: "task-1",
			action: "updated",
			message: { ts: 9, type: "say", say: "text", text: "par", partial: true, messageId: "m9" },
		})
		await vi.advanceTimersByTimeAsync(100)

		expect(client.postEvents).toHaveBeenCalledWith(
			expect.stringContaining("test-session-id"),
			expect.arrayContaining([
				expect.objectContaining({
					type: "message",
					action: "updated",
					message: expect.objectContaining({ text: "par", partial: true }),
				}),
			]),
		)
		bridge.dispose()
	})

	it("throttles rapid partial flushes", async () => {
		const bridge = await activateEligibleBridge()
		client.postEvents.mockClear()

		provider.emit(RooCodeEventName.Message, {
			taskId: "task-1",
			message: { ts: 1, type: "say", say: "text", text: "a", partial: true, messageId: "p1" },
		})
		provider.emit(RooCodeEventName.Message, {
			taskId: "task-1",
			message: { ts: 1, type: "say", say: "text", text: "ab", partial: true, messageId: "p1" },
		})
		await vi.advanceTimersByTimeAsync(50)
		expect(client.postEvents).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(100)
		expect(client.postEvents).toHaveBeenCalledTimes(1)
		expect(client.postEvents).toHaveBeenCalledWith(expect.stringContaining("test-session-id"), [
			expect.objectContaining({
				type: "message",
				taskId: "task-1",
				message: expect.objectContaining({ text: "ab", partial: true, messageId: "p1" }),
			}),
		])
		bridge.dispose()
	})

	it("keeps updates and the task's status through a 404, and sends them after the wait", async () => {
		client.postEvents.mockResolvedValue({ ok: false, status: 404 })
		const bridge = await activateEligibleBridge()
		provider.emit(RooCodeEventName.TaskIdle, "task-1")
		await vi.advanceTimersByTimeAsync(100)

		client.postEvents.mockClear()
		client.postEvents.mockResolvedValue({ ok: true, status: 200 })
		await vi.advanceTimersByTimeAsync(60_000)
		provider.emit(RooCodeEventName.TaskCompleted, "task-1")
		await vi.advanceTimersByTimeAsync(100)
		expect(sentEvents().map(({ type }) => type)).toEqual(["task_idle", "task_completed"])
		bridge.dispose()
	})

	it("ends the session and drops its queued events when postEvents returns 401", async () => {
		client.postEvents.mockResolvedValue({ ok: false, status: 401 })
		const bridge = await activateEligibleBridge()
		provider.emit(RooCodeEventName.TaskIdle, "task-1")
		await vi.advanceTimersByTimeAsync(100)
		expect(client.postEvents).toHaveBeenCalledTimes(1)
		expect(bridge.isActive()).toBe(false)
		expect(isZooRemoteControlTaskConsented("task-1")).toBe(false)

		client.postEvents.mockClear()
		client.postEvents.mockResolvedValue({ ok: true, status: 200 })
		await vi.advanceTimersByTimeAsync(60_000)
		expect(client.postEvents).not.toHaveBeenCalled()
		bridge.dispose()
	})

	it("syncs when already active by republishing presence", async () => {
		const bridge = await activateEligibleBridge()
		client.postPresence.mockClear()
		provider.emit(RooCodeEventName.ProviderProfileChanged, {
			name: "Zoo Gateway",
			provider: providerIdentifiers.zooGateway,
		})
		await vi.advanceTimersByTimeAsync(0)
		expect(client.postPresence).toHaveBeenCalled()
		expect(bridge.isActive()).toBe(true)
		bridge.dispose()
	})

	it("reacts to session start/end and session token changes", async () => {
		sessionActive = false
		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		expect(bridge.isActive()).toBe(false)

		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})
		useLiveTask()
		await bridge.setSessionActive(true, "task-1")
		await vi.advanceTimersByTimeAsync(0)
		expect(bridge.isActive()).toBe(true)

		vi.mocked(getCachedZooCodeToken).mockReturnValue("")
		fireTokenChange()
		await vi.advanceTimersByTimeAsync(0)
		expect(bridge.isActive()).toBe(false)
		bridge.dispose()
	})

	it("uses this window's session id when another window stored an instance id", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.zooGateway,
		})

		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		expect(bridge.getInstanceId()).toMatch(/^test-session-id-/)
		expect(client.postPresence).toHaveBeenCalledWith(
			expect.objectContaining({ instanceId: expect.stringContaining("test-session-id") }),
		)
		bridge.dispose()
	})

	it("is a new instance after an extension host restart, which forgets the commands already run", () => {
		const [first, second] = [createBridge(), createBridge()]
		expect(first.getInstanceId()).not.toBe(second.getInstanceId())
		first.dispose()
		second.dispose()
	})

	it("numbers events from the clock so a stored snapshot cannot outrank them", async () => {
		vi.setSystemTime(new Date("2026-12-18T00:00:00Z"))
		const bridge = await activateEligibleBridge()

		provider.emit(RooCodeEventName.TaskIdle, "task-1")
		provider.emit(RooCodeEventName.TaskActive, "task-1")
		await vi.advanceTimersByTimeAsync(100)

		const sent = client.postEvents.mock.calls.flatMap((call) => call[1] as { seq: number }[])
		expect(sent).toHaveLength(2)
		expect(sent[0].seq).toBeGreaterThanOrEqual(Date.parse("2026-12-18T00:00:00Z") * 1000)
		expect(sent[1].seq).toBeGreaterThan(sent[0].seq)
		bridge.dispose()
	})
	it("tolerates provider settings lookup failures", async () => {
		sessionActive = true
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockImplementation(() => {
			throw new Error("settings boom")
		})
		const bridge = createBridge()
		await vi.advanceTimersByTimeAsync(0)
		expect(bridge.isActive()).toBe(false)
		bridge.dispose()
	})

	it("skips snapshot publish when the current task has no messages", async () => {
		provider.getCurrentTask.mockReturnValue({ taskId: "task-empty", clineMessages: undefined })
		const bridge = await activateEligibleBridge()
		expect(client.postSnapshot).not.toHaveBeenCalled()
		bridge.dispose()
	})

	it("publishes snapshot 404 as unavailable without crashing", async () => {
		provider.getCurrentTask.mockReturnValue({
			taskId: "task-snap",
			clineMessages: [{ ts: 1, type: "say", say: "text", text: "hi" }],
		})
		client.postSnapshot.mockResolvedValue({ ok: false, status: 404 })
		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(0)
		expect(client.postSnapshot).toHaveBeenCalled()
		// Snapshot 404 shares the 60s unavailable backoff — presence must not fire again yet.
		client.postPresence.mockClear()
		await vi.advanceTimersByTimeAsync(15_000)
		expect(client.postPresence).not.toHaveBeenCalled()
		bridge.dispose()
	})

	it("deactivates during command poll when eligibility is lost before fetch", async () => {
		const bridge = await activateEligibleBridge()
		provider.contextProxy.getProviderSettings.mockReturnValue({
			apiProvider: providerIdentifiers.openrouter,
		})
		client.getCommands.mockClear()
		await vi.advanceTimersByTimeAsync(2_000)
		expect(bridge.isActive()).toBe(false)
		expect(client.getCommands).not.toHaveBeenCalled()
		bridge.dispose()
	})

	it("ignores command poll results after dispose", async () => {
		let resolveCommands: (value: {
			ok: boolean
			status: number
			body: { commands: Array<{ commandId: string; type: string; payload?: { text?: string } }> }
		}) => void = () => {}
		client.getCommands.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveCommands = resolve
				}),
		)

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)
		expect(client.getCommands).toHaveBeenCalledTimes(1)

		bridge.dispose()
		resolveCommands({
			ok: true,
			status: 200,
			body: {
				commands: [{ commandId: "late-1", type: "message", payload: { text: "too late" } }],
			},
		})
		await Promise.resolve()
		await Promise.resolve()

		expect(api.sendMessage).not.toHaveBeenCalled()
		expect(client.ackCommand).not.toHaveBeenCalled()
	})

	it("does not start overlapping command polls while one is in flight", async () => {
		let resolveCommands: (value: { ok: boolean; status: number; body: { commands: [] } }) => void = () => {}
		client.getCommands.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveCommands = resolve
				}),
		)

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)
		expect(client.getCommands).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(2_000)
		expect(client.getCommands).toHaveBeenCalledTimes(1)

		resolveCommands({ ok: true, status: 200, body: { commands: [] } })
		await Promise.resolve()
		await Promise.resolve()

		await vi.advanceTimersByTimeAsync(2_000)
		expect(client.getCommands).toHaveBeenCalledTimes(2)
		bridge.dispose()
	})

	it("acks invalid commands from the poll and still runs the valid ones", async () => {
		useLiveTask()
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: {
				commands: [{ commandId: "good", type: "message", taskId: "task-1", payload: { text: "hi" } }],
				invalidCommandIds: ["bad"],
			},
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(client.ackCommand).toHaveBeenCalledWith({
			commandId: "bad",
			status: "failed",
			errorCode: "invalid_command",
		})
		expect(queueMessage).toHaveBeenCalledWith("hi", undefined, [{ text: "hi", source: "remote" }], { remote: true })
		bridge.dispose()
	})

	it("does not act on a poll whose session ends while its result is recorded", async () => {
		useLiveTask()
		const bridge = await activateEligibleBridge()
		const record = vi.spyOn(ZooRemoteServerWait.prototype, "record")
		client.getCommands.mockImplementationOnce(async () => {
			record.mockImplementationOnce(() => {
				void bridge.shutdown()
				return "success"
			})
			return { ok: true, status: 200, body: { commands: [], invalidCommandIds: ["bad"] } }
		})
		await vi.advanceTimersByTimeAsync(2_000)
		record.mockRestore()

		expect(client.getCommands).toHaveBeenCalledTimes(1)
		expect(bridge.isActive()).toBe(false)
		expect(client.ackCommand).not.toHaveBeenCalled()
	})

	it("applies a Stop that arrives with an invalid command, without waiting for the answer about that one", async () => {
		useLiveTask()
		client.ackCommand.mockImplementation(({ commandId }: { commandId: string }) =>
			commandId === "bad" ? new Promise(() => {}) : Promise.resolve({ ok: true, status: 200 }),
		)
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: {
				commands: [{ commandId: "stop", type: "cancel_task", taskId: "task-1" }],
				invalidCommandIds: ["bad"],
			},
		})

		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(api.cancelCurrentTask).toHaveBeenCalledTimes(1)
		expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "stop", status: "acked" })
		bridge.dispose()
	})

	it.each(["ended first", "shared again at once"])(
		"runs the next session's commands when one of the last session never finishes (%s)",
		async (order) => {
			useLiveTask()
			api.cancelCurrentTask.mockImplementation(() => new Promise(() => {}))
			const message = { commandId: "m", type: "message", taskId: "task-1", payload: { text: "hi" } }
			const deliver = (commands: object[]) =>
				client.getCommands.mockResolvedValueOnce({ ok: true, status: 200, body: { commands } })
			const bridge = await activateEligibleBridge()
			deliver([{ commandId: "stop", type: "cancel_task", taskId: "task-1" }, message])
			await vi.advanceTimersByTimeAsync(2_000)
			expect(api.cancelCurrentTask).toHaveBeenCalledTimes(1)
			expect(queueMessage).not.toHaveBeenCalled()

			const ended = bridge.setSessionActive(false)
			if (order === "ended first") await ended
			await bridge.setSessionActive(true, "task-1")
			// The server delivers the message again, because the last session never got to it.
			deliver([message])
			await vi.advanceTimersByTimeAsync(2_000)

			expect(queueMessage).toHaveBeenCalledTimes(1)
			expect(client.ackCommand).toHaveBeenCalledWith({ commandId: "m", status: "acked" })
			bridge.dispose()
		},
	)

	it.each([
		{ openNow: "task-1", result: "acked" },
		{ openNow: "task-2", result: "task_mismatch" },
	])(
		"a start that its own session never got to may close only the task from then, with $openNow open",
		async (row) => {
			useLiveTask()
			api.cancelCurrentTask.mockImplementation(() => new Promise(() => {}))
			const closes = vi.fn()
			provider.createTask.mockImplementation(async (...args: unknown[]) => {
				;(args[3] as { beforeReplace: () => void }).beforeReplace()
				closes()
				return useLiveTask({ taskId: "started" })
			})
			const start = { commandId: "s", type: "start_task", payload: { text: "go" } }
			const deliver = (commands: object[]) =>
				client.getCommands.mockResolvedValueOnce({ ok: true, status: 200, body: { commands } })
			const bridge = await activateEligibleBridge()
			deliver([{ commandId: "stop", type: "cancel_task", taskId: "task-1" }, start])
			await vi.advanceTimersByTimeAsync(2_000)
			expect(provider.createTask).not.toHaveBeenCalled()

			await bridge.setSessionActive(false)
			useLiveTask({ taskId: row.openNow })
			await bridge.setSessionActive(true, row.openNow)
			deliver([start])
			await vi.advanceTimersByTimeAsync(2_000)

			expect(closes).toHaveBeenCalledTimes(row.result === "acked" ? 1 : 0)
			const acks = client.ackCommand.mock.calls.filter(([ack]) => ack.commandId === "s")
			expect(acks.map(([ack]) => ack.errorCode ?? ack.status)).toEqual([row.result])
			bridge.dispose()
		},
	)

	it("shows the chat as it is when a resume fails after the open task closed", async () => {
		useLiveTask()
		api.resumeTask.mockRejectedValueOnce(new Error("The remote session ended"))
		const bridge = await activateEligibleBridge()
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "r", type: "resume_task", taskId: "task-1" }] },
		})
		provider.postStateToWebview.mockClear()
		await vi.advanceTimersByTimeAsync(2_000)
		expect(provider.postStateToWebview).toHaveBeenCalledTimes(1)
		expect(client.ackCommand).toHaveBeenCalledWith({
			commandId: "r",
			status: "failed",
			errorCode: "execution_failed",
			message: "The remote session ended",
		})
		bridge.dispose()
	})

	it("runs the next start after one whose task the user closed before it ran", async () => {
		useLiveTask()
		// The provider's own tests cover that it makes this call before it closes anything.
		type StartOptions = { beforeReplace: () => void }
		provider.createTask.mockImplementationOnce(async (...args: unknown[]) => {
			;(args[3] as StartOptions).beforeReplace()
			return Object.assign(useLiveTask({ taskId: "task-2" }), { abort: true })
		})
		provider.createTask.mockImplementationOnce(async (...args: unknown[]) => {
			;(args[3] as StartOptions).beforeReplace()
			return useLiveTask({ taskId: "task-3" })
		})
		const bridge = await activateEligibleBridge()
		const commands = ["closed", "next"].map((commandId) => ({
			commandId,
			type: "start_task",
			payload: { text: commandId },
		}))
		client.getCommands.mockResolvedValueOnce({ ok: true, status: 200, body: { commands } })
		// This shares the task that the first start opens, so only the order of the starts can refuse the second one.
		provider.emit(RooCodeEventName.TaskDelegated, "task-1", "task-2")
		await vi.advanceTimersByTimeAsync(2_000)
		expect(client.ackCommand.mock.calls.map(([ack]) => [ack.commandId, ack.errorCode ?? ack.status])).toEqual([
			["closed", "execution_failed"],
			["next", "acked"],
		])
		bridge.dispose()
	})

	it("reports a resume as failed when the user stopped the task before it was ready", async () => {
		useLiveTask()
		api.resumeTask.mockRejectedValueOnce(new OpenedTaskFailedError("task-1"))
		const bridge = await activateEligibleBridge()
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "r", type: "resume_task", taskId: "task-1" }] },
		})
		await vi.advanceTimersByTimeAsync(2_000)
		expect(client.ackCommand).toHaveBeenCalledWith({
			commandId: "r",
			status: "failed",
			errorCode: "execution_failed",
			message: "The task was stopped before it ran",
		})
		bridge.dispose()
	})

	it("does not stop the task when the session ends while the Stop is being prepared", async () => {
		useLiveTask()
		let prepared!: () => void
		const stopped = vi.fn()
		api.cancelCurrentTask.mockImplementation(async (beforeStop: () => void) => {
			await new Promise<void>((resolve) => (prepared = resolve))
			beforeStop()
			stopped()
		})
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "stop", type: "cancel_task", taskId: "task-1" }] },
		})
		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(2_000)

		await bridge.setSessionActive(false)
		prepared()
		await vi.advanceTimersByTimeAsync(0)

		expect(api.cancelCurrentTask).toHaveBeenCalledTimes(1)
		expect(stopped).not.toHaveBeenCalled()
		bridge.dispose()
	})

	function sentEvents() {
		return client.postEvents.mock.calls.flatMap(
			(call) => call[1] as { type: string; taskId: string; action?: string; message?: Record<string, unknown> }[],
		)
	}

	it("tells the dashboard when an ask is answered, from either side", async () => {
		const task = useLiveTask({ pendingAskTs: 42 })
		const bridge = await activateEligibleBridge()
		client.postEvents.mockClear()

		answerAsk(task)
		provider.emit(RooCodeEventName.TaskActive, "task-1")
		await vi.advanceTimersByTimeAsync(100)

		expect(sentEvents()).toEqual([
			expect.objectContaining({
				type: "message",
				taskId: "task-1",
				action: "updated",
				message: expect.objectContaining({ ts: 42, type: "ask", ask: "command", isAnswered: true }),
			}),
			expect.objectContaining({ type: "task_active", taskId: "task-1" }),
		])
		// The local transcript is left as it was.
		expect(task.clineMessages[0]).not.toHaveProperty("isAnswered")
		bridge.dispose()
	})

	it("drops a batch the server rejects so later events still arrive", async () => {
		client.postEvents.mockResolvedValueOnce({ ok: false, status: 400 })
		const bridge = await activateEligibleBridge()

		provider.emit(RooCodeEventName.TaskIdle, "task-1")
		await vi.advanceTimersByTimeAsync(100)
		provider.emit(RooCodeEventName.TaskCompleted, "task-1")
		await vi.advanceTimersByTimeAsync(100)

		expect(client.postEvents).toHaveBeenCalledTimes(2)
		expect(client.postEvents.mock.calls[1][1]).toEqual([expect.objectContaining({ type: "task_completed" })])
		bridge.dispose()
	})

	it("still sends the status that was in a batch the server rejected", async () => {
		client.postEvents.mockResolvedValueOnce({ ok: false, status: 400 })
		const bridge = await activateEligibleBridge()
		emitMessage(5, "rejected")
		provider.emit(RooCodeEventName.TaskCompleted, "task-1")
		await vi.advanceTimersByTimeAsync(1_000)

		expect(
			client.postEvents.mock.calls.map(([, events]) => events.map(({ type }: { type: string }) => type)),
		).toEqual([["message", "task_completed"], ["task_completed"]])
		bridge.dispose()
	})

	it.each([
		["", TaskStatus.Interactive],
		[" right after the ask is shown, while the task still counts as running", TaskStatus.Running],
	])("keeps an ask open when a copy of the task in an editor tab is answered%s", async (_when, taskStatus) => {
		const task = Object.assign(useLiveTask({ pendingAskTs: 42 }), { taskStatus })
		const bridge = await activateEligibleBridge()
		client.postEvents.mockClear()
		client.postSnapshot.mockClear()

		api.emit(RooCodeEventName.TaskAskResponded, "task-1")
		task.clineMessages = [...task.clineMessages]
		await vi.advanceTimersByTimeAsync(100)

		expect(sentEvents().filter(({ message }) => message)).toEqual([])
		expect(client.postSnapshot.mock.calls[0][0].messages[0]).not.toHaveProperty("isAnswered", true)
		bridge.dispose()
	})

	it("keeps the answered mark in a later snapshot", async () => {
		const task = useLiveTask({ pendingAskTs: 42 })
		const bridge = await activateEligibleBridge()
		answerAsk(task)
		await vi.advanceTimersByTimeAsync(100)
		client.postSnapshot.mockClear()

		task.clineMessages = [...task.clineMessages]
		await vi.advanceTimersByTimeAsync(100)
		const { messages } = client.postSnapshot.mock.calls[0][0]
		expect(messages[0]).toMatchObject({ ts: 42, isAnswered: true })
		expect(messages[1]).not.toHaveProperty("isAnswered", true)
		expect(task.clineMessages[0]).not.toHaveProperty("isAnswered")
		bridge.dispose()
	})

	it("marks the newest of two asks that were made in the same millisecond", async () => {
		const task = useLiveTask({ pendingAskTs: 42 })
		task.clineMessages = ["ask-0", "ask-1"].map((messageId) => ({ ...task.clineMessages[0], messageId }))
		const bridge = await activateEligibleBridge()
		client.postEvents.mockClear()
		client.postSnapshot.mockClear()

		answerAsk(task)
		task.clineMessages = [...task.clineMessages]
		await vi.advanceTimersByTimeAsync(100)

		expect(sentEvents().flatMap(({ message }) => message?.messageId ?? [])).toEqual(["ask-1"])
		const { messages } = client.postSnapshot.mock.calls[0][0]
		expect(messages[0]).not.toHaveProperty("isAnswered", true)
		expect(messages[1]).toMatchObject({ messageId: "ask-1", isAnswered: true })
		bridge.dispose()
	})

	it("sends the messages of a batch the server rejected again as a snapshot, once", async () => {
		const task = useLiveTask()
		const bridge = await activateEligibleBridge()
		client.postSnapshot.mockClear()
		client.postEvents.mockResolvedValueOnce({ ok: false, status: 400 })
		// New messages are added to the same list, so only the rejection makes a snapshot due.
		task.clineMessages.push({ ts: 5, type: "say", say: "text", text: "rejected" } as never)
		emitMessage(5, "rejected")
		await vi.advanceTimersByTimeAsync(5_000)

		expect(sentEvents().filter(({ message }) => message)).toHaveLength(1)
		expect(
			client.postSnapshot.mock.calls.map(([body]) => body.messages.map(({ ts }: { ts: number }) => ts)),
		).toEqual([[1, 5]])
		bridge.dispose()
	})

	it.each([
		["at once", { ok: false, status: 400 }],
		["after a retry", { ok: false, status: 500 }],
	])(
		"brings rejected messages back as a snapshot after the user left the task (rejected %s)",
		async (_when, first) => {
			const task = useLiveTask()
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(100)
			client.postSnapshot.mockClear()
			client.postEvents.mockResolvedValueOnce(first).mockResolvedValueOnce({ ok: false, status: 400 })
			task.clineMessages.push({ ts: 5, type: "say", say: "text", text: "rejected" } as never)
			emitMessage(5, "rejected")
			useLiveTask({ taskId: "private" })
			await vi.advanceTimersByTimeAsync(10_000)

			expect(
				client.postSnapshot.mock.calls.map(([body]) => [
					body.taskId,
					body.messages.map(({ ts }: { ts: number }) => ts),
				]),
			).toEqual([["task-1", [1, 5]]])
			bridge.dispose()
		},
	)

	it("splits large event batches into requests under the size budget", async () => {
		const bridge = await activateEligibleBridge()
		client.postEvents.mockClear()
		const big = "x".repeat(40_000)
		for (let index = 0; index < 60; index += 1) {
			provider.emit(RooCodeEventName.Message, {
				taskId: "task-1",
				action: "created",
				message: { ts: index, type: "say", say: "text", text: big, reasoning: big, partial: false },
			})
		}
		await vi.advanceTimersByTimeAsync(100)

		for (const call of client.postEvents.mock.calls) {
			expect(JSON.stringify(call[1]).length).toBeLessThanOrEqual(1_500_000)
		}
		// A larger budget would pack more events into each request.
		expect(client.postEvents.mock.calls.map((call) => call[1].length)).toEqual(BATCH_SIZES_UNDER_BUDGET)
		expect(sentEvents()).toHaveLength(60)
		bridge.dispose()
	})

	it("brings a task started from the dashboard into the session", async () => {
		useLiveTask({ taskId: "task-1" })
		provider.createTask.mockImplementation(async () => {
			provider.getCurrentTask.mockReturnValue({
				taskId: "task-new",
				clineMessages: [{ ts: 1, type: "say", say: "text", text: "new work" }],
			})
			return { taskId: "task-new" }
		})
		client.getCommands.mockResolvedValueOnce({
			ok: true,
			status: 200,
			body: { commands: [{ commandId: "s1", type: "start_task", payload: { text: "new work" } }] },
		})

		const bridge = await activateEligibleBridge()
		client.postSnapshot.mockClear()
		await vi.advanceTimersByTimeAsync(2_000)

		expect(client.postSnapshot).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task-new" }))
		expect(client.postPresence).toHaveBeenLastCalledWith(expect.objectContaining({ taskId: "task-new" }))
		provider.emit(RooCodeEventName.TaskIdle, "task-new")
		await vi.advanceTimersByTimeAsync(100)
		expect(sentEvents()).toContainEqual(expect.objectContaining({ type: "task_idle", taskId: "task-new" }))
		bridge.dispose()
	})

	it.each(["abort", "abandoned"])(
		"does not share a task started from the dashboard that the user closes while the chat is reset (%s)",
		async (closed) => {
			useLiveTask()
			// The new task is already open while the chat is reset, so the user can close it there.
			const task: { taskId: string; abort?: boolean; abandoned?: boolean } = { taskId: "task-new" }
			provider.postMessageToWebview.mockImplementation(async ({ invoke }: { invoke?: string }) => {
				if (invoke === "newChat") Object.assign(task, { [closed]: true })
			})
			provider.createTask.mockImplementation(async (...args: unknown[]) => {
				provider.getCurrentTask.mockReturnValue(task)
				await (args[3] as { beforeRun: (task: unknown) => Promise<void> }).beforeRun(task)
				return task
			})
			client.getCommands.mockResolvedValueOnce({
				ok: true,
				status: 200,
				body: { commands: [{ commandId: "s1", type: "start_task", payload: { text: "new work" } }] },
			})
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(2_000)

			expect(provider.createTask).toHaveBeenCalledTimes(1)
			expect(task).toEqual({ taskId: "task-new", [closed]: true })
			expect(isZooRemoteControlTaskConsented("task-new")).toBe(false)
			expect(isZooRemoteControlTaskConsented("task-1")).toBe(true)
			expect(client.ackCommand).toHaveBeenCalledTimes(1)
			expect(client.ackCommand).toHaveBeenCalledWith(
				expect.objectContaining({ commandId: "s1", status: "failed", errorCode: "execution_failed" }),
			)
			bridge.dispose()
		},
	)

	it("follows subtasks of the task the user opted in", async () => {
		useLiveTask({ taskId: "task-1" })
		const bridge = await activateEligibleBridge()
		client.postSnapshot.mockClear()

		provider.getCurrentTask.mockReturnValue({
			taskId: "child-1",
			clineMessages: [{ ts: 5, type: "say", say: "text", text: "child" }],
		})
		provider.emit(RooCodeEventName.TaskDelegated, "task-1", "child-1")
		provider.emit(RooCodeEventName.TaskDelegated, "unrelated", "child-2")
		// An editor tab with a copy of the shared task reports its subtasks through the API only.
		api.emit(RooCodeEventName.TaskDelegated, "task-1", "editor-child")
		await vi.advanceTimersByTimeAsync(0)
		provider.emit(RooCodeEventName.TaskIdle, "child-1")
		provider.emit(RooCodeEventName.TaskIdle, "child-2")
		provider.emit(RooCodeEventName.TaskIdle, "editor-child")
		await vi.advanceTimersByTimeAsync(100)

		expect(client.postSnapshot).toHaveBeenCalledWith(expect.objectContaining({ taskId: "child-1" }))
		const idle = sentEvents().filter((event) => event.type === "task_idle")
		expect(idle.map((event) => event.taskId)).toEqual(["child-1"])
		bridge.dispose()
	})

	it("ignores what a copy of the shared task does in an editor tab, which only the API reports", async () => {
		useLiveTask({ pendingAskTs: 42 })
		const bridge = await activateEligibleBridge()
		client.postEvents.mockClear()

		const message = { ts: 50, type: "say", say: "text", text: "written in the editor copy" }
		api.emit(RooCodeEventName.TaskAskResponded, "task-1")
		api.emit(RooCodeEventName.TaskActive, "task-1")
		api.emit(RooCodeEventName.Message, { taskId: "task-1", action: "created", message })
		api.emit(RooCodeEventName.TaskModeSwitched, "task-1", "ask")
		api.emit(RooCodeEventName.TaskCompleted, "task-1")
		api.emit(RooCodeEventName.TaskAborted, "task-1")
		await vi.advanceTimersByTimeAsync(200)
		expect(client.postEvents).not.toHaveBeenCalled()

		provider.emit(RooCodeEventName.TaskActive, "task-1")
		await vi.advanceTimersByTimeAsync(100)
		expect(client.postEvents.mock.calls.flatMap(([, events]) => events)).toMatchObject([{ type: "task_active" }])
		bridge.dispose()
	})

	it("shows the session in the task header only for opted-in tasks", async () => {
		useLiveTask({ taskId: "task-1" })
		const bridge = await activateEligibleBridge()
		expect(isZooRemoteControlTaskConsented("task-1")).toBe(true)
		expect(isZooRemoteControlTaskConsented("task-2")).toBe(false)

		await bridge.setSessionActive(false)
		expect(isZooRemoteControlTaskConsented("task-1")).toBe(false)
		bridge.dispose()
	})
	describe("consent belongs to the account and provider it was given under", () => {
		it("ends the session when another account signs in, without telling that account", async () => {
			useLiveTask({ taskId: "task-1" })
			const bridge = await activateEligibleBridge()
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			client.postPresence.mockClear()

			vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_other_account")
			fireTokenChange()
			await vi.advanceTimersByTimeAsync(0)

			expect(bridge.isActive()).toBe(false)
			expect(isZooRemoteControlTaskConsented("task-1")).toBe(false)
			expect(client.postPresence).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(60_000)
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			bridge.dispose()
		})

		it.each([
			["presence", 401],
			["events", 403],
		] as const)("keeps a new account's session when a late %s answer refuses the old one", async (kind, status) => {
			const bridge = await activateEligibleBridge()
			let refuse!: () => void
			const late = new Promise((resolve) => (refuse = () => resolve({ ok: false, status })))
			if (kind === "events") provider.emit(RooCodeEventName.TaskIdle, "task-1")
			client[kind === "events" ? "postEvents" : "postPresence"].mockReturnValueOnce(late)
			// A presence sent by a sync also holds back the syncs that follow it.
			if (kind === "presence") provider.emit(RooCodeEventName.ProviderProfileChanged)
			await vi.advanceTimersByTimeAsync(1_000)
			expect(client[kind === "events" ? "postEvents" : "postPresence"]).toHaveBeenCalled()

			vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_other_account")
			provider.getCurrentTask.mockReturnValue({ taskId: "task-1" })
			client.postPresence.mockClear()
			// The user shares again before the sync that ends the old session has run.
			fireTokenChange()
			const started = bridge.setSessionActive(true, "task-1")
			refuse()
			await vi.advanceTimersByTimeAsync(0)
			await started

			expect(bridge.isActive()).toBe(true)
			expect(bridge.isSessionActive()).toBe(true)
			expect(client.postPresence).toHaveBeenCalledWith(expect.objectContaining({ online: true }))
			expect(client.postPresence).not.toHaveBeenCalledWith(expect.objectContaining({ online: false }))
			// The session runs on the new account's token, so ending it tells that account.
			await bridge.setSessionActive(false)
			expect(client.postPresence).toHaveBeenLastCalledWith(expect.objectContaining({ online: false }))
			bridge.dispose()
		})

		it("ends the session when the profile in use is saved with another provider, which no event reports", async () => {
			const bridge = await activateEligibleBridge()
			provider.contextProxy.getProviderSettings.mockReturnValue({ apiProvider: providerIdentifiers.openrouter })
			emitMessage(5, "sent to another provider")
			await vi.advanceTimersByTimeAsync(100)
			expect(isZooRemoteControlTaskConsented("task-1")).toBe(false)
			expect(bridge.isActive()).toBe(false)

			provider.contextProxy.getProviderSettings.mockReturnValue({ apiProvider: providerIdentifiers.zooGateway })
			provider.emit(RooCodeEventName.ProviderProfileChanged)
			await vi.advanceTimersByTimeAsync(60_000)
			expect(bridge.isActive()).toBe(false)
			expect(client.postEvents).not.toHaveBeenCalled()
			bridge.dispose()
		})

		it("sends what happens right after a new account shares, even while the old session is still ending", async () => {
			const bridge = await activateEligibleBridge()
			type Result = { ok: boolean; status: number }
			let finishSync!: (result: Result) => void
			let finishUpload!: (result: Result) => void
			client.postPresence.mockReturnValueOnce(new Promise((resolve) => (finishSync = resolve)))
			client.postEvents.mockReturnValueOnce(new Promise((resolve) => (finishUpload = resolve)))
			provider.emit(RooCodeEventName.ProviderProfileChanged)
			provider.emit(RooCodeEventName.TaskIdle, "task-1")
			await vi.advanceTimersByTimeAsync(100)
			expect(client.postEvents).toHaveBeenCalledTimes(1)

			vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_other_account")
			fireTokenChange()
			const runState = { phase: "completed" }
			provider.getCurrentTask.mockReturnValue({ taskId: "task-1", taskStatus: TaskStatus.Running, runState })
			const started = bridge.setSessionActive(true, "task-1")
			provider.emit(RooCodeEventName.TaskCompleted, "task-1")
			finishSync({ ok: true, status: 200 })
			await started
			finishUpload({ ok: true, status: 200 })
			await vi.advanceTimersByTimeAsync(1_000)

			expect(sentEvents().map(({ type }) => type)).toEqual(["task_idle", "task_completed"])
			bridge.dispose()
		})

		it("keeps the session of the next task when a late answer refuses a request of the previous one", async () => {
			const bridge = await activateEligibleBridge()
			let refuse!: (result: { ok: boolean; status: number }) => void
			client.postEvents.mockReturnValueOnce(new Promise((resolve) => (refuse = resolve)))
			provider.emit(RooCodeEventName.TaskIdle, "task-1")
			await vi.advanceTimersByTimeAsync(100)
			expect(client.postEvents).toHaveBeenCalledTimes(1)

			provider.getCurrentTask.mockReturnValue({ taskId: "task-2" })
			await bridge.setSessionActive(true, "task-2")
			refuse({ ok: false, status: 403 })
			await vi.advanceTimersByTimeAsync(0)

			expect(bridge.isActive()).toBe(true)
			expect(isZooRemoteControlTaskConsented("task-2")).toBe(true)
			bridge.dispose()
		})

		it("shows at once that sharing ended, while a slow request still holds back the teardown", async () => {
			const bridge = await activateEligibleBridge()
			client.postPresence.mockReturnValueOnce(new Promise(() => {}))
			provider.emit(RooCodeEventName.ProviderProfileChanged)
			await vi.advanceTimersByTimeAsync(0)
			provider.postStateToWebview.mockClear()

			void bridge.setSessionActive(false)
			expect(bridge.isSessionActive()).toBe(false)
			expect(provider.postStateToWebview).toHaveBeenCalledTimes(1)
			bridge.dispose()
		})

		it("ends the session on sign-out without waiting for the next presence", async () => {
			const bridge = await activateEligibleBridge()
			vi.mocked(getCachedZooCodeToken).mockReturnValue("")
			fireTokenChange()
			await vi.advanceTimersByTimeAsync(0)

			expect(bridge.isActive()).toBe(false)
			expect(isZooRemoteControlTaskConsented("task-1")).toBe(false)

			// Signing back in does not share the task again; the user opts in again.
			vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
			fireTokenChange()
			await vi.advanceTimersByTimeAsync(0)
			expect(bridge.isActive()).toBe(false)
			bridge.dispose()
		})

		it("ends the session when the profile leaves Zoo Gateway, posting nothing online for the new provider", async () => {
			const bridge = await activateEligibleBridge()
			client.postPresence.mockClear()

			provider.contextProxy.getProviderSettings.mockReturnValue({ apiProvider: providerIdentifiers.openrouter })
			provider.emit(RooCodeEventName.ProviderProfileChanged)
			await vi.advanceTimersByTimeAsync(0)

			expect(bridge.isActive()).toBe(false)
			expect(isZooRemoteControlTaskConsented("task-1")).toBe(false)
			expect(client.postPresence.mock.calls.map((call) => call[0].online)).toEqual([false])
			bridge.dispose()
		})

		it("ends the session when the profile leaves Zoo Gateway and comes straight back during a sync", async () => {
			useLiveTask({ taskId: "task-1" })
			const bridge = await activateEligibleBridge()
			let finishSync!: (result: { ok: boolean; status: number }) => void
			client.postPresence.mockReturnValueOnce(new Promise((resolve) => (finishSync = resolve)))
			provider.emit(RooCodeEventName.ProviderProfileChanged)
			await vi.advanceTimersByTimeAsync(0)

			for (const apiProvider of [providerIdentifiers.openrouter, providerIdentifiers.zooGateway]) {
				provider.contextProxy.getProviderSettings.mockReturnValue({ apiProvider })
				provider.emit(RooCodeEventName.ProviderProfileChanged)
			}
			finishSync({ ok: true, status: 200 })
			await vi.advanceTimersByTimeAsync(0)

			expect(isZooRemoteControlTaskConsented("task-1")).toBe(false)
			expect(bridge.isActive()).toBe(false)
			bridge.dispose()
		})

		it("posts no presence when requests start to wait while the picker state is read", async () => {
			let releaseState!: (state: unknown) => void
			const bridge = await activateEligibleBridge()
			Object.assign(provider, {
				getState: vi.fn(() => new Promise((resolve) => (releaseState = resolve))),
			})
			client.postPresence.mockClear()
			provider.emit(RooCodeEventName.ProviderProfileChanged)
			await vi.advanceTimersByTimeAsync(0)

			client.postEvents.mockResolvedValue({ ok: false, status: 503 })
			provider.emit(RooCodeEventName.TaskIdle, "task-1")
			await vi.advanceTimersByTimeAsync(100)
			expect(client.postEvents).toHaveBeenCalled()
			releaseState({ mode: "code", customModes: [], apiConfiguration: {} })
			await vi.advanceTimersByTimeAsync(0)

			expect(client.postPresence).not.toHaveBeenCalled()
			bridge.dispose()
		})

		it("posts no online presence when the session ends while the picker state is read", async () => {
			let releaseState!: (state: unknown) => void
			const bridge = await activateEligibleBridge()
			Object.assign(provider, {
				getState: vi.fn(() => new Promise((resolve) => (releaseState = resolve))),
			})
			client.postPresence.mockClear()

			await vi.advanceTimersByTimeAsync(15_000)
			await bridge.setSessionActive(false)
			releaseState({ mode: "code", customModes: [], apiConfiguration: {} })
			await vi.advanceTimersByTimeAsync(0)

			expect(client.postPresence.mock.calls.map((call) => call[0].online)).toEqual([false])
			bridge.dispose()
		})
	})

	it("shares a subtask that opens while the session still waits for the one before it to end", async () => {
		useLiveTask()
		const bridge = await activateEligibleBridge()
		let finish!: (result: { ok: boolean; status: number }) => void
		client.postPresence.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
		const ended = bridge.setSessionActive(false)
		await vi.advanceTimersByTimeAsync(0)
		const started = bridge.setSessionActive(true, "task-1")
		useLiveTask({ taskId: "child-1" })
		provider.emit(RooCodeEventName.TaskDelegated, "task-1", "child-1")
		client.postSnapshot.mockClear()

		finish({ ok: true, status: 200 })
		await Promise.all([ended, started])
		await vi.advanceTimersByTimeAsync(200)
		expect(client.postSnapshot.mock.calls.map(([body]) => body.taskId)).toEqual(["task-1", "child-1"])
		bridge.dispose()
		expect(provider.listenerCount(RooCodeEventName.TaskDelegated)).toBe(0)
	})

	it("lets the user end a session whose first request is still on its way", async () => {
		useLiveTask()
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
		provider.contextProxy.getProviderSettings.mockReturnValue({ apiProvider: providerIdentifiers.zooGateway })
		client.postPresence.mockReturnValueOnce(new Promise(() => {}))
		const sharedWhenShown: boolean[] = []
		provider.postStateToWebview.mockImplementation(async () => {
			sharedWhenShown.push(isZooRemoteControlTaskConsented("task-1"))
		})
		const bridge = createBridge()
		void bridge.setSessionActive(true, "task-1")
		await vi.advanceTimersByTimeAsync(0)
		expect(sharedWhenShown).toContain(true)
		bridge.dispose()
	})

	describe("moving the session to another task", () => {
		it("uploads no further batch of the first task once sharing moved during an upload", async () => {
			const bridge = await activateEligibleBridge()
			let finish!: (result: { ok: boolean; status: number }) => void
			client.postEvents.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
			for (let ts = 0; ts < 60; ts += 1) emitMessage(ts, "x".repeat(80_000))
			await vi.advanceTimersByTimeAsync(100)
			expect(client.postEvents).toHaveBeenCalledTimes(1)
			expect(sentEvents().length).toBeLessThan(60)
			client.postEvents.mockClear()

			useLiveTask({ taskId: "task-2" })
			await bridge.setSessionActive(true, "task-2")
			provider.emit(RooCodeEventName.TaskIdle, "task-2")
			finish({ ok: true, status: 200 })
			await vi.advanceTimersByTimeAsync(1_000)

			expect(new Set(sentEvents().map((event) => event.taskId))).toEqual(new Set(["task-2"]))
			bridge.dispose()
		})

		it("uploads nothing queued for the task that is no longer shared, and sends the new task's history", async () => {
			const bridge = await activateEligibleBridge()
			client.postEvents.mockResolvedValue({ ok: false, status: 503 })
			provider.emit(RooCodeEventName.TaskIdle, "task-1")
			await vi.advanceTimersByTimeAsync(100)
			client.postEvents.mockClear()
			client.postEvents.mockResolvedValue({ ok: true, status: 200 })
			client.postSnapshot.mockClear()

			const task2 = useLiveTask({ taskId: "task-2" })
			task2.clineMessages.push({ ts: 5, type: "say", say: "text", text: "second task", partial: false } as never)
			await bridge.setSessionActive(true, "task-2")
			provider.emit(RooCodeEventName.TaskIdle, "task-2")
			await vi.advanceTimersByTimeAsync(1_100)

			expect(new Set(sentEvents().map((event) => event.taskId))).toEqual(new Set(["task-2"]))
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			expect(client.postSnapshot).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task-2" }))
			bridge.dispose()
		})
	})

	/** Like a real task, which adds a message to its transcript before it reports it. */
	function emitMessage(ts: number, text = `m${ts}`, taskId = "task-1") {
		const message = { ts, type: "say", say: "text", text, partial: false }
		type OpenTask = { taskId: string; clineMessages?: { ts: number }[] }
		const task = (provider.getCurrentTask as () => OpenTask | undefined)()
		if (task?.taskId === taskId && task.clineMessages?.every((current) => current.ts !== ts)) {
			task.clineMessages.push(message)
		}
		provider.emit(RooCodeEventName.Message, { taskId, action: "created", message })
	}

	describe("starting a session", () => {
		it("reports a started session as started when only the chat refresh fails", async () => {
			useLiveTask()
			const bridge = await activateEligibleBridge()
			provider.postStateToWebview.mockRejectedValue(new Error("disk error"))

			await expect(bridge.setSessionActive(true, "task-1")).resolves.toBeUndefined()

			expect(bridge.isActive()).toBe(true)
			expect(isZooRemoteControlTaskConsented("task-1")).toBe(true)
			bridge.dispose()
		})

		it.each([401, 403])("rejects when the server refuses the account with %s", async (status) => {
			vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
			provider.contextProxy.getProviderSettings.mockReturnValue({ apiProvider: providerIdentifiers.zooGateway })
			useLiveTask()
			client.postPresence.mockResolvedValue({ ok: false, status })
			const bridge = createBridge()

			await expect(bridge.setSessionActive(true, "task-1")).rejects.toThrow("could not start")
			expect(bridge.isSessionActive()).toBe(false)
			expect(client.postSnapshot).not.toHaveBeenCalled()
			bridge.dispose()
		})

		it("rejects and keeps nothing shared when the provider is not Zoo Gateway", async () => {
			vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
			useLiveTask()
			const bridge = createBridge()

			await expect(bridge.setSessionActive(true, "task-1")).rejects.toThrow("could not start")
			expect(isZooRemoteControlTaskConsented("task-1")).toBe(false)
			bridge.dispose()
		})

		it("does not report a failure when the user ends the session while it is starting", async () => {
			vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
			provider.contextProxy.getProviderSettings.mockReturnValue({ apiProvider: providerIdentifiers.zooGateway })
			useLiveTask()
			const bridge = createBridge()

			const started = bridge.setSessionActive(true, "task-1")
			const ended = bridge.setSessionActive(false)
			await expect(Promise.all([started, ended])).resolves.toBeDefined()
			expect(bridge.isActive()).toBe(false)
			bridge.dispose()
		})

		it("stops sharing at once when the user ends the session while its first request is on its way", async () => {
			vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
			provider.contextProxy.getProviderSettings.mockReturnValue({ apiProvider: providerIdentifiers.zooGateway })
			useLiveTask()
			let answer!: (result: { ok: boolean; status: number }) => void
			client.postPresence.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
			const bridge = createBridge()

			const started = bridge.setSessionActive(true, "task-1")
			await vi.advanceTimersByTimeAsync(0)
			expect(client.postPresence).toHaveBeenCalledTimes(1)
			const ended = bridge.setSessionActive(false)
			expect(bridge.isSessionActive()).toBe(false)
			expect(isZooRemoteControlTaskConsented("task-1")).toBe(false)
			emitMessage(5)
			await vi.advanceTimersByTimeAsync(1_000)
			expect(client.postEvents).not.toHaveBeenCalled()
			expect(client.postSnapshot).not.toHaveBeenCalled()

			answer({ ok: true, status: 200 })
			await expect(Promise.all([started, ended])).resolves.toBeDefined()
			expect(bridge.isActive()).toBe(false)
			expect(client.postPresence).toHaveBeenLastCalledWith(expect.objectContaining({ online: false }))
			bridge.dispose()
		})
	})

	it("sends nothing under a new account while an earlier sync is still waiting", async () => {
		useLiveTask()
		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(100)
		client.postEvents.mockClear()
		client.postPresence.mockReturnValue(new Promise(() => {}))
		provider.emit(RooCodeEventName.ProviderProfileChanged)
		await vi.advanceTimersByTimeAsync(0)
		client.postSnapshot.mockClear()

		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_other_account")
		fireTokenChange()
		client.postPresence.mockClear()
		emitMessage(5)
		useLiveTask()
		await vi.advanceTimersByTimeAsync(16_000)

		expect(client.postEvents).not.toHaveBeenCalled()
		expect(client.postSnapshot).not.toHaveBeenCalled()
		expect(client.postPresence).not.toHaveBeenCalled()
		bridge.dispose()
	})

	it.each([
		["another account signs in", false],
		["the user ends the session and another account signs in", true],
	])("uploads nothing queued before %s, even when the same task is shared again", async (_name, endFirst) => {
		useLiveTask({ taskId: "task-1" })
		const bridge = await activateEligibleBridge()
		await vi.advanceTimersByTimeAsync(100)
		client.postEvents.mockClear()
		// A presence still on its way holds back the sync that would end the old session.
		client.postPresence.mockReturnValue(new Promise(() => {}))
		provider.emit(RooCodeEventName.ProviderProfileChanged)
		await vi.advanceTimersByTimeAsync(0)
		provider.emit(RooCodeEventName.TaskIdle, "task-1")

		if (endFirst) void bridge.setSessionActive(false)
		vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_other_account")
		fireTokenChange()
		void bridge.setSessionActive(true, "task-1")
		useLiveTask({ taskId: "task-2" })
		await vi.advanceTimersByTimeAsync(1_000)
		// Only the new session's own status, not the idle event queued before.
		expect(sentEvents().map(({ type }) => type)).toEqual(["task_active"])

		// Sharing itself still works: what happens from here on is sent.
		provider.emit(RooCodeEventName.TaskCompleted, "task-1")
		await vi.advanceTimersByTimeAsync(1_000)
		expect(sentEvents().map(({ type }) => type)).toEqual(["task_active", "task_completed"])
		bridge.dispose()
	})

	it("does not start again when the profile changes while shutdown is telling the dashboard", async () => {
		useLiveTask()
		const bridge = await activateEligibleBridge()
		let finish!: (result: { ok: boolean; status: number }) => void
		client.postPresence.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))

		const stopped = bridge.shutdown()
		provider.emit(RooCodeEventName.ProviderProfileChanged)
		await vi.advanceTimersByTimeAsync(0)
		expect(bridge.isActive()).toBe(false)
		finish({ ok: true, status: 200 })
		await stopped

		expect(provider.listenerCount(RooCodeEventName.Message)).toBe(0)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("waits at shutdown for the offline notice of a session that is already ending", async () => {
		useLiveTask()
		const bridge = await activateEligibleBridge()
		let finish!: (result: { ok: boolean; status: number }) => void
		client.postPresence.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
		void bridge.setSessionActive(false)
		await vi.advanceTimersByTimeAsync(0)
		expect(bridge.isActive()).toBe(false)

		const stopped = vi.fn()
		const shutdown = bridge.shutdown().then(stopped)
		await vi.advanceTimersByTimeAsync(0)
		expect(stopped).not.toHaveBeenCalled()
		finish({ ok: true, status: 200 })
		await shutdown
		expect(stopped).toHaveBeenCalledOnce()
	})

	it("publishes the new mode once it is stored", async () => {
		const bridge = await activateEligibleBridge()
		const state = { mode: "code", customModes: [], apiConfiguration: {} }
		Object.assign(provider, { getState: vi.fn(async () => ({ ...state })) })
		client.postPresence.mockClear()

		provider.emit(RooCodeEventName.TaskModeSwitched, "task-1", "ask")
		await vi.advanceTimersByTimeAsync(0)
		expect(client.postPresence).not.toHaveBeenCalled()
		state.mode = "ask"
		provider.emit(RooCodeEventName.ModeChanged, "ask")
		await vi.advanceTimersByTimeAsync(0)
		expect(client.postPresence.mock.calls.map(([body]) => body.mode)).toEqual(["ask"])
		bridge.dispose()
	})

	it.each([
		["the shared task's own model and mode", "task-1", "model-of-task", "architect", {}],
		["the selected model and mode while another task is open", "task-2", "model-of-profile", "code", {}],
		["the default model for an unset one", "task-1", defaultModel, "architect", { zooGatewayModelId: undefined }],
		["the default model for an empty one", "task-1", defaultModel, "architect", { zooGatewayModelId: "" }],
		[
			"no model of another provider",
			"task-1",
			undefined,
			"architect",
			{ apiProvider: providerIdentifiers.openrouter },
		],
	])("tells the dashboard %s", async (_name, open, modelId, mode, taskProfile) => {
		const profile = { apiProvider: providerIdentifiers.zooGateway }
		useLiveTask({ taskId: "task-1" })
		const bridge = await activateEligibleBridge()
		Object.assign(provider, {
			getState: vi.fn(async () => ({
				mode: "code",
				customModes: [],
				apiConfiguration: { ...profile, zooGatewayModelId: "model-of-profile" },
			})),
		})
		Object.assign(useLiveTask({ taskId: open }), {
			apiConfiguration: { ...profile, zooGatewayModelId: "model-of-task", ...taskProfile },
			taskMode: "architect",
		})
		client.postPresence.mockClear()
		provider.emit(RooCodeEventName.ModeChanged, "code")
		await vi.advanceTimersByTimeAsync(0)

		expect(client.postPresence).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelId, mode }))
		bridge.dispose()
	})

	it("shows the connection state again when the chat could not be refreshed", async () => {
		useLiveTask()
		const bridge = await activateEligibleBridge()
		client.postPresence.mockResolvedValue({ ok: false, status: 404 })
		provider.postStateToWebview.mockClear()
		provider.postStateToWebview.mockRejectedValueOnce(new Error("disk error"))

		await vi.advanceTimersByTimeAsync(15_000)
		expect(provider.postStateToWebview).toHaveBeenCalledTimes(1)
		await vi.advanceTimersByTimeAsync(75_000)
		// Shown on the next result, and not repeated once the chat has it.
		expect(provider.postStateToWebview).toHaveBeenCalledTimes(2)
		bridge.dispose()
	})

	it("keeps custom modes within the limits of a presence update", async () => {
		const bridge = await activateEligibleBridge()
		const long = "x".repeat(600)
		const customModes = [
			{ slug: "s".repeat(65), name: "Too long to name", roleDefinition: "r", groups: [] },
			{ slug: "long", name: long, description: long, roleDefinition: "r", groups: [] },
			...Array.from({ length: 120 }, (_, i) => ({ slug: `m${i}`, name: "m", roleDefinition: "r", groups: [] })),
		]
		Object.assign(provider, {
			getState: vi.fn(async () => ({ mode: "s".repeat(65), customModes, apiConfiguration: {} })),
		})
		client.postPresence.mockClear()
		provider.emit(RooCodeEventName.ModeChanged, "long")
		await vi.advanceTimersByTimeAsync(0)

		const { mode, modes } = client.postPresence.mock.calls[0][0]
		expect(mode).toBeUndefined()
		expect(modes).toHaveLength(100)
		expect(modes.some((entry: { slug: string }) => entry.slug.length > 64)).toBe(false)
		const trimmed = modes.find((entry: { slug: string }) => entry.slug === "long")
		expect([trimmed.name.length, trimmed.description.length]).toEqual([120, 500])
		bridge.dispose()
	})

	describe("snapshots and events in order", () => {
		it("holds events while a snapshot is on its way, then sends only what it did not cover", async () => {
			const task = useLiveTask({ pendingAskTs: 42 })
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(100)
			client.postEvents.mockClear()
			client.postSnapshot.mockClear()
			let finish!: (result: { ok: boolean; status: number }) => void
			client.postSnapshot.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))

			// A rewind installs a new list while events about the old one are still queued.
			emitMessage(43, "older text")
			emitMessage(99, "rewound away")
			answerAsk(task)
			provider.emit(RooCodeEventName.TaskActive, "task-1")
			task.clineMessages = [...task.clineMessages]
			await vi.advanceTimersByTimeAsync(100)
			emitMessage(50, "newer")
			await vi.advanceTimersByTimeAsync(300)
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			expect(client.postEvents).not.toHaveBeenCalled()

			finish({ ok: true, status: 200 })
			await vi.advanceTimersByTimeAsync(100)
			expect(sentEvents().map((event) => event.message?.ts ?? event.type)).toEqual([42, "task_active", 50])
			expect(sentEvents()[0].message).toMatchObject({ ts: 42, isAnswered: true })
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			bridge.dispose()
		})

		it("keeps events queued when a pause starts while a snapshot is on its way", async () => {
			const task = useLiveTask()
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(100)
			client.postEvents.mockClear()
			let finish!: (result: { ok: boolean; status: number }) => void
			client.postSnapshot.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
			provider.emit(RooCodeEventName.TaskIdle, "task-1")
			task.clineMessages = [...task.clineMessages]
			await vi.advanceTimersByTimeAsync(100)
			client.postPresence.mockResolvedValueOnce({ ok: false, status: 404 })
			await vi.advanceTimersByTimeAsync(15_000)

			finish({ ok: true, status: 200 })
			await vi.advanceTimersByTimeAsync(55_000)
			expect(client.postEvents).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(6_000)
			expect(sentEvents().map((event) => event.type)).toEqual(["task_idle"])
			bridge.dispose()
		})

		it("keeps the remaining batches queued, in order, when a pause starts between two uploads", async () => {
			const bridge = await activateEligibleBridge()
			let finish!: (result: { ok: boolean; status: number }) => void
			client.postEvents.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
			for (let ts = 0; ts < 60; ts += 1) emitMessage(ts, "x".repeat(80_000))
			await vi.advanceTimersByTimeAsync(100)
			client.postPresence.mockResolvedValueOnce({ ok: false, status: 402 })
			await vi.advanceTimersByTimeAsync(15_000)

			finish({ ok: true, status: 200 })
			await vi.advanceTimersByTimeAsync(25_000)
			expect(client.postEvents).toHaveBeenCalledTimes(1)
			await vi.advanceTimersByTimeAsync(6_000)
			expect(client.postEvents).toHaveBeenCalledTimes(2)
			expect(sentEvents().map((event) => event.message?.ts)).toEqual(Array.from({ length: 60 }, (_, ts) => ts))
			bridge.dispose()
		})

		it("does not send messages that a rewind removed while an earlier batch was uploading", async () => {
			const task = useLiveTask()
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(100)
			client.postEvents.mockClear()
			client.postSnapshot.mockClear()
			let finish!: (result: { ok: boolean; status: number }) => void
			client.postEvents.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
			for (let ts = 1_000; ts < 1_060; ts += 1) emitMessage(ts, "x".repeat(80_000))
			provider.emit(RooCodeEventName.TaskIdle, "task-1")
			await vi.advanceTimersByTimeAsync(100)
			const uploaded = sentEvents().length
			expect(uploaded).toBeLessThan(60)

			task.clineMessages = task.clineMessages.slice(0, 1)
			finish({ ok: true, status: 200 })
			await vi.advanceTimersByTimeAsync(300)
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			// The snapshot replaces the removed messages; the status is not in it, so it still goes out.
			const later = sentEvents().slice(uploaded)
			expect(later.map((event) => event.message?.ts ?? event.type)).toEqual(["task_idle"])
			bridge.dispose()
		})

		it("does not send a message whose event comes after the user deleted it", async () => {
			const task = useLiveTask()
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(100)
			client.postEvents.mockClear()
			client.postSnapshot.mockClear()
			const [first] = task.clineMessages
			const deleted = { ts: 50, type: "say", say: "text", text: "secret", messageId: "deleted" }
			// The task reports a message only after the chat got it, and the user deletes it in between.
			task.clineMessages.push(deleted)
			task.clineMessages = [first]
			await vi.advanceTimersByTimeAsync(1_000)
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)

			for (const partial of [true, false]) {
				const message = { ...deleted, partial }
				provider.emit(RooCodeEventName.Message, { taskId: "task-1", action: "created", message })
			}
			emitMessage(60)
			await vi.advanceTimersByTimeAsync(1_000)
			expect(sentEvents().flatMap(({ message }) => (message ? [message.ts] : []))).toEqual([60])
			bridge.dispose()
		})

		it.each([
			{ snapshot: "stored", status: 200, sharedNext: false },
			{ snapshot: "rejected", status: 413, sharedNext: false },
			{ snapshot: "stored", status: 200, sharedNext: true },
		])(
			"does not send a message deleted during a wait once another task is open (snapshot $snapshot, next task shared: $sharedNext)",
			async ({ status, sharedNext }) => {
				const task = useLiveTask()
				const bridge = await activateEligibleBridge()
				await vi.advanceTimersByTimeAsync(100)
				client.postEvents.mockResolvedValueOnce({ ok: false, status: 503 })
				emitMessage(50, "secret")
				emitMessage(60, "kept")
				await vi.advanceTimersByTimeAsync(100)
				client.postEvents.mockClear()
				client.postSnapshot.mockClear()
				client.postSnapshot.mockResolvedValueOnce({ ok: status === 200, status })

				task.clineMessages = task.clineMessages.filter(({ ts }) => ts !== 50)
				useLiveTask({ taskId: "task-2" })
				if (sharedNext) provider.emit(RooCodeEventName.TaskDelegated, "task-1", "task-2")
				await vi.advanceTimersByTimeAsync(5_000)

				const snapshots = client.postSnapshot.mock.calls.map(([body]) => [
					body.taskId,
					body.messages.map(({ ts }: { ts: number }) => ts),
				])
				expect(snapshots).toEqual([["task-1", [1, 60]], ...(sharedNext ? [["task-2", [1]]] : [])])
				const sent = sentEvents().flatMap(({ message }) => (message ? [message.ts] : []))
				expect(sent).toEqual(status === 200 ? [] : [60])
				bridge.dispose()
			},
		)

		it("sends the messages again when a checkpoint restore finishes after the user opened another task", async () => {
			const task = useLiveTask()
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(100)
			useLiveTask({ taskId: "private" })
			provider.emit(RooCodeEventName.TaskAborted, "task-1")
			await vi.advanceTimersByTimeAsync(5_000)
			client.postSnapshot.mockClear()

			task.clineMessages = [{ ts: 10, type: "say", say: "text", text: "restored" }]
			await vi.advanceTimersByTimeAsync(5_000)
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			expect(client.postSnapshot.mock.calls[0][0]).toMatchObject({ taskId: "task-1", messages: [{ ts: 10 }] })
			bridge.dispose()
		})

		it("brings back a streamed message that was rejected after the user opened another task", async () => {
			const task = useLiveTask()
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(100)
			client.postSnapshot.mockClear()
			let finish!: (result: { ok: boolean; status: number }) => void
			client.postEvents
				.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
				.mockResolvedValueOnce({ ok: false, status: 400 })
			provider.emit(RooCodeEventName.TaskIdle, "task-1")
			await vi.advanceTimersByTimeAsync(100)

			const message = { ts: 50, type: "say", say: "text", text: "streamed" }
			task.clineMessages.push(message)
			const partial = { ...message, partial: true }
			provider.emit(RooCodeEventName.Message, { taskId: "task-1", action: "created", message: partial })
			useLiveTask({ taskId: "private" })
			finish({ ok: true, status: 200 })
			await vi.advanceTimersByTimeAsync(5_000)
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			expect(client.postSnapshot.mock.calls[0][0]).toMatchObject({
				taskId: "task-1",
				messages: [{ ts: 1 }, { ts: 50 }],
			})
			bridge.dispose()
		})

		it("sends the messages again after a rewind, once", async () => {
			const task = useLiveTask()
			const bridge = await activateEligibleBridge()
			client.postSnapshot.mockClear()
			await vi.advanceTimersByTimeAsync(1_000)
			expect(client.postSnapshot).not.toHaveBeenCalled()

			task.clineMessages = [{ ts: 10, type: "say", say: "text", text: "edited" }]
			await vi.advanceTimersByTimeAsync(1_000)
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			expect(client.postSnapshot.mock.calls[0][0].messages).toEqual([expect.objectContaining({ ts: 10 })])
			bridge.dispose()
		})

		it("sends the subtask's messages even when the parent's snapshot is rejected meanwhile", async () => {
			let finish!: (result: { ok: boolean; status: number }) => void
			client.postSnapshot.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
			useLiveTask()
			const bridge = await activateEligibleBridge()
			useLiveTask({ taskId: "child-1" })
			provider.emit(RooCodeEventName.TaskDelegated, "task-1", "child-1")

			finish({ ok: false, status: 413 })
			await vi.advanceTimersByTimeAsync(200)
			expect(client.postSnapshot.mock.calls.map(([body]) => body.taskId)).toEqual(["task-1", "child-1"])
			bridge.dispose()
		})

		it("clears the dashboard's copy once every message is deleted, but not while a reopened task loads", async () => {
			const task = useLiveTask()
			const bridge = await activateEligibleBridge()
			client.postSnapshot.mockClear()

			task.clineMessages = []
			await vi.advanceTimersByTimeAsync(1_000)
			expect(client.postSnapshot).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ taskId: "task-1", messages: [] }),
			)

			const reopened = useLiveTask()
			reopened.clineMessages = []
			await vi.advanceTimersByTimeAsync(1_000)
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)

			// Every reopened task asks whether to resume once loaded, also one that was saved without messages.
			reopened.clineMessages.push({ ts: 20, type: "ask", ask: "resume_task", partial: false })
			await vi.advanceTimersByTimeAsync(1_000)
			expect(client.postSnapshot).toHaveBeenCalledTimes(2)
			expect(client.postSnapshot.mock.lastCall![0].messages).toEqual([expect.objectContaining({ ts: 20 })])
			bridge.dispose()
		})

		it("sends the next task's snapshot before its events when sharing moves during a snapshot", async () => {
			const order: string[] = []
			let finishFirst!: () => void
			client.postSnapshot.mockImplementation(async ({ taskId }: { taskId: string }) => {
				order.push(`snapshot ${taskId}`)
				if (taskId === "task-1") await new Promise<void>((resolve) => (finishFirst = resolve))
				return { ok: true, status: 200 }
			})
			client.postEvents.mockImplementation(async (_id: string, events: { taskId: string }[]) => {
				order.push(...events.map(({ taskId }) => `event ${taskId}`))
				return { ok: true, status: 200 }
			})
			useLiveTask({ taskId: "task-1" })
			const bridge = await activateEligibleBridge()
			expect(order).toEqual(["snapshot task-1"])

			useLiveTask({ taskId: "task-2" })
			await bridge.setSessionActive(true, "task-2")
			provider.emit(RooCodeEventName.TaskIdle, "task-2")
			finishFirst()
			await vi.advanceTimersByTimeAsync(1_000)

			expect(order).toEqual(["snapshot task-1", "snapshot task-2", "event task-2"])
			bridge.dispose()
		})

		it("still reports that a task finished when more messages follow than the queue holds", async () => {
			const task = useLiveTask()
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(100)
			client.postEvents.mockClear()
			task.runState.phase = "completed"
			provider.emit(RooCodeEventName.TaskCompleted, "task-1")
			for (let ts = 1; ts <= 1_001; ts += 1) emitMessage(ts)
			await vi.advanceTimersByTimeAsync(200)

			// The snapshot that the overflow makes due covers the messages.
			expect(sentEvents().map(({ type }) => type)).toEqual(["task_completed"])
			bridge.dispose()
		})

		it.each([{ sharedBefore: true }, { sharedBefore: false }])(
			"shows a task as finished when its result was accepted before it is shared (shared earlier: $sharedBefore)",
			async ({ sharedBefore }) => {
				vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
				provider.contextProxy.getProviderSettings.mockReturnValue({
					apiProvider: providerIdentifiers.zooGateway,
				})
				const task = useLiveTask({ pendingAskTs: 42 })
				const result = { ts: 42, type: "ask", ask: "completion_result", partial: false }
				Object.assign(task, { clineMessages: [result], taskStatus: TaskStatus.Running })
				const bridge = createBridge()
				if (sharedBefore) await bridge.setSessionActive(true, "task-1")
				answerAsk(task)
				task.runState.phase = "completed"
				if (sharedBefore) await bridge.setSessionActive(false)
				client.postEvents.mockClear()

				await bridge.setSessionActive(true, "task-1")
				await vi.advanceTimersByTimeAsync(200)
				expect(sentEvents().map(({ type }) => type)).toEqual(["task_completed"])
				bridge.dispose()
			},
		)

		it("shows a task as active again when its result is answered before the task itself reported idle", async () => {
			const task = useLiveTask({ pendingAskTs: 42 })
			const result = { ts: 42, type: "ask", ask: "completion_result", partial: false }
			Object.assign(task, { clineMessages: [result], taskStatus: TaskStatus.Running })
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(200)
			answerAsk(task)
			await vi.advanceTimersByTimeAsync(200)
			expect(sentEvents().map(({ type }) => type)).toEqual(["task_idle", "message", "task_active"])
			bridge.dispose()
		})

		it.each([
			{ copy: "waits to be resumed", resumed: false, expected: ["task_resumable"] },
			{ copy: "is running again", resumed: true, expected: ["task_resumable", "task_active"] },
		])(
			"does not show a reopened task that $copy as finished when the save of its old copy ends late",
			async ({ resumed, expected }) => {
				const task = useLiveTask({ pendingAskTs: 42 })
				const bridge = await activateEligibleBridge()
				await vi.advanceTimersByTimeAsync(200)
				client.postEvents.mockClear()

				task.taskStatus = TaskStatus.Resumable
				provider.emit(RooCodeEventName.TaskResumable, "task-1")
				if (resumed) {
					task.taskStatus = TaskStatus.Running
					provider.emit(RooCodeEventName.TaskActive, "task-1")
				}
				provider.emit(RooCodeEventName.TaskCompleted, "task-1")
				await vi.advanceTimersByTimeAsync(200)
				expect(sentEvents().map(({ type }) => type)).toEqual(expected)
				bridge.dispose()
			},
		)

		it("shows a task as finished only once its accepted result is saved", async () => {
			const task = useLiveTask({ pendingAskTs: 42 })
			const result = { ts: 42, type: "ask", ask: "completion_result", partial: false }
			Object.assign(task, { clineMessages: [result] })
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(200)
			answerAsk(task)
			await vi.advanceTimersByTimeAsync(200)
			client.postEvents.mockClear()

			// A new copy of the messages makes a snapshot due while the save is still running.
			Object.assign(task, { clineMessages: [result] })
			emitMessage(42)
			await vi.advanceTimersByTimeAsync(1_000)
			const statuses = () => sentEvents().flatMap(({ type }) => (type.startsWith("task_") ? [type] : []))
			expect(statuses()).toEqual(["task_active"])

			task.runState.phase = "completed"
			provider.emit(RooCodeEventName.TaskCompleted, "task-1")
			await vi.advanceTimersByTimeAsync(200)
			expect(statuses()).toEqual(["task_active", "task_completed"])
			bridge.dispose()
		})

		it("keeps a finished task finished when a copy of it in an editor tab is answered", async () => {
			const task = useLiveTask({ pendingAskTs: 42 })
			const result = { ts: 42, type: "ask", ask: "completion_result", partial: false }
			Object.assign(task, { clineMessages: [result] })
			const bridge = await activateEligibleBridge()
			answerAsk(task)
			task.runState.phase = "completed"
			provider.emit(RooCodeEventName.TaskCompleted, "task-1")
			await vi.advanceTimersByTimeAsync(200)
			const statuses = () => sentEvents().flatMap(({ type }) => (type.startsWith("task_") ? [type] : []))
			expect(statuses().at(-1)).toBe("task_completed")
			client.postEvents.mockClear()

			api.emit(RooCodeEventName.TaskAskResponded, "task-1")
			await vi.advanceTimersByTimeAsync(200)
			expect(statuses()).toEqual([])
			bridge.dispose()
		})

		it("tells the dashboard that a task shared again is now waiting for an answer", async () => {
			const task = useLiveTask()
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(100)
			expect(sentEvents().map(({ type }) => type)).toEqual(["task_active"])

			await bridge.setSessionActive(false)
			task.taskStatus = TaskStatus.Interactive
			provider.emit(RooCodeEventName.TaskInteractive, "task-1")
			client.postEvents.mockClear()
			await bridge.setSessionActive(true, "task-1")
			await vi.advanceTimersByTimeAsync(100)
			expect(sentEvents().map(({ type }) => type)).toEqual(["task_interactive"])
			bridge.dispose()
		})

		it("does not say that a task works again when it was stopped while its snapshot was on its way", async () => {
			let finish!: (result: { ok: boolean; status: number }) => void
			client.postSnapshot.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
			const task = useLiveTask()
			const bridge = await activateEligibleBridge()
			task.abort = true
			provider.emit(RooCodeEventName.TaskAborted, "task-1")
			finish({ ok: true, status: 200 })
			await vi.advanceTimersByTimeAsync(1_000)
			expect(sentEvents().map(({ type }) => type)).toEqual(["task_aborted"])
			bridge.dispose()
		})

		it("shows a task that was reopened during an outage as it is now, not as its closed copy was", async () => {
			const closed = useLiveTask()
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(100)
			client.postEvents.mockClear().mockResolvedValueOnce({ ok: false, status: 503 })

			closed.abort = true
			provider.emit(RooCodeEventName.TaskAborted, "task-1")
			await vi.advanceTimersByTimeAsync(100)
			client.postEvents.mockClear()
			useLiveTask()
			await vi.advanceTimersByTimeAsync(10_000)
			expect(sentEvents().map(({ type }) => type)).toEqual(["task_active"])
			bridge.dispose()
		})

		it("shows a task that was reopened while its closed copy was on its way as it is now", async () => {
			let finish!: (result: { ok: boolean; status: number }) => void
			client.postSnapshot.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
			const closed = useLiveTask()
			const bridge = await activateEligibleBridge()
			closed.abort = true
			provider.emit(RooCodeEventName.TaskAborted, "task-1")
			useLiveTask()
			provider.emit(RooCodeEventName.TaskModeSwitched, "task-1", "code")
			finish({ ok: true, status: 200 })
			await vi.advanceTimersByTimeAsync(1_000)
			expect(client.postSnapshot).toHaveBeenCalledTimes(2)
			const statuses = sentEvents().filter(({ type }) => type.startsWith("task_"))
			expect(statuses.map(({ type }) => type)).toEqual(["task_active"])
			bridge.dispose()
		})

		it("does not show a reopened task as stopped when its closed copy reports the stop late", async () => {
			const closed = useLiveTask()
			const bridge = await activateEligibleBridge()
			closed.abort = true
			const reopened = useLiveTask()
			provider.emit(RooCodeEventName.TaskResumable, "task-1")
			await vi.advanceTimersByTimeAsync(1_000)
			client.postEvents.mockClear()

			provider.emit(RooCodeEventName.TaskAborted, "task-1")
			await vi.advanceTimersByTimeAsync(1_000)
			expect(sentEvents()).toEqual([])

			reopened.abort = true
			provider.emit(RooCodeEventName.TaskAborted, "task-1")
			await vi.advanceTimersByTimeAsync(1_000)
			expect(sentEvents().map(({ type }) => type)).toEqual(["task_aborted"])
			bridge.dispose()
		})

		it("sends the queued events after an outage filled the queue with status events", async () => {
			useLiveTask()
			const bridge = await activateEligibleBridge()
			await vi.advanceTimersByTimeAsync(100)
			client.postSnapshot.mockClear()
			client.postEvents.mockClear()
			for (let i = 0; i < 1_001; i += 1) provider.emit(RooCodeEventName.TaskIdle, "task-1")
			await vi.advanceTimersByTimeAsync(1_000)
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			expect(sentEvents()).toHaveLength(1_000)
			bridge.dispose()
		})

		it("does not send the messages over and over when the server rejects every event", async () => {
			client.postEvents.mockResolvedValue({ ok: false, status: 400 })
			useLiveTask()
			const bridge = await activateEligibleBridge()
			emitMessage(5)
			await vi.advanceTimersByTimeAsync(5_000)
			// One when sharing starts, and one for the rejected message.
			expect(client.postSnapshot).toHaveBeenCalledTimes(2)
			bridge.dispose()
		})

		it("does not retry a snapshot the server rejects, and still sends the status and later events", async () => {
			client.postSnapshot.mockResolvedValue({ ok: false, status: 413 })
			useLiveTask()
			const bridge = await activateEligibleBridge()
			emitMessage(5)
			await vi.advanceTimersByTimeAsync(5_000)
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			expect(sentEvents().map((event) => event.message?.ts ?? event.type)).toEqual(["task_active", 5])
			bridge.dispose()
		})

		it.each([
			{ queued: 1_000, lateEvents: 0, snapshots: 0 },
			{ queued: 1_000, lateEvents: 1, snapshots: 1 },
		])(
			"after an outage with $queued events and $lateEvents during the failed upload, resends the messages $snapshots times",
			async ({ queued, lateEvents, snapshots }) => {
				useLiveTask()
				const bridge = await activateEligibleBridge()
				client.postSnapshot.mockClear()
				client.postEvents.mockImplementationOnce(async () => {
					for (let i = 0; i < lateEvents; i += 1) emitMessage(5_000 + i)
					return { ok: false, status: 503 }
				})
				for (let i = 0; i < queued; i += 1) provider.emit(RooCodeEventName.TaskIdle, "task-1")
				await vi.advanceTimersByTimeAsync(100)
				client.postEvents.mockClear()
				await vi.advanceTimersByTimeAsync(1_100)

				expect(client.postSnapshot).toHaveBeenCalledTimes(snapshots)
				expect(sentEvents()).toHaveLength(1_000 - snapshots)
				bridge.dispose()
			},
		)
	})

	describe("the task's history reaches the dashboard even after failures", () => {
		it("sends a shared task and its subtask that the user left before any upload was possible", async () => {
			client.postPresence.mockResolvedValueOnce({ ok: false, status: 503 })
			useLiveTask()
			const bridge = await activateEligibleBridge()
			const child = useLiveTask({ taskId: "child-1" })
			child.clineMessages = []
			provider.emit(RooCodeEventName.TaskDelegated, "task-1", "child-1")
			child.clineMessages.push({ ts: 2, type: "say", say: "text", text: "from the subtask" })
			useLiveTask({ taskId: "private" })
			await vi.advanceTimersByTimeAsync(100)
			expect(client.postSnapshot).not.toHaveBeenCalled()

			await vi.advanceTimersByTimeAsync(5_000)
			expect(client.postSnapshot.mock.calls.map(([body]) => [body.taskId, body.messages[0].ts])).toEqual([
				["task-1", 1],
				["child-1", 2],
			])
			bridge.dispose()
		})

		it("sends the snapshot once the endpoints come back after a 404 at activation", async () => {
			client.postPresence.mockResolvedValue({ ok: false, status: 404 })
			client.postSnapshot.mockResolvedValue({ ok: false, status: 404 })
			useLiveTask({ taskId: "task-1" })
			const bridge = await activateEligibleBridge()
			expect(client.postSnapshot).toHaveBeenCalledTimes(0)

			client.postPresence.mockResolvedValue({ ok: true, status: 200 })
			client.postSnapshot.mockResolvedValue({ ok: true, status: 200 })
			await vi.advanceTimersByTimeAsync(60_100)

			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			expect(client.postSnapshot).toHaveBeenLastCalledWith(expect.objectContaining({ taskId: "task-1" }))
			await vi.advanceTimersByTimeAsync(60_000)
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)
			bridge.dispose()
		})

		it("retries a snapshot that failed with a server error, and only until it succeeds", async () => {
			client.postSnapshot.mockResolvedValueOnce({ ok: false, status: 500 })
			useLiveTask({ taskId: "task-1" })
			const bridge = await activateEligibleBridge()
			expect(client.postSnapshot).toHaveBeenCalledTimes(1)

			await vi.advanceTimersByTimeAsync(1_100)
			expect(client.postSnapshot).toHaveBeenCalledTimes(2)
			await vi.advanceTimersByTimeAsync(60_000)
			expect(client.postSnapshot).toHaveBeenCalledTimes(2)
			bridge.dispose()
		})
	})

	describe("waiting after failures", () => {
		it("waits 1s, 2s, then 4s between retries of a failing upload, and resets after a success", async () => {
			const bridge = await activateEligibleBridge()
			client.postEvents.mockClear()
			client.postEvents
				.mockResolvedValueOnce({ ok: false, status: 500 })
				.mockResolvedValueOnce({ ok: false, status: 429 })
				.mockResolvedValueOnce({ ok: false, status: 0 })
				.mockResolvedValue({ ok: true, status: 200 })

			provider.emit(RooCodeEventName.TaskIdle, "task-1")
			const callsAfter: number[] = []
			for (const step of [100, 1_000, 2_000, 4_000, 100]) {
				await vi.advanceTimersByTimeAsync(step)
				callsAfter.push(client.postEvents.mock.calls.length)
			}

			expect(callsAfter).toEqual([1, 2, 3, 4, 4])
			provider.emit(RooCodeEventName.TaskCompleted, "task-1")
			await vi.advanceTimersByTimeAsync(100)
			expect(client.postEvents).toHaveBeenCalledTimes(5)
			bridge.dispose()
		})

		it("logs once when uploads start waiting and once when the server is reachable again", async () => {
			const log = vi.fn()
			client.postPresence.mockResolvedValue({ ok: false, status: 404 })
			client.postSnapshot.mockResolvedValue({ ok: false, status: 404 })
			sessionActive = true
			vi.mocked(getCachedZooCodeToken).mockReturnValue("zoo_ext_token")
			provider.contextProxy.getProviderSettings.mockReturnValue({ apiProvider: providerIdentifiers.zooGateway })
			const bridge = new ZooRemoteControlBridge({
				api: api as never,
				provider: provider as never,
				context: {} as never,
				// The bridge only calls the methods that this double has.
				client: client as unknown as ZooRemoteControlClient,
				now: () => Date.now(),
				log,
			})
			provider.getCurrentTask.mockReturnValueOnce({ taskId: "task-1" })
			void bridge.setSessionActive(true, "task-1")
			await vi.advanceTimersByTimeAsync(0)

			client.postPresence.mockResolvedValue({ ok: true, status: 200 })
			client.postSnapshot.mockResolvedValue({ ok: true, status: 200 })
			await vi.advanceTimersByTimeAsync(60_100)

			const messages = log.mock.calls.map((call) => call[0])
			expect(messages.filter((m) => m.includes("server unavailable"))).toEqual([
				"[ZooRemoteControl] server unavailable (404), retrying in 60s",
			])
			expect(messages.filter((m) => m.includes("reachable again"))).toEqual([
				"[ZooRemoteControl] server reachable again",
			])
			bridge.dispose()
		})
	})
})
