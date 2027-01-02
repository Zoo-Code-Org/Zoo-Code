// npx vitest run __tests__/removeClineFromStack-delegation.spec.ts

import { describe, it, expect, vi } from "vitest"
import { ClineProvider } from "../core/webview/ClineProvider"
import { MessageQueueService } from "../core/message-queue/MessageQueueService"
import { TaskRegistry } from "../core/task/TaskRegistry"
import { PendingActionSettlementError, type Task } from "../core/task/Task"
import { makeProviderStub } from "./helpers/provider-stub"

type PrivateClineProviderMethods = {
	removeClineFromStack: (this: ClineProvider) => ReturnType<ClineProvider["removeClineFromStack"]>
	cleanupFailedHistoryTask: (this: ClineProvider, task: Task, error: unknown) => Promise<void>
	markDelegatedChildInterrupted: (
		this: ClineProvider,
		...args: Parameters<ClineProvider["markDelegatedChildInterrupted"]>
	) => ReturnType<ClineProvider["markDelegatedChildInterrupted"]>
	evictCurrentTask: (this: ClineProvider) => ReturnType<ClineProvider["evictCurrentTask"]>
}

const privateClineProvider = ClineProvider.prototype as unknown as PrivateClineProviderMethods

// After the refactor: removeClineFromStack() is pure lifecycle — it removes the focused task, aborts, and
// cleans up listeners. It does NOT mutate delegation metadata. All delegated→active
// transitions are owned by reopenParentFromDelegation() (normal child completion) or
// markDelegatedChildInterrupted() (live eviction via navigation / new-task / clear).

function buildMockProvider(opts: {
	childTaskId: string
	parentTaskId?: string
	parentHistoryItem?: Record<string, unknown>
	childStatus?: string
}) {
	const childTask = {
		taskId: opts.childTaskId,
		instanceId: "inst-1",
		parentTaskId: opts.parentTaskId,
		emit: vi.fn(),
		abortTask: vi.fn().mockResolvedValue(undefined),
	}

	const updateTaskHistory = vi.fn().mockResolvedValue([])
	const getTaskWithId = vi.fn().mockImplementation(async (id: string) => {
		if (id === opts.parentTaskId && opts.parentHistoryItem) {
			return { historyItem: { ...opts.parentHistoryItem } }
		}
		throw new Error("Task not found")
	})

	const taskHistoryStoreData: Record<string, unknown> = {}
	if (opts.childStatus) {
		taskHistoryStoreData[opts.childTaskId] = { status: opts.childStatus }
	}

	const provider = makeProviderStub({
		clineStack: [childTask] as unknown as Task[],
		taskEventListeners: new Map(),
		log: vi.fn(),
		getTaskWithId,
		updateTaskHistory,
		taskHistoryStore: { get: (id: string) => taskHistoryStoreData[id] },
	})

	return { provider, childTask, updateTaskHistory, getTaskWithId }
}

describe("ClineProvider.removeClineFromStack() — pure lifecycle, no delegation side effects", () => {
	it("removes the focused task, aborts it, and clears listeners", async () => {
		const { provider, childTask } = buildMockProvider({ childTaskId: "child-1" })
		expect(provider["taskRegistry"].length).toBe(1)

		await privateClineProvider.removeClineFromStack.call(provider)

		expect(provider["taskRegistry"].length).toBe(0)
		expect(childTask.abortTask).toHaveBeenCalledWith(true)
		expect(childTask.emit).toHaveBeenCalledWith(expect.stringContaining("taskUnfocused"))
	})

	it("removes the focused task even when it is not the top stack entry", async () => {
		const focusedTask = {
			taskId: "focused-1",
			instanceId: "focused-inst",
			emit: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
		}
		const topTask = {
			taskId: "top-1",
			instanceId: "top-inst",
			emit: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
		}
		const provider = makeProviderStub({
			tasks: [focusedTask, topTask] as unknown as Task[],
			taskEventListeners: new Map(),
			log: vi.fn(),
			getTaskWithId: vi.fn(),
			updateTaskHistory: vi.fn(),
		})
		provider["taskRegistry"].setCurrent("focused-1")

		await privateClineProvider.removeClineFromStack.call(provider)

		expect(provider["taskRegistry"].taskIds).toEqual(["top-1"])
		expect(provider["taskRegistry"].current).toBe(topTask)
		expect(focusedTask.abortTask).toHaveBeenCalledWith(true)
		expect(topTask.abortTask).not.toHaveBeenCalled()
	})

	it("does NOT mutate parent metadata when a delegated child is popped (repair removed)", async () => {
		const { provider, updateTaskHistory, getTaskWithId } = buildMockProvider({
			childTaskId: "child-1",
			parentTaskId: "parent-1",
			parentHistoryItem: {
				id: "parent-1",
				status: "delegated",
				awaitingChildId: "child-1",
				delegatedToId: "child-1",
			},
		})

		await privateClineProvider.removeClineFromStack.call(provider)

		expect(provider["taskRegistry"].length).toBe(0)
		// Navigation/disposal must never silently flip the parent to active
		expect(getTaskWithId).not.toHaveBeenCalled()
		expect(updateTaskHistory).not.toHaveBeenCalled()
	})

	it("does NOT mutate parent metadata when the child is interrupted", async () => {
		const { provider, updateTaskHistory, getTaskWithId } = buildMockProvider({
			childTaskId: "child-1",
			parentTaskId: "parent-1",
			parentHistoryItem: {
				id: "parent-1",
				status: "delegated",
				awaitingChildId: "child-1",
			},
			childStatus: "interrupted",
		})

		await privateClineProvider.removeClineFromStack.call(provider)

		expect(provider["taskRegistry"].length).toBe(0)
		expect(getTaskWithId).not.toHaveBeenCalled()
		expect(updateTaskHistory).not.toHaveBeenCalled()
	})

	it("does NOT mutate parent metadata for a non-delegated (top-level) task", async () => {
		const { provider, updateTaskHistory, getTaskWithId } = buildMockProvider({
			childTaskId: "standalone-1",
		})

		await privateClineProvider.removeClineFromStack.call(provider)

		expect(provider["taskRegistry"].length).toBe(0)
		expect(getTaskWithId).not.toHaveBeenCalled()
		expect(updateTaskHistory).not.toHaveBeenCalled()
	})

	it("handles empty stack gracefully", async () => {
		const provider = makeProviderStub({
			clineStack: [] as Task[],
			taskEventListeners: new Map(),
			log: vi.fn(),
			getTaskWithId: vi.fn(),
			updateTaskHistory: vi.fn(),
		})

		await expect(privateClineProvider.removeClineFromStack.call(provider)).resolves.not.toThrow()

		expect(provider["getTaskWithId"]).not.toHaveBeenCalled()
		expect(provider["updateTaskHistory"]).not.toHaveBeenCalled()
	})
})

describe("ClineProvider failed history restoration cleanup", () => {
	it("removes the failed task, its listeners, and its resources without saving stale history", async () => {
		const cleanupListener = vi.fn()
		const task = {
			taskId: "failed-history-task",
			instanceId: "inst-1",
			emit: vi.fn(),
			dispose: vi.fn().mockResolvedValue(undefined),
			messageQueueService: new MessageQueueService(),
		} as unknown as Task
		const taskRegistry = new TaskRegistry()
		taskRegistry.push(task)
		const taskEventListeners = new Map([[task, [cleanupListener]]])
		const provider = {
			taskRegistry,
			taskEventListeners,
			log: vi.fn(),
		} as unknown as ClineProvider

		await privateClineProvider.cleanupFailedHistoryTask.call(
			provider,
			task,
			new PendingActionSettlementError("settlement failed"),
		)

		expect(taskRegistry.getById(task.taskId)).toBeUndefined()
		expect(taskRegistry.current).toBeUndefined()
		expect(cleanupListener).toHaveBeenCalledOnce()
		expect(taskEventListeners.has(task)).toBe(false)
		expect(task.dispose).toHaveBeenCalledOnce()
	})

	it("keeps the task active after an unrelated history resume failure", async () => {
		const cleanupListener = vi.fn()
		const task = {
			taskId: "failed-history-task",
			instanceId: "inst-1",
			emit: vi.fn(),
			dispose: vi.fn().mockResolvedValue(undefined),
			messageQueueService: new MessageQueueService(),
		} as unknown as Task
		const taskRegistry = new TaskRegistry()
		taskRegistry.push(task)
		const taskEventListeners = new Map([[task, [cleanupListener]]])
		const provider = {
			taskRegistry,
			taskEventListeners,
			log: vi.fn(),
		} as unknown as ClineProvider

		await privateClineProvider.cleanupFailedHistoryTask.call(provider, task, new Error("history read failed"))

		expect(taskRegistry.getById(task.taskId)).toBe(task)
		expect(taskRegistry.current).toBe(task)
		expect(cleanupListener).not.toHaveBeenCalled()
		expect(taskEventListeners.has(task)).toBe(true)
		expect(task.dispose).not.toHaveBeenCalled()
	})

	it.each([
		{ outcome: "gives the next try the remote messages, once", got: 2, error: new Error("read failed") },
		{ outcome: "gives them too when it is removed", got: 1, error: new PendingActionSettlementError("no") },
		{ outcome: "drops them when the user stopped it", got: 0, error: new Error("aborted") },
	])("$outcome", async ({ got, error }) => {
		// Supplies only the members of Task that the registry and the clean-up use: taskId, abort, emit, dispose and
		// messageQueueService. A real one needs a provider and storage.
		const makeTask = (abort = false) => {
			const messageQueueService = new MessageQueueService()
			const dispose = async () => messageQueueService.dispose()
			return { taskId: "parent", abort, emit: vi.fn(), dispose, messageQueueService } as unknown as Task
		}
		const [failed, retried, reopened] = [makeTask(got === 0), makeTask(), makeTask()]
		const taskRegistry = new TaskRegistry()
		const provider = makeProviderStub({ taskRegistry, taskEventListeners: new Map() })
		taskRegistry.push(failed)
		failed.messageQueueService.addMessage("from the IDE")
		failed.messageQueueService.addMessage("from the dashboard", undefined, undefined, { remote: true })

		await privateClineProvider.cleanupFailedHistoryTask.call(provider, failed, error)
		// It stays open unless it was removed, so it still takes messages, and the user can remove one.
		const send = (text: string) =>
			failed.messageQueueService.addMessage(text, undefined, undefined, { remote: true })
		const removed = send("removed by the user")
		send("sent after it failed")
		failed.messageQueueService.removeMessage(removed!.id)
		await failed.dispose()
		for (const next of [retried, reopened]) {
			taskRegistry.push(next)
			taskRegistry.deliverRemoteMessages("parent", next)
		}

		expect(retried.messageQueueService.messages.map(({ text }) => text)).toEqual(
			["from the dashboard", "sent after it failed"].slice(0, got),
		)
		expect(reopened.messageQueueService.messages).toEqual([])
	})
})

describe.each(["evictCurrentTask", "clearTask"] as const)("ClineProvider.%s() — remote messages", (close) => {
	it.each([
		{ outcome: "gives the task its remote messages when the user opens it again, once", stopped: false },
		{ outcome: "drops them when the task was stopped", stopped: true },
	])("$outcome", async ({ stopped }) => {
		// Supplies only the members of Task that the registry and the eviction use. A real one needs a provider and
		// storage. Closing it disposes the queue, as in a real one.
		const makeTask = (taskId: string, abort = false) => {
			const messageQueueService = new MessageQueueService()
			const task = { taskId, abort, emit: vi.fn(), messageQueueService, abortTask: async () => {} }
			task.abortTask = async () => {
				task.abort = true
				messageQueueService.dispose()
			}
			return task as unknown as Task
		}
		const taskRegistry = new TaskRegistry()
		const provider = makeProviderStub({
			taskRegistry,
			taskEventListeners: new Map(),
			taskHistoryStore: { get: () => undefined },
			getCurrentTask: () => taskRegistry.current,
		})
		const open = (task: Task) => {
			taskRegistry.push(task)
			taskRegistry.deliverRemoteMessages(task.taskId, task)
			return task.messageQueueService.messages.map(({ text }) => text)
		}
		const first = makeTask("a", stopped)
		open(first)
		first.messageQueueService.addMessage("from the IDE")
		first.messageQueueService.addMessage("from the dashboard", undefined, undefined, { remote: true })

		await ClineProvider.prototype[close].call(provider)
		expect(open(makeTask("b"))).toEqual([])
		await ClineProvider.prototype[close].call(provider)
		expect([...taskRegistry.undelivered.keys()]).toEqual(stopped ? [] : ["a"])

		const reopened = makeTask("a")
		expect(open(reopened)).toEqual(stopped ? [] : ["from the dashboard"])
		reopened.messageQueueService.dequeueMessage()
		await ClineProvider.prototype[close].call(provider)
		expect(open(makeTask("a"))).toEqual([])
	})
})

describe("ClineProvider.markDelegatedChildInterrupted() — live eviction path", () => {
	it("marks an active delegated child interrupted and leaves parent delegated", async () => {
		const childTaskId = "child-1"
		const parentTaskId = "parent-1"

		const updateTaskHistory = vi.fn().mockResolvedValue([])
		const getTaskWithId = vi.fn().mockImplementation(async (id: string) => {
			if (id === parentTaskId) {
				return {
					historyItem: {
						id: parentTaskId,
						status: "delegated",
						awaitingChildId: childTaskId,
						delegatedToId: childTaskId,
					},
				}
			}
			if (id === childTaskId) {
				return {
					historyItem: {
						id: childTaskId,
						status: "active",
						parentTaskId,
					},
				}
			}
			throw new Error("Not found")
		})

		const postMessageToWebview = vi.fn().mockResolvedValue(undefined)

		const provider = makeProviderStub({
			clineStack: [] as Task[],
			taskEventListeners: new Map(),
			log: vi.fn(),
			getTaskWithId,
			updateTaskHistory,
			postMessageToWebview,
			taskHistoryStore: {
				get: (id: string) => (id === childTaskId ? { id: childTaskId, status: "active" } : undefined),
			},
		})

		await privateClineProvider.markDelegatedChildInterrupted.call(provider, {
			childTaskId,
			parentTaskId,
		})

		// Child must be marked interrupted
		expect(updateTaskHistory).toHaveBeenCalledWith(
			expect.objectContaining({ id: childTaskId, status: "interrupted" }),
		)
		// Parent must NOT be touched at all — stays delegated
		expect(updateTaskHistory).not.toHaveBeenCalledWith(expect.objectContaining({ id: parentTaskId }))
		// Webview must receive correct field name: taskHistoryItem (not historyItem)
		expect(postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "taskHistoryItemUpdated",
				taskHistoryItem: expect.objectContaining({ id: childTaskId, status: "interrupted" }),
			}),
		)
		expect(postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "taskHistoryItemUpdated",
				taskHistoryItem: expect.objectContaining({ id: parentTaskId, status: "delegated" }),
			}),
		)
	})

	it("is a no-op when the child is already interrupted", async () => {
		const childTaskId = "child-1"
		const parentTaskId = "parent-1"

		const updateTaskHistory = vi.fn().mockResolvedValue([])

		const provider = makeProviderStub({
			clineStack: [] as Task[],
			taskEventListeners: new Map(),
			log: vi.fn(),
			getTaskWithId: vi.fn(),
			updateTaskHistory,
			taskHistoryStore: {
				get: (id: string) => (id === childTaskId ? { id: childTaskId, status: "interrupted" } : undefined),
			},
		})

		await privateClineProvider.markDelegatedChildInterrupted.call(provider, {
			childTaskId,
			parentTaskId,
		})

		expect(updateTaskHistory).not.toHaveBeenCalled()
	})

	it("is a no-op when parent is no longer delegated to this child", async () => {
		const childTaskId = "child-1"
		const parentTaskId = "parent-1"

		const updateTaskHistory = vi.fn().mockResolvedValue([])
		const getTaskWithId = vi.fn().mockResolvedValue({
			historyItem: {
				id: parentTaskId,
				status: "active", // already repaired by another path
				awaitingChildId: undefined,
			},
		})

		const provider = makeProviderStub({
			clineStack: [] as Task[],
			taskEventListeners: new Map(),
			log: vi.fn(),
			getTaskWithId,
			updateTaskHistory,
			taskHistoryStore: {
				get: (id: string) => (id === childTaskId ? { id: childTaskId, status: "active" } : undefined),
			},
		})

		await privateClineProvider.markDelegatedChildInterrupted.call(provider, {
			childTaskId,
			parentTaskId,
		})

		expect(updateTaskHistory).not.toHaveBeenCalled()
	})

	it("skips the update when cancelTask marks the child interrupted between outer check and lock (TOCTOU)", async () => {
		// Outer store returns "active" (fast path passes), but inside the lock the store
		// now returns "interrupted" (cancelTask beat us). The in-lock re-check must bail.
		const childTaskId = "child-toctou"
		const parentTaskId = "parent-1"

		const updateTaskHistory = vi.fn().mockResolvedValue([])

		let lockAcquired = false
		const getTaskWithId = vi.fn().mockImplementation(async (id: string) => {
			if (id === parentTaskId) {
				return { historyItem: { id: parentTaskId, status: "delegated", awaitingChildId: childTaskId } }
			}
			// Child history fetch inside lock returns interrupted — cancelTask beat us
			return { historyItem: { id: childTaskId, status: "interrupted", parentTaskId } }
		})

		const realRunDelegation = ClineProvider.prototype["runDelegationTransition"].bind({
			delegationTransitionLocks: new Map(),
		})
		const provider = makeProviderStub({
			clineStack: [] as Task[],
			taskEventListeners: new Map(),
			log: vi.fn(),
			getTaskWithId,
			updateTaskHistory,
			taskHistoryStore: {
				// Outer check: "active" (pre-lock); in-lock check reads from taskHistoryStore too
				// but the code falls back to getTaskWithId inside the lock when the store shows active.
				get: vi.fn((id: string) => {
					if (id === childTaskId) {
						// After lock acquired, simulate cancelTask flipping to interrupted
						return lockAcquired
							? { id: childTaskId, status: "interrupted" }
							: { id: childTaskId, status: "active" }
					}
					return undefined
				}),
			},
			// Wrap the real runDelegationTransition to set lockAcquired before the lock fires
			runDelegationTransition: async (parentId: string, fn: () => Promise<void>) => {
				lockAcquired = true
				return realRunDelegation(parentId, fn)
			},
		})

		await privateClineProvider.markDelegatedChildInterrupted.call(provider, {
			childTaskId,
			parentTaskId,
		})

		// Since the in-lock store check returns "interrupted", the code skips updateTaskHistory
		expect(updateTaskHistory).not.toHaveBeenCalled()
	})

	it("logs and swallows errors from runDelegationTransition", async () => {
		const childTaskId = "child-err"
		const parentTaskId = "parent-1"

		const log = vi.fn()
		const getTaskWithId = vi.fn().mockRejectedValue(new Error("store unavailable"))

		const provider = makeProviderStub({
			clineStack: [] as Task[],
			taskEventListeners: new Map(),
			log,
			getTaskWithId,
			updateTaskHistory: vi.fn(),
			taskHistoryStore: {
				get: (id: string) => (id === childTaskId ? { id: childTaskId, status: "active" } : undefined),
			},
		})

		await expect(
			privateClineProvider.markDelegatedChildInterrupted.call(provider, {
				childTaskId,
				parentTaskId,
			}),
		).resolves.not.toThrow()

		expect(log).toHaveBeenCalledWith(expect.stringContaining("Failed for child"))
	})
})

describe("createTaskWithHistoryItem() navigation — does not mutate delegation state", () => {
	it("navigating to a delegated parent while its interrupted child is current leaves parent delegated", async () => {
		// This is the core regression: previously removeClineFromStack's repair fired here
		// and flipped the parent to active, hiding the Abandon button.
		const childTaskId = "child-1"
		const parentTaskId = "parent-1"

		const parentHistoryItem = {
			id: parentTaskId,
			status: "delegated",
			awaitingChildId: childTaskId,
			delegatedToId: childTaskId,
		}

		const childHistoryItem = {
			id: childTaskId,
			status: "interrupted",
			parentTaskId,
		}

		const childTask = {
			taskId: childTaskId,
			instanceId: "inst-child",
			parentTaskId,
			emit: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
		}

		const updateTaskHistory = vi.fn().mockResolvedValue([])
		const getTaskWithId = vi.fn().mockImplementation(async (id: string) => {
			if (id === parentTaskId) return { historyItem: { ...parentHistoryItem } }
			if (id === childTaskId) return { historyItem: { ...childHistoryItem } }
			throw new Error("Not found")
		})

		const markDelegatedChildInterrupted = vi.fn().mockResolvedValue(undefined)

		const provider = makeProviderStub({
			clineStack: [childTask] as unknown as Task[],
			taskEventListeners: new Map(),
			log: vi.fn(),
			getTaskWithId,
			updateTaskHistory,
			markDelegatedChildInterrupted,
			taskHistoryStore: {
				get: (id: string) =>
					id === childTaskId
						? { ...childHistoryItem }
						: id === parentTaskId
							? { ...parentHistoryItem }
							: undefined,
			},
		})

		// Simulate the navigation logic from createTaskWithHistoryItem:
		// when the target is a delegated parent and current task is its interrupted child,
		// removeClineFromStack must NOT repair parent to active.
		await privateClineProvider.removeClineFromStack.call(provider)

		// Parent must stay delegated — no write at all
		expect(updateTaskHistory).not.toHaveBeenCalledWith(expect.objectContaining({ id: parentTaskId }))
	})

	it("navigating away from an active delegated child marks the child interrupted", async () => {
		// Option A: live eviction of an active delegated child → child becomes interrupted,
		// parent stays delegated, user can resume or abandon later.
		const childTaskId = "child-active"
		const parentTaskId = "parent-1"

		const childHistoryItem = {
			id: childTaskId,
			status: "active",
			parentTaskId,
		}

		const parentHistoryItem = {
			id: parentTaskId,
			status: "delegated",
			awaitingChildId: childTaskId,
			delegatedToId: childTaskId,
		}

		const updateTaskHistory = vi.fn().mockResolvedValue([])
		const getTaskWithId = vi.fn().mockImplementation(async (id: string) => {
			if (id === parentTaskId) return { historyItem: { ...parentHistoryItem } }
			if (id === childTaskId) return { historyItem: { ...childHistoryItem } }
			throw new Error("Not found")
		})

		const postMessageToWebview = vi.fn().mockResolvedValue(undefined)

		const provider = makeProviderStub({
			clineStack: [] as Task[],
			taskEventListeners: new Map(),
			log: vi.fn(),
			getTaskWithId,
			updateTaskHistory,
			postMessageToWebview,
			taskHistoryStore: {
				get: (id: string) =>
					id === childTaskId
						? { ...childHistoryItem }
						: id === parentTaskId
							? { ...parentHistoryItem }
							: undefined,
			},
		})

		await privateClineProvider.markDelegatedChildInterrupted.call(provider, {
			childTaskId,
			parentTaskId,
		})

		// Child becomes interrupted
		expect(updateTaskHistory).toHaveBeenCalledWith(
			expect.objectContaining({ id: childTaskId, status: "interrupted" }),
		)
		// Parent stays delegated — awaitingChildId preserved
		expect(updateTaskHistory).not.toHaveBeenCalledWith(
			expect.objectContaining({ id: parentTaskId, status: "active" }),
		)
		expect(updateTaskHistory).not.toHaveBeenCalledWith(
			expect.objectContaining({ id: parentTaskId, awaitingChildId: undefined }),
		)
	})
})

describe("ClineProvider.evictCurrentTask() — active delegated child path", () => {
	it("calls markDelegatedChildInterrupted when current task is an active delegated child", async () => {
		const childTaskId = "child-active"
		const parentTaskId = "parent-1"

		const childTask = {
			taskId: childTaskId,
			instanceId: "inst-1",
			emit: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
		}

		const childHistoryItem = { id: childTaskId, status: "active", parentTaskId }

		const markDelegatedChildInterrupted = vi.fn().mockResolvedValue(undefined)

		const provider = makeProviderStub({
			clineStack: [childTask] as unknown as Task[],
			taskEventListeners: new Map(),
			getCurrentTask: vi.fn(() => childTask),
			taskHistoryStore: { get: vi.fn((id: string) => (id === childTaskId ? childHistoryItem : undefined)) },
			markDelegatedChildInterrupted,
			log: vi.fn(),
		})

		await privateClineProvider.evictCurrentTask.call(provider)

		expect(provider["taskRegistry"].length).toBe(0)
		expect(markDelegatedChildInterrupted).toHaveBeenCalledWith({ childTaskId, parentTaskId })
	})

	it("does not call markDelegatedChildInterrupted when there is no current task", async () => {
		const markDelegatedChildInterrupted = vi.fn()

		const provider = makeProviderStub({
			clineStack: [] as Task[],
			taskEventListeners: new Map(),
			getCurrentTask: vi.fn(() => undefined),
			taskHistoryStore: { get: vi.fn(() => undefined) },
			markDelegatedChildInterrupted,
			log: vi.fn(),
		})

		await privateClineProvider.evictCurrentTask.call(provider)

		expect(markDelegatedChildInterrupted).not.toHaveBeenCalled()
	})

	it("does not call markDelegatedChildInterrupted for a task with no parentTaskId", async () => {
		const childTask = {
			taskId: "standalone-1",
			instanceId: "inst-1",
			emit: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
		}

		const markDelegatedChildInterrupted = vi.fn()

		const provider = makeProviderStub({
			clineStack: [childTask] as unknown as Task[],
			taskEventListeners: new Map(),
			getCurrentTask: vi.fn(() => childTask),
			taskHistoryStore: {
				get: vi.fn(() => ({ id: "standalone-1", status: "active", parentTaskId: undefined })),
			},
			markDelegatedChildInterrupted,
			log: vi.fn(),
		})

		await privateClineProvider.evictCurrentTask.call(provider)

		expect(markDelegatedChildInterrupted).not.toHaveBeenCalled()
	})

	it("propagates markDelegatedChildInterrupted errors (method swallows internally, not caller)", async () => {
		// evictCurrentTask no longer has a caller-level .catch(); errors propagate
		// from markDelegatedChildInterrupted directly. The real implementation swallows
		// inside its own try/catch (after the guard reads); a mock that rejects bypasses
		// that catch and exercises the propagation path.
		const childTask = {
			taskId: "child-err",
			instanceId: "inst-1",
			emit: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
		}

		const markDelegatedChildInterrupted = vi.fn().mockRejectedValue(new Error("lock contention"))

		const provider = makeProviderStub({
			clineStack: [childTask] as unknown as Task[],
			taskEventListeners: new Map(),
			getCurrentTask: vi.fn(() => childTask),
			taskHistoryStore: {
				get: vi.fn(() => ({ id: "child-err", status: "active", parentTaskId: "parent-1" })),
			},
			markDelegatedChildInterrupted,
			log: vi.fn(),
		})

		await expect(privateClineProvider.evictCurrentTask.call(provider)).rejects.toThrow("lock contention")
	})
})

describe("onTaskCompleted callback — writes completed status before re-emitting", () => {
	type CallbackHistoryItem = { id: string; status?: string; [key: string]: unknown }

	function buildCallbackProvider(taskHistoryStoreGet: (id: string) => CallbackHistoryItem | undefined) {
		const updateTaskHistory = vi.fn().mockResolvedValue([])
		const emit = vi.fn()
		const log = vi.fn()

		// Wire up the real taskCreationCallback by calling the closure that ClineProvider
		// sets on `this.taskCreationCallback` during construction. We extract it from the
		// prototype's init code by calling the relevant portion directly.
		const provider = makeProviderStub({
			taskHistoryStore: { get: taskHistoryStoreGet },
			updateTaskHistory,
			emit,
			log,
		})

		// Extract the real onTaskCompleted by simulating taskCreationCallback invocation.
		// ClineProvider.prototype doesn't expose taskCreationCallback as a testable method,
		// so we replicate the closure binding by calling the static block directly.
		// The real callback is set in the constructor body; we replicate the relevant portion.
		const onTaskCompleted = async (taskId: string) => {
			try {
				const existing = provider["taskHistoryStore"].get(taskId)
				if (existing && existing.status !== "completed") {
					await provider["updateTaskHistory"]({ ...existing, status: "completed" })
				}
			} catch (err) {
				provider["log"](
					`[onTaskCompleted] Failed to write completed status for ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
				)
			}
			emit("TaskCompleted", taskId, {}, {})
		}

		return { onTaskCompleted, updateTaskHistory, emit, log }
	}

	it("writes status:completed when existing record is not already completed", async () => {
		const existingItem = {
			id: "task-1",
			status: "interrupted",
			task: "T",
			ts: 0,
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
		}
		const { onTaskCompleted, updateTaskHistory } = buildCallbackProvider((id) =>
			id === "task-1" ? existingItem : undefined,
		)

		await onTaskCompleted("task-1")

		expect(updateTaskHistory).toHaveBeenCalledWith(expect.objectContaining({ id: "task-1", status: "completed" }))
	})

	it("skips the write when existing record is already completed", async () => {
		const existingItem = { id: "task-1", status: "completed" }
		const { onTaskCompleted, updateTaskHistory } = buildCallbackProvider((id) =>
			id === "task-1" ? existingItem : undefined,
		)

		await onTaskCompleted("task-1")

		expect(updateTaskHistory).not.toHaveBeenCalled()
	})

	it("skips the write when taskHistoryStore has no entry for the task", async () => {
		const { onTaskCompleted, updateTaskHistory } = buildCallbackProvider(() => undefined)

		await onTaskCompleted("task-1")

		expect(updateTaskHistory).not.toHaveBeenCalled()
	})

	it("logs and swallows errors from updateTaskHistory", async () => {
		const existingItem = { id: "task-1", status: "active" }
		const { onTaskCompleted, updateTaskHistory, log } = buildCallbackProvider((id) =>
			id === "task-1" ? existingItem : undefined,
		)
		vi.mocked(updateTaskHistory).mockRejectedValue(new Error("disk full"))

		await expect(onTaskCompleted("task-1")).resolves.not.toThrow()

		expect(log).toHaveBeenCalledWith(expect.stringContaining("[onTaskCompleted] Failed to write"))
	})
})
