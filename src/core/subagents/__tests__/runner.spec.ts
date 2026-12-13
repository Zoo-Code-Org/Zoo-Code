import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { asyncStreamFrom } from "../../../test-utils/stream"
import type { ApiStreamChunk } from "../../../api/transform/stream"
import { runAgent } from "../runner"
import { inspectWorkspace } from "../workspace"

function options(chunks: ApiStreamChunk[]) {
	const controller = new AbortController()
	return {
		id: "test",
		signal: controller.signal,
		message: "find",
		rules: "rules",
		allowed: ["read_file" as const],
		reserve: vi.fn(),
		charge: vi.fn(),
		report: vi.fn(),
		inspect: vi.fn(async () => "file text"),
		api: {
			createMessage: vi
				.fn()
				.mockReturnValueOnce(asyncStreamFrom(chunks))
				.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "found" }])),
		},
		controller,
	}
}

describe("subagent research", () => {
	it.each([408, 429, 503, 401, 403])("handles HTTP %i without replaying a partial tool", async (status) => {
		const request = options([])
		request.api.createMessage
			.mockReset()
			.mockReturnValueOnce(
				(async function* () {
					yield { type: "tool_call", id: "unfinished", name: "read_file", arguments: '{"path":"x"}' }
					throw Object.assign(new Error("private response"), { status })
				})(),
			)
			.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "recovered" }]))
		const result = runAgent({ ...request, canRetry: () => true, retryDelayMs: 1 })
		if (status === 401 || status === 403) {
			await expect(result).rejects.toThrow("HTTP " + status)
			expect(request.reserve).toHaveBeenCalledOnce()
		} else {
			expect(await result).toBe("recovered")
			expect(request.reserve).toHaveBeenCalledTimes(2)
			expect(request.report).toHaveBeenCalledWith({ phase: "retry" })
		}
		expect(request.inspect).not.toHaveBeenCalled()
	})

	it("stops retries after two attempts", async () => {
		const request = options([])
		request.api.createMessage.mockReset().mockImplementation(() => asyncStreamFrom([]))
		await expect(runAgent({ ...request, canRetry: () => true, retryDelayMs: 1 })).rejects.toThrow("no answer")
		expect(request.reserve).toHaveBeenCalledTimes(3)
	})

	it("can be stopped while waiting for a retry", async () => {
		const request = options([])
		request.report.mockImplementation(({ phase }: { phase?: string }) => {
			if (phase === "retry") request.controller.abort()
		})
		await expect(runAgent({ ...request, canRetry: () => true })).rejects.toThrow()
		expect(request.reserve).toHaveBeenCalledOnce()
	})

	it("recovers from a missing file with a safe error result", async () => {
		const request = options([{ type: "tool_call", id: "missing", name: "read_file", arguments: '{"path":"file"}' }])
		request.inspect.mockRejectedValueOnce(new Error("private path"))
		expect(await runAgent(request)).toBe("found")
		const history = request.api.createMessage.mock.calls[1][1]
		expect(history[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "missing", is_error: true })
		expect(JSON.stringify(history)).not.toContain("private path")
	})

	it("reserves the last request for the answer and bounds long output", async () => {
		const request = options([])
		request.api.createMessage
			.mockReset()
			.mockImplementation((_prompt: string, _messages: unknown, metadata: { tools?: unknown }) =>
				metadata.tools
					? asyncStreamFrom([
							{ type: "tool_call", id: "call", name: "read_file", arguments: '{"path":"file"}' },
						])
					: asyncStreamFrom([{ type: "text", text: "a".repeat(25000) }]),
			)
		const result = await runAgent(request)
		expect(result).toContain("[Output truncated]")
		expect(result.length).toBeLessThanOrEqual(12000)
		expect(request.reserve).toHaveBeenCalledTimes(12)
		expect(request.inspect).toHaveBeenCalledTimes(11)
	})

	it("keeps the signed request prefix and disables tools on the final summary", async () => {
		const request = options([])
		request.api.createMessage
			.mockReset()
			.mockImplementation((_prompt: string, _messages: unknown, metadata: { tool_choice?: string }) =>
				metadata.tool_choice === "none"
					? asyncStreamFrom([{ type: "text", text: "summary" }])
					: asyncStreamFrom([
							{ type: "thinking_complete", thinking: "original", signature: "signature" },
							{ type: "tool_call", id: "call", name: "read_file", arguments: '{"path":"file"}' },
						]),
			)
		await expect(runAgent(request)).resolves.toBe("summary")
		const calls = request.api.createMessage.mock.calls
		expect(calls).toHaveLength(12)
		const [prompt, history, metadata] = calls[11]
		expect(prompt).toBe(calls[0][0])
		expect(calls[0][2].tools).toHaveLength(1)
		expect(metadata.tools).toEqual(calls[0][2].tools)
		expect(metadata.tool_choice).toBe("none")
		expect(history[1].content[0]).toEqual({ type: "thinking", thinking: "original", signature: "signature" })
		expect(history.at(-1)).toEqual({ role: "user", content: expect.stringContaining("Summarize") })
		expect(request.inspect).toHaveBeenCalledTimes(11)
	})

	it("rejects oversized complete arguments before inspecting files", async () => {
		const request = options([
			{ type: "tool_call", id: "large", name: "read_file", arguments: '{"path":"file"}' + " ".repeat(4096) },
		])
		await expect(runAgent(request)).rejects.toThrow("Invalid tool stream")
		expect(request.inspect).not.toHaveBeenCalled()
	})

	it.each(["read_file", "search_files"] as const)(
		"rejects a swapped file descriptor during %s",
		async (operation) => {
			const base = await fs.mkdtemp(path.join(os.tmpdir(), "agent-"))
			const root = path.join(base, "root")
			try {
				await fs.mkdir(root)
				await fs.writeFile(path.join(root, "file"), "safe")
				const outside = path.join(base, "outside")
				await fs.writeFile(outside, "secret")
				const open = fs.open
				// Simulate a parent link swapped only during open. Path checks still see the approved file.
				const spy = vi.spyOn(fs, "open").mockImplementationOnce(() => open(outside, "r"))
				try {
					const input = operation === "read_file" ? { path: "file" } : { path: ".", query: "secret" }
					await expect(
						inspectWorkspace(root, operation, input, () => true, new AbortController().signal),
					).rejects.toThrow("Access denied")
					expect(spy).toHaveBeenCalledOnce()
				} finally {
					spy.mockRestore()
				}
			} finally {
				await fs.rm(base, { recursive: true, force: true })
			}
		},
	)

	it("reports the output limit within the final matching file", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-"))
		try {
			await fs.writeFile(path.join(root, "matches"), ("needle" + "x".repeat(290) + "\n").repeat(200))
			expect(
				await inspectWorkspace(
					root,
					"search_files",
					{ path: ".", query: "needle" },
					() => true,
					new AbortController().signal,
				),
			).toContain("[Limit reached.")
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})

	it("retains other results when an entry disappears during inspection", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-")))
		try {
			const gone = path.join(root, "gone")
			await fs.writeFile(gone, "gone")
			await fs.writeFile(path.join(root, "keep"), "keep")
			const realpath = fs.realpath
			const spy = vi.spyOn(fs, "realpath").mockImplementation(async (file) => {
				if (file === gone) await fs.unlink(gone)
				return realpath(file)
			})
			try {
				await expect(
					inspectWorkspace(root, "list_files", { path: "." }, () => true, new AbortController().signal),
				).resolves.toBe("keep\n")
				await expect(
					inspectWorkspace(root, "list_files", { path: "missing" }, () => true, new AbortController().signal),
				).rejects.toThrow()
			} finally {
				spy.mockRestore()
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})

	it("reports incomplete reads and searches beyond the scan limit", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-")))
		try {
			await fs.writeFile(path.join(root, "large"), "line\n".repeat(60000) + "needle")
			const signal = new AbortController().signal
			expect(
				await inspectWorkspace(root, "read_file", { path: "large", offset: 60001 }, () => true, signal),
			).toContain("Scan incomplete")
			expect(
				await inspectWorkspace(root, "search_files", { path: ".", query: "needle" }, () => true, signal),
			).toContain("Scan incomplete")
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})

	it("streams a split read call and does not publish reasoning", async () => {
		const request = options([
			{ type: "reasoning", text: "private" },
			{ type: "tool_call_partial", index: 0, arguments: '{"path":' },
			{ type: "tool_call_partial", index: 0, name: "read_file", id: "call", arguments: '"file"}' },
			{ type: "usage", inputTokens: 20, outputTokens: 10 },
		])
		expect(await runAgent(request)).toBe("found")
		expect(request.inspect).toHaveBeenCalledWith("read_file", { path: "file" })
		expect(request.reserve).toHaveBeenCalledTimes(2)
		expect(request.charge).toHaveBeenCalledOnce()
		expect(JSON.stringify(request.report.mock.calls)).not.toContain("private")
	})
	it.each(["spawn_agent", "execute_command", "write_to_file", "search_files"])("blocks %s", async (name) => {
		const request = options([{ type: "tool_call", name, id: "a", arguments: "{}" }])
		await expect(runAgent(request)).rejects.toThrow()
		expect(request.inspect).not.toHaveBeenCalled()
	})
	it("does not expose provider exceptions in the monitor", async () => {
		const request = options([])
		request.api.createMessage.mockReset().mockReturnValue(
			(async function* () {
				yield { type: "text", text: "starting" }
				throw new Error("private response")
			})(),
		)
		await expect(runAgent(request)).rejects.toThrow("The subagent model request failed.")
		expect(JSON.stringify(request.report.mock.calls)).not.toContain("private response")
	})

	it("keeps synchronous provider errors out of the saved result", async () => {
		const request = options([])
		request.api.createMessage.mockReset().mockImplementation(() => {
			throw new Error("private request headers")
		})
		await expect(runAgent(request)).rejects.toThrow(/^The subagent model request failed\.$/)
	})

	it("settles cancellation when the provider ignores its signal", async () => {
		const request = options([])
		request.api.createMessage.mockReset().mockReturnValue(
			(async function* () {
				await new Promise<void>(() => {})
				yield { type: "text", text: "late" }
			})(),
		)
		const pending = runAgent(request)
		request.controller.abort()
		await expect(pending).rejects.toThrow()
		expect(request.inspect).not.toHaveBeenCalled()
	})

	it("aborts before sending another request", async () => {
		const request = options([{ type: "tool_call", name: "read_file", id: "a", arguments: '{"path":"file"}' }])
		request.inspect.mockImplementation(async () => {
			request.controller.abort()
			return ""
		})
		await expect(runAgent(request)).rejects.toThrow()
		expect(request.reserve).toHaveBeenCalledOnce()
	})
	it.each(["list_files", "search_files", "read_file"] as const)(
		"excludes Git metadata from %s",
		async (operation) => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-")))
			try {
				await fs.mkdir(path.join(root, ".git"))
				await fs.writeFile(path.join(root, ".git", "config"), "private")
				await fs.writeFile(path.join(root, ".gitignore"), "public")
				const inspect = (requested: string) =>
					inspectWorkspace(
						root,
						operation,
						{ path: requested, query: "private" },
						() => true,
						new AbortController().signal,
					)
				await expect(inspect(operation === "read_file" ? ".git/config" : ".git")).rejects.toThrow(
					"Access denied",
				)
				const visible = await inspect(operation === "read_file" ? ".gitignore" : ".")
				expect(visible).toBe({ list_files: ".gitignore\n", search_files: "", read_file: "public" }[operation])
			} finally {
				await fs.rm(root, { recursive: true, force: true })
			}
		},
	)

	it("limits file operations to permitted paths and excludes symlinks", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-")))
		try {
			await fs.writeFile(path.join(root, "permitted"), "finding")
			await fs.writeFile(path.join(root, "hidden"), "secret finding")
			await fs.symlink(path.join(root, "hidden"), path.join(root, "link"))
			const allowed = (file: string) => !file.endsWith("hidden")
			const signal = new AbortController().signal
			for (const file of ["../", "hidden", "link"])
				await expect(inspectWorkspace(root, "read_file", { path: file }, allowed, signal)).rejects.toThrow()
			expect(await inspectWorkspace(root, "list_files", { path: "." }, allowed, signal)).toBe("permitted\n")
			expect(await inspectWorkspace(root, "search_files", { path: ".", query: "finding" }, allowed, signal)).toBe(
				"permitted:1:finding\n",
			)
			expect(await inspectWorkspace(root, "read_file", { path: "permitted" }, allowed, signal)).toBe("finding")
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})
})
