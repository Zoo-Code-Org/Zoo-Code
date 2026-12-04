// npx vitest run core/assistant-message/__tests__/presentAssistantMessage-deny-feedback.spec.ts

import { DispatchState } from "../../task/dispatchState"
import type { Anthropic } from "@anthropic-ai/sdk"
import { describe, it, expect, beforeEach, vi } from "vitest"
import { presentAssistantMessage } from "../presentAssistantMessage"
import { validateToolUse } from "../../tools/validateToolUse"
import type { RequestPolicySnapshot } from "../../prompts/tools/effective-tool-policy"
import type { Task } from "../../task/Task"
import type { FileContextTracker } from "../../context-tracking/FileContextTracker"

// The presenter validates against this frozen request snapshot; the mocked
// validateToolUse never reads policy fields.
const baseSnapshot: RequestPolicySnapshot = {
	disabledTools: [],
	customModes: [],
}

vi.mock("../../task/Task")
vi.mock("../../tools/validateToolUse", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../tools/validateToolUse")>()
	return {
		...actual,
		validateToolUse: vi.fn(),
	}
})

vi.mock("@roo-code/core", () => ({
	customToolRegistry: {
		has: vi.fn(() => false),
		get: vi.fn(),
	},
}))

vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureToolUsage: vi.fn(),
			captureConsecutiveMistakeError: vi.fn(),
			captureException: vi.fn(),
			captureEvent: vi.fn(),
		},
	},
}))

// The tool handlers only run the approval step so the test isolates the deny
// feedback flow of presentAssistantMessage itself.
const { executeCommandHandle, useMcpToolHandle } = vi.hoisted(() => ({
	executeCommandHandle: vi.fn(),
	useMcpToolHandle: vi.fn(),
}))

vi.mock("../../tools/ExecuteCommandTool", () => ({
	executeCommandTool: { handle: executeCommandHandle },
}))

vi.mock("../../tools/UseMcpToolTool", () => ({
	useMcpToolTool: { handle: useMcpToolHandle },
}))

// Command resolution is pinned so the real parseMentions expansion runs.
vi.mock("../../../services/command/commands", () => ({
	getCommand: vi.fn(async (_cwd: string, name: string) =>
		name === "handoff"
			? {
					name: "handoff",
					content: "HANDOFF-COMMAND-BODY",
					source: "project" as const,
					filePath: "/test/.zoo/commands/handoff.md",
				}
			: undefined,
	),
}))

interface MockTask {
	taskId: string
	instanceId: string
	abort: boolean
	dispatchState: DispatchState
	pendingWork: null
	currentStreamingContentIndex: number
	assistantMessageContent: unknown[]
	userMessageContent: Anthropic.ToolResultBlockParam[]
	didCompleteReadingStream: boolean
	didRejectTool: boolean
	didAlreadyUseTool: boolean
	activeToolContexts: Map<string, unknown>
	consecutiveMistakeCount: number
	clineMessages: unknown[]
	cwd: string
	fileContextTracker: FileContextTracker
	rooIgnoreController: undefined
	api: { getModel: () => { id: string; info: Record<string, unknown> } }
	apiConfiguration: { apiProvider: string }
	recordToolUsage: ReturnType<typeof vi.fn>
	recordToolError: ReturnType<typeof vi.fn>
	toolRepetitionDetector: { check: ReturnType<typeof vi.fn> }
	providerRef: {
		deref: () => {
			getState: ReturnType<typeof vi.fn>
			getMcpHub: () => undefined
		}
	}
	say: ReturnType<typeof vi.fn>
	ask: ReturnType<typeof vi.fn>
	pushToolResultToUserContent: ReturnType<typeof vi.fn>
	getTaskMode: ReturnType<typeof vi.fn>
}

function buildMockTask(): MockTask {
	const mockTask: MockTask = {
		taskId: "test-task-id",
		instanceId: "test-instance",
		abort: false,
		dispatchState: DispatchState.IDLE,
		pendingWork: null,
		currentStreamingContentIndex: 0,
		assistantMessageContent: [],
		userMessageContent: [],
		didCompleteReadingStream: true,
		didRejectTool: false,
		didAlreadyUseTool: false,
		activeToolContexts: new Map(),
		consecutiveMistakeCount: 0,
		clineMessages: [],
		cwd: "/test",
		fileContextTracker: {} as FileContextTracker,
		rooIgnoreController: undefined,
		api: {
			getModel: () => ({ id: "test-model", info: {} }),
		},
		apiConfiguration: { apiProvider: "test" },
		recordToolUsage: vi.fn(),
		recordToolError: vi.fn(),
		toolRepetitionDetector: {
			check: vi.fn().mockReturnValue({ allowExecution: true }),
		},
		providerRef: {
			deref: () => ({
				getState: vi.fn().mockResolvedValue({
					mode: "code",
					customModes: [],
				}),
				getMcpHub: vi.fn(() => undefined),
			}),
		},
		say: vi.fn().mockResolvedValue(undefined),
		ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked" }),
		pushToolResultToUserContent: vi.fn(),
		getTaskMode: vi.fn().mockResolvedValue("code"),
	}

	// Mirror the real Task: collect tool results into userMessageContent, one per
	// tool_use_id, so assertions can inspect the exact payloads the model receives.
	mockTask.pushToolResultToUserContent = vi.fn().mockImplementation((toolResult: Anthropic.ToolResultBlockParam) => {
		const existingResult = mockTask.userMessageContent.find(
			(block) => block.type === "tool_result" && block.tool_use_id === toolResult.tool_use_id,
		)
		if (existingResult) {
			return false
		}
		mockTask.userMessageContent.push(toolResult)
		return true
	})

	return mockTask
}

const executeCommandBlock = {
	type: "tool_use",
	id: "call_exec",
	name: "execute_command",
	params: { command: "npm test" },
	nativeArgs: { command: "npm test" },
	partial: false,
}

const mcpBlock = {
	type: "mcp_tool_use",
	id: "call_mcp",
	name: "mcp_server_do_thing",
	params: {},
	nativeArgs: {},
	partial: false,
}

// Structural double — the mock Task implements only the fields this path reads; no typed alternative exists.
const asTask = (task: MockTask): Task => task as unknown as Task

describe("presentAssistantMessage - deny feedback expansion (#1047)", () => {
	let mockTask: MockTask

	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(validateToolUse).mockImplementation(() => undefined)
		mockTask = buildMockTask()

		executeCommandHandle.mockImplementation(
			async (
				_task: unknown,
				_block: unknown,
				{ askApproval }: { askApproval: (t: string, m?: string) => Promise<boolean> },
			) => {
				await askApproval("command", "npm test")
			},
		)

		useMcpToolHandle.mockImplementation(
			async (
				_task: unknown,
				_block: unknown,
				{ askApproval }: { askApproval: (t: string, m?: string) => Promise<boolean> },
			) => {
				await askApproval("use_mcp_server", "{}")
			},
		)
	})

	it("expands a slash command in a native tool deny feedback before it reaches the model", async () => {
		mockTask.assistantMessageContent = [executeCommandBlock]
		mockTask.ask.mockResolvedValueOnce({
			response: "noButtonClicked",
			text: "/handoff\nPerform handoff to cloud model",
		})

		await presentAssistantMessage(asTask(mockTask), baseSnapshot)

		expect(mockTask.userMessageContent).toHaveLength(1)
		const content = mockTask.userMessageContent[0].content as string

		// The feedback JSON keeps its shape; the raw token is gone.
		expect(content.startsWith('{"status":"denied","feedback":"')).toBe(true)
		expect(content).not.toContain("/handoff")
		expect(content).toContain("Command 'handoff' (see below for command content)")
		expect(content).toContain("Perform handoff to cloud model")

		// The command body arrives appended after the JSON, like a message box.
		expect(content).toContain('<command name="handoff">')
		expect(content).toContain("HANDOFF-COMMAND-BODY")

		// The chat row still shows what the user typed.
		expect(mockTask.say).toHaveBeenCalledWith(
			"user_feedback",
			"/handoff\nPerform handoff to cloud model",
			undefined,
		)
	})

	it("expands a slash command in an MCP tool deny feedback too", async () => {
		mockTask.assistantMessageContent = [mcpBlock]
		mockTask.ask.mockResolvedValueOnce({ response: "noButtonClicked", text: "/handoff please" })

		await presentAssistantMessage(asTask(mockTask), baseSnapshot)

		expect(mockTask.userMessageContent).toHaveLength(1)
		const content = mockTask.userMessageContent[0].content as string
		expect(content).not.toContain("/handoff")
		expect(content).toContain("Command 'handoff' (see below for command content)")
		expect(content).toContain("HANDOFF-COMMAND-BODY")
		expect(content).toContain("please")
	})

	it("keeps an unknown command token raw in the feedback", async () => {
		mockTask.assistantMessageContent = [executeCommandBlock]
		mockTask.ask.mockResolvedValueOnce({ response: "noButtonClicked", text: "/not-a-command note" })

		await presentAssistantMessage(asTask(mockTask), baseSnapshot)

		const content = mockTask.userMessageContent[0].content as string
		expect(content).toContain("/not-a-command")
		expect(content).toContain("note")
		expect(content).not.toContain("<command name=")
	})

	it("denies without feedback unchanged", async () => {
		mockTask.assistantMessageContent = [executeCommandBlock]
		mockTask.ask.mockResolvedValueOnce({ response: "noButtonClicked" })

		await presentAssistantMessage(asTask(mockTask), baseSnapshot)

		const content = mockTask.userMessageContent[0].content as string
		expect(content).toBe('{"status":"denied","message":"The user denied this operation."}')
	})
})
