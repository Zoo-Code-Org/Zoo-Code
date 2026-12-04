// npx vitest run core/prompts/tools/__tests__/get-subagent-result-schema.spec.ts

import { getNativeTools } from "../native-tools"

function getSubagentResultTool() {
	const tool = getNativeTools().find((t) => "function" in t && t.function?.name === "get_subagent_result")
	if (!tool || !("function" in tool)) {
		throw new Error("get_subagent_result tool not advertised")
	}
	const fn = tool.function
	const parameters = fn.parameters as {
		properties?: Record<string, unknown>
		required?: string[]
	}
	return { fn, parameters }
}

describe("get_subagent_result native schema", () => {
	it("does not use strict mode", () => {
		expect(getSubagentResultTool().fn.strict).not.toBe(true)
	})

	it("requires only run_id", () => {
		const { parameters } = getSubagentResultTool()
		expect(parameters.required).toEqual(["run_id"])
		expect(parameters.properties).toHaveProperty("run_id")
	})

	it("is advertised next to spawn_subagent", () => {
		const names = getNativeTools().flatMap((tool) => ("function" in tool ? [tool.function?.name] : []))
		expect(names).toContain("spawn_subagent")
		expect(names).toContain("get_subagent_result")
	})
})
