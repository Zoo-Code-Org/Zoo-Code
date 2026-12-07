import { Anthropic } from "@anthropic-ai/sdk"
// npx vitest core/task/__tests__/ensureToolResultCoverage.spec.ts

import { ensureToolResultCoverage, type WireHistoryMessage } from "../ensureToolResultCoverage"

const INTERRUPTED = "Tool execution was interrupted before completion."

function assistantWithTools(ids: string[]): Anthropic.Messages.MessageParam {
	return {
		role: "assistant",
		content: ids.map((id) => ({ type: "tool_use", id, name: "list_files", input: {} })),
	}
}

function userTurn(blocks: Anthropic.Messages.ContentBlockParam[]): Anthropic.Messages.MessageParam {
	return { role: "user", content: blocks }
}

function resultFor(id: string): Anthropic.ToolResultBlockParam {
	return { type: "tool_result", tool_use_id: id, content: `result ${id}` }
}

const envDetails: Anthropic.TextBlockParam = { type: "text", text: "<environment_details>files</environment_details>" }

describe("ensureToolResultCoverage", () => {
	// Issue 2362: the persisted history after a crash or reload can hold tool_use
	// ids whose results never reached the following user turn.
	it("injects results for tool ids the next user turn lost, ahead of its own blocks", () => {
		const shaped = ensureToolResultCoverage([assistantWithTools(["toolu_a", "toolu_b"]), userTurn([envDetails])])

		expect(shaped[1]).toEqual({
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "toolu_a", content: INTERRUPTED },
				{ type: "tool_result", tool_use_id: "toolu_b", content: INTERRUPTED },
				envDetails,
			],
		})
	})

	it("injects only the missing ids ahead of the held results", () => {
		const shaped = ensureToolResultCoverage([
			assistantWithTools(["toolu_a", "toolu_b"]),
			userTurn([resultFor("toolu_a"), envDetails]),
		])

		expect(shaped[1]).toEqual({
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "toolu_b", content: INTERRUPTED },
				resultFor("toolu_a"),
				envDetails,
			],
		})
	})

	it("leaves a fully covered turn untouched by reference", () => {
		const next = userTurn([resultFor("toolu_a"), resultFor("toolu_b"), envDetails])
		const shaped = ensureToolResultCoverage([assistantWithTools(["toolu_a", "toolu_b"]), next])

		expect(shaped[1]).toBe(next)
	})

	it("leaves a history without tool_use ids untouched", () => {
		const plain: WireHistoryMessage[] = [
			{ role: "assistant", content: [{ type: "text", text: "no tools" }] },
			userTurn([{ type: "text", text: "thanks" }]),
		]

		expect(ensureToolResultCoverage(plain)).toStrictEqual(plain)
	})

	it("skips role-less reasoning items when binding the next user turn", () => {
		const reasoning: WireHistoryMessage = { type: "reasoning", encrypted_content: "enc", summary: [] }
		const shaped = ensureToolResultCoverage([assistantWithTools(["toolu_a"]), reasoning, userTurn([envDetails])])

		expect(shaped[2]).toEqual({
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "toolu_a", content: INTERRUPTED }, envDetails],
		})
		// The reasoning item itself passes through untouched.
		expect(shaped[1]).toBe(reasoning)
	})

	it("lifts a string-content user turn to blocks and keeps its text", () => {
		const shaped = ensureToolResultCoverage([assistantWithTools(["toolu_a"]), { role: "user", content: "hello" }])

		expect(shaped[1]).toEqual({
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "toolu_a", content: INTERRUPTED },
				{ type: "text", text: "hello" },
			],
		})
	})

	it("leaves a trailing tool_use assistant without a following turn untouched", () => {
		const assistant = assistantWithTools(["toolu_a"])
		const shaped = ensureToolResultCoverage([assistant])

		expect(shaped[0]).toBe(assistant)
		expect(shaped).toHaveLength(1)
	})

	it("fills a null-content user turn with the injected results", () => {
		const shaped = ensureToolResultCoverage([
			assistantWithTools(["toolu_a"]),
			{ role: "user", content: null as unknown as string },
		])

		expect(shaped[1]).toEqual({
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "toolu_a", content: INTERRUPTED }],
		})
	})

	it("ignores tool_use blocks that carry no id", () => {
		const shaped = ensureToolResultCoverage([
			{
				role: "assistant",
				content: [
					{ type: "tool_use", name: "list_files", input: {} } as unknown as Anthropic.ToolUseBlockParam,
				],
			},
			userTurn([envDetails]),
		])

		expect((shaped[1] as Anthropic.Messages.MessageParam).content).toStrictEqual([envDetails])
	})

	it("never mutates the input messages", () => {
		const next = userTurn([envDetails])
		const history = [assistantWithTools(["toolu_a"]), next]

		ensureToolResultCoverage(history)

		expect(next.content).toStrictEqual([envDetails])
	})

	// Property (spec ToolResultPresence): every reachable presence combination
	// sends full coverage, keeps the turn's own blocks, and keeps their order.
	it.each([
		{ present: [] as string[], others: 0 },
		{ present: [] as string[], others: 1 },
		{ present: ["toolu_a"], others: 0 },
		{ present: ["toolu_a"], others: 1 },
		{ present: ["toolu_b"], others: 0 },
		{ present: ["toolu_b"], others: 1 },
		{ present: ["toolu_a", "toolu_b"], others: 0 },
		{ present: ["toolu_a", "toolu_b"], others: 1 },
	])("covers every id and drops nothing for present=$present others=$others", ({ present, others }) => {
		const held = present.map(resultFor)
		const blocks = others === 1 ? [...held, envDetails] : held
		const shaped = ensureToolResultCoverage([assistantWithTools(["toolu_a", "toolu_b"]), userTurn(blocks)])

		const sent = (shaped[1] as Anthropic.Messages.MessageParam).content as Anthropic.Messages.ContentBlockParam[]
		const sentResults = sent.filter(
			(block): block is Anthropic.ToolResultBlockParam => block.type === "tool_result",
		)
		const covered = new Set(sentResults.map((block) => block.tool_use_id))

		// PresenceCovered: both ids have a result in the sent turn.
		expect(covered.has("toolu_a")).toBe(true)
		expect(covered.has("toolu_b")).toBe(true)
		// RepairNoDrop: every held block survives, and the held results keep
		// their relative order behind the injected ones.
		expect(sent.filter((block) => block.type === "text")).toStrictEqual(others === 1 ? [envDetails] : [])
		expect(sentResults.filter((block) => present.includes(block.tool_use_id))).toStrictEqual(held)
	})
})
