import { asyncStreamFrom, collectStream } from "../../../test-utils/stream"
import { OpenAiNativeHandler } from "../openai-native"

const create = vi.hoisted(() => vi.fn<(body: Record<string, unknown>, options: unknown) => AsyncIterable<unknown>>())

vi.mock("openai", async () => {
	const { mockOpenAiResponsesClient } = await import("../../../test-utils/api")
	return mockOpenAiResponsesClient(create)
})

const completedResponse = () =>
	asyncStreamFrom([
		{
			type: "response.completed",
			response: {
				usage: {
					input_tokens: 10,
					output_tokens: 5,
					input_tokens_details: { cached_tokens: 0 },
				},
			},
		},
	])

describe("GPT-6.2 Cyber Daybreak access program", () => {
	beforeEach(() => create.mockClear())
	afterEach(() => vi.restoreAllMocks())

	it("declares access_programs.cyber = daybreak_red on GPT-6.2 Cyber requests", async () => {
		create.mockImplementation(completedResponse)
		const handler = new OpenAiNativeHandler({ apiModelId: "gpt-6.2-cyber", openAiNativeApiKey: "test-key" })
		await collectStream(handler.createMessage("System", [{ role: "user", content: "Hi" }]))
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({ model: "gpt-6.2-cyber", access_programs: { cyber: "daybreak_red" } }),
			expect.anything(),
		)
	})

	it("omits access_programs for models outside the Daybreak program", async () => {
		create.mockImplementation(completedResponse)
		const handler = new OpenAiNativeHandler({ apiModelId: "gpt-6.3-astra", openAiNativeApiKey: "test-key" })
		await collectStream(handler.createMessage("System", [{ role: "user", content: "Hi" }]))
		expect(create).toHaveBeenCalled()
		for (const [body] of create.mock.calls) {
			expect(body.model).toBe("gpt-6.3-astra")
			expect(body.access_programs).toBeUndefined()
		}
	})
})
