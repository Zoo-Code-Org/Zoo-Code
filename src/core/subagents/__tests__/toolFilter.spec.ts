// npx vitest run core/subagents/__tests__/toolFilter.spec.ts

import type OpenAI from "openai"
import type { SubagentDefinition } from "@roo-code/types"

import { filterAllowedFunctionNamesForSubagent, filterToolsForSubagent } from "../toolFilter"

const tool = (name: string): OpenAI.Chat.ChatCompletionTool => ({
	type: "function",
	function: { name, description: name, parameters: { type: "object", properties: {} } },
})

const toolNames = (tools: OpenAI.Chat.ChatCompletionTool[]) =>
	tools.map((entry) => ("function" in entry ? entry.function?.name : undefined))

const baseDefinition: SubagentDefinition = {
	name: "worker",
	description: "test",
	systemPrompt: "work",
	source: "builtin",
}

const ALL_TOOLS = [
	tool("read_file"),
	tool("list_files"),
	tool("write_to_file"),
	tool("execute_command"),
	tool("spawn_subagent"),
	tool("get_subagent_result"),
	tool("resume_subagent"),
	tool("new_task"),
	tool("ask_followup_question"),
	tool("switch_mode"),
	tool("attempt_completion"),
]

describe("filterToolsForSubagent", () => {
	it("always removes the forbidden tools, even when the definition allows them", () => {
		const names = toolNames(
			filterToolsForSubagent(ALL_TOOLS, {
				...baseDefinition,
				tools: ["spawn_subagent", "get_subagent_result", "new_task", "read_file"],
			}),
		)

		expect(names).toEqual(["read_file", "attempt_completion"])
	})

	it("keeps the definition allow list", () => {
		expect(
			toolNames(filterToolsForSubagent(ALL_TOOLS, { ...baseDefinition, tools: ["read_file", "list_files"] })),
		).toEqual(["read_file", "list_files", "attempt_completion"])
	})

	it("keeps attempt_completion when the allow list omits it", () => {
		// A run that cannot call attempt_completion can never report a finished
		// result, so the completion tool survives a narrow allow list.
		expect(
			toolNames(
				filterToolsForSubagent(ALL_TOOLS, {
					...baseDefinition,
					tools: ["read_file"],
					disallowedTools: ["attempt_completion"],
				}),
			),
		).toEqual(["read_file", "attempt_completion"])
	})

	it("applies the deny list before the allow list", () => {
		const names = toolNames(
			filterToolsForSubagent(ALL_TOOLS, {
				...baseDefinition,
				tools: ["read_file", "list_files"],
				disallowedTools: ["list_files"],
			}),
		)

		expect(names).toEqual(["read_file", "attempt_completion"])
	})

	it("limits a read-only agent to read-class tools and attempt_completion", () => {
		const names = toolNames(filterToolsForSubagent(ALL_TOOLS, { ...baseDefinition, readonly: true }))

		expect(names).toEqual(["read_file", "list_files", "attempt_completion"])
	})

	it("never lets a read-only agent keep a write tool through the allow list", () => {
		const names = toolNames(
			filterToolsForSubagent(ALL_TOOLS, {
				...baseDefinition,
				readonly: true,
				tools: ["write_to_file", "read_file"],
			}),
		)

		expect(names).toEqual(["read_file", "attempt_completion"])
	})

	it("keeps a tool entry that has no callable name", () => {
		const noNameTool = { type: "function", function: {} } as OpenAI.Chat.ChatCompletionTool
		expect(toolNames(filterToolsForSubagent([noNameTool], baseDefinition))).toEqual([undefined])
	})

	it("applies a use_mcp_tool deny to the dynamic mcp-- tool declarations", () => {
		// A dynamic MCP declaration is the same capability as use_mcp_tool, so
		// denying the canonical name must remove every mcp-- entry.
		const names = toolNames(
			filterToolsForSubagent([tool("mcp--server--search"), tool("read_file")], {
				...baseDefinition,
				disallowedTools: ["use_mcp_tool"],
			}),
		)

		expect(names).toEqual(["read_file"])
		expect(
			filterAllowedFunctionNamesForSubagent(["mcp--server--search", "read_file"], {
				...baseDefinition,
				disallowedTools: ["use_mcp_tool"],
			}),
		).toEqual(["read_file"])
	})

	it("keeps an MCP tool the definition does not deny", () => {
		expect(toolNames(filterToolsForSubagent([tool("mcp--server--search")], baseDefinition))).toEqual([
			"mcp--server--search",
		])
	})

	it("removes MCP tools from a read-only agent", () => {
		expect(
			toolNames(
				filterToolsForSubagent([tool("mcp--server--search"), tool("read_file")], {
					...baseDefinition,
					readonly: true,
				}),
			),
		).toEqual(["read_file"])
	})
})

describe("filterAllowedFunctionNamesForSubagent", () => {
	it("returns undefined when the provider has no callable-name list", () => {
		expect(filterAllowedFunctionNamesForSubagent(undefined, baseDefinition)).toBeUndefined()
	})

	it("filters the same way as the tool array", () => {
		const names = filterAllowedFunctionNamesForSubagent(
			["read_file", "write_to_file", "spawn_subagent", "attempt_completion"],
			{ ...baseDefinition, readonly: true },
		)

		expect(names).toEqual(["read_file", "attempt_completion"])
	})

	it("applies the deny and allow lists in the callable-name list", () => {
		const names = filterAllowedFunctionNamesForSubagent(["read_file", "write_to_file", "list_files"], {
			...baseDefinition,
			tools: ["read_file"],
			disallowedTools: ["list_files"],
		})

		expect(names).toEqual(["read_file"])
	})

	it("returns undefined names when the list is empty", () => {
		expect(filterAllowedFunctionNamesForSubagent([], baseDefinition)).toEqual([])
	})
})
