vi.mock("../../../i18n", () => ({ t: (key: string) => key }))

vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: () => ({
			get: (_key: string, defaultValue: unknown) => defaultValue,
		}),
	},
	window: { showErrorMessage },
	env: { openExternal: vi.fn(), uriScheme: "vscode", appName: "VS Code" },
	Uri: { parse: (value: string) => value },
}))

const { getZooGatewayModels, resolveSession, showErrorMessage } = vi.hoisted(() => ({
	getZooGatewayModels: vi.fn(),
	showErrorMessage: vi
		.fn<(message: string, ...items: string[]) => Promise<string | undefined>>()
		.mockResolvedValue(undefined),
	resolveSession: vi.fn((token?: string) => token),
}))

vi.mock("@roo-code/telemetry", () => ({ TelemetryService: { instance: { captureEvent: vi.fn() } } }))

vi.mock("../fetchers/zoo-gateway", async (importOriginal) => ({
	...(await importOriginal<typeof import("../fetchers/zoo-gateway")>()),
	getZooGatewayModels,
}))
vi.mock("../../../services/zoo-code-auth", () => ({
	clearZooCodeToken: vi.fn(),
	getZooCodeBaseUrl: () => "https://zoo.example",
	resolveZooGatewaySessionToken: resolveSession,
}))

import * as vscode from "vscode"

import { providerIdentifiers, zooPassDefaultModelId } from "@roo-code/types"

import { ZooGatewaySessionChangedError } from "../../../utils/errors"
import { clearZooCodeToken } from "../../../services/zoo-code-auth"
import { clearAllMocks } from "../../../test-utils/reset"
import { collectStream, sseResponse } from "../../../test-utils/stream"
import { classifyGatewayApiError, isZooPassSubscriptionError, ZooGatewayHandler } from "../zoo-gateway"
import { ZooPassHandler } from "../zoo-pass"
import * as requestSlot from "../utils/zoo-pass-request-slot"

describe("ZooPassHandler", () => {
	beforeEach(() => {
		getZooGatewayModels.mockReset()
		resolveSession.mockImplementation((token) => token)
		clearAllMocks()
	})

	it("sends requests to the Zoo Pass endpoint with the configured model", () => {
		const handler = new ZooPassHandler({
			zooSessionToken: "zoo_ext_test_token",
			zooPassModelId: "deepseek/deepseek-v4.1-flash-1214",
		})

		expect(handler["client"].baseURL).toBe("https://zoo.example/api/zoo-pass/v1")
		expect(handler.getModel().id).toBe("deepseek/deepseek-v4.1-flash-1214")
	})

	afterEach(() => vi.restoreAllMocks())

	it("streams with the current session and omits foreign headers", async () => {
		getZooGatewayModels.mockResolvedValue({})
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () =>
				sseResponse('data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n'),
			)
		const model = "deepseek/deepseek-v4.1-flash-1214"
		const handler = new ZooPassHandler({
			zooSessionToken: "old-token",
			zooPassModelId: model,
			openAiHeaders: { Authorization: "Bearer foreign", "X-Foreign": "secret" },
		})
		resolveSession.mockReturnValue("new-token")

		await expect(collectStream(handler.createMessage("prompt", []))).resolves.toEqual([
			{ type: "text", text: "answer" },
		])
		expect(getZooGatewayModels).toHaveBeenCalledTimes(1)
		const [url, init] = fetch.mock.calls[0]
		expect(String(url)).toBe("https://zoo.example/api/zoo-pass/v1/chat/completions")
		expect(JSON.parse(String(init?.body))).toMatchObject({ model, stream: true })
		const headers = new Headers(init?.headers)
		expect(headers.get("authorization")).toBe("Bearer new-token")
		expect(headers.has("X-Foreign")).toBe(false)
	})

	it.each(["return", "abort"] as const)("releases an active stream slot on %s", async (finish) => {
		getZooGatewayModels.mockResolvedValue({})
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			const body: { stream?: boolean } = JSON.parse(String(init?.body))
			if (body.stream === false) {
				return Response.json({ choices: [{ message: { content: "Title" } }] })
			}
			return sseResponse('data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n')
		})
		const controller = new AbortController()
		const handler = new ZooPassHandler({ zooSessionToken: "zoo_ext_test_token" })
		const titleHandler = new ZooPassHandler({ zooSessionToken: "zoo_ext_test_token" })
		const stream = handler.createMessage("prompt", [], { taskId: "test-task", abortSignal: controller.signal })
		await expect(stream.next()).resolves.toMatchObject({ value: { type: "text", text: "answer" } })
		const title = titleHandler.completePrompt("title")
		try {
			await expect.poll(() => getZooGatewayModels.mock.calls.length).toBe(2)
			expect(fetch).toHaveBeenCalledTimes(1)
			if (finish === "abort") {
				controller.abort()
				await expect(stream.next()).rejects.toMatchObject({ name: "AbortError" })
			} else {
				await stream.return(undefined)
			}
			await expect(title).resolves.toBe("Title")
			expect(fetch).toHaveBeenCalledTimes(2)
		} finally {
			await stream.return(undefined)
		}
	})

	it.each([
		{ delivered: ["text"], next: "first tool fragment" },
		{ delivered: ["text", "tool_call_partial"], next: "second tool fragment" },
		{ delivered: ["text", "tool_call_partial", "tool_call_partial"], next: "usage" },
	])("stops before $next when cancelled within an SDK chunk", async ({ delivered }) => {
		getZooGatewayModels.mockResolvedValue({})
		const chunk = {
			choices: [
				{
					delta: {
						content: "text",
						tool_calls: [
							{ index: 0, id: "first", function: { name: "read_file", arguments: "{}" } },
							{ index: 1, id: "second", function: { name: "read_file", arguments: "{}" } },
						],
					},
				},
			],
			usage: { prompt_tokens: 1, completion_tokens: 1 },
		}
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			sseResponse(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`),
		)
		const controller = new AbortController()
		const handler = new ZooPassHandler({ zooSessionToken: "zoo_ext_test_token" })
		const stream = handler.createMessage("prompt", [], { taskId: "test-task", abortSignal: controller.signal })
		try {
			for (const type of delivered) {
				await expect(stream.next()).resolves.toMatchObject({ value: { type }, done: false })
			}
			controller.abort()
			await expect(stream.next()).rejects.toMatchObject({ name: "AbortError" })
		} finally {
			controller.abort()
			await stream.return(undefined)
		}
	})

	it.each(["stream", "completion"] as const)("reports a queued %s deadline as a timeout", async (kind) => {
		getZooGatewayModels.mockResolvedValue({})
		const acquire = vi.spyOn(requestSlot, "acquireZooPassRequestSlot")
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () =>
				sseResponse('data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n'),
			)
		const handler = new ZooPassHandler({ zooSessionToken: "zoo_ext_test_token" })
		const owner = handler.createMessage("owner", [])
		await owner.next()
		try {
			const queued =
				kind === "stream"
					? collectStream(
							handler.createMessage("queued", [], {
								taskId: "test-task",
								abortSignal: AbortSignal.timeout(100),
							}),
						)
					: handler.completePrompt("queued", { timeoutMs: 100 })
			void queued.catch(() => {})
			await expect.poll(() => acquire.mock.calls.length).toBe(2)
			await expect(queued).rejects.toMatchObject({ name: "TimeoutError" })
			expect(fetch).toHaveBeenCalledTimes(1)
		} finally {
			await owner.return(undefined)
		}
		await expect(collectStream(handler.createMessage("next", []))).resolves.toHaveLength(1)
	})

	it("cancels a queued request without sending it or blocking the next request", async () => {
		getZooGatewayModels.mockResolvedValue({})
		const acquire = vi.spyOn(requestSlot, "acquireZooPassRequestSlot")
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () =>
				sseResponse('data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n'),
			)
		const handler = new ZooPassHandler({ zooSessionToken: "zoo_ext_test_token" })
		const stream = handler.createMessage("prompt", [])
		await stream.next()
		try {
			const controller = new AbortController()
			const queued = collectStream(
				handler.createMessage("queued", [], { taskId: "test-task", abortSignal: controller.signal }),
			)
			void queued.catch(() => {})
			await expect.poll(() => acquire.mock.calls.length).toBe(2)
			controller.abort()
			await expect(queued).rejects.toMatchObject({ name: "AbortError" })
			expect(fetch).toHaveBeenCalledTimes(1)
		} finally {
			await stream.return(undefined)
		}
		await expect(collectStream(handler.createMessage("next", []))).resolves.toHaveLength(1)
		expect(fetch).toHaveBeenCalledTimes(2)
	})

	it.each(["stream", "completion", "cancelled completion"] as const)(
		"does not send a queued %s after cancellation or a session change",
		async (kind) => {
			getZooGatewayModels.mockResolvedValue({})
			const acquire = vi.spyOn(requestSlot, "acquireZooPassRequestSlot")
			const fetch = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () =>
					sseResponse('data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n'),
				)
			const handler = new ZooPassHandler({ zooSessionToken: "old-token" })
			const controller = new AbortController()
			const owner = handler.createMessage("owner", [])
			await owner.next()
			const queued =
				kind === "stream"
					? collectStream(handler.createMessage("queued", [], { taskId: "test-task" }))
					: handler.completePrompt("queued", { abortSignal: controller.signal })
			void queued.catch(() => {})
			try {
				await expect.poll(() => acquire.mock.calls.length).toBe(2)
				if (kind === "cancelled completion") {
					controller.abort()
					await expect(queued).rejects.toMatchObject({ name: "AbortError" })
				} else {
					resolveSession.mockReturnValue("new-token")
					const current = collectStream(handler.createMessage("current", []))
					void current.catch(() => {})
					await expect.poll(() => acquire.mock.calls.length).toBe(3)
					expect(fetch).toHaveBeenCalledTimes(1)
					await owner.return(undefined)
					await expect(queued).rejects.toBeInstanceOf(ZooGatewaySessionChangedError)
					await expect(current).resolves.toHaveLength(1)
					expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("authorization")).toBe("Bearer new-token")
				}
				expect(fetch).toHaveBeenCalledTimes(kind === "cancelled completion" ? 1 : 2)
			} finally {
				controller.abort()
				await owner.return(undefined)
			}
			await expect(collectStream(handler.createMessage("next", []))).resolves.toHaveLength(1)
		},
	)

	it("releases the slot when a completion fails with HTTP 429", async () => {
		getZooGatewayModels.mockResolvedValue({})
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () =>
				sseResponse('data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n'),
			)
		fetch.mockResolvedValueOnce(
			Response.json(
				{ error: { message: "concurrency limit exceeded" } },
				{ status: 429, headers: { "x-should-retry": "false" } },
			),
		)
		const handler = new ZooPassHandler({ zooSessionToken: "zoo_ext_test_token" })
		await expect(handler.completePrompt("title")).rejects.toThrow("429")
		await expect(collectStream(handler.createMessage("next", []))).resolves.toHaveLength(1)
		expect(fetch).toHaveBeenCalledTimes(2)
	})

	it("keeps the completion slot until the transport settles after abort", async () => {
		getZooGatewayModels.mockResolvedValue({})
		const acquire = vi.spyOn(requestSlot, "acquireZooPassRequestSlot")
		let settle!: (response: Response) => void
		const pending = new Promise<Response>((resolve) => {
			settle = resolve
		})
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () =>
				sseResponse('data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n'),
			)
		fetch.mockReturnValueOnce(pending)
		const handler = new ZooPassHandler({ zooSessionToken: "zoo_ext_test_token" })
		const controller = new AbortController()
		const title = handler.completePrompt("title", { abortSignal: controller.signal })
		void title.catch(() => {})
		try {
			await expect.poll(() => fetch.mock.calls.length).toBe(1)
			const stream = collectStream(handler.createMessage("next", []))
			void stream.catch(() => {})
			await expect.poll(() => acquire.mock.calls.length).toBe(2)
			controller.abort()
			await expect(title).rejects.toMatchObject({ name: "AbortError" })
			expect(fetch).toHaveBeenCalledTimes(1)
			settle(Response.json({ choices: [{ message: { content: "Title" } }] }))
			await expect(stream).resolves.toHaveLength(1)
			expect(fetch).toHaveBeenCalledTimes(2)
		} finally {
			controller.abort()
			settle(Response.json({ choices: [] }))
		}
	})

	it.each([false, true])("uses an inactivity timeout when chunks continue: %s", async (continues) => {
		getZooGatewayModels.mockResolvedValue({})
		const config = vscode.workspace.getConfiguration()
		vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
			...config,
			get: vi.fn().mockImplementation((key, fallback) => (key === "apiRequestTimeout" ? 1 : fallback)),
		})
		let sendChunk!: () => void
		let endStream!: () => void
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			const stream = new ReadableStream({
				start(controller) {
					const event = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"text"}}]}\n\n')
					sendChunk = () => controller.enqueue(event)
					endStream = () => controller.close()
					sendChunk()
					init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true })
				},
			})
			return new Response(stream, { headers: { "content-type": "text/event-stream" } })
		})
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		const handler = new ZooPassHandler({ zooSessionToken: "zoo_ext_test_token" })
		const stream = handler.createMessage("prompt", [])
		const textChunk = { value: { type: "text", text: "text" }, done: false }
		try {
			await expect(stream.next()).resolves.toEqual(textChunk)
			if (continues) {
				for (let index = 0; index < 2; index++) {
					const next = stream.next()
					await vi.advanceTimersByTimeAsync(550)
					sendChunk()
					await expect(next).resolves.toEqual(textChunk)
				}
				endStream()
				await expect(stream.next()).resolves.toMatchObject({ done: true })
			} else {
				const timedOut = expect(stream.next()).rejects.toMatchObject({ name: "TimeoutError" })
				await vi.advanceTimersByTimeAsync(1000)
				await timedOut
			}
		} finally {
			await stream.return(undefined)
			vi.useRealTimers()
		}
	})

	it.each(["zoo_pass_required", "zoo_pass_payment_failed", "zoo_pass_paused"])(
		"surfaces %s and opens the Pass dashboard when selected",
		async (code) => {
			getZooGatewayModels.mockResolvedValue({})
			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				Response.json({ error: { code, message: "Subscription rejected" } }, { status: 403 }),
			)
			showErrorMessage.mockResolvedValueOnce("Open Zoo Pass")
			const handler = new ZooPassHandler({ zooSessionToken: "session-token" })

			const result = collectStream(handler.createMessage("prompt", []))
			await expect(result).rejects.toMatchObject({ code })
			expect(isZooPassSubscriptionError(await result.catch((error: unknown) => error))).toBe(true)
			expect(showErrorMessage).toHaveBeenCalledExactlyOnceWith(
				`common:zooAuth.errors.${code}`,
				"common:zooAuth.buttons.open_zoo_pass",
			)
			expect(vscode.env.openExternal).toHaveBeenCalledExactlyOnceWith("https://zoo.example/dashboard/zoo-pass")
		},
	)

	it("surfaces a statusless subscription error in a stream and leaves the dashboard closed on dismissal", async () => {
		getZooGatewayModels.mockResolvedValue({})
		vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			sseResponse('data: {"error":{"message":"Pass paused","code":"zoo_pass_paused"}}\n\n'),
		)
		const handler = new ZooPassHandler({ zooSessionToken: "session-token" })

		await expect(collectStream(handler.createMessage("prompt", []))).rejects.toMatchObject({
			code: "zoo_pass_paused",
		})
		expect(showErrorMessage).toHaveBeenCalledExactlyOnceWith(
			"common:zooAuth.errors.zoo_pass_paused",
			"common:zooAuth.buttons.open_zoo_pass",
		)
		expect(vscode.env.openExternal).not.toHaveBeenCalled()
	})

	it("closes the connection and reports an AbortError when the user stops a partial answer", async () => {
		getZooGatewayModels.mockResolvedValue({})
		let connectionSignal: AbortSignal | null | undefined
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			connectionSignal = init?.signal
			const body = new ReadableStream<Uint8Array>({
				start(stream) {
					stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'))
					connectionSignal?.addEventListener("abort", () => stream.error(connectionSignal?.reason))
				},
			})
			return new Response(body, { headers: { "content-type": "text/event-stream" } })
		})
		const handler = new ZooPassHandler({ zooSessionToken: "session-token" })
		const caller = new AbortController()
		const answer = handler.createMessage("prompt", [], { taskId: "task", abortSignal: caller.signal })

		await expect(answer.next()).resolves.toMatchObject({ value: { type: "text", text: "partial" } })
		const rest = answer.next()
		caller.abort()

		// The SDK ends an aborted stream without an error, so a plain end here would pass as a full answer.
		await expect(rest).rejects.toMatchObject({
			name: "AbortError",
			message: "The Zoo Pass request was aborted",
		})
		expect(connectionSignal?.aborted).toBe(true)
		expect(showErrorMessage).not.toHaveBeenCalled()
	})

	it("uses the current session when handling a 401 from a Pass stream", async () => {
		getZooGatewayModels.mockResolvedValue({})
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({ error: { message: "Expired" } }, { status: 401 }),
		)
		vi.mocked(clearZooCodeToken).mockResolvedValueOnce(true)
		const handler = new ZooPassHandler({ zooSessionToken: "profile-token" })
		resolveSession.mockReturnValue("sent-token")

		await expect(collectStream(handler.createMessage("prompt", []))).rejects.toThrow()
		expect(clearZooCodeToken).toHaveBeenCalledExactlyOnceWith("sent-token", "profile-token")
	})

	it("reads the configured model metadata from the current session", async () => {
		const previousModel = "vendor/previous-model"
		const currentInfo = { contextWindow: 400_000, supportsPromptCache: false }
		const info = { contextWindow: 300_000, supportsPromptCache: false }
		const handler = new ZooPassHandler({
			zooSessionToken: "old-token",
			zooPassModelId: previousModel,
		})
		getZooGatewayModels
			.mockImplementationOnce(async () => {
				resolveSession.mockReturnValue("new-token")
				return { [previousModel]: info }
			})
			.mockResolvedValueOnce({ [previousModel]: currentInfo })

		await expect(handler.fetchModel()).resolves.toEqual({ id: previousModel, info: currentInfo })
		expect(getZooGatewayModels).toHaveBeenCalledTimes(2)
	})

	it("ignores a legacy Gateway origin during model discovery", async () => {
		getZooGatewayModels.mockResolvedValue({})
		const baseUrl = "https://custom.example/api/gateway/v1"
		const legacyProfile = { zooSessionToken: "old-session", zooGatewayBaseUrl: baseUrl }
		const handler = new ZooGatewayHandler(legacyProfile)
		resolveSession.mockReturnValue("new-session")

		await expect(
			handler.fetchModels({
				provider: providerIdentifiers.zooGateway,
				apiKey: "new-session",
			}),
		).resolves.toEqual({})
		expect(getZooGatewayModels).toHaveBeenCalledWith(
			{ zooSessionToken: "new-session" },
			"Zoo Gateway",
			"/api/gateway/v1",
		)
	})

	it("keeps the configured Pass model for a single completion when absent from the catalog", async () => {
		const configured = "vendor/configured"
		const handlerOptions = { zooSessionToken: "session-token", zooPassModelId: configured }
		getZooGatewayModels.mockResolvedValue({
			"vendor/available": { contextWindow: 300_000, supportsPromptCache: false },
		})
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json({ choices: [{ message: { content: "answer" } }] }))
		const handler = new ZooPassHandler(handlerOptions)

		await expect(handler.completePrompt("prompt")).resolves.toBe("answer")
		expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ model: configured })
	})

	it("keeps the configured Pass model for a stream when absent from the catalog", async () => {
		const preferred = "vendor/configured"
		const fallback = "vendor/available"
		getZooGatewayModels.mockResolvedValue({ [fallback]: { contextWindow: 300_000, supportsPromptCache: false } })
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () =>
				sseResponse('data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n'),
			)
		const handler = new ZooPassHandler({ zooSessionToken: "session-token", zooPassModelId: preferred })
		await expect(collectStream(handler.createMessage("prompt", []))).resolves.toEqual([
			{ type: "text", text: "answer" },
		])
		expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ model: preferred })
	})

	it("falls back to the Zoo Pass default model", () => {
		const handler = new ZooPassHandler({ zooSessionToken: "zoo_ext_test_token" })

		expect(handler.getModel().id).toBe(zooPassDefaultModelId)
	})

	it("lists models from the Zoo Pass endpoint with the signed-in session", async () => {
		const models = { [zooPassDefaultModelId]: { maxTokens: 8192, contextWindow: 200000 } }
		getZooGatewayModels.mockResolvedValue(models)
		const handler = new ZooPassHandler({ zooSessionToken: "zoo_ext_test_token" })

		await expect(
			handler.fetchModels({ provider: providerIdentifiers.zooPass, apiKey: "zoo_ext_test_token" }),
		).resolves.toBe(models)
		expect(getZooGatewayModels).toHaveBeenCalledWith(
			{
				zooSessionToken: "zoo_ext_test_token",
			},
			"Zoo Pass",
			"/api/zoo-pass/v1",
		)
	})

	it("refuses to send a prompt without a Zoo Code session", async () => {
		const handler = new ZooPassHandler({})

		await expect(handler.completePrompt("prompt")).rejects.toThrow(
			"Zoo Pass requires authentication. Please sign in to Zoo Code first.",
		)
	})
})

describe("classifyGatewayApiError for Zoo Pass", () => {
	it.each(["zoo_pass_required", "zoo_pass_payment_failed", "zoo_pass_paused"])("routes %s to Zoo Pass", (code) => {
		const status = code === "zoo_pass_paused" ? 403 : 402
		expect(classifyGatewayApiError({ status, code })).toEqual({ kind: "zoo_pass", code })
	})

	it("keeps the credits prompt for other 402s", () => {
		expect(classifyGatewayApiError({ status: 402, code: "insufficient_credits" })).toEqual({
			kind: "add_credits",
			budgetExceeded: false,
		})
	})
})
