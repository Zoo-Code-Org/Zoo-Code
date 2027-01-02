import { RooCodeEventName, type PendingTaskAction, TodoItem } from "@roo-code/types"

import { ToolUse } from "../../../shared/tools"

// Mock the formatResponse module before importing the tool
vi.mock("../../prompts/responses", () => ({
	formatResponse: {
		toolError: vi.fn((msg: string) => `Error: ${msg}`),
		toolResult: vi.fn((msg: string) => `Result: ${msg}`),
		toolDenied: vi.fn(() => "Denied"),
	},
}))

// Mock vscode module
vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: vi.fn(() => ({
			get: vi.fn(),
		})),
	},
}))

// Mock Package module
vi.mock("../../../shared/package", () => ({
	Package: {
		name: "zoo-code",
	},
}))

import { attemptCompletionTool, AttemptCompletionCallbacks } from "../AttemptCompletionTool"
import { Task } from "../../task/Task"
import { AskApproval, HandleError, PushToolResult } from "../../../shared/tools"
import * as vscode from "vscode"

describe("attemptCompletionTool", () => {
	const expandedContent = [{ type: "text" as const, text: "expanded" }]
	let mockTask: Partial<Task>
	let mockPushToolResult: ReturnType<typeof vi.fn<PushToolResult>>
	let mockAskApproval: ReturnType<typeof vi.fn<AskApproval>>
	let mockHandleError: ReturnType<typeof vi.fn<HandleError>>
	let mockToolDescription: ReturnType<typeof vi.fn<() => string>>
	let mockAskFinishSubTaskApproval: ReturnType<typeof vi.fn<() => Promise<boolean>>>
	let mockGetConfiguration: ReturnType<typeof vi.fn<() => any>>

	beforeEach(() => {
		mockPushToolResult = vi.fn<PushToolResult>()
		mockAskApproval = vi.fn<AskApproval>()
		mockHandleError = vi.fn<HandleError>()
		mockToolDescription = vi.fn<() => string>()
		mockAskFinishSubTaskApproval = vi.fn<() => Promise<boolean>>()
		mockGetConfiguration = vi.fn<() => any>(() => ({
			get: vi.fn((key: string, defaultValue: any) => {
				if (key === "preventCompletionWithOpenTodos") {
					return defaultValue // Default to false unless overridden in test
				}
				return defaultValue
			}),
		}))

		// Setup vscode mock
		vi.mocked(vscode.workspace.getConfiguration).mockImplementation(mockGetConfiguration)

		mockTask = {
			userMessageContent: [],
			userInputContent: vi.fn().mockResolvedValue(expandedContent),
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			todoList: undefined,
			say: vi.fn().mockResolvedValue(undefined),
			ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] }),
			emitFinalTokenUsageUpdate: vi.fn(),
			emit: vi.fn(),
			getTokenUsage: vi.fn().mockReturnValue({}),
			toolUsage: {},
			messageCounts: { user: 0, assistant: 0 },
			taskId: "task_1",
			apiConfiguration: { apiProvider: "test" } as any,
			api: { getModel: vi.fn().mockReturnValue({ id: "test-model", info: {} }) } as any,
			flushTelemetryInstallment: vi.fn(),
			setPendingTaskAction: vi.fn((pendingAction: PendingTaskAction) => {
				const target = mockTask as Task
				target["pendingAction"] = pendingAction
			}),
			persistQueuedFeedbackAndAcknowledge: vi.fn().mockResolvedValue(true),
			waitForCurrentAssistantMessagePersistence: vi.fn().mockResolvedValue(true),
		}
	})

	describe("todo list validation", () => {
		it("should allow completion when there is no todo list", async () => {
			const block: ToolUse<"attempt_completion"> = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			mockTask.todoList = undefined
			mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 42 })
			mockTask.markCompletionAccepted = vi.fn()

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "",
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			expect(mockTask.markCompletionAccepted).toHaveBeenCalledExactlyOnceWith(42)

			// Should not call pushToolResult with an error for empty todo list
			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
		})

		it("should allow completion when todo list is empty", async () => {
			const block: ToolUse<"attempt_completion"> = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			mockTask.todoList = []

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "",
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
		})

		it("should allow completion when all todos are completed", async () => {
			const block: ToolUse<"attempt_completion"> = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const completedTodos: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "completed" },
			]

			mockTask.todoList = completedTodos

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "",
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
		})

		it("should prevent completion when there are pending todos", async () => {
			const block: ToolUse<"attempt_completion"> = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const todosWithPending: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "pending" },
			]

			mockTask.todoList = todosWithPending

			// Enable the setting to prevent completion with open todos
			mockGetConfiguration.mockReturnValue({
				get: vi.fn((key: string, defaultValue: any) => {
					if (key === "preventCompletionWithOpenTodos") {
						return true // Setting is enabled
					}
					return defaultValue
				}),
			})

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "",
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("attempt_completion")
			expect(mockPushToolResult).toHaveBeenCalledWith(
				expect.stringContaining("Cannot complete task while there are incomplete todos"),
			)
		})

		it("should prevent completion when there are in-progress todos", async () => {
			const block: ToolUse<"attempt_completion"> = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const todosWithInProgress: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "in_progress" },
			]

			mockTask.todoList = todosWithInProgress

			// Enable the setting to prevent completion with open todos
			mockGetConfiguration.mockReturnValue({
				get: vi.fn((key: string, defaultValue: any) => {
					if (key === "preventCompletionWithOpenTodos") {
						return true // Setting is enabled
					}
					return defaultValue
				}),
			})

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "",
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("attempt_completion")
			expect(mockPushToolResult).toHaveBeenCalledWith(
				expect.stringContaining("Cannot complete task while there are incomplete todos"),
			)
		})

		it("should prevent completion when there are mixed incomplete todos", async () => {
			const block: ToolUse<"attempt_completion"> = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const mixedTodos: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "pending" },
				{ id: "3", content: "Third task", status: "in_progress" },
			]

			mockTask.todoList = mixedTodos

			// Enable the setting to prevent completion with open todos
			mockGetConfiguration.mockReturnValue({
				get: vi.fn((key: string, defaultValue: any) => {
					if (key === "preventCompletionWithOpenTodos") {
						return true // Setting is enabled
					}
					return defaultValue
				}),
			})

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "",
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("attempt_completion")
			expect(mockPushToolResult).toHaveBeenCalledWith(
				expect.stringContaining("Cannot complete task while there are incomplete todos"),
			)
		})

		it("should allow completion when setting is disabled even with incomplete todos", async () => {
			const block: ToolUse<"attempt_completion"> = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const todosWithPending: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "pending" },
			]

			mockTask.todoList = todosWithPending

			// Ensure the setting is disabled (default behavior)
			mockGetConfiguration.mockReturnValue({
				get: vi.fn((key: string, defaultValue: any) => {
					if (key === "preventCompletionWithOpenTodos") {
						return false // Setting is disabled
					}
					return defaultValue
				}),
			})

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "",
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			// Should not prevent completion when setting is disabled
			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
			expect(mockPushToolResult).not.toHaveBeenCalledWith(
				expect.stringContaining("Cannot complete task while there are incomplete todos"),
			)
		})

		it("should prevent completion when setting is enabled with incomplete todos", async () => {
			const block: ToolUse<"attempt_completion"> = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const todosWithPending: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "pending" },
			]

			mockTask.todoList = todosWithPending

			// Enable the setting
			mockGetConfiguration.mockReturnValue({
				get: vi.fn((key: string, defaultValue: any) => {
					if (key === "preventCompletionWithOpenTodos") {
						return true // Setting is enabled
					}
					return defaultValue
				}),
			})

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "",
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			// Should prevent completion when setting is enabled and there are incomplete todos
			expect(mockTask.consecutiveMistakeCount).toBe(1)
			expect(mockTask.recordToolError).toHaveBeenCalledWith("attempt_completion")
			expect(mockPushToolResult).toHaveBeenCalledWith(
				expect.stringContaining("Cannot complete task while there are incomplete todos"),
			)
		})

		it("should allow completion when setting is enabled but all todos are completed", async () => {
			const block: ToolUse<"attempt_completion"> = {
				type: "tool_use",
				name: "attempt_completion",
				params: { result: "Task completed successfully" },
				nativeArgs: { result: "Task completed successfully" },
				partial: false,
			}

			const completedTodos: TodoItem[] = [
				{ id: "1", content: "First task", status: "completed" },
				{ id: "2", content: "Second task", status: "completed" },
			]

			mockTask.todoList = completedTodos

			// Enable the setting
			mockGetConfiguration.mockReturnValue({
				get: vi.fn((key: string, defaultValue: any) => {
					if (key === "preventCompletionWithOpenTodos") {
						return true // Setting is enabled
					}
					return defaultValue
				}),
			})

			const callbacks: AttemptCompletionCallbacks = {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "",
				askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
				toolDescription: mockToolDescription,
			}
			await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

			// Should allow completion when setting is enabled but all todos are completed
			expect(mockTask.consecutiveMistakeCount).toBe(0)
			expect(mockTask.recordToolError).not.toHaveBeenCalled()
			expect(mockPushToolResult).not.toHaveBeenCalledWith(
				expect.stringContaining("Cannot complete task while there are incomplete todos"),
			)
		})

		describe("tool failure guardrail", () => {
			it("should prevent completion when a previous tool failed in the current turn", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "Task completed successfully" },
					nativeArgs: { result: "Task completed successfully" },
					partial: false,
				}

				mockTask.todoList = undefined
				mockTask.didToolFailInCurrentTurn = true

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				}

				const mockSay = vi.fn()
				mockTask.say = mockSay

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockSay).toHaveBeenCalledWith(
					"error",
					expect.stringContaining("errors.attempt_completion_tool_failed"),
				)
				expect(mockPushToolResult).toHaveBeenCalledWith(
					expect.stringContaining("errors.attempt_completion_tool_failed"),
				)
			})

			it("should allow completion when no tools failed", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "Task completed successfully" },
					nativeArgs: { result: "Task completed successfully" },
					partial: false,
				}

				mockTask.todoList = undefined
				mockTask.didToolFailInCurrentTurn = false

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockTask.consecutiveMistakeCount).toBe(0)
				expect(mockTask.recordToolError).not.toHaveBeenCalled()
			})
		})

		describe("completion lifecycle", () => {
			it("delegates an active subtask completion when the active parent awaits that child", async () => {
				let markPersistenceReady!: () => void
				const persistenceReady = new Promise<boolean>((resolve) => {
					markPersistenceReady = () => resolve(true)
				})
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "active" } })
						}
						if (id === "parent-1") {
							return Promise.resolve({
								historyItem: { id, status: "active", awaitingChildId: "child-1" },
							})
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}

				const emitFinalTokenUsageUpdate = vi.fn()
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					emitFinalTokenUsageUpdate,
					currentAssistantMessageId: "completion-turn",
					waitForCurrentAssistantMessagePersistence: vi.fn(() => persistenceReady),
				})
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-attempt-completion",
				}

				const handlingCompletion = attemptCompletionTool.handle(mockTask as Task, block, callbacks)
				await vi.waitFor(() => expect(mockTask.waitForCurrentAssistantMessagePersistence).toHaveBeenCalled())
				expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled()

				markPersistenceReady()
				await handlingCompletion

				expect(mockAskFinishSubTaskApproval).toHaveBeenCalled()
				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledWith("child-1", {
					kind: "finish_subtask",
					actionId: "call-attempt-completion",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "9",
				})
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledWith({
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "9",
					pendingActionId: "call-attempt-completion",
				})
				expect(mockTask.ask).not.toHaveBeenCalled()
				expect(mockPushToolResult).toHaveBeenCalledWith("")
				expect(mockTask.emitFinalTokenUsageUpdate).toHaveBeenCalledTimes(1)
				expect(mockProvider.emitDelegatedTaskCompleted).toHaveBeenCalledTimes(1)
				expect(mockPushToolResult.mock.invocationCallOrder[0]).toBeLessThan(
					emitFinalTokenUsageUpdate.mock.invocationCallOrder[0],
				)
				expect(emitFinalTokenUsageUpdate.mock.invocationCallOrder[0]).toBeLessThan(
					mockProvider.emitDelegatedTaskCompleted.mock.invocationCallOrder[0],
				)
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it("does not delegate or emit completion when child history persistence fails", async () => {
				const persistenceError = new Error("history unavailable")
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) =>
						Promise.resolve({
							historyItem:
								id === "child-1"
									? { id, status: "active" }
									: { id, status: "active", awaitingChildId: "child-1" },
						}),
					),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
				}

				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					waitForCurrentAssistantMessagePersistence: vi.fn().mockRejectedValue(persistenceError),
				})

				await attemptCompletionTool.handle(mockTask as Task, block, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-attempt-completion",
				})

				expect(mockHandleError).toHaveBeenCalledWith("persisting task completion", persistenceError)
				expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled()
				expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled()
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it("does not delegate or report an error when child history persistence is cancelled", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) =>
						Promise.resolve({
							historyItem:
								id === "child-1"
									? { id, status: "active" }
									: { id, status: "active", awaitingChildId: "child-1" },
						}),
					),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
				}

				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					waitForCurrentAssistantMessagePersistence: vi.fn().mockResolvedValue(false),
				})

				await attemptCompletionTool.handle(mockTask as Task, block, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-attempt-completion",
				})

				expect(mockHandleError).not.toHaveBeenCalled()
				expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled()
				expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled()
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it("does not reopen the parent when persistence is cancelled during approval", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) =>
						Promise.resolve({
							historyItem:
								id === "child-1"
									? { id, status: "active" }
									: { id, status: "active", awaitingChildId: "child-1" },
						}),
					),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
				}

				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					waitForCurrentAssistantMessagePersistence: vi
						.fn()
						.mockResolvedValueOnce(true)
						.mockResolvedValueOnce(false),
				})
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				await attemptCompletionTool.handle(mockTask as Task, block, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-attempt-completion",
				})

				expect(mockTask.waitForCurrentAssistantMessagePersistence).toHaveBeenCalledTimes(2)
				expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled()
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it("falls through to standalone completion when parent delegation becomes stale after approval", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "active" } })
						}
						if (id === "parent-1") {
							return Promise.resolve({
								historyItem: { id, status: "delegated", awaitingChildId: "child-1" },
							})
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(false),
				}

				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "messageResponse", text: "revise", images: [] })
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-stale-completion",
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledWith({
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "9",
					pendingActionId: "call-stale-completion",
				})
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledWith("child-1", "call-stale-completion")
				expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false)
				expect(mockPushToolResult).not.toHaveBeenCalledWith("")
				// Flush once per validated attempt_completion call, before delegation is
				// attempted, independent of whether delegation succeeds.
				expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledTimes(1)
				expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion")
			})

			it("does not resume the parent when the parent is no longer awaiting this child", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "active" } })
						}
						if (id === "parent-1") {
							return Promise.resolve({
								historyItem: { id, status: "active", awaitingChildId: undefined },
							})
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi
						.fn()
						.mockResolvedValue({ id: "parent-1", status: "active", awaitingChildId: undefined }),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(undefined),
				}

				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
				})
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled()
				expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled()
				expect(mockProvider.log).toHaveBeenCalledWith(expect.stringContaining("Skipping delegation"))
				expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false)
				expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledTimes(1)
				expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion")
			})

			it("delegates an interrupted subtask completion when the parent is still delegated and awaiting that child", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "interrupted" } })
						}
						if (id === "parent-1") {
							return Promise.resolve({
								historyItem: { id, status: "delegated", awaitingChildId: "child-1" },
							})
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}

				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
				})
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockAskFinishSubTaskApproval).toHaveBeenCalled()
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledWith({
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "9",
				})
				expect(mockTask.ask).not.toHaveBeenCalled()
				expect(mockPushToolResult).toHaveBeenCalledWith("")
				expect(mockProvider.emitDelegatedTaskCompleted).toHaveBeenCalledTimes(1)
			})

			it("does not resume the parent when the parent is active but awaiting a different child", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "active" } })
						}
						if (id === "parent-1") {
							return Promise.resolve({
								historyItem: { id, status: "active", awaitingChildId: "different-child" },
							})
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi.fn().mockResolvedValue({
						id: "parent-1",
						status: "active",
						awaitingChildId: "different-child",
					}),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(undefined),
				}

				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
				})
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled()
				expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled()
				expect(mockProvider.log).toHaveBeenCalledWith(expect.stringContaining("Skipping delegation"))
				expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false)
				expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledTimes(1)
				expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion")
			})

			it("emits TaskCompleted only when completion is accepted", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "2" },
					nativeArgs: { result: "2" },
					partial: false,
				}

				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] })

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockHandleError).not.toHaveBeenCalled()
				expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledTimes(1)
				expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion")
				expect(mockTask.waitForCurrentAssistantMessagePersistence).toHaveBeenCalledTimes(1)
				expect(
					vi.mocked(mockTask.waitForCurrentAssistantMessagePersistence!).mock.invocationCallOrder[0],
				).toBeLessThan(vi.mocked(mockTask.emit!).mock.invocationCallOrder[0])
				expect(mockTask.emit).toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					"task_1",
					expect.anything(),
					expect.anything(),
				)
			})

			it.each([
				{ condition: "persistence fails", persistenceReady: false, aborted: false },
				{ condition: "cancellation occurs during the persistence wait", persistenceReady: true, aborted: true },
			])("does not record shadow completion when $condition", async ({ persistenceReady, aborted }) => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "2" },
					nativeArgs: { result: "2" },
					partial: false,
				}
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 42 })
				let resolvePersistence!: (ready: boolean) => void
				const persistence = new Promise<boolean>((resolve) => {
					resolvePersistence = resolve
				})
				mockTask.waitForCurrentAssistantMessagePersistence = vi.fn(() => persistence)
				mockTask.markCompletionAccepted = vi.fn()

				const handling = attemptCompletionTool.handle(mockTask as Task, block, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				})

				await vi.waitFor(() => expect(mockTask.waitForCurrentAssistantMessagePersistence).toHaveBeenCalled())
				expect(mockTask.markCompletionAccepted).not.toHaveBeenCalled()
				expect(mockTask.emit).not.toHaveBeenCalled()
				Object.assign(mockTask, { abort: aborted })
				resolvePersistence(persistenceReady)
				await handling

				expect(mockHandleError).not.toHaveBeenCalled()
				expect(mockTask.markCompletionAccepted).not.toHaveBeenCalled()
				if (!persistenceReady)
					expect(mockTask.emit).not.toHaveBeenCalledWith(
						RooCodeEventName.TaskCompleted,
						expect.anything(),
						expect.anything(),
						expect.anything(),
					)
			})

			it("reports accepted-completion persistence failures with persistence context", async () => {
				const persistenceError = new Error("history write failed")
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "2" },
					nativeArgs: { result: "2" },
					partial: false,
				}
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] })
				mockTask.waitForCurrentAssistantMessagePersistence = vi.fn().mockRejectedValue(persistenceError)

				await attemptCompletionTool.handle(mockTask as Task, block, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				})

				expect(mockHandleError).toHaveBeenCalledWith("persisting task completion", persistenceError)
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it("reports telemetry but does not emit the public TaskCompleted event when user provides follow-up feedback", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "2" },
					nativeArgs: { result: "2" },
					partial: false,
				}

				mockTask.ask = vi.fn().mockResolvedValue({
					response: "messageResponse",
					text: "Different question now: what is 3+3?",
					images: [],
				})

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockHandleError).not.toHaveBeenCalled()
				// Telemetry is reported on every model-initiated attempt_completion call,
				// regardless of whether the user accepts, declines, or gives feedback.
				expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledTimes(1)
				expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion")
				// The public RooCodeEventName.TaskCompleted API event still only fires once
				// the user actually accepts the result.
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
				expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("<user_message>"))
			})

			it("durably persists queued completion feedback before continuing", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "Done" },
					nativeArgs: { result: "Done" },
					partial: false,
				}
				mockTask.ask = vi.fn().mockResolvedValue({
					response: "messageResponse",
					text: "One more change",
					queuedMessageId: "queued-1",
				})

				await attemptCompletionTool.handle(mockTask as Task, block, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				})

				expect(mockTask.persistQueuedFeedbackAndAcknowledge).toHaveBeenCalledWith(
					"queued-1",
					"One more change",
					undefined,
				)
				expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("One more change"))
			})

			it("does not continue when queued completion feedback persistence fails", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "Done" },
					nativeArgs: { result: "Done" },
					partial: false,
				}
				mockTask.ask = vi.fn().mockResolvedValue({
					response: "messageResponse",
					text: "One more change",
					queuedMessageId: "queued-1",
				})
				mockTask.persistQueuedFeedbackAndAcknowledge = vi.fn().mockResolvedValue(false)

				await attemptCompletionTool.handle(mockTask as Task, block, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				})

				expect(mockHandleError).toHaveBeenCalledWith(
					"inspecting site",
					expect.objectContaining({ message: expect.stringContaining("queued-1") }),
				)
				expect(mockPushToolResult).not.toHaveBeenCalled()
			})

			it("records image-only completion feedback before continuing", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "Done" },
					nativeArgs: { result: "Done" },
					partial: false,
				}
				mockTask.ask = vi.fn().mockResolvedValue({
					response: "messageResponse",
					images: ["data:image/png;base64,feedback"],
				})

				await attemptCompletionTool.handle(mockTask as Task, block, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				})

				expect(mockTask.say).toHaveBeenCalledWith("user_feedback", "", ["data:image/png;base64,feedback"])
				expect(mockPushToolResult).toHaveBeenCalledTimes(1)
			})

			it.each([
				{ label: "user segments", text: "@/allowed", segments: [{ text: "@/allowed", source: "user" }] },
				{
					label: "mixed segments",
					text: "@/secret @/mine",
					segments: [
						{ text: "@/secret ", source: "generated" },
						{ text: "@/mine", source: "user" },
					],
				},
				{ label: "missing segments", text: "@/secret", segments: undefined },
				{ label: "undefined feedback", text: undefined, segments: undefined },
			])("hands the feedback with $label to Task.userInputContent", async ({ text, segments }) => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "Done" },
					nativeArgs: { result: "Done" },
					partial: false,
				}
				mockTask.ask = vi.fn().mockResolvedValue({ response: "messageResponse", text, images: [], segments })

				await attemptCompletionTool.handle(mockTask as Task, block, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				})

				expect(mockTask.userInputContent).toHaveBeenCalledWith(text ?? "", segments)
				expect(mockTask.userMessageContent).toEqual(expandedContent)
			})

			it("does not clear pending metadata when stale delegation continues without an action id", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "Done" },
					nativeArgs: { result: "Done" },
					partial: false,
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) =>
						Promise.resolve({
							historyItem:
								id === "child-1"
									? { id, status: "active" }
									: { id, status: "delegated", awaitingChildId: "child-1" },
						}),
					),
					setPendingTaskAction: vi.fn(),
					clearPendingTaskAction: vi.fn(),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(false),
				}
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
				})
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				await attemptCompletionTool.handle(mockTask as Task, block, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "",
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
				})

				expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledWith({
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "Done",
				})
				expect(mockProvider.clearPendingTaskAction).not.toHaveBeenCalled()
				expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false)
			})

			it("returns the ball to a still-awaiting parent when the user accepts the completion ask after a failed handoff", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "active" } })
						}
						if (id === "parent-1") {
							return Promise.resolve({
								historyItem: { id, status: "delegated", awaitingChildId: "child-1" },
							})
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}

				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 42 })
				mockTask.markCompletionAccepted = vi.fn()
				mockAskFinishSubTaskApproval.mockImplementation(async () => {
					expect(mockTask.markCompletionAccepted).not.toHaveBeenCalled()
					return true
				})

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-retry",
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				// The first handoff fails once (transient), the tool falls through to the
				// completion ask, and the user's yes must re-attempt the delegation instead
				// of acknowledging a subtask its parent still awaits (issue #2677).
				expect(mockAskFinishSubTaskApproval).toHaveBeenNthCalledWith(2, 42)
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledTimes(2)
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenNthCalledWith(1, {
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "9",
					pendingActionId: "call-retry",
				})
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenNthCalledWith(2, {
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "9",
				})
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledWith("child-1", "call-retry")
				expect(mockProvider.emitDelegatedTaskCompleted).toHaveBeenCalledTimes(1)
				expect(mockPushToolResult).toHaveBeenCalledWith("")
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it.each(["read failure", "missing parent"] as const)(
				"acknowledges without another handoff when the retry gate has a %s",
				async (failure) => {
					let parentReads = 0
					const mockProvider = {
						log: vi.fn(),
						getTaskWithId: vi.fn().mockImplementation((id: string) => {
							if (id === "child-1") {
								return Promise.resolve({ historyItem: { id, status: "active" } })
							}
							if (id !== "parent-1") throw new Error(`Unexpected task ${id}`)
							if (++parentReads === 1) {
								return Promise.resolve({
									historyItem: { id, status: "delegated", awaitingChildId: "child-1" },
								})
							}
							return failure === "read failure"
								? Promise.reject(new Error("Parent history is unavailable"))
								: Promise.resolve({ historyItem: undefined })
						}),
						setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
						clearPendingTaskAction: vi.fn().mockResolvedValue(true),
						refreshTaskHistoryItem: vi.fn().mockResolvedValue(undefined),
						reopenParentFromDelegation: vi.fn().mockResolvedValue(false),
						emitDelegatedTaskCompleted: vi.fn(),
					}
					Object.assign(mockTask, {
						taskId: "child-1",
						parentTaskId: "parent-1",
						providerRef: { deref: () => mockProvider },
					})
					mockAskFinishSubTaskApproval.mockResolvedValue(true)

					await attemptCompletionTool.handle(
						mockTask as Task,
						{
							type: "tool_use",
							name: "attempt_completion",
							partial: false,
							params: { result: "9" },
							nativeArgs: { result: "9" },
						},
						{
							askApproval: mockAskApproval,
							handleError: mockHandleError,
							pushToolResult: mockPushToolResult,
							toolDescription: mockToolDescription,
							askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
							toolCallId: "retry-gate",
						},
					)

					expect(parentReads).toBe(2)
					expect(mockProvider.refreshTaskHistoryItem).toHaveBeenCalledExactlyOnceWith("parent-1")
					expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false)
					expect(mockAskFinishSubTaskApproval).toHaveBeenCalledTimes(1)
					expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledTimes(1)
					expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledWith("child-1", "retry-gate")
					expect(mockProvider.emitDelegatedTaskCompleted).not.toHaveBeenCalled()
					expect(mockTask.emit).toHaveBeenCalledTimes(1)
					expect(mockTask.emit).toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, "child-1", {}, {})
					expect(mockHandleError).not.toHaveBeenCalled()
				},
			)

			it.each([
				{ mismatch: "action id", liveActionId: "other-call", liveParentTaskId: "parent-1" },
				{ mismatch: "parent", liveActionId: "call-mismatch", liveParentTaskId: "parent-2" },
			])(
				"omits the pending action id on retry when the live pending action has a different $mismatch",
				async ({ liveActionId, liveParentTaskId }) => {
					let parentReads = 0
					const mockProvider = {
						log: vi.fn(),
						getTaskWithId: vi.fn().mockImplementation((id: string) => {
							if (id === "child-1") {
								return Promise.resolve({ historyItem: { id, status: "active" } })
							}
							if (id !== "parent-1") throw new Error(`unexpected task id ${id}`)
							parentReads += 1
							return Promise.resolve({
								historyItem:
									parentReads === 1
										? { id, status: "active", awaitingChildId: undefined }
										: { id, status: "delegated", awaitingChildId: "child-1" },
							})
						}),
						setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
						clearPendingTaskAction: vi.fn().mockResolvedValue(true),
						refreshTaskHistoryItem: vi.fn().mockResolvedValue(undefined),
						reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
						emitDelegatedTaskCompleted: vi.fn(),
					}
					Object.assign(mockTask, {
						taskId: "child-1",
						parentTaskId: "parent-1",
						providerRef: { deref: () => mockProvider },
						currentAssistantMessageId: "completion-turn",
						markCompletionAccepted: vi.fn(),
					})
					mockTask.ask = vi.fn().mockImplementation(() => {
						const target = mockTask as Task
						target["pendingAction"] = {
							kind: "finish_subtask",
							actionId: liveActionId,
							approvalText: JSON.stringify({ tool: "finishTask" }),
							parentTaskId: liveParentTaskId,
							result: "9",
						} satisfies PendingTaskAction
						return Promise.resolve({ response: "yesButtonClicked", askTs: 46 })
					})
					mockAskFinishSubTaskApproval.mockResolvedValue(true)

					await attemptCompletionTool.handle(
						mockTask as Task,
						{
							type: "tool_use",
							name: "attempt_completion",
							partial: false,
							params: { result: "9" },
							nativeArgs: { result: "9" },
						},
						{
							askApproval: mockAskApproval,
							handleError: mockHandleError,
							pushToolResult: mockPushToolResult,
							toolDescription: mockToolDescription,
							askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
							toolCallId: "call-mismatch",
						},
					)

					expect(parentReads).toBe(2)
					expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledExactlyOnceWith({
						parentTaskId: "parent-1",
						childTaskId: "child-1",
						completionResultSummary: "9",
					})
					expect(mockProvider.clearPendingTaskAction).not.toHaveBeenCalled()
					expect(mockTask.markCompletionAccepted).not.toHaveBeenCalled()
					expect(mockTask.emit).not.toHaveBeenCalledWith(
						RooCodeEventName.TaskCompleted,
						expect.anything(),
						expect.anything(),
						expect.anything(),
					)
				},
			)

			it("acknowledges locally when the retry gate refresh rejects after a cache miss", async () => {
				let parentReads = 0
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") return Promise.resolve({ historyItem: { id, status: "active" } })
						if (id !== "parent-1") throw new Error(`unexpected task id ${id}`)
						parentReads += 1
						return Promise.resolve({
							historyItem:
								parentReads === 1 ? { id, status: "delegated", awaitingChildId: "child-1" } : undefined,
						})
					}),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					refreshTaskHistoryItem: vi.fn().mockRejectedValue(new Error("disk unavailable")),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(false),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
					markCompletionAccepted: vi.fn(),
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 47 })
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				await attemptCompletionTool.handle(
					mockTask as Task,
					{
						type: "tool_use",
						name: "attempt_completion",
						partial: false,
						params: { result: "9" },
						nativeArgs: { result: "9" },
					},
					{
						askApproval: mockAskApproval,
						handleError: mockHandleError,
						pushToolResult: mockPushToolResult,
						toolDescription: mockToolDescription,
						askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
						toolCallId: "retry-refresh-rejects",
					},
				)

				expect(parentReads).toBe(2)
				expect(mockProvider.refreshTaskHistoryItem).toHaveBeenCalledExactlyOnceWith("parent-1")
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledTimes(1)
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledExactlyOnceWith(
					"child-1",
					"retry-refresh-rejects",
				)
				expect(mockProvider.emitDelegatedTaskCompleted).not.toHaveBeenCalled()
				expect(mockTask.markCompletionAccepted).toHaveBeenCalledExactlyOnceWith(47)
				expect(mockTask.emit).toHaveBeenCalledExactlyOnceWith(RooCodeEventName.TaskCompleted, "child-1", {}, {})
				expect(mockHandleError).not.toHaveBeenCalled()
			})

			it("falls back to a standalone acknowledgment when the user denies the retried finish ask", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "active" } })
						}
						if (id === "parent-1") {
							return Promise.resolve({
								historyItem: { id, status: "delegated", awaitingChildId: "child-1" },
							})
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(false),
					emitDelegatedTaskCompleted: vi.fn(),
				}

				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] })
				mockAskFinishSubTaskApproval.mockResolvedValueOnce(true).mockResolvedValueOnce(false)

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-retry-deny",
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockAskFinishSubTaskApproval).toHaveBeenCalledTimes(2)
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledTimes(1)
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledWith("child-1", "call-retry-deny")
				expect(mockProvider.emitDelegatedTaskCompleted).not.toHaveBeenCalled()
				// The user chose to keep the subtask open: the retried finish ask resolves
				// like the first one, with a tool denial the model can act on.
				expect(mockPushToolResult).toHaveBeenCalledWith("Denied")
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it("recovers a transient gate miss with one fresh parent reread and delegates once", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				let releasePendingWrite!: () => void
				const pendingWrite = new Promise<void>((resolve) => {
					releasePendingWrite = resolve
				})
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "active" } })
						}
						if (id === "parent-1") {
							return Promise.resolve({
								historyItem: { id, status: "active", awaitingChildId: undefined },
							})
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi.fn().mockResolvedValue({
						id: "parent-1",
						status: "delegated",
						awaitingChildId: "child-1",
					}),
					setPendingTaskAction: vi.fn().mockReturnValue(pendingWrite),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
				})
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-recover",
				}

				const handlingCompletion = attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				await vi.waitFor(() => expect(mockProvider.setPendingTaskAction).toHaveBeenCalled())

				// While the pre-gate write is pending, the parent read and any
				// refresh must not have started.
				expect(mockProvider.getTaskWithId).toHaveBeenCalledTimes(1)
				expect(mockProvider.getTaskWithId).not.toHaveBeenCalledWith("parent-1")
				expect(mockProvider.refreshTaskHistoryItem).not.toHaveBeenCalled()

				releasePendingWrite()
				await handlingCompletion

				// The parent read starts after the write resolves and the normal
				// recovery behavior continues.
				expect(mockProvider.getTaskWithId).toHaveBeenCalledWith("parent-1")

				const pendingAction = {
					kind: "finish_subtask",
					actionId: "call-recover",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "9",
				}
				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith("child-1", pendingAction)
				expect(mockTask.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith(pendingAction)
				expect(mockProvider.setPendingTaskAction.mock.invocationCallOrder[0]).toBeLessThan(
					mockProvider.getTaskWithId.mock.invocationCallOrder[1],
				)
				expect(mockProvider.refreshTaskHistoryItem).toHaveBeenCalledExactlyOnceWith("parent-1")
				expect(mockAskFinishSubTaskApproval).toHaveBeenCalledTimes(1)
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledExactlyOnceWith({
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "9",
					pendingActionId: "call-recover",
				})
				expect(mockProvider.clearPendingTaskAction).not.toHaveBeenCalled()
				expect(mockTask.ask).not.toHaveBeenCalled()
				expect(mockPushToolResult).toHaveBeenCalledExactlyOnceWith("")
				expect(mockProvider.emitDelegatedTaskCompleted).toHaveBeenCalledTimes(1)
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it("clears the staged pending action after a confirmed gate miss and still rejects the detached parent", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const detachedParent = { id: "parent-1", status: "active", awaitingChildId: undefined }
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "active" } })
						}
						if (id === "parent-1") {
							return Promise.resolve({ historyItem: detachedParent })
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi.fn().mockResolvedValue(detachedParent),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
					markCompletionAccepted: vi.fn(),
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 42 })

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-detached",
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				const pendingAction = {
					kind: "finish_subtask",
					actionId: "call-detached",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "9",
				}
				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith("child-1", pendingAction)
				expect(mockTask.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith(pendingAction)
				expect(mockProvider.setPendingTaskAction.mock.invocationCallOrder[0]).toBeLessThan(
					mockProvider.getTaskWithId.mock.invocationCallOrder[1],
				)
				expect(mockProvider.refreshTaskHistoryItem).toHaveBeenCalledExactlyOnceWith("parent-1")
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledExactlyOnceWith("child-1", "call-detached")
				expect(mockProvider.clearPendingTaskAction.mock.invocationCallOrder[0]).toBeLessThan(
					vi.mocked(mockTask.ask).mock.invocationCallOrder[0],
				)
				expect((mockTask as Task)["pendingAction"]).toBeUndefined()
				expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled()
				expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled()
				expect(mockProvider.emitDelegatedTaskCompleted).not.toHaveBeenCalled()
				expect(mockProvider.log).toHaveBeenCalledWith(expect.stringContaining("Skipping delegation"))
				expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false)
				expect(mockTask.markCompletionAccepted).toHaveBeenCalledExactlyOnceWith(42)
				expect(mockTask.emit).toHaveBeenCalledExactlyOnceWith(RooCodeEventName.TaskCompleted, "child-1", {}, {})
			})

			it("keeps a replayable pending action when the parent history read throws", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "active" } })
						}
						if (id === "parent-1") {
							return Promise.reject(new Error("Parent history is unavailable"))
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi.fn(),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "messageResponse", text: "revise", images: [] })

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-read-error",
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				const pendingAction = {
					kind: "finish_subtask",
					actionId: "call-read-error",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "9",
				}
				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith("child-1", pendingAction)
				expect(mockTask.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith(pendingAction)
				expect(mockProvider.refreshTaskHistoryItem).not.toHaveBeenCalled()
				expect(mockProvider.clearPendingTaskAction).not.toHaveBeenCalled()
				expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled()
				expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled()
				expect(mockProvider.log).toHaveBeenCalledWith(
					expect.stringContaining("Failed to get history for task parent-1"),
				)
				expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false)
				expect(mockHandleError).not.toHaveBeenCalled()
			})

			it("settles the staged pending action at local acceptance when the refreshed parent record is unavailable", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const detachedParent = { id: "parent-1", status: "active", awaitingChildId: undefined }
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "active" } })
						}
						if (id === "parent-1") {
							return Promise.resolve({ historyItem: detachedParent })
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi.fn().mockResolvedValue(undefined),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
					markCompletionAccepted: vi.fn(),
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 44 })

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-refresh-undefined",
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith("child-1", {
					kind: "finish_subtask",
					actionId: "call-refresh-undefined",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "9",
				})
				expect(mockProvider.refreshTaskHistoryItem).toHaveBeenCalledExactlyOnceWith("parent-1")
				expect(mockProvider.log).toHaveBeenCalledWith(expect.stringContaining("Skipping delegation"))
				expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled()
				expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled()
				expect(mockProvider.emitDelegatedTaskCompleted).not.toHaveBeenCalled()
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledExactlyOnceWith(
					"child-1",
					"call-refresh-undefined",
				)
				expect(vi.mocked(mockTask.ask).mock.invocationCallOrder[0]).toBeLessThan(
					mockProvider.clearPendingTaskAction.mock.invocationCallOrder[0],
				)
				expect((mockTask as Task)["pendingAction"]).toBeUndefined()
				expect(mockTask.markCompletionAccepted).toHaveBeenCalledExactlyOnceWith(44)
				expect(mockTask.emit).toHaveBeenCalledExactlyOnceWith(RooCodeEventName.TaskCompleted, "child-1", {}, {})
			})

			it("settles the staged pending action at local acceptance when the initial gate refresh rejects", async () => {
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") return Promise.resolve({ historyItem: { id, status: "active" } })
						if (id === "parent-1") {
							return Promise.resolve({
								historyItem: { id, status: "active", awaitingChildId: undefined },
							})
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi.fn().mockRejectedValue(new Error("disk unavailable")),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
					markCompletionAccepted: vi.fn(),
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 48 })

				await attemptCompletionTool.handle(
					mockTask as Task,
					{
						type: "tool_use",
						name: "attempt_completion",
						partial: false,
						params: { result: "9" },
						nativeArgs: { result: "9" },
					},
					{
						askApproval: mockAskApproval,
						handleError: mockHandleError,
						pushToolResult: mockPushToolResult,
						toolDescription: mockToolDescription,
						askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
						toolCallId: "call-gate-refresh-rejects",
					},
				)

				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith(
					"child-1",
					expect.objectContaining({ actionId: "call-gate-refresh-rejects" }),
				)
				expect(mockProvider.refreshTaskHistoryItem).toHaveBeenCalledExactlyOnceWith("parent-1")
				expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled()
				expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled()
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledExactlyOnceWith(
					"child-1",
					"call-gate-refresh-rejects",
				)
				expect((mockTask as Task)["pendingAction"]).toBeUndefined()
				expect(mockTask.markCompletionAccepted).toHaveBeenCalledExactlyOnceWith(48)
				expect(mockTask.emit).toHaveBeenCalledExactlyOnceWith(RooCodeEventName.TaskCompleted, "child-1", {}, {})
			})

			it.each(["abort", "abandoned"] as const)(
				"does not clear the staged pending action when %s is already set before the acceptance cleanup",
				async (cancellation) => {
					let resolvePersistence!: (ready: boolean) => void
					const persistence = new Promise<boolean>((resolve) => {
						resolvePersistence = resolve
					})
					const mockProvider = {
						log: vi.fn(),
						getTaskWithId: vi.fn().mockImplementation((id: string) => {
							if (id === "child-1") return Promise.resolve({ historyItem: { id, status: "active" } })
							if (id === "parent-1") {
								return Promise.resolve({
									historyItem: { id, status: "active", awaitingChildId: undefined },
								})
							}
							throw new Error(`unexpected task id ${id}`)
						}),
						refreshTaskHistoryItem: vi.fn().mockResolvedValue(undefined),
						setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
						clearPendingTaskAction: vi.fn().mockResolvedValue(true),
						reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
						emitDelegatedTaskCompleted: vi.fn(),
					}
					Object.assign(mockTask, {
						taskId: "child-1",
						parentTaskId: "parent-1",
						providerRef: { deref: () => mockProvider },
						currentAssistantMessageId: "completion-turn",
						markCompletionAccepted: vi.fn(),
						waitForCurrentAssistantMessagePersistence: vi.fn(() => persistence),
					})
					mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 49 })

					const handling = attemptCompletionTool.handle(
						mockTask as Task,
						{
							type: "tool_use",
							name: "attempt_completion",
							partial: false,
							params: { result: "9" },
							nativeArgs: { result: "9" },
						},
						{
							askApproval: mockAskApproval,
							handleError: mockHandleError,
							pushToolResult: mockPushToolResult,
							toolDescription: mockToolDescription,
							askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
							toolCallId: "call-cancel-before-clear",
						},
					)

					await vi.waitFor(() =>
						expect(mockTask.waitForCurrentAssistantMessagePersistence).toHaveBeenCalled(),
					)
					Object.assign(mockTask, { [cancellation]: true })
					resolvePersistence(true)
					await handling

					const pendingAction: PendingTaskAction = {
						kind: "finish_subtask",
						actionId: "call-cancel-before-clear",
						assistantMessageId: "completion-turn",
						approvalText: JSON.stringify({ tool: "finishTask" }),
						parentTaskId: "parent-1",
						result: "9",
					}
					expect(mockHandleError).not.toHaveBeenCalled()
					expect(mockProvider.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith("child-1", pendingAction)
					expect(mockProvider.clearPendingTaskAction).not.toHaveBeenCalled()
					expect(vi.mocked(mockTask.setPendingTaskAction!)).toHaveBeenCalledExactlyOnceWith(pendingAction)
					expect((mockTask as Task)["pendingAction"]).toEqual(pendingAction)
					expect(mockTask.markCompletionAccepted).not.toHaveBeenCalled()
					expect(mockTask.emit).not.toHaveBeenCalledWith(
						RooCodeEventName.TaskCompleted,
						expect.anything(),
						expect.anything(),
						expect.anything(),
					)
				},
			)

			it("keeps the staged finish_subtask action durable and does not complete the child when cancellation lands during a pending clear", async () => {
				let resolveClear!: (cleared: boolean) => void
				const clearPending = new Promise<boolean>((resolve) => {
					resolveClear = resolve
				})
				let durablePendingAction: PendingTaskAction | undefined
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") return Promise.resolve({ historyItem: { id, status: "active" } })
						if (id === "parent-1") {
							return Promise.resolve({
								historyItem: { id, status: "active", awaitingChildId: undefined },
							})
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi.fn().mockResolvedValue(undefined),
					setPendingTaskAction: vi.fn(async (_taskId: string, pendingAction: PendingTaskAction) => {
						durablePendingAction = pendingAction
					}),
					clearPendingTaskAction: vi.fn((_taskId: string, _actionId: string) => {
						durablePendingAction = undefined
						return clearPending
					}),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
					markCompletionAccepted: vi.fn(),
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 49 })

				const handling = attemptCompletionTool.handle(
					mockTask as Task,
					{
						type: "tool_use",
						name: "attempt_completion",
						partial: false,
						params: { result: "9" },
						nativeArgs: { result: "9" },
					},
					{
						askApproval: mockAskApproval,
						handleError: mockHandleError,
						pushToolResult: mockPushToolResult,
						toolDescription: mockToolDescription,
						askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
						toolCallId: "call-cancel-during-clear",
					},
				)

				await vi.waitFor(() => expect(mockProvider.clearPendingTaskAction).toHaveBeenCalled())
				Object.assign(mockTask, { abort: true })
				resolveClear(true)
				await handling

				const stagedAction: PendingTaskAction = {
					kind: "finish_subtask",
					actionId: "call-cancel-during-clear",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "9",
				}
				expect(mockHandleError).not.toHaveBeenCalled()
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledExactlyOnceWith(
					"child-1",
					"call-cancel-during-clear",
				)
				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledTimes(2)
				const [stagedProviderCall, restagedProviderCall] = mockProvider.setPendingTaskAction.mock.calls
				expect(stagedProviderCall).toEqual(["child-1", stagedAction])
				expect(restagedProviderCall[0]).toBe("child-1")
				expect(restagedProviderCall[1]).toBe(stagedProviderCall[1])
				expect(mockProvider.clearPendingTaskAction.mock.invocationCallOrder[0]).toBeLessThan(
					mockProvider.setPendingTaskAction.mock.invocationCallOrder[1],
				)
				expect(durablePendingAction).toBe(stagedProviderCall[1])
				expect(vi.mocked(mockTask.setPendingTaskAction!)).toHaveBeenCalledTimes(2)
				const [stagedTaskCall, restagedTaskCall] = vi.mocked(mockTask.setPendingTaskAction!).mock.calls
				expect(restagedTaskCall[0]).toBe(stagedTaskCall[0])
				expect((mockTask as Task)["pendingAction"]).toBe(stagedTaskCall[0])
				expect(mockTask.markCompletionAccepted).not.toHaveBeenCalled()
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it.each([
				{
					scenario: "retries the provider restore once when the first write rejects",
					failRestores: 1,
					restored: true,
				},
				{
					scenario: "reports a persistence error when both provider restore writes reject",
					failRestores: 2,
					restored: false,
				},
			])("$scenario", async ({ failRestores, restored }) => {
				let resolveClear!: (cleared: boolean) => void
				const clearPending = new Promise<boolean>((resolve) => {
					resolveClear = resolve
				})
				let setCalls = 0
				let durablePendingAction: PendingTaskAction | undefined
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") return Promise.resolve({ historyItem: { id, status: "active" } })
						if (id === "parent-1") {
							return Promise.resolve({
								historyItem: { id, status: "active", awaitingChildId: undefined },
							})
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi.fn().mockResolvedValue(undefined),
					setPendingTaskAction: vi.fn(async (_taskId: string, pendingAction: PendingTaskAction) => {
						setCalls += 1
						const restoreAttempt = setCalls - 1
						if (restoreAttempt >= 1 && restoreAttempt <= failRestores) {
							throw new Error(`restore attempt ${restoreAttempt} failed`)
						}
						durablePendingAction = pendingAction
					}),
					clearPendingTaskAction: vi.fn(() => {
						durablePendingAction = undefined
						return clearPending
					}),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
					markCompletionAccepted: vi.fn(),
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 49 })

				const handling = attemptCompletionTool.handle(
					mockTask as Task,
					{
						type: "tool_use",
						name: "attempt_completion",
						partial: false,
						params: { result: "9" },
						nativeArgs: { result: "9" },
					},
					{
						askApproval: mockAskApproval,
						handleError: mockHandleError,
						pushToolResult: mockPushToolResult,
						toolDescription: mockToolDescription,
						askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
						toolCallId: "call-cancel-restore-retry",
					},
				)

				await vi.waitFor(() => expect(mockProvider.clearPendingTaskAction).toHaveBeenCalled())
				Object.assign(mockTask, { abort: true })
				resolveClear(true)
				await handling

				const stagedAction: PendingTaskAction = {
					kind: "finish_subtask",
					actionId: "call-cancel-restore-retry",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "9",
				}
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledExactlyOnceWith(
					"child-1",
					"call-cancel-restore-retry",
				)
				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledTimes(3)
				const [stagedCall, firstRestore, secondRestore] = mockProvider.setPendingTaskAction.mock.calls
				expect(stagedCall).toEqual(["child-1", stagedAction])
				expect(firstRestore[0]).toBe("child-1")
				expect(firstRestore[1]).toBe(stagedCall[1])
				expect(secondRestore[0]).toBe("child-1")
				expect(secondRestore[1]).toBe(stagedCall[1])
				expect(mockProvider.setPendingTaskAction.mock.invocationCallOrder[1]).toBeLessThan(
					mockProvider.setPendingTaskAction.mock.invocationCallOrder[2],
				)
				const restoreLogs = mockProvider.log.mock.calls
					.map(([message], index) => ({
						message,
						order: mockProvider.log.mock.invocationCallOrder[index],
					}))
					.filter(({ message }) => message.startsWith("[AttemptCompletionTool] Failed to restore staged"))
				expect(restoreLogs).toHaveLength(1)
				expect(restoreLogs[0]?.message).toBe(
					"[AttemptCompletionTool] Failed to restore staged finish_subtask action for task child-1; retrying once: restore attempt 1 failed",
				)
				expect(mockProvider.setPendingTaskAction.mock.invocationCallOrder[1]).toBeLessThan(
					restoreLogs[0]!.order,
				)
				expect(restoreLogs[0]!.order).toBeLessThan(
					mockProvider.setPendingTaskAction.mock.invocationCallOrder[2],
				)
				if (restored) {
					expect(mockHandleError).not.toHaveBeenCalled()
					expect(durablePendingAction).toBe(stagedCall[1])
					expect(vi.mocked(mockTask.setPendingTaskAction!)).toHaveBeenCalledTimes(2)
					expect(vi.mocked(mockTask.setPendingTaskAction!).mock.calls[1][0]).toBe(stagedCall[1])
					expect((mockTask as Task)["pendingAction"]).toBe(stagedCall[1])
				} else {
					expect(mockHandleError).toHaveBeenCalledExactlyOnceWith(
						"persisting task completion",
						expect.any(Error),
					)
					expect(durablePendingAction).toBeUndefined()
					expect(vi.mocked(mockTask.setPendingTaskAction!)).toHaveBeenCalledTimes(1)
					expect((mockTask as Task)["pendingAction"]).toBeUndefined()
				}
				expect(mockTask.markCompletionAccepted).not.toHaveBeenCalled()
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it("does not re-stage a settled pending action when cancellation lands during local-accept cleanup", async () => {
				const detachedParent = { id: "parent-1", status: "active", awaitingChildId: undefined }
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") return Promise.resolve({ historyItem: { id, status: "active" } })
						if (id === "parent-1") {
							return Promise.resolve({ historyItem: detachedParent })
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi.fn().mockResolvedValue(detachedParent),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				let resolvePersistence!: (ready: boolean) => void
				const persistence = new Promise<boolean>((resolve) => {
					resolvePersistence = resolve
				})
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
					markCompletionAccepted: vi.fn(),
					waitForCurrentAssistantMessagePersistence: vi.fn(() => persistence),
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 51 })

				const handling = attemptCompletionTool.handle(
					mockTask as Task,
					{
						type: "tool_use",
						name: "attempt_completion",
						partial: false,
						params: { result: "9" },
						nativeArgs: { result: "9" },
					},
					{
						askApproval: mockAskApproval,
						handleError: mockHandleError,
						pushToolResult: mockPushToolResult,
						toolDescription: mockToolDescription,
						askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
						toolCallId: "call-settled-cancel",
					},
				)

				await vi.waitFor(() => expect(mockTask.waitForCurrentAssistantMessagePersistence).toHaveBeenCalled())
				Object.assign(mockTask, { abort: true })
				resolvePersistence(true)
				await handling

				const pendingAction: PendingTaskAction = {
					kind: "finish_subtask",
					actionId: "call-settled-cancel",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "9",
				}
				expect(mockHandleError).not.toHaveBeenCalled()
				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith("child-1", pendingAction)
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledExactlyOnceWith(
					"child-1",
					"call-settled-cancel",
				)
				expect(vi.mocked(mockTask.setPendingTaskAction!)).toHaveBeenCalledExactlyOnceWith(pendingAction)
				expect((mockTask as Task)["pendingAction"]).toBeUndefined()
				expect(mockTask.markCompletionAccepted).not.toHaveBeenCalled()
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it("does not re-stage a failed-reopen settled action when cancellation lands during local-accept cleanup", async () => {
				const awaitingParent = {
					id: "parent-1",
					status: "delegated",
					awaitingChildId: "child-1",
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") return Promise.resolve({ historyItem: { id, status: "active" } })
						if (id === "parent-1") return Promise.resolve({ historyItem: awaitingParent })
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi.fn().mockResolvedValue(awaitingParent),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(false),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				let persistenceCalls = 0
				let resolvePersistence!: (ready: boolean) => void
				const pausedPersistence = new Promise<boolean>((resolve) => {
					resolvePersistence = resolve
				})
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
					markCompletionAccepted: vi.fn(),
					waitForCurrentAssistantMessagePersistence: vi.fn(() => {
						persistenceCalls += 1
						return persistenceCalls >= 4 ? pausedPersistence : Promise.resolve(true)
					}),
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 52 })
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				const handling = attemptCompletionTool.handle(
					mockTask as Task,
					{
						type: "tool_use",
						name: "attempt_completion",
						partial: false,
						params: { result: "9" },
						nativeArgs: { result: "9" },
					},
					{
						askApproval: mockAskApproval,
						handleError: mockHandleError,
						pushToolResult: mockPushToolResult,
						toolDescription: mockToolDescription,
						askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
						toolCallId: "call-failed-reopen-cancel",
					},
				)

				await vi.waitFor(() => expect(persistenceCalls).toBe(4))
				Object.assign(mockTask, { abort: true })
				resolvePersistence(true)
				await handling

				const pendingAction: PendingTaskAction = {
					kind: "finish_subtask",
					actionId: "call-failed-reopen-cancel",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "9",
				}
				expect(mockHandleError).not.toHaveBeenCalled()
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledTimes(2)
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenNthCalledWith(1, {
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "9",
					pendingActionId: "call-failed-reopen-cancel",
				})
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenNthCalledWith(2, {
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "9",
				})
				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith("child-1", pendingAction)
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledExactlyOnceWith(
					"child-1",
					"call-failed-reopen-cancel",
				)
				expect(vi.mocked(mockTask.setPendingTaskAction!)).toHaveBeenCalledExactlyOnceWith(pendingAction)
				expect((mockTask as Task)["pendingAction"]).toBeUndefined()
				expect(mockTask.markCompletionAccepted).not.toHaveBeenCalled()
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it("does not clear a different live pending action when a failed reopen settles the staged action", async () => {
				const awaitingParent = {
					id: "parent-1",
					status: "delegated",
					awaitingChildId: "child-1",
				}
				const concurrentPendingAction: PendingTaskAction = {
					kind: "finish_subtask",
					actionId: "call-concurrent-pending",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "next-attempt",
				}
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") return Promise.resolve({ historyItem: { id, status: "active" } })
						if (id === "parent-1") return Promise.resolve({ historyItem: awaitingParent })
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi.fn().mockResolvedValue(awaitingParent),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn(async (_taskId: string, _actionId: string) => {
						const target = mockTask as Task
						target["pendingAction"] = concurrentPendingAction
						return true
					}),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(false),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				let persistenceCalls = 0
				let resolvePersistence!: (ready: boolean) => void
				const pausedPersistence = new Promise<boolean>((resolve) => {
					resolvePersistence = resolve
				})
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
					markCompletionAccepted: vi.fn(),
					waitForCurrentAssistantMessagePersistence: vi.fn(() => {
						persistenceCalls += 1
						return persistenceCalls >= 4 ? pausedPersistence : Promise.resolve(true)
					}),
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 53 })
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				const handling = attemptCompletionTool.handle(
					mockTask as Task,
					{
						type: "tool_use",
						name: "attempt_completion",
						partial: false,
						params: { result: "9" },
						nativeArgs: { result: "9" },
					},
					{
						askApproval: mockAskApproval,
						handleError: mockHandleError,
						pushToolResult: mockPushToolResult,
						toolDescription: mockToolDescription,
						askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
						toolCallId: "call-failed-reopen-preserve",
					},
				)

				await vi.waitFor(() => expect(persistenceCalls).toBe(4))
				Object.assign(mockTask, { abort: true })
				resolvePersistence(true)
				await handling

				const pendingAction: PendingTaskAction = {
					kind: "finish_subtask",
					actionId: "call-failed-reopen-preserve",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "9",
				}
				expect(mockHandleError).not.toHaveBeenCalled()
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledTimes(2)
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenNthCalledWith(1, {
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "9",
					pendingActionId: "call-failed-reopen-preserve",
				})
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenNthCalledWith(2, {
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "9",
				})
				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith("child-1", pendingAction)
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledExactlyOnceWith(
					"child-1",
					"call-failed-reopen-preserve",
				)
				expect(vi.mocked(mockTask.setPendingTaskAction!)).toHaveBeenCalledExactlyOnceWith(pendingAction)
				expect((mockTask as Task)["pendingAction"]).toBe(concurrentPendingAction)
				expect(mockTask.markCompletionAccepted).not.toHaveBeenCalled()
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})

			it("keeps the staged pending action when the user gives feedback after an unavailable parent refresh", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				const detachedParent = { id: "parent-1", status: "active", awaitingChildId: undefined }
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "active" } })
						}
						if (id === "parent-1") {
							return Promise.resolve({ historyItem: detachedParent })
						}
						throw new Error(`unexpected task id ${id}`)
					}),
					refreshTaskHistoryItem: vi.fn().mockResolvedValue(undefined),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "messageResponse", text: "revise", images: [] })

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-refresh-undefined-feedback",
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				const pendingAction: PendingTaskAction = {
					kind: "finish_subtask",
					actionId: "call-refresh-undefined-feedback",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "9",
				}
				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith("child-1", pendingAction)
				expect(mockProvider.refreshTaskHistoryItem).toHaveBeenCalledExactlyOnceWith("parent-1")
				expect(mockProvider.clearPendingTaskAction).not.toHaveBeenCalled()
				expect((mockTask as Task)["pendingAction"]).toEqual(pendingAction)
				expect(mockProvider.log).toHaveBeenCalledWith(expect.stringContaining("Skipping delegation"))
				expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled()
				expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled()
				expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false)
				expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("revise"))
			})

			it("clears the saved pending action when a recovered handoff fails and sends the result once on retry", async () => {
				const block: ToolUse<"attempt_completion"> = {
					type: "tool_use",
					name: "attempt_completion",
					params: { result: "9" },
					nativeArgs: { result: "9" },
					partial: false,
				}
				let parentReads = 0
				const mockProvider = {
					log: vi.fn(),
					getTaskWithId: vi.fn().mockImplementation((id: string) => {
						if (id === "child-1") {
							return Promise.resolve({ historyItem: { id, status: "active" } })
						}
						if (id !== "parent-1") {
							throw new Error(`unexpected task id ${id}`)
						}
						parentReads += 1
						return Promise.resolve({
							historyItem:
								parentReads === 1
									? { id, status: "active", awaitingChildId: undefined }
									: { id, status: "delegated", awaitingChildId: "child-1" },
						})
					}),
					refreshTaskHistoryItem: vi.fn().mockResolvedValue({
						id: "parent-1",
						status: "delegated",
						awaitingChildId: "child-1",
					}),
					setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
					clearPendingTaskAction: vi.fn().mockResolvedValue(true),
					reopenParentFromDelegation: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
					emitDelegatedTaskCompleted: vi.fn(),
				}
				Object.assign(mockTask, {
					taskId: "child-1",
					parentTaskId: "parent-1",
					providerRef: { deref: () => mockProvider },
					currentAssistantMessageId: "completion-turn",
					markCompletionAccepted: vi.fn(),
				})
				mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 43 })
				mockAskFinishSubTaskApproval.mockResolvedValue(true)

				const callbacks: AttemptCompletionCallbacks = {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
					toolDescription: mockToolDescription,
					toolCallId: "call-recovered-retry",
				}

				await attemptCompletionTool.handle(mockTask as Task, block, callbacks)

				expect(parentReads).toBe(2)
				expect(mockProvider.setPendingTaskAction).toHaveBeenCalledExactlyOnceWith("child-1", {
					kind: "finish_subtask",
					actionId: "call-recovered-retry",
					assistantMessageId: "completion-turn",
					approvalText: JSON.stringify({ tool: "finishTask" }),
					parentTaskId: "parent-1",
					result: "9",
				})
				expect(mockProvider.refreshTaskHistoryItem).toHaveBeenCalledExactlyOnceWith("parent-1")
				expect(mockAskFinishSubTaskApproval).toHaveBeenNthCalledWith(1, undefined)
				expect(mockAskFinishSubTaskApproval).toHaveBeenNthCalledWith(2, 43)
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenNthCalledWith(1, {
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "9",
					pendingActionId: "call-recovered-retry",
				})
				expect(mockProvider.reopenParentFromDelegation).toHaveBeenNthCalledWith(2, {
					parentTaskId: "parent-1",
					childTaskId: "child-1",
					completionResultSummary: "9",
				})
				expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledExactlyOnceWith(
					"child-1",
					"call-recovered-retry",
				)
				expect(mockPushToolResult).toHaveBeenCalledExactlyOnceWith("")
				expect(mockProvider.emitDelegatedTaskCompleted).toHaveBeenCalledTimes(1)
				expect(mockTask.markCompletionAccepted).not.toHaveBeenCalled()
				expect(mockTask.emit).not.toHaveBeenCalledWith(
					RooCodeEventName.TaskCompleted,
					expect.anything(),
					expect.anything(),
					expect.anything(),
				)
			})
		})
	})
})

describe("attemptCompletionTool telemetry invariants", () => {
	function makeTask(overrides: Partial<Task> = {}): Partial<Task> {
		return {
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			todoList: undefined,
			say: vi.fn().mockResolvedValue(undefined),
			ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] }),
			emitFinalTokenUsageUpdate: vi.fn(),
			emit: vi.fn(),
			getTokenUsage: vi.fn().mockReturnValue({}),
			toolUsage: {},
			messageCounts: { user: 0, assistant: 0 },
			taskId: "task_1",
			flushTelemetryInstallment: vi.fn(),
			waitForCurrentAssistantMessagePersistence: vi.fn().mockResolvedValue(true),
			...overrides,
		}
	}

	it("does not emit a duplicate telemetry installment when replaying an already-completed subtask from history", async () => {
		const block: ToolUse<"attempt_completion"> = {
			type: "tool_use",
			name: "attempt_completion",
			params: { result: "done" },
			nativeArgs: { result: "done" },
			partial: false,
		}
		const mockProvider = {
			log: vi.fn(),
			getTaskWithId: vi.fn().mockImplementation((id: string) => {
				if (id === "child-1") return Promise.resolve({ historyItem: { id, status: "completed" } })
				throw new Error(`unexpected task id ${id}`)
			}),
			reopenParentFromDelegation: vi.fn(),
		}

		const task = makeTask({
			taskId: "child-1",
			parentTaskId: "parent-1",
			toolUsage: { read_file: { attempts: 5, failures: 0 } },
			messageCounts: { user: 3, assistant: 4 },
		})
		Object.assign(task, { providerRef: { deref: () => mockProvider } })

		await attemptCompletionTool.handle(task as Task, block, {
			askApproval: vi.fn(),
			handleError: vi.fn(),
			pushToolResult: vi.fn(),
			toolCallId: "",
			askFinishSubTaskApproval: vi.fn(),
			toolDescription: vi.fn(),
		} as AttemptCompletionCallbacks)

		expect(task.flushTelemetryInstallment).not.toHaveBeenCalled()
	})

	it("returns from a replay acknowledgment while observing the turn save", async () => {
		const block: ToolUse<"attempt_completion"> = {
			type: "tool_use",
			name: "attempt_completion",
			params: { result: "done" },
			nativeArgs: { result: "done" },
			partial: false,
		}
		const mockProvider = {
			log: vi.fn(),
			getTaskWithId: vi.fn().mockImplementation((id: string) => {
				if (id === "child-1") return Promise.resolve({ historyItem: { id, status: "completed" } })
				throw new Error(`unexpected task id ${id}`)
			}),
			reopenParentFromDelegation: vi.fn(),
		}

		let finishObservation!: () => void
		const observation = new Promise<void>((resolve) => {
			finishObservation = resolve
		})
		const task = makeTask({
			taskId: "child-1",
			parentTaskId: "parent-1",
			ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked", askTs: 42 }),
			recordReplayCompletionAfterSave: vi.fn(() => observation),
		})
		Object.assign(task, { providerRef: { deref: () => mockProvider } })

		await attemptCompletionTool.handle(task as Task, block, {
			askApproval: vi.fn(),
			handleError: vi.fn(),
			pushToolResult: vi.fn(),
			toolCallId: "",
			askFinishSubTaskApproval: vi.fn(),
			toolDescription: vi.fn(),
		} as AttemptCompletionCallbacks)

		expect(task.waitForCurrentAssistantMessagePersistence).not.toHaveBeenCalled()
		expect(task.recordReplayCompletionAfterSave).toHaveBeenCalledExactlyOnceWith(42)
		finishObservation()
		expect(task.emit).not.toHaveBeenCalledWith(
			RooCodeEventName.TaskCompleted,
			expect.anything(),
			expect.anything(),
			expect.anything(),
		)
	})

	it("emits the public TaskCompleted API event only when completion is accepted, but reports telemetry either way", async () => {
		const block: ToolUse<"attempt_completion"> = {
			type: "tool_use",
			name: "attempt_completion",
			params: { result: "done" },
			nativeArgs: { result: "done" },
			partial: false,
		}

		const task = makeTask({
			ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] }),
		})

		await attemptCompletionTool.handle(task as Task, block, {
			askApproval: vi.fn(),
			handleError: vi.fn(),
			pushToolResult: vi.fn(),
			toolCallId: "",
			askFinishSubTaskApproval: vi.fn(),
			toolDescription: vi.fn(),
		} as AttemptCompletionCallbacks)

		expect(task.flushTelemetryInstallment).toHaveBeenCalledTimes(1)
		expect(task.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion")
		expect(task.emit).toHaveBeenCalledWith(
			RooCodeEventName.TaskCompleted,
			"task_1",
			expect.anything(),
			expect.anything(),
		)
	})

	it("still reports telemetry for a model-initiated completion even when the user provides follow-up feedback instead of accepting", async () => {
		const block: ToolUse<"attempt_completion"> = {
			type: "tool_use",
			name: "attempt_completion",
			params: { result: "done" },
			nativeArgs: { result: "done" },
			partial: false,
		}

		const task = makeTask({
			ask: vi.fn().mockResolvedValue({ response: "messageResponse", text: "one more thing", images: [] }),
		})

		await attemptCompletionTool.handle(task as Task, block, {
			askApproval: vi.fn(),
			handleError: vi.fn(),
			pushToolResult: vi.fn(),
			toolCallId: "",
			askFinishSubTaskApproval: vi.fn(),
			toolDescription: vi.fn(),
		} as AttemptCompletionCallbacks)

		expect(task.flushTelemetryInstallment).toHaveBeenCalledTimes(1)
		expect(task.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion")
		expect(task.emit).not.toHaveBeenCalledWith(
			RooCodeEventName.TaskCompleted,
			expect.anything(),
			expect.anything(),
			expect.anything(),
		)
	})
})
