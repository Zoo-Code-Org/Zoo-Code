// npx vitest run __tests__/nested-delegation-resume.spec.ts

import { describe, it, expect, vi, beforeEach } from "vitest"
import { RooCodeEventName } from "@roo-code/types"
import type { HistoryItem } from "@roo-code/types"
import { makeProviderStub } from "./helpers/provider-stub"

// Mock safe-stable-stringify to avoid runtime error
vi.mock("safe-stable-stringify", () => ({
	default: (obj: unknown) => JSON.stringify(obj),
}))

// Mock TelemetryService
vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureTaskCompleted: vi.fn(),
		},
	},
}))

// vscode mock for Task/Provider imports
vi.mock("vscode", () => {
	const window = {
		createTextEditorDecorationType: vi.fn(() => ({ dispose: vi.fn() })),
		showErrorMessage: vi.fn(),
		onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
	}
	const workspace = {
		getConfiguration: vi.fn(() => ({
			get: vi.fn((_key: string, defaultValue: unknown) => defaultValue),
			update: vi.fn(),
		})),
		workspaceFolders: [],
	}
	const env = { machineId: "test-machine", uriScheme: "vscode", appName: "VSCode", language: "en", sessionId: "sess" }
	const Uri = { file: (p: string) => ({ fsPath: p, toString: () => p }) }
	const commands = { executeCommand: vi.fn() }
	const ExtensionMode = { Development: 2 }
	const version = "1.0.0-test"
	return { window, workspace, env, Uri, commands, ExtensionMode, version }
})

// Mock persistence helpers used by provider reopen flow BEFORE importing provider
vi.mock("../core/task-persistence/taskMessages", () => ({
	readTaskMessages: vi.fn().mockResolvedValue([]),
}))
vi.mock("../core/task-persistence", async (importOriginal) => ({
	...(await importOriginal<typeof import("../core/task-persistence")>()),
	readApiMessages: vi.fn().mockResolvedValue([]),
	saveApiMessages: vi.fn().mockResolvedValue(undefined),
	saveTaskMessages: vi.fn().mockResolvedValue(undefined),
}))

import { attemptCompletionTool } from "../core/tools/AttemptCompletionTool"
import type { AttemptCompletionCallbacks } from "../core/tools/AttemptCompletionTool"
import type { ToolUse } from "../shared/tools"
import { ClineProvider } from "../core/webview/ClineProvider"
import type { Task } from "../core/task/Task"
import { readTaskMessages } from "../core/task-persistence/taskMessages"
import { readApiMessages } from "../core/task-persistence"

describe("Nested delegation resume (A → B → C)", () => {
	beforeEach(() => {
		vi.restoreAllMocks()
	})

	it("C completes → reopens B; then B completes → reopens A; emits correct events; no resume_task asks", async () => {
		// Track which task is "current" to satisfy provider.reopenParentFromDelegation() child-close logic
		let currentActiveId: string | undefined = "C"
		let currentTask:
			| {
					taskId: string
					resumeAfterDelegation?: ReturnType<typeof vi.fn>
					overwriteClineMessages?: ReturnType<typeof vi.fn>
					overwriteApiConversationHistory?: ReturnType<typeof vi.fn>
			  }
			| undefined = {
			taskId: "C",
		}

		// History index: A is parent of B, B is parent of C
		const historyIndex: Record<string, HistoryItem> = {
			A: {
				id: "A",
				status: "delegated",
				delegatedToId: "B",
				awaitingChildId: "B",
				childIds: ["B"],
				parentTaskId: undefined,
				ts: 1,
				task: "Task A",
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
				mode: "code",
				workspace: "/tmp",
			},
			B: {
				id: "B",
				status: "delegated",
				delegatedToId: "C",
				awaitingChildId: "C",
				childIds: ["C"],
				parentTaskId: "A",
				ts: 2,
				task: "Task B",
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
				mode: "code",
				workspace: "/tmp",
			},
			C: {
				id: "C",
				status: "active",
				parentTaskId: "B",
				ts: 3,
				task: "Task C",
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
				mode: "code",
				workspace: "/tmp",
			},
			// The history fixtures provide only the persisted fields exercised by this flow.
		} as unknown as Record<string, HistoryItem>

		const emitSpy = vi.fn<(event: string | symbol, ...args: unknown[]) => boolean>()
		const removeClineFromStack = vi.fn().mockImplementation(async () => {
			// Simulate closing current child
			currentActiveId = undefined
			currentTask = undefined
		})
		const createTaskWithHistoryItem = vi
			.fn()
			.mockImplementation(async (historyItem: HistoryItem, opts?: { startTask?: boolean }) => {
				// Assert startTask:false to avoid resume asks
				expect(opts).toEqual(expect.objectContaining({ startTask: false }))
				// Reopen the parent
				currentActiveId = historyItem.id
				// Return minimal parent instance with resumeAfterDelegation
				currentTask = {
					taskId: historyItem.id,
					resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
					overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
					overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
				}
				return currentTask
			})

		const getTaskWithId = vi.fn(async (id: string) => {
			if (!historyIndex[id]) throw new Error("Task not found")
			return {
				historyItem: historyIndex[id],
				apiConversationHistory: [],
				taskDirPath: "/tmp",
				apiConversationHistoryFilePath: "/tmp/api.json",
				uiMessagesFilePath: "/tmp/ui.json",
			}
		})

		const updateTaskHistory = vi.fn(async (updated: HistoryItem) => {
			// Persist updated history back into index (simulate)
			historyIndex[updated.id] = updated
			return Object.values(historyIndex)
		})

		const taskHistoryStore = {
			atomicUpdatePair: vi.fn(
				async (
					firstId: string,
					secondId: string,
					firstUpdater: (h: HistoryItem) => HistoryItem,
					secondUpdater: (h: HistoryItem) => HistoryItem,
				) => {
					// Apply both updaters and persist to historyIndex atomically
					const updatedFirst = firstUpdater(historyIndex[firstId])
					const updatedSecond = secondUpdater(historyIndex[secondId])
					historyIndex[firstId] = updatedFirst
					historyIndex[secondId] = updatedSecond
					return Object.values(historyIndex)
				},
			),
			get: vi.fn((id: string) => historyIndex[id]),
			invalidate: vi.fn().mockResolvedValue(undefined),
		}

		const provider = makeProviderStub({
			contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
			getTaskWithId,
			emit: emitSpy,
			getCurrentTask: vi.fn(() => currentTask as unknown as Task | undefined),
			removeClineFromStack,
			createTaskWithHistoryItem,
			updateTaskHistory,
			taskHistoryStore,
			emitDelegatedTaskCompleted: vi.fn((taskId, tokenUsage, toolUsage) => {
				ClineProvider.prototype.emitDelegatedTaskCompleted.call(provider, taskId, tokenUsage, toolUsage)
			}),
			// Wire through provider method so attemptCompletionTool can call it
			reopenParentFromDelegation: vi.fn(
				async (params: Parameters<ClineProvider["reopenParentFromDelegation"]>[0]) => {
					return await ClineProvider.prototype.reopenParentFromDelegation.call(provider, params)
				},
			),
		} as unknown as ClineProvider)

		// Empty histories for simplicity
		vi.mocked(readTaskMessages).mockResolvedValue([])
		vi.mocked(readApiMessages).mockResolvedValue([])

		// Step 1: C completes -> should reopen B automatically
		const clineC = Object.assign(currentTask!, {
			taskId: "C",
			parentTask: undefined, // parent ref may or may not exist; metadata path should still work
			parentTaskId: "B",
			historyItem: { parentTaskId: "B" },
			providerRef: { deref: () => provider },
			say: vi.fn().mockResolvedValue(undefined),
			emit: vi.fn(),
			getTokenUsage: vi.fn(() => ({})),
			toolUsage: {},
			clineMessages: [],
			userMessageContent: [],
			consecutiveMistakeCount: 0,
			emitFinalTokenUsageUpdate: vi.fn(),
			flushTelemetryInstallment: vi.fn(),
			waitForCurrentAssistantMessagePersistence: vi.fn().mockResolvedValue(true),
		}) as unknown as Task

		const blockC: ToolUse<"attempt_completion"> = {
			type: "tool_use",
			name: "attempt_completion",
			params: { result: "C finished" },
			nativeArgs: { result: "C finished" },
			partial: false,
		}

		const askFinishSubTaskApproval = vi.fn(async () => true)
		const handleError = vi.fn(async (_action: string, err: Error) => {
			// Fail fast in this test if the tool hits an error path.
			throw err
		})

		await attemptCompletionTool.handle(clineC, blockC, {
			askApproval: vi.fn(),
			handleError,
			pushToolResult: vi.fn(),
			askFinishSubTaskApproval,
			toolDescription: () => "desc",
			// The callbacks double omits toolCallId because this path does not read it.
		} as unknown as AttemptCompletionCallbacks)
		await vi.waitFor(() => expect(currentTask?.resumeAfterDelegation).toHaveBeenCalledTimes(1))

		// After C completes, B must be current
		expect(currentActiveId).toBe("B")

		// Events emitted: C -> B hop
		const eventNamesAfterC = emitSpy.mock.calls.map((c) => c[0])
		expect(eventNamesAfterC).toContain(RooCodeEventName.TaskDelegationCompleted)
		expect(eventNamesAfterC).toContain(RooCodeEventName.TaskDelegationResumed)

		// Step 2: B completes -> should reopen A automatically (parent reference missing, must use parentTaskId path)
		const clineB = Object.assign(currentTask!, {
			taskId: "B",
			parentTask: undefined, // simulate missing live parent reference
			parentTaskId: "A", // persisted parent id
			historyItem: { parentTaskId: "A" },
			providerRef: { deref: () => provider },
			say: vi.fn().mockResolvedValue(undefined),
			emit: vi.fn(),
			getTokenUsage: vi.fn(() => ({})),
			toolUsage: {},
			clineMessages: [],
			userMessageContent: [],
			consecutiveMistakeCount: 0,
			emitFinalTokenUsageUpdate: vi.fn(),
			flushTelemetryInstallment: vi.fn(),
			waitForCurrentAssistantMessagePersistence: vi.fn().mockResolvedValue(true),
		}) as unknown as Task

		const blockB: ToolUse<"attempt_completion"> = {
			type: "tool_use",
			name: "attempt_completion",
			params: { result: "B finished" },
			nativeArgs: { result: "B finished" },
			partial: false,
		}

		await attemptCompletionTool.handle(clineB, blockB, {
			askApproval: vi.fn(),
			handleError,
			pushToolResult: vi.fn(),
			askFinishSubTaskApproval,
			toolDescription: () => "desc",
			// The callbacks double omits toolCallId because this path does not read it.
		} as unknown as AttemptCompletionCallbacks)
		await vi.waitFor(() => expect(currentTask?.resumeAfterDelegation).toHaveBeenCalledTimes(1))

		// After B completes, A should become current
		// Note: delegation resume may fall back to a non-tool_result user message when the parent history
		// does not contain a new_task tool_use. This should not prevent reopening the parent.
		expect(currentActiveId).toBe("A")

		// Ensure no resume_task asks were scheduled: verified indirectly by startTask:false on both hops
		// (asserted in createTaskWithHistoryItem mock)

		// Provider emitted TaskDelegationCompleted/Resumed twice across both hops
		const completedEvents = emitSpy.mock.calls.filter((c) => c[0] === RooCodeEventName.TaskDelegationCompleted)
		const resumedEvents = emitSpy.mock.calls.filter((c) => c[0] === RooCodeEventName.TaskDelegationResumed)
		const taskCompletedEvents = emitSpy.mock.calls.filter((call) => call[0] === RooCodeEventName.TaskCompleted)
		expect(completedEvents.length).toBeGreaterThanOrEqual(2)
		expect(resumedEvents.length).toBeGreaterThanOrEqual(2)
		expect(taskCompletedEvents).toHaveLength(2)

		// Verify second hop used parentId = A
		// Find a TaskDelegationCompleted matching A <- B
		const hasAfromB = completedEvents.some(([, parentId, childId]) => parentId === "A" && childId === "B")
		expect(hasAfromB).toBe(true)
	})
})
