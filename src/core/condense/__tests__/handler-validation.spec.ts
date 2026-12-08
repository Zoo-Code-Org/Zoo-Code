import type { ApiHandler } from "../../../api"
import type { ApiMessage } from "../../task-persistence/apiMessages"
import { summarizeConversation } from "../index"

vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: { instance: { captureContextCondensed: vi.fn() } },
}))

const messages: ApiMessage[] = [
	{ role: "user", content: "Start", ts: 1 },
	{ role: "assistant", content: "Working", ts: 2 },
	{ role: "user", content: "Continue", ts: 3 },
]

function createHandler() {
	return {
		getModel: () => ({
			id: "test-model",
			info: { contextWindow: 100_000, supportsImages: false, supportsPromptCache: false },
		}),
		getModelCacheScope: () => ({ urlScoped: false, keyScoped: false, authScoped: false }),
		countTokens: vi.fn(async () => 10),
		measureInputOverageChars: vi.fn(() => 0),
		createMessage: vi.fn<ApiHandler["createMessage"]>(() =>
			(async function* () {
				yield { type: "text" as const, text: "Summary" }
			})(),
		),
	} satisfies ApiHandler
}

describe("condensation handler validation", () => {
	it("accepts a valid handler and installs its summary", async () => {
		const handler = createHandler()
		const result = await summarizeConversation({ messages, apiHandler: handler, systemPrompt: "", taskId: "test" })

		expect(result.error).toBeUndefined()
		expect(result.summary).toBe("Summary")
		expect(handler.createMessage).toHaveBeenCalledOnce()
	})

	it("rejects a handler without message creation before calling its overage probe", async () => {
		const handler = createHandler()
		const { createMessage: omittedCreateMessage, ...invalidHandler } = handler
		invalidHandler.measureInputOverageChars.mockImplementation(() => {
			throw new Error("overage probe must not run for an invalid handler")
		})

		const result = await summarizeConversation({
			messages,
			// This double provides model/count/probe methods but deliberately omits createMessage to test its guard.
			apiHandler: invalidHandler as unknown as ApiHandler,
			systemPrompt: "",
			taskId: "test",
		})

		expect(result.error).toBeTruthy()
		expect(result.summary).toBe("")
		expect(result.messages).toEqual(messages)
		expect(invalidHandler.measureInputOverageChars).not.toHaveBeenCalled()
		expect(omittedCreateMessage).not.toHaveBeenCalled()
	})

	it("stops consuming the stream and reports an error when the abort signal fires", async () => {
		// Providers that never forward metadata.abortSignal to their SDK call
		// still end the summarize wait when the user cancels: the consumer loop
		// races each chunk against the signal and discards the partial summary.
		const handler = createHandler()
		const controller = new AbortController()
		let chunksPulled = 0
		handler.createMessage = vi.fn<ApiHandler["createMessage"]>(() =>
			(async function* () {
				for (let i = 0; i < 100; i++) {
					chunksPulled++
					yield { type: "text" as const, text: `chunk ${i} ` }
					// Yield to the event loop so the abort can land mid-stream.
					await new Promise((resolve) => setTimeout(resolve, 1))
				}
			})(),
		)

		const summarizing = summarizeConversation({
			messages,
			apiHandler: handler,
			systemPrompt: "",
			taskId: "test",
			abortSignal: controller.signal,
		})
		await new Promise((resolve) => setTimeout(resolve, 5))
		controller.abort()

		const result = await summarizing
		expect(result.error).toBeTruthy()
		expect(result.summary).toBe("")
		// The stream stopped long before its 100 chunks: the abort was observed
		// between chunks, not after the provider finished.
		expect(chunksPulled).toBeLessThan(100)
	})
})
