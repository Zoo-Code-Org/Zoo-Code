import type OpenAI from "openai"

import { stripUnsupportedStrictKeywords } from "../../../../../api/transform/strict-tool-schema"
import { getNativeTools } from ".."

type FunctionTool = OpenAI.Chat.ChatCompletionFunctionTool

function arraySchemasWithoutItems(schema: unknown, path: string, violations: string[]): void {
	if (!schema || typeof schema !== "object") {
		return
	}
	if (Array.isArray(schema)) {
		schema.forEach((item, index) => arraySchemasWithoutItems(item, `${path}[${index}]`, violations))
		return
	}
	const record = schema as Record<string, unknown>
	const isArrayType =
		record.type === "array" || (Array.isArray(record.type) && (record.type as unknown[]).includes("array"))
	if (isArrayType && record.items === undefined) {
		violations.push(path)
	}
	for (const [key, value] of Object.entries(record)) {
		arraySchemasWithoutItems(value, `${path}.${key}`, violations)
	}
}

describe("native tool strict schema subset", () => {
	const tools = getNativeTools({ mcpLoad: true }).filter((tool): tool is FunctionTool => tool.type === "function")

	it.each(tools.map((tool) => [tool.function.name, tool] as const))(
		"keeps %s within the portable strict subset",
		(_name, tool) => {
			expect(stripUnsupportedStrictKeywords(tool.function.parameters)).toEqual(tool.function.parameters)
		},
	)

	it.each(tools.map((tool) => [tool.function.name, tool] as const))(
		"declares items on every array schema in %s",
		(_name, tool) => {
			// Strict providers such as Gemini and Vertex reject an array schema
			// without items. See #1570.
			const violations: string[] = []
			arraySchemasWithoutItems(tool.function.parameters, tool.function.name, violations)
			expect(violations).toEqual([])
		},
	)
})
