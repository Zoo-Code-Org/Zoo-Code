// npx vitest src/core/task/__tests__/hoistToolResultsToFront.spec.ts

import { Anthropic } from "@anthropic-ai/sdk"

import { describe, it, expect } from "vitest"

import { hoistToolResultsToFront } from "../hoistToolResultsToFront"

type Block = Anthropic.Messages.ContentBlockParam

function toolResult(toolUseId: string): Anthropic.Messages.ToolResultBlockParam {
	return {
		type: "tool_result",
		tool_use_id: toolUseId,
		content: `result for ${toolUseId}`,
	}
}

function imageBlock(): Anthropic.Messages.ImageBlockParam {
	return {
		type: "image",
		source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
	}
}

describe("hoistToolResultsToFront", () => {
	it("moves an image that splits two tool_results to the back (issue 1259 trace)", () => {
		const raw: Block[] = [
			toolResult("tooluse_A"),
			imageBlock(),
			toolResult("tooluse_B"),
			{ type: "text", text: "<environment_details>files</environment_details>" },
		]

		const sent = hoistToolResultsToFront(raw)

		expect(sent.map((block) => block.type)).toStrictEqual(["tool_result", "tool_result", "image", "text"])
		expect(sent[0]).toStrictEqual(toolResult("tooluse_A"))
		expect(sent[1]).toStrictEqual(toolResult("tooluse_B"))
	})

	it("keeps the relative order of the tool_results it hoists", () => {
		const raw: Block[] = [
			toolResult("tooluse_second"),
			{ type: "text", text: "feedback" },
			toolResult("tooluse_first"),
		]
		const before = [...raw]

		const sent = hoistToolResultsToFront(raw)

		expect(raw).toStrictEqual(before)
		expect(sent.map((block) => (block.type === "tool_result" ? block.tool_use_id : block.type))).toStrictEqual([
			"tooluse_second",
			"tooluse_first",
			"text",
		])
	})

	// Repeated other blocks: a repair that keeps only the first image/text
	// would silently drop valid feedback or environment text.
	it("preserves repeated other blocks across interleaved results", () => {
		const raw: Block[] = [
			toolResult("tooluse_A"),
			{ type: "text", text: "feedback one" },
			imageBlock(),
			toolResult("tooluse_B"),
			{ type: "text", text: "environment details" },
		]
		const before = [...raw]

		const sent = hoistToolResultsToFront(raw)

		expect(raw).toStrictEqual(before)
		expect(sent).toStrictEqual([
			toolResult("tooluse_A"),
			toolResult("tooluse_B"),
			{ type: "text", text: "feedback one" },
			imageBlock(),
			{ type: "text", text: "environment details" },
		])
	})

	it("returns well-ordered content unchanged", () => {
		const raw: Block[] = [toolResult("tooluse_A"), { type: "text", text: "follow-up" }]
		const before = [...raw]

		expect(hoistToolResultsToFront(raw)).toStrictEqual(before)
		expect(raw).toStrictEqual(before)
	})

	it("returns content without tool_results unchanged", () => {
		const raw: Block[] = [{ type: "text", text: "hello" }, imageBlock()]
		const before = [...raw]

		expect(hoistToolResultsToFront(raw)).toStrictEqual(before)
		expect(raw).toStrictEqual(before)
	})

	it("returns all-tool_result content unchanged", () => {
		const raw: Block[] = [toolResult("tooluse_A"), toolResult("tooluse_B")]
		const before = [...raw]

		expect(hoistToolResultsToFront(raw)).toStrictEqual(before)
		expect(raw).toStrictEqual(before)
	})

	// Property over every interleaving of a two-result turn with one other
	// block: the sent content opens with all tool_results and loses nothing.
	// This is the ResultsFirst + NoBlockLost model invariant (ToolResultOrder.tla).
	describe.each([
		["R1,O,R2", [0, 2, 1]],
		["R2,O,R1", [1, 2, 0]],
		["O,R1,R2", [2, 0, 1]],
		["O,R2,R1", [2, 1, 0]],
		["R1,R2,O", [0, 1, 2]],
		["R2,R1,O", [1, 0, 2]],
	] as const)("interleaving %s", (_label, order) => {
		const results = [toolResult("tooluse_1"), toolResult("tooluse_2")]
		const other: Block[] = [{ type: "text", text: "in-between" }]
		const raw: Block[] = order.map((i) => (i < 2 ? results[i] : other[0]))

		it("sends every tool_result before any other block", () => {
			const before = [...raw]
			const sent = hoistToolResultsToFront(raw)

			// Request-shaping only: the input (the caller's stored history copy)
			// must never be mutated in place.
			expect(raw).toStrictEqual(before)

			const firstOther = sent.findIndex((block) => block.type !== "tool_result")
			if (firstOther === -1) {
				throw new Error("expected at least one other block in the sent content")
			}
			expect(sent.slice(firstOther).some((block) => block.type === "tool_result")).toBe(false)
		})

		it("keeps every block exactly once in stable-partition order", () => {
			const sent = hoistToolResultsToFront(raw)

			const resultsInRawOrder = raw.filter((block) => block.type === "tool_result")
			const othersInRawOrder = raw.filter((block) => block.type !== "tool_result")
			expect(sent).toStrictEqual([...resultsInRawOrder, ...othersInRawOrder])
		})
	})
})
