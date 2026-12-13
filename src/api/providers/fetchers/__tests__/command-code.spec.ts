// npx vitest run src/api/providers/fetchers/__tests__/command-code.spec.ts

import { inferSupportsImages, parseCommandCodeModel } from "../command-code"

describe("Command Code fetchers", () => {
	describe("inferSupportsImages", () => {
		it.each([
			["deepseek/deepseek-v4.1-flash", false],
			["minimax/minimax-m2.7", false],
			["z-ai/glm-5.2", false],
			["google/gemini-3.1-flash-lite", true],
			["openai/gpt-5.2", true],
			["openai/o3-mini", true],
			["qwen/qwen3-vl-235b", true],
			["z-ai/glm-4.5v", true],
			["meta/llama-3.2-90b-vision-instruct", true],
			["mistral/pixtral-large", true],
		])("infers image support for %s as %s", (modelId, expected) => {
			expect(inferSupportsImages(modelId)).toBe(expected)
		})
	})

	describe("parseCommandCodeModel", () => {
		it("prefers a reported image flag over family inference", () => {
			expect(
				parseCommandCodeModel({ id: "google/gemini-3.1-flash-lite", supports_images: false }).supportsImages,
			).toBe(false)
			expect(
				parseCommandCodeModel({ id: "deepseek/deepseek-v4.1-flash", supportsImages: true }).supportsImages,
			).toBe(true)
		})

		it("uses declared input modalities when the payload provides them", () => {
			expect(
				parseCommandCodeModel({
					id: "custom/model",
					modalities: { input: ["text", "image"] },
				}).supportsImages,
			).toBe(true)
			expect(
				parseCommandCodeModel({
					id: "google/gemini-3.1-flash-lite",
					modalities: { input: ["text"] },
				}).supportsImages,
			).toBe(false)
		})

		it("falls back to family inference when the payload has no capability data", () => {
			expect(parseCommandCodeModel({ id: "google/gemini-3.1-flash-lite" }).supportsImages).toBe(true)
			expect(parseCommandCodeModel({ id: "minimax/minimax-m2.7" }).supportsImages).toBe(false)
		})
	})
})
