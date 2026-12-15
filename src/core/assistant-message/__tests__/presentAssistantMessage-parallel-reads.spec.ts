import { describe, it, expect, beforeEach, vi } from "vitest"
import type { Anthropic } from "@anthropic-ai/sdk"

import { DispatchState } from "../../task/dispatchState"
import type { Task } from "../../task/Task"
import type { ToolUse } from "../../../shared/tools"
import type { ToolCallbacks } from "../../tools/BaseTool"
import type { RequestPolicySnapshot } from "../../prompts/tools/effective-tool-policy"
import { presentAssistantMessage } from "../presentAssistantMessage"

const { mockReadFileHandle, mockSearchFilesHandle, mockWriteToFileHandle, mockRunSubagentsHandle } = vi.hoisted(() => ({
	mockReadFileHandle: vi.fn(),
	mockSearchFilesHandle: vi.fn(),
	mockWriteToFileHandle: vi.fn(),
	mockRunSubagentsHandle: vi.fn(),
}))

vi.mock("../../task/Task")
vi.mock("../../tools/validateToolUse", () => ({
	validateToolUse: vi.fn(),
	isValidToolName: vi.fn(() => true),
}))
vi.mock("../../tools/ReadFileTool", () => ({
	readFileTool: {
		handle: mockReadFileHandle,
		getReadFileToolDescription: vi.fn(() => "[read_file]"),
	},
}))
vi.mock("../../tools/SearchFilesTool", () => ({
	searchFilesTool: {
		handle: mockSearchFilesHandle,
	},
}))
vi.mock("../../tools/WriteToFileTool", () => ({
	writeToFileTool: {
		handle: mockWriteToFileHandle,
	},
}))
vi.mock("../../tools/RunSubagentsTool", () => ({
	runSubagentsTool: {
		handle: mockRunSubagentsHandle,
	},
}))
vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureToolUsage: vi.fn(),
			captureConsecutiveMistakeError: vi.fn(),
		},
	},
}))

const snapshot: RequestPolicySnapshot = { disabledTools: [], customModes: [] }

type MockTaskShape = {
	taskId: string
	instanceId: string
	abort: boolean
	dispatchState: DispatchState
	pendingWork: null
	currentStreamingContentIndex: number
	currentStreamingDidCheckpoint: boolean
	assistantMessageContent: Array<
		ToolUse<"read_file"> | ToolUse<"search_files"> | ToolUse<"write_to_file"> | ToolUse<"run_subagents">
	>
	userMessageContent: Anthropic.ContentBlockParam[]
	didCompleteReadingStream: boolean
	didRejectTool: boolean
	didAlreadyUseTool: boolean
	userMessageContentReady: boolean
	activeToolContexts: Map<string, unknown>
	consecutiveMistakeCount: number
	clineMessages: unknown[]
	getTaskMode: () => Promise<string>
	api: { getModel: () => { id: string; info: Record<string, unknown> } }
	recordToolUsage: ReturnType<typeof vi.fn>
	recordToolError: ReturnType<typeof vi.fn>
	toolRepetitionDetector: { check: ReturnType<typeof vi.fn> }
	checkpointSave: ReturnType<typeof vi.fn>
	say: ReturnType<typeof vi.fn>
	ask: ReturnType<typeof vi.fn>
	pushToolResultToUserContent: ReturnType<typeof vi.fn>
}

describe("presentAssistantMessage parallel read-only batching", () => {
	let mockTask: MockTaskShape

	beforeEach(() => {
		mockReadFileHandle.mockReset()
		mockSearchFilesHandle.mockReset()
		mockWriteToFileHandle.mockReset()
		mockRunSubagentsHandle.mockReset()

		mockTask = {
			taskId: "parallel-task",
			instanceId: "inst-1",
			abort: false,
			dispatchState: DispatchState.IDLE,
			pendingWork: null,
			currentStreamingContentIndex: 0,
			currentStreamingDidCheckpoint: false,
			assistantMessageContent: [],
			userMessageContent: [],
			didCompleteReadingStream: true,
			didRejectTool: false,
			didAlreadyUseTool: false,
			userMessageContentReady: false,
			activeToolContexts: new Map(),
			consecutiveMistakeCount: 0,
			clineMessages: [],
			getTaskMode: vi.fn().mockResolvedValue("code"),
			api: { getModel: () => ({ id: "test-model", info: {} }) },
			recordToolUsage: vi.fn(),
			recordToolError: vi.fn(),
			toolRepetitionDetector: {
				check: vi.fn().mockReturnValue({ action: "allow" }),
			},
			checkpointSave: vi.fn().mockResolvedValue(undefined),
			say: vi.fn().mockResolvedValue(undefined),
			ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked" }),
			pushToolResultToUserContent: vi.fn((toolResult: Anthropic.ToolResultBlockParam) => {
				mockTask.userMessageContent.push(toolResult)
				return true
			}),
		}
	})

	it("runs contiguous completed read-only tool calls concurrently and preserves tool_result order", async () => {
		let releaseFirst!: () => void
		const firstPending = new Promise<void>((resolve) => {
			releaseFirst = resolve
		})
		const events: string[] = []

		mockReadFileHandle.mockImplementation(async (_task: Task, _block: ToolUse, callbacks: ToolCallbacks) => {
			events.push("read:start")
			await firstPending
			callbacks.pushToolResult("file-content")
			events.push("read:end")
		})

		mockSearchFilesHandle.mockImplementation(async (_task: Task, _block: ToolUse, callbacks: ToolCallbacks) => {
			events.push("search:start")
			// Runs and finishes even before the first read_file resolves.
			callbacks.pushToolResult("search-matches")
			events.push("search:end")
			releaseFirst()
		})

		mockTask.assistantMessageContent = [
			{
				type: "tool_use",
				id: "call_1",
				name: "read_file",
				params: {},
				nativeArgs: { path: "a.ts" },
				partial: false,
			},
			{
				type: "tool_use",
				id: "call_2",
				name: "search_files",
				params: {},
				nativeArgs: { path: "src", regex: "foo" },
				partial: false,
			},
		]

		await presentAssistantMessage(mockTask as unknown as Task, snapshot)

		expect(events).toEqual(["read:start", "search:start", "search:end", "read:end"])
		expect(mockTask.userMessageContent).toEqual([
			{ type: "tool_result", tool_use_id: "call_1", content: "file-content" },
			{ type: "tool_result", tool_use_id: "call_2", content: "search-matches" },
		])
		expect(mockTask.currentStreamingContentIndex).toBe(2)
		expect(mockTask.userMessageContentReady).toBe(true)
	})

	it("skips checkpointSave for read_only subagents and deduplicates prewarmed checkpoints across streaming", async () => {
		mockRunSubagentsHandle.mockImplementation(async (_task: Task, _block: ToolUse, callbacks: ToolCallbacks) => {
			callbacks.pushToolResult("subagents done")
		})

		mockTask.assistantMessageContent = [
			{
				type: "tool_use",
				id: "call_sa",
				name: "run_subagents",
				params: {},
				nativeArgs: { tasks: [{ role: "Reader", prompt: "Inspect", access: "read_only" }] },
				partial: false,
			},
		]

		await presentAssistantMessage(mockTask as unknown as Task, snapshot)
		expect(mockTask.checkpointSave).not.toHaveBeenCalled()

		let releaseCheckpoint!: () => void
		mockTask.checkpointSave.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					releaseCheckpoint = resolve
				}),
		)

		let writeCalledWhileCheckpointPending = false
		mockWriteToFileHandle.mockImplementation(async (_task: Task, block: ToolUse, callbacks: ToolCallbacks) => {
			if (block.partial) {
				writeCalledWhileCheckpointPending = true
				return
			}
			callbacks.pushToolResult("written")
		})

		mockTask.currentStreamingContentIndex = 0
		mockTask.didCompleteReadingStream = false
		mockTask.assistantMessageContent = [
			{
				type: "tool_use",
				id: "call_write",
				name: "write_to_file",
				params: { path: "out.ts", content: "a" },
				nativeArgs: { path: "out.ts", content: "a" },
				partial: true,
			},
		]

		await presentAssistantMessage(mockTask as unknown as Task, snapshot)
		expect(writeCalledWhileCheckpointPending).toBe(true)
		expect(mockTask.checkpointSave).toHaveBeenCalledTimes(1)

		mockTask.didCompleteReadingStream = true
		mockTask.assistantMessageContent = [
			{
				type: "tool_use",
				id: "call_write",
				name: "write_to_file",
				params: { path: "out.ts", content: "ab" },
				nativeArgs: { path: "out.ts", content: "ab" },
				partial: false,
			},
		]

		const finishPromise = presentAssistantMessage(mockTask as unknown as Task, snapshot)
		releaseCheckpoint()
		await finishPromise

		expect(mockTask.checkpointSave).toHaveBeenCalledTimes(1)
		expect(mockTask.currentStreamingDidCheckpoint).toBe(true)
	})
})
