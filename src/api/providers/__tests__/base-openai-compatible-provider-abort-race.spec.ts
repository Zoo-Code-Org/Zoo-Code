// npx vitest run api/providers/__tests__/base-openai-compatible-provider-abort-race.spec.ts

import { APIUserAbortError } from "openai"

import { type ModelInfo } from "@roo-code/types"

import { BaseOpenAiCompatibleProvider } from "../base-openai-compatible-provider"
import { clearAllMocks } from "../../../test-utils/reset"
import { flushMacrotasks } from "../../../test-utils/timers"

// Mock OpenAI so the stubbed SDK call can park and reject on command.
const { mockCreate } = vi.hoisted(() => ({ mockCreate: vi.fn() }))

vi.mock("openai", () => ({
	// Stands in for the SDK abort error: the late rejection below uses it.
	APIUserAbortError: class extends Error {
		constructor(message = "Request was aborted.") {
			super(message)
		}
	},
	default: vi.fn(function () {
		return {
			chat: {
				completions: {
					create: mockCreate,
				},
			},
		}
	}),
}))

const TEST_MODEL_INFO: ModelInfo = {
	maxTokens: 4096,
	contextWindow: 128000,
	supportsImages: false,
	supportsPromptCache: false,
	inputPrice: 0.5,
	outputPrice: 1.5,
}

// Create a concrete test implementation of the abstract base class
class TestOpenAiCompatibleProvider extends BaseOpenAiCompatibleProvider<"test-model"> {
	constructor(apiKey: string) {
		const testModels: Record<"test-model", ModelInfo> = {
			"test-model": TEST_MODEL_INFO,
		}

		super({
			providerName: "TestProvider",
			baseURL: "https://test.example.com/v1",
			defaultProviderModelId: "test-model",
			providerModels: testModels,
			apiKey,
		})
	}
}

describe("BaseOpenAiCompatibleProvider abort race", () => {
	beforeEach(() => {
		clearAllMocks()
	})

	it("settles on the caller's abort and catches the SDK rejection that lands after", async () => {
		// The SDK sleeps through a 429 backoff and ignores the signal: it parks here and
		// rejects only after completePrompt has already settled on the abort.
		let rejectSdk: (error: unknown) => void = () => {}
		const sdkSettlement = new Promise<never>((_resolve, reject) => {
			rejectSdk = reject
		})
		mockCreate.mockImplementation(() => sdkSettlement)

		const provider = new TestOpenAiCompatibleProvider("test-api-key")
		const controller = new AbortController()

		const unhandledRejections: unknown[] = []
		const onUnhandledRejection = (reason: unknown) => {
			unhandledRejections.push(reason)
		}
		process.on("unhandledRejection", onUnhandledRejection)

		try {
			const prompt = provider.completePrompt("hi", { abortSignal: controller.signal })
			controller.abort()

			// The race settles completePrompt on the abort, before the SDK wakes from its sleep.
			const error = await prompt.catch((caught: unknown) => caught)
			expect((error as Error).name).toBe("AbortError")
			expect((error as Error).message).toBe("The TestProvider request was aborted")

			// The losing SDK promise rejects only now, after completePrompt settled.
			const sdkAbort = new APIUserAbortError()
			rejectSdk(sdkAbort)

			// Cause change: the cause is the race's normalized abort error, not the SDK's late abort.
			expect((error as Error).cause).not.toBe(sdkAbort)
			expect(((error as Error).cause as Error).name).toBe("AbortError")

			// The late rejection must be provably caught: nothing reaches the runner unhandled.
			await flushMacrotasks() // let any unhandledRejection fire
			expect(unhandledRejections).toHaveLength(0)
		} finally {
			process.off("unhandledRejection", onUnhandledRejection)
		}
	})
})
