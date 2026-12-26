import { beforeEach, describe, expect, it, vi } from "vitest"

import { providerIdentifiers } from "@roo-code/types"

import { MAX_RESPONSE_BYTES, ZooRemoteControlClient } from "../ZooRemoteControlClient.js"

function reply(status: number, body?: unknown) {
	return new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), { status })
}

describe("ZooRemoteControlClient", () => {
	let fetchFn: ReturnType<typeof vi.fn<typeof fetch>>
	let getSessionToken: ReturnType<typeof vi.fn<() => string>>
	let getBaseUrl: ReturnType<typeof vi.fn<() => string>>
	let log: ReturnType<typeof vi.fn<(message: string) => void>>
	let client: ZooRemoteControlClient

	beforeEach(() => {
		fetchFn = vi.fn<typeof fetch>()
		getSessionToken = vi.fn(() => "zoo_ext_token")
		getBaseUrl = vi.fn(() => "https://www.zoocode.dev/")
		log = vi.fn()
		client = new ZooRemoteControlClient({
			getBaseUrl,
			getSessionToken,
			fetchFn,
			log,
		})
	})

	it("returns 401 when no session token is present", async () => {
		getSessionToken.mockReturnValue("")
		const result = await client.postPresence({
			instanceId: "i1",
			apiProvider: providerIdentifiers.zooGateway,
			online: true,
		})
		expect(result).toEqual({ ok: false, status: 401 })
		expect(fetchFn).not.toHaveBeenCalled()
	})

	it("attaches a 30s abort deadline to every request", async () => {
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout")
		fetchFn.mockResolvedValue(reply(200))
		await client.postPresence({
			instanceId: "i1",
			apiProvider: providerIdentifiers.zooGateway,
			online: true,
		})
		const init = fetchFn.mock.calls[0]?.[1]
		expect(timeoutSpy).toHaveBeenCalledWith(30_000)
		expect(init?.signal).toBe(timeoutSpy.mock.results[0]?.value)
		timeoutSpy.mockRestore()
	})

	it("posts presence with bearer auth", async () => {
		fetchFn.mockResolvedValue(reply(200))
		const presence = {
			instanceId: "i1",
			apiProvider: providerIdentifiers.zooGateway,
			online: true,
		}
		const result = await client.postPresence(presence)
		expect(result).toEqual({ ok: true, status: 200 })
		expect(fetchFn).toHaveBeenCalledWith(
			"https://www.zoocode.dev/api/extension/remote/presence",
			expect.objectContaining({
				method: "POST",
				redirect: "error",
				headers: expect.objectContaining({
					Authorization: "Bearer zoo_ext_token",
					"Content-Type": "application/json",
				}),
				body: JSON.stringify(presence),
			}),
		)
	})

	it("posts events", async () => {
		fetchFn.mockResolvedValue(reply(200))
		const events = [{ type: "task_idle" as const, taskId: "t1", timestamp: 1 }]
		await client.postEvents("inst-1", events)
		expect(fetchFn).toHaveBeenCalledWith(
			"https://www.zoocode.dev/api/extension/remote/events",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ instanceId: "inst-1", events }),
			}),
		)
	})

	it("posts snapshots", async () => {
		fetchFn.mockResolvedValue(reply(200))
		const snapshot = {
			instanceId: "inst-1",
			taskId: "t1",
			messages: [{ ts: 1, type: "say" as const, say: "text" as const, text: "hi" }],
			mode: "code",
		}
		await client.postSnapshot(snapshot)
		expect(fetchFn).toHaveBeenCalledWith(
			"https://www.zoocode.dev/api/extension/remote/snapshot",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify(snapshot),
			}),
		)
	})

	it("parses command list responses", async () => {
		fetchFn.mockResolvedValue(
			reply(200, {
				commands: [
					{ commandId: "c1", type: "message", payload: { text: "hi" } },
					{ commandId: "c2", type: "approve_ask", taskId: "t1", payload: { askTs: 42 } },
					{ commandId: "c3", type: "switch_model", payload: { modelId: "m" } },
				],
			}),
		)
		const result = await client.getCommands("inst-1")
		expect(result).toEqual({
			ok: true,
			status: 200,
			body: {
				commands: [
					{ commandId: "c1", type: "message", payload: { text: "hi" } },
					{ commandId: "c2", type: "approve_ask", taskId: "t1", payload: { askTs: 42 } },
					{ commandId: "c3", type: "switch_model", payload: { modelId: "m" } },
				],
				invalidCommandIds: [],
			},
		})
		expect(fetchFn).toHaveBeenCalledWith(
			"https://www.zoocode.dev/api/extension/remote/commands?instanceId=inst-1",
			expect.objectContaining({ method: "GET" }),
		)
	})

	it("keeps a valid command when another command in the batch is invalid", async () => {
		fetchFn.mockResolvedValue(
			reply(200, {
				commands: [
					{ commandId: "bad", type: "not_a_real_command" },
					{ commandId: "huge", type: "message", payload: { text: "x".repeat(100_001) } },
					{ commandId: "good", type: "message", taskId: "t1", payload: { text: "hi" } },
				],
			}),
		)
		const result = await client.getCommands("inst-1")
		expect(result.ok).toBe(true)
		expect(result.body?.commands).toEqual([
			{ commandId: "good", type: "message", taskId: "t1", payload: { text: "hi" } },
		])
		expect(result.body?.invalidCommandIds).toEqual(["bad", "huge"])
	})

	it("retains the first 25 commands from an oversized batch and marks the rest failed", async () => {
		const sent = Array.from({ length: 26 }, (_, index) =>
			index % 2
				? { commandId: `c${index}`, type: "switch_model", payload: { modelId: `m${index}` } }
				: { commandId: `c${index}`, type: "message", payload: { text: `text ${index}` } },
		)
		fetchFn.mockResolvedValue(
			reply(200, {
				commands: sent,
			}),
		)
		const result = await client.getCommands("inst-1")
		expect(result.ok).toBe(true)
		expect(result.body?.commands).toEqual(sent.slice(0, 25))
		expect(result.body?.invalidCommandIds).toEqual(["c25"])
	})

	it("returns status 0 when getCommands JSON body is malformed", async () => {
		fetchFn.mockResolvedValue(reply(200, "not json"))
		const result = await client.getCommands("inst-1")
		expect(result).toEqual({ ok: false, status: 0 })
		expect(log).toHaveBeenCalledWith(expect.stringContaining("not valid JSON"))
	})

	it("returns status 0 when the command envelope is not a list", async () => {
		fetchFn.mockResolvedValue(reply(200, { commands: "nope" }))
		const result = await client.getCommands("inst-1")
		expect(result).toEqual({ ok: false, status: 0 })
		expect(log).toHaveBeenCalledWith(expect.stringContaining("invalid command envelope"))
	})

	it("acks commands", async () => {
		fetchFn.mockResolvedValue(reply(200))
		await client.ackCommand({ commandId: "c1", status: "acked" })
		expect(fetchFn).toHaveBeenCalledWith(
			"https://www.zoocode.dev/api/extension/remote/commands/c1/ack",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ commandId: "c1", status: "acked" }),
			}),
		)
	})

	it("returns non-ok status without throwing", async () => {
		fetchFn.mockResolvedValue(reply(404))
		const result = await client.getCommands("inst-1")
		expect(result).toEqual({ ok: false, status: 404 })
		expect(log).not.toHaveBeenCalled()
	})

	it("logs non-404 failures", async () => {
		fetchFn.mockResolvedValue(reply(500))
		await client.postEvents("inst-1", [])
		expect(log).toHaveBeenCalledWith(expect.stringContaining("500"))
	})

	it("returns status 0 when fetch throws", async () => {
		fetchFn.mockRejectedValue(new Error("network down"))
		const result = await client.postPresence({
			instanceId: "i1",
			apiProvider: providerIdentifiers.zooGateway,
			online: true,
		})
		expect(result).toEqual({ ok: false, status: 0 })
		expect(log).toHaveBeenCalledWith(expect.stringContaining("network down"))
	})

	it("gives up when the deadline passes while the request is still pending", async () => {
		const deadline = new AbortController()
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal)
		fetchFn.mockImplementation(
			(_url, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new DOMException("timed out", "TimeoutError")))
				}),
		)
		let settled = false
		const pending = client.postPresence({
			instanceId: "i1",
			apiProvider: providerIdentifiers.zooGateway,
			online: true,
		})
		void pending.then(() => (settled = true))
		await Promise.resolve()
		expect(settled).toBe(false)

		deadline.abort()

		await expect(pending).resolves.toEqual({ ok: false, status: 0 })
		timeoutSpy.mockRestore()
	})

	it("releases response bodies it does not read", async () => {
		const success = reply(200, "ok")
		const failure = reply(500, "boom")
		const successCancel = vi.spyOn(success.body!, "cancel")
		const failureCancel = vi.spyOn(failure.body!, "cancel")
		fetchFn.mockResolvedValueOnce(success).mockResolvedValueOnce(failure)

		await client.postEvents("inst-1", [])
		await client.postEvents("inst-1", [])

		expect(successCancel).toHaveBeenCalled()
		expect(failureCancel).toHaveBeenCalled()
	})

	it("returns without waiting for an unread body to finish cancelling", async () => {
		const stuck = reply(200, "ok")
		vi.spyOn(stuck.body!, "cancel").mockReturnValue(new Promise(() => {}))
		fetchFn.mockResolvedValue(stuck)

		await expect(client.postEvents("inst-1", [])).resolves.toEqual({ ok: true, status: 200 })
	})

	it("sends the session token only over HTTPS unless plain HTTP to this machine is allowed", async () => {
		fetchFn.mockImplementation(async () => reply(200))
		const presence = { instanceId: "i1", apiProvider: providerIdentifiers.zooGateway, online: true }
		const refused = [
			"http://www.zoocode.dev",
			"ftp://www.zoocode.dev",
			"not a url",
			"http://localhost:3000",
			"http://127.0.0.1:3000",
			"http://[::1]:3000",
		]

		for (const url of refused) {
			getBaseUrl.mockReturnValue(url)
			expect(await client.postPresence(presence)).toEqual({ ok: false, status: 0 })
		}
		expect(fetchFn).not.toHaveBeenCalled()

		const devClient = new ZooRemoteControlClient({
			getBaseUrl,
			getSessionToken,
			fetchFn,
			log,
			allowLoopbackHttp: true,
		})
		const results = []
		for (const url of [...refused, "https://www.zoocode.dev"]) {
			getBaseUrl.mockReturnValue(url)
			results.push((await devClient.postPresence(presence)).ok)
		}
		expect(results).toEqual([false, false, false, true, true, true, true])
		expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
			"http://localhost:3000/api/extension/remote/presence",
			"http://127.0.0.1:3000/api/extension/remote/presence",
			"http://[::1]:3000/api/extension/remote/presence",
			"https://www.zoocode.dev/api/extension/remote/presence",
		])
	})

	it("refuses a poll response declared larger than the size limit without reading it", async () => {
		const cancel = vi.fn(async () => {})
		const body = new ReadableStream<Uint8Array>({ cancel })
		fetchFn.mockResolvedValue(
			new Response(body, { status: 200, headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } }),
		)
		expect(await client.getCommands("inst-1")).toEqual({ ok: false, status: 0 })
		expect(cancel).toHaveBeenCalled()
		expect(log).toHaveBeenCalledWith(
			`[ZooRemoteControl] GET /api/extension/remote/commands?instanceId=inst-1 failed: response larger than ${MAX_RESPONSE_BYTES} bytes`,
		)
	})

	it("stops reading a poll response once it passes the size limit", async () => {
		const chunk = new Uint8Array(8 * 1024 * 1024)
		let sent = 0
		const cancel = vi.fn()
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					sent += 1
					controller.enqueue(chunk)
				},
				cancel,
			},
			{ highWaterMark: 0 },
		)
		fetchFn.mockResolvedValue(new Response(body, { status: 200 }))
		expect(await client.getCommands("inst-1")).toEqual({ ok: false, status: 0 })
		expect(sent).toBe(Math.floor(MAX_RESPONSE_BYTES / chunk.byteLength) + 1)
		expect(cancel).toHaveBeenCalled()
	})

	it("decodes a poll response split across chunks, multi-byte characters included", async () => {
		const text = JSON.stringify({
			commands: [{ commandId: "c1", type: "message", taskId: "t1", payload: { text: "héllo ✓" } }],
		})
		const bytes = new TextEncoder().encode(text)
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3))
				controller.close()
			},
		})
		fetchFn.mockResolvedValue(new Response(body, { status: 200 }))
		expect(await client.getCommands("inst-1")).toEqual({
			ok: true,
			status: 200,
			body: {
				commands: [{ commandId: "c1", type: "message", taskId: "t1", payload: { text: "héllo ✓" } }],
				invalidCommandIds: [],
			},
		})
	})
})
