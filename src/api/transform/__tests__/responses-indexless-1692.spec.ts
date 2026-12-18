import { processResponsesApiStream } from "../responses-api-stream"

import { asyncStreamFrom as mockStream, collectStream as collectChunks } from "../../../test-utils/stream"
import { NativeToolCallParser } from "../../../core/assistant-message/NativeToolCallParser"
import type { ToolUse } from "../../../shared/tools"

const noopUsage = () => undefined

// LIFE-GAP-008 (issue 1692): argument-only deltas must not be dropped, and
// absent indices must not alias two concurrent calls onto one slot.
describe("Responses index-less deltas stay isolated (1692)", () => {
	it("forwards an argument-only delta that carries id and name but no index", async () => {
		const stream = mockStream([
			{
				type: "response.function_call_arguments.delta",
				call_id: "call_a",
				name: "read_file",
				delta: '{"path":',
			},
		])

		const chunks = await collectChunks(processResponsesApiStream(stream, noopUsage))

		expect(chunks).toHaveLength(1)
		expect(chunks[0]).toMatchObject({ type: "tool_call_partial", id: "call_a", name: "read_file" })
		expect(chunks[0]).not.toMatchObject({ index: 0 })
	})

	it("keeps two index-less concurrent calls apart through the parser", async () => {
		const stream = mockStream([
			{
				type: "response.function_call_arguments.delta",
				call_id: "call_a",
				name: "read_file",
				delta: '{"path":"a',
			},
			{
				type: "response.function_call_arguments.delta",
				call_id: "call_b",
				name: "read_file",
				delta: '{"path":"b',
			},
			{ type: "response.function_call_arguments.delta", call_id: "call_a", delta: '"}' },
			{ type: "response.function_call_arguments.delta", call_id: "call_b", delta: '"}' },
		])

		const chunks = await collectChunks(processResponsesApiStream(stream, noopUsage))
		expect(chunks).toHaveLength(4)

		const scope = NativeToolCallParser.createScope()
		for (const chunk of chunks) {
			if (chunk.type !== "tool_call_partial") {
				continue
			}
			const events = NativeToolCallParser.processRawChunk(
				{ index: chunk.index, id: chunk.id, name: chunk.name, arguments: chunk.arguments },
				scope,
			)
			for (const event of events) {
				if (event.type === "tool_call_start") {
					NativeToolCallParser.startStreamingToolCall(event.id, event.name, scope)
				} else if (event.type === "tool_call_delta" && event.name !== undefined) {
					NativeToolCallParser.processStreamingChunk(
						NativeToolCallParser.makeStreamingKey(event.id, event.name),
						event.delta,
						scope,
					)
				}
			}
		}

		const finalA = NativeToolCallParser.finalizeStreamingToolCall(
			NativeToolCallParser.makeStreamingKey("call_a", "read_file"),
			scope,
		)
		const finalB = NativeToolCallParser.finalizeStreamingToolCall(
			NativeToolCallParser.makeStreamingKey("call_b", "read_file"),
			scope,
		)

		expect((finalA as ToolUse | null)?.nativeArgs).toMatchObject({ path: "a" })
		expect((finalB as ToolUse | null)?.nativeArgs).toMatchObject({ path: "b" })
	})

	it("drops a fully anonymous delta by design", async () => {
		// No id, no name, no slot: no attribution is safe. The drop is
		// the contract; the parser pending key stays for direct parser
		// callers that carry a name without an id yet.
		const stream = mockStream([{ type: "response.function_call_arguments.delta", delta: '{"path":' }])

		const chunks = await collectChunks(processResponsesApiStream(stream, noopUsage))

		expect(chunks).toEqual([])
	})

	it("keeps an explicit output_index when the provider sends one", async () => {
		const stream = mockStream([
			{
				type: "response.function_call_arguments.delta",
				call_id: "call_a",
				name: "read_file",
				delta: "{}",
				output_index: 3,
			},
		])

		const chunks = await collectChunks(processResponsesApiStream(stream, noopUsage))

		expect(chunks[0]).toMatchObject({ type: "tool_call_partial", index: 3 })
	})
})
