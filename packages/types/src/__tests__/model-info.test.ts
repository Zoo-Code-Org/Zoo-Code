// npx vitest run src/__tests__/model-info.test.ts

import { describe, it, expect } from "vitest"

import { modelInfoSchema } from "../model.js"

describe("modelInfoSchema inputTokenLimit", () => {
	it("accepts an omitted value and positive integers", () => {
		const omitted = modelInfoSchema.parse({ contextWindow: 1_048_576, supportsPromptCache: true })
		expect(omitted.inputTokenLimit).toBeUndefined()

		const capped = modelInfoSchema.parse({
			contextWindow: 1_048_576,
			supportsPromptCache: true,
			inputTokenLimit: 524_288,
		})
		expect(capped.inputTokenLimit).toBe(524_288)
	})

	it.each([0, -1, 524.5, null, "524288"])("rejects invalid inputTokenLimit %p", (inputTokenLimit) => {
		const result = modelInfoSchema.safeParse({
			contextWindow: 1_048_576,
			supportsPromptCache: true,
			inputTokenLimit,
		})
		expect(result.success).toBe(false)
	})
})
