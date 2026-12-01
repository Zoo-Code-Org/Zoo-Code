import { describe, expect, it } from "vitest"

import { toTranscriptBlocks } from "../transcript"

describe("toTranscriptBlocks", () => {
	it("maps text, reasoning, tool_use and tool_result blocks in order", () => {
		const blocks = toTranscriptBlocks(
			[
				{ type: "text", text: "Let me check" },
				{ type: "tool_use", id: "t1", name: "read_file", input: { path: "/a.ts" } },
				{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "ok" }] },
			],
			"reasoning here",
		)

		expect(blocks).toEqual([
			{ type: "reasoning", text: "reasoning here" },
			{ type: "text", text: "Let me check" },
			{ type: "tool_use", id: "t1", name: "read_file", input: '{\n  "path": "/a.ts"\n}' },
			{ type: "tool_result", id: "t1", content: "ok" },
		])
	})

	it("stringifies string tool results verbatim", () => {
		const [block] = toTranscriptBlocks([{ type: "tool_result", tool_use_id: "t9", content: "output" }], undefined)
		expect(block).toEqual({ type: "tool_result", id: "t9", content: "output" })
	})

	it("returns only reasoning when content is missing", () => {
		expect(toTranscriptBlocks(undefined, "reflection")).toEqual([{ type: "reasoning", text: "reflection" }])
	})

	it("skips image and other non-rendered block types", () => {
		const blocks = toTranscriptBlocks([{ type: "image", source: {} }, { type: "tool_use" }], undefined)
		expect(blocks).toEqual([{ type: "tool_use", id: "undefined", name: "tool", input: "{}" }])
	})

	it("joins string tool-result arrays with newlines", () => {
		const [block] = toTranscriptBlocks([{ type: "tool_result", tool_use_id: "t1", content: ["a", "b"] }], undefined)
		expect(block).toEqual({ type: "tool_result", id: "t1", content: "a\nb" })
	})

	it("stringifies non-array, non-string tool results", () => {
		const [block] = toTranscriptBlocks(
			[{ type: "tool_result", tool_use_id: "t2", content: { ok: true } }],
			undefined,
		)
		expect(block).toEqual({ type: "tool_result", id: "t2", content: '{\n  "ok": true\n}' })
	})
})
