import type { Anthropic } from "@anthropic-ai/sdk"
import { convertToResponsesApiInput } from "../responses-api-input"
import { omittedImageNote } from "../../../utils/imageMime"

describe("convertToResponsesApiInput", () => {
	it("should return empty array for empty messages", () => {
		expect(convertToResponsesApiInput([])).toEqual([])
	})

	describe("string content messages", () => {
		it("should convert string content to input_text", () => {
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hello" }]

			const result = convertToResponsesApiInput(messages)

			expect(result).toEqual([{ role: "user", content: [{ type: "input_text", text: "Hello" }] }])
		})

		it("should convert assistant string content to output_text message format", () => {
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "assistant", content: "Hi there" }]

			const result = convertToResponsesApiInput(messages)

			expect(result).toEqual([
				{
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Hi there" }],
				},
			])
		})
	})

	describe("user messages with content blocks", () => {
		it("should convert text blocks to input_text", () => {
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user",
					content: [{ type: "text", text: "What is this?" }],
				},
			]

			const result = convertToResponsesApiInput(messages)

			expect(result).toEqual([{ role: "user", content: [{ type: "input_text", text: "What is this?" }] }])
		})

		it("should convert image blocks to input_image", () => {
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user",
					content: [
						{
							type: "image",
							source: { type: "base64", media_type: "image/png", data: "abc123" },
						},
					],
				},
			]

			const result = convertToResponsesApiInput(messages)

			expect(result).toEqual([
				{
					role: "user",
					content: [
						{
							type: "input_image",
							detail: "auto",
							image_url: "data:image/png;base64,abc123",
						},
					],
				},
			])
		})

		it("should skip non-base64 images (e.g. URL-sourced)", () => {
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user",
					content: [
						{ type: "text", text: "Look at this:" },
						{
							type: "image",
							source: { type: "url", url: "https://example.com/img.png" } as any,
						},
					],
				},
			]

			const result = convertToResponsesApiInput(messages)
			// URL image is not emitted; only the text part survives
			expect(result).toEqual([{ role: "user", content: [{ type: "input_text", text: "Look at this:" }] }])
		})

		it("should convert tool_result to function_call_output", () => {
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "tool_123",
							content: "Result text",
						},
					],
				},
			]

			const result = convertToResponsesApiInput(messages)

			expect(result).toEqual([
				{
					type: "function_call_output",
					call_id: "tool_123",
					output: "Result text",
				},
			])
		})

		it("should use (empty) for empty tool_result content", () => {
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "tool_123",
							content: "",
						},
					],
				},
			]

			const result = convertToResponsesApiInput(messages)

			expect(result).toEqual([
				{
					type: "function_call_output",
					call_id: "tool_123",
					output: "(empty)",
				},
			])
		})

		it("should extract text from array tool_result content", () => {
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "tool_123",
							content: [
								{ type: "text", text: "Line 1" },
								{ type: "text", text: "Line 2" },
							],
						},
					],
				},
			]

			const result = convertToResponsesApiInput(messages)

			expect(result).toEqual([
				{
					type: "function_call_output",
					call_id: "tool_123",
					output: "Line 1\nLine 2",
				},
			])
		})

		it("should flush pending user content before tool_result", () => {
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user",
					content: [
						{ type: "text", text: "Here is context" },
						{
							type: "tool_result",
							tool_use_id: "tool_123",
							content: "Done",
						},
					],
				},
			]

			const result = convertToResponsesApiInput(messages)

			expect(result).toEqual([
				{ role: "user", content: [{ type: "input_text", text: "Here is context" }] },
				{ type: "function_call_output", call_id: "tool_123", output: "Done" },
			])
		})
	})

	describe("assistant messages with content blocks", () => {
		it("should convert text blocks to output_text messages", () => {
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "assistant",
					content: [{ type: "text", text: "Here is my response" }],
				},
			]

			const result = convertToResponsesApiInput(messages)

			expect(result).toEqual([
				{
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Here is my response" }],
				},
			])
		})

		it("should convert tool_use to function_call", () => {
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "call_abc",
							name: "read_file",
							input: { path: "/tmp/test.txt" },
						},
					],
				},
			]

			const result = convertToResponsesApiInput(messages)

			expect(result).toEqual([
				{
					type: "function_call",
					call_id: "call_abc",
					name: "read_file",
					arguments: '{"path":"/tmp/test.txt"}',
				},
			])
		})

		it("should handle tool_use with string input", () => {
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "call_abc",
							name: "run_command",
							input: '{"cmd":"ls"}' as any,
						},
					],
				},
			]

			const result = convertToResponsesApiInput(messages)

			expect(result[0]).toEqual(
				expect.objectContaining({
					type: "function_call",
					arguments: '{"cmd":"ls"}',
				}),
			)
		})

		it("should handle mixed text and tool_use in assistant message", () => {
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "assistant",
					content: [
						{ type: "text", text: "Let me read that file" },
						{
							type: "tool_use",
							id: "call_abc",
							name: "read_file",
							input: { path: "/tmp/test.txt" },
						},
					],
				},
			]

			const result = convertToResponsesApiInput(messages)

			expect(result).toHaveLength(2)
			expect(result[0]).toEqual(
				expect.objectContaining({
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Let me read that file" }],
				}),
			)
			expect(result[1]).toEqual(
				expect.objectContaining({
					type: "function_call",
					name: "read_file",
				}),
			)
		})
	})

	describe("multi-turn conversations", () => {
		it("should handle a complete tool use cycle", () => {
			const messages: Anthropic.Messages.MessageParam[] = [
				{ role: "user", content: "Read /tmp/test.txt" },
				{
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "call_1",
							name: "read_file",
							input: { path: "/tmp/test.txt" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "call_1",
							content: "file contents here",
						},
					],
				},
				{
					role: "assistant",
					content: [{ type: "text", text: "The file contains: file contents here" }],
				},
			]

			const result = convertToResponsesApiInput(messages)

			expect(result).toHaveLength(4)
			expect(result[0]).toEqual({ role: "user", content: [{ type: "input_text", text: "Read /tmp/test.txt" }] })
			expect(result[1]).toEqual(
				expect.objectContaining({ type: "function_call", call_id: "call_1", name: "read_file" }),
			)
			expect(result[2]).toEqual(
				expect.objectContaining({
					type: "function_call_output",
					call_id: "call_1",
					output: "file contents here",
				}),
			)
			expect(result[3]).toEqual(
				expect.objectContaining({
					type: "message",
					role: "assistant",
				}),
			)
		})
	})
})

describe("convertToResponsesApiInput image block gate", () => {
	type GatedPart = { type: string; text?: string; image_url?: string; detail?: string }
	type GatedMessage = { role: string; content: GatedPart[] }

	const userWithImage = (source: Record<string, unknown>): Anthropic.Messages.MessageParam[] => [
		{
			role: "user",
			content: [
				{ type: "text", text: "Look at this:" },
				{ type: "image", source } as unknown as Anthropic.Messages.ImageBlockParam,
			],
		},
	]

	const partsOf = (input: unknown[]): GatedPart[] => (input[0] as unknown as GatedMessage).content

	it.each(["image/jpeg", "image/gif", "image/webp"])("emits input_image for the safe type %s", (mediaType) => {
		const input = convertToResponsesApiInput(
			userWithImage({ type: "base64", media_type: mediaType, data: "Zm9vYg==" }),
		)
		expect(partsOf(input)).toContainEqual({
			type: "input_image",
			detail: "auto",
			image_url: `data:${mediaType};base64,Zm9vYg==`,
		})
	})

	it.each(["image/x-icon", "image/svg+xml", "image/bmp", "image/tiff", "image/avif"])(
		"emits text metadata without image bytes for %s",
		(mediaType) => {
			const input = convertToResponsesApiInput(
				userWithImage({ type: "base64", media_type: mediaType, data: "aWNvLWJ5dGVz" }),
			)
			const parts = partsOf(input)
			expect(parts).not.toContainEqual(expect.objectContaining({ type: "input_image" }))
			const metadata = parts.find((part) => part.type === "input_text" && part.text !== "Look at this:")
			expect(metadata?.text).toContain(mediaType)
			expect(metadata?.text).not.toContain("aWNvLWJ5dGVz")
		},
	)

	it("emits text metadata for a malformed base64 payload with a safe media type", () => {
		const input = convertToResponsesApiInput(
			userWithImage({ type: "base64", media_type: "image/png", data: "not base64!!" }),
		)
		const parts = partsOf(input)
		expect(parts).not.toContainEqual(expect.objectContaining({ type: "input_image" }))
		const metadata = parts.find((part) => part.type === "input_text" && part.text !== "Look at this:")
		expect(metadata?.text).toContain("malformed")
		expect(metadata?.text).not.toContain("not base64!!")
	})

	it("emits text metadata for an empty base64 payload", () => {
		const input = convertToResponsesApiInput(userWithImage({ type: "base64", media_type: "image/png", data: "" }))
		const parts = partsOf(input)
		expect(parts).not.toContainEqual(expect.objectContaining({ type: "input_image" }))
		// The full content array pins the notice: a converter that silently
		// drops the filtered image must fail this assertion (PR #2854 round).
		expect(parts).toStrictEqual([
			{ type: "input_text", text: "Look at this:" },
			{ type: "input_text", text: omittedImageNote("image/png") },
		])
	})

	it("emits every image decision in order for a mixed content array", () => {
		// Cast: the gate tests feed media types outside the Anthropic union on
		// purpose, so each image block needs the structural cast (AGENTS.md).
		const img = (source: Record<string, unknown>) =>
			({ type: "image", source }) as unknown as Anthropic.Messages.ImageBlockParam
		const safe = { type: "base64", media_type: "image/png", data: "Zm9vYg==" }
		const messages: Anthropic.Messages.MessageParam[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "Check these:" },
					img(safe),
					{ type: "text", text: "then a gated one:" },
					img({ type: "base64", media_type: "image/svg+xml", data: "aWNvLWJ5dGVz" }),
					img(safe),
					img({ type: "base64", media_type: "image/gif", data: "not base64!!" }),
					{ type: "text", text: "end." },
				],
			},
		]

		const input = convertToResponsesApiInput(messages)

		// The full ordered array pins every image: a converter that stops after
		// its first image loses the later ones and must fail this test
		// (PR #2854 round 2, CR thread spec.ts:380).
		expect(partsOf(input)).toStrictEqual([
			{ type: "input_text", text: "Check these:" },
			{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,Zm9vYg==" },
			{ type: "input_text", text: "then a gated one:" },
			{ type: "input_text", text: omittedImageNote("image/svg+xml") },
			{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,Zm9vYg==" },
			{ type: "input_text", text: omittedImageNote("image/gif") },
			{ type: "input_text", text: "end." },
		])
	})

	it("never emits a remote URL for a URL-sourced image", () => {
		const input = convertToResponsesApiInput(userWithImage({ type: "url", url: "https://example.com/img.png" }))
		const serialized = JSON.stringify(input)
		expect(serialized).not.toContain("input_image")
		expect(serialized).not.toContain("https://example.com")
	})
})
