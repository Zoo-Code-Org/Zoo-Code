import * as fs from "node:fs/promises"
import { readFileSync } from "node:fs"
import * as writeFs from "fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { RooCodeEventName, historyItemSchema, type HistoryItem } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

import { AnthropicHandler } from "../../../api/providers/anthropic"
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
import * as historyFile from "../../task-persistence/readFileWithMissingRetry"
import * as taskMessages from "../../task-persistence/taskMessages"
import { ClineProvider } from "../ClineProvider"
import { WebviewFocusTracker } from "../WebviewFocusTracker"
import { GlobalFileNames } from "../../../shared/globalFileNames"

vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs/promises")>()
	return { ...actual, rename: vi.fn(actual.rename) }
})

function rejectHistoryWriteOnce(storage: string, id: string, status: HistoryItem["status"], error: Error) {
	const rename = vi.mocked(writeFs.rename)
	const original = rename.getMockImplementation()!
	const file = path.join(storage, "tasks", id, GlobalFileNames.historyItem)
	rename.mockImplementation(async (source, target) => {
		if (
			target === file &&
			historyItemSchema.parse(JSON.parse(await fs.readFile(source, "utf8"))).status === status
		) {
			rename.mockImplementation(original)
			throw error
		}
		return original(source, target)
	})
	return () => rename.mockImplementation(original)
}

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
		instance: {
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
		// Writes resolve the parent directory before renaming. Match its real
		// path even when the runner's temp path uses different spelling.
		storage = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "subtask-return-")))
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

	it.each(["success", "child write", "parent write", "replacement"] as const)(
		"settles a nested parent cancellation after handoff: %s",
		async (scenario) => {
			const store = provider["taskHistoryStore"]
			const save = taskMessages.saveTaskMessages
			let releaseSave!: () => void
			let enteredSave!: () => void
			const permitSave = new Promise<void>((resolve) => {
				releaseSave = resolve
			})
			const saving = new Promise<void>((resolve) => {
				enteredSave = resolve
			})
			let releaseModel!: () => void
			const model = new Promise<void>((resolve) => {
				releaseModel = resolve
			})
			vi.spyOn(AnthropicHandler.prototype, "createMessage").mockImplementation(async function* () {
				await model
				yield { type: "text", text: "Nested model response" }
			})
			child.clineMessages.push({ type: "say", say: "text", ts: 12, text: "Nested handoff" })
			vi.spyOn(taskMessages, "saveTaskMessages").mockImplementationOnce(async (options) => {
				enteredSave()
				await permitSave
				return save(options)
			})
			const cancellation = provider.cancelTask()
			try {
				await saving
				expect(child.abort).toBe(true)
				expect(child.abandoned).toBe(true)
				const pendingBeforeHandoff = provider["pendingCancelledChildInterruptions"].get(child.taskId)
				expect(pendingBeforeHandoff).toBeDefined()
				const handoff = provider.delegateParentAndOpenChild({
					parentTaskId: child.taskId,
					message: "Continue nested task",
					initialTodos: [],
					mode: await child.getTaskMode(),
				})
				try {
					await vi.waitFor(() => expect(provider.getCurrentTask()).toBeUndefined())
				} finally {
					releaseSave()
				}
				const grandchild = await handoff
				await cancellation
				expect(provider.getCurrentTask()).toBe(grandchild)
				expect(provider["pendingCancelledChildInterruptions"].has(child.taskId)).toBe(false)
				// A failed or delayed settlement can still leave the older marker when completion begins.
				provider["pendingCancelledChildInterruptions"].set(child.taskId, pendingBeforeHandoff!)
				await vi.waitFor(() => expect(store.get(grandchild.taskId)?.status).toBe("active"))
				const pending = provider["pendingCancelledChildInterruptions"].get(child.taskId)
				expect(pending).toBeDefined()
				expect(store.get(grandchild.taskId)).toMatchObject({ status: "active", parentTaskId: child.taskId })
				expect(store.get(child.taskId)).toMatchObject({
					status: "delegated",
					awaitingChildId: grandchild.taskId,
				})
				const result = {
					parentTaskId: child.taskId,
					childTaskId: grandchild.taskId,
					completionResultSummary: "nested result",
				}
				if (scenario === "child write" || scenario === "parent write") {
					const failedId = scenario === "child write" ? grandchild.taskId : child.taskId
					const error = new Error("completion write failed")
					const expectedStatus = scenario === "child write" ? "completed" : "active"
					const reset = rejectHistoryWriteOnce(storage, failedId, expectedStatus, error)
					try {
						await expect(provider.reopenParentFromDelegation(result)).rejects.toBe(error)
					} finally {
						reset()
					}
					const read = (id: string) =>
						historyItemSchema.parse(
							JSON.parse(
								readFileSync(path.join(storage, "tasks", id, GlobalFileNames.historyItem), "utf8"),
							),
						)
					expect(read(child.taskId)).toMatchObject({
						status: "delegated",
						awaitingChildId: grandchild.taskId,
					})
					expect(read(grandchild.taskId).status).toBe(scenario === "child write" ? "active" : "completed")
					expect(provider["pendingCancelledChildInterruptions"].get(child.taskId)).toBe(pending)
					if (scenario === "parent write") {
						// The existing split-write limitation rejects replay after the child commits.
						await expect(provider.reopenParentFromDelegation(result)).rejects.toThrow(
							/completed.*completed/,
						)
						expect(read(child.taskId)).toMatchObject({
							status: "delegated",
							awaitingChildId: grandchild.taskId,
						})
						expect(provider["pendingCancelledChildInterruptions"].get(child.taskId)).toBe(pending)
						return
					}
				}
				if (scenario === "replacement") {
					const atomicUpdatePair = store.atomicUpdatePair.bind(store)
					const replacement = {
						parentTaskId: "parent",
						instanceId: "replacement",
						abortReady: Promise.resolve(),
					}
					vi.spyOn(store, "atomicUpdatePair").mockImplementationOnce(async (...args) => {
						const committed = await atomicUpdatePair(...args)
						provider["pendingCancelledChildInterruptions"].set(child.taskId, replacement)
						return committed
					})
					await expect(provider.reopenParentFromDelegation(result)).rejects.toThrow(
						"Task interruption is still pending for child",
					)
					expect(provider["pendingCancelledChildInterruptions"].get(child.taskId)).toBe(replacement)
					expect(store.get(grandchild.taskId)?.status).toBe("completed")
					expect(provider.getCurrentTask()).toBeUndefined()
					return
				}
				await expect(provider.reopenParentFromDelegation(result)).resolves.toBe(true)
				expect(provider["pendingCancelledChildInterruptions"].has(child.taskId)).toBe(false)
				await vi.waitFor(() =>
					expect(provider.getCurrentTask()?.resumeAfterDelegation).toHaveBeenCalledTimes(1),
				)
				const resumed = provider.getCurrentTask()
				expect(resumed?.taskId).toBe(child.taskId)
				expect(resumed).not.toBe(child)
				expect(resumed?.parentTaskId).toBe("parent")
				expect(savedCompletion(storage).child).toMatchObject({
					status: "active",
					parentTaskId: "parent",
					completedByChildId: grandchild.taskId,
				})
				expect(savedCompletion(storage).parent).toMatchObject({
					status: "delegated",
					awaitingChildId: child.taskId,
				})
				expect(store.get(grandchild.taskId)?.status).toBe("completed")
			} finally {
				releaseSave()
				releaseModel()
				await cancellation
			}
		},
	)

	it("preserves ancestor lineage when a nested handoff finishes during the cancellation history read", async () => {
		const read = historyFile.readFileWithMissingRetry
		let finishRead!: () => void
		let enteredRead!: () => void
		const permitRead = new Promise<void>((resolve) => {
			finishRead = resolve
		})
		const reading = new Promise<void>((resolve) => {
			enteredRead = resolve
		})
		const parentApi = path.join(storage, "tasks", "parent", GlobalFileNames.apiConversationHistory)
		vi.spyOn(historyFile, "readFileWithMissingRetry").mockImplementation(async (...args) => {
			if (args[0] === parentApi) {
				enteredRead()
				await permitRead
			}
			return read(...args)
		})
		let finishModel!: () => void
		const permitModel = new Promise<void>((resolve) => {
			finishModel = resolve
		})
		vi.spyOn(AnthropicHandler.prototype, "createMessage").mockImplementation(async function* () {
			await permitModel
			yield { type: "text", text: "Nested model response" }
		})
		const cancellation = provider.cancelTask()
		try {
			await reading
			expect(provider.getCurrentTask()).toBe(child)
			const grandchild = await provider.delegateParentAndOpenChild({
				parentTaskId: child.taskId,
				message: "Continue nested task",
				initialTodos: [],
				mode: await child.getTaskMode(),
			})
			finishRead()
			await cancellation
			expect(provider.getCurrentTask()).toBe(grandchild)
			expect(provider["pendingCancelledChildInterruptions"].has(child.taskId)).toBe(false)
			const { child: saved, parent: savedParent } = savedCompletion(storage)
			expect(saved).toMatchObject({
				status: "delegated",
				parentTaskId: "parent",
				awaitingChildId: grandchild.taskId,
			})
			expect(savedParent).toMatchObject({ status: "delegated", awaitingChildId: child.taskId })
		} finally {
			finishRead()
			finishModel()
			await cancellation
		}
	})

	it.each([false, true])(
		"recovers a failed nested handoff without replacing newer navigation: %s",
		async (navigateAway) => {
			const store = provider["taskHistoryStore"]
			const other = history("other", { workspace: storage })
			await store.upsert(other)
			const save = taskMessages.saveTaskMessages
			let finishAbortSave!: () => void
			let enteredAbortSave!: () => void
			const permit = new Promise<void>((resolve) => {
				finishAbortSave = resolve
			})
			const saving = new Promise<void>((resolve) => {
				enteredAbortSave = resolve
			})
			child.clineMessages.push({ type: "say", say: "text", ts: 12, text: "Work before the handoff" })
			vi.spyOn(taskMessages, "saveTaskMessages").mockImplementationOnce(async (options) => {
				enteredAbortSave()
				await permit
				return save(options)
			})
			const rename = vi.mocked(writeFs.rename)
			const realRename = rename.getMockImplementation()!
			const historyFile = path.join(storage, "tasks", child.taskId, GlobalFileNames.historyItem)
			let finishRecoveryWrite!: () => void
			let enteredRecoveryWrite!: () => void
			const writePermit = new Promise<void>((resolve) => {
				finishRecoveryWrite = resolve
			})
			const recoveryWriting = new Promise<void>((resolve) => {
				enteredRecoveryWrite = resolve
			})
			if (navigateAway) {
				rename.mockImplementation(async (source, target) => {
					if (
						target === historyFile &&
						historyItemSchema.parse(JSON.parse(await fs.readFile(source, "utf8"))).status === "interrupted"
					) {
						enteredRecoveryWrite()
						await writePermit
					}
					return realRename(source, target)
				})
			}
			const cancellation = provider.cancelTask()
			try {
				await saving
				const error = new Error("handoff write failed")
				const delegation = provider
					.delegateParentAndOpenChild({
						parentTaskId: child.taskId,
						message: "Continue nested task",
						initialTodos: [],
						mode: await child.getTaskMode(),
					})
					.then(
						() => undefined,
						(failure: unknown) => failure,
					)
				await vi.waitFor(() => expect(provider.getCurrentTask()).toBeUndefined())
				// The abort save still uses the real store and keeps its active status.
				const reset = rejectHistoryWriteOnce(storage, child.taskId, "delegated", error)
				try {
					finishAbortSave()
					if (navigateAway) {
						await recoveryWriting
						await provider.createTaskWithHistoryItem(other, { startTask: false })
						finishRecoveryWrite()
					}
					expect(await delegation).toBe(error)
				} finally {
					reset()
				}
				await cancellation
				expect(provider.getCurrentTask()?.taskId).toBe(navigateAway ? other.id : child.taskId)
				expect(provider.getCurrentTask()).not.toBe(child)
				expect(store.get(child.taskId)).toMatchObject({ status: "interrupted", parentTaskId: "parent" })
				expect(provider["pendingCancelledChildInterruptions"].has(child.taskId)).toBe(false)
			} finally {
				finishAbortSave()
				finishRecoveryWrite()
				rename.mockImplementation(realRename)
				await cancellation
			}
		},
	)

	it("does not reopen a deleted history record after waiting for cancellation recovery", async () => {
		const store = provider["taskHistoryStore"]
		const other = history("other", { workspace: storage })
		await store.upsert(other)
		await provider.removeClineFromStack()
		const selected = await provider.createTaskWithHistoryItem(other, { startTask: false })
		const recovery = vi.spyOn(provider, "getTaskWithId")
		let finishAbort!: () => void
		const abortReady = new Promise<void>((resolve) => {
			finishAbort = resolve
		})
		provider["pendingCancelledChildInterruptions"].set(child.taskId, {
			parentTaskId: "parent",
			instanceId: child.instanceId,
			abortReady,
		})
		let navigationSettled = false
		const result = provider
			.showTaskWithId(child.taskId)
			.then(
				() => undefined,
				(error: unknown) => error,
			)
			.finally(() => {
				navigationSettled = true
			})
		try {
			await vi.waitFor(() => expect(recovery).toHaveBeenCalledWith(child.taskId))
			await recovery.mock.results[0]?.value
			expect(navigationSettled).toBe(false)
			await provider.deleteTaskFromState(child.taskId)
			expect(store.get(child.taskId)).toBeUndefined()
			finishAbort()
			expect(await result).toEqual(new Error("Task not found"))
			expect(provider.getCurrentTask()).toBe(selected)
			expect(store.get(child.taskId)).toBeUndefined()
		} finally {
			finishAbort()
			await result
		}
	})

	it("persists the recovered interruption without replacing a newer history selection", async () => {
		const store = provider["taskHistoryStore"]
		const other = history("other", { workspace: storage })
		await store.upsert(other)
		await provider.removeClineFromStack()
		let finishAbort!: () => void
		const abortReady = new Promise<void>((resolve) => {
			finishAbort = resolve
		})
		provider["pendingCancelledChildInterruptions"].set(child.taskId, {
			parentTaskId: "parent",
			instanceId: child.instanceId,
			abortReady,
		})
		let markRead!: () => void
		const firstRead = new Promise<void>((resolve) => {
			markRead = resolve
		})
		const getTask = provider.getTaskWithId.bind(provider)
		vi.spyOn(provider, "getTaskWithId").mockImplementationOnce(async (id) => {
			expect(id).toBe(child.taskId)
			const result = await getTask(id)
			markRead()
			return result
		})
		const create = provider.createTaskWithHistoryItem.bind(provider)
		const install = vi
			.spyOn(provider, "createTaskWithHistoryItem")
			.mockImplementation((item, options) => create(item, { ...options, startTask: false }))
		const older = provider.showTaskWithId(child.taskId)
		try {
			await Promise.race([
				firstRead,
				older.then(() => {
					throw new Error("Recovery returned before reading the child")
				}),
			])
			await provider.showTaskWithId(other.id)
			expect(provider.getCurrentTask()?.taskId).toBe(other.id)
		} finally {
			finishAbort()
			await older
		}
		expect(install).toHaveBeenCalledOnce()
		expect(provider.getCurrentTask()?.taskId).toBe(other.id)
		expect(store.get(child.taskId)?.status).toBe("interrupted")
		expect(provider["pendingCancelledChildInterruptions"].has(child.taskId)).toBe(false)
	})

	it("checks existence again when recovery queues a restart of the current task", async () => {
		const store = provider["taskHistoryStore"]
		await child.abortTask()
		provider["pendingCancelledChildInterruptions"].set(child.taskId, {
			parentTaskId: "parent",
			instanceId: child.instanceId,
			abortReady: Promise.resolve(),
		})
		let unblock!: () => void
		const blocked = new Promise<void>((resolve) => {
			unblock = resolve
		})
		const queued = provider["enqueueHistoryTaskTransition"](() => blocked)
		const restart = vi.spyOn(provider, "restartTaskIfCurrent")
		const reopened = provider.showTaskWithId(child.taskId).then(
			() => undefined,
			(error: unknown) => error,
		)
		try {
			await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1))
			expect(store.get(child.taskId)?.status).toBe("interrupted")
			await provider.deleteTaskFromState(child.taskId)
			unblock()
			expect(await reopened).toEqual(new Error("Task not found"))
			expect(provider.getCurrentTask()).toBe(child)
			expect(store.get(child.taskId)).toBeUndefined()
		} finally {
			unblock()
			await Promise.all([queued, reopened])
		}
	})

	it("settles interruption while navigation replaces the cancelled child", async () => {
		const store = provider["taskHistoryStore"]
		const other = history("other", { workspace: storage })
		await store.upsert(other)
		child.clineMessages.push({ type: "say", say: "text", ts: 12, text: "Work before cancellation" })
		const save = taskMessages.saveTaskMessages
		let finishSave!: () => void
		let enteredSave!: () => void
		const saveReady = new Promise<void>((resolve) => {
			finishSave = resolve
		})
		const saving = new Promise<void>((resolve) => {
			enteredSave = resolve
		})
		vi.spyOn(taskMessages, "saveTaskMessages").mockImplementationOnce(async (options) => {
			enteredSave()
			await saveReady
			return save(options)
		})
		const cancellation = provider.cancelTask()
		try {
			await saving
			expect(child.abort).toBe(true)
			const opening = provider.createTaskWithHistoryItem(other, { startTask: false })
			try {
				await vi.waitFor(() => expect(provider.getCurrentTask()).toBeUndefined())
			} finally {
				finishSave()
			}
			const [opened] = await Promise.all([opening, cancellation])
			expect(provider.getCurrentTask()).toBe(opened)
			expect(provider["pendingCancelledChildInterruptions"].has(child.taskId)).toBe(false)
			const { child: saved, parent: savedParent } = savedCompletion(storage)
			expect(saved).toMatchObject({ status: "interrupted", parentTaskId: "parent" })
			expect(savedParent).toMatchObject({ status: "delegated", awaitingChildId: child.taskId })
			const restored = await provider.createTaskWithHistoryItem(saved, { startTask: false })
			expect(restored.taskId).toBe(child.taskId)
			expect(restored).not.toBe(child)
		} finally {
			finishSave()
			await cancellation
		}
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
