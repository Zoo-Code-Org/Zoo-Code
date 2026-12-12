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
		// The stream's second chunk stays pending until the test releases it, so
		// the abort is observed while next() is blocked — a consumer that only
		// checks the signal after next() resolves would hang instead.
		const handler = createHandler()
		const controller = new AbortController()
		let chunksPulled = 0
		let releaseSecondChunk: () => void = () => {}
		const secondChunkReleased = new Promise<void>((resolve) => {
			releaseSecondChunk = resolve
		})
		handler.createMessage = vi.fn<ApiHandler["createMessage"]>(() =>
			(async function* () {
				chunksPulled++
				yield { type: "text" as const, text: "chunk 0 " }
				// Hold the stream inside next() until the test releases it.
				await secondChunkReleased
				chunksPulled++
				yield { type: "text" as const, text: "chunk 1 " }
			})(),
		)

		const summarizing = summarizeConversation({
			messages,
			apiHandler: handler,
			systemPrompt: "",
			taskId: "test",
			abortSignal: controller.signal,
		})
		// Let the first chunk settle so the consumer is parked on the pending
		// second chunk when the abort fires.
		await new Promise((resolve) => setTimeout(resolve, 5))
		controller.abort()

		// The aborted summary resolves while the provider stream is still
		// pending: the result carries the original history and no summary.
		const result = await summarizing
		expect(result.error).toBeTruthy()
		expect(result.summary).toBe("")
		expect(result.messages).toEqual(messages)
		expect(chunksPulled).toBe(1)

		// Release the provider stream so the test leaves no dangling generator.
		releaseSecondChunk()
		await new Promise((resolve) => setTimeout(resolve, 5))
	})

	it("discards a summary when the abort lands during post-processing", async () => {
		// A cancel arriving while the folded-file context or token counting is
		// pending must not return a successful summary for an aborted condense:
		// the post-await re-check returns the original history and the abort
		// error instead.
		const handler = createHandler()
		const controller = new AbortController()
		// The token count is the post-processing await the abort lands during.
		let releaseCountTokens: () => void = () => {}
		const countTokensReleased = new Promise<void>((resolve) => {
			releaseCountTokens = resolve
		})
		handler.countTokens = vi.fn(async () => {
			await countTokensReleased
			return 10
		})

		const summarizing = summarizeConversation({
			messages,
			apiHandler: handler,
			systemPrompt: "",
			taskId: "test",
			abortSignal: controller.signal,
		})
		// Let the stream finish and the post-processing reach the token count.
		await new Promise((resolve) => setTimeout(resolve, 5))
		controller.abort()
		releaseCountTokens()

		const result = await summarizing
		expect(result.error).toBeTruthy()
		expect(result.summary).toBe("")
		expect(result.messages).toEqual(messages)
	})
})
