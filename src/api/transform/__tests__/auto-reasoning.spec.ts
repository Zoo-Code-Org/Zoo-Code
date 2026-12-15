import { Anthropic } from "@anthropic-ai/sdk"

import { resolveAdaptiveReasoningEffort } from "../auto-reasoning"

describe("resolveAdaptiveReasoningEffort", () => {
	const modelWithLevels = {
		supportsReasoningEffort: ["disable", "low", "high", "max"] as ("disable" | "low" | "high" | "max")[],
	}

	it("returns undefined when the user explicitly selected or disabled reasoning", () => {
		expect(
			resolveAdaptiveReasoningEffort({
				apiConfiguration: { enableReasoningEffort: true, reasoningEffort: "max" },
				modelInfo: modelWithLevels,
				mode: "auto",
				messages: [{ role: "user", content: "hi" }],
			}),
		).toBeUndefined()

		expect(
			resolveAdaptiveReasoningEffort({
				apiConfiguration: { enableReasoningEffort: false },
				modelInfo: modelWithLevels,
				mode: "debug",
				messages: [{ role: "user", content: "debug this error" }],
			}),
		).toBeUndefined()
	})

	it("returns undefined when the model does not support reasoning effort", () => {
		expect(
			resolveAdaptiveReasoningEffort({
				apiConfiguration: {},
				modelInfo: { supportsReasoningEffort: false },
				mode: "auto",
				messages: [{ role: "user", content: "plan architecture" }],
			}),
		).toBeUndefined()
	})

	it("keeps adaptive reasoning active when reasoning is enabled but no explicit effort is stored", () => {
		expect(
			resolveAdaptiveReasoningEffort({
				apiConfiguration: { enableReasoningEffort: true },
				modelInfo: modelWithLevels,
				mode: "auto",
				messages: [{ role: "user", content: "What does this file export?" }],
			}),
		).toBe("low")
	})

	it("picks low for simple short questions in auto/code/ask modes", () => {
		const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "What does this file export?" }]

		expect(
			resolveAdaptiveReasoningEffort({
				apiConfiguration: {},
				modelInfo: modelWithLevels,
				mode: "auto",
				messages,
			}),
		).toBe("low")
	})

	it("escalates to high for deep modes, complex prompts, Russian problem keywords, or tool errors", () => {
		expect(
			resolveAdaptiveReasoningEffort({
				apiConfiguration: {},
				modelInfo: modelWithLevels,
				mode: "architect",
				messages: [{ role: "user", content: "Review this" }],
			}),
		).toBe("high")

		expect(
			resolveAdaptiveReasoningEffort({
				apiConfiguration: {},
				modelInfo: modelWithLevels,
				mode: "auto",
				messages: [{ role: "user", content: "почини баг почему падает тест" }],
			}),
		).toBe("high")

		expect(
			resolveAdaptiveReasoningEffort({
				apiConfiguration: {},
				modelInfo: modelWithLevels,
				mode: "auto",
				messages: [
					{ role: "user", content: "Check files" },
					{ role: "assistant", content: [{ type: "tool_use", id: "1", name: "execute_command", input: {} }] },
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "1",
								content: "Command failed: exit code 1",
								is_error: true,
							},
						],
					},
				],
			}),
		).toBe("high")
	})

	it("clamps adaptive selection to levels accepted by the model", () => {
		expect(
			resolveAdaptiveReasoningEffort({
				apiConfiguration: {},
				modelInfo: { supportsReasoningEffort: ["minimal", "medium", "high"] },
				mode: "auto",
				messages: [{ role: "user", content: "Quick check" }],
			}),
		).toBe("minimal")
	})
})
