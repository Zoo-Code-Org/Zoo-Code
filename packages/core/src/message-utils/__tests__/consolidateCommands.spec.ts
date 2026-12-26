// npx vitest run packages/core/src/message-utils/__tests__/consolidateCommands.spec.ts

import type { ClineMessage } from "@roo-code/types"

import { consolidateCommands, COMMAND_OUTPUT_STRING } from "../consolidateCommands.js"

describe("consolidateCommands", () => {
	it("keeps unmatched output off the latest command and accepts legacy output", () => {
		const command: ClineMessage = { ts: 1, type: "ask", ask: "command", commandExecutionId: "current", text: "run" }
		const output = { type: "say", say: "command_output" } as const
		expect(
			consolidateCommands([
				command,
				{ ...output, ts: 2, commandExecutionId: "missing", text: "unrelated" },
				{ ...output, ts: 3, commandExecutionId: "current", text: "matched" },
				{ ...output, ts: 4, text: "legacy" },
			]),
		).toEqual([{ ...command, text: "run\nOutput:matched\nlegacy" }])
	})

	it("keeps interleaved output on its command without leaving a partial row", () => {
		const a: ClineMessage = { ts: 1, type: "ask", ask: "command", text: "A" }
		const b: ClineMessage = { ...a, ts: 2, text: "B" }
		const output = (ts: number, commandExecutionId: string, text: string, partial: boolean): ClineMessage => ({
			ts,
			type: "say",
			say: "command_output",
			commandExecutionId,
			text,
			partial,
		})
		const history = [
			a,
			b,
			output(3, "2", "one", true),
			output(4, "1", "A done", false),
			output(5, "2", "one\ntwo", true),
		]
		expect(consolidateCommands(history)[1]?.text).toBe("B\nOutput:one\ntwo")
		history.push(output(6, "2", "one\ntwo\nthree", false), output(7, "2", "separate", false))
		expect(consolidateCommands(history)).toEqual([
			{ ...a, text: "A\nOutput:A done" },
			{ ...b, text: "B\nOutput:one\ntwo\nthree\nseparate" },
		])
	})

	it.each([
		[
			[
				["say", "ok"],
				["say", "ok"],
			],
			"ok\nok",
		],
		[
			[
				["ask", "x"],
				["say", "y"],
			],
			"x\ny",
		],
		[
			[
				["ask", "x"],
				["say", "x"],
			],
			"x",
		],
		[[["say", ""]], ""],
		[
			[
				["say", ""],
				["say", "a"],
			],
			"a",
		],
	] as const)("joins command chunks %j as %j", (chunks, output) => {
		const messages: ClineMessage[] = [{ ts: 1, type: "ask", ask: "command", text: "run" }]
		chunks.forEach(([type, text], index) => {
			messages.push(
				type === "ask"
					? { ts: index + 2, type, ask: "command_output", text }
					: { ts: index + 2, type, say: "command_output", text },
			)
		})
		expect(consolidateCommands(messages)).toEqual([{ ...messages[0], text: "run\nOutput:" + output }])
	})

	it.each([undefined, ""] as const)("consolidates responses for an MCP message with %s text", (text) => {
		const request: ClineMessage = { ts: 1, type: "ask", ask: "use_mcp_server", text }
		const response: ClineMessage = { ts: 2, type: "say", say: "mcp_server_response", text: "output" }
		expect(consolidateCommands([request, response])).toEqual([{ ...request, text: '{"response":"output"}' }])
	})

	it("skips gaps left in a legacy transcript while preserving order", () => {
		const messages = new Array<ClineMessage>(2)
		const command: ClineMessage = { ts: 1, type: "ask", ask: "command", text: "run" }
		messages[1] = command
		messages.push({ ts: 2, type: "say", say: "command_output", text: "out" })
		expect(consolidateCommands(messages)).toEqual([{ ...command, text: "run\nOutput:out" }])
	})

	it("keeps empty output optional and discards output with no matching request", () => {
		const orphanCommand: ClineMessage = { ts: 1, type: "say", say: "command_output", text: "orphan" }
		const orphanResponse: ClineMessage = { ts: 2, type: "say", say: "mcp_server_response", text: "orphan" }
		const command: ClineMessage = { ts: 3, type: "ask", ask: "command" }
		const request: ClineMessage = { ts: 4, type: "ask", ask: "use_mcp_server", text: '{"server":"example"}' }

		expect(
			consolidateCommands([
				orphanCommand,
				orphanResponse,
				command,
				request,
				{ ts: 5, type: "say", say: "command_output" },
				{ ts: 6, type: "ask", ask: "command_output", text: "one" },
				{ ts: 7, type: "ask", ask: "command_output", text: "one" },
				{ ts: 8, type: "say", say: "command_output", text: "one" },
				{ ts: 9, type: "say", say: "mcp_server_response" },
			]),
		).toEqual([
			{ ...command, text: "\nOutput:one\none" },
			{ ...request, text: '{"server":"example","response":""}' },
		])
	})

	it("finishes previous commands and MCP requests before starting the next ones", () => {
		const first: ClineMessage = { ts: 1, type: "ask", ask: "use_mcp_server", text: '{"server":"first"}' }
		const second = { ...first, ts: 3, text: '{"server":"second"}' }
		const command: ClineMessage = { ts: 5, type: "ask", ask: "command", text: "run" }
		const secondCommand = { ...command, ts: 7 }

		expect(
			consolidateCommands([
				first,
				{ ts: 2, type: "say", say: "mcp_server_response", text: "A" },
				second,
				{ ts: 4, type: "say", say: "mcp_server_response", text: "B" },
				command,
				{ ts: 6, type: "say", say: "command_output", text: "C" },
				secondCommand,
			]),
		).toEqual([
			{ ...first, text: '{"server":"first","response":"A"}' },
			{ ...second, text: '{"server":"second","response":"B"}' },
			{ ...command, text: "run\nOutput:C" },
			secondCommand,
		])
	})

	it("refreshes cached MCP request metadata even when its response is unchanged", () => {
		const request: ClineMessage = { ts: 1, type: "ask", ask: "use_mcp_server", text: '{"server":"old"}' }
		const response: ClineMessage = { ts: 2, type: "say", say: "mcp_server_response", text: "output" }
		expect(consolidateCommands([request, response])[0]?.text).toBe('{"server":"old","response":"output"}')
		request.text = '{"server":"new"}'
		expect(consolidateCommands([request, response])[0]?.text).toBe('{"server":"new","response":"output"}')
	})

	it("invalidates cached text when MCP responses and command output shrink", () => {
		const command: ClineMessage = { ts: 1, type: "ask", ask: "command", text: "run" }
		const request: ClineMessage = { ts: 2, type: "ask", ask: "use_mcp_server", text: '{"server":"test"}' }
		const output: ClineMessage = { ts: 3, type: "say", say: "command_output", text: "A" }
		const response: ClineMessage = { ts: 4, type: "say", say: "mcp_server_response", text: "A" }
		const first = consolidateCommands([
			command,
			request,
			output,
			response,
			{ ...output, ts: 5, text: "B" },
			{ ...response, ts: 6, text: "B" },
		])
		expect(first[0]?.text).toBe("run\nOutput:A\nB")
		expect(JSON.parse(first[1]?.text ?? "{}")).toEqual({ server: "test", response: "A\nB" })

		const shortened = consolidateCommands([command, request, output, response])
		expect(shortened[0]?.text).toBe("run\nOutput:A")
		expect(JSON.parse(shortened[1]?.text ?? "{}")).toEqual({ server: "test", response: "A" })
	})

	it.each([
		[
			'{"server":"test","arguments":{"url":"example"}}',
			{ server: "test", arguments: { url: "example" }, response: "data" },
		],
		["[]", { response: "data" }],
		['["extra"]', { response: "data" }],
		['"value"', { response: "data" }],
		["null", { response: "data" }],
		["{", { response: "data" }],
		[undefined, { response: "data" }],
	] as const)("normalizes MCP request text %j while keeping the response", (text, expected) => {
		const result = consolidateCommands([
			{ ts: 1, type: "ask", ask: "use_mcp_server", text },
			{ ts: 2, type: "say", say: "mcp_server_response", text: "data" },
		])
		expect(JSON.parse(result[0]?.text ?? "{}")).toEqual(expected)
	})

	it("reuses unchanged MCP text across streaming updates but invalidates changed content and metadata", () => {
		const request: ClineMessage = { ts: 1, type: "ask", ask: "use_mcp_server", text: '{"server":"test"}' }
		const response: ClineMessage = {
			ts: 2,
			type: "say",
			say: "mcp_server_response",
			text: "large data".repeat(10_000),
		}
		const serialize = vi.spyOn(JSON, "stringify")
		try {
			consolidateCommands([request, response])
			const count = serialize.mock.calls.length
			request.isAnswered = true
			const unchanged = consolidateCommands([
				request,
				response,
				{ ts: 3, type: "say", say: "reasoning", text: "new chunk" },
			])
			expect(serialize.mock.calls.length).toBe(count)
			expect(unchanged[0]?.isAnswered).toBe(true)
			response.text = "updated"
			const changed = consolidateCommands([request, response])
			expect(serialize.mock.calls.length).toBe(count + 1)
			expect(JSON.parse(changed[0]?.text ?? "{}").response).toBe("updated")
		} finally {
			serialize.mockRestore()
		}
	})
	it("does not replace unrelated rows sharing a command timestamp", () => {
		const messages: ClineMessage[] = [
			{ ts: 1, type: "ask", ask: "command", text: "echo hello" },
			{ ts: 1, type: "say", say: "text", text: "assistant text" },
			{ ts: 1, type: "say", say: "command_output", text: "hello" },
		]
		expect(consolidateCommands(messages)).toEqual([
			{ ...messages[0], text: "echo hello\nOutput:hello" },
			messages[1],
		])
	})

	it("preserves independently interleaved command and MCP responses", () => {
		const messages: ClineMessage[] = [
			{ ts: 1, type: "ask", ask: "command", text: "echo hello" },
			{ ts: 2, type: "ask", ask: "use_mcp_server", text: '{"server":"test"}' },
			{ ts: 3, type: "say", say: "command_output", text: "hello" },
			{ ts: 4, type: "say", say: "mcp_server_response", text: "MCP data" },
		]
		const result = consolidateCommands(messages)
		expect(result).toHaveLength(2)
		expect(result[0]?.text).toBe("echo hello\nOutput:hello")
		expect(JSON.parse(result[1]?.text ?? "{}")).toEqual({ server: "test", response: "MCP data" })
	})

	it("assembles large output sequences once without losing chunks", () => {
		const messages: ClineMessage[] = [{ ts: 0, type: "ask", ask: "command", text: "run" }]
		for (let i = 1; i <= 5_000; i++)
			messages.push({ ts: i, type: "say", say: "command_output", text: `${i}:` + "x".repeat(1000) })
		const result = consolidateCommands(messages)
		expect(result).toHaveLength(1)
		expect(result[0]?.text).toBe(
			"run\nOutput:" +
				messages
					.slice(1)
					.map((message) => message.text)
					.join("\n"),
		)
	})
	describe("command sequences", () => {
		it("should consolidate command and command_output messages", () => {
			const messages: ClineMessage[] = [
				{ type: "ask", ask: "command", text: "ls", ts: 1000 },
				{ type: "ask", ask: "command_output", text: "file1.txt", ts: 1001 },
				{ type: "ask", ask: "command_output", text: "file2.txt", ts: 1002 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(1)
			expect(result[0]!.ask).toBe("command")
			expect(result[0]!.text).toBe(`ls\n${COMMAND_OUTPUT_STRING}file1.txt\nfile2.txt`)
		})

		it("should handle multiple command sequences", () => {
			const messages: ClineMessage[] = [
				{ type: "ask", ask: "command", text: "ls", ts: 1000 },
				{ type: "ask", ask: "command_output", text: "output1", ts: 1001 },
				{ type: "ask", ask: "command", text: "pwd", ts: 1002 },
				{ type: "ask", ask: "command_output", text: "output2", ts: 1003 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(2)
			expect(result[0]!.text).toBe(`ls\n${COMMAND_OUTPUT_STRING}output1`)
			expect(result[1]!.text).toBe(`pwd\n${COMMAND_OUTPUT_STRING}output2`)
		})

		it("should handle command without output", () => {
			const messages: ClineMessage[] = [
				{ type: "ask", ask: "command", text: "ls", ts: 1000 },
				{ type: "say", say: "text", text: "some text", ts: 1001 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(2)
			expect(result[0]!.ask).toBe("command")
			expect(result[0]!.text).toBe("ls")
			expect(result[1]!.say).toBe("text")
		})

		it("should handle duplicate outputs (ask and say with same text)", () => {
			const messages: ClineMessage[] = [
				{ type: "ask", ask: "command", text: "ls", ts: 1000 },
				{ type: "ask", ask: "command_output", text: "same output", ts: 1001 },
				{ type: "say", say: "command_output", text: "same output", ts: 1002 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(1)
			expect(result[0]!.text).toBe(`ls\n${COMMAND_OUTPUT_STRING}same output`)
		})
	})

	describe("MCP server sequences", () => {
		it("should consolidate use_mcp_server and mcp_server_response messages", () => {
			const messages: ClineMessage[] = [
				{
					type: "ask",
					ask: "use_mcp_server",
					text: JSON.stringify({ server: "test", tool: "myTool" }),
					ts: 1000,
				},
				{ type: "say", say: "mcp_server_response", text: "response data", ts: 1001 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(1)
			expect(result[0]!.ask).toBe("use_mcp_server")
			const parsed = JSON.parse(result[0]!.text || "{}")
			expect(parsed.server).toBe("test")
			expect(parsed.response).toBe("response data")
		})

		it("should handle MCP request without response", () => {
			const messages: ClineMessage[] = [
				{
					type: "ask",
					ask: "use_mcp_server",
					text: JSON.stringify({ server: "test" }),
					ts: 1000,
				},
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(1)
			expect(result[0]).toEqual(messages[0])
		})

		it("should handle multiple MCP responses", () => {
			const messages: ClineMessage[] = [
				{
					type: "ask",
					ask: "use_mcp_server",
					text: JSON.stringify({ server: "test" }),
					ts: 1000,
				},
				{ type: "say", say: "mcp_server_response", text: "response1", ts: 1001 },
				{ type: "say", say: "mcp_server_response", text: "response2", ts: 1002 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(1)
			const parsed = JSON.parse(result[0]!.text || "{}")
			expect(parsed.response).toBe("response1\nresponse2")
		})
	})

	describe("mixed messages", () => {
		it("should preserve non-command, non-MCP messages", () => {
			const messages: ClineMessage[] = [
				{ type: "say", say: "text", text: "before", ts: 1000 },
				{ type: "ask", ask: "command", text: "ls", ts: 1001 },
				{ type: "ask", ask: "command_output", text: "output", ts: 1002 },
				{ type: "say", say: "text", text: "after", ts: 1003 },
			]

			const result = consolidateCommands(messages)

			expect(result.length).toBe(3)
			expect(result[0]!.text).toBe("before")
			expect(result[1]!.text).toBe(`ls\n${COMMAND_OUTPUT_STRING}output`)
			expect(result[2]!.text).toBe("after")
		})

		it("should handle empty array", () => {
			const result = consolidateCommands([])
			expect(result).toEqual([])
		})
	})
})
