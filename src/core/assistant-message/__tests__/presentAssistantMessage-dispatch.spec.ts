// npx vitest src/core/assistant-message/__tests__/presentAssistantMessage-dispatch.spec.ts

import { DispatchState } from "../../task/dispatchState"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { describe, it, expect, beforeEach, vi, type Mock } from "vitest"
import { presentAssistantMessage } from "../presentAssistantMessage"
import { validateToolUse } from "../../tools/validateToolUse"
import { readFileTool } from "../../tools/ReadFileTool"
import { applyPatchTool } from "../../tools/ApplyPatchTool"
import { EXPERIMENT_IDS } from "../../../shared/experiments"
import type { RequestPolicySnapshot } from "../../prompts/tools/effective-tool-policy"
import type { Task } from "../../task/Task"
import type { AttemptCompletionCallbacks } from "../../tools/AttemptCompletionTool"

// Mock dependencies
vi.mock("../../task/Task")
vi.mock("../../tools/validateToolUse", () => ({
	validateToolUse: vi.fn(),
	isValidToolName: vi.fn((toolName: string) =>
		["read_file", "write_to_file", "ask_followup_question", "attempt_completion", "use_mcp_tool"].includes(
			toolName,
		),
	),
}))

// Mock the tool handlers so the tests only exercise validation (toolRequirements)
// and never the real tool execution logic.
vi.mock("../../tools/AttemptCompletionTool", () => ({
	attemptCompletionTool: { handle: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock("../../tools/AskFollowupQuestionTool", () => ({
	askFollowupQuestionTool: { handle: vi.fn().mockResolvedValue(undefined) },
}))

// presentAssistantMessage records tool usage through TelemetryService.instance.
vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureToolUsage: vi.fn(),
			captureConsecutiveMistakeError: vi.fn(),
			captureEvent: vi.fn(),
		},
	},
}))

// The snapshot the presenter consumes; the getState doubles below deliberately
// disagree with it so any surviving live-read re-entry is caught by assertions.
const baseSnapshot: RequestPolicySnapshot = {
	disabledTools: [],
	customModes: [],
	experiments: { imageGeneration: true },
}

type ResultBlock = { type?: string; is_error?: boolean; tool_use_id?: string; content?: unknown }

interface MockTask {
	taskId: string
	instanceId: string
	abort: boolean
	dispatchState: DispatchState
	pendingWork: unknown
	currentStreamingContentIndex: number
	assistantMessageContent: unknown[]
	userMessageContent: ResultBlock[]
	userMessageContentReady?: boolean
	didCompleteReadingStream: boolean
	didRejectTool: boolean
	didAlreadyUseTool: boolean
	activeToolContexts: Map<string, unknown>
	consecutiveMistakeCount: number
	clineMessages: unknown[]
	getTaskMode: Mock
	api: { getModel: () => unknown }
	recordToolUsage: Mock
	recordToolError: Mock
	toolRepetitionDetector: { check: Mock }
	providerRef: { deref: () => unknown }
	say: Mock
	ask: Mock
	finalizePartialToolAsk: Mock
	checkpointSave: Mock
	pushToolResultToUserContent: Mock
}

// The double provides only the Task members that the presenter reads in these tests.
const asTask = (task: MockTask) => task as unknown as Task

describe("presentAssistantMessage dispatch and validation", () => {
	let mockTask: MockTask

	beforeEach(() => {
		// Reset all mocks
		vi.clearAllMocks()

		// Create a mock Task with minimal properties needed for testing
		mockTask = {
			taskId: "test-task-id",
			instanceId: "test-instance",
			abort: false,
			dispatchState: DispatchState.IDLE,
			pendingWork: null,
			currentStreamingContentIndex: 0,
			assistantMessageContent: [],
			userMessageContent: [],
			didCompleteReadingStream: false,
			didRejectTool: false,
			didAlreadyUseTool: false,
			activeToolContexts: new Map(),
			consecutiveMistakeCount: 0,
			clineMessages: [],
			getTaskMode: vi.fn().mockResolvedValue("code"),
			api: {
				getModel: () => ({ id: "test-model", info: {} }),
			},
			recordToolUsage: vi.fn(),
			recordToolError: vi.fn(),
			toolRepetitionDetector: {
				check: vi.fn().mockReturnValue({ action: "allow" }),
			},
			providerRef: {
				deref: () => ({
					getState: vi.fn().mockResolvedValue({
						mode: "code",
						customModes: [],
						// Poisoned: reads opposite to baseSnapshot, so a live
						// read here changes validation behavior and fails tests.
						experiments: { imageGeneration: false },
						disabledTools: ["read_file"],
					}),
				}),
			},
			say: vi.fn().mockResolvedValue(undefined),
			ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked" }),
			finalizePartialToolAsk: vi.fn().mockResolvedValue(undefined),
			checkpointSave: vi.fn().mockResolvedValue(undefined),
			pushToolResultToUserContent: vi.fn(),
		}

		mockTask.pushToolResultToUserContent.mockImplementation((toolResult: ResultBlock) => {
			const existingResult = mockTask.userMessageContent.find(
				(block) => block.type === "tool_result" && block.tool_use_id === toolResult.tool_use_id,
			)
			if (existingResult) {
				return false
			}
			mockTask.userMessageContent.push(toolResult)
			return true
		})
	})

	describe("Dispatch state ownership", () => {
		it("drains an update queued during the helper-to-wrapper handoff", async () => {
			mockTask.assistantMessageContent = [{ type: "text", content: "initial", partial: true }]
			let queuedCall: Promise<void> | undefined
			let busyDuringHandoff = false
			mockTask.say.mockImplementationOnce(async () => {
				// The first microtask precedes the helper's await continuation.
				// The second follows that continuation but precedes the wrapper's.
				queueMicrotask(() => {
					queueMicrotask(() => {
						busyDuringHandoff = mockTask.dispatchState !== DispatchState.IDLE
						mockTask.assistantMessageContent[0] = { type: "text", content: "final", partial: false }
						mockTask.didCompleteReadingStream = true
						queuedCall = presentAssistantMessage(asTask(mockTask), baseSnapshot)
					})
				})
			})

			await presentAssistantMessage(asTask(mockTask), baseSnapshot)
			await queuedCall

			expect(busyDuringHandoff).toBe(true)
			expect(mockTask.say.mock.calls).toEqual([
				["text", "initial", undefined, true],
				["text", "final", undefined, false],
			])
			expect(mockTask.currentStreamingContentIndex).toBe(1)
			expect(mockTask.userMessageContentReady).toBe(true)
			expect(mockTask.pendingWork).toBeNull()
			expect(mockTask.dispatchState).toBe(DispatchState.IDLE)
		})

		it("stops draining an update queued during the handoff once the task aborts", async () => {
			mockTask.assistantMessageContent = [{ type: "text", content: "initial", partial: true }]
			let queuedCall: Promise<void> | undefined
			let pendingDuringHandoff = false
			let aborted = false
			let abortChecksAfterAbort = 0
			Object.defineProperty(mockTask, "abort", {
				configurable: true,
				get: () => {
					// Fail fast instead of hanging if a drain keeps retrying an
					// aborted pass whose pending update can never be consumed.
					if (aborted && ++abortChecksAfterAbort > 10) {
						throw new Error("presenter kept draining after abort")
					}
					return aborted
				},
			})
			mockTask.say.mockImplementationOnce(async () => {
				queueMicrotask(() => {
					queueMicrotask(() => {
						mockTask.assistantMessageContent[0] = { type: "text", content: "final", partial: false }
						mockTask.didCompleteReadingStream = true
						queuedCall = presentAssistantMessage(asTask(mockTask), baseSnapshot)
						pendingDuringHandoff = mockTask.pendingWork !== null
						aborted = true
					})
				})
			})

			await presentAssistantMessage(asTask(mockTask), baseSnapshot)
			await queuedCall

			expect(pendingDuringHandoff).toBe(true)
			expect(mockTask.say).toHaveBeenCalledExactlyOnceWith("text", "initial", undefined, true)
			expect(mockTask.currentStreamingContentIndex).toBe(0)
			expect(mockTask.dispatchState).toBe(DispatchState.IDLE)
		})

		it("holds SERIAL across consecutive blocks and queues overlapping calls", async () => {
			mockTask.assistantMessageContent = [
				{ type: "text", content: "first", partial: false },
				{ type: "text", content: "second", partial: false },
			]
			mockTask.didCompleteReadingStream = true
			const stateChanges: DispatchState[] = []
			let state = DispatchState.IDLE
			Object.defineProperty(mockTask, "dispatchState", {
				configurable: true,
				get: () => state,
				set: (value: DispatchState) => {
					state = value
					stateChanges.push(value)
				},
			})
			mockTask.say.mockImplementation(async (_type: string, content: string) => {
				expect(mockTask.dispatchState).toBe(DispatchState.SERIAL)
				if (content === "second") {
					await presentAssistantMessage(asTask(mockTask), baseSnapshot)
					expect(mockTask.pendingWork).toEqual({ mode: "serial" })
				}
			})

			await presentAssistantMessage(asTask(mockTask), baseSnapshot)

			expect(mockTask.say.mock.calls).toEqual([
				["text", "first", undefined, false],
				["text", "second", undefined, false],
			])
			expect(mockTask.currentStreamingContentIndex).toBe(2)
			expect(mockTask.userMessageContentReady).toBe(true)
			expect(mockTask.pendingWork).toBeNull()
			expect(stateChanges).toEqual([DispatchState.SERIAL, DispatchState.IDLE])
		})

		it("consumes a pending update for a partial block without repeating it indefinitely", async () => {
			mockTask.assistantMessageContent = [{ type: "text", content: "initial", partial: true }]
			mockTask.say
				.mockImplementationOnce(async () => {
					mockTask.assistantMessageContent[0] = { type: "text", content: "updated", partial: true }
					await presentAssistantMessage(asTask(mockTask), baseSnapshot)
					expect(mockTask.pendingWork).toEqual({ mode: "serial" })
				})
				.mockImplementationOnce(async () => {
					expect(mockTask.dispatchState).toBe(DispatchState.SERIAL)
					expect(mockTask.pendingWork).toBeNull()
				})

			await presentAssistantMessage(asTask(mockTask), baseSnapshot)

			expect(mockTask.say.mock.calls).toEqual([
				["text", "initial", undefined, true],
				["text", "updated", undefined, true],
			])
			expect(mockTask.currentStreamingContentIndex).toBe(0)
			expect(mockTask.pendingWork).toBeNull()
			expect(mockTask.dispatchState).toBe(DispatchState.IDLE)
		})

		it("stops internal continuation when the task aborts between blocks", async () => {
			mockTask.assistantMessageContent = [
				{ type: "text", content: "first", partial: false },
				{ type: "text", content: "second", partial: false },
			]
			mockTask.say.mockImplementationOnce(async () => {
				mockTask.abort = true
			})

			await presentAssistantMessage(asTask(mockTask), baseSnapshot)

			expect(mockTask.say).toHaveBeenCalledExactlyOnceWith("text", "first", undefined, false)
			expect(mockTask.currentStreamingContentIndex).toBe(1)
			expect(mockTask.dispatchState).toBe(DispatchState.IDLE)
		})

		it("returns to IDLE when a later block throws", async () => {
			mockTask.assistantMessageContent = [
				{ type: "text", content: "first", partial: false },
				{ type: "text", content: "second", partial: false },
			]
			mockTask.say.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("second block failed"))

			await expect(presentAssistantMessage(asTask(mockTask), baseSnapshot)).rejects.toThrow("second block failed")

			expect(mockTask.say).toHaveBeenCalledTimes(2)
			expect(mockTask.currentStreamingContentIndex).toBe(1)
			expect(mockTask.dispatchState).toBe(DispatchState.IDLE)
		})
	})

	describe("Dispatch errors", () => {
		it("returns to IDLE when dispatch throws", async () => {
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: "tool_call_dispatch_failure",
					name: "read_file",
					params: { path: "test.txt" },
					nativeArgs: { path: "test.txt" },
					partial: false,
				},
			]
			// The presenter validates tool policy from the request snapshot and no
			// longer re-reads provider state before dispatch (issue #1642), so the
			// dispatch-time throw this test pins is triggered by the dispatched tool
			// handler itself.
			const handleSpy = vi.spyOn(readFileTool, "handle").mockRejectedValue(new Error("dispatch failed"))

			try {
				await expect(presentAssistantMessage(asTask(mockTask), baseSnapshot)).rejects.toThrow("dispatch failed")
				expect(mockTask.dispatchState).toBe(DispatchState.IDLE)
			} finally {
				handleSpy.mockRestore()
			}
		})
	})

	describe("Regular tool recording", () => {
		it("waits for a complete apply_patch block before sending a result", async () => {
			const patch = "*** Begin Patch\n*** Add File: note.md\n+note\n*** End Patch"
			const block = {
				type: "tool_use",
				id: "streamed-patch",
				name: "apply_patch",
				params: { patch },
				nativeArgs: { patch },
				partial: true,
			}
			mockTask.assistantMessageContent = [block]
			const handleSpy = vi
				.spyOn(applyPatchTool, "handle")
				.mockImplementation(async (_task, toolBlock, callbacks) => {
					if (!toolBlock.partial) callbacks.pushToolResult("Patch complete")
				})

			try {
				await presentAssistantMessage(asTask(mockTask), baseSnapshot)
				expect(handleSpy).toHaveBeenCalledWith(
					mockTask,
					expect.objectContaining({ partial: true }),
					expect.any(Object),
				)
				expect(mockTask.userMessageContent.filter((result) => result.type === "tool_result")).toHaveLength(0)
				block.partial = false
				await presentAssistantMessage(asTask(mockTask), baseSnapshot)
				const results = mockTask.userMessageContent.filter((result) => result.type === "tool_result")
				expect(results).toHaveLength(1)
				expect(results[0].content).toBe("Patch complete")
			} finally {
				handleSpy.mockRestore()
			}
		})

		it("sends the only result from an apply_patch call", async () => {
			const patch = "*** Begin Patch\n*** Add File: note.md\n+note\n*** End Patch"
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: "single-result-patch",
					name: "apply_patch",
					params: { patch },
					nativeArgs: { patch },
					partial: false,
				},
			]
			const handleSpy = vi
				.spyOn(applyPatchTool, "handle")
				.mockImplementation(async (_task, _block, callbacks) => {
					callbacks.pushToolResult("One file saved")
				})

			try {
				await presentAssistantMessage(asTask(mockTask), baseSnapshot)
				const results = mockTask.userMessageContent.filter((result) => result.type === "tool_result")
				expect(results).toHaveLength(1)
				expect(results[0].content).toBe("One file saved")
			} finally {
				handleSpy.mockRestore()
			}
		})

		it("reports each approval and a stopped file through the real patch tool", async () => {
			const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "patch-dispatch-"))
			try {
				await fs.writeFile(path.join(cwd, "old.md"), "keep\n")
				const patch =
					"*** Begin Patch\n*** Add File: first.md\n+first\n*** Add File: second.md\n+second\n*** Delete File: old.md\n*** End Patch"
				mockTask.assistantMessageContent = [
					{
						type: "tool_use",
						id: "real-patch-sequence",
						name: "apply_patch",
						params: { patch },
						nativeArgs: { patch },
						partial: false,
					},
				]
				mockTask.ask
					.mockResolvedValueOnce({
						response: "yesButtonClicked",
						text: "Keep the first note",
						images: ["data:image/png;base64,iVBORw0KGgo="],
					})
					.mockResolvedValueOnce({ response: "yesButtonClicked", text: "Keep the second note" })
					.mockResolvedValueOnce({ response: "noButtonClicked", text: "Do not delete the source" })
				const diffViewProvider = {
					reset: vi.fn(),
					saveDirectly: vi.fn(async (relativePath: string, content: string) => {
						await fs.writeFile(path.join(cwd, relativePath), content)
					}),
					pushToolWriteResult: vi.fn().mockResolvedValue("File saved"),
				}
				// The double supplies only the workspace, approval, and writer members used by this flow.
				const task = {
					...mockTask,
					cwd,
					rooIgnoreController: { validateAccess: vi.fn().mockReturnValue(true) },
					rooProtectedController: { isWriteProtected: vi.fn().mockReturnValue(false) },
					diffViewProvider,
					fileContextTracker: { trackFileContext: vi.fn() },
					processQueuedMessages: vi.fn(),
					providerRef: {
						deref: () => ({
							getState: async () => ({
								experiments: { [EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION]: true },
							}),
						}),
					},
				} as unknown as Task

				await presentAssistantMessage(task, baseSnapshot)

				const results = mockTask.userMessageContent.filter((block) => block.type === "tool_result")
				expect(results).toHaveLength(1)
				const content = String(results[0].content)
				expect(content).toContain("Keep the first note")
				expect(content).toContain("Keep the second note")
				expect(content).toContain("Do not delete the source")
				expect(content).toContain("Patch stopped at old.md")
				expect(mockTask.userMessageContent).toEqual(
					expect.arrayContaining([expect.objectContaining({ type: "image" })]),
				)
				await expect(fs.readFile(path.join(cwd, "first.md"), "utf8")).resolves.toBe("first\n")
				await expect(fs.readFile(path.join(cwd, "second.md"), "utf8")).resolves.toBe("second\n")
				await expect(fs.readFile(path.join(cwd, "old.md"), "utf8")).resolves.toBe("keep\n")
				expect(mockTask.ask).toHaveBeenCalledTimes(3)
			} finally {
				await fs.rm(cwd, { recursive: true, force: true })
			}
		})

		it("sends one complete result for a partial apply_patch and a rejected approval", async () => {
			const toolCallId = "patch-sequence"
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: toolCallId,
					name: "apply_patch",
					params: { patch: "patch" },
					nativeArgs: { patch: "patch" },
					partial: false,
				},
			]
			mockTask.ask.mockResolvedValue({ response: "noButtonClicked", text: "Do not delete the source" })
			const handleSpy = vi
				.spyOn(applyPatchTool, "handle")
				.mockImplementation(async (_task, _block, callbacks) => {
					callbacks.pushToolResult("Saved new.md")
					await callbacks.askApproval("tool", "Delete old.md")
					callbacks.pushToolResult("Patch stopped at old.md; 1 later file changes were skipped.")
				})

			try {
				await presentAssistantMessage(asTask(mockTask), baseSnapshot)
				const results = mockTask.userMessageContent.filter((block) => block.type === "tool_result")
				expect(results).toHaveLength(1)
				const content = results[0].content
				expect(content).toEqual(expect.stringContaining("Saved new.md"))
				expect(content).toEqual(expect.stringContaining("Do not delete the source"))
				expect(content).toEqual(expect.stringContaining("1 later file changes were skipped"))
			} finally {
				handleSpy.mockRestore()
			}
		})

		it("should record regular tool usage with actual tool name", async () => {
			const toolCallId = "tool_call_read_file_123"
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: toolCallId,
					name: "read_file",
					params: { path: "test.txt" },
					nativeArgs: { path: "test.txt" },
					partial: false,
				},
			]
			const handleSpy = vi.spyOn(readFileTool, "handle").mockResolvedValue(undefined)

			try {
				await presentAssistantMessage(asTask(mockTask), baseSnapshot)
				expect(mockTask.recordToolUsage).toHaveBeenCalledWith("read_file")
			} finally {
				handleSpy.mockRestore()
			}
		})

		it("should record MCP tool usage as 'use_mcp_tool'", async () => {
			const toolCallId = "tool_call_mcp_123"
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: toolCallId,
					name: "use_mcp_tool",
					params: {
						server_name: "test-server",
						tool_name: "test-tool",
						arguments: "{}",
					},
					nativeArgs: { server_name: "test-server", tool_name: "test-tool", arguments: {} },
					partial: false,
				},
			]

			// Mock MCP hub for use_mcp_tool
			mockTask.providerRef = {
				deref: () => ({
					getState: vi.fn().mockResolvedValue({
						mode: "code",
						customModes: [],
						experiments: { imageGeneration: false },
						disabledTools: ["use_mcp_tool"],
					}),
					getMcpHub: () => ({
						findServerNameBySanitizedName: () => "test-server",
						executeToolCall: vi.fn().mockResolvedValue({ content: [{ type: "text", text: "result" }] }),
					}),
				}),
			}

			await presentAssistantMessage(asTask(mockTask), baseSnapshot)

			expect(mockTask.recordToolUsage).toHaveBeenCalledWith("use_mcp_tool")
		})
	})

	describe("Validation requirements", () => {
		it("normalizes disabledTools aliases before validateToolUse", async () => {
			const toolCallId = "tool_call_validation_alias_123"
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: toolCallId,
					name: "some_unknown_tool",
					params: {},
					partial: false,
				},
			]

			mockTask.providerRef = {
				deref: () => ({
					getState: vi.fn().mockResolvedValue({
						mode: "code",
						customModes: [],
						experiments: { imageGeneration: false },
						// Poisoned: a live read would build requirements for
						// read_file instead of the snapshot's search_and_replace.
						disabledTools: ["read_file"],
					}),
				}),
			}

			await presentAssistantMessage(asTask(mockTask), { ...baseSnapshot, disabledTools: ["search_and_replace"] })

			const validateToolUseMock = vi.mocked(validateToolUse)
			expect(validateToolUseMock).toHaveBeenCalled()
			const toolRequirements = validateToolUseMock.mock.calls[0][3]
			expect(toolRequirements).toMatchObject({
				search_and_replace: false,
				edit: false,
			})
		})

		it.each([undefined, 42])("forwards the finish-subtask completion identity %s", async (completionAskTs) => {
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: "handoff-approval",
					name: "attempt_completion",
					params: { result: "Done" },
					nativeArgs: { result: "Done" },
					partial: false,
				},
			]
			const { attemptCompletionTool } = await import("../../tools/AttemptCompletionTool")
			vi.mocked(attemptCompletionTool.handle).mockImplementationOnce(async (_task, _block, callbacks) => {
				await (callbacks as AttemptCompletionCallbacks).askFinishSubTaskApproval(completionAskTs)
			})

			await presentAssistantMessage(asTask(mockTask), baseSnapshot)

			expect(mockTask.ask).toHaveBeenCalledWith(
				"tool",
				JSON.stringify({ tool: "finishTask" }),
				false,
				undefined,
				false,
				completionAskTs === undefined ? undefined : { handoffCompletionAskTs: completionAskTs },
			)
		})

		it("ignores a disabled attempt_completion entry and executes the completion normally", async () => {
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: "tool_call_protocol_123",
					name: "attempt_completion",
					params: {},
					nativeArgs: {},
					partial: false,
				},
			]

			mockTask.providerRef = {
				deref: () => ({
					getState: vi.fn().mockResolvedValue({
						mode: "code",
						customModes: [],
						experiments: { imageGeneration: false },
						// Poisoned: empty live list would leave requirements empty.
						disabledTools: [],
					}),
				}),
			}

			// Mirror validateToolUse's requirements gate — an entry mapped to
			// false rejects with the real validator's not-allowed message (pinned
			// by validateToolUse.spec) — so a snapshot entry that leaked past the
			// protocol partition surfaces as an execution outcome, not only as a
			// differing call argument. The partition strips the protocol-tool
			// entry, so the map stays empty and the completion executes.
			vi.mocked(validateToolUse).mockImplementationOnce((toolName, mode, _customModes, toolRequirements) => {
				if (toolRequirements?.[toolName] === false) {
					throw new Error(`Tool "${toolName}" is not allowed in ${mode} mode.`)
				}
			})

			// The snapshot carries the disabled entry; the poisoned live list
			// above must never be consulted for validation.
			await presentAssistantMessage(asTask(mockTask), { ...baseSnapshot, disabledTools: ["attempt_completion"] })

			const validateToolUseMock = vi.mocked(validateToolUse)
			expect(validateToolUseMock).toHaveBeenCalled()
			const toolRequirements = validateToolUseMock.mock.calls[0][3]
			// Absent, not merely un-false: the validator is never told the
			// completion tool was disabled.
			expect(toolRequirements).not.toHaveProperty("attempt_completion")

			const errorToolResults = mockTask.userMessageContent.filter((block: unknown) => {
				const b = block as { type?: string; is_error?: boolean }
				return b.type === "tool_result" && b.is_error
			})
			expect(errorToolResults).toHaveLength(0)
			expect(mockTask.consecutiveMistakeCount).toBe(0)

			const { attemptCompletionTool } = await import("../../tools/AttemptCompletionTool")
			expect(attemptCompletionTool.handle).toHaveBeenCalledWith(
				mockTask,
				expect.objectContaining({
					type: "tool_use",
					id: "tool_call_protocol_123",
					name: "attempt_completion",
					partial: false,
				}),
				expect.objectContaining({
					askApproval: expect.any(Function),
					handleError: expect.any(Function),
					pushToolResult: expect.any(Function),
					askFinishSubTaskApproval: expect.any(Function),
					toolDescription: expect.any(Function),
					toolCallId: "tool_call_protocol_123",
				}),
			)
		})

		it("treats a model-excluded attempt_completion as blocked and answers it with an error tool_result", async () => {
			// A model excludedTools entry suppresses the protocol tool in the
			// effective policy, so the execution gate must see the same
			// restriction with disabledTools unset.
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: "tool_call_protocol_excluded_123",
					name: "attempt_completion",
					params: {},
					nativeArgs: {},
					partial: false,
				},
			]

			// The snapshot carries the model exclusion; the live model read is
			// poisoned with no exclusions so a live read would empty requirements.
			mockTask.api.getModel = () => ({ id: "test-model", info: {} })

			mockTask.providerRef = {
				deref: () => ({
					getState: vi.fn().mockResolvedValue({
						mode: "code",
						customModes: [],
						experiments: { imageGeneration: false },
					}),
				}),
			}

			// Mirror the real validator's rejection for a requirement that maps
			// to false (validateToolUse.spec pins the predicate itself).
			vi.mocked(validateToolUse).mockImplementationOnce(() => {
				throw new Error('Tool "attempt_completion" is not allowed in code mode.')
			})

			await presentAssistantMessage(asTask(mockTask), {
				...baseSnapshot,
				modelInfo: {
					contextWindow: 200000,
					supportsPromptCache: false,
					excludedTools: ["attempt_completion"],
				},
			})

			const validateToolUseMock = vi.mocked(validateToolUse)
			expect(validateToolUseMock).toHaveBeenCalled()
			const toolRequirements = validateToolUseMock.mock.calls[0][3]
			expect(toolRequirements).toMatchObject({ attempt_completion: false })

			const errorToolResults = mockTask.userMessageContent.filter((block: unknown) => {
				const b = block as { type?: string; is_error?: boolean }
				return b.type === "tool_result" && b.is_error
			})
			expect(errorToolResults).toHaveLength(1)
			expect(mockTask.consecutiveMistakeCount).toBe(1)

			// The completion handler must not run for the rejected call.
			const { attemptCompletionTool } = await import("../../tools/AttemptCompletionTool")
			expect(attemptCompletionTool.handle).not.toHaveBeenCalled()

			// Absent model metadata must not derail the requirements build: the
			// protocol-tool leg simply sees no exclusions, and the call validates
			// normally instead of erroring out.
			mockTask.api.getModel = () => undefined
			mockTask.currentStreamingContentIndex = 0
			mockTask.userMessageContent = []
			mockTask.consecutiveMistakeCount = 0
			mockTask.didAlreadyUseTool = false
			mockTask.didCompleteReadingStream = false

			await presentAssistantMessage(asTask(mockTask), baseSnapshot)

			expect(validateToolUseMock).toHaveBeenCalledTimes(2)
			expect(validateToolUseMock.mock.calls[1][3]).toEqual({})
			expect(mockTask.consecutiveMistakeCount).toBe(0)
			const phase2Errors = mockTask.userMessageContent.filter((block: { type?: string; is_error?: boolean }) => {
				return block.type === "tool_result" && block.is_error
			})
			expect(phase2Errors).toHaveLength(0)
		})

		it("still marks ordinary tools (ask_followup_question) as blocked", async () => {
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: "tool_call_ordinary_123",
					name: "ask_followup_question",
					params: { question: "Which option?" },
					nativeArgs: { question: "Which option?" },
					partial: false,
				},
			]

			mockTask.providerRef = {
				deref: () => ({
					getState: vi.fn().mockResolvedValue({
						mode: "code",
						customModes: [],
						experiments: { imageGeneration: false },
						// Poisoned: a live read would build requirements for
						// read_file instead of the snapshot's ask_followup_question.
						disabledTools: ["read_file"],
					}),
				}),
			}

			await presentAssistantMessage(asTask(mockTask), {
				...baseSnapshot,
				disabledTools: ["ask_followup_question"],
			})

			const validateToolUseMock = vi.mocked(validateToolUse)
			expect(validateToolUseMock).toHaveBeenCalled()
			const toolRequirements = validateToolUseMock.mock.calls[0][3]
			expect(toolRequirements).toMatchObject({
				ask_followup_question: false,
			})
		})

		it("does not newly reject an advertised tool when the live settings disable it after the prompt was built", async () => {
			// The prompt was built from the passed snapshot, which advertises
			// attempt_completion; the provider double carries a settings edit that
			// landed after that capture. Validation must never consult the live
			// list, so the tool stays executable: a live-read re-entry would build
			// "attempt_completion: false" requirements and the mirrored gate below
			// would reject instead of dispatching.
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: "tool_call_snapshot_disable_123",
					name: "attempt_completion",
					params: { result: "done" },
					nativeArgs: { result: "done" },
					partial: false,
				},
			]

			mockTask.providerRef = {
				deref: () => ({
					getState: vi.fn().mockResolvedValue({
						mode: "code",
						customModes: [],
						experiments: { imageGeneration: false },
						// Disagrees with the snapshot: attempt_completion was
						// disabled only after the prompt was built.
						disabledTools: ["attempt_completion"],
					}),
				}),
			}

			// Mirror validateToolUse's requirements gate — an entry mapped to
			// false rejects with the real validator's not-allowed message (pinned
			// by validateToolUse.spec) — so a live read surfaces as an execution
			// outcome, not only as a differing call argument.
			vi.mocked(validateToolUse).mockImplementationOnce((toolName, mode, _customModes, toolRequirements) => {
				if (toolRequirements?.[toolName] === false) {
					throw new Error(`Tool "${toolName}" is not allowed in ${mode} mode.`)
				}
			})

			await presentAssistantMessage(asTask(mockTask), baseSnapshot)

			const validateToolUseMock = vi.mocked(validateToolUse)
			expect(validateToolUseMock).toHaveBeenCalled()
			// Empty requirements: built from the snapshot's empty disabledTools,
			// not from the mutated live list.
			expect(validateToolUseMock.mock.calls[0][3]).toEqual({})
			expect(mockTask.recordToolUsage).toHaveBeenCalledWith("attempt_completion")
			const { attemptCompletionTool } = await import("../../tools/AttemptCompletionTool")
			expect(attemptCompletionTool.handle).toHaveBeenCalledOnce()
			const errorToolResults = mockTask.userMessageContent.filter((block: unknown) => {
				const b = block as { type?: string; is_error?: boolean }
				return b.type === "tool_result" && b.is_error
			})
			expect(errorToolResults).toHaveLength(0)
		})

		it("still rejects a tool the prompt omitted when the live settings re-enable it after the prompt was built", async () => {
			// The snapshot's disabledTools kept read_file out of the prompt. The
			// provider double reflects a settings edit that re-enables the tool
			// after that capture; validation must stay on the frozen policy and
			// reject the call instead of executing the un-advertised tool.
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: "tool_call_snapshot_reenable_123",
					name: "read_file",
					params: { path: "test.txt" },
					nativeArgs: { path: "test.txt" },
					partial: false,
				},
			]

			mockTask.providerRef = {
				deref: () => ({
					getState: vi.fn().mockResolvedValue({
						mode: "code",
						customModes: [],
						experiments: { imageGeneration: false },
						// Disagrees with the snapshot: the disabling entry was
						// removed only after the prompt was built.
						disabledTools: [],
					}),
				}),
			}

			// Mirror validateToolUse's requirements gate (as above) so the
			// snapshot-fed rejection is observable end to end.
			vi.mocked(validateToolUse).mockImplementationOnce((toolName, mode, _customModes, toolRequirements) => {
				if (toolRequirements?.[toolName] === false) {
					throw new Error(`Tool "${toolName}" is not allowed in ${mode} mode.`)
				}
			})

			await presentAssistantMessage(asTask(mockTask), { ...baseSnapshot, disabledTools: ["read_file"] })

			const validateToolUseMock = vi.mocked(validateToolUse)
			expect(validateToolUseMock).toHaveBeenCalled()
			// Strictly the snapshot's restriction; an emptied live list would
			// have produced {} here.
			expect(validateToolUseMock.mock.calls[0][3]).toEqual({ read_file: false })

			const errorToolResults = mockTask.userMessageContent.filter((block: unknown) => {
				const b = block as { type?: string; is_error?: boolean }
				return b.type === "tool_result" && b.is_error
			})
			expect(errorToolResults).toHaveLength(1)
			// Rejected at validation: the tool itself never ran.
			expect(mockTask.recordToolUsage).not.toHaveBeenCalled()
			expect(mockTask.consecutiveMistakeCount).toBe(1)
		})

		it("validates against the snapshot's modelInfo.includedTools when the live model metadata disagrees", async () => {
			// The presenter derives the validator's includedTools argument from
			// policySnapshot.modelInfo, alias-resolving each entry. A live read of
			// the model metadata would pick up the poisoned getModel() double below
			// and forward a different list; the mirrored includedTools gate makes
			// that difference observable as an execution outcome, not only as a
			// differing call argument.
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: "tool_call_snapshot_included_123",
					name: "attempt_completion",
					params: {},
					nativeArgs: {},
					partial: false,
				},
			]

			// Poisoned: the live model metadata's inclusion list omits the tool the
			// snapshot advertises, so a live read would forward ["apply_patch"].
			mockTask.api.getModel = () => ({ id: "test-model", info: { includedTools: ["apply_patch"] } })

			// Mirror the file's validateToolUse-gate idiom: a provided includedTools
			// list that does not contain the tool rejects with the real validator's
			// not-allowed message, turning a diverging list into an execution outcome.
			vi.mocked(validateToolUse).mockImplementationOnce(
				(toolName, mode, _customModes, _requirements, _params, _experiments, includedTools) => {
					if (includedTools && !includedTools.includes(toolName)) {
						throw new Error(`Tool "${toolName}" is not allowed in ${mode} mode.`)
					}
				},
			)

			await presentAssistantMessage(asTask(mockTask), {
				...baseSnapshot,
				modelInfo: {
					contextWindow: 200000,
					supportsPromptCache: false,
					includedTools: ["search_and_replace", "attempt_completion"],
				},
			})

			const validateToolUseMock = vi.mocked(validateToolUse)
			expect(validateToolUseMock).toHaveBeenCalled()
			// Snapshot-derived and alias-resolved: "search_and_replace" arrived as
			// its canonical "edit", and the live metadata's list never entered the
			// call (a live read would give ["apply_patch"] here).
			expect(validateToolUseMock.mock.calls[0][6]).toEqual(["edit", "attempt_completion"])

			// Execution followed the snapshot's list: the tool validated, was
			// recorded, and dispatched instead of drawing a rejection tool_result.
			expect(mockTask.recordToolUsage).toHaveBeenCalledWith("attempt_completion")
			const { attemptCompletionTool } = await import("../../tools/AttemptCompletionTool")
			expect(attemptCompletionTool.handle).toHaveBeenCalledOnce()
			const allowedErrors = mockTask.userMessageContent.filter((block: unknown) => {
				const b = block as { type?: string; is_error?: boolean }
				return b.type === "tool_result" && b.is_error
			})
			expect(allowedErrors).toHaveLength(0)
		})

		it("fails fast with a missing-snapshot error instead of re-reading live settings", async () => {
			// The required chain parameter makes an omitted snapshot a compile
			// error; this widened function type reproduces a caller that supplies
			// none at runtime anyway. The `as` below is the minimal typed widening
			// — no untyped escape, no double assertion — needed to pass undefined
			// where the required parameter type forbids it.
			const presentWithoutSnapshot = presentAssistantMessage as (
				cline: Parameters<typeof presentAssistantMessage>[0],
				policySnapshot?: RequestPolicySnapshot,
			) => ReturnType<typeof presentAssistantMessage>

			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: "tool_call_no_snapshot_123",
					name: "read_file",
					params: { path: "test.txt" },
					partial: false,
				},
			]

			const getState = vi.fn().mockResolvedValue({
				mode: "code",
				customModes: [],
				experiments: { imageGeneration: false },
				disabledTools: [],
			})
			mockTask.providerRef = { deref: () => ({ getState }) }

			let rejection: unknown
			await presentWithoutSnapshot(asTask(mockTask), undefined).catch((error: unknown) => {
				rejection = error
			})

			// The fire-and-forget wrapper suppresses only rejections whose
			// message ends in "aborted"; the guard's message deliberately does
			// not, so the wrapper surfaces this as a real failure rather than
			// silently treating the run as aborted.
			if (!(rejection instanceof Error)) {
				throw new Error(`expected a thrown Error, got ${String(rejection)}`)
			}
			expect(rejection.message).toMatch(/missing request policy snapshot/)
			expect(rejection.message.endsWith("aborted")).toBe(false)
			// No fallback re-read: the live settings source is never consulted.
			expect(getState).not.toHaveBeenCalled()
		})
	})

	describe("Partial blocks", () => {
		it("does not record usage for a partial tool block", async () => {
			mockTask.assistantMessageContent = [
				{
					type: "tool_use",
					id: "tool_call_partial_123",
					name: "unknown_tool",
					params: { value: "test" },
					partial: true, // Still streaming
				},
			]

			await presentAssistantMessage(asTask(mockTask), baseSnapshot)

			// Should not record usage for partial blocks
			expect(mockTask.recordToolUsage).not.toHaveBeenCalled()
		})
	})
})
