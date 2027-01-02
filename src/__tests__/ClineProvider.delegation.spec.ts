// npx vitest run __tests__/provider-delegation.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { describe, it, expect, vi } from "vitest"
import type { HistoryItem } from "@roo-code/types"
import { providerIdentifiers, RooCodeEventName } from "@roo-code/types"
import { ClineProvider } from "../core/webview/ClineProvider"
import { MessageQueueService } from "../core/message-queue/MessageQueueService"
import type { Task } from "../core/task/Task"
import { TaskScheduler } from "../core/task/TaskScheduler"
import { LifecycleTransitionError } from "../core/task-persistence"
import { TaskSupersededError } from "@roo-code/core"
import { makeProviderStub } from "./helpers/provider-stub"

const parentHistoryItem: HistoryItem = {
	id: "parent-1",
	task: "Parent",
	tokensIn: 0,
	tokensOut: 0,
	totalCost: 0,
	childIds: [],
} as unknown as HistoryItem

/** For a double that has only what the registry reads. */
const asTask = (double: { taskId: string; messageQueueService: MessageQueueService }) => double as unknown as Task

/** Opens a double for good, as far as its messages go. */
function open(provider: ClineProvider, double: Parameters<typeof asTask>[0]) {
	provider["taskRegistry"].push(asTask(double))
	provider["taskRegistry"].deliverRemoteMessages(double.taskId, asTask(double))
}

/** Minimal taskHistoryStore stub whose atomicReadAndUpdate calls the updater with the parent item. */
function makeStoreStub(
	overrides: Partial<
		Record<"atomicReadAndUpdate" | "get" | "clearPendingActionIfMatching", ReturnType<typeof vi.fn>>
	> = {},
) {
	return {
		invalidate: vi.fn().mockResolvedValue(undefined),
		atomicReadAndUpdate: vi.fn(async (_taskId: string, updater: (h: HistoryItem) => HistoryItem) => {
			updater(parentHistoryItem)
			return []
		}),
		get: vi.fn().mockReturnValue(undefined),
		...overrides,
	}
}

/**
 * Parent task double with the methods delegateParentAndOpenChild reads from
 * `parent`. Without flushPendingToolResultsToHistory the method hits its
 * non-fatal flush-error branch and never reaches the happy delegation path.
 */
const makeParentTask = () => ({
	taskId: "parent-1",
	apiConfiguration: { apiProvider: providerIdentifiers.anthropic, anthropicApiKey: "task-local-key" },
	getTaskMode: vi.fn().mockResolvedValue("code"),
	getTaskApiConfigName: vi.fn().mockResolvedValue("task-local-profile"),
	emit: vi.fn(),
	flushPendingToolResultsToHistory: vi.fn().mockResolvedValue(true),
	retrySaveApiConversationHistory: vi.fn(),
})

describe("ClineProvider.delegateParentAndOpenChild()", () => {
	it("rejects a stale restored action before delegation side effects", async () => {
		const parentTask = makeParentTask()
		const removeClineFromStack = vi.fn()
		const createTask = vi.fn()
		const handleModeSwitch = vi.fn()
		const taskHistoryStore = makeStoreStub({
			get: vi.fn().mockReturnValue({
				...parentHistoryItem,
				pendingAction: {
					kind: "create_subtask",
					actionId: "current-action",
					approvalText: "{}",
					mode: "code",
					message: "Do something",
					todos: [],
				},
			}),
		})
		const provider = makeProviderStub({
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack,
			createTask,
			handleModeSwitch,
			taskHistoryStore,
		})

		await expect(
			ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
				parentTaskId: "parent-1",
				message: "Do something",
				initialTodos: [],
				mode: "code",
				pendingActionId: "stale-action",
			}),
		).rejects.toThrow("Pending action mismatch")

		expect(parentTask.flushPendingToolResultsToHistory).not.toHaveBeenCalled()
		expect(removeClineFromStack).not.toHaveBeenCalled()
		expect(handleModeSwitch).not.toHaveBeenCalled()
		expect(createTask).not.toHaveBeenCalled()
		expect(taskHistoryStore.atomicReadAndUpdate).not.toHaveBeenCalled()
	})

	it.each([
		{ when: "to the child", navigates: false },
		{
			when: "to the parent when it opens again, if the user closed the child by opening another task",
			navigates: true,
		},
	])("hands the remote messages that arrived while the parent was closing $when", async ({ navigates }) => {
		const parentTask = { ...makeParentTask(), messageQueueService: new MessageQueueService() }
		const child = {
			taskId: "child-1",
			run: vi.fn().mockResolvedValue(undefined),
			messageQueueService: new MessageQueueService(),
		}
		parentTask.flushPendingToolResultsToHistory.mockImplementation(async () => {
			parentTask.messageQueueService.addMessage("from the IDE")
			parentTask.messageQueueService.addMessage("from the dashboard", undefined, undefined, { remote: true })
			return true
		})
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack: vi.fn(async () => {
				parentTask.messageQueueService.addMessage("last moment", undefined, undefined, { remote: true })
				parentTask.messageQueueService.dispose()
			}),
			createTask: vi.fn(async () => {
				provider["taskRegistry"].push(asTask(child))
				return asTask(child)
			}),
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore: makeStoreStub({
				atomicReadAndUpdate: vi.fn(async () => {
					if (navigates) provider["taskRegistry"].remove("child-1")
				}),
			}),
		})

		await ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
			parentTaskId: "parent-1",
			message: "Do something",
			initialTodos: [],
			mode: "code",
		})
		const reopened = { taskId: "parent-1", messageQueueService: new MessageQueueService() }
		open(provider, reopened)

		// One from the IDE would approve the next prompt, so it is not passed on.
		const passedOn = [
			{ text: "from the dashboard", remote: true },
			{ text: "last moment", remote: true },
		]
		expect(child.messageQueueService.messages).toMatchObject(navigates ? [] : passedOn)
		expect(reopened.messageQueueService.messages).toMatchObject(navigates ? passedOn : [])
	})

	it.each([
		{ when: "before the parent closes", early: true },
		{ when: "while the parent closes", early: false },
	])("drops the remote messages when the user stops the parent $when", async ({ early }) => {
		const parentTask = { ...makeParentTask(), abort: false, messageQueueService: new MessageQueueService() }
		const child = {
			taskId: "child-1",
			run: vi.fn().mockResolvedValue(undefined),
			messageQueueService: new MessageQueueService(),
		}
		// What Stop does to the parent once it has read its history.
		const stop = () => {
			parentTask.abort = true
			provider["taskRegistry"].undelivered.delete("parent-1")
		}
		parentTask.flushPendingToolResultsToHistory.mockImplementation(async () => {
			parentTask.messageQueueService.addMessage("from the dashboard", undefined, undefined, { remote: true })
			if (early) stop()
			return true
		})
		const provider: ClineProvider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack: vi.fn(async () => {
				if (!early) stop()
			}),
			createTask: vi.fn(async () => {
				provider["taskRegistry"].push(asTask(child))
				return asTask(child)
			}),
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore: makeStoreStub({ atomicReadAndUpdate: vi.fn() }),
		})

		await ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
			parentTaskId: "parent-1",
			message: "Do something",
			initialTodos: [],
			mode: "code",
		})

		expect(child.messageQueueService.messages).toEqual([])
		expect(provider["taskRegistry"].undelivered.has("parent-1")).toBe(false)
	})

	it.each([
		["when the delegation fails", true],
		["the next time it opens, when the delegation fails and it cannot be restored", false],
	])("gives the parent its remote messages back %s", async (_when, reopens) => {
		const createTaskWithHistoryItem = vi.fn()
		const parentTask = { ...makeParentTask(), messageQueueService: new MessageQueueService() }
		const restored = { taskId: "parent-1", messageQueueService: new MessageQueueService() }
		const child = { taskId: "child-1", run: vi.fn(), messageQueueService: new MessageQueueService() }
		const persistError = new Error("parent metadata persist failed")
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack: vi.fn(async () => {
				parentTask.messageQueueService.addMessage("from the IDE")
				parentTask.messageQueueService.addMessage("from the dashboard", undefined, undefined, { remote: true })
				parentTask.messageQueueService.dispose()
			}),
			createTask: vi.fn().mockResolvedValue(child),
			getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentHistoryItem }),
			deleteTaskWithId: vi.fn(),
			createTaskWithHistoryItem,
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore: makeStoreStub({ atomicReadAndUpdate: vi.fn().mockRejectedValue(persistError) }),
		})
		createTaskWithHistoryItem.mockImplementation(async () => {
			if (reopens) open(provider, restored)
			else throw new Error("the parent cannot be opened")
		})

		await expect(
			ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
				parentTaskId: "parent-1",
				message: "Do something",
				initialTodos: [],
				mode: "code",
			}),
		).rejects.toThrow(persistError)
		if (!reopens) open(provider, restored)

		expect(restored.messageQueueService.messages).toMatchObject([{ text: "from the dashboard", remote: true }])
		expect(restored.messageQueueService.messages).toHaveLength(1)
		expect(child.messageQueueService.messages).toEqual([])
	})

	it("keeps the remote messages of a parent whose setup fails after it opened, for the next try", async () => {
		const makeParent = () => ({
			taskId: "parent-1",
			emit: vi.fn(),
			messageQueueService: new MessageQueueService(),
		})
		const [failed, restored] = [makeParent(), makeParent()]
		const provider = makeProviderStub({
			getState: vi.fn().mockRejectedValue(new Error("the settings cannot be read")),
		})
		const closed = new MessageQueueService()
		closed.addMessage("from the dashboard", undefined, undefined, { remote: true })
		provider["taskRegistry"].undelivered.keep("parent-1", closed.messages)

		await expect(ClineProvider.prototype.addClineToStack.call(provider, asTask(failed), true)).rejects.toThrow(
			"the settings cannot be read",
		)
		expect(provider["taskRegistry"].current).toBe(failed)
		expect(failed.messageQueueService.messages).toEqual([])

		// The next try replaces the failed instance in place.
		provider["taskRegistry"].replace("parent-1", asTask(restored))
		expect(restored.messageQueueService.messages).toMatchObject([{ text: "from the dashboard", remote: true }])
		expect(restored.messageQueueService.messages).toHaveLength(1)
	})

	it("hands a task its kept remote messages once it is open", async () => {
		const task = { taskId: "parent-1", emit: vi.fn(), messageQueueService: new MessageQueueService() }
		const provider = makeProviderStub({ getState: vi.fn().mockResolvedValue({ mode: "code" }) })
		const closed = new MessageQueueService()
		closed.addMessage("from the dashboard", undefined, undefined, { remote: true })
		provider["taskRegistry"].undelivered.keep("parent-1", closed.messages)

		await ClineProvider.prototype.addClineToStack.call(provider, asTask(task), true)
		expect(task.messageQueueService.messages).toMatchObject([{ text: "from the dashboard", remote: true }])
	})

	describe("when the child cannot be created", () => {
		const creationError = new Error("this profile is not allowed")

		function setUp(overrides: Record<string, unknown> = {}) {
			const parentTask = { ...makeParentTask(), messageQueueService: new MessageQueueService() }
			const restored = { taskId: "parent-1", messageQueueService: new MessageQueueService() }
			const steps: string[] = []
			const clearPendingActionIfMatching = vi.fn(async () => {
				steps.push("clear the action")
				return parentHistoryItem
			})
			const createTaskWithHistoryItem = vi.fn(async (_item: HistoryItem, _options: { beforeReplace(): void }) => {
				steps.push("reopen the parent")
				open(provider, restored)
				return restored
			})
			const provider: ClineProvider = makeProviderStub({
				getCurrentTask: vi.fn(() => parentTask),
				removeClineFromStack: vi.fn(async () => {
					parentTask.messageQueueService.addMessage("from the IDE")
					parentTask.messageQueueService.addMessage("from the dashboard", undefined, undefined, {
						remote: true,
					})
					parentTask.messageQueueService.dispose()
				}),
				createTask: vi.fn().mockRejectedValue(creationError),
				getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentHistoryItem }),
				createTaskWithHistoryItem,
				reopenParent: ClineProvider.prototype["reopenParent"],
				log: vi.fn(),
				taskHistoryStore: makeStoreStub({
					get: vi
						.fn()
						.mockReturnValue({ ...parentHistoryItem, pendingAction: { actionId: "create-action" } }),
					clearPendingActionIfMatching,
				}),
				...overrides,
			})
			const delegate = (pendingActionId?: string) =>
				ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
					parentTaskId: "parent-1",
					message: "Do something",
					initialTodos: [],
					mode: "code",
					pendingActionId,
				})
			return { provider, restored, steps, clearPendingActionIfMatching, createTaskWithHistoryItem, delegate }
		}

		it("reopens the parent with its remote messages, without repeating the request", async () => {
			const { provider, restored, steps, clearPendingActionIfMatching, delegate } = setUp()
			await expect(delegate("create-action")).rejects.toBe(creationError)

			expect(steps).toEqual(["clear the action", "reopen the parent"])
			expect(clearPendingActionIfMatching).toHaveBeenCalledExactlyOnceWith("parent-1", "create-action")
			expect(restored.messageQueueService.messages).toMatchObject([{ text: "from the dashboard", remote: true }])
			expect(provider["taskHistoryStore"].atomicReadAndUpdate).not.toHaveBeenCalled()
		})

		it("keeps the remote messages of a parent that cannot be reopened for the next time it opens", async () => {
			const { provider, restored, delegate } = setUp({
				createTaskWithHistoryItem: vi.fn().mockRejectedValue(new Error("the history cannot be read")),
			})
			await expect(delegate()).rejects.toBe(creationError)
			expect(provider.log).toHaveBeenCalledWith(expect.stringContaining("the history cannot be read"))

			open(provider, restored)
			expect(restored.messageQueueService.messages).toMatchObject([{ text: "from the dashboard", remote: true }])
			expect(restored.messageQueueService.messages).toHaveLength(1)
		})

		it("reopens a parent that has no stored request", async () => {
			const { steps, delegate } = setUp()
			await expect(delegate()).rejects.toBe(creationError)
			expect(steps).toEqual(["reopen the parent"])
		})

		it.each([
			{ meanwhile: "opened another task", open: { taskId: "other" }, reopened: false },
			{
				meanwhile: "opened a subtask of another task",
				open: { taskId: "x", parentTaskId: "y" },
				reopened: false,
			},
			{ meanwhile: "opened nothing", open: undefined, reopened: true },
			{
				meanwhile: "still has the child that failed to start",
				open: { taskId: "c", parentTaskId: "parent-1" },
				reopened: true,
			},
			{
				meanwhile: "opened an earlier child from the history",
				open: { taskId: "earlier", parentTaskId: "parent-1" },
				reopened: false,
			},
		])("replaces only its own child when the user $meanwhile", async ({ open, reopened }) => {
			const saved = ["parent-1", "earlier"]
			const get = vi.fn((id: string) => (saved.includes(id) ? { ...parentHistoryItem, id } : undefined))
			const { provider, createTaskWithHistoryItem, delegate } = setUp({
				taskHistoryStore: makeStoreStub({ get }),
			})
			await expect(delegate()).rejects.toBe(creationError)
			const [, options] = createTaskWithHistoryItem.mock.calls[0]
			vi.mocked(provider.getCurrentTask).mockReturnValue(open as Task | undefined)
			if (reopened) expect(() => options.beforeReplace()).not.toThrow()
			else expect(() => options.beforeReplace()).toThrow(TaskSupersededError)
		})

		it.each([
			{ parent: "another window completed", status: "completed", kept: "create-action", reopened: false },
			{ parent: "has a newer request", status: "active", kept: "newer-action", reopened: true },
		])("reopens a parent that $parent: $reopened", async ({ status, kept, reopened }) => {
			const stored = { ...parentHistoryItem, status, pendingAction: { kind: "create_subtask", actionId: kept } }
			const { provider, createTaskWithHistoryItem, delegate } = setUp({
				getTaskWithId: vi.fn().mockResolvedValue({ historyItem: stored }),
				taskHistoryStore: makeStoreStub({
					get: vi.fn().mockReturnValue({ ...stored, pendingAction: { actionId: "create-action" } }),
					clearPendingActionIfMatching: vi.fn().mockResolvedValue(stored),
				}),
			})
			await expect(delegate("create-action")).rejects.toBe(creationError)
			expect(createTaskWithHistoryItem).toHaveBeenCalledTimes(reopened ? 1 : 0)
			if (!reopened) expect(provider.log).toHaveBeenCalledWith(expect.stringContaining("request is still stored"))
		})

		it("leaves the parent closed when its request cannot be cleared, and still reports the first error", async () => {
			const clearPendingActionIfMatching = vi.fn().mockRejectedValue(new Error("disk full"))
			const get = vi.fn().mockReturnValue({ ...parentHistoryItem, pendingAction: { actionId: "create-action" } })
			const { provider, createTaskWithHistoryItem, delegate } = setUp({
				taskHistoryStore: makeStoreStub({ get, clearPendingActionIfMatching }),
			})
			await expect(delegate("create-action")).rejects.toBe(creationError)
			expect(createTaskWithHistoryItem).not.toHaveBeenCalled()
			expect(provider.log).toHaveBeenCalledWith(expect.stringContaining("disk full"))
		})
	})

	it("clears a matching pending action when delegation commits", async () => {
		const pendingAction = {
			kind: "create_subtask" as const,
			actionId: "create-action",
			approvalText: "{}",
			mode: "code",
			message: "Do something",
			todos: [],
		}
		let current: HistoryItem = { ...parentHistoryItem, status: "active", pendingAction }
		const taskHistoryStore = {
			invalidate: vi.fn().mockResolvedValue(undefined),
			get: vi.fn(() => current),
			atomicReadAndUpdate: vi.fn(async (_taskId: string, updater: (item: HistoryItem) => HistoryItem) => {
				current = updater(current)
				return [current]
			}),
		}
		const parentTask = makeParentTask()
		const child = { taskId: "child-1", run: vi.fn().mockResolvedValue(undefined) }
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask: vi.fn().mockResolvedValue(child),
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore,
		})

		await ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
			parentTaskId: "parent-1",
			message: "Do something",
			initialTodos: [],
			mode: "code",
			pendingActionId: "create-action",
		})

		expect(current.pendingAction).toBeUndefined()
		expect(current).toMatchObject({ status: "delegated", awaitingChildId: "child-1" })
	})

	it("rolls back when pending-action ownership changes before the atomic parent update", async () => {
		const pendingAction = {
			kind: "create_subtask" as const,
			actionId: "create-action",
			approvalText: "{}",
			mode: "code",
			message: "Do something",
			todos: [],
		}
		const parentTask = makeParentTask()
		const child = { taskId: "child-1", run: vi.fn().mockResolvedValue(undefined) }
		const getCurrentTask = vi.fn((): { taskId: string } => parentTask)
		const createTask = vi.fn(async () => {
			getCurrentTask.mockReturnValue(child)
			return child
		})
		const replacementAction = { ...pendingAction, actionId: "replacement-action" }
		const taskHistoryStore = makeStoreStub({
			get: vi.fn().mockReturnValue({ ...parentHistoryItem, status: "active", pendingAction }),
			atomicReadAndUpdate: vi.fn(async (_taskId: string, updater: (item: HistoryItem) => HistoryItem) => {
				updater({ ...parentHistoryItem, status: "active", pendingAction: replacementAction })
				return []
			}),
		})
		const deleteTaskWithId = vi.fn().mockResolvedValue(undefined)
		const createTaskWithHistoryItem = vi.fn().mockResolvedValue(undefined)
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask,
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask,
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			deleteTaskWithId,
			getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentHistoryItem }),
			createTaskWithHistoryItem,
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore,
		})

		await expect(
			ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
				parentTaskId: "parent-1",
				message: "Do something",
				initialTodos: [],
				mode: "code",
				pendingActionId: "create-action",
			}),
		).rejects.toThrow("Pending action mismatch for parent parent-1")

		expect(child.run).not.toHaveBeenCalled()
		expect(deleteTaskWithId).toHaveBeenCalledWith("child-1", false)
		expect(createTaskWithHistoryItem).toHaveBeenCalledWith(parentHistoryItem)
	})

	it("persists parent delegation metadata via atomicReadAndUpdate and emits TaskDelegated", async () => {
		const providerEmit = vi.fn()
		const parentTask = makeParentTask()

		const childRun = vi.fn().mockResolvedValue(undefined)
		const removeClineFromStack = vi.fn().mockResolvedValue(undefined)
		const createTask = vi.fn().mockResolvedValue({ taskId: "child-1", start: vi.fn(), run: childRun })
		const handleModeSwitch = vi.fn().mockResolvedValue(undefined)
		const taskHistoryStore = makeStoreStub()

		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: providerEmit,
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack,
			createTask,
			handleModeSwitch,
			log: vi.fn(),
			isViewLaunched: false,
			recentTasksCache: undefined,
			taskHistoryStore,
		})

		const child = await ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
			parentTaskId: "parent-1",
			message: "Do something",
			initialTodos: [],
			mode: "code",
		})
		await Promise.resolve() // drain scheduler microtask so child.run() is invoked

		expect(child.taskId).toBe("child-1")

		// Invariant: parent closed before child creation
		expect(removeClineFromStack).toHaveBeenCalledTimes(1)

		// Child task created with startTask: false and initialStatus: "active"
		expect(createTask).toHaveBeenCalledWith("Do something", undefined, parentTask, {
			handoffExecutionContext: {
				apiConfigName: "task-local-profile",
				apiConfiguration: {
					apiProvider: providerIdentifiers.anthropic,
					anthropicApiKey: "task-local-key",
				},
				mode: "code",
			},
			initialTodos: [],
			initialStatus: "active",
			startTask: false,
		})

		// Delegation metadata written via atomicReadAndUpdate with correct taskId
		expect(taskHistoryStore.atomicReadAndUpdate).toHaveBeenCalledTimes(1)
		const [calledTaskId, updater] = taskHistoryStore.atomicReadAndUpdate.mock.calls[0]
		expect(calledTaskId).toBe("parent-1")

		// The updater must produce the correct delegation fields
		const result = updater(parentHistoryItem)
		expect(result).toMatchObject({
			id: "parent-1",
			status: "delegated",
			delegatedToId: "child-1",
			awaitingChildId: "child-1",
			childIds: expect.arrayContaining(["child-1"]),
		})

		// child.run() called AFTER parent metadata is persisted (via taskScheduler)
		expect(childRun).toHaveBeenCalledTimes(1)

		// Provider-level event
		expect(providerEmit).toHaveBeenCalledWith(RooCodeEventName.TaskDelegated, "parent-1", "child-1")

		expect(handleModeSwitch).not.toHaveBeenCalled()
	})

	it("uses an explicitly saved different-mode profile without reading shared current identity", async () => {
		const parentTask = makeParentTask()
		const child = { taskId: "child-ask", run: vi.fn().mockResolvedValue(undefined) }
		const createTask = vi.fn().mockResolvedValue(child)
		const providerSettingsManager = {
			getModeConfigId: vi.fn().mockResolvedValue("ask-profile-id"),
			getProfile: vi.fn().mockResolvedValue({
				name: "ask-profile",
				id: "ask-profile-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openai/gpt-4.1-mini",
			}),
			getCurrentProfileName: vi.fn(),
		}
		const workspaceGet = vi.fn().mockReturnValue(false)
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask,
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore: makeStoreStub(),
			providerSettingsManager,
			// No window-local choice is recorded, so the lookup reaches the shared manager.
			getModeConfigId: (mode: string) => providerSettingsManager.getModeConfigId(mode),
			context: { workspaceState: { get: workspaceGet } },
		})

		await ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
			parentTaskId: "parent-1",
			message: "Ask child",
			initialTodos: [],
			mode: "ask",
		})

		expect(providerSettingsManager.getModeConfigId).toHaveBeenCalledWith("ask")
		expect(workspaceGet).toHaveBeenCalledWith("lockApiConfigAcrossModes", false)
		expect(providerSettingsManager.getProfile).toHaveBeenCalledWith({ id: "ask-profile-id" })
		expect(providerSettingsManager.getCurrentProfileName).not.toHaveBeenCalled()
		expect(createTask).toHaveBeenCalledWith(
			"Ask child",
			undefined,
			parentTask,
			expect.objectContaining({
				handoffExecutionContext: {
					mode: "ask",
					apiConfigName: "ask-profile",
					apiConfiguration: {
						apiProvider: providerIdentifiers.openrouter,
						openRouterModelId: "openai/gpt-4.1-mini",
					},
				},
			}),
		)
	})

	it("uses this window's mode profile instead of one another window saved in shared storage", async () => {
		const parentTask = makeParentTask()
		const createTask = vi
			.fn()
			.mockResolvedValue({ taskId: "child-local", run: vi.fn().mockResolvedValue(undefined) })
		const getProfile = vi.fn().mockResolvedValue({
			name: "local-profile",
			id: "local-profile-id",
			apiProvider: providerIdentifiers.openrouter,
			openRouterModelId: "openai/gpt-4.1-mini",
		})
		const sharedGetModeConfigId = vi.fn().mockResolvedValue("other-window-profile-id")
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask,
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore: makeStoreStub(),
			providerSettingsManager: { getModeConfigId: sharedGetModeConfigId, getProfile },
			// This window's own choice differs from the shared value another window wrote.
			getModeConfigId: vi.fn().mockResolvedValue("local-profile-id"),
			context: { workspaceState: { get: vi.fn().mockReturnValue(false) } },
		})

		await ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
			parentTaskId: "parent-1",
			message: "Local child",
			initialTodos: [],
			mode: "ask",
		})

		expect(getProfile).toHaveBeenCalledOnce()
		expect(getProfile).toHaveBeenCalledWith({ id: "local-profile-id" })
		expect(sharedGetModeConfigId).not.toHaveBeenCalled()
		expect(createTask).toHaveBeenCalledWith(
			"Local child",
			undefined,
			parentTask,
			expect.objectContaining({
				handoffExecutionContext: expect.objectContaining({ mode: "ask", apiConfigName: "local-profile" }),
			}),
		)
	})

	it.each([
		{ name: "has no saved mode profile", savedConfigId: undefined, savedProfile: undefined },
		{
			name: "has an unconfigured saved mode profile",
			savedConfigId: "empty-id",
			savedProfile: { name: "empty", id: "empty-id" },
		},
		{
			name: "has a stale saved mode profile",
			savedConfigId: "stale-id",
			savedProfile: new Error("profile not found"),
		},
	])("keeps the parent task-local profile when a different mode $name", async ({ savedConfigId, savedProfile }) => {
		const parentTask = makeParentTask()
		const child = { taskId: "child-fallback", run: vi.fn().mockResolvedValue(undefined) }
		const createTask = vi.fn().mockResolvedValue(child)
		const getProfile =
			savedProfile instanceof Error
				? vi.fn().mockRejectedValue(savedProfile)
				: vi.fn().mockResolvedValue(savedProfile)
		const log = vi.fn()
		const getModeConfigId = vi.fn().mockResolvedValue(savedConfigId)
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask,
			log,
			isViewLaunched: false,
			taskHistoryStore: makeStoreStub(),
			providerSettingsManager: { getModeConfigId, getProfile },
			// No window-local choice is recorded, so the lookup reaches the shared manager.
			getModeConfigId,
			context: { workspaceState: { get: vi.fn().mockReturnValue(false) } },
		})

		await ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
			parentTaskId: "parent-1",
			message: "Fallback child",
			initialTodos: [],
			mode: "ask",
		})

		if (savedConfigId) expect(getProfile).toHaveBeenCalledWith({ id: savedConfigId })
		else expect(getProfile).not.toHaveBeenCalled()
		if (savedProfile instanceof Error) {
			expect(
				log.mock.calls.some(([message]) => message.includes("stale-id") && message.includes("parent parent-1")),
			).toBe(true)
		}
		expect(createTask).toHaveBeenCalledWith(
			"Fallback child",
			undefined,
			parentTask,
			expect.objectContaining({
				handoffExecutionContext: {
					mode: "ask",
					apiConfigName: "task-local-profile",
					apiConfiguration: {
						apiProvider: providerIdentifiers.anthropic,
						anthropicApiKey: "task-local-key",
					},
				},
			}),
		)
	})

	it("posts taskHistoryItemUpdated to the webview when isViewLaunched is true", async () => {
		const updatedParent = { ...parentHistoryItem, status: "delegated" } as HistoryItem
		const postMessageToWebview = vi.fn().mockResolvedValue(undefined)
		const parentTask = makeParentTask()
		const taskHistoryStore = makeStoreStub({
			get: vi.fn().mockReturnValueOnce(parentHistoryItem).mockReturnValue(updatedParent),
		})

		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask: vi.fn().mockResolvedValue({ taskId: "child-1", start: vi.fn(), run: () => Promise.resolve() }),
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			postMessageToWebview,
			log: vi.fn(),
			isViewLaunched: true,
			recentTasksCache: undefined,
			taskHistoryStore,
		})

		await ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
			parentTaskId: "parent-1",
			message: "Do something",
			initialTodos: [],
			mode: "code",
		})

		expect(postMessageToWebview).toHaveBeenCalledWith({
			type: "taskHistoryItemUpdated",
			taskHistoryItem: updatedParent,
		})
	})

	it("skips postMessageToWebview when isViewLaunched is true but store returns undefined", async () => {
		const postMessageToWebview = vi.fn().mockResolvedValue(undefined)
		const parentTask = makeParentTask()
		const taskHistoryStore = makeStoreStub({
			get: vi.fn().mockReturnValue(undefined),
		})

		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask: vi.fn().mockResolvedValue({ taskId: "child-1", start: vi.fn(), run: () => Promise.resolve() }),
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			postMessageToWebview,
			log: vi.fn(),
			isViewLaunched: true,
			recentTasksCache: undefined,
			taskHistoryStore,
		})

		await ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
			parentTaskId: "parent-1",
			message: "Do something",
			initialTodos: [],
			mode: "code",
		})

		expect(postMessageToWebview).not.toHaveBeenCalled()
	})

	it("calls child.run() only after atomicReadAndUpdate completes (no race condition)", async () => {
		const callOrder: string[] = []

		const parentTask = makeParentTask()
		const childRun = vi.fn(async () => callOrder.push("child.run"))
		const removeClineFromStack = vi.fn().mockResolvedValue(undefined)
		const createTask = vi.fn(async () => {
			callOrder.push("createTask")
			return { taskId: "child-1", start: vi.fn(), run: childRun }
		})
		const handleModeSwitch = vi.fn().mockResolvedValue(undefined)
		const taskHistoryStore = makeStoreStub({
			atomicReadAndUpdate: vi.fn(async (_taskId: string, _updater: (h: HistoryItem) => HistoryItem) => {
				callOrder.push("atomicReadAndUpdate")
				return []
			}),
		})

		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack,
			createTask,
			handleModeSwitch,
			log: vi.fn(),
			isViewLaunched: false,
			recentTasksCache: undefined,
			taskHistoryStore,
		})

		await ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
			parentTaskId: "parent-1",
			message: "Do something",
			initialTodos: [],
			mode: "code",
		})
		await Promise.resolve() // drain scheduler microtask so child.run() is invoked

		// createTask → atomicReadAndUpdate → child.run: scheduler admits child only after metadata is persisted
		expect(callOrder).toEqual(["createTask", "atomicReadAndUpdate", "child.run"])
	})

	it("implicitly severs interrupted awaited child and re-delegates when parent is already delegated", async () => {
		const oldChildId = "old-child"
		const oldChild = { id: oldChildId, status: "interrupted" } as unknown as HistoryItem
		const alreadyDelegatedParent: HistoryItem = {
			...parentHistoryItem,
			status: "delegated",
			awaitingChildId: oldChildId,
			delegatedToId: oldChildId,
			childIds: [oldChildId],
		} as unknown as HistoryItem

		const taskHistoryStore = makeStoreStub({
			// store returns: parent (delegated), old child (interrupted)
			get: vi.fn((id: string) =>
				id === "parent-1" ? alreadyDelegatedParent : id === oldChildId ? oldChild : undefined,
			),
			atomicReadAndUpdate: vi.fn(async (_taskId: string, updater: (h: HistoryItem) => HistoryItem) => {
				updater(alreadyDelegatedParent)
				return []
			}),
		})

		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask: vi.fn(() => makeParentTask()),
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask: vi.fn().mockResolvedValue({ taskId: "child-2", start: vi.fn(), run: () => Promise.resolve() }),
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			log: vi.fn(),
			isViewLaunched: false,
			recentTasksCache: undefined,
			taskHistoryStore,
		})

		await ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
			parentTaskId: "parent-1",
			message: "Continue",
			initialTodos: [],
			mode: "code",
		})

		// The updater must sever the old link and apply the new delegation
		const [, updater] = taskHistoryStore.atomicReadAndUpdate.mock.calls[0]
		const result = updater(alreadyDelegatedParent)
		expect(result).toMatchObject({
			status: "delegated",
			awaitingChildId: "child-2",
			delegatedToId: "child-2",
		})
		// Old child ID preserved in childIds (audit trail)
		expect(result.childIds).toContain(oldChildId)
		expect(result.childIds).toContain("child-2")
	})

	it("rejects with 'Cannot re-delegate' when the existing awaited child is still active", async () => {
		const oldChildId = "old-child"
		const activeChild = { id: oldChildId, status: "active" } as unknown as HistoryItem
		const alreadyDelegatedParent: HistoryItem = {
			...parentHistoryItem,
			status: "delegated",
			awaitingChildId: oldChildId,
			delegatedToId: oldChildId,
		} as unknown as HistoryItem

		const child = { taskId: "child-2", start: vi.fn(), run: vi.fn().mockResolvedValue(undefined) }
		const getCurrentTask = vi.fn().mockReturnValue(makeParentTask())
		const createTask = vi.fn().mockImplementation(async () => {
			getCurrentTask.mockReturnValue(child)
			return child
		})

		const taskHistoryStore = makeStoreStub({
			get: vi.fn((id: string) =>
				id === "parent-1" ? alreadyDelegatedParent : id === oldChildId ? activeChild : undefined,
			),
			// Real atomicReadAndUpdate behaviour: call the updater and propagate any throw
			atomicReadAndUpdate: vi.fn(async (_taskId: string, updater: (h: HistoryItem) => HistoryItem) => {
				updater(alreadyDelegatedParent)
				return []
			}),
		})

		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask,
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask,
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			deleteTaskWithId: vi.fn().mockResolvedValue(undefined),
			getTaskWithId: vi.fn().mockResolvedValue({ historyItem: alreadyDelegatedParent }),
			createTaskWithHistoryItem: vi.fn().mockResolvedValue(undefined),
			log: vi.fn(),
			isViewLaunched: false,
			recentTasksCache: undefined,
			taskHistoryStore,
		})

		await expect(
			ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
				parentTaskId: "parent-1",
				message: "Continue",
				initialTodos: [],
				mode: "code",
			}),
		).rejects.toThrow("Cannot re-delegate while the awaited child is not interrupted")

		// The authoritative preflight rejects before either provider mutates its stack.
		expect(child.run).not.toHaveBeenCalled()
		expect(createTask).not.toHaveBeenCalled()
		expect(provider.deleteTaskWithId).not.toHaveBeenCalled()
	})

	it("rejects a delegated parent whose awaited-child identity is missing", async () => {
		const parentTask = makeParentTask()
		const taskHistoryStore = makeStoreStub({
			get: vi.fn().mockReturnValue({ ...parentHistoryItem, status: "delegated" }),
		})
		const provider = makeProviderStub({
			getCurrentTask: vi.fn(() => parentTask),
			removeClineFromStack: vi.fn(),
			createTask: vi.fn(),
			taskHistoryStore,
		})

		await expect(
			ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
				parentTaskId: "parent-1",
				message: "Continue",
				initialTodos: [],
				mode: "code",
			}),
		).rejects.toThrow("Cannot re-delegate a parent with no awaited child")
		expect(provider.removeClineFromStack).not.toHaveBeenCalled()
	})

	it("serializes same-parent delegation across provider instances and starts only one child", async () => {
		let durableParent = { ...parentHistoryItem, status: "active" as const }
		let releaseCommit!: () => void
		let markCommitStarted!: () => void
		const commitStarted = new Promise<void>((resolve) => {
			markCommitStarted = resolve
		})
		const commitMayFinish = new Promise<void>((resolve) => {
			releaseCommit = resolve
		})

		const makeProvider = (childId: string) => {
			const parent = makeParentTask()
			const child = { taskId: childId, run: vi.fn().mockResolvedValue(undefined) }
			const removeClineFromStack = vi.fn().mockResolvedValue(undefined)
			const store = {
				invalidate: vi.fn().mockResolvedValue(undefined),
				get: vi.fn((id: string) => (id === parent.taskId ? durableParent : undefined)),
				atomicReadAndUpdate: vi.fn(async (_id: string, updater: (item: HistoryItem) => HistoryItem) => {
					markCommitStarted()
					await commitMayFinish
					durableParent = updater(durableParent) as typeof durableParent
					return [durableParent]
				}),
			}
			const provider = makeProviderStub({
				taskScheduler: new TaskScheduler(),
				emit: vi.fn(),
				getCurrentTask: vi.fn(() => parent),
				removeClineFromStack,
				createTask: vi.fn().mockResolvedValue(child),
				log: vi.fn(),
				isViewLaunched: false,
				taskHistoryStore: store,
			})
			return { provider, child, removeClineFromStack }
		}

		const first = makeProvider("child-1")
		const second = makeProvider("child-2")
		const firstDelegation = ClineProvider.prototype.delegateParentAndOpenChild.call(first.provider, {
			parentTaskId: "parent-1",
			message: "First",
			initialTodos: [],
			mode: "code",
		})
		await commitStarted
		const secondDelegation = ClineProvider.prototype.delegateParentAndOpenChild.call(second.provider, {
			parentTaskId: "parent-1",
			message: "Second",
			initialTodos: [],
			mode: "ask",
		})

		expect(second.removeClineFromStack).not.toHaveBeenCalled()
		releaseCommit()
		await expect(firstDelegation).resolves.toBe(first.child)
		await expect(secondDelegation).rejects.toThrow("Cannot re-delegate")
		await Promise.resolve()

		expect(first.child.run).toHaveBeenCalledOnce()
		expect(second.child.run).not.toHaveBeenCalled()
		expect(durableParent.awaitingChildId).toBe("child-1")
	})

	it("rolls back the paused child and restores the parent when atomicReadAndUpdate fails", async () => {
		const persistError = new Error("parent metadata persist failed")
		const parentTask = makeParentTask()
		const childRun = vi.fn().mockResolvedValue(undefined)
		const removeClineFromStack = vi.fn().mockResolvedValue(undefined)
		const deleteTaskWithId = vi.fn().mockResolvedValue(undefined)
		const createTaskWithHistoryItem = vi.fn().mockResolvedValue(undefined)
		const getTaskWithId = vi.fn().mockResolvedValue({ historyItem: parentHistoryItem })

		const taskHistoryStore = makeStoreStub({
			atomicReadAndUpdate: vi.fn().mockRejectedValue(persistError),
		})

		const child = { taskId: "child-1", start: vi.fn(), run: childRun }
		// Before createTask: getCurrentTask returns parent (used by step 3 close).
		// After createTask: returns child so the rollback guard passes and the child is popped.
		const getCurrentTask = vi.fn().mockReturnValue(parentTask)
		const createTask = vi.fn().mockImplementation(async () => {
			getCurrentTask.mockReturnValue(child)
			return child
		})

		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask,
			removeClineFromStack,
			createTask,
			getTaskWithId,
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			deleteTaskWithId,
			createTaskWithHistoryItem,
			log: vi.fn(),
			isViewLaunched: false,
			recentTasksCache: undefined,
			taskHistoryStore,
		})

		await expect(
			ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
				parentTaskId: "parent-1",
				message: "Do something",
				initialTodos: [],
				mode: "code",
			}),
		).rejects.toThrow(persistError)

		expect(childRun).not.toHaveBeenCalled()
		expect(removeClineFromStack).toHaveBeenNthCalledWith(1)
		expect(removeClineFromStack).toHaveBeenNthCalledWith(2)
		expect(deleteTaskWithId).toHaveBeenCalledWith("child-1", false)
		expect(createTaskWithHistoryItem).toHaveBeenCalledWith(parentHistoryItem)
	})

	it("settles an interrupted parent's pending action when delegation is rejected", async () => {
		const pendingAction = {
			kind: "create_subtask" as const,
			actionId: "create-action",
			approvalText: "{}",
			mode: "code",
			message: "Do something",
			todos: [],
		}
		let current: HistoryItem = {
			...parentHistoryItem,
			status: "interrupted",
			pendingAction,
		}
		const parentTask = makeParentTask()
		const child = { taskId: "child-1", run: vi.fn().mockResolvedValue(undefined) }
		const getCurrentTask = vi.fn().mockReturnValue(parentTask)
		const createTask = vi.fn(async () => {
			getCurrentTask.mockReturnValue(child)
			return child
		})
		const taskHistoryStore = {
			invalidate: vi.fn().mockResolvedValue(undefined),
			get: vi.fn(() => current),
			atomicReadAndUpdate: vi.fn(async (_taskId: string, updater: (item: HistoryItem) => HistoryItem) => {
				current = updater(current)
				return [current]
			}),
			clearPendingActionIfMatching: vi.fn(async (_taskId: string, actionId: string) => {
				if (current.pendingAction?.kind === "create_subtask" && current.pendingAction.actionId === actionId) {
					current = { ...current, pendingAction: undefined }
				}
				return current
			}),
		}
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			recentTasksCache: [parentHistoryItem],
			emit: vi.fn(),
			getCurrentTask,
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask,
			getTaskWithId: vi.fn().mockImplementation(async () => ({ historyItem: current })),
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			deleteTaskWithId: vi.fn().mockResolvedValue(undefined),
			createTaskWithHistoryItem: vi.fn().mockResolvedValue(undefined),
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore,
		})

		await expect(
			ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
				parentTaskId: "parent-1",
				message: pendingAction.message,
				initialTodos: pendingAction.todos,
				mode: pendingAction.mode,
				pendingActionId: pendingAction.actionId,
			}),
		).rejects.toThrow("Invalid task status transition: interrupted → delegated")

		expect(current.pendingAction).toBeUndefined()
		expect(current.status).toBe("interrupted")
		expect((provider as unknown as { recentTasksCache?: HistoryItem[] }).recentTasksCache).toBeUndefined()
		expect(provider.deleteTaskWithId).toHaveBeenCalledWith("child-1", false)
		expect(provider.createTaskWithHistoryItem).toHaveBeenCalledWith(
			expect.objectContaining({
				status: "interrupted",
				pendingAction: undefined,
			}),
		)
	})

	it("rolls back a typed lifecycle rejection without a pending action ID", async () => {
		const interruptedParent: HistoryItem = {
			...parentHistoryItem,
			status: "interrupted",
		}
		const parentTask = makeParentTask()
		const child = { taskId: "child-1", run: vi.fn().mockResolvedValue(undefined) }
		const getCurrentTask = vi.fn().mockReturnValue(parentTask)
		const createTask = vi.fn(async () => {
			getCurrentTask.mockReturnValue(child)
			return child
		})
		let transitionError: LifecycleTransitionError | undefined
		const atomicReadAndUpdate = vi.fn(async (_taskId: string, updater: (item: HistoryItem) => HistoryItem) => {
			try {
				updater(interruptedParent)
			} catch (error) {
				if (error instanceof LifecycleTransitionError) transitionError = error
				throw error
			}
			return []
		})
		const clearPendingActionIfMatching = vi.fn()
		const deleteTaskWithId = vi.fn().mockResolvedValue(undefined)
		const createTaskWithHistoryItem = vi.fn().mockResolvedValue(undefined)
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask,
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask,
			getTaskWithId: vi.fn().mockResolvedValue({ historyItem: interruptedParent }),
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			deleteTaskWithId,
			createTaskWithHistoryItem,
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore: {
				invalidate: vi.fn().mockResolvedValue(undefined),
				get: vi.fn(() => interruptedParent),
				atomicReadAndUpdate,
				clearPendingActionIfMatching,
			},
		})

		let rejection: unknown
		try {
			await ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
				parentTaskId: "parent-1",
				message: "Do something",
				initialTodos: [],
				mode: "code",
			})
		} catch (error) {
			rejection = error
		}

		expect(rejection).toBe(transitionError)
		expect(transitionError).toBeInstanceOf(LifecycleTransitionError)
		expect(clearPendingActionIfMatching).not.toHaveBeenCalled()
		expect(deleteTaskWithId).toHaveBeenCalledWith("child-1", false)
		expect(createTaskWithHistoryItem).toHaveBeenCalledWith(interruptedParent)
	})

	it("does not settle a pending action after an unrelated persistence failure", async () => {
		const persistenceError = new Error("parent persistence failed")
		const pendingAction = {
			kind: "create_subtask" as const,
			actionId: "create-action",
			approvalText: "{}",
			mode: "code",
			message: "Do something",
			todos: [],
		}
		const interruptedParent: HistoryItem = {
			...parentHistoryItem,
			status: "interrupted",
			pendingAction,
		}
		const parentTask = makeParentTask()
		const child = { taskId: "child-1", run: vi.fn().mockResolvedValue(undefined) }
		const getCurrentTask = vi.fn().mockReturnValue(parentTask)
		const createTask = vi.fn(async () => {
			getCurrentTask.mockReturnValue(child)
			return child
		})
		const atomicReadAndUpdate = vi.fn().mockRejectedValue(persistenceError)
		const clearPendingActionIfMatching = vi.fn().mockResolvedValue(interruptedParent)
		const createTaskWithHistoryItem = vi.fn().mockResolvedValue(undefined)
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask,
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask,
			getTaskWithId: vi.fn().mockResolvedValue({ historyItem: interruptedParent }),
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			deleteTaskWithId: vi.fn().mockResolvedValue(undefined),
			createTaskWithHistoryItem,
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore: {
				invalidate: vi.fn().mockResolvedValue(undefined),
				get: vi.fn(() => interruptedParent),
				atomicReadAndUpdate,
				clearPendingActionIfMatching,
			},
		})

		await expect(
			ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
				parentTaskId: "parent-1",
				message: pendingAction.message,
				initialTodos: pendingAction.todos,
				mode: pendingAction.mode,
				pendingActionId: pendingAction.actionId,
			}),
		).rejects.toThrow(persistenceError)

		expect(atomicReadAndUpdate).toHaveBeenCalledTimes(1)
		expect(clearPendingActionIfMatching).not.toHaveBeenCalled()
		expect(interruptedParent.pendingAction).toBe(pendingAction)
		expect(provider.deleteTaskWithId).toHaveBeenCalledWith("child-1", false)
		expect(createTaskWithHistoryItem).toHaveBeenCalledWith(interruptedParent)
	})

	it("does not restore a rejected pending action when its settlement write fails", async () => {
		const settlementError = new Error("pending-action settlement failed")
		const pendingAction = {
			kind: "create_subtask" as const,
			actionId: "create-action",
			approvalText: "{}",
			mode: "code",
			message: "Do something",
			todos: [],
		}
		const interruptedParent: HistoryItem = {
			...parentHistoryItem,
			status: "interrupted",
			pendingAction,
		}
		const parentTask = makeParentTask()
		const child = { taskId: "child-1", run: vi.fn().mockResolvedValue(undefined) }
		const getCurrentTask = vi.fn().mockReturnValue(parentTask)
		const createTask = vi.fn(async () => {
			getCurrentTask.mockReturnValue(child)
			return child
		})
		const atomicReadAndUpdate = vi.fn(async (_taskId: string, updater: (item: HistoryItem) => HistoryItem) => {
			updater(interruptedParent)
			return []
		})
		const clearPendingActionIfMatching = vi.fn().mockRejectedValue(settlementError)
		const createTaskWithHistoryItem = vi.fn().mockResolvedValue(undefined)
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask,
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask,
			getTaskWithId: vi.fn().mockResolvedValue({ historyItem: interruptedParent }),
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			deleteTaskWithId: vi.fn().mockResolvedValue(undefined),
			createTaskWithHistoryItem,
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore: {
				invalidate: vi.fn().mockResolvedValue(undefined),
				get: vi.fn(() => interruptedParent),
				atomicReadAndUpdate,
				clearPendingActionIfMatching,
			},
		})

		await expect(
			ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
				parentTaskId: "parent-1",
				message: pendingAction.message,
				initialTodos: pendingAction.todos,
				mode: pendingAction.mode,
				pendingActionId: pendingAction.actionId,
			}),
		).rejects.toThrow("Invalid task status transition: interrupted → delegated")

		expect(atomicReadAndUpdate).toHaveBeenCalledTimes(1)
		expect(clearPendingActionIfMatching).toHaveBeenCalledTimes(1)
		expect(provider.deleteTaskWithId).toHaveBeenCalledWith("child-1", false)
		expect(createTaskWithHistoryItem).not.toHaveBeenCalled()
	})

	it("does not restore a completed parent when settlement preserves the rejected action", async () => {
		const pendingAction = {
			kind: "create_subtask" as const,
			actionId: "create-action",
			approvalText: "{}",
			mode: "code",
			message: "Do something",
			todos: [],
		}
		const interruptedParent: HistoryItem = {
			...parentHistoryItem,
			status: "interrupted",
			pendingAction,
		}
		const completedParent: HistoryItem = {
			...parentHistoryItem,
			status: "completed",
			pendingAction,
		}
		const parentTask = makeParentTask()
		const child = { taskId: "child-1", run: vi.fn().mockResolvedValue(undefined) }
		const getCurrentTask = vi.fn().mockReturnValue(parentTask)
		const createTask = vi.fn(async () => {
			getCurrentTask.mockReturnValue(child)
			return child
		})
		const clearPendingActionIfMatching = vi.fn().mockResolvedValue(completedParent)
		const createTaskWithHistoryItem = vi.fn().mockResolvedValue(undefined)
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask,
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask,
			getTaskWithId: vi.fn().mockResolvedValue({ historyItem: completedParent }),
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			deleteTaskWithId: vi.fn().mockResolvedValue(undefined),
			createTaskWithHistoryItem,
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore: {
				invalidate: vi.fn().mockResolvedValue(undefined),
				get: vi.fn(() => interruptedParent),
				atomicReadAndUpdate: vi.fn(async (_taskId: string, updater: (item: HistoryItem) => HistoryItem) => {
					updater(interruptedParent)
					return []
				}),
				clearPendingActionIfMatching,
			},
		})

		await expect(
			ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
				parentTaskId: "parent-1",
				message: pendingAction.message,
				initialTodos: pendingAction.todos,
				mode: pendingAction.mode,
				pendingActionId: pendingAction.actionId,
			}),
		).rejects.toThrow("Invalid task status transition: interrupted → delegated")

		expect(clearPendingActionIfMatching).toHaveBeenCalledWith("parent-1", pendingAction.actionId)
		expect(provider.deleteTaskWithId).toHaveBeenCalledWith("child-1", false)
		expect(createTaskWithHistoryItem).not.toHaveBeenCalled()
	})

	it("restores the authoritative parent record when settlement preserves a replacement action", async () => {
		const pendingAction = {
			kind: "create_subtask" as const,
			actionId: "create-action",
			approvalText: "{}",
			mode: "code",
			message: "Do something",
			todos: [],
		}
		const replacementAction = { ...pendingAction, actionId: "replacement-action" }
		const cachedParent: HistoryItem = {
			...parentHistoryItem,
			status: "interrupted",
			pendingAction,
		}
		const replacedParent: HistoryItem = {
			...parentHistoryItem,
			status: "interrupted",
			pendingAction: replacementAction,
		}
		const parentTask = makeParentTask()
		const child = { taskId: "child-1", run: vi.fn().mockResolvedValue(undefined) }
		const getCurrentTask = vi.fn().mockReturnValue(parentTask)
		const createTask = vi.fn(async () => {
			getCurrentTask.mockReturnValue(child)
			return child
		})
		const clearPendingActionIfMatching = vi.fn(async (_taskId: string, _actionId: string) => replacedParent)
		const createTaskWithHistoryItem = vi.fn().mockResolvedValue(undefined)
		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			emit: vi.fn(),
			getCurrentTask,
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask,
			getTaskWithId: vi.fn().mockResolvedValue({ historyItem: replacedParent }),
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			deleteTaskWithId: vi.fn().mockResolvedValue(undefined),
			createTaskWithHistoryItem,
			log: vi.fn(),
			isViewLaunched: false,
			taskHistoryStore: {
				invalidate: vi.fn().mockResolvedValue(undefined),
				get: vi.fn(() => cachedParent),
				atomicReadAndUpdate: vi.fn(async (_taskId: string, updater: (item: HistoryItem) => HistoryItem) => {
					updater(cachedParent)
					return []
				}),
				clearPendingActionIfMatching,
			},
		})

		await expect(
			ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
				parentTaskId: "parent-1",
				message: pendingAction.message,
				initialTodos: pendingAction.todos,
				mode: pendingAction.mode,
				pendingActionId: pendingAction.actionId,
			}),
		).rejects.toThrow("Invalid task status transition: interrupted → delegated")

		expect(clearPendingActionIfMatching).toHaveBeenCalledTimes(1)
		expect(replacedParent.pendingAction).toEqual(replacementAction)
		expect(provider.deleteTaskWithId).toHaveBeenCalledWith("child-1", false)
		expect(createTaskWithHistoryItem).toHaveBeenCalledWith(replacedParent)
	})

	it("keeps directory cleanup and parent restoration when the child history lock failure is swallowed", async () => {
		const pendingAction = {
			kind: "create_subtask" as const,
			actionId: "create-action",
			approvalText: "{}",
			mode: "code",
			message: "Do something",
			todos: [],
		}
		const interruptedParent: HistoryItem = {
			...parentHistoryItem,
			status: "interrupted",
			pendingAction,
		}
		const settledParent: HistoryItem = { ...interruptedParent, pendingAction: undefined }
		const childItem: HistoryItem = { ...parentHistoryItem, id: "child-1", task: "Child" }

		const globalStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), "delegation-rollback-cleanup-"))
		const childDir = path.join(globalStorageDir, "tasks", "child-1")
		await fs.mkdir(childDir, { recursive: true })
		await fs.writeFile(path.join(childDir, "ui_messages.json"), "[]")

		const parentTask = makeParentTask()
		const child = { taskId: "child-1", run: vi.fn().mockResolvedValue(undefined) }
		const getCurrentTask = vi.fn().mockReturnValue(parentTask)
		const createTask = vi.fn(async () => {
			getCurrentTask.mockReturnValue(child)
			return child
		})
		const createTaskWithHistoryItem = vi.fn().mockResolvedValue(undefined)
		const getTaskWithId = vi.fn(async (taskId: string) => {
			if (taskId === "parent-1") {
				return { historyItem: settledParent }
			}
			return { taskDirPath: childDir, historyItem: childItem }
		})
		const clearPendingActionIfMatching = vi.fn(async () => settledParent)

		const provider = makeProviderStub({
			taskScheduler: new TaskScheduler(),
			recentTasksCache: [parentHistoryItem],
			emit: vi.fn(),
			getCurrentTask,
			removeClineFromStack: vi.fn().mockResolvedValue(undefined),
			createTask,
			getTaskWithId,
			handleModeSwitch: vi.fn().mockResolvedValue(undefined),
			// The real deletion path: the store swallows a per-file history
			// lock failure, so deleteMany resolves and cleanup continues.
			deleteTaskWithId: ClineProvider.prototype.deleteTaskWithId,
			taskTitleService: { cancel: vi.fn() },
			createTaskWithHistoryItem,
			log: vi.fn(),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
			isViewLaunched: false,
			contextProxy: { globalStorageUri: { fsPath: globalStorageDir } },
			cwd: globalStorageDir,
			taskHistoryStore: {
				invalidate: vi.fn().mockResolvedValue(undefined),
				get: vi.fn(() => interruptedParent),
				atomicReadAndUpdate: vi.fn(async (_taskId: string, updater: (item: HistoryItem) => HistoryItem) => {
					updater(interruptedParent)
					return []
				}),
				clearPendingActionIfMatching,
				deleteMany: vi.fn().mockResolvedValue(undefined),
			},
		})

		try {
			await expect(
				ClineProvider.prototype.delegateParentAndOpenChild.call(provider, {
					parentTaskId: "parent-1",
					message: pendingAction.message,
					initialTodos: pendingAction.todos,
					mode: pendingAction.mode,
					pendingActionId: pendingAction.actionId,
				}),
			).rejects.toThrow("Invalid task status transition: interrupted → delegated")

			// The child task directory was removed even though the child's
			// history lock failed and was swallowed, and the settled parent
			// was restored before the original rejection surfaced.
			await expect(fs.access(childDir)).rejects.toMatchObject({ code: "ENOENT" })
			expect(clearPendingActionIfMatching).toHaveBeenCalledWith("parent-1", "create-action")
			expect(createTaskWithHistoryItem).toHaveBeenCalledWith(
				expect.objectContaining({ status: "interrupted", pendingAction: undefined }),
			)
		} finally {
			await fs.rm(globalStorageDir, { recursive: true, force: true }).catch(() => {})
		}
	})
})
