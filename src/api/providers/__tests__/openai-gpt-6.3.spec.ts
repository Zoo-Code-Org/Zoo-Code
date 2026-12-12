import { openAiCodexOAuthManager } from "../../../integrations/openai-codex/oauth"
import { makeCreateMessageMetadata } from "../../../test-utils/api"
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream"
import { OpenAiCodexHandler } from "../openai-codex"
import { OpenAiNativeHandler } from "../openai-native"

const create = vi.hoisted(() => vi.fn<(body: Record<string, unknown>, options: unknown) => AsyncIterable<unknown>>())

vi.mock("openai", async () => {
	const { mockOpenAiResponsesClient } = await import("../../../test-utils/api")
	return mockOpenAiResponsesClient(create)
})

const apiModelId = "gpt-6.3-astra"

const reasoningCases = [
	{ selected: "low", native: "low", codex: "low" },
	{ selected: "max", native: "max", codex: "max" },
	{ selected: "none", native: "medium", codex: "low" },
	{ selected: undefined, native: "medium", codex: "low" },
] as const

describe(`${apiModelId} tool requests`, () => {
	beforeEach(() => {
		create.mockReset().mockImplementation(() =>
			asyncStreamFrom([
				{
					type: "response.output_item.done",
					item: { type: "function_call", call_id: "call_1", name: "list_files", arguments: "{}" },
				},
			]),
		)
	})

	afterEach(() => vi.restoreAllMocks())

	async function requestTool(handler: OpenAiNativeHandler | OpenAiCodexHandler) {
		const metadata = makeCreateMessageMetadata({
			tools: [
				{ type: "function", function: { name: "list_files", parameters: { type: "object", properties: {} } } },
			],
		})
		const chunks = await collectStream(
			handler.createMessage("System", [{ role: "user", content: "List files" }], metadata),
		)
		expect(chunks).toContainEqual({ type: "tool_call", id: "call_1", name: "list_files", arguments: "{}" })
		expect(create).toHaveBeenCalledTimes(1)
		return create.mock.calls[0]
	}

	it.each(reasoningCases)("Native sends effort $native for selection $selected", async ({ selected, native }) => {
		const handler = new OpenAiNativeHandler({
			apiModelId,
			openAiNativeApiKey: "test-key",
			reasoningEffort: selected,
		})
		const [body] = await requestTool(handler)
		expect(body).toMatchObject({
			model: apiModelId,
			max_output_tokens: 128_000,
			reasoning: { effort: native },
			tools: [{ type: "function", name: "list_files", strict: true }],
		})
		expect(body).not.toHaveProperty("temperature")
	})

	it.each(reasoningCases)("Codex sends effort $codex for selection $selected", async ({ selected, codex }) => {
		vi.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token")
		vi.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("test-account")
		const handler = new OpenAiCodexHandler({
			apiModelId,
			openAiCodexServiceTier: "priority",
			reasoningEffort: selected,
		})
		const [body, options] = await requestTool(handler)
		expect(body).toMatchObject({
			model: apiModelId,
			service_tier: "priority",
			reasoning: { effort: codex, context: "all_turns" },
			input: expect.arrayContaining([
				expect.objectContaining({
					type: "additional_tools",
					tools: [expect.objectContaining({ name: "list_files" })],
				}),
			]),
		})
		expect(options).toMatchObject({
			headers: { "x-openai-internal-codex-responses-lite": "true", "session-id": "test-task" },
		})
		expect(body).not.toHaveProperty("tools")
		expect(body).not.toHaveProperty("max_output_tokens")
	})
})

describe(`${apiModelId} usage accounting`, () => {
	afterEach(() => vi.restoreAllMocks())

	it("bills short-context token classes with 12h cache-write split at Astra rates", async () => {
		create.mockImplementation(() =>
			asyncStreamFrom([
				{
					type: "response.completed",
					response: {
						usage: {
							input_tokens: 50_000,
							output_tokens: 1_000,
							input_tokens_details: {
								cached_tokens: 30_000,
								cache_write_tokens: 10_000,
								cache_write_tokens_details: { ttl_12h_tokens: 4_000 },
							},
							output_tokens_details: { reasoning_tokens: 300 },
						},
					},
				},
			]),
		)
		const handler = new OpenAiNativeHandler({ apiModelId, openAiNativeApiKey: "test-key" })
		const chunks = await collectStream(handler.createMessage("System", [{ role: "user", content: "Hi" }]))
		const usage = chunks.find((chunk) => chunk.type === "usage")
		expect(usage).toMatchObject({
			inputTokens: 50_000,
			outputTokens: 1_000,
			cacheWriteTokens: 10_000,
			cacheWrite12hTokens: 4_000,
			cacheReadTokens: 30_000,
			reasoningTokens: 300,
		})
		// 6k x $10 + 4k x $20 + 30k x $0.40 + 10k x $8 + 1k x $40, per million tokens
		expect(usage?.totalCost).toBeCloseTo(0.272, 10)
		expect(chunks.filter((chunk) => chunk.type === "usage")).toHaveLength(1)
	})

	it("applies long-context rates above the 272K threshold", async () => {
		create.mockImplementation(() =>
			asyncStreamFrom([
				{
					type: "response.completed",
					response: {
						usage: {
							input_tokens: 300_000,
							output_tokens: 1_000,
							input_tokens_details: { cached_tokens: 100_000, cache_write_tokens: 30_000 },
						},
					},
				},
			]),
		)
		const handler = new OpenAiNativeHandler({ apiModelId, openAiNativeApiKey: "test-key" })
		const chunks = await collectStream(handler.createMessage("System", [{ role: "user", content: "Hi" }]))
		const usage = chunks.find((chunk) => chunk.type === "usage")
		expect(usage).toMatchObject({
			inputTokens: 300_000,
			outputTokens: 1_000,
			cacheWriteTokens: 30_000,
			cacheReadTokens: 100_000,
		})
		// 170k x $16 + 30k x $20 + 100k x $0.80 + 1k x $60, per million tokens
		expect(usage?.totalCost).toBeCloseTo(3.46, 10)
	})

	it("reports Codex subscription usage without per-token cost", async () => {
		vi.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token")
		vi.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("test-account")
		create.mockImplementation(() =>
			asyncStreamFrom([
				{
					type: "response.completed",
					response: {
						usage: {
							input_tokens: 40_000,
							output_tokens: 500,
							input_tokens_details: { cached_tokens: 25_000 },
							cache_write_tokens: 5_000,
							output_tokens_details: { reasoning_tokens: 300 },
						},
					},
				},
			]),
		)
		const handler = new OpenAiCodexHandler({ apiModelId })
		const chunks = await collectStream(handler.createMessage("System", [{ role: "user", content: "Hi" }]))
		const usage = chunks.find((chunk) => chunk.type === "usage")
		expect(usage).toMatchObject({
			inputTokens: 40_000,
			outputTokens: 500,
			cacheWriteTokens: 5_000,
			cacheReadTokens: 25_000,
			reasoningTokens: 300,
			totalCost: 0,
		})
	})
})
