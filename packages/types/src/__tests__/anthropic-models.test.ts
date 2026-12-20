import { anthropicModels } from "../providers/anthropic.js"
import type { ModelInfo } from "../model.js"

describe("Anthropic model lifecycle", () => {
	it("marks models retired from the Claude API as deprecated", () => {
		// https://platform.claude.com/docs/en/about-claude/model-deprecations
		const retiredModelIds = [
			"claude-opus-4-1-20250805",
			"claude-opus-4-20250514",
			"claude-sonnet-4-5",
			"claude-sonnet-4-20250514",
			"claude-3-7-sonnet-20250219:thinking",
			"claude-3-7-sonnet-20250219",
			"claude-3-5-sonnet-20241022",
			"claude-3-5-haiku-20241022",
			"claude-3-opus-20240229",
			"claude-3-haiku-20240307",
		] as const

		for (const modelId of retiredModelIds) {
			const model = anthropicModels[modelId] as ModelInfo
			expect(model, modelId).toBeDefined()
			expect(model.deprecated, modelId).toBe(true)
		}
	})

	it("marks Claude Opus 4.5 as deprecated ahead of its January 2027 retirement", () => {
		expect((anthropicModels["claude-opus-4-5-20251101"] as ModelInfo).deprecated).toBe(true)
	})

	it("keeps the current lineup selectable", () => {
		for (const modelId of [
			"claude-fable-5-2",
			"claude-mythos-5-2",
			"claude-fable-5-1",
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"claude-haiku-5-5",
			"claude-haiku-4-5-20251001",
		] as const) {
			expect((anthropicModels[modelId] as ModelInfo).deprecated, modelId).toBeFalsy()
		}
	})
})
