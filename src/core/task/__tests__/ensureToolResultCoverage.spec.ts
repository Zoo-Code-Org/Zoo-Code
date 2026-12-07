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
				{ type: "tool_result", tool_use_id: "toolu_a", content: INTERRUPTED, is_error: true },
				{ type: "tool_result", tool_use_id: "toolu_b", content: INTERRUPTED, is_error: true },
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
				{ type: "tool_result", tool_use_id: "toolu_b", content: INTERRUPTED, is_error: true },
				resultFor("toolu_a"),
				envDetails,
			],
		})
	})

	// The Anthropic contract keeps every tool_result block first and contiguous
	// (Task.pushToolResultToUserContent doc): a repaired turn holds injected
	// results, then held results, then the turn's other blocks in their
	// original relative order.
	it("places held results ahead of the text that preceded them in a repaired turn", () => {
		const textA: Anthropic.TextBlockParam = { type: "text", text: "scanning now" }
		const textB: Anthropic.TextBlockParam = {
			type: "text",
			text: "<environment_details>files</environment_details>",
		}
		const shaped = ensureToolResultCoverage([
			assistantWithTools(["toolu_a", "toolu_b"]),
			userTurn([textA, resultFor("toolu_b"), textB]),
		])

		expect(shaped[1]).toStrictEqual({
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "toolu_a", content: INTERRUPTED, is_error: true },
				resultFor("toolu_b"),
				textA,
				textB,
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
			content: [
				{ type: "tool_result", tool_use_id: "toolu_a", content: INTERRUPTED, is_error: true },
				envDetails,
			],
		})
		// The reasoning item itself passes through untouched.
		expect(shaped[1]).toBe(reasoning)
	})

	it("lifts a string-content user turn to blocks and keeps its text", () => {
		const shaped = ensureToolResultCoverage([assistantWithTools(["toolu_a"]), { role: "user", content: "hello" }])

		expect(shaped[1]).toEqual({
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "toolu_a", content: INTERRUPTED, is_error: true },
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
			content: [{ type: "tool_result", tool_use_id: "toolu_a", content: INTERRUPTED, is_error: true }],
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
	const interrupted = (id: string): Anthropic.ToolResultBlockParam => ({
		type: "tool_result",
		tool_use_id: id,
		content: INTERRUPTED,
		is_error: true,
	})

	it.each([
		{ present: [] as string[], others: 0, textFirst: false },
		{ present: [] as string[], others: 1, textFirst: true },
		{ present: ["toolu_a"], others: 0, textFirst: false },
		{ present: ["toolu_a"], others: 1, textFirst: true },
		{ present: ["toolu_b"], others: 0, textFirst: false },
		{ present: ["toolu_b"], others: 1, textFirst: true },
		{ present: ["toolu_a", "toolu_b"], others: 0, textFirst: false },
		{ present: ["toolu_a", "toolu_b"], others: 1, textFirst: true },
	])(
		"covers every id, drops nothing, keeps the repair order for present=$present others=$others textFirst=$textFirst",
		({ present, textFirst }) => {
			// `others` stays in the fixtures for the readable case title; the
			// expected array derives the layout from env/held directly.
			const held = present.map(resultFor)
			const env = textFirst ? envDetails : undefined
			// Mixed layout half the time: the turn's text sits ahead of the held
			// results, so a repair that keeps the original order fails here.
			const blocks = env ? [env, ...held] : held
			const shaped = ensureToolResultCoverage([assistantWithTools(["toolu_a", "toolu_b"]), userTurn(blocks)])

			const sent = (shaped[1] as Anthropic.Messages.MessageParam)
				.content as Anthropic.Messages.ContentBlockParam[]
			// RepairedResultsFirst + InjectedMarked: injected results first (in the
			// assistant turn's id order, marked is_error), then held results in
			// their original relative order, then the non-result blocks in their
			// original relative order. The complete sent array is pinned.
			const missing = (["toolu_a", "toolu_b"] as string[]).filter((id) => !present.includes(id))
			// A fully covered turn never fires the repair and keeps its original
			// order by reference; a repaired turn is [injected, held, others].
			const expected = missing.length > 0 ? [...missing.map(interrupted), ...held, ...(env ? [env] : [])] : blocks
			expect(sent).toStrictEqual(expected)
		},
	)
})
