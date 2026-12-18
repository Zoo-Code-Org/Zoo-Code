// npx vitest run api/providers/__tests__/openai-transport-deadline.spec.ts
//
// Transport-level proof for the request deadline dispatcher: behind an
// OpenAI-compatible handler, the undici idle deadlines (headers/body)
// must follow apiRequestTimeout instead of undici's hidden 300s defaults
// that drop long requests with "TypeError: terminated" (issue #1407).
// A patched global fetch must not drop the dispatcher (the SDK captures
// the bundled undici fetch at construction). Proxy routes must keep
// both the proxy and the deadline. Local servers only; no external
// network.

import * as http from "node:http"
import * as net from "node:net"
import type { AddressInfo } from "node:net"
import { setTimeout as delay } from "node:timers/promises"

import nock from "nock"

import OpenAI from "openai"

import { OpenAiHandler } from "../openai"
import { createRequestDeadlineFetchOptions } from "../utils/request-deadlines"
import type { ApiHandlerOptions } from "../../../shared/api"

vitest.mock("../utils/timeout-config", () => ({
	getApiRequestTimeout: vitest.fn(),
}))

vitest.mock("../../../utils/networkProxy", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../utils/networkProxy")>()
	return {
		...actual,
		isProxyEnabled: vitest.fn().mockReturnValue(false),
		getProxyConfig: vitest.fn().mockReturnValue({
			enabled: false,
			serverUrl: "http://127.0.0.1:8888",
			tlsInsecure: false,
			isDebugMode: false,
		}),
	}
})

import { getApiRequestTimeout } from "../utils/timeout-config"
import { getProxyConfig, isProxyEnabled } from "../../../utils/networkProxy"
import { clearAllMocks } from "../../../test-utils/reset"
import { collectStream } from "../../../test-utils/stream"

const SERVER_DELAY_MS = 2500
const BODY_GAP_MS = 2500
const TIGHT_DEADLINE_MS = 300
const GENEROUS_DEADLINE_MS = 8000
const ELAPSED_SLACK_MS = 2500

const servers: http.Server[] = []
const pendingTimers = new Set<AbortController>()
let proxyHits = 0

const savedEnv: Record<string, string | undefined> = {}
for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"]) {
	savedEnv[key] = process.env[key]
}

// Schedules `write` to run after `ms`. The timer aborts when the response
// closes or when teardown runs, so no delayed callback fires after the
// server is gone. Expected cancellation does not fail the test.
function scheduleDelayedResponse(res: http.ServerResponse, ms: number, write: () => void): void {
	const controller = new AbortController()
	pendingTimers.add(controller)
	res.once("close", () => {
		controller.abort()
	})
	void delay(ms, undefined, { signal: controller.signal })
		.then(write)
		.catch((error: unknown) => {
			if (!controller.signal.aborted) {
				throw error
			}
		})
		.finally(() => {
			pendingTimers.delete(controller)
		})
}

function clearProxyEnv(): void {
	for (const key of Object.keys(savedEnv)) {
		delete process.env[key]
	}
}

beforeAll(() => {
	// Local servers only: the net-connect guard documents the
	// no-external-network intent for the requests below.
	nock.enableNetConnect("127.0.0.1")
})

beforeEach(() => {
	clearAllMocks()
	clearProxyEnv()
	vitest.mocked(isProxyEnabled).mockReturnValue(false)
	vitest.mocked(getProxyConfig).mockReturnValue({
		enabled: false,
		serverUrl: "http://127.0.0.1:8888",
		tlsInsecure: false,
		isDebugMode: false,
	})
	proxyHits = 0
})

afterAll(async () => {
	// Cancel pending delayed responses before the servers close.
	for (const controller of pendingTimers) {
		controller.abort()
	}
	pendingTimers.clear()
	for (const server of servers) {
		server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
	nock.disableNetConnect()
	clearProxyEnv()
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value !== undefined) process.env[key] = value
	}
})

function listen(server: http.Server): Promise<number> {
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port))
	})
}

function startServer(behavior: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<number> {
	const server = http.createServer(behavior)
	servers.push(server)
	return listen(server)
}

// A minimal HTTP CONNECT proxy. It counts each tunnel and forwards the
// tunneled socket to the origin, so a test can prove proxy traffic
// happened and still arrived at the delaying origin.
function startProxy(): Promise<number> {
	const proxy = http.createServer()
	proxy.on("connect", (req, clientSocket, head) => {
		proxyHits++
		const [host, portText] = (req.url ?? "").split(":")
		const port = Number.parseInt(portText ?? "80", 10)
		const serverSocket = net.connect(port, host, () => {
			clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
			if (head?.length) serverSocket.write(head)
			serverSocket.pipe(clientSocket)
			clientSocket.pipe(serverSocket)
		})
		serverSocket.on("error", () => clientSocket.destroy())
		clientSocket.on("error", () => serverSocket.destroy())
	})
	servers.push(proxy)
	return listen(proxy)
}

function sseChunk(content: string): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-deadline",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "gpt-4",
		choices: [{ index: 0, delta: { content }, finish_reason: null }],
	})}\n\n`
}

function makeHandler(baseUrl: string): OpenAiHandler {
	const options: ApiHandlerOptions = {
		apiModelId: "gpt-4",
		openAiModelId: "gpt-4",
		openAiBaseUrl: baseUrl,
		openAiApiKey: "test-key-local-only",
	}
	return new OpenAiHandler(options)
}

// A VS Code style patched global fetch: it drops init.dispatcher. The
// SDK must still enforce the deadline through the bundled fetch it
// captured at construction.
function installDispatcherStrippingFetch(): () => void {
	const realFetch = globalThis.fetch
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const rest = { ...(init ?? {}) } as RequestInit & { dispatcher?: unknown }
		delete rest.dispatcher
		return realFetch(input, rest)
	}) as typeof fetch
	return () => {
		globalThis.fetch = realFetch
	}
}

describe("OpenAI transport honors the configured request deadline", () => {
	it("drops a non-streaming request whose response headers exceed the deadline", async () => {
		vitest.mocked(getApiRequestTimeout).mockReturnValue(TIGHT_DEADLINE_MS)
		const port = await startServer((_req, res) => {
			scheduleDelayedResponse(res, SERVER_DELAY_MS, () => {
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ choices: [{ message: { content: "late" }, finish_reason: "stop" }] }))
			})
		})

		const handler = makeHandler(`http://127.0.0.1:${port}/v1`)
		const started = Date.now()

		await expect(handler.completePrompt("ping")).rejects.toThrow("timed out")
		expect(Date.now() - started).toBeLessThan(TIGHT_DEADLINE_MS + ELAPSED_SLACK_MS)
	})

	it("drops a request at the transport deadline when the SDK timeout is far larger", async () => {
		// SDK timeout 60000 with no retries: only the transport deadline
		// (300 ms) can reject. The handler cases set both deadlines to
		// the same budget, so this case pins the transport alone
		// (PR 2690 review round, thread 4939179036).
		const port = await startServer((_req, res) => {
			scheduleDelayedResponse(res, SERVER_DELAY_MS, () => {
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ choices: [{ message: { content: "late" }, finish_reason: "stop" }] }))
			})
		})

		const client = new OpenAI({
			baseURL: `http://127.0.0.1:${port}/v1`,
			apiKey: "test-key-local-only",
			timeout: 60000,
			maxRetries: 0,
			...createRequestDeadlineFetchOptions(TIGHT_DEADLINE_MS, `http://127.0.0.1:${port}/v1`),
		})
		const started = Date.now()

		await expect(
			client.chat.completions.create({ model: "gpt-4", messages: [{ role: "user", content: "ping" }] }),
		).rejects.toThrow("timed out")
		expect(Date.now() - started).toBeLessThan(TIGHT_DEADLINE_MS + ELAPSED_SLACK_MS)
	})

	it("lets a slow response complete when the deadline exceeds the wait", async () => {
		vitest.mocked(getApiRequestTimeout).mockReturnValue(GENEROUS_DEADLINE_MS)
		const port = await startServer((_req, res) => {
			scheduleDelayedResponse(res, SERVER_DELAY_MS, () => {
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ choices: [{ message: { content: "late" }, finish_reason: "stop" }] }))
			})
		})

		const handler = makeHandler(`http://127.0.0.1:${port}/v1`)
		const result = await handler.completePrompt("ping")

		expect(result).toBe("late")
	})

	it("keeps the deadline when the global fetch drops init.dispatcher", async () => {
		vitest.mocked(getApiRequestTimeout).mockReturnValue(TIGHT_DEADLINE_MS)
		const port = await startServer((_req, res) => {
			scheduleDelayedResponse(res, SERVER_DELAY_MS, () => {
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ choices: [{ message: { content: "late" }, finish_reason: "stop" }] }))
			})
		})

		const restore = installDispatcherStrippingFetch()
		try {
			const handler = makeHandler(`http://127.0.0.1:${port}/v1`)
			const started = Date.now()

			// The handler SDK timeout equals the transport budget here.
			// The patched-fetch case below separates the two deadlines.
			await expect(handler.completePrompt("ping")).rejects.toThrow("timed out")
			expect(Date.now() - started).toBeLessThan(TIGHT_DEADLINE_MS + ELAPSED_SLACK_MS)
		} finally {
			restore()
		}
	})

	it("keeps a streaming body alive across an idle gap under the deadline", async () => {
		vitest.mocked(getApiRequestTimeout).mockReturnValue(GENEROUS_DEADLINE_MS)
		const port = await startServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" })
			res.write(sseChunk("alpha"))
			scheduleDelayedResponse(res, BODY_GAP_MS, () => {
				res.write(sseChunk("omega"))
				res.write("data: [DONE]\n\n")
				res.end()
			})
		})

		const handler = makeHandler(`http://127.0.0.1:${port}/v1`)
		const chunks = await collectStream(handler.createMessage("sys", [{ role: "user", content: "ping" }]))
		const text = chunks
			.filter((chunk) => chunk.type === "text")
			.map((chunk) => chunk.text)
			.join("")

		expect(text).toBe("alphaomega")
	})

	it("drops a streaming body that idles past the deadline", async () => {
		vitest.mocked(getApiRequestTimeout).mockReturnValue(TIGHT_DEADLINE_MS)
		const port = await startServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" })
			res.write(sseChunk("alpha"))
			// Silence: the body goes idle past the configured deadline.
			scheduleDelayedResponse(res, BODY_GAP_MS, () => {
				res.write(sseChunk("omega"))
				res.end()
			})
		})

		const handler = makeHandler(`http://127.0.0.1:${port}/v1`)
		const started = Date.now()

		await expect(collectStream(handler.createMessage("sys", [{ role: "user", content: "ping" }]))).rejects.toThrow(
			"terminated",
		)
		expect(Date.now() - started).toBeLessThan(TIGHT_DEADLINE_MS + ELAPSED_SLACK_MS)
	})

	it("keeps the deadline through the debug proxy", async () => {
		const proxyPort = await startProxy()
		const port = await startServer((_req, res) => {
			scheduleDelayedResponse(res, SERVER_DELAY_MS, () => {
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ choices: [{ message: { content: "via-proxy" }, finish_reason: "stop" }] }))
			})
		})

		vitest.mocked(isProxyEnabled).mockReturnValue(true)
		vitest.mocked(getProxyConfig).mockReturnValue({
			enabled: true,
			serverUrl: `http://127.0.0.1:${proxyPort}`,
			tlsInsecure: false,
			isDebugMode: true,
		})
		vitest.mocked(getApiRequestTimeout).mockReturnValue(TIGHT_DEADLINE_MS)

		const handler = makeHandler(`http://127.0.0.1:${port}/v1`)
		await expect(handler.completePrompt("ping")).rejects.toThrow("timed out")
		expect(proxyHits).toBeGreaterThan(0)

		// A generous budget completes through the same proxy.
		vitest.mocked(getApiRequestTimeout).mockReturnValue(GENEROUS_DEADLINE_MS)
		const patientHandler = makeHandler(`http://127.0.0.1:${port}/v1`)
		await expect(patientHandler.completePrompt("ping")).resolves.toBe("via-proxy")
	})

	it("keeps the deadline and the proxy for an environment proxy", async () => {
		const proxyPort = await startProxy()
		const port = await startServer((_req, res) => {
			scheduleDelayedResponse(res, SERVER_DELAY_MS, () => {
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ choices: [{ message: { content: "via-env-proxy" }, finish_reason: "stop" }] }))
			})
		})

		process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`
		vitest.mocked(getApiRequestTimeout).mockReturnValue(TIGHT_DEADLINE_MS)

		const handler = makeHandler(`http://127.0.0.1:${port}/v1`)
		await expect(handler.completePrompt("ping")).rejects.toThrow("timed out")
		expect(proxyHits).toBeGreaterThan(0)

		vitest.mocked(getApiRequestTimeout).mockReturnValue(GENEROUS_DEADLINE_MS)
		const patientHandler = makeHandler(`http://127.0.0.1:${port}/v1`)
		await expect(patientHandler.completePrompt("ping")).resolves.toBe("via-env-proxy")
	})

	it("connects directly and keeps the deadline when NO_PROXY excludes the origin", async () => {
		const proxyPort = await startProxy()
		const port = await startServer((_req, res) => {
			scheduleDelayedResponse(res, SERVER_DELAY_MS, () => {
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ choices: [{ message: { content: "direct" }, finish_reason: "stop" }] }))
			})
		})

		process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`
		process.env.NO_PROXY = "127.0.0.1"
		vitest.mocked(getApiRequestTimeout).mockReturnValue(TIGHT_DEADLINE_MS)

		const handler = makeHandler(`http://127.0.0.1:${port}/v1`)
		await expect(handler.completePrompt("ping")).rejects.toThrow("timed out")
		expect(proxyHits).toBe(0)
	})
})
