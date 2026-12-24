// npx vitest run src/api/providers/__tests__/zai.spec.ts

import OpenAI, { APIUserAbortError } from "openai"
import { Anthropic } from "@anthropic-ai/sdk"

import {
	type InternationalZAiModelId,
	type MainlandZAiModelId,
	internationalZAiDefaultModelId,
	mainlandZAiDefaultModelId,
	internationalZAiModels,
	mainlandZAiModels,
	ZAI_DEFAULT_TEMPERATURE,
	getZAiModels,
} from "@roo-code/types"

import { ZAiHandler } from "../zai"
import { asyncStreamFrom } from "../../../test-utils/stream"
import { clearAllMocks } from "../../../test-utils/reset"
import { captureError } from "../../../test-utils/errors"
import { MAX_TIMEOUT_MS } from "../utils/abort-signal"

vitest.mock("openai", () => {
	const createMock = vitest.fn()
	return {
		// Named export consumed by the provider for abort-error normalization
		APIUserAbortError: class extends Error {},
		default: vitest.fn(function () {
			return { chat: { completions: { create: createMock } } }
		}),
	}
})

describe("ZAiHandler", () => {
	let handler: ZAiHandler
	let mockCreate: any

	beforeEach(() => {
		clearAllMocks()
		mockCreate = (OpenAI as unknown as any)().chat.completions.create
	})

	describe("International Z AI", () => {
		beforeEach(() => {
			handler = new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "international_coding" })
		})

		it("should use the correct international Z AI base URL", () => {
			new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "international_coding" })
			expect(OpenAI).toHaveBeenCalledWith(
				expect.objectContaining({
					baseURL: "https://api.z.ai/api/coding/paas/v4",
				}),
			)
		})

		it("should use the provided API key for international", () => {
			const zaiApiKey = "test-zai-api-key"
			new ZAiHandler({ zaiApiKey, zaiApiLine: "international_coding" })
			expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: zaiApiKey }))
		})

		it("should return international default model when no model is specified", () => {
			const model = handler.getModel()
			expect(model.id).toBe(internationalZAiDefaultModelId)
			expect(model.info).toEqual(internationalZAiModels[internationalZAiDefaultModelId])
		})

		it("should return specified international model when valid model is provided", () => {
			const testModelId: InternationalZAiModelId = "glm-4.5-air"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(internationalZAiModels[testModelId])
		})

		it("should return GLM-4.6 international model with correct configuration", () => {
			const testModelId: InternationalZAiModelId = "glm-4.6"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(internationalZAiModels[testModelId])
			expect(model.info.contextWindow).toBe(200_000)
		})

		it("should return GLM-4.7 international model with thinking support", () => {
			const testModelId: InternationalZAiModelId = "glm-4.7"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(internationalZAiModels[testModelId])
			expect(model.info.contextWindow).toBe(200_000)
			expect(model.info.supportsReasoningEffort).toEqual(["disable", "medium"])
			expect(model.info.reasoningEffort).toBe("medium")
			expect(model.info.preserveReasoning).toBe(true)
		})

		it("should return GLM-5.1 international model with thinking support and 128k max output", () => {
			const testModelId: InternationalZAiModelId = "glm-5.1"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(internationalZAiModels[testModelId])
			expect(model.info.contextWindow).toBe(200_000)
			expect(model.info.maxTokens).toBe(131_072)
			expect(model.info.supportsReasoningEffort).toEqual(["disable", "medium"])
			expect(model.info.reasoningEffort).toBe("medium")
			expect(model.info.preserveReasoning).toBe(true)
			expect(model.info.supportsImages).toBe(false)
		})

		it("should return GLM-5.2 international model with High/Max effort tiers and 1M context", () => {
			const testModelId: InternationalZAiModelId = "glm-5.2"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(internationalZAiModels[testModelId])
			expect(model.info.contextWindow).toBe(1_000_000)
			expect(model.info.maxTokens).toBe(131_072)
			expect(model.info.supportsReasoningEffort).toEqual(["disable", "high", "max"])
			expect(model.info.reasoningEffort).toBe("high")
			expect(model.info.preserveReasoning).toBe(true)
			expect(model.info.supportsMaxTokens).toBe(true)
			expect(model.info.inputPrice).toBe(1.4)
			expect(model.info.outputPrice).toBe(4.4)
			expect(model.info.cacheReadsPrice).toBe(0.26)
		})

		it("should expose GLM-5.3 for the international Coding Plan with official pricing", () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe("glm-5.3")
			expect(model.info).toMatchObject({
				contextWindow: 1_000_000,
				maxTokens: 131_072,
				supportsImages: false,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				supportsReasoningEffort: ["low", "high", "max"],
				requiredReasoningEffort: true,
				reasoningEffort: "max",
				preserveReasoning: true,
				defaultTemperature: 1,
			})
			expect(model.info.inputPrice).toBe(1.4)
			expect(model.info.outputPrice).toBe(4.4)
			expect(model.info.cacheReadsPrice).toBe(0.26)
		})

		it("should expose GLM-5.4 for the international Coding Plan with a 1M context window", () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.4",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe("glm-5.4")
			// Regression: an unknown GLM id fell back to openAiModelInfoSaneDefaults
			// (128k), which made auto-condense fire at ~1/8 of the real window.
			// GLM-5.4 overrides the GLM-5.3 profile's supportsImages: false.
			expect(model.info).toMatchObject({
				contextWindow: 1_000_000,
				maxTokens: 131_072,
				supportsImages: true,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				supportsReasoningEffort: ["low", "high", "max"],
				requiredReasoningEffort: true,
				reasoningEffort: "max",
				preserveReasoning: true,
				defaultTemperature: 1,
			})
			// GLM-5.4 has no published per-token pricing; GLM-5.3 pricing is provisional.
			expect(model.info.inputPrice).toBe(1.4)
			expect(model.info.outputPrice).toBe(4.4)
			expect(model.info.cacheReadsPrice).toBe(0.26)
		})

		it("should expose multimodal GLM-5.3-Flash for the international Coding Plan", () => {
			const model = new ZAiHandler({
				apiModelId: "glm-5.3-flash",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			}).getModel()

			expect(model.id).toBe("glm-5.3-flash")
			expect(model.info).toMatchObject({
				contextWindow: 1_000_000,
				maxTokens: 131_072,
				supportsImages: true,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				supportsReasoningEffort: ["low", "high", "max"],
				requiredReasoningEffort: true,
				reasoningEffort: "max",
				preserveReasoning: true,
				defaultTemperature: 1,
				inputPrice: 0.15,
				outputPrice: 0.5,
				cacheReadsPrice: 0.03,
			})
		})

		it("should return GLM-5-Turbo international model with thinking support", () => {
			const testModelId: InternationalZAiModelId = "glm-5-turbo"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(internationalZAiModels[testModelId])
			expect(model.info.contextWindow).toBe(202_752)
			expect(model.info.maxTokens).toBe(131_072)
			expect(model.info.supportsReasoningEffort).toEqual(["disable", "medium"])
			expect(model.info.reasoningEffort).toBe("medium")
			expect(model.info.preserveReasoning).toBe(true)
		})

		it("should return GLM-4.5v international model with vision support", () => {
			const testModelId: InternationalZAiModelId = "glm-4.5v"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(internationalZAiModels[testModelId])
			expect(model.info.supportsImages).toBe(true)
			expect(model.info.maxTokens).toBe(16_384)
			expect(model.info.contextWindow).toBe(131_072)
		})
	})

	describe("China Z AI", () => {
		beforeEach(() => {
			handler = new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "china_coding" })
		})

		it("should use the correct China Z AI base URL", () => {
			new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "china_coding" })
			expect(OpenAI).toHaveBeenCalledWith(
				expect.objectContaining({ baseURL: "https://open.bigmodel.cn/api/coding/paas/v4" }),
			)
		})

		it("should use the provided API key for China", () => {
			const zaiApiKey = "test-zai-api-key"
			new ZAiHandler({ zaiApiKey, zaiApiLine: "china_coding" })
			expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: zaiApiKey }))
		})

		it("should return China default model when no model is specified", () => {
			const model = handler.getModel()
			expect(model.id).toBe(mainlandZAiDefaultModelId)
			expect(model.info).toEqual(mainlandZAiModels[mainlandZAiDefaultModelId])
		})

		it("should return specified China model when valid model is provided", () => {
			const testModelId: MainlandZAiModelId = "glm-4.5-air"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "china_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(mainlandZAiModels[testModelId])
		})

		it("should return GLM-4.6 China model with correct configuration", () => {
			const testModelId: MainlandZAiModelId = "glm-4.6"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "china_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(mainlandZAiModels[testModelId])
			expect(model.info.contextWindow).toBe(204_800)
		})

		it("should return GLM-4.5v China model with vision support", () => {
			const testModelId: MainlandZAiModelId = "glm-4.5v"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "china_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(mainlandZAiModels[testModelId])
			expect(model.info.supportsImages).toBe(true)
			expect(model.info.maxTokens).toBe(16_384)
			expect(model.info.contextWindow).toBe(131_072)
		})

		it("should return GLM-5.1 China model with thinking support and 128k max output", () => {
			const testModelId: MainlandZAiModelId = "glm-5.1"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "china_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(mainlandZAiModels[testModelId])
			expect(model.info.contextWindow).toBe(204_800)
			expect(model.info.maxTokens).toBe(131_072)
			expect(model.info.supportsReasoningEffort).toEqual(["disable", "medium"])
			expect(model.info.reasoningEffort).toBe("medium")
			expect(model.info.preserveReasoning).toBe(true)
			expect(model.info.supportsImages).toBe(false)
		})

		it("should return GLM-5.2 China model with High/Max effort tiers and 1M context", () => {
			const testModelId: MainlandZAiModelId = "glm-5.2"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "china_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(mainlandZAiModels[testModelId])
			expect(model.info.contextWindow).toBe(1_000_000)
			expect(model.info.maxTokens).toBe(131_072)
			expect(model.info.supportsReasoningEffort).toEqual(["disable", "high", "max"])
			expect(model.info.reasoningEffort).toBe("high")
			expect(model.info.preserveReasoning).toBe(true)
			expect(model.info.supportsMaxTokens).toBe(true)
			expect(model.info.inputPrice).toBe(0.68)
			expect(model.info.outputPrice).toBe(2.28)
			expect(model.info.cacheReadsPrice).toBe(0.13)
		})

		it("should expose GLM-5.3 for the China Coding Plan", () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "china_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe("glm-5.3")
			expect(model.info.supportsReasoningEffort).toEqual(["low", "high", "max"])
			expect(model.info.requiredReasoningEffort).toBe(true)
			expect(model.info.reasoningEffort).toBe("max")
			expect(model.info.inputPrice).toBe(0.68)
			expect(model.info.outputPrice).toBe(2.28)
			expect(model.info.cacheReadsPrice).toBe(0.13)
		})

		it("should expose GLM-5.3-Flash for the China Coding Plan", () => {
			const model = new ZAiHandler({
				apiModelId: "glm-5.3-flash",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "china_coding",
			}).getModel()

			expect(model.id).toBe("glm-5.3-flash")
			expect(model.info.supportsImages).toBe(true)
			expect(model.info.supportsReasoningEffort).toEqual(["low", "high", "max"])
			expect(model.info.requiredReasoningEffort).toBe(true)
			expect(model.info.inputPrice).toBe(0.075)
			expect(model.info.outputPrice).toBe(0.25)
			expect(model.info.cacheReadsPrice).toBe(0.015)
		})

		it("should return GLM-4.7 China model with thinking support", () => {
			const testModelId: MainlandZAiModelId = "glm-4.7"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "china_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(mainlandZAiModels[testModelId])
			expect(model.info.contextWindow).toBe(204_800)
			expect(model.info.supportsReasoningEffort).toEqual(["disable", "medium"])
			expect(model.info.reasoningEffort).toBe("medium")
			expect(model.info.preserveReasoning).toBe(true)
		})

		it("should return GLM-5-Turbo China model with thinking support", () => {
			const testModelId: MainlandZAiModelId = "glm-5-turbo"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "china_coding",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(mainlandZAiModels[testModelId])
			expect(model.info.contextWindow).toBe(202_752)
			expect(model.info.maxTokens).toBe(131_072)
			expect(model.info.supportsReasoningEffort).toEqual(["disable", "medium"])
			expect(model.info.reasoningEffort).toBe("medium")
			expect(model.info.preserveReasoning).toBe(true)
		})
	})

	describe("International API", () => {
		beforeEach(() => {
			handler = new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "international_api" })
		})

		it("should use the correct international API base URL", () => {
			new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "international_api" })
			expect(OpenAI).toHaveBeenCalledWith(
				expect.objectContaining({
					baseURL: "https://api.z.ai/api/paas/v4",
				}),
			)
		})

		it("should use the provided API key for international API", () => {
			const zaiApiKey = "test-zai-api-key"
			new ZAiHandler({ zaiApiKey, zaiApiLine: "international_api" })
			expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: zaiApiKey }))
		})

		it("should return international default model when no model is specified", () => {
			const model = handler.getModel()
			expect(model.id).toBe(internationalZAiDefaultModelId)
			expect(model.info).toEqual(internationalZAiModels[internationalZAiDefaultModelId])
		})

		it("should return specified international model when valid model is provided", () => {
			const testModelId: InternationalZAiModelId = "glm-4.5-air"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_api",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(internationalZAiModels[testModelId])
		})

		it("should expose GLM-5.3 on the international API", () => {
			expect(getZAiModels("international_api")).toHaveProperty("glm-5.3")
			expect(getZAiModels("international_api")).toHaveProperty("glm-5.3-flash")
			expect(getZAiModels("international_api")).toHaveProperty("glm-5.3-flashx")
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_api",
			})
			expect(handlerWithModel.getModel().id).toBe("glm-5.3")
		})

		it("should expose GLM-5.4 on the international API with its full context window", () => {
			expect(getZAiModels("international_api")).toHaveProperty("glm-5.4")
			const model = new ZAiHandler({
				apiModelId: "glm-5.4",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_api",
			}).getModel()
			expect(model.id).toBe("glm-5.4")
			expect(model.info.contextWindow).toBe(1_000_000)
		})
	})

	describe("China API", () => {
		beforeEach(() => {
			handler = new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "china_api" })
		})

		it("should use the correct China API base URL", () => {
			new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "china_api" })
			expect(OpenAI).toHaveBeenCalledWith(
				expect.objectContaining({
					baseURL: "https://open.bigmodel.cn/api/paas/v4",
				}),
			)
		})

		it("should use the provided API key for China API", () => {
			const zaiApiKey = "test-zai-api-key"
			new ZAiHandler({ zaiApiKey, zaiApiLine: "china_api" })
			expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: zaiApiKey }))
		})

		it("should return China default model when no model is specified", () => {
			const model = handler.getModel()
			expect(model.id).toBe(mainlandZAiDefaultModelId)
			expect(model.info).toEqual(mainlandZAiModels[mainlandZAiDefaultModelId])
		})

		it("should return specified China model when valid model is provided", () => {
			const testModelId: MainlandZAiModelId = "glm-4.5-air"
			const handlerWithModel = new ZAiHandler({
				apiModelId: testModelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "china_api",
			})
			const model = handlerWithModel.getModel()
			expect(model.id).toBe(testModelId)
			expect(model.info).toEqual(mainlandZAiModels[testModelId])
		})

		it("should not expose Coding Plan-only models", () => {
			expect(getZAiModels("china_api")).not.toHaveProperty("glm-5.3")
			expect(getZAiModels("china_api")).not.toHaveProperty("glm-5.3-flash")
			expect(getZAiModels("china_api")).not.toHaveProperty("glm-5.3-flashx")
			expect(getZAiModels("china_api")).not.toHaveProperty("glm-5.4")
		})
	})

	describe("Default behavior", () => {
		it("should default to international when no zaiApiLine is specified", () => {
			const handlerDefault = new ZAiHandler({ zaiApiKey: "test-zai-api-key" })
			expect(OpenAI).toHaveBeenCalledWith(
				expect.objectContaining({
					baseURL: "https://api.z.ai/api/coding/paas/v4",
				}),
			)

			const model = handlerDefault.getModel()
			expect(model.id).toBe(internationalZAiDefaultModelId)
			expect(model.info).toEqual(internationalZAiModels[internationalZAiDefaultModelId])
		})

		it("should use 'not-provided' as default API key when none is specified", () => {
			new ZAiHandler({ zaiApiLine: "international_coding" })
			expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "not-provided" }))
		})
	})

	describe("API Methods", () => {
		beforeEach(() => {
			handler = new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "international_coding" })
		})

		it("completePrompt method should return text from Z AI API", async () => {
			const expectedResponse = "This is a test response from Z AI"
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: expectedResponse } }] })
			const result = await handler.completePrompt("test prompt")
			expect(result).toBe(expectedResponse)
		})

		it("should handle errors in completePrompt", async () => {
			const errorMessage = "Z AI API error"
			mockCreate.mockRejectedValueOnce(new Error(errorMessage))
			await expect(handler.completePrompt("test prompt")).rejects.toThrow(
				`Z.ai completion error: ${errorMessage}`,
			)
		})

		it("createMessage should yield text content from stream", async () => {
			const testContent = "This is test content from Z AI stream"

			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([{ choices: [{ delta: { content: testContent } }] }]),
			)

			const stream = handler.createMessage("system prompt", [])
			const firstChunk = await stream.next()

			expect(firstChunk.done).toBe(false)
			expect(firstChunk.value).toEqual({ type: "text", text: testContent })
		})

		it("createMessage should yield usage data from stream", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [{ delta: {} }],
						usage: { prompt_tokens: 10, completion_tokens: 20 },
					},
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const firstChunk = await stream.next()

			expect(firstChunk.done).toBe(false)
			expect(firstChunk.value).toMatchObject({ type: "usage", inputTokens: 10, outputTokens: 20 })
		})

		it("createMessage should pass correct parameters to Z AI client", async () => {
			const modelId: InternationalZAiModelId = "glm-4.5"
			const modelInfo = internationalZAiModels[modelId]
			const handlerWithModel = new ZAiHandler({
				apiModelId: modelId,
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const systemPrompt = "Test system prompt for Z AI"
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Test message for Z AI" }]

			const messageGenerator = handlerWithModel.createMessage(systemPrompt, messages)
			await messageGenerator.next()

			// Centralized 20% cap should apply to OpenAI-compatible providers like Z AI
			const expectedMaxTokens = Math.min(modelInfo.maxTokens, Math.ceil(modelInfo.contextWindow * 0.2))

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: modelId,
					max_tokens: expectedMaxTokens,
					temperature: ZAI_DEFAULT_TEMPERATURE,
					messages: expect.arrayContaining([{ role: "system", content: systemPrompt }]),
					stream: true,
					stream_options: { include_usage: true },
				}),
				undefined,
			)
		})
	})

	describe("abort signal wiring", () => {
		beforeEach(() => {
			handler = new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "international_coding" })
		})

		it("createMessage should bridge the abort signal on the GLM thinking path", async () => {
			const thinkingHandler = new ZAiHandler({
				apiModelId: "glm-4.7",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const controller = new AbortController()
			// Pattern: base-openai-compatible-provider.spec.ts "should bridge the metadata abort signal
			// into the client request". The base bridges the caller signal, so the SDK sees a
			// request-owned signal; the request is parked so the abort lands while it is pending.
			let markRequestSent: (() => void) | undefined
			const requestSent = new Promise<void>((resolve) => {
				markRequestSent = resolve
			})
			mockCreate.mockImplementationOnce(() => {
				markRequestSent?.()
				// Keep the request in flight so the cancellation lands while it is pending.
				return new Promise<never>(() => {})
			})

			const stream = thinkingHandler.createMessage("system prompt", [], {
				taskId: "test-task",
				abortSignal: controller.signal,
			})
			const iteration = stream.next()
			void iteration.catch(() => {})
			await requestSent
			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({ model: "glm-4.7", thinking: { type: "enabled" } }),
				expect.anything(),
			)
			const requestOptions = mockCreate.mock.calls[0]?.[1]
			const sdkSignal = requestOptions?.signal
			// Assertion a: the SDK receives a request-owned signal, not the caller signal.
			expect(sdkSignal).toBeInstanceOf(AbortSignal)
			expect(sdkSignal).not.toBe(controller.signal)
			// Assertion b: aborting the caller while the request is pending aborts the SDK signal.
			controller.abort()
			expect(sdkSignal?.aborted).toBe(true)
			// Assertion c: the path settles as an abort once the caller cancels mid-request.
			const rejection: unknown = await iteration.catch((error: unknown) => error)
			expect(rejection instanceof Error ? rejection.name : undefined).toBe("AbortError")
		})

		it("createMessage should bridge the abort signal for non-thinking models via the base path", async () => {
			const plainHandler = new ZAiHandler({
				apiModelId: "glm-4.6",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const controller = new AbortController()
			// Pattern: base-openai-compatible-provider.spec.ts "should bridge the metadata abort signal
			// into the client request". The base bridges the caller signal, so the SDK sees a
			// request-owned signal; the request is parked so the abort lands while it is pending.
			let markRequestSent: (() => void) | undefined
			const requestSent = new Promise<void>((resolve) => {
				markRequestSent = resolve
			})
			mockCreate.mockImplementationOnce(() => {
				markRequestSent?.()
				// Keep the request in flight so the cancellation lands while it is pending.
				return new Promise<never>(() => {})
			})

			const stream = plainHandler.createMessage("system prompt", [], {
				taskId: "test-task",
				abortSignal: controller.signal,
			})
			const iteration = stream.next()
			void iteration.catch(() => {})
			await requestSent
			expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: "glm-4.6" }), expect.anything())
			const requestOptions = mockCreate.mock.calls[0]?.[1]
			const sdkSignal = requestOptions?.signal
			// Assertion a: the SDK receives a request-owned signal, not the caller signal.
			expect(sdkSignal).toBeInstanceOf(AbortSignal)
			expect(sdkSignal).not.toBe(controller.signal)
			// Assertion b: aborting the caller while the request is pending aborts the SDK signal.
			controller.abort()
			expect(sdkSignal?.aborted).toBe(true)
			// Assertion c: the path settles as an abort once the caller cancels mid-request.
			const rejection: unknown = await iteration.catch((error: unknown) => error)
			expect(rejection instanceof Error ? rejection.name : undefined).toBe("AbortError")
		})

		it("forwards the caller deadline into the Z AI thinking-route SDK request", async () => {
			// Deadline forwarding moved from #2801: u2 owns the thinking-route request shape.
			// The thinking route hands createMessage's request config to the SDK unchanged, so the
			// caller deadline must reach it there. The base createStream re-derives the timeout and
			// would hide the gap, which is why this asserts on the subclass forwarding path.
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-4.7",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))
			const messageGenerator = handlerWithModel.createMessage("system prompt", [], {
				taskId: "test-task",
				timeoutMs: 30000,
			})
			await messageGenerator.next()
			expect(mockCreate.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ timeout: 30000 }))
		})

		it("createMessage should reject before any request when the abort signal is already aborted", async () => {
			const controller = new AbortController()
			controller.abort()

			await expect(async () => {
				for await (const _ of handler.createMessage("system prompt", [], {
					taskId: "test-task",
					abortSignal: controller.signal,
				})) {
					// consume
				}
			}).rejects.toMatchObject({ name: "AbortError", message: "This operation was aborted" })
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it("createMessage should normalize the SDK APIUserAbortError on the thinking path", async () => {
			const thinkingHandler = new ZAiHandler({
				apiModelId: "glm-4.7",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			mockCreate.mockImplementationOnce(() => {
				throw new APIUserAbortError()
			})

			const result = await captureError(
				(async () => {
					for await (const _ of thinkingHandler.createMessage("system prompt", [])) {
						// consume
					}
				})(),
			)

			expect(result.name).toBe("AbortError")
			expect(result.message).toBe("The Z.ai request was aborted")
			expect(result.message.endsWith("aborted")).toBe(true)
		})

		it("createMessage should normalize a rejected-Promise APIUserAbortError on the thinking path", async () => {
			const thinkingHandler = new ZAiHandler({
				apiModelId: "glm-4.7",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			// The awaited request creation rejects (the SDK's pre-abort shape);
			// normalization must catch it, not only synchronous throws.
			mockCreate.mockRejectedValueOnce(new APIUserAbortError())

			const result = await captureError(
				(async () => {
					for await (const _ of thinkingHandler.createMessage("system prompt", [])) {
						// consume
					}
				})(),
			)

			expect(result.name).toBe("AbortError")
			expect(result.message).toBe("The Z.ai request was aborted")
		})

		it("createMessage should wrap a non-abort thinking-path creation failure exactly once", async () => {
			const thinkingHandler = new ZAiHandler({
				apiModelId: "glm-4.7",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			// The thinking override used to normalize the failure itself and the base
			// createMessage normalized it again on top: doubled prefix, doubled log line.
			mockCreate.mockRejectedValueOnce(new Error("boom"))
			const errorLog = vitest.spyOn(console, "error").mockImplementation(() => {})

			// captureError throws when the operation resolves instead of rejecting - the very contract
			// violation this test exists to catch - so the restoration has to span the await: a restoring
			// finally that starts after it leaks the console.error spy into whichever test runs next.
			let result: Error
			try {
				result = await captureError(
					(async () => {
						for await (const _ of thinkingHandler.createMessage("system prompt", [])) {
							// consume
						}
					})(),
				)
				expect(result.message).toBe("Z.ai completion error: boom")
				expect(errorLog).toHaveBeenCalledTimes(1)
			} finally {
				errorLog.mockRestore()
			}
		})

		it("createMessage leaves no console.error spy installed when the mocked create resolves", async () => {
			const thinkingHandler = new ZAiHandler({
				apiModelId: "glm-4.7",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			// The resolving shape: an empty async iterable satisfies the stream loop and rejects nothing,
			// so the only failure left is captureError's own "expected a rejection" assertion.
			mockCreate.mockResolvedValueOnce((async function* () {})())
			const errorLog = vitest.spyOn(console, "error").mockImplementation(() => {})
			let failure: Error | undefined
			try {
				failure = await captureError(
					(async () => {
						for await (const _ of thinkingHandler.createMessage("system prompt", [])) {
							// consume
						}
					})(),
				)
			} catch (error) {
				failure = error instanceof Error ? error : new Error(String(error))
			} finally {
				errorLog.mockRestore()
			}
			expect(failure?.message).toBe("Expected the operation to reject")
			expect(vitest.isMockFunction(console.error), "the spy must not outlive its own test").toBe(false)
		})

		it("createMessage should normalize an abort error raised during stream iteration on the thinking path", async () => {
			const thinkingHandler = new ZAiHandler({
				apiModelId: "glm-4.7",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			mockCreate.mockImplementationOnce(() =>
				(async function* () {
					yield { choices: [{ delta: { content: "partial" } }] }
					throw new APIUserAbortError()
				})(),
			)

			const result = await captureError(
				(async () => {
					for await (const _ of thinkingHandler.createMessage("system prompt", [])) {
						// consume
					}
				})(),
			)

			// The thinking path inherits stream iteration from the base provider; a
			// mid-stream abort must normalize to the Task.ts contract shape.
			expect(result.name).toBe("AbortError")
			expect(result.message).toBe("The Z.ai request was aborted")
			expect(result.message.endsWith("aborted")).toBe(true)
		})

		it("completePrompt should bridge the abort signal into the client request", async () => {
			const controller = new AbortController()
			// Pattern: base-openai-compatible-provider.spec.ts "should merge the completePrompt abort
			// signal and timeoutMs into one request signal". The base bridges the caller signal, so the
			// SDK sees a request-owned signal; the call is parked so the abort lands while it is pending.
			let releaseCreate = () => {}
			const createGate = new Promise<void>((resolve) => {
				releaseCreate = resolve
			})
			mockCreate.mockImplementationOnce(async () => {
				await createGate
				return { choices: [{ message: { content: "response" } }] }
			})

			const resultPromise = handler.completePrompt("test prompt", { abortSignal: controller.signal })
			await vi.waitFor(() => expect(mockCreate).toHaveBeenCalled())
			const requestOptions = mockCreate.mock.calls.at(-1)?.[1]
			// Assertion a: the SDK receives a request-owned signal, not the caller signal.
			expect(requestOptions?.signal).toBeInstanceOf(AbortSignal)
			expect(requestOptions?.signal).not.toBe(controller.signal)
			// Assertion b: aborting the caller while the request is pending aborts the SDK signal.
			controller.abort()
			await vi.waitFor(() => expect(requestOptions?.signal?.aborted).toBe(true))
			// Assertion c: releasing the parked call lets the base raise the abort contract.
			releaseCreate()
			const rejection: unknown = await resultPromise.catch((error: unknown) => error)
			expect(rejection instanceof Error ? rejection.name : undefined).toBe("AbortError")
		})

		it("completePrompt should reject before any request when the signal is already aborted", async () => {
			const controller = new AbortController()
			controller.abort()

			await expect(
				handler.completePrompt("test prompt", { abortSignal: controller.signal }),
			).rejects.toMatchObject({
				name: "AbortError",
				message: "This operation was aborted",
			})
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it("completePrompt should normalize the SDK APIUserAbortError", async () => {
			mockCreate.mockImplementationOnce(() => {
				throw new APIUserAbortError()
			})

			const result = await captureError(handler.completePrompt("test prompt"))

			expect(result.name).toBe("AbortError")
			expect(result.message).toBe("The Z.ai request was aborted")
		})

		it("completePrompt should cap an oversized timeoutMs before handing it to the SDK", async () => {
			// GLM-5.3 has its own completePrompt path; other models delegate to the base
			// provider, so the override is what this test has to exercise.
			const h53 = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

			await h53.completePrompt("test prompt", { timeoutMs: MAX_TIMEOUT_MS + 1 })

			const requestOptions = mockCreate.mock.calls.at(-1)?.[1]
			// Same capped normalization as the merged abort signal: uncapped, the SDK timer
			// clamps the delay to ~1 ms and aborts the request almost immediately.
			expect(requestOptions?.timeout).toBe(MAX_TIMEOUT_MS)
		})

		it("completePrompt should omit the request timeout for a non-finite timeoutMs", async () => {
			const h53 = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

			await h53.completePrompt("test prompt", { timeoutMs: Number.POSITIVE_INFINITY })

			// Infinity satisfies a bare `> 0` check but is not a legal timer delay, so it has
			// to mean "no explicit timeout" and leave the request config unset.
			expect(mockCreate).toHaveBeenCalledWith(expect.anything(), undefined)
		})

		it("glm-5.3 completePrompt should cancel the in-flight request when the caller signal aborts", async () => {
			const h53 = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const controller = new AbortController()
			// Emulate the OpenAI SDK: the pending request rejects when its signal aborts.
			mockCreate.mockImplementationOnce(
				async (_params: unknown, options?: { signal?: AbortSignal; timeout?: number }) => {
					await new Promise<void>((resolve) => {
						if (options?.signal?.aborted) {
							resolve()
						} else {
							options?.signal?.addEventListener("abort", () => resolve(), { once: true })
						}
					})
					throw new APIUserAbortError()
				},
			)

			const requestPromise = h53.completePrompt("prompt", { abortSignal: controller.signal, timeoutMs: 5000 })
			await vi.waitFor(() => expect(mockCreate).toHaveBeenCalled())
			const requestCall = mockCreate.mock.calls.at(-1)
			const requestOptions = requestCall?.[1]
			// The merged signal follows the caller's own stop, and it does so long before the five-second
			// deadline, so a provider that forwarded only the timeout signal fails here.
			expect(requestOptions?.signal?.aborted).toBe(false)
			controller.abort()
			expect(requestOptions?.signal?.aborted).toBe(true)

			const result = await captureError(requestPromise)
			expect(result.name).toBe("AbortError")
			expect(result.message).toBe("The Z.ai request was aborted")
			expect(requestCall?.[0]).toEqual(
				expect.objectContaining({ model: "glm-5.3", thinking: { type: "enabled", clear_thinking: false } }),
			)
			// A positive timeoutMs must be forwarded as the per-request SDK timeout.
			expect(requestOptions?.timeout).toBe(5000)
		})

		it("glm-5.3 completePrompt discards an answer that arrives after the caller cancelled", async () => {
			const h53 = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const controller = new AbortController()
			// The GLM endpoint answered, and the answer arrived after the caller had already
			// cancelled: the provider must not turn a cancelled request into a completed prompt.
			// The answer is resolved first and the stop is queued behind it: the answer wins the
			// request race, so only the post-response signal check can keep it from being reported
			// as completed.
			let resolveAnswer: (value: unknown) => void = () => {}
			mockCreate.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveAnswer = resolve
					}),
			)

			const answered = h53.completePrompt("prompt", { abortSignal: controller.signal })
			resolveAnswer({ choices: [{ message: { role: "assistant", content: "late answer" } }] })
			queueMicrotask(() => controller.abort())
			const failure = await answered.then(
				(): unknown => null,
				(error: unknown) => error,
			)

			expect((failure as Error)?.name, JSON.stringify(failure)).toBe("AbortError")
			expect(String((failure as Error)?.message)).toContain("request was aborted")
		})

		it("glm-5.3 completePrompt should normalize the SDK APIUserAbortError", async () => {
			const h53 = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			mockCreate.mockImplementationOnce(() => {
				throw new APIUserAbortError()
			})

			const result = await captureError(h53.completePrompt("prompt"))

			expect(result.name).toBe("AbortError")
			expect(result.message).toBe("The Z.ai request was aborted")
		})

		it("glm-5.3 completePrompt should omit the request timeout when timeoutMs is zero", async () => {
			const h53 = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

			await expect(h53.completePrompt("prompt", { timeoutMs: 0 })).resolves.toBe("response")

			// Values <= 0 mean "no explicit timeout": with no caller signal either,
			// the built request config is empty and nothing is forwarded to the SDK.
			expect(mockCreate.mock.calls.at(-1)?.[1]).toBeUndefined()
		})

		// The pre-aborted guard in the glm-5.3 override is its own: the shared
		// pre-aborted test above uses the default glm-4.7 model, which delegates to
		// super.completePrompt, so it never reaches this override's throwIfAborted.
		it("glm-5.3 completePrompt should reject before any request when the signal is already aborted", async () => {
			const h53 = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			const controller = new AbortController()
			controller.abort()

			await expect(h53.completePrompt("prompt", { abortSignal: controller.signal })).rejects.toMatchObject({
				name: "AbortError",
				message: "This operation was aborted",
			})
			expect(mockCreate).not.toHaveBeenCalled()
		})

		// A timeout with no caller abort must stay a TimeoutError: the caller signal is
		// absent, so only the merged request signal carries a TimeoutError reason, and the
		// override's own catch is what classifies it.
		it("glm-5.3 completePrompt should classify a timeout-only abort as TimeoutError", async () => {
			const h53 = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})
			let capturedOptions: { signal?: AbortSignal; timeout?: number } | undefined
			mockCreate.mockImplementationOnce(
				async (_params: unknown, options?: { signal?: AbortSignal; timeout?: number }) => {
					capturedOptions = options
					await new Promise<void>((resolve) => {
						if (options?.signal?.aborted) {
							resolve()
						} else {
							options?.signal?.addEventListener("abort", () => resolve(), { once: true })
						}
					})
					throw new APIUserAbortError()
				},
			)

			const requestPromise = h53.completePrompt("prompt", { timeoutMs: 50 })
			const resultPromise = captureError(requestPromise)

			await vi.waitFor(() => expect(capturedOptions?.signal?.aborted).toBe(true))
			expect(capturedOptions?.timeout).toBe(50)

			const result = await resultPromise
			expect(result.name).toBe("TimeoutError")
			expect(result.message).toBe("The Z.ai completion request timed out")
			expect(result.cause).toBeInstanceOf(Error)
		})
	})

	describe("GLM-4.7 Thinking Mode", () => {
		it("should cap GLM-5.1 max_tokens to 20% of context window by default", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.1",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-5.1",
					max_tokens: 40_000,
				}),
				undefined,
			)
		})

		it("should advertise supportsMaxTokens for configurable GLM models", () => {
			expect(internationalZAiModels["glm-5.1"].supportsMaxTokens).toBe(true)
			expect(internationalZAiModels["glm-5-turbo"].supportsMaxTokens).toBe(true)
			expect(mainlandZAiModels["glm-5.1"].supportsMaxTokens).toBe(true)
			expect(mainlandZAiModels["glm-5-turbo"].supportsMaxTokens).toBe(true)
			// Models without a configurable output budget should not advertise the flag.
			expect((internationalZAiModels["glm-4.7"] as { supportsMaxTokens?: boolean }).supportsMaxTokens).toBe(
				undefined,
			)
		})

		it("should honor an explicit modelMaxTokens override instead of the 20% clamp", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.1",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
				modelMaxTokens: 100_000,
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-5.1",
					max_tokens: 100_000,
				}),
				undefined,
			)
		})

		it("should enable thinking by default for GLM-4.7 (default reasoningEffort is medium)", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-4.7",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
				// No reasoningEffort setting - should use model default (medium)
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			// For GLM-4.7 with default reasoning (medium), thinking should be enabled
			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-4.7",
					thinking: { type: "enabled" },
				}),
				undefined,
			)
		})

		it("should send reasoning_effort:high by default for GLM-5.2 (model default)", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.2",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
				// No reasoningEffort setting - should use model default (high)
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-5.2",
					thinking: { type: "enabled" },
					reasoning_effort: "high",
				}),
				undefined,
			)
		})

		it("should send reasoning_effort:max for GLM-5.2 when reasoningEffort is set to max", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.2",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
				reasoningEffort: "max",
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-5.2",
					thinking: { type: "enabled" },
					reasoning_effort: "max",
				}),
				undefined,
			)
		})

		it("should use the official GLM-5.3 thinking and sampling defaults", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
				reasoningEffort: "disable",
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-5.3",
					thinking: { type: "enabled", clear_thinking: false },
					reasoning_effort: "max",
					temperature: 1,
				}),
				undefined,
			)
		})

		it("should use the GLM-5.3 thinking and sampling defaults for GLM-5.4", async () => {
			// GLM-5.4 defaults clear_thinking to false on all endpoints
			// (https://docs.z.ai/guides/capabilities/thinking-mode), so Zoo Code
			// must keep sending it explicitly like it does for GLM-5.3.
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.4",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
				reasoningEffort: "disable",
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-5.4",
					thinking: { type: "enabled", clear_thinking: false },
					reasoning_effort: "max",
					temperature: 1,
				}),
				undefined,
			)
		})

		it.each(["glm-5.3-flash", "glm-5.3-flashx", "glm-5.3-flashx-legal"])(
			"should use the official GLM-5.3-Flash thinking and sampling defaults for %s",
			async (modelId) => {
				const handlerWithModel = new ZAiHandler({
					apiModelId: modelId,
					zaiApiKey: "test-zai-api-key",
					zaiApiLine: "international_api",
					reasoningEffort: "disable",
				})

				mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

				const messageGenerator = handlerWithModel.createMessage("system prompt", [])
				await messageGenerator.next()

				expect(mockCreate).toHaveBeenCalledWith(
					expect.objectContaining({
						model: modelId,
						thinking: { type: "enabled", clear_thinking: false },
						reasoning_effort: "max",
						temperature: 1,
					}),
					undefined,
				)
			},
		)

		it("should keep GLM-5.3 reasoning enabled when the master reasoning setting is disabled", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
				enableReasoningEffort: false,
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-5.3",
					thinking: { type: "enabled", clear_thinking: false },
					reasoning_effort: "max",
				}),
				undefined,
			)
		})

		it("should use the official GLM-5.3 parameters for completePrompt", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.3",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_api",
				reasoningEffort: "low",
			})

			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

			await expect(handlerWithModel.completePrompt("prompt")).resolves.toBe("response")
			expect(mockCreate).toHaveBeenCalledWith(
				{
					model: "glm-5.3",
					messages: [{ role: "user", content: "prompt" }],
					temperature: 1,
					thinking: { type: "enabled", clear_thinking: false },
					reasoning_effort: "low",
				},
				undefined,
			)
		})

		it.each(["glm-5.3-flash", "glm-5.3-flashx", "glm-5.3-flashx-legal"])(
			"should use the official GLM-5.3-Flash parameters for completePrompt for %s",
			async (modelId) => {
				const handlerWithModel = new ZAiHandler({
					apiModelId: modelId,
					zaiApiKey: "test-zai-api-key",
					zaiApiLine: "international_api",
					reasoningEffort: "low",
				})

				mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

				await expect(handlerWithModel.completePrompt("prompt")).resolves.toBe("response")
				expect(mockCreate).toHaveBeenCalledWith(
					{
						model: modelId,
						messages: [{ role: "user", content: "prompt" }],
						temperature: 1,
						thinking: { type: "enabled", clear_thinking: false },
						reasoning_effort: "low",
					},
					undefined,
				)
			},
		)

		it("should omit reasoning_effort for GLM-5.2 when reasoningEffort is set to disable", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.2",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
				reasoningEffort: "disable",
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			const callArgs = mockCreate.mock.calls[0][0]
			expect(callArgs.thinking).toEqual({ type: "disabled" })
			expect(callArgs.reasoning_effort).toBeUndefined()
		})

		it("should fall back to the model default effort when a persisted value is unsupported", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5.2",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
				reasoningEffort: "medium",
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-5.2",
					thinking: { type: "enabled" },
					reasoning_effort: "high",
				}),
				undefined,
			)
		})

		it("should disable thinking for GLM-4.7 when reasoningEffort is set to disable", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-4.7",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
				enableReasoningEffort: true,
				reasoningEffort: "disable",
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			// For GLM-4.7 with reasoning disabled, thinking should be disabled
			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-4.7",
					thinking: { type: "disabled" },
				}),
				undefined,
			)
		})

		it("should enable thinking for GLM-4.7 when reasoningEffort is set to medium", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-4.7",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
				enableReasoningEffort: true,
				reasoningEffort: "medium",
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			// For GLM-4.7 with reasoning set to medium, thinking should be enabled
			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-4.7",
					thinking: { type: "enabled" },
				}),
				undefined,
			)
		})

		it("should NOT add thinking parameter for non-thinking models like GLM-4.6", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-4.6",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			// For GLM-4.6 (no thinking support), thinking parameter should not be present
			const callArgs = mockCreate.mock.calls[0][0]
			expect(callArgs.thinking).toBeUndefined()
		})

		it("should enable thinking by default for GLM-5-Turbo", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5-turbo",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-5-turbo",
					thinking: { type: "enabled" },
				}),
				undefined,
			)
		})

		it("should disable thinking for GLM-5-Turbo when reasoningEffort is set to disable", async () => {
			const handlerWithModel = new ZAiHandler({
				apiModelId: "glm-5-turbo",
				zaiApiKey: "test-zai-api-key",
				zaiApiLine: "international_coding",
				enableReasoningEffort: true,
				reasoningEffort: "disable",
			})

			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const messageGenerator = handlerWithModel.createMessage("system prompt", [])
			await messageGenerator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "glm-5-turbo",
					thinking: { type: "disabled" },
				}),
				undefined,
			)
		})
	})
})
