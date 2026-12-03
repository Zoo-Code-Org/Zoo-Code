// npx vitest run api/providers/__tests__/base-openai-compatible-provider.abort-bridge.spec.ts

import { getEventListeners } from "node:events"

import type OpenAI from "openai"

import type { ModelInfo } from "@roo-code/types"

import type { ApiStreamChunk } from "../../transform/stream"

import { BaseOpenAiCompatibleProvider } from "../base-openai-compatible-provider"
import { makeCreateMessageMetadata } from "../../../test-utils/api"
import { collectStream, sseResponse } from "../../../test-utils/stream"

// This spec deliberately does not mock the openai module: the quantity under test is how many abort
// listeners the SDK leaves behind on the caller's signal, and a mocked client never installs one. Each
// row runs the installed SDK (5.23.2) against a stubbed global fetch, so the anonymous listener that
// client.mjs attaches to whichever signal it is handed - and never removes - is the thing being counted.
// Counting goes through node:events, since an AbortSignal has no listenerCount method of its own.

const INFO: ModelInfo = {
	maxTokens: 4096,
	contextWindow: 12800,
	supportsImages: false,
	supportsPromptCache: false,
}

class BridgeProbeProvider extends BaseOpenAiCompatibleProvider<"probe"> {
	constructor() {
		super({
			providerName: "BridgeProbe",
			baseURL: "https://bridge.example.com/v1",
			defaultProviderModelId: "probe",
			providerModels: { probe: INFO },
			apiKey: "probe-key",
		})
	}
}

function sseChunk(delta: Record<string, unknown>, finishReason: string | null): string {
	return `data: ${JSON.stringify({
		id: "bridge-probe",
		object: "chat.completion.chunk",
		created: 1,
		model: "probe",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`
}

function usageEvent(): string {
	return `data: ${JSON.stringify({
		id: "bridge-probe",
		object: "chat.completion.chunk",
		created: 1,
		model: "probe",
		choices: [],
		usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
	})}\n\n`
}

/** A well-formed stream that ends on its own: two text chunks, a stop, then usage. */
function completedStreamBody(): string {
	return (
		sseChunk({ role: "assistant", content: "a" }, null) +
		sseChunk({ content: "b" }, null) +
		sseChunk({ content: "" }, "stop") +
		usageEvent() +
		"data: [DONE]\n\n"
	)
}

/** A non-streaming completion body, which is what completePrompt parses. */
/** A successful non-streaming response body, as completePrompt parses it. */
function jsonOk(): Response {
	return new Response(completionBody(), { status: 200, headers: { "content-type": "application/json" } })
}

function completionBody(): string {
	return JSON.stringify({
		id: "bridge-probe",
		object: "chat.completion",
		created: 1,
		model: "probe",
		choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
		usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
	})
}

const requests: { signal?: AbortSignal }[] = []
const handed: { signal?: AbortSignal }[] = []

/**
 * How many abort listeners are attached to a signal. Node exposes this through events.getEventListeners
 * for any EventTarget; an AbortSignal carries no listenerCount method of its own.
 */
function abortListeners(signal: AbortSignal): number {
	return getEventListeners(signal, "abort").length
}

/**
 * Replaces global fetch so the SDK runs for real while every request signal is captured: the signal in
 * the fetch init is precisely the one the provider handed over, which is what the rows below measure.
 */
function stubFetch(respond: (attempt: number, requestSignal?: AbortSignal) => Response): void {
	requests.length = 0
	handed.length = 0
	vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
		const requestSignal = init?.signal ?? undefined
		requests.push({ signal: requestSignal })
		return respond(requests.length - 1, requestSignal)
	})
}

afterEach(() => {
	vi.restoreAllMocks()
})

/**
 * An SSE body that delivers one chunk and then stays open until the request signal aborts, which is how
 * a stalled upstream response reaches the consumer. Erroring the body on abort mirrors what a transport
 * does to an aborted request; the stub is the only party here that knows the request was cancelled.
 */
function heldOpenStream(requestSignal?: AbortSignal): Response {
	return eventStream(requestSignal, sseChunk({ role: "assistant", content: "a" }, null))
}

/** A response whose body never yields, so only a deadline or an abort can end the request. */
function unanswered(requestSignal?: AbortSignal): Response {
	return eventStream(requestSignal, undefined)
}

function eventStream(requestSignal: AbortSignal | undefined, firstEvent: string | undefined): Response {
	const encoder = new TextEncoder()
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			if (firstEvent) {
				controller.enqueue(encoder.encode(firstEvent))
			}
			if (requestSignal?.aborted) {
				controller.error(new Error("request aborted before the response"))
				return
			}
			requestSignal?.addEventListener("abort", () => controller.error(new Error("request aborted")), {
				once: true,
			})
		},
	})
	return new Response(stream, { headers: { "content-type": "text/event-stream" } })
}

/**
 * A fresh provider per row, recording the signal it hands to the SDK client. The client keeps the
 * fetch implementation it was constructed with, so the stub has to be installed before the provider is
 * built, and a row must not share a client with another row. The recording wraps the original create
 * call, so the SDK still runs for real; the assertion cast is on the wrapper, not on the SDK call.
 */
function newProvider(): BridgeProbeProvider {
	const handler = new BridgeProbeProvider()
	const completions = handler["client"].chat.completions
	const create = completions.create
	vi.spyOn(completions, "create").mockImplementation(((
		params: OpenAI.Chat.Completions.ChatCompletionCreateParams,
		options?: OpenAI.RequestOptions,
	) => {
		handed.push({ signal: options?.signal ?? undefined })
		return create.call(completions, params, options)
	}) as typeof completions.create)
	return handler
}

function streamedRequest(handler: BridgeProbeProvider, metadata?: ReturnType<typeof makeCreateMessageMetadata>) {
	return handler.createMessage("go", [{ role: "user", content: "go" }], metadata)
}

function completionRequest(
	handler: BridgeProbeProvider,
	abortSignal?: AbortSignal,
	timeoutMs?: number,
): Promise<string> {
	return handler.completePrompt("hi", { abortSignal, timeoutMs })
}

async function nextChunk(iterator: AsyncIterator<ApiStreamChunk>): Promise<ApiStreamChunk> {
	const next = await iterator.next()
	if (next.done) {
		throw new Error("expected another chunk")
	}
	return next.value
}

/**
 * Closes a suspended iterator on a row's way out. Closing a stream whose request signal already
 * aborted rejects with the provider's cancellation verdict, which these rows pin through the signal
 * itself, and a cleanup step must not replace the failure the row is reporting: that one verdict is
 * tolerated by name, anything else is raised.
 */
async function closeToleratingAbort(iterator: AsyncIterator<ApiStreamChunk>): Promise<void> {
	try {
		await iterator.return?.(undefined)
	} catch (closeError) {
		if (!(closeError instanceof Error && closeError.name === "AbortError")) {
			throw closeError
		}
	}
}

describe("abort listener lifecycle on the caller's signal", () => {
	it("detaches the request listener after a streamed request completes", async () => {
		stubFetch(() => sseResponse(completedStreamBody()))
		const handler = newProvider()
		const controller = new AbortController()
		const chunks = await collectStream(
			streamedRequest(handler, makeCreateMessageMetadata({ abortSignal: controller.signal })),
		)
		expect(chunks.flatMap((chunk) => (chunk.type === "text" ? [chunk.text] : [])).join("")).toBe("ab")
		expect(chunks.some((chunk) => chunk.type === "usage")).toBe(true)
		// The SDK added one listener to the signal it was handed; the bridge must have removed it.
		expect(abortListeners(controller.signal)).toBe(0)
	})

	it("detaches the request listener after a completion request", async () => {
		stubFetch(() => jsonOk())
		const handler = newProvider()
		const controller = new AbortController()
		await expect(completionRequest(handler, controller.signal)).resolves.toBe("ok")
		expect(abortListeners(controller.signal)).toBe(0)
	})

	it("does not accumulate listeners across sequential completion requests", async () => {
		stubFetch(() => jsonOk())
		const handler = newProvider()
		const controller = new AbortController()
		// A task reuses one signal across several model calls, so a listener that survives one request is
		// still attached to the next, and the count is what a long task would pay for.
		for (let attempt = 0; attempt < 3; attempt++) {
			await completionRequest(handler, controller.signal)
			expect(abortListeners(controller.signal)).toBe(0)
		}
	})

	it("detaches the request listener when the caller stops consuming the stream early", async () => {
		stubFetch(() => sseResponse(completedStreamBody()))
		const handler = newProvider()
		const controller = new AbortController()
		const iterator = streamedRequest(handler, makeCreateMessageMetadata({ abortSignal: controller.signal }))[
			Symbol.asyncIterator
		]()
		expect(await nextChunk(iterator)).toMatchObject({ type: "text", text: "a" })
		// A caller that stops after the first chunk: the generator resumes at its finally instead of running
		// the remaining yields, so this is the early-exit release path the reviewer asked to see.
		await iterator.return?.(undefined)
		expect(abortListeners(controller.signal)).toBe(0)
	})

	it("detaches the request listener when a completion request fails", async () => {
		stubFetch(() => new Response(JSON.stringify({ error: { message: "upstream boom" } }), { status: 500 }))
		const handler = newProvider()
		const controller = new AbortController()
		await expect(completionRequest(handler, controller.signal)).rejects.toThrow()
		// Retries attach one listener per attempt, so an undisposed bridge shows the attempt count here.
		expect(requests.length).toBeGreaterThan(1)
		expect(abortListeners(controller.signal)).toBe(0)
	})

	it("detaches the request listener when a streamed request fails at creation", async () => {
		stubFetch(() => new Response(JSON.stringify({ error: { message: "upstream boom" } }), { status: 500 }))
		const handler = newProvider()
		const controller = new AbortController()
		const iterator = streamedRequest(handler, makeCreateMessageMetadata({ abortSignal: controller.signal }))[
			Symbol.asyncIterator
		]()
		let failure = new Error("expected the stream to fail")
		try {
			await iterator.next()
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error))
		}
		// The request never became a stream, so this is the creation-failure release path.
		expect(failure.message).toContain("500")
		expect(abortListeners(controller.signal)).toBe(0)
	})
})

describe("the bridged request signal keeps caller semantics", () => {
	it("hands the SDK a request signal of its own for a streamed request", async () => {
		stubFetch(() => sseResponse(completedStreamBody()))
		const handler = newProvider()
		const controller = new AbortController()
		await collectStream(streamedRequest(handler, makeCreateMessageMetadata({ abortSignal: controller.signal })))
		expect(handed.length).toBe(1)
		expect(handed[0].signal).toBeDefined()
		// The signal the client receives is where its listener is attached, so it must not be the task's
		// own signal: that is what accumulates one retained listener per completed request.
		expect(handed[0].signal).not.toBe(controller.signal)
	})

	it("hands the SDK a request signal of its own for a completion request", async () => {
		stubFetch(() => jsonOk())
		const handler = newProvider()
		const controller = new AbortController()
		await completionRequest(handler, controller.signal)
		expect(handed.length).toBe(1)
		expect(handed[0].signal).toBeDefined()
		expect(handed[0].signal).not.toBe(controller.signal)
	})

	it("reports a mid-stream caller abort to the consumer as an abort", async () => {
		stubFetch((_attempt, requestSignal) => heldOpenStream(requestSignal))
		const handler = newProvider()
		const controller = new AbortController()
		const iterator = streamedRequest(handler, makeCreateMessageMetadata({ abortSignal: controller.signal }))[
			Symbol.asyncIterator
		]()
		expect(await nextChunk(iterator)).toMatchObject({ type: "text", text: "a" })
		controller.abort()
		let failure = new Error("expected the stream to fail")
		try {
			await iterator.next()
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error))
		}
		expect(controller.signal.aborted).toBe(true)
		expect(failure.name).toBe("AbortError")
		expect(failure.message).toBe("The BridgeProbe request was aborted")
		expect(abortListeners(controller.signal)).toBe(0)
	})

	it("classifies a configured deadline as a timeout rather than a caller cancellation", async () => {
		stubFetch((_attempt, requestSignal) => unanswered(requestSignal))
		const handler = newProvider()
		const controller = new AbortController()
		let failure = new Error("expected the request to fail")
		try {
			await completionRequest(handler, controller.signal, 200)
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error))
		}
		// The deadline belongs to the request, not to the caller, so it must not read as a cancellation.
		expect(failure.name).toBe("TimeoutError")
		expect(failure.message).toBe("The BridgeProbe completion request timed out")
		expect(controller.signal.aborted).toBe(false)
	})

	it("leaves the caller signal listener-free when a deadline is configured", async () => {
		stubFetch(() => jsonOk())
		const handler = newProvider()
		const controller = new AbortController()
		await expect(completionRequest(handler, controller.signal, 5000)).resolves.toBe("ok")
		// A merged signal already shielded this path before the bridge existed; the bridge must not reopen
		// it by attaching to the caller signal instead of a per-request one.
		expect(abortListeners(controller.signal)).toBe(0)
	})

	it(
		"forwards a caller abort to the bridged request signal while the stream is still suspended",
		{ timeout: 1500 },
		async () => {
			stubFetch((_attempt, requestSignal) => heldOpenStream(requestSignal))
			const handler = newProvider()
			const controller = new AbortController()
			const iterator = streamedRequest(handler, makeCreateMessageMetadata({ abortSignal: controller.signal }))[
				Symbol.asyncIterator
			]()
			// The stream is left suspended on purpose: the provider releases its bridge only when the
			// request signal aborts or the caller closes the iterator, and the forwarding check below has to
			// be taken before either happens. The abort and the close therefore belong in a finally - an
			// assertion failing earlier must not leave this row's response body open.
			try {
				expect(await nextChunk(iterator)).toMatchObject({ type: "text", text: "a" })
				controller.abort()
				// Observed on the signal the provider handed the client, and without pulling another chunk:
				// a bridge released before the stream is over stops forwarding at once, so this fails by
				// assertion inside the row's own short timeout instead of by the suite timeout.
				await vi.waitFor(() => expect(handed[0]?.signal?.aborted).toBe(true), { timeout: 1000, interval: 25 })
			} finally {
				controller.abort()
				await closeToleratingAbort(iterator)
			}
		},
	)

	it("completes requests when the caller passes no signal at all", async () => {
		stubFetch(() => jsonOk())
		await expect(completionRequest(newProvider())).resolves.toBe("ok")
		stubFetch(() => sseResponse(completedStreamBody()))
		const chunks = await collectStream(streamedRequest(newProvider()))
		expect(chunks.flatMap((chunk) => (chunk.type === "text" ? [chunk.text] : [])).join("")).toBe("ab")
	})
})
