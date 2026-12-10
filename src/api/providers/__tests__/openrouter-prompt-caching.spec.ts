import { OpenRouterHandler } from "../openrouter"
import { collectStream, sseResponse } from "../../../test-utils/stream"

const mockGetModels = vi.fn()
const mockGetModelEndpoints = vi.fn()

vi.mock("../fetchers/modelCache", () => ({ getModels: (...args: unknown[]) => mockGetModels(...args) }))
vi.mock("../fetchers/modelEndpointCache", () => ({
	getModelEndpoints: (...args: unknown[]) => mockGetModelEndpoints(...args),
}))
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

async function replay(
	modelId: string,
	options: {
		taskId?: string
		models?: Record<string, unknown>
		userText?: string
		messages?: Array<{ role: "user" | "assistant"; content: string }>
	} = {},
) {
	mockGetModels.mockResolvedValue(options.models ?? {})
	mockGetModelEndpoints.mockResolvedValue({})
	mockFetch.mockResolvedValueOnce(sseResponse(recordingStream(modelId)))
	const handler = new OpenRouterHandler({ openRouterApiKey: "test-key", openRouterModelId: modelId })
	const messages = options.messages ?? [{ role: "user", content: options.userText ?? "hello" }]
	const chunks = await collectStream(
		handler.createMessage("system prompt", messages, options.taskId ? { taskId: options.taskId } : undefined),
	)
	const [input, init] = mockFetch.mock.calls[0]
	const body: Record<string, unknown> = await new Request(input, init).json()
	return { chunks, body }
}

describe("OpenRouter prompt caching (issues #2502, #1277)", () => {
	beforeEach(() => {
		mockFetch.mockReset()
		mockGetModels.mockReset()
		mockGetModelEndpoints.mockReset()
		vi.stubGlobal("fetch", mockFetch)
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it.each(["deepseek/deepseek-r1-0528", "perplexity/sonar-reasoning"])(
		"preserves the folded R1 user message for %s",
		async (modelId) => {
			// R1 format folds the system prompt into the first user message (DeepSeek
			// recommends the user role over the system role). The Anthropic breaker
			// replaces that message with a cached system message, which would drop
			// the user text. The user-role message must survive with its folded
			// system-prompt content, and the cached system marker must be present.
			const { body } = await replay(modelId, {
				models: {
					[modelId]: {
						maxTokens: 8192,
						contextWindow: 200_000,
						supportsPromptCache: true,
						inputPrice: 1,
						outputPrice: 2,
						description: "test model",
					},
				},
				userText: "fix login",
			})

			const messages = body.messages as Array<Record<string, unknown>>
			expect(messages).toHaveLength(2)
			const systemMessage = messages[0]
			expect(systemMessage.role).toBe("system")
			expect(JSON.stringify(systemMessage)).toContain("cache_control")
			const userMessage = messages[1]
			expect(userMessage.role).toBe("user")
			// The folded R1 user message keeps the system prompt plus the user text.
			const serialized = JSON.stringify(userMessage)
			expect(serialized).toContain("system prompt")
			expect(serialized).toContain("fix login")
		},
	)

	it("leaves R1-format messages untouched when caching is disabled", async () => {
		// No cache pricing and no allowlist membership: no markers are added and
		// the breaker does not run, so the folded R1 user message survives as-is.
		const { body } = await replay("deepseek/deepseek-r1-0528", {
			models: {
				"deepseek/deepseek-r1-0528": {
					maxTokens: 8192,
					contextWindow: 200_000,
					supportsPromptCache: false,
					inputPrice: 1,
					outputPrice: 2,
					description: "test model",
				},
			},
			userText: "fix login",
		})

		const messages = body.messages as Array<Record<string, unknown>>
		expect(messages).toHaveLength(1)
		expect(messages[0].role).toBe("user")
		// R1 conversion folds consecutive user messages with a single "\n".
		expect(messages[0].content).toBe("system prompt\nfix login")
		expect(JSON.stringify(messages)).not.toContain("cache_control")
	})

	it("does not add cache breakpoints for a model whose catalog record has no cache pricing", async () => {
		// No cache-read pricing and no allowlist membership: the request must
		// stay unmarked.
		const { body } = await replay("openai/gpt-4.1-nano", {
			models: {
				"openai/gpt-4.1-nano": {
					maxTokens: 8192,
					contextWindow: 200_000,
					supportsPromptCache: false,
					inputPrice: 1,
					outputPrice: 2,
					description: "test model",
				},
			},
		})

		expect(JSON.stringify(body.messages)).not.toContain("cache_control")
	})

	it("falls back to the static allowlist when the catalog record omits cache capability", async () => {
		// Record without cache pricing, but the id is allowlisted: markers are
		// still added.
		const { body } = await replay("anthropic/claude-3.5-sonnet", {
			models: {
				"anthropic/claude-3.5-sonnet": {
					maxTokens: 8192,
					contextWindow: 200_000,
					inputPrice: 1,
					outputPrice: 2,
					description: "test model",
				},
			},
		})

		const messages = body.messages as Array<Record<string, unknown>>
		expect(JSON.stringify(messages.find((message) => message.role === "system"))).toContain("cache_control")
	})

	it("sends a stable session_id derived from the task id", async () => {
		const { body } = await replay("openai/gpt-4.1-nano", { taskId: "task-123" })
		expect(body.session_id).toBe("task-123")
	})

	it("omits session_id when no task id is available", async () => {
		const { body } = await replay("openai/gpt-4.1-nano")
		expect(body).not.toHaveProperty("session_id")
	})

	it("reports cache_write_tokens as cacheWriteTokens in the usage chunk", async () => {
		const { chunks } = await replay("openai/gpt-4.1-nano", { taskId: "task-123" })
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

	it("preserves multiple user turns in R1 format with caching", async () => {
		// Regression test: ensure R1 message restoration doesn't overwrite later user turns.
		// With history [user "first", assistant "answer", user "latest"], the cache breaker
		// must not drop the "latest" user message.
		const { body } = await replay("deepseek/deepseek-r1-0528", {
			models: {
				"deepseek/deepseek-r1-0528": {
					maxTokens: 8192,
					contextWindow: 200_000,
					supportsPromptCache: true,
					inputPrice: 1,
					outputPrice: 2,
					description: "test model",
				},
			},
			messages: [
				{ role: "user", content: "first" },
				{ role: "assistant", content: "answer" },
				{ role: "user", content: "latest" },
			],
		})

		const messages = body.messages as Array<Record<string, unknown>>
		// Assert the complete ordered message array: cached system, folded first user,
		// assistant "answer", and user "latest" — verifies no conversation history is dropped.
		expect(messages.length).toBe(4)
		
		// 1. Cached system message
		const systemMessage = messages[0]
		expect(systemMessage.role).toBe("system")
		expect(JSON.stringify(systemMessage)).toContain("cache_control")
		
		// 2. Folded first user message (contains system prompt + "first")
		const foldedFirstUser = messages[1]
		expect(foldedFirstUser.role).toBe("user")
		const firstUserContent = JSON.stringify(foldedFirstUser)
		expect(firstUserContent).toContain("system prompt")
		expect(firstUserContent).toContain("first")
		
		// 3. Assistant message
		const assistantMsg = messages[2]
		expect(assistantMsg.role).toBe("assistant")
		expect(JSON.stringify(assistantMsg)).toContain("answer")
		
		// 4. Latest user message
		const latestUser = messages[3]
		expect(latestUser.role).toBe("user")
		expect(JSON.stringify(latestUser)).toContain("latest")
	})
})
