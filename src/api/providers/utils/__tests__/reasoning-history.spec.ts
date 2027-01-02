import { withReasoningHistory } from "../reasoning-history"

describe("withReasoningHistory", () => {
	const info = { contextWindow: 262144, supportsPromptCache: false }

	it.each(["reflection/beam", "reflection/beam-contributor"])("sets the flag on a copy for %s", (id) => {
		const model = { id, info }

		expect(withReasoningHistory(model)).toEqual({ id, info: { ...info, preserveReasoning: true } })
		expect(model.info).not.toHaveProperty("preserveReasoning")
	})

	it("returns other models unchanged", () => {
		const model = { id: "anthropic/claude-sonnet-4.5", info }

		expect(withReasoningHistory(model)).toBe(model)
	})
})
