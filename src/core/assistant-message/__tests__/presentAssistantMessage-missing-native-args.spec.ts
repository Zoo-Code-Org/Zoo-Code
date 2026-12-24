// node src/node_modules/vitest/vitest.mjs run core/assistant-message/__tests__/presentAssistantMessage-missing-native-args.spec.ts

import { DispatchState } from "../../task/dispatchState"
import { beforeEach, describe, expect, it, vi, type MockedFunction } from "vitest"

import type { RequestPolicySnapshot } from "../../prompts/tools/effective-tool-policy"
import { isValidToolName } from "../../tools/validateToolUse"
import { presentAssistantMessage } from "../presentAssistantMessage"

const mockGetRetainedStreamError = vi.hoisted(() => vi.fn())
const mockTeardown = vi.hoisted(() => vi.fn())
const mockClearTaskState = vi.hoisted(() => vi.fn())
const mockHandle = vi.hoisted(() => vi.fn())

vi.mock("../../task/Task")
vi.mock("../../tools/validateToolUse", () => ({
	validateToolUse: vi.fn(),
	isValidToolName: vi.fn(() => true),
}))
vi.mock("../../tools/WriteToFileTool", () => ({
	writeToFileTool: {
		getRetainedStreamError: mockGetRetainedStreamError,
		teardownAfterInvalidToolCall: mockTeardown,
		clearTaskState: mockClearTaskState,
		handle: mockHandle,
	},
}))
vi.mock("../../tools/NewTaskTool", () => ({
	newTaskTool: { handle: vi.fn() },
}))
vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureToolUsage: vi.fn(),
			captureConsecutiveMistakeError: vi.fn(),
		},
	},
}))

// The guard only needs these members; the single double assertion below names the
// shape it provides, the way the other presentAssistantMessage specs do it.
interface GuardTask {
	taskId: string
	instanceId: string
	abort: boolean
	dispatchState: DispatchState
	pendingWork: unknown
	currentStreamingContentIndex: number
	assistantMessageContent: unknown[]
	userMessageContent: unknown[]
	didCompleteReadingStream: boolean
	didRejectTool: boolean
	didAlreadyUseTool: boolean
	activeToolContexts: Map<string, unknown>
	consecutiveMistakeCount: number
	clineMessages: unknown[]
	getTaskMode: MockedFunction<() => Promise<string>>
	api: { getModel: () => { id: string; info: unknown } }
	recordToolUsage: MockedFunction<(...args: unknown[]) => void>
	recordToolError: MockedFunction<(...args: unknown[]) => void>
	toolRepetitionDetector: { check: MockedFunction<() => { action: string }> }
	providerRef: { deref: () => { getState: MockedFunction<() => Promise<unknown>> } }
	say: MockedFunction<(...args: unknown[]) => Promise<void>>
	ask: MockedFunction<(...args: unknown[]) => Promise<unknown>>
	finalizePartialToolAsk: MockedFunction<() => Promise<void>>
	pushToolResultToUserContent: MockedFunction<(block: { type: string; tool_use_id: string }) => boolean>
}

const baseSnapshot: RequestPolicySnapshot = {
	disabledTools: [],
	customModes: [],
}

interface ToolResultBlock {
	type: string
	tool_use_id: string
	content: string
	is_error?: boolean
}

function toolResultsOf(userMessageContent: unknown[]): ToolResultBlock[] {
	return userMessageContent.filter(
		(block): block is ToolResultBlock =>
			typeof block === "object" && block !== null && (block as { type?: unknown }).type === "tool_result",
	)
}

describe("presentAssistantMessage - missing nativeArgs guard", () => {
	let order: string[]
	let task: GuardTask

	beforeEach(() => {
		order = []
		mockGetRetainedStreamError.mockReset().mockReturnValue(undefined)
		mockTeardown.mockReset().mockResolvedValue(undefined)
		mockClearTaskState.mockReset()
		mockHandle.mockReset().mockResolvedValue(undefined)
		vi.mocked(isValidToolName).mockReturnValue(true)

		task = {
			taskId: "guard-task",
			instanceId: "inst-1",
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
			api: { getModel: () => ({ id: "test-model", info: {} }) },
			recordToolUsage: vi.fn(),
			recordToolError: vi.fn(),
			toolRepetitionDetector: { check: vi.fn().mockReturnValue({ action: "allow" }) },
			providerRef: { deref: () => ({ getState: vi.fn().mockResolvedValue({ mode: "code" }) }) },
			say: vi.fn().mockResolvedValue(undefined),
			ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked" }),
			finalizePartialToolAsk: vi.fn().mockImplementation(async () => {
				order.push("finalize")
			}),
			pushToolResultToUserContent: vi.fn().mockImplementation((block) => {
				task.userMessageContent.push(block)
				order.push("result")
				return true
			}),
		}
	})

	function toolUseBlock(name: string, partial: boolean, nativeArgs?: unknown): void {
		task.assistantMessageContent = [
			{
				type: "tool_use",
				id: "call_1",
				name,
				params: {},
				partial,
				nativeArgs,
			},
		]
	}

	it("tears the write down after one tool_result, then finalizes the ask", async () => {
		const streamError = new Error("EACCES: read-only path")
		mockGetRetainedStreamError.mockReturnValue(streamError)
		mockTeardown.mockImplementation(async () => {
			order.push("teardown")
		})
		toolUseBlock("write_to_file", false)

		await presentAssistantMessage(task as unknown as Parameters<typeof presentAssistantMessage>[0], baseSnapshot)

		const results = toolResultsOf(task.userMessageContent)
		expect(results).toHaveLength(1)
		expect(results[0].is_error).toBe(true)
		// The retained filesystem error is what the user can act on, and the guard note
		// stays with it so the invalid call is still visible.
		expect(results[0].content).toContain("EACCES: read-only path")
		expect(results[0].content).toContain("missing nativeArgs")
		// One teardown, in order, and the old direct state release is gone.
		expect(mockTeardown).toHaveBeenCalledTimes(1)
		expect(order).toEqual(["result", "teardown", "finalize"])
		expect(mockClearTaskState).not.toHaveBeenCalled()
		expect(task.finalizePartialToolAsk).toHaveBeenCalledTimes(1)
		expect(mockHandle).not.toHaveBeenCalled()
	})

	it("reports the tool_result without the write teardown for another known tool", async () => {
		toolUseBlock("read_file", false)

		await presentAssistantMessage(task as unknown as Parameters<typeof presentAssistantMessage>[0], baseSnapshot)

		const results = toolResultsOf(task.userMessageContent)
		expect(results).toHaveLength(1)
		expect(results[0].content).toContain("missing nativeArgs")
		expect(mockTeardown).not.toHaveBeenCalled()
		expect(mockGetRetainedStreamError).not.toHaveBeenCalled()
		expect(task.finalizePartialToolAsk).not.toHaveBeenCalled()
	})

	it("leaves a partial block to the streaming path", async () => {
		toolUseBlock("write_to_file", true)

		await presentAssistantMessage(task as unknown as Parameters<typeof presentAssistantMessage>[0], baseSnapshot)

		expect(order).not.toContain("teardown")
		expect(mockTeardown).not.toHaveBeenCalled()
		const results = toolResultsOf(task.userMessageContent)
		expect(results.some((block) => block.content.includes("missing nativeArgs"))).toBe(false)
	})

	it("finalizes the ask when the teardown itself fails", async () => {
		mockTeardown.mockRejectedValue(new Error("revert threw"))
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		toolUseBlock("write_to_file", false)

		await presentAssistantMessage(task as unknown as Parameters<typeof presentAssistantMessage>[0], baseSnapshot)

		expect(order).toEqual(["result", "finalize"])
		expect(task.finalizePartialToolAsk).toHaveBeenCalledTimes(1)
		expect(errorSpy).toHaveBeenCalledWith("write_to_file teardown failed after an invalid call:", expect.any(Error))
		expect(errorSpy).not.toHaveBeenCalledWith("Error finalizing write_to_file partial ask:", expect.any(Error))
	})
})
