// npx vitest run src/core/assistant-message/__tests__/presentAssistantMessage-mcp-alias-roundtrip.spec.ts
//
// CR thread 4747545564: one test that runs from tool advertisement to
// McpHub.callTool, for one accepted and one refused call, on both stream
// paths (the complete tool_call chunk and the streamed start/args/finalize
// lifecycle). The hub double serves the advertisement (getServers +
// getToolAliasScopeId) and the execution (findServerNameBySanitizedName +
// getAllServers + callTool), so the pair the build recorded is the pair the
// dispatch hands the server.

import { DispatchState, type PendingWork } from "../../task/dispatchState"
import type { Anthropic } from "@anthropic-ai/sdk"
import { describe, it, expect, beforeEach, vi } from "vitest"
import { presentAssistantMessage } from "../presentAssistantMessage"
import type { Task } from "../../task/Task"
import type { RequestPolicySnapshot } from "../../prompts/tools/effective-tool-policy"
import type { McpHub } from "../../../services/mcp/McpHub"
import type { McpServer } from "@roo-code/types"
import { NativeToolCallParser } from "../NativeToolCallParser"
import { buildMcpToolName } from "../../../utils/mcp-name"
import { clearMcpToolAliases, createMcpToolAliasScope, recordMcpToolAlias } from "../../../utils/mcp-name-ledger"
import { getMcpServerTools } from "../../../core/prompts/tools/native-tools/mcp_server"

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
			captureEvent: vi.fn(),
		},
	},
}))

const baseSnapshot: RequestPolicySnapshot = {
	disabledTools: [],
	customModes: [],
}

const ADVERTISED_NAME = "mcp--Systemreader--readfile"

function makeHubDouble() {
	const server: McpServer = {
		name: "System.reader",
		config: JSON.stringify({ type: "stdio", command: "node" }),
		status: "connected",
		source: "global",
		tools: [
			{
				name: "read.file",
				description: "read a file",
				inputSchema: { type: "object", properties: {} },
			},
		],
	}
	const scope = createMcpToolAliasScope()
	const hub = {
		getServers: vi.fn().mockReturnValue([server]),
		getToolAliasScopeId: vi.fn().mockReturnValue(scope),
		findServerNameBySanitizedName: vi.fn((sanitized: string) =>
			sanitized === "Systemreader" ? "System.reader" : sanitized,
		),
		getAllServers: vi.fn().mockReturnValue([server]),
		callTool: vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] }),
	}
	return { hub, server, scope }
}

function makeMockTask(hub: ReturnType<typeof makeHubDouble>["hub"]) {
	const mockTask = {
		taskId: "roundtrip-task",
		instanceId: "roundtrip-instance",
		abort: false,
		dispatchState: DispatchState.IDLE,
		pendingWork: null as PendingWork | null,
		currentStreamingContentIndex: 0,
		assistantMessageContent: [] as unknown[],
		userMessageContent: [] as Anthropic.ToolResultBlockParam[],
		didCompleteReadingStream: false,
		didRejectTool: false,
		didAlreadyUseTool: false,
		activeToolContexts: new Map<string, unknown>(),
		consecutiveMistakeCount: 0,
		clineMessages: [] as unknown[],
		lastMessageTs: 1,
		didToolFailInCurrentTurn: false,
		getTaskMode: vi.fn().mockResolvedValue("code"),
		api: { getModel: () => ({ id: "test-model", info: {} }) },
		recordToolUsage: vi.fn(),
		recordToolError: vi.fn(),
		toolRepetitionDetector: { check: vi.fn().mockReturnValue({ allowExecution: true }) },
		providerRef: {
			deref: () => ({
				getState: vi.fn().mockResolvedValue({ mode: "code", customModes: [], disabledTools: [] }),
				getMcpHub: () => hub,
				postMessageToWebview: vi.fn().mockResolvedValue(undefined),
			}),
		},
		say: vi.fn().mockResolvedValue(undefined),
		ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked" }),
		pushToolResultToUserContent: vi.fn(),
	}
	mockTask.pushToolResultToUserContent = vi.fn((toolResult: Anthropic.ToolResultBlockParam) => {
		const existing = mockTask.userMessageContent.find(
			(block) => block.type === "tool_result" && block.tool_use_id === toolResult.tool_use_id,
		)
		if (existing) {
			return false
		}
		mockTask.userMessageContent.push(toolResult)
		return true
	})
	return mockTask
}

/** The streamed finalize path Task.ts runs at tool_call_end. */
function parseThroughStreamingPath(name: string, id: string) {
	const scope = NativeToolCallParser.createScope()
	try {
		const identified = NativeToolCallParser.processRawChunk({ index: 0, id, name }, scope)
		NativeToolCallParser.startStreamingToolCall(id, name, scope)
		for (const event of identified) {
			if (event.type === "tool_call_delta" && event.name !== undefined) {
				NativeToolCallParser.processStreamingChunk(
					NativeToolCallParser.makeStreamingKey(event.id, event.name),
					event.delta,
					scope,
				)
			}
		}
		NativeToolCallParser.processStreamingChunk(NativeToolCallParser.makeStreamingKey(id, name), "{}", scope)
		return NativeToolCallParser.finalizeStreamingToolCall(NativeToolCallParser.makeStreamingKey(id, name), scope)
	} finally {
		NativeToolCallParser.clearAllStreamingToolCalls(scope)
		NativeToolCallParser.clearRawChunkState(scope)
	}
}

describe("advertisement to McpHub.callTool roundtrip", () => {
	let harness: ReturnType<typeof makeHubDouble>

	beforeEach(() => {
		vi.clearAllMocks()
		clearMcpToolAliases()
		harness = makeHubDouble()
		// Advertisement: the build records the original pair under the hub's
		// live scope, exactly as getMcpServerTools does for a real hub.
		const tools = getMcpServerTools(harness.hub as unknown as McpHub)
		expect(tools).toHaveLength(1)
		expect((tools[0] as { function: { name: string } }).function.name).toBe(ADVERTISED_NAME)
	})

	afterEach(() => {
		clearMcpToolAliases()
	})

	it("routes an accepted call to callTool with the original pair, on both stream paths", async () => {
		const mockTask = makeMockTask(harness.hub)

		// Path A: the complete tool_call chunk path (Task.ts case "tool_call").
		const fromChunk = NativeToolCallParser.parseToolCall({
			id: "call_ok_chunk",
			name: ADVERTISED_NAME as never,
			arguments: "{}",
		})
		// Path B: the streamed start/args/finalize path (Task.ts tool_call_end).
		const fromStream = parseThroughStreamingPath(ADVERTISED_NAME, "call_ok_stream")

		expect(fromChunk?.type).toBe("mcp_tool_use")
		expect(fromStream?.type).toBe("mcp_tool_use")
		for (const parsed of [fromChunk, fromStream]) {
			expect(parsed?.type).toBe("mcp_tool_use")
		}

		// The ledger resolved the wire form back to the original pair the
		// server registered (issue 2338's acceptance at the parse boundary).
		if (fromStream?.type === "mcp_tool_use") {
			expect(fromStream.serverName).toBe("System.reader")
			expect(fromStream.toolName).toBe("read.file")
		}

		mockTask.assistantMessageContent = [fromStream]
		await presentAssistantMessage(mockTask as unknown as Task, baseSnapshot)

		expect(harness.hub.callTool).toHaveBeenCalledTimes(1)
		expect(harness.hub.callTool).toHaveBeenCalledWith("System.reader", "read.file", {})
		expect(mockTask.userMessageContent).toContainEqual(
			expect.objectContaining({
				type: "tool_result",
				tool_use_id: "call_ok_stream",
				content: expect.stringContaining("ok"),
			}),
		)
	})

	it("refuses a conflicted call with an explicit tool error and no callTool, on both stream paths", async () => {
		// A second live scope advertises a different pair under the same
		// function name: the ledger must refuse the call on both paths, and
		// the refusal must reach the model as an explicit tool error (CR
		// thread 4747545511) instead of "Unknown tool".
		recordMcpToolAlias(ADVERTISED_NAME, "other.server", "read.file", createMcpToolAliasScope())

		const mockTask = makeMockTask(harness.hub)

		const fromChunk = NativeToolCallParser.parseToolCall({
			id: "call_refused_chunk",
			name: ADVERTISED_NAME as never,
			arguments: "{}",
		})
		const fromStream = parseThroughStreamingPath(ADVERTISED_NAME, "call_refused_stream")
		expect(fromChunk).toBeNull()
		expect(fromStream).toBeNull()

		// Task.ts pushes a final placeholder block for a refused chunk so the
		// provider receives a matching tool_result (CR thread 4747545511).
		mockTask.assistantMessageContent = [
			{
				type: "tool_use",
				id: "call_refused_stream",
				name: ADVERTISED_NAME,
				params: {},
				partial: false,
			},
		]
		await presentAssistantMessage(mockTask as unknown as Task, baseSnapshot)

		expect(harness.hub.callTool).not.toHaveBeenCalled()
		expect(mockTask.userMessageContent).toHaveLength(1)
		expect(mockTask.userMessageContent).toContainEqual(
			expect.objectContaining({
				type: "tool_result",
				tool_use_id: "call_refused_stream",
				is_error: true,
				content: expect.stringContaining("ambiguous"),
			}),
		)
		expect(mockTask.recordToolError).toHaveBeenCalledWith("invalid_tool_call", expect.stringContaining("ambiguous"))
	})

	it("resolves an echoed call with underscore separators through the recorded pair", async () => {
		// The model rewrites the separators: the echo must land on the
		// recorded pair and still route to the original server and tool.
		const mockTask = makeMockTask(harness.hub)

		const parsed = NativeToolCallParser.parseToolCall({
			id: "call_ok_echo",
			name: buildMcpToolName("System.reader", "read.file").replace(/--/g, "__") as never,
			arguments: "{}",
		})
		expect(parsed?.type).toBe("mcp_tool_use")

		mockTask.assistantMessageContent = [parsed]
		await presentAssistantMessage(mockTask as unknown as Task, baseSnapshot)

		expect(harness.hub.callTool).toHaveBeenCalledWith("System.reader", "read.file", {})
	})
})
