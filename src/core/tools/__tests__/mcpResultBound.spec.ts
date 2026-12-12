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
import { ToolUse, AskApproval, HandleError, PushToolResult, ToolResponse } from "../../../shared/tools"
import { expectNoLoneSurrogates } from "../../../test-utils/surrogates"
import type { Anthropic } from "@anthropic-ai/sdk"
import type { MockInstance } from "vitest"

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
	let toolResultSpy: MockInstance<typeof formatResponse.toolResult>

	beforeEach(() => {
		mockAskApproval = vi.fn<AskApproval>().mockResolvedValue(true)
		mockHandleError = vi.fn<HandleError>()
		mockPushToolResult = vi.fn<PushToolResult>()

		// The real formatter runs in every test. The spy only records calls.
		toolResultSpy = vi.spyOn(formatResponse, "toolResult")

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

	afterEach(() => {
		toolResultSpy.mockRestore()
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
			// The bounded text is what reaches model-facing history. The
			// real formatter passes a text-only result through as a string.
			expect(mockPushToolResult).toHaveBeenCalledTimes(1)
			expect(mockPushToolResult).toHaveBeenCalledWith(pushed)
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
			expect(mockPushToolResult).toHaveBeenCalledWith(pushed)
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

			// The real formatter returns one text block followed by one
			// image block, and that block array is what reaches history.
			const payload = mockPushToolResult.mock.calls[0]?.[0] as ToolResponse
			expect(Array.isArray(payload)).toBe(true)
			const blocks = payload as Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam>
			expect(blocks).toEqual([
				{ type: "text", text: expect.any(String) },
				{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
			])
			const textBlock = blocks[0] as Anthropic.TextBlockParam
			expect(textBlock.text).toMatch(MARKER_PATTERN)
			expect(textBlock.text.startsWith(HEAD)).toBe(true)
			expect(textBlock.text.length).toBeLessThanOrEqual(CEILING)
			// The formatter received the bounded text and the image.
			expect(toolResultSpy).toHaveBeenCalledWith(expect.stringMatching(MARKER_PATTERN), [image])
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
			expect(mockPushToolResult).toHaveBeenCalledWith(pushed)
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

		it("never splits a surrogate pair when the head cut lands inside one", () => {
			// "𝌆" is one code point over two code units (a surrogate pair).
			const pair = "𝌆"
			// The marker text is pinned in production. Its length for a
			// size of 400 drives the keep arithmetic below.
			const markerOf400 = "\n\n[... MCP tool result truncated: showing 400 of 400 characters ...]"
			expect(markerOf400.length).toBe(68)
			// maxChars 68 + 53 gives keep 53. ceil(53 / 2) = 27 ends the
			// head inside a pair, so the head guard must trim one unit.
			const bounded = boundMcpResultText(pair.repeat(200), markerOf400.length + 53)
			expect(bounded.truncated).toBe(true)
			expectNoLoneSurrogates(bounded.text)
		})

		it("never splits a surrogate pair when the tail cut starts on one", () => {
			const pair = "𝌆"
			// maxChars 68 + 99 gives keep 99. floor(99 / 2) = 49 starts the
			// tail on a low surrogate inside a pair, so the tail guard
			// must trim one unit.
			const markerOf400 = "\n\n[... MCP tool result truncated: showing 400 of 400 characters ...]"
			const bounded = boundMcpResultText(pair.repeat(200), markerOf400.length + 99)
			expect(bounded.truncated).toBe(true)
			expectNoLoneSurrogates(bounded.text)
		})
	})
})
