// npx vitest core/tools/__tests__/mcpResultBound.spec.ts
// Tests for the MCP result bound (issue 648). An oversized MCP result
// must be bounded before it enters model-facing history. The webview
// payloads keep the full text. The ceiling and marker text are pinned
// here as literals, so these tests hold the tool code to one contract.

import { accessMcpResourceTool } from "../accessMcpResourceTool"
import { useMcpToolTool } from "../UseMcpToolTool"
import { boundMcpResultText, MAX_MCP_RESULT_CHARS } from "../mcpResultBound"
import { Task } from "../../task/Task"
import { formatResponse } from "../../prompts/responses"
import { ToolUse, AskApproval, HandleError, PushToolResult } from "../../../shared/tools"

vi.mock("../../prompts/responses", () => ({
	formatResponse: {
		toolResult: vi.fn((result: string, images?: string[]) => {
			if (images && images.length > 0) {
				return `Tool result: ${result} [with ${images.length} image(s)]`
			}
			return `Tool result: ${result}`
		}),
		toolError: vi.fn((error: string) => `Tool error: ${error}`),
		invalidMcpToolArgumentError: vi.fn((server: string, tool: string) => `Invalid args for ${server}:${tool}`),
		unknownMcpToolError: vi.fn((server: string, tool: string, availableTools: string[]) => {
			const toolsList = availableTools.length > 0 ? availableTools.join(", ") : "No tools available"
			return `Tool '${tool}' does not exist on server '${server}'. Available tools: ${toolsList}`
		}),
		unknownMcpServerError: vi.fn((server: string, availableServers: string[]) => {
			const list = availableServers.length > 0 ? availableServers.join(", ") : "No servers available"
			return `Server '${server}' is not configured. Available servers: ${list}`
		}),
		toolDenied: vi.fn(() => "Tool denied"),
	},
}))

vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string) => key),
}))

const CEILING = 100_000
const MARKER_PATTERN = /\n\n\[\.\.\. MCP tool result truncated: showing ([\d,]+) of ([\d,]+) characters \.\.\.\]/

const HEAD = "HEAD-" + "a".repeat(300)
const TAIL = "z".repeat(300) + "-TAIL"
const OVERSIZED_SIZE = CEILING + 5_000
const OVERSIZED = HEAD + "m".repeat(OVERSIZED_SIZE - HEAD.length - TAIL.length) + TAIL

describe("MCP result bounding (issue 648)", () => {
	let mockTask: Partial<Task>
	let mockAskApproval: ReturnType<typeof vi.fn<AskApproval>>
	let mockHandleError: ReturnType<typeof vi.fn<HandleError>>
	let mockPushToolResult: ReturnType<typeof vi.fn<PushToolResult>>
	let mockProviderRef: { deref: ReturnType<typeof vi.fn> }

	beforeEach(() => {
		mockAskApproval = vi.fn<AskApproval>().mockResolvedValue(true)
		mockHandleError = vi.fn<HandleError>()
		mockPushToolResult = vi.fn<PushToolResult>()

		mockProviderRef = {
			deref: vi.fn().mockReturnValue({
				getMcpHub: vi.fn().mockReturnValue({
					callTool: vi.fn(),
					readResource: vi.fn(),
					getAllServers: vi
						.fn()
						.mockReturnValue([
							{ name: "test_server", tools: [{ name: "test_tool", description: "Test Tool" }] },
						]),
				}),
				postMessageToWebview: vi.fn(),
			}),
		}

		mockTask = {
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			sayAndCreateMissingParamError: vi.fn(),
			say: vi.fn(),
			ask: vi.fn(),
			lastMessageTs: 123456789,
			// A mock object stands in for the WeakRef of the provider.
			providerRef: mockProviderRef as unknown as Task["providerRef"],
		}
	})

	function pushedModelText(): string {
		const call = vi.mocked(formatResponse.toolResult).mock.calls.at(-1)
		expect(call).toBeDefined()
		return call![0] as string
	}

	describe("use_mcp_tool", () => {
		const block: ToolUse<"use_mcp_tool"> = {
			type: "tool_use",
			name: "use_mcp_tool",
			params: {
				server_name: "test_server",
				tool_name: "test_tool",
				arguments: "{}",
			},
			nativeArgs: {
				server_name: "test_server",
				tool_name: "test_tool",
				arguments: {},
			},
			partial: false,
		}

		async function runWithResult(toolResult: unknown) {
			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					callTool: vi.fn().mockResolvedValue(toolResult),
					getAllServers: vi
						.fn()
						.mockReturnValue([
							{ name: "test_server", tools: [{ name: "test_tool", description: "Test Tool" }] },
						]),
				}),
				postMessageToWebview: vi.fn(),
			})

			await useMcpToolTool.handle(mockTask as Task, block, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})
		}

		it("bounds an oversized result before it enters history", async () => {
			await runWithResult({ content: [{ type: "text", text: OVERSIZED }], isError: false })

			const pushed = pushedModelText()
			expect(pushed.length).toBeLessThanOrEqual(CEILING)
			expect(pushed).toMatch(MARKER_PATTERN)
			expect(pushed.startsWith(HEAD)).toBe(true)
			expect(pushed.endsWith(TAIL)).toBe(true)
			// The bounded text is what reaches model-facing history.
			expect(mockPushToolResult).toHaveBeenCalledTimes(1)
			expect(mockPushToolResult).toHaveBeenCalledWith(`Tool result: ${pushed}`)
		})

		it("reports the original and retained sizes in the marker", async () => {
			await runWithResult({ content: [{ type: "text", text: OVERSIZED }], isError: false })

			const pushed = pushedModelText()
			const match = pushed.match(MARKER_PATTERN)
			expect(match).not.toBeNull()
			const retained = Number(match![1].replace(/,/g, ""))
			const original = Number(match![2].replace(/,/g, ""))
			expect(original).toBe(OVERSIZED_SIZE)
			expect(retained).toBeLessThan(original)
			// The reported retained size is the text outside the marker.
			expect(pushed.length - match![0].length).toBe(retained)
		})

		it("keeps the error state on a truncated error result", async () => {
			await runWithResult({ content: [{ type: "text", text: OVERSIZED }], isError: true })

			const pushed = pushedModelText()
			expect(pushed.startsWith("Error:\n")).toBe(true)
			expect(pushed).toMatch(MARKER_PATTERN)
			expect(pushed.length).toBeLessThanOrEqual("Error:\n".length + CEILING)
			// The error state is preserved on the history call too.
			expect(mockPushToolResult).toHaveBeenCalledWith(`Tool result: ${pushed}`)
		})

		it("keeps images with a bounded text block", async () => {
			const image = "data:image/png;base64,AAAA"
			await runWithResult({
				content: [
					{ type: "text", text: OVERSIZED },
					{ type: "image", mimeType: "image/png", data: "AAAA" },
				],
				isError: false,
			})

			const call = vi.mocked(formatResponse.toolResult).mock.calls.at(-1)
			expect(call).toBeDefined()
			const text = call![0] as string
			const images = call![1] as string[]
			expect(text).toMatch(MARKER_PATTERN)
			expect(text.startsWith(HEAD)).toBe(true)
			expect(images).toEqual([image])
		})

		it("keeps the webview response payload unchanged", async () => {
			await runWithResult({ content: [{ type: "text", text: OVERSIZED }], isError: false })

			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_response", OVERSIZED, [])
		})

		it("passes a small result through unchanged", async () => {
			await runWithResult({ content: [{ type: "text", text: "small response" }], isError: false })

			const pushed = pushedModelText()
			expect(pushed).toBe("small response")
			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_response", "small response", [])
		})
	})

	describe("access_mcp_resource", () => {
		const block: ToolUse<"access_mcp_resource"> = {
			type: "tool_use",
			name: "access_mcp_resource",
			params: {
				server_name: "test_server",
				uri: "file:///data/report.txt",
			},
			nativeArgs: {
				server_name: "test_server",
				uri: "file:///data/report.txt",
			},
			partial: false,
		}

		async function runWithResource(contents: unknown[]) {
			mockProviderRef.deref.mockReturnValue({
				getMcpHub: () => ({
					readResource: vi.fn().mockResolvedValue({ contents }),
				}),
				postMessageToWebview: vi.fn(),
			})

			await accessMcpResourceTool.handle(mockTask as Task, block, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})
		}

		it("bounds an oversized resource result before it enters history", async () => {
			await runWithResource([{ text: OVERSIZED }])

			const pushed = pushedModelText()
			expect(pushed.length).toBeLessThanOrEqual(CEILING)
			expect(pushed).toMatch(MARKER_PATTERN)
			expect(pushed.startsWith(HEAD)).toBe(true)
			expect(pushed.endsWith(TAIL)).toBe(true)
			// The bounded text is what reaches model-facing history.
			expect(mockPushToolResult).toHaveBeenCalledTimes(1)
			expect(mockPushToolResult).toHaveBeenCalledWith(`Tool result: ${pushed}`)
		})

		it("keeps the webview response payload unchanged", async () => {
			await runWithResource([{ text: OVERSIZED }])

			expect(mockTask.say).toHaveBeenCalledWith("mcp_server_response", OVERSIZED, [])
		})

		it("passes a small resource through unchanged", async () => {
			await runWithResource([{ text: "small resource" }])

			const pushed = pushedModelText()
			expect(pushed).toBe("small resource")
		})
	})

	describe("boundMcpResultText", () => {
		it("keeps the default ceiling", () => {
			expect(MAX_MCP_RESULT_CHARS).toBe(CEILING)
		})

		it("returns a result at the ceiling unchanged", () => {
			const atCeiling = "x".repeat(CEILING)
			const bounded = boundMcpResultText(atCeiling)
			expect(bounded.truncated).toBe(false)
			expect(bounded.text).toBe(atCeiling)
			expect(bounded.retainedChars).toBe(CEILING)
		})

		it("keeps the bounded text within the given ceiling", () => {
			const source = "y".repeat(500)
			const bounded = boundMcpResultText(source, 100)
			expect(bounded.truncated).toBe(true)
			expect(bounded.text.length).toBeLessThanOrEqual(100)
			expect(bounded.originalChars).toBe(500)
			expect(bounded.retainedChars).toBeLessThan(500)
			expect(bounded.text).toMatch(MARKER_PATTERN)
		})

		it("never splits a surrogate pair", () => {
			// "𝌆" is one code point over two code units (a surrogate pair).
			const pair = "𝌆"
			const source = pair.repeat(200)
			const bounded = boundMcpResultText(source, 200)
			expect(bounded.text.length).toBeLessThanOrEqual(200)
			for (let i = 0; i < bounded.text.length; i++) {
				const unit = bounded.text.charCodeAt(i)
				const isHighSurrogate = (unit & 0xfc00) === 0xd800
				if (isHighSurrogate) {
					// A high surrogate must carry its low surrogate next to it.
					expect((bounded.text.charCodeAt(i + 1) & 0xfc00) === 0xdc00).toBe(true)
				}
			}
		})
	})
})
