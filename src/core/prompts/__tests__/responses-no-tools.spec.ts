import { formatResponse } from "../responses"

describe("retry after a response without a tool call", () => {
	it("allows a top-level task to finish with a plain answer", () => {
		const response = formatResponse.noToolsUsed(false)
		expect(response).toContain("retry with a final answer or call a tool")
		expect(response).toContain("give the user a final answer")
	})

	it("asks a delegated task to use the completion tool", () => {
		const response = formatResponse.noToolsUsed(true)
		expect(response).toContain("retry with a tool call")
		expect(response).toContain("use the attempt_completion tool")
	})
})
