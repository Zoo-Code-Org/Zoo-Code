import { OpenRouterHandler } from "../openrouter"
import { collectStream, sseResponse } from "../../../test-utils/stream"

vi.mock("../fetchers/modelCache", () => ({ getModels: vi.fn(async () => ({})) }))
vi.mock("../fetchers/modelEndpointCache", () => ({ getModelEndpoints: vi.fn(async () => ({})) }))
vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: { instance: { captureException: vi.fn() } },
}))

const mockFetch = vi.fn<typeof fetch>()

function sseChunk(payload: Record<string, unknown>): string {
	return `data: ${JSON.stringify(payload)}\n\n`
}

function recordingStream(modelId: string): string {
	return [
		sseChunk({
			id: "gen_test",
			object: "chat.completion.chunk",
			created: 1,
			model: modelId,
			choices: [{ index: 0, delta: { role: "assistant", content: "Hi" }, finish_reason: null }],
		}),
		sseChunk({
			id: "gen_test",
			object: "chat.completion.chunk",
			created: 1,
			model: modelId,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		}),
		sseChunk({
			id: "gen_test",
			object: "chat.completion.chunk",
			created: 1,
			model: modelId,
			choices: [],
			usage: {
				prompt_tokens: 100,
				completion_tokens: 5,
				total_tokens: 105,
				cost: 0.001,
				prompt_tokens_details: { cached_tokens: 64, cache_write_tokens: 32 },
			},
		}),
		"data: [DONE]\n\n",
	].join("")
}

async function replay(modelId: string, taskId?: string) {
	mockFetch.mockResolvedValueOnce(sseResponse(recordingStream(modelId)))
	const handler = new OpenRouterHandler({ openRouterApiKey: "test-key", openRouterModelId: modelId })
	const chunks = await collectStream(
		handler.createMessage("system prompt", [{ role: "user", content: "hello" }], taskId ? { taskId } : undefined),
	)
	const [input, init] = mockFetch.mock.calls[0]
	const body: Record<string, unknown> = await new Request(input, init).json()
	return { chunks, body }
}

describe("OpenRouter prompt caching (issues #2502, #1277)", () => {
	beforeEach(() => {
		mockFetch.mockReset()
		vi.stubGlobal("fetch", mockFetch)
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("adds cache breakpoints for a cache-capable model that is not in the static allowlist", async () => {
		const { body } = await replay("anthropic/claude-opus-4.8")

		const messages = body.messages as Array<Record<string, unknown>>
		const systemMessage = messages.find((message) => message.role === "system")
		expect(systemMessage).toBeDefined()
		// The resolved ModelInfo reports supportsPromptCache from
		// `input_cache_read` pricing, so markers must be added even though the
		// id is absent from OPEN_ROUTER_PROMPT_CACHING_MODELS.
		expect(JSON.stringify(systemMessage)).toContain("cache_control")
	})

	it("sends a stable session_id derived from the task id", async () => {
		const { body } = await replay("openai/gpt-4.1-nano", "task-123")
		expect(body.session_id).toBe("task-123")
	})

	it("omits session_id when no task id is available", async () => {
		const { body } = await replay("openai/gpt-4.1-nano")
		expect(body).not.toHaveProperty("session_id")
	})

	it("reports cache_write_tokens as cacheWriteTokens in the usage chunk", async () => {
		const { chunks } = await replay("openai/gpt-4.1-nano", "task-123")
		expect(chunks.filter((chunk) => chunk.type === "usage")).toEqual([
			{
				type: "usage",
				inputTokens: 100,
				outputTokens: 5,
				cacheReadTokens: 64,
				cacheWriteTokens: 32,
				reasoningTokens: undefined,
				totalCost: 0.001,
			},
		])
	})
})
