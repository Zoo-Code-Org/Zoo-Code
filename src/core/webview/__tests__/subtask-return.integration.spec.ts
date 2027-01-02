import * as fs from "node:fs/promises"
import { readFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { RooCodeEventName, historyItemSchema, type HistoryItem } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { ContextProxy } from "../../config/ContextProxy"
import { presentAssistantMessage } from "../../assistant-message/presentAssistantMessage"
import { Task } from "../../task/Task"
import {
	TaskHistoryStore,
	readApiMessages,
	readTaskMessages,
	saveApiMessages,
	saveTaskMessages,
} from "../../task-persistence"
import * as taskMessages from "../../task-persistence/taskMessages"
import { ClineProvider } from "../ClineProvider"
import { WebviewFocusTracker } from "../WebviewFocusTracker"
import { GlobalFileNames } from "../../../shared/globalFileNames"

// Editor services and telemetry are external to the return protocol.
vi.mock("vscode", async (importOriginal) => ({
	...(await importOriginal<typeof import("vscode")>()),
	RelativePattern: class {
		constructor(
			readonly base: string,
			readonly pattern: string,
		) {}
	},
}))
vi.mock("../../../integrations/workspace/WorkspaceTracker", () => ({
	default: class {
		dispose() {}
	},
}))
vi.mock("../../../services/mcp/McpServerManager", () => ({
	McpServerManager: {
		getInstance: vi.fn().mockResolvedValue({ registerClient() {}, unregisterClient() {}, getAllServers: () => [] }),
		unregisterProvider: vi.fn(),
	},
}))
vi.mock("../../../services/skills/SkillsManager", () => ({
	SkillsManager: class {
		async initialize() {}
		async dispose() {}
	},
}))
vi.mock("@roo-code/telemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("@roo-code/telemetry")>()),
	TelemetryService: {
		hasInstance: vi.fn().mockReturnValue(true),
		instance: {
			isTelemetryEnabled: vi.fn().mockReturnValue(false),
			setProvider: vi.fn(),
			captureTaskCreated: vi.fn(),
			captureTaskRestarted: vi.fn(),
			captureTaskCompleted: vi.fn(),
			captureEvent: vi.fn(),
			captureTaskAborted: vi.fn(),
		},
	},
}))

function history(id: string, overrides: Partial<HistoryItem> = {}): HistoryItem {
	return { id, number: 1, ts: 1, task: id, tokensIn: 0, tokensOut: 0, totalCost: 0, status: "active", ...overrides }
}

function savedCompletion(storage: string) {
	const read = (id: string, file: string) => readFileSync(path.join(storage, "tasks", id, file), "utf8")
	return {
		child: historyItemSchema.parse(JSON.parse(read("child", GlobalFileNames.historyItem))),
		parent: historyItemSchema.parse(JSON.parse(read("parent", GlobalFileNames.historyItem))),
		ui: read("parent", GlobalFileNames.uiMessages),
		api: read("parent", GlobalFileNames.apiConversationHistory),
	}
}

async function waitForAsk(task: Task, count: number, ask: "tool" | "completion_result") {
	await vi.waitFor(
		() => {
			const asks = task.clineMessages.filter((message) => message.type === "ask")
			expect(asks).toHaveLength(count)
			expect(asks.at(-1)).toMatchObject({ ask })
			expect(asks.at(-1)?.partial).not.toBe(true)
		},
		{ timeout: 5_000 },
	)
}

async function prepareCompletion(task: Task, callId: string) {
	task.currentStreamingContentIndex = 0
	task.didAlreadyUseTool = false
	task.didRejectTool = false
	task.assistantMessageContent = [
		{
			type: "tool_use",
			id: callId,
			name: "attempt_completion",
			params: { result: "9" },
			nativeArgs: { result: "9" },
			partial: false,
		},
	]
	await task["addToApiConversationHistory"]({
		role: "assistant",
		content: [{ type: "tool_use", id: callId, name: "attempt_completion", input: { result: "9" } }],
	})
}

describe("subtask return production contract (#2677)", () => {
	let storage: string
	let provider: ClineProvider
	let child: Task
	let parent: Task | undefined

	beforeEach(async () => {
		parent = undefined
		storage = await fs.mkdtemp(path.join(os.tmpdir(), "subtask-return-"))
		const context = makeExtensionContext({ globalStorageUri: makeUri(storage) })
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		await proxy.setValue("taskTitleGenerationEnabled", false)
		await proxy.setValue("enableCheckpoints", false)
		await proxy.setValue("apiProvider", providerIdentifiers.anthropic)
		provider = new ClineProvider(
			context,
			vscode.window.createOutputChannel("test"),
			"sidebar",
			proxy,
			new WebviewFocusTracker(),
		)
		await provider["taskHistoryStore"].initialized
		vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
		vi.spyOn(provider, "postStateToWebviewThrottled").mockResolvedValue(undefined)
		const parentHistory = history("parent", {
			workspace: storage,
			status: "delegated",
			awaitingChildId: "child",
			delegatedToId: "child",
			childIds: ["child"],
		})
		const childHistory = history("child", { parentTaskId: "parent", rootTaskId: "parent" })
		await provider["taskHistoryStore"].upsert(parentHistory)
		await provider["taskHistoryStore"].upsert(childHistory)
		await saveTaskMessages({ taskId: "parent", globalStoragePath: storage, messages: [] })
		await saveApiMessages({
			taskId: "parent",
			globalStoragePath: storage,
			messages: [
				{ role: "assistant", content: [{ type: "tool_use", id: "new-child", name: "new_task", input: {} }] },
			],
		})
		child = new Task({
			provider,
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
			historyItem: childHistory,
			startTask: false,
			enableCheckpoints: false,
			workspacePath: storage,
			onCreated: provider["taskCreationCallback"],
		})
		await provider.addClineToStack(child)
		provider.on(RooCodeEventName.TaskCreated, (task) => {
			if (task instanceof Task && task.taskId === "parent") parent = task
		})
		// Stop at the next model request; restore, registry, and scheduling stay real.
		vi.spyOn(Task.prototype, "resumeAfterDelegation").mockResolvedValue(undefined)
		await prepareCompletion(child, "finish-child")
	})

	afterEach(async () => {
		await child?.dispose()
		await parent?.dispose()
		await provider?.dispose()
		vi.restoreAllMocks()
		await fs.rm(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
	})

	it("does not publish an isolated completed status while the parent still awaits this child", async () => {
		const completed = vi.fn()
		provider.on(RooCodeEventName.TaskCompleted, completed)
		child.emit(RooCodeEventName.TaskCompleted, child.taskId, child.getTokenUsage(), child.toolUsage)
		await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1))
		expect(savedCompletion(storage).child.status).toBe("active")
		expect(savedCompletion(storage).parent).toMatchObject({ status: "delegated", awaitingChildId: "child" })
	})

	it("recovers a stale parent cache with one disk reread and returns the result once", async () => {
		const completed = vi.fn()
		const delegated = vi.fn()
		provider.on(RooCodeEventName.TaskCompleted, completed)
		provider.on(RooCodeEventName.TaskDelegationCompleted, delegated)
		// This host holds a detached parent in its cache while the persisted record
		// from another host still awaits the child.
		await provider["taskHistoryStore"].atomicReadAndUpdate("parent", (item) => ({
			...item,
			status: "active",
			awaitingChildId: undefined,
			delegatedToId: undefined,
		}))
		await fs.writeFile(
			path.join(storage, "tasks", "parent", GlobalFileNames.historyItem),
			JSON.stringify(
				history("parent", {
					workspace: storage,
					status: "delegated",
					awaitingChildId: "child",
					delegatedToId: "child",
					childIds: ["child"],
				}),
				null,
				"\t",
			),
			"utf8",
		)

		const presenting = presentAssistantMessage(child, {}).then(
			() => undefined,
			(error: unknown) => error,
		)
		await waitForAsk(child, 1, "tool")
		child.approveAsk()
		expect(await presenting).toBeUndefined()
		await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1))

		expect(delegated).toHaveBeenCalledTimes(1)
		const saved = savedCompletion(storage)
		expect(saved.child.status).toBe("completed")
		expect(saved.child.pendingAction).toBeUndefined()
		expect(saved.parent).toMatchObject({ status: "active", completedByChildId: "child" })
		expect(saved.parent.awaitingChildId).toBeUndefined()
		expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toEqual([
			expect.objectContaining({ say: "subtask_result", text: "9", childTaskId: "child" }),
		])
		const parentApiMessages = await readApiMessages({ taskId: "parent", globalStoragePath: storage })
		const resultMessages = parentApiMessages.filter(
			(message) =>
				message.role === "user" &&
				Array.isArray(message.content) &&
				message.content.some(
					(block) =>
						block.type === "tool_result" && block.content === "Subtask child completed.\n\nResult:\n9",
				),
		)
		expect(resultMessages).toHaveLength(1)
		await vi.waitFor(() => expect(parent?.resumeAfterDelegation).toHaveBeenCalledTimes(1))
	})

	it("settles the staged pending action when the refreshed parent record confirms detachment", async () => {
		const completed = vi.fn()
		const delegated = vi.fn()
		provider.on(RooCodeEventName.TaskCompleted, completed)
		provider.on(RooCodeEventName.TaskDelegationCompleted, delegated)
		await provider["taskHistoryStore"].atomicReadAndUpdate("parent", (item) => ({
			...item,
			status: "active",
			awaitingChildId: undefined,
			delegatedToId: undefined,
		}))

		const presenting = presentAssistantMessage(child, {}).then(
			() => undefined,
			(error: unknown) => error,
		)
		await waitForAsk(child, 1, "completion_result")
		expect(savedCompletion(storage).child.pendingAction).toBeUndefined()
		child.approveAsk()
		expect(await presenting).toBeUndefined()
		await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1))

		expect(delegated).not.toHaveBeenCalled()
		expect(parent).toBeUndefined()
		const saved = savedCompletion(storage)
		expect(saved.child.status).toBe("completed")
		expect(saved.child.pendingAction).toBeUndefined()
		expect(saved.parent).toMatchObject({ status: "active" })
		expect(saved.parent.completedByChildId).toBeUndefined()
		expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toEqual([])
		const parentApiMessages = await readApiMessages({ taskId: "parent", globalStoragePath: storage })
		expect(
			parentApiMessages.some(
				(message) =>
					Array.isArray(message.content) &&
					message.content.some(
						(block) =>
							block.type === "tool_result" ||
							(block.type === "text" && block.text?.includes("Subtask child completed.")),
					),
			),
		).toBe(false)
	})

	it("settles the staged pending action when parent history is unreadable and the user accepts locally", async () => {
		const completed = vi.fn()
		const delegated = vi.fn()
		provider.on(RooCodeEventName.TaskCompleted, completed)
		provider.on(RooCodeEventName.TaskDelegationCompleted, delegated)
		await provider["taskHistoryStore"].delete("parent")
		const readChild = () =>
			historyItemSchema.parse(
				JSON.parse(readFileSync(path.join(storage, "tasks", "child", GlobalFileNames.historyItem), "utf8")),
			)

		const presenting = presentAssistantMessage(child, {}).then(
			() => undefined,
			(error: unknown) => error,
		)
		await waitForAsk(child, 1, "completion_result")
		expect(readChild().pendingAction?.actionId).toBe("finish-child")
		child.approveAsk()
		expect(await presenting).toBeUndefined()
		await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1))

		expect(delegated).not.toHaveBeenCalled()
		expect(parent).toBeUndefined()
		expect(provider["taskHistoryStore"].get("parent")).toBeUndefined()
		expect(readChild().status).toBe("completed")
		expect(readChild().pendingAction).toBeUndefined()
		expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toEqual([])
		const parentApiMessages = await readApiMessages({ taskId: "parent", globalStoragePath: storage })
		expect(
			parentApiMessages.some(
				(message) =>
					Array.isArray(message.content) &&
					message.content.some(
						(block) =>
							block.type === "tool_result" ||
							(block.type === "text" && block.text?.includes("Subtask child completed.")),
					),
			),
		).toBe(false)
	})

	it("re-stages the persisted finish action on late cancellation and replays it once after parent repair", async () => {
		const completed = vi.fn()
		const delegated = vi.fn()
		provider.on(RooCodeEventName.TaskCompleted, completed)
		provider.on(RooCodeEventName.TaskDelegationCompleted, delegated)
		await provider["taskHistoryStore"].delete("parent")
		const readChild = () =>
			historyItemSchema.parse(
				JSON.parse(readFileSync(path.join(storage, "tasks", "child", GlobalFileNames.historyItem), "utf8")),
			)
		const originalClear = provider.clearPendingTaskAction.bind(provider)
		let releaseClear!: () => void
		const pausedClear = new Promise<void>((resolve) => {
			releaseClear = resolve
		})
		let markClearEntered!: () => void
		const clearEntered = new Promise<void>((resolve) => {
			markClearEntered = resolve
		})
		const clear = vi.spyOn(provider, "clearPendingTaskAction").mockImplementation(async (taskId, actionId) => {
			const cleared = await originalClear(taskId, actionId)
			markClearEntered()
			await pausedClear
			return cleared
		})

		const presenting = presentAssistantMessage(child, {}).then(
			() => undefined,
			(error: unknown) => error,
		)
		await waitForAsk(child, 1, "completion_result")
		const stagedAction = readChild().pendingAction
		expect(stagedAction?.actionId).toBe("finish-child")
		child.approveAsk()
		await clearEntered
		expect(clear).toHaveBeenCalledExactlyOnceWith("child", "finish-child")
		expect(readChild().pendingAction).toBeUndefined()
		child.requestAbort(false)
		releaseClear()
		expect(await presenting).toBeUndefined()

		expect(completed).not.toHaveBeenCalled()
		expect(delegated).not.toHaveBeenCalled()
		const savedChild = readChild()
		expect(savedChild.status).toBe("active")
		expect(savedChild.pendingAction).toEqual(stagedAction)
		expect(child["pendingAction"]).toEqual(stagedAction)
		expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toEqual([])

		await provider["taskHistoryStore"].upsert(
			history("parent", {
				workspace: storage,
				status: "delegated",
				awaitingChildId: "child",
				delegatedToId: "child",
				childIds: ["child"],
			}),
		)
		const reopen = vi.spyOn(provider, "reopenParentFromDelegation")
		const replayTask = new Task({
			provider,
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
			historyItem: savedChild,
			startTask: false,
			enableCheckpoints: false,
			workspacePath: storage,
			onCreated: provider["taskCreationCallback"],
		})
		child = replayTask
		await provider.addClineToStack(replayTask)
		const replaying = replayTask.run()
		await vi.waitFor(
			() => {
				const asks = replayTask.clineMessages.filter(
					(message) => message.type === "ask" && message.ask === "tool" && message.partial !== true,
				)
				expect(asks).toHaveLength(1)
				expect(asks[0]?.text).toBe(stagedAction?.approvalText)
			},
			{ timeout: 5_000 },
		)
		replayTask.approveAsk()
		expect(await replaying).toBeUndefined()
		await vi.waitFor(() => expect(delegated).toHaveBeenCalledTimes(1))

		expect(completed).not.toHaveBeenCalled()
		expect(reopen).toHaveBeenCalledExactlyOnceWith({
			parentTaskId: "parent",
			childTaskId: "child",
			completionResultSummary: "9",
			pendingActionId: "finish-child",
		})
		const replayed = savedCompletion(storage)
		expect(replayed.child.status).toBe("completed")
		expect(replayed.child.pendingAction).toBeUndefined()
		expect(replayed.parent).toMatchObject({ status: "active", completedByChildId: "child" })
		expect(replayed.parent.awaitingChildId).toBeUndefined()
		expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toEqual([
			expect.objectContaining({ say: "subtask_result", text: "9", childTaskId: "child" }),
		])
		const parentApiMessages = await readApiMessages({ taskId: "parent", globalStoragePath: storage })
		const resultMessages = parentApiMessages.filter(
			(message) =>
				message.role === "user" &&
				Array.isArray(message.content) &&
				message.content.some(
					(block) =>
						block.type === "tool_result" && block.content === "Subtask child completed.\n\nResult:\n9",
				),
		)
		expect(resultMessages).toHaveLength(1)
		await vi.waitFor(() => expect(parent?.resumeAfterDelegation).toHaveBeenCalledTimes(1))

		await expect(
			provider.reopenParentFromDelegation({
				parentTaskId: "parent",
				childTaskId: "child",
				completionResultSummary: "9",
				pendingActionId: "finish-child",
			}),
		).resolves.toBe(false)
		expect(reopen).toHaveBeenCalledTimes(2)
		expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toHaveLength(1)
		const parentApiAfterDuplicate = await readApiMessages({ taskId: "parent", globalStoragePath: storage })
		expect(
			parentApiAfterDuplicate.filter(
				(message) =>
					message.role === "user" &&
					Array.isArray(message.content) &&
					message.content.some(
						(block) =>
							block.type === "tool_result" && block.content === "Subtask child completed.\n\nResult:\n9",
					),
			),
		).toHaveLength(1)
		expect(delegated).toHaveBeenCalledTimes(1)
		expect(completed).not.toHaveBeenCalled()
	})

	it("recovers a transient parent read failure at acceptance retry and returns the result once", async () => {
		const completed = vi.fn()
		const delegated = vi.fn()
		provider.on(RooCodeEventName.TaskCompleted, completed)
		provider.on(RooCodeEventName.TaskDelegationCompleted, delegated)
		const originalGetTaskWithId = provider.getTaskWithId.bind(provider)
		let parentReads = 0
		vi.spyOn(provider, "getTaskWithId").mockImplementation((id: string) => {
			if (id === "parent" && ++parentReads <= 2) {
				return Promise.reject(new Error("transient parent history read failure"))
			}
			return originalGetTaskWithId(id)
		})
		const reopen = vi.spyOn(provider, "reopenParentFromDelegation")
		const refresh = vi.spyOn(provider, "refreshTaskHistoryItem")

		const presenting = presentAssistantMessage(child, {}).then(
			() => undefined,
			(error: unknown) => error,
		)
		await waitForAsk(child, 1, "completion_result")
		expect(parentReads).toBe(1)
		expect(savedCompletion(storage).child.pendingAction?.actionId).toBe("finish-child")
		expect(refresh).not.toHaveBeenCalled()
		child.approveAsk()
		await waitForAsk(child, 2, "tool")
		child.approveAsk()
		expect(await presenting).toBeUndefined()
		await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1))

		expect(refresh).toHaveBeenCalledExactlyOnceWith("parent")
		expect(reopen).toHaveBeenCalledExactlyOnceWith({
			parentTaskId: "parent",
			childTaskId: "child",
			completionResultSummary: "9",
			pendingActionId: "finish-child",
		})
		expect(delegated).toHaveBeenCalledTimes(1)
		const saved = savedCompletion(storage)
		expect(saved.child.status).toBe("completed")
		expect(saved.child.pendingAction).toBeUndefined()
		expect(saved.parent).toMatchObject({ status: "active", completedByChildId: "child" })
		expect(saved.parent.awaitingChildId).toBeUndefined()
		expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toEqual([
			expect.objectContaining({ say: "subtask_result", text: "9", childTaskId: "child" }),
		])
		const parentApiMessages = await readApiMessages({ taskId: "parent", globalStoragePath: storage })
		const resultMessages = parentApiMessages.filter(
			(message) =>
				message.role === "user" &&
				Array.isArray(message.content) &&
				message.content.some(
					(block) =>
						block.type === "tool_result" && block.content === "Subtask child completed.\n\nResult:\n9",
				),
		)
		expect(resultMessages).toHaveLength(1)
		await vi.waitFor(() => expect(parent?.resumeAfterDelegation).toHaveBeenCalledTimes(1))
	})

	it.each([
		{ failure: "parent messages", approved: true },
		{ failure: "parent messages", approved: false },
		{ failure: "child history", approved: true },
		{ failure: "child history", approved: false },
	])("preserves parent ownership after $failure fails, retry approved=$approved", async ({ failure, approved }) => {
		const completed = vi.fn()
		const delegated = vi.fn()
		const atNotification: ReturnType<typeof savedCompletion>[] = []
		provider.on(RooCodeEventName.TaskCompleted, (...args) => {
			completed(...args)
			atNotification.push(savedCompletion(storage))
		})
		provider.on(RooCodeEventName.TaskDelegationCompleted, (...args) => {
			delegated(...args)
			atNotification.push(savedCompletion(storage))
		})
		if (failure === "parent messages") {
			vi.spyOn(taskMessages, "readTaskMessages").mockRejectedValueOnce(new Error("transient parent read failure"))
		} else {
			vi.spyOn(provider, "getTaskWithId").mockRejectedValueOnce(new Error("transient history read failure"))
		}
		const presenting = presentAssistantMessage(child, {}).then(
			() => undefined,
			(error: unknown) => error,
		)
		let askCount = 1
		if (failure === "parent messages") {
			await waitForAsk(child, askCount++, "tool")
			child.approveAsk()
		}
		await waitForAsk(child, askCount++, "completion_result")
		expect(provider["taskHistoryStore"].get("child")?.status).toBe("active")
		child.approveAsk()
		await waitForAsk(child, askCount, "tool")
		if (approved) child.approveAsk()
		else child.denyAsk()
		expect(await presenting).toBeUndefined()

		const fresh = new TaskHistoryStore(storage)
		try {
			await fresh.reconcile({ forceRefresh: true })
			if (approved) {
				expect(fresh.get("child")?.status).toBe("completed")
				expect(fresh.get("parent")).toMatchObject({ status: "active", completedByChildId: "child" })
				expect(fresh.get("parent")?.awaitingChildId).toBeUndefined()
				expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toEqual([
					expect.objectContaining({ say: "subtask_result", text: "9", childTaskId: "child" }),
				])
				expect(await readApiMessages({ taskId: "parent", globalStoragePath: storage })).toContainEqual(
					expect.objectContaining({
						role: "user",
						content: [
							expect.objectContaining({
								type: "tool_result",
								tool_use_id: "new-child",
								content: "Subtask child completed.\n\nResult:\n9",
							}),
						],
					}),
				)
				expect(completed).toHaveBeenCalledTimes(1)
				expect(delegated).toHaveBeenCalledTimes(1)
				expect(atNotification).toHaveLength(2)
				for (const saved of atNotification) {
					expect(saved.child.status).toBe("completed")
					expect(saved.parent).toMatchObject({ status: "active", completedByChildId: "child" })
					expect(saved.parent.awaitingChildId).toBeUndefined()
					expect(saved.ui).toContain('"subtask_result"')
					expect(saved.api).toContain("Subtask child completed.")
				}
				await vi.waitFor(() => expect(parent?.resumeAfterDelegation).toHaveBeenCalledTimes(1))
			} else {
				expect(fresh.get("child")?.status).toBe("active")
				expect(fresh.get("parent")).toMatchObject({ status: "delegated", awaitingChildId: "child" })
				expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toEqual([])
				expect(completed).not.toHaveBeenCalled()
				expect(delegated).not.toHaveBeenCalled()
				expect(parent).toBeUndefined()
			}
		} finally {
			fresh.dispose()
		}
	})
	it.each(["active", "delegated"] as const)(
		"keeps a child retryable when both handoffs fail and its %s parent still awaits it",
		async (parentStatus) => {
			await provider["taskHistoryStore"].atomicReadAndUpdate("parent", (item) => ({
				...item,
				status: parentStatus,
			}))
			const completed = vi.fn()
			provider.on(RooCodeEventName.TaskCompleted, completed)
			vi.spyOn(taskMessages, "readTaskMessages")
				.mockRejectedValueOnce(new Error("first parent read failure"))
				.mockRejectedValueOnce(new Error("second parent read failure"))
			const presenting = presentAssistantMessage(child, {}).then(
				() => undefined,
				(error: unknown) => error,
			)
			const asks = ["tool", "completion_result", "tool"] as const
			for (const [index, ask] of asks.entries()) {
				await waitForAsk(child, index + 1, ask)
				child.approveAsk()
			}
			expect(await presenting).toBeUndefined()
			await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1))
			const saved = savedCompletion(storage)
			expect(saved.child.status).toBe("active")
			expect(saved.parent).toMatchObject({ status: parentStatus, awaitingChildId: "child" })
			expect(saved.ui).toBe("[]")

			await prepareCompletion(child, "finish-child-again")
			const retrying = presentAssistantMessage(child, {}).then(
				() => undefined,
				(error: unknown) => error,
			)
			await waitForAsk(child, 4, "tool")
			child.approveAsk()
			expect(await retrying).toBeUndefined()
			expect(savedCompletion(storage).child.status).toBe("completed")
			expect(savedCompletion(storage).parent.awaitingChildId).toBeUndefined()
			await vi.waitFor(() => expect(parent?.resumeAfterDelegation).toHaveBeenCalledTimes(1))
		},
	)
	it.each(["active", "interrupted", "delegated", "completed"] as const)(
		"validates %s children through the provider before parent writes",
		async (status) => {
			await provider["taskHistoryStore"].atomicReadAndUpdate("child", (item) => ({ ...item, status }))
			const before = savedCompletion(storage)
			const returning = provider.reopenParentFromDelegation({
				parentTaskId: "parent",
				childTaskId: "child",
				completionResultSummary: "result",
			})
			if (status === "active" || status === "interrupted") {
				await expect(returning).resolves.toBe(true)
				expect(savedCompletion(storage).child.status).toBe("completed")
				expect(savedCompletion(storage).parent.awaitingChildId).toBeUndefined()
			} else {
				await expect(returning).rejects.toThrow("Invalid task status transition")
				expect(savedCompletion(storage)).toEqual(before)
			}
		},
	)

	it("rejects a resumed delegated child before changing parent messages", async () => {
		await provider["taskHistoryStore"].upsert(
			history("grandchild", {
				parentTaskId: "child",
				rootTaskId: "parent",
			}),
		)
		await provider["taskHistoryStore"].atomicReadAndUpdate("child", (item) => ({
			...item,
			status: "delegated",
			awaitingChildId: "grandchild",
			delegatedToId: "grandchild",
			childIds: ["grandchild"],
		}))
		const stored = (await provider.getTaskWithId("child")).historyItem
		child = await provider.createTaskWithHistoryItem(stored, { startTask: false })
		await prepareCompletion(child, "delegated-child-finish")
		const reopening = vi.spyOn(provider, "reopenParentFromDelegation")
		const presenting = presentAssistantMessage(child, {}).then(
			() => undefined,
			(error: unknown) => error,
		)
		await waitForAsk(child, 1, "completion_result")
		child.approveAsk()
		await waitForAsk(child, 2, "tool")
		child.approveAsk()
		await presenting
		expect(reopening).toHaveBeenCalledTimes(1)
		await expect(reopening.mock.results[0].value).rejects.toThrow(
			"Invalid task status transition: delegated → completed",
		)
		const saved = savedCompletion(storage)
		expect(saved.child.status).toBe("delegated")
		expect(saved.parent).toMatchObject({ status: "delegated", awaitingChildId: "child" })
		expect(saved.api).not.toContain("Subtask child completed.")
		expect(saved.ui).toBe("[]")
	})
})
