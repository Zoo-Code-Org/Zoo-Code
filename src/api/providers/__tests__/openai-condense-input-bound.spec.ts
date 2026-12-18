// npx vitest run api/providers/__tests__/openai-condense-input-bound.spec.ts
//
// Issue 718: context condensing fails with HTTP 400 on local OpenAI-compatible
// endpoints. The summarizer request is built with no input budget for these
// handlers, so raw multi-hundred-KB tool-result payloads go on the wire and a
// local endpoint rejects the request. These tests emulate the endpoint's
// admission gate exactly like the mocked openai module of openai.spec.ts.
import { describe, it, expect, vitest, beforeEach } from "vitest"

import { OpenAiHandler } from "../openai"
import { DeepSeekHandler } from "../deepseek"
import { summarizeConversation } from "../../../core/condense"
import type { ApiMessage } from "../../../core/task-persistence/apiMessages"
import { makeApiHandlerOptions, makeCreateMessageMetadata } from "../../../test-utils/api"
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream"
import { openAiModelInfoSaneDefaults, type ModelInfo } from "@roo-code/types"
import type { Anthropic } from "@anthropic-ai/sdk"

vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: { instance: { captureContextCondensed: vi.fn() } },
}))

vitest.mock("../utils/timeout-config", () => ({
	getApiRequestTimeout: vitest.fn().mockReturnValue(300_000),
}))

// The local endpoint's real admission gate: its window equals the configured
// one, but its tokenizer is denser than the client's estimate, so a raw
// multi-hundred-KB payload blows the window while a bounded request fits.
const SERVER_WINDOW_TOKENS = 32_768
const SERVER_MAX_OUTPUT_TOKENS = 8_192
const SERVER_CHARS_PER_TOKEN = 2.5

function serverAdmits(request: { messages: { content: unknown }[] }): boolean {
	return (
		Math.ceil(requestInputChars(request) / SERVER_CHARS_PER_TOKEN) + SERVER_MAX_OUTPUT_TOKENS <=
		SERVER_WINDOW_TOKENS
	)
}

const mockCreate = vitest.fn()

vitest.mock("openai", () => {
	const mockConstructor = vitest.fn()
	const mockAzureConstructor = vitest.fn()
	return {
		__esModule: true,
		default: mockConstructor.mockImplementation(function (options: { baseURL: string }) {
			return {
				baseURL: options.baseURL,
				chat: { completions: { create: mockCreate } },
				responses: { create: vitest.fn() },
			}
		}),
		AzureOpenAI: mockAzureConstructor,
	}
})

vitest.mock("axios", () => ({
	default: {
		get: vitest.fn(),
	},
}))

function requestInputChars(request: { messages: { content: unknown }[] }): number {
	return request.messages.reduce((sum, message) => {
		const content = message.content
		if (typeof content === "string") {
			return sum + content.length
		}
		if (!Array.isArray(content)) {
			return sum
		}
		return (
			sum +
			content.reduce(
				(blockSum: number, block: { type?: string; text?: string }) =>
					blockSum + (block.type === "text" ? (block.text?.length ?? 0) : 0),
				0,
			)
		)
	}, 0)
}

function installLocalEndpoint() {
	mockCreate.mockImplementation(async (request: { messages: { content: unknown }[] }) => {
		if (!serverAdmits(request)) {
			// SGLang answers a bare 400 with no body (issue 718 screenshot).
			throw Object.assign(new Error("400 status code (no body)"), { status: 400 })
		}
		return asyncStreamFrom([
			{ choices: [{ delta: { content: "summary" }, index: 0 }], usage: null },
			{
				choices: [{ delta: {}, index: 0 }],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			},
		])
	})
}

function makeLocalHandler(): OpenAiHandler {
	const modelInfo: ModelInfo = {
		...openAiModelInfoSaneDefaults,
		contextWindow: 32_768,
		maxTokens: 8_192,
		supportsPromptCache: false,
	}
	return new OpenAiHandler(
		makeApiHandlerOptions({
			openAiBaseUrl: "http://127.0.0.1:8000/v1",
			openAiApiKey: "test-key",
			openAiModelId: "local-model",
			openAiCustomModelInfo: modelInfo,
		}),
	)
}

function historyWithToolResults(sizes: number[]): ApiMessage[] {
	const messages: ApiMessage[] = [{ role: "user", content: "task", ts: 1 }]
	sizes.forEach((size, index) => {
		messages.push({
			role: "assistant",
			content: [{ type: "tool_use", id: `tool-${index}`, name: "read_file", input: { path: "a.ts" } }],
			ts: 2 + index * 2,
		})
		messages.push({
			role: "user",
			content: [{ type: "tool_result", tool_use_id: `tool-${index}`, content: "X".repeat(size) }],
			ts: 3 + index * 2,
		})
	})
	return messages
}

function countToolResultTexts(request: { messages: { role: string; content: unknown }[] }): number {
	return request.messages.reduce((sum, message) => {
		const content = message.content
		if (!Array.isArray(content)) {
			return sum
		}
		return (
			sum +
			content.filter(
				(block: { type?: string; text?: string }) =>
					block.type === "text" && typeof block.text === "string" && block.text.startsWith("[Tool Result"),
			).length
		)
	}, 0)
}

describe("OpenAI-compatible condense input budget", () => {
	beforeEach(() => {
		mockCreate.mockReset()
		installLocalEndpoint()
	})

	it("reports a positive input overage for a history above the endpoint budget", () => {
		const handler = makeLocalHandler()
		const messages: Anthropic.Messages.MessageParam[] = [
			{ role: "user", content: [{ type: "text", text: `[Tool Result]\n${"A".repeat(80_000)}` }] },
		]

		expect(handler.measureInputOverageChars?.("summarize", messages, undefined)).toBeGreaterThan(0)
	})

	it("reports no input overage when the history fits the endpoint budget", () => {
		const handler = makeLocalHandler()
		const messages: Anthropic.Messages.MessageParam[] = [
			{ role: "user", content: [{ type: "text", text: `[Tool Result]\n${"A".repeat(1_000)}` }] },
		]

		expect(handler.measureInputOverageChars?.("summarize", messages, undefined)).toBeLessThanOrEqual(0)
	})

	it.each([1, 2])("condenses %i oversized tool results through the local endpoint", async (resultCount) => {
		const handler = makeLocalHandler()
		const messages = historyWithToolResults(Array.from({ length: resultCount }, () => 100_000))

		const result = await summarizeConversation({
			messages,
			apiHandler: handler,
			systemPrompt: "system prompt",
			taskId: "task-718",
			isAutomaticTrigger: true,
		})

		expect(result.error).toBeUndefined()
		expect(result.summary).toBe("summary")
		const request = mockCreate.mock.calls.at(-1)![0] as { messages: { role: string; content: unknown }[] }
		// Pairing preserved: one bounded tool-result text per original result.
		expect(countToolResultTexts(request)).toBe(resultCount)
		expect(serverAdmits(request)).toBe(true)
	})

	it("reports no overage without a usable configured window", () => {
		const modelInfo: ModelInfo = {
			...openAiModelInfoSaneDefaults,
			contextWindow: 0,
			maxTokens: 8_192,
			supportsPromptCache: false,
		}
		const handler = new OpenAiHandler(
			makeApiHandlerOptions({
				openAiBaseUrl: "http://127.0.0.1:8000/v1",
				openAiApiKey: "test-key",
				openAiModelId: "local-model",
				openAiCustomModelInfo: modelInfo,
			}),
		)
		const messages: Anthropic.Messages.MessageParam[] = [
			{ role: "user", content: [{ type: "text", text: `[Tool Result]\n${"A".repeat(80_000)}` }] },
		]

		expect(handler.measureInputOverageChars?.("summarize", messages, undefined)).toBe(0)
	})

	it("skips the output reserve when includeMaxTokens is off and counts tool schemas", () => {
		const modelInfo: ModelInfo = {
			...openAiModelInfoSaneDefaults,
			contextWindow: 32_768,
			maxTokens: 8_192,
			supportsPromptCache: false,
		}
		const sharedOptions = {
			openAiBaseUrl: "http://127.0.0.1:8000/v1",
			openAiApiKey: "test-key",
			openAiModelId: "local-model",
			openAiCustomModelInfo: modelInfo,
		}
		const messages: Anthropic.Messages.MessageParam[] = [
			{ role: "user", content: [{ type: "text", text: `[Tool Result]\n${"A".repeat(80_000)}` }] },
		]
		const tools = [
			{ type: "function" as const, function: { name: "read_file", parameters: { type: "object" as const } } },
		]
		const metadata = makeCreateMessageMetadata({ tools })

		const withReserve = new OpenAiHandler(makeApiHandlerOptions(sharedOptions))
		const withoutReserve = new OpenAiHandler(makeApiHandlerOptions({ ...sharedOptions, includeMaxTokens: false }))

		// Turning the reserve off frees exactly the reserved output tokens' share of the budget.
		expect(
			(withoutReserve.measureInputOverageChars?.("summarize", messages, undefined) ?? 0) -
				(withReserve.measureInputOverageChars?.("summarize", messages, undefined) ?? 0),
		).toBeCloseTo(-8_192 * 2.4, 1)
		// Tool schemas shrink the budget by exactly their serialized size.
		expect(
			(withReserve.measureInputOverageChars?.("summarize", messages, metadata) ?? 0) -
				(withReserve.measureInputOverageChars?.("summarize", messages, undefined) ?? 0),
		).toBe(JSON.stringify(tools).length)
	})

	it.each([
		["an image block", { type: "image", source: { type: "base64", media_type: "image/png", data: "" } }, 64],
		["a tool_use block", { type: "tool_use", id: "t", name: "n", input: { path: "a" } }, 12],
		[
			"a structured tool_result",
			{
				type: "tool_result",
				tool_use_id: "t",
				content: [
					{ type: "text", text: "part" },
					{ type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
				],
			},
			4,
		],
		["a text part without text", { type: "tool_result", tool_use_id: "t", content: [{ type: "text" }] }, 0],
		["a tool_result without content", { type: "tool_result", tool_use_id: "t", content: null }, 0],
	])("the estimate counts %s as its placeholder share", (_kind, block, expectedChars) => {
		const handler = makeLocalHandler()
		const base: Anthropic.Messages.MessageParam[] = [{ role: "user", content: [{ type: "text", text: "ab" }] }]
		const withBlock: Anthropic.Messages.MessageParam[] = [
			...base,
			{ role: "user", content: [block as unknown as Anthropic.Messages.ContentBlockParam] },
		]

		expect(
			(handler.measureInputOverageChars?.("summarize", withBlock, undefined) ?? 0) -
				(handler.measureInputOverageChars?.("summarize", base, undefined) ?? 0),
		).toBe(expectedChars)
	})

	it("the estimate ignores a message without string or array content", () => {
		const handler = makeLocalHandler()
		const empty: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "ab" }]
		const noContent = [
			{ role: "user", content: "ab" },
			{ role: "user", content: null },
		] as unknown as Anthropic.Messages.MessageParam[]

		expect(
			(handler.measureInputOverageChars?.("summarize", noContent, undefined) ?? 0) -
				(handler.measureInputOverageChars?.("summarize", empty, undefined) ?? 0),
		).toBe(0)
	})

	it("reserves the computed DeepSeek output cap, not the raw model ceiling", () => {
		// deepseek-v4-pro advertises 384k output on a 1M window; the DeepSeek
		// request path sends the 20%-of-context cap (200k) computed in
		// getModelParams, so the condense budget must subtract that value.
		const handler = new DeepSeekHandler(
			makeApiHandlerOptions({
				apiModelId: "deepseek-v4-pro",
				deepSeekApiKey: "test-key",
			}),
		)
		const messages: Anthropic.Messages.MessageParam[] = [
			{ role: "user", content: [{ type: "text", text: `[Tool Result]\n${"A".repeat(80_000)}` }] },
		]

		// est 80,014 chars - ((1,000,000 - 200,000) * 2.4 - len("summarize"))
		expect(handler.measureInputOverageChars?.("summarize", messages, undefined)).toBe(-1_839_977)
	})

	it("keeps the condense request text-only while chat completions keeps tool messages", async () => {
		const handler = makeLocalHandler()
		const chatHistory: Anthropic.Messages.MessageParam[] = [
			{ role: "user", content: "task" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "tool-0", name: "read_file", input: { path: "a.ts" } }],
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "tool-0", content: "file body" }] },
		]

		await collectStream(handler.createMessage("system", chatHistory))
		const chatRequest = mockCreate.mock.calls.at(-1)![0] as {
			messages: { role: string; content: unknown }[]
		}
		expect(chatRequest.messages.some((message) => message.role === "tool")).toBe(true)

		await summarizeConversation({
			messages: historyWithToolResults([10_000]),
			apiHandler: handler,
			systemPrompt: "system prompt",
			taskId: "task-718",
			isAutomaticTrigger: true,
		})
		const condenseRequest = mockCreate.mock.calls.at(-1)![0] as {
			messages: { role: string; content: unknown }[]
		}
		// Flattened for condensing: no structured tool messages reach the wire.
		expect(
			condenseRequest.messages.every((message) => ["user", "assistant", "system"].includes(message.role)),
		).toBe(true)
		const systemMessage = condenseRequest.messages.at(0) as { role: string; content: string }
		expect(systemMessage.role).toBe("system")
		expect(systemMessage.content).toContain("summarizing conversations")
	})
})
