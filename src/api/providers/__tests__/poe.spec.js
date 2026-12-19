import { poeDefaultModelId, providerIdentifiers } from "@roo-code/types";
import { PoeHandler } from "../poe";
import { getModelsFromCache } from "../fetchers/modelCache";
import { makeCreateMessageMetadata } from "../../../test-utils/api";
import { clearAllMocks } from "../../../test-utils/reset";
import { collectStream } from "../../../test-utils/stream";
const { mockStreamText, mockGenerateText, mockCreatePoe, mockGetModels, mockGetModelsFromCache, mockCaptureException } = vitest.hoisted(() => ({
    mockStreamText: vitest.fn(),
    mockGenerateText: vitest.fn(),
    mockCreatePoe: vitest.fn(),
    mockCaptureException: vitest.fn(),
    mockGetModels: vitest.fn(),
    mockGetModelsFromCache: vitest.fn(),
}));
const cachedModels = {
    "anthropic/claude-sonnet-4": {
        maxTokens: 10_000,
        contextWindow: 200_000,
        supportsImages: true,
        supportsPromptCache: true,
        supportsReasoningBudget: true,
        inputPrice: 3,
        outputPrice: 15,
    },
    "openai/gpt-4o": {
        maxTokens: 16_384,
        contextWindow: 128_000,
        supportsImages: true,
        supportsPromptCache: false,
        inputPrice: 2.5,
        outputPrice: 10,
    },
    "openai/o3": {
        maxTokens: 100_000,
        contextWindow: 200_000,
        supportsImages: true,
        supportsPromptCache: false,
        supportsReasoningEffort: ["low", "medium", "high"],
        inputPrice: 10,
        outputPrice: 40,
    },
};
vitest.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureException: (...args) => mockCaptureException(...args),
        },
    },
}));
vitest.mock("ai-sdk-provider-poe", () => ({
    createPoe: (...args) => mockCreatePoe(...args),
}));
vitest.mock("ai-sdk-provider-poe/code", async (importOriginal) => ({
    ...(await importOriginal()),
    mapToolChoice: vitest.fn(function (value) {
        return value;
    }),
    getPoeDefaultModelInfo: vitest.fn(function () {
        return {
            maxTokens: 8192,
            contextWindow: 200_000,
            supportsImages: true,
            supportsPromptCache: true,
            inputPrice: 3,
            outputPrice: 15,
        };
    }),
}));
vitest.mock("ai", async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        streamText: (...args) => mockStreamText(...args),
        generateText: (...args) => mockGenerateText(...args),
    };
});
vitest.mock("../fetchers/modelCache", () => ({
    getModels: mockGetModels,
    getModelsFromCache: mockGetModelsFromCache,
}));
describe("PoeHandler", () => {
    const mockLanguageModel = { modelId: "test-model" };
    const mockPoeProvider = vitest.fn().mockReturnValue(mockLanguageModel);
    beforeEach(() => {
        clearAllMocks();
        mockCreatePoe.mockReturnValue(mockPoeProvider);
        mockGetModelsFromCache.mockReturnValue(cachedModels);
    });
    describe("constructor", () => {
        it("creates poe provider with api key and default base URL", () => {
            new PoeHandler({ poeApiKey: "test-key" });
            expect(mockCreatePoe).toHaveBeenCalledWith({
                apiKey: "test-key",
                baseURL: undefined,
            });
        });
        it("creates poe provider with custom base URL", () => {
            new PoeHandler({ poeApiKey: "key", poeBaseUrl: "https://custom.poe.com/v1" });
            expect(mockCreatePoe).toHaveBeenCalledWith({
                apiKey: "key",
                baseURL: "https://custom.poe.com/v1",
            });
        });
        it("uses fallback api key when not provided", () => {
            new PoeHandler({});
            expect(mockCreatePoe).toHaveBeenCalledWith({
                apiKey: "not-provided",
                baseURL: undefined,
            });
        });
    });
    describe("getModel", () => {
        it("returns model info from cache", () => {
            const options = {
                poeApiKey: "key",
                poeBaseUrl: "https://custom.poe.com/v1",
                apiModelId: "anthropic/claude-sonnet-4",
            };
            const handler = new PoeHandler(options);
            const result = handler.getModel();
            expect(getModelsFromCache).toHaveBeenCalledWith({
                provider: providerIdentifiers.poe,
                apiKey: options.poeApiKey,
                baseUrl: options.poeBaseUrl,
            }, expect.anything());
            expect(result.id).toBe("anthropic/claude-sonnet-4");
            expect(result.info.contextWindow).toBe(200_000);
            expect(result.info.maxTokens).toBe(10_000);
        });
        it("returns default model when no model ID specified", () => {
            const handler = new PoeHandler({ poeApiKey: "key" });
            const result = handler.getModel();
            expect(result.id).toBe(poeDefaultModelId);
        });
        it("falls back to default model info when model not in cache", () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "unknown/model" });
            const result = handler.getModel();
            expect(result.id).toBe("unknown/model");
            expect(result.info.contextWindow).toBeGreaterThan(0);
            expect(result.info.maxTokens).toBeGreaterThan(0);
        });
    });
    describe("ensureModelFetched", () => {
        it("returns default info before the pre-warm and cached info after", async () => {
            // The pre-warm populates the shared cache that getModel() reads, so the
            // cache starts empty and is filled by the mocked getModels() call.
            let cacheContents;
            mockGetModelsFromCache.mockImplementation(() => cacheContents);
            mockGetModels.mockImplementation(async () => {
                cacheContents = cachedModels;
                return cachedModels;
            });
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "anthropic/claude-sonnet-4" });
            expect(handler.getModel().info.maxTokens).toBe(8192);
            await handler.ensureModelFetched();
            expect(mockGetModels).toHaveBeenCalledWith({
                provider: providerIdentifiers.poe,
                apiKey: "key",
                baseUrl: undefined,
            }, handler);
            expect(handler.getModel().info.maxTokens).toBe(10_000);
            expect(handler.getModel().info.contextWindow).toBe(200_000);
        });
    });
    describe("createMessage", () => {
        it("streams text chunks", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "anthropic/claude-sonnet-4" });
            const fullStream = (async function* () {
                yield { type: "text-delta", text: "Hello " };
                yield { type: "text-delta", text: "world!" };
            })();
            mockStreamText.mockReturnValue({
                fullStream,
                usage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
            });
            const chunks = [];
            for await (const chunk of handler.createMessage("system prompt", [
                { role: "user", content: "Hi" },
            ])) {
                chunks.push(chunk);
            }
            expect(chunks).toContainEqual({ type: "text", text: "Hello " });
            expect(chunks).toContainEqual({ type: "text", text: "world!" });
            expect(chunks).toContainEqual(expect.objectContaining({ type: "usage", inputTokens: 10, outputTokens: 5 }));
        });
        it("reports synchronous completion failures with the canonical provider identifier", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockStreamText.mockImplementationOnce(() => {
                throw new Error("request failed");
            });
            await expect(handler.createMessage("system", [{ role: "user", content: "hello" }]).next()).rejects.toThrow("Poe completion error: request failed");
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                provider: providerIdentifiers.poe,
                modelId: "openai/gpt-4o",
                operation: "createMessage",
            }));
        });
        it("reports asynchronous stream failures with the canonical provider identifier", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const failedStream = {
                [Symbol.asyncIterator]() {
                    return this;
                },
                next: vitest.fn().mockRejectedValueOnce(new Error("stream failed")),
            };
            mockStreamText.mockReturnValueOnce({
                fullStream: failedStream,
                usage: Promise.resolve(undefined),
                consumeStream: vitest.fn(),
            });
            await expect(handler.createMessage("system", [{ role: "user", content: "hello" }]).next()).rejects.toThrow("Poe streaming error: stream failed");
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                provider: providerIdentifiers.poe,
                modelId: "openai/gpt-4o",
                operation: "createMessage",
            }));
        });
        it("rejects with AbortError when the external signal is pre-aborted", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockStreamText.mockReturnValue({
                fullStream: (async function* () { })(),
                usage: Promise.resolve(undefined),
            });
            const controller = new AbortController();
            controller.abort();
            const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal });
            await expect(handler.createMessage("system", [{ role: "user", content: "hi" }], metadata).next()).rejects.toMatchObject({
                name: "AbortError",
                message: "The Poe request was aborted",
            });
            // Fail fast before any model lookup: no API work happens once the signal is aborted.
            expect(mockGetModelsFromCache).not.toHaveBeenCalled();
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("aborts the in-flight stream and rejects with AbortError when the external signal aborts", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            let requestSignal;
            mockStreamText.mockImplementationOnce((args) => {
                requestSignal = args.abortSignal;
                // Emulate the AI SDK: the first chunk arrives, then the stream errors once
                // the abort signal fires.
                const fullStream = (async function* () {
                    yield { type: "text-delta", text: "Hello " };
                    await new Promise((resolve) => {
                        if (requestSignal?.aborted) {
                            resolve();
                        }
                        else {
                            requestSignal?.addEventListener("abort", () => resolve(), { once: true });
                        }
                    });
                    const abortError = new Error("The operation was aborted");
                    abortError.name = "AbortError";
                    throw abortError;
                })();
                return { fullStream, usage: Promise.resolve(undefined) };
            });
            const controller = new AbortController();
            const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const chunks = [];
            const iteration = (async () => {
                for await (const chunk of handler.createMessage("system", [{ role: "user", content: "hi" }], metadata)) {
                    chunks.push(chunk);
                    if (chunk.type === "text") {
                        // Abort while the stream is still in flight.
                        controller.abort();
                    }
                }
            })();
            await expect(iteration).rejects.toMatchObject({
                name: "AbortError",
                message: "The Poe request was aborted",
            });
            expect(mockCaptureException).not.toHaveBeenCalled();
            expect(chunks).toContainEqual({ type: "text", text: "Hello " });
        });
        it("stops yielding chunks once the external signal aborts mid-stream", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const controller = new AbortController();
            // The upstream stream ignores the abort and keeps producing late chunks; the
            // provider must stop yielding them once the signal is aborted.
            const fullStream = (async function* () {
                yield { type: "text-delta", text: "Hello " };
                yield { type: "text-delta", text: "late" };
            })();
            const consumeStream = vitest.fn();
            mockStreamText.mockReturnValueOnce({
                fullStream,
                usage: Promise.resolve(undefined),
                consumeStream,
            });
            const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const chunks = [];
            const iteration = (async () => {
                for await (const chunk of handler.createMessage("system", [{ role: "user", content: "hi" }], metadata)) {
                    chunks.push(chunk);
                    if (chunk.type === "text") {
                        // Abort while the stream is still in flight.
                        controller.abort();
                    }
                }
            })();
            await expect(iteration).rejects.toMatchObject({
                name: "AbortError",
                message: "The Poe request was aborted",
            });
            // No late chunk may reach the caller after the abort.
            expect(chunks).toEqual([{ type: "text", text: "Hello " }]);
            // A cancellation already reaches the SDK through its own abortSignal: nothing to drain.
            expect(consumeStream).not.toHaveBeenCalled();
            // A cancellation is user-initiated: it must not be reported as a provider failure.
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("rejects with AbortError when the external signal aborts after the stream ends", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const controller = new AbortController();
            // The stream completes normally; the signal aborts while the provider is about
            // to await result.usage. The abort must reject the stream before the usage
            // promise is even read.
            let usageAccessed = false;
            mockStreamText.mockReturnValueOnce({
                fullStream: (async function* () {
                    yield { type: "text-delta", text: "done" };
                })(),
                get usage() {
                    usageAccessed = true;
                    return Promise.resolve({ inputTokens: 1, outputTokens: 1 });
                },
            });
            const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const iteration = (async () => {
                for await (const chunk of handler.createMessage("system", [{ role: "user", content: "hi" }], metadata)) {
                    if (chunk.type === "text") {
                        controller.abort();
                    }
                }
            })();
            await expect(iteration).rejects.toMatchObject({
                name: "AbortError",
                message: "The Poe request was aborted",
            });
            expect(usageAccessed).toBe(false);
            // A cancellation is user-initiated: it must not be reported as a provider failure.
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("rejects with AbortError when the external signal aborts while the usage promise is pending", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const controller = new AbortController();
            // The stream completes without aborting, so the provider reaches
            // await result.usage. The signal aborts in the microtask between reading
            // the usage promise and the usage settling: only the post-usage checkpoint
            // can turn that late usage into an AbortError.
            let reachedUsageAwait;
            let resolveUsage = () => { };
            const usagePromise = new Promise((resolve) => {
                resolveUsage = resolve;
            });
            mockStreamText.mockReturnValueOnce({
                fullStream: (async function* () {
                    yield { type: "text-delta", text: "x" };
                })(),
                get usage() {
                    queueMicrotask(() => reachedUsageAwait?.());
                    return usagePromise;
                },
            });
            const reachedUsage = new Promise((resolve) => {
                reachedUsageAwait = resolve;
            });
            const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const promise = collectStream(handler.createMessage("system", [{ role: "user", content: "hi" }], metadata));
            await reachedUsage;
            controller.abort();
            resolveUsage({ inputTokens: 2, outputTokens: 2 });
            await expect(promise).rejects.toMatchObject({
                name: "AbortError",
                message: "The Poe request was aborted",
            });
            // A cancellation is user-initiated: it must not be reported as a provider failure.
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("bridges the external abort signal into the request controller synchronously", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            let requestSignal;
            mockStreamText.mockImplementationOnce((args) => {
                requestSignal = args.abortSignal;
                const fullStream = (async function* () {
                    yield { type: "text-delta", text: "x" };
                    // Hold the stream open until the request controller is aborted.
                    await new Promise((resolve) => {
                        if (requestSignal?.aborted) {
                            resolve();
                        }
                        else {
                            requestSignal?.addEventListener("abort", () => resolve(), { once: true });
                        }
                    });
                    throw new Error("aborted");
                })();
                return { fullStream, usage: Promise.resolve(undefined) };
            });
            const controller = new AbortController();
            const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const generator = handler.createMessage("system", [{ role: "user", content: "hi" }], metadata);
            const first = await generator.next();
            expect(first.value).toEqual({ type: "text", text: "x" });
            expect(requestSignal?.aborted).toBe(false);
            controller.abort();
            // The bridge listener aborts the request controller synchronously, so the
            // in-flight request is cancelled even before the stream observes it.
            expect(requestSignal?.aborted).toBe(true);
            await expect(generator.next()).rejects.toMatchObject({
                name: "AbortError",
                message: "The Poe request was aborted",
            });
            // A cancellation is user-initiated: it must not be reported as a provider failure.
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("removes the external abort listener when the request completes without aborting", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const controller = new AbortController();
            const addSpy = vitest.spyOn(controller.signal, "addEventListener");
            const removeSpy = vitest.spyOn(controller.signal, "removeEventListener");
            const consumeStream = vitest.fn();
            mockStreamText.mockReturnValueOnce({
                fullStream: (async function* () {
                    yield { type: "text-delta", text: "done" };
                })(),
                usage: Promise.resolve(undefined),
                consumeStream,
            });
            const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const chunks = await collectStream(handler.createMessage("system", [{ role: "user", content: "hi" }], metadata));
            expect(chunks).toContainEqual({ type: "text", text: "done" });
            // Removal alone passes vacuously when nothing was ever registered, because
            // removeEventListener("abort", undefined) satisfies it: pin the registration first.
            expect(addSpy.mock.calls[0]?.[0]).toBe("abort");
            const registeredListener = addSpy.mock.calls[0]?.[1];
            expect(registeredListener).toBeInstanceOf(Function);
            // The finally block must remove the exact listener that was registered, not
            // just any function: removing a different reference would leave the original
            // abort listener attached to the signal.
            expect(removeSpy).toHaveBeenCalledWith("abort", registeredListener);
            // The stream ran to completion: the early-exit drain must not touch a finished request.
            expect(consumeStream).not.toHaveBeenCalled();
            addSpy.mockRestore();
            removeSpy.mockRestore();
        });
        it("removes the external abort listener when the stream fails mid-request", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const controller = new AbortController();
            const addSpy = vitest.spyOn(controller.signal, "addEventListener");
            const removeSpy = vitest.spyOn(controller.signal, "removeEventListener");
            mockStreamText.mockReturnValueOnce({
                fullStream: (async function* () {
                    yield { type: "text-delta", text: "partial" };
                    throw new Error("stream exploded");
                })(),
                usage: Promise.resolve(undefined),
                consumeStream: vitest.fn(),
            });
            const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const generator = handler.createMessage("system", [{ role: "user", content: "hi" }], metadata);
            const first = await generator.next();
            expect(first.value).toMatchObject({ type: "text", text: "partial" });
            // The failure path must detach the listener as well: removal that only ran on the
            // successful completion path would leak one listener per failed request.
            await expect(generator.next()).rejects.toThrow("Poe streaming error: stream exploded");
            const registeredListener = addSpy.mock.calls[0]?.[1];
            expect(registeredListener).toBeDefined();
            expect(removeSpy).toHaveBeenCalledWith("abort", registeredListener);
            addSpy.mockRestore();
            removeSpy.mockRestore();
        });
        it("removes the external abort listener when the caller closes the stream early", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const controller = new AbortController();
            const addSpy = vitest.spyOn(controller.signal, "addEventListener");
            const removeSpy = vitest.spyOn(controller.signal, "removeEventListener");
            const consumeStream = vitest.fn();
            mockStreamText.mockReturnValueOnce({
                fullStream: (async function* () {
                    yield { type: "text-delta", text: "first" };
                    yield { type: "text-delta", text: "never consumed" };
                })(),
                usage: Promise.resolve(undefined),
                consumeStream,
            });
            const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const generator = handler.createMessage("system", [{ role: "user", content: "hi" }], metadata);
            const first = await generator.next();
            expect(first.value).toMatchObject({ type: "text", text: "first" });
            // Closing the generator (the caller stopped consuming, e.g. an abort in the task) must
            // still run the detach: a leaked listener would retain this request controller forever.
            await generator.return(undefined);
            const registeredListener = addSpy.mock.calls[0]?.[1];
            expect(registeredListener).toBeDefined();
            expect(removeSpy).toHaveBeenCalledWith("abort", registeredListener);
            // The caller stopped consuming mid-stream: the in-flight request must be drained, not only detached.
            expect(consumeStream).toHaveBeenCalledTimes(1);
            addSpy.mockRestore();
            removeSpy.mockRestore();
        });
        it("rejects with AbortError when the external signal aborts during request creation", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const controller = new AbortController();
            mockStreamText.mockImplementationOnce(() => {
                // Emulate the AI SDK failing synchronously: abort the external signal first so
                // the catch normalizes the failure to a DOM-standard AbortError.
                controller.abort();
                const abortError = new Error("The operation was aborted");
                abortError.name = "AbortError";
                throw abortError;
            });
            const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const nextPromise = handler
                .createMessage("system", [{ role: "user", content: "hi" }], metadata)
                .next();
            await expect(nextPromise).rejects.toMatchObject({
                name: "AbortError",
                message: "The Poe request was aborted",
            });
            // This is the path the review thread is about: streamText throws synchronously with an
            // AbortError, so only the order of the checks inside the catch decides whether a
            // cancelled request is captured as a provider failure. It must not be.
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("rejects with a completion error when request creation fails without abort", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockStreamText.mockImplementationOnce(() => {
                throw new Error("boom");
            });
            await expect(handler.createMessage("system", [{ role: "user", content: "hi" }]).next()).rejects.toThrow("Poe completion error: boom");
            // Mirror of the abort guards above: a failure that is not a cancellation must reach
            // provider-failure telemetry with the canonical identifier.
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                provider: providerIdentifiers.poe,
                modelId: "openai/gpt-4o",
                operation: "createMessage",
            }));
        });
        it("rejects with a streaming error when the stream fails without abort", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockStreamText.mockReturnValueOnce({
                fullStream: (async function* () {
                    yield { type: "text-delta", text: "Hello " };
                    throw new Error("stream broke");
                })(),
                usage: Promise.resolve(undefined),
                consumeStream: vitest.fn(),
            });
            await expect(collectStream(handler.createMessage("system", [{ role: "user", content: "hi" }]))).rejects.toThrow("Poe streaming error: stream broke");
            // Mirror of the abort guards above: a failure that is not a cancellation must reach
            // provider-failure telemetry with the canonical identifier.
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                provider: providerIdentifiers.poe,
                modelId: "openai/gpt-4o",
                operation: "createMessage",
            }));
        });
        it("passes an explicitly configured temperature to streamText", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o", modelTemperature: 0.7 });
            mockStreamText.mockReturnValueOnce({
                fullStream: (async function* () { })(),
                usage: Promise.resolve(undefined),
            });
            await collectStream(handler.createMessage("system", [{ role: "user", content: "hi" }]));
            const callArgs = mockStreamText.mock.calls[0][0];
            expect(callArgs.temperature).toBe(0.7);
        });
        it("yields no usage chunk when the stream reports no usage", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockStreamText.mockReturnValueOnce({
                fullStream: (async function* () { })(),
                usage: Promise.resolve(undefined),
            });
            const chunks = await collectStream(handler.createMessage("system", [{ role: "user", content: "hi" }]));
            expect(chunks).toEqual([]);
        });
        it("passes reasoning effort to streamText via createMessage", async () => {
            const handler = new PoeHandler({
                poeApiKey: "key",
                apiModelId: "openai/o3",
                enableReasoningEffort: true,
                reasoningEffort: "low",
                modelMaxTokens: 8192,
            });
            mockStreamText.mockReturnValueOnce({
                fullStream: (async function* () { })(),
                usage: Promise.resolve(undefined),
            });
            await handler.createMessage("system", [{ role: "user", content: "hi" }]).next();
            expect(mockStreamText).toHaveBeenCalledWith(expect.objectContaining({
                maxOutputTokens: 8192,
                providerOptions: { poe: { reasoningEffort: "low", reasoningSummary: "auto" } },
            }));
        });
        it("keeps reasoning effort enabled and sets no maxOutputTokens when modelMaxTokens is 0", async () => {
            const handler = new PoeHandler({
                poeApiKey: "key",
                apiModelId: "openai/o3",
                enableReasoningEffort: true,
                reasoningEffort: "low",
                modelMaxTokens: 0,
            });
            mockStreamText.mockReturnValueOnce({
                fullStream: (async function* () { })(),
                usage: Promise.resolve(undefined),
            });
            await handler.createMessage("system", [{ role: "user", content: "hi" }]).next();
            const request = mockStreamText.mock.calls[0][0];
            // 0 is falsy: the guard must skip the override, so the SDK receives the default (undefined).
            expect(request.maxOutputTokens).toBeUndefined();
            // Skipping the token override must not switch the effort path off: the same request
            // still carries the selected effort, otherwise a 0 would silently disable reasoning.
            expect(request.providerOptions).toEqual({
                poe: { reasoningEffort: "low", reasoningSummary: "auto" },
            });
        });
    });
    describe("reasoning", () => {
        it("passes anthropic thinking config for budget models", async () => {
            const handler = new PoeHandler({
                poeApiKey: "key",
                apiModelId: "anthropic/claude-sonnet-4",
                enableReasoningEffort: true,
                modelMaxThinkingTokens: 4096,
            });
            const fullStream = (async function* () {
                yield { type: "reasoning", text: "Let me think..." };
                yield { type: "text-delta", text: "Answer" };
            })();
            mockStreamText.mockReturnValue({
                fullStream,
                usage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
            });
            const chunks = [];
            const modelMaxTokens = handler.getModel().info.maxTokens ?? 0;
            for await (const chunk of handler.createMessage("system", [
                { role: "user", content: "think about this" },
            ])) {
                chunks.push(chunk);
            }
            const callArgs = mockStreamText.mock.calls[0][0];
            expect(callArgs.temperature).toBe(1.0);
            expect(callArgs.providerOptions).toEqual({
                poe: {
                    reasoningBudgetTokens: 4096,
                },
            });
            expect(callArgs.maxOutputTokens).toBe(modelMaxTokens - 4096);
            expect(chunks).toContainEqual({ type: "reasoning", text: "Let me think..." });
            expect(chunks).toContainEqual({ type: "text", text: "Answer" });
        });
        it("passes openai reasoning effort for effort models", async () => {
            const handler = new PoeHandler({
                poeApiKey: "key",
                apiModelId: "openai/o3",
                enableReasoningEffort: true,
                reasoningEffort: "high",
            });
            const fullStream = (async function* () {
                yield { type: "text-delta", text: "Answer" };
            })();
            mockStreamText.mockReturnValue({
                fullStream,
                usage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
            });
            for await (const _ of handler.createMessage("system", [{ role: "user", content: "reason" }])) {
                /* drain */
            }
            expect(mockStreamText).toHaveBeenCalledWith(expect.objectContaining({
                providerOptions: {
                    poe: {
                        reasoningEffort: "high",
                        reasoningSummary: "auto",
                    },
                },
            }));
        });
        it("does not pass providerOptions when reasoning is disabled", async () => {
            const handler = new PoeHandler({
                poeApiKey: "key",
                apiModelId: "anthropic/claude-sonnet-4",
                enableReasoningEffort: false,
            });
            const fullStream = (async function* () {
                yield { type: "text-delta", text: "Answer" };
            })();
            mockStreamText.mockReturnValue({
                fullStream,
                usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 }),
            });
            for await (const _ of handler.createMessage("system", [{ role: "user", content: "hi" }])) {
                /* drain */
            }
            const callArgs = mockStreamText.mock.calls[0][0];
            expect(callArgs.providerOptions).toBeUndefined();
            expect(callArgs.temperature).toBeUndefined();
        });
        it("uses default thinking budget when not specified", async () => {
            const handler = new PoeHandler({
                poeApiKey: "key",
                apiModelId: "anthropic/claude-sonnet-4",
                enableReasoningEffort: true,
            });
            const fullStream = (async function* () { })();
            mockStreamText.mockReturnValue({
                fullStream,
                usage: Promise.resolve({ inputTokens: 0, outputTokens: 0 }),
            });
            for await (const _ of handler.createMessage("system", [{ role: "user", content: "hi" }])) {
                /* drain */
            }
            const callArgs = mockStreamText.mock.calls[0][0];
            expect(callArgs.providerOptions).toEqual({
                poe: {
                    reasoningBudgetTokens: expect.any(Number),
                },
            });
            expect(callArgs.providerOptions.poe.reasoningBudgetTokens + callArgs.maxOutputTokens).toBe(handler.getModel().info.maxTokens);
        });
    });
    describe("completePrompt", () => {
        it("returns generated text", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockGenerateText.mockResolvedValue({ text: "generated response" });
            const result = await handler.completePrompt("complete this");
            expect(result).toBe("generated response");
            expect(mockGenerateText).toHaveBeenCalledWith(expect.objectContaining({
                model: mockLanguageModel,
                prompt: "complete this",
            }));
        });
        it("rejects with AbortError when the caller signal is already aborted, without issuing a request", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockGenerateText.mockResolvedValue({ text: "should not run" });
            const controller = new AbortController();
            controller.abort();
            await expect(handler.completePrompt("test prompt", { abortSignal: controller.signal })).rejects.toMatchObject({
                name: "AbortError",
                message: "The Poe request was aborted",
            });
            // Fail fast: a cancellation that landed before the request was built must not ask the
            // model factory for a handle and must not reach the SDK, and it is not a provider failure.
            expect(mockGenerateText).not.toHaveBeenCalled();
            expect(mockPoeProvider).not.toHaveBeenCalled();
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("reports TimeoutError when the caller signal already carries a fired timeout and a timeout is configured", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockGenerateText.mockResolvedValue({ text: "should not run" });
            const controller = new AbortController();
            controller.abort(new DOMException("caller deadline exceeded", "TimeoutError"));
            await expect(handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 5000 })).rejects.toMatchObject({
                name: "TimeoutError",
                message: "The Poe completion request timed out",
            });
            // A caller-side fired timeout with our own timeout configured is still the timeout contract,
            // and it must be decided before any request work happens.
            expect(mockGenerateText).not.toHaveBeenCalled();
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("keeps TimeoutError when the timeout fires before a later caller abort and late result", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const callerController = new AbortController();
            let mergedSignal;
            mockGenerateText.mockImplementationOnce(async (args) => {
                mergedSignal = args.abortSignal;
                // Poll the observable condition rather than sleeping a fixed 40 ms: the merged signal aborting IS
                // the 20 ms per-request timeout firing. Only then does the caller abort and the SDK settle
                // late, so the ordering the test is about is pinned instead of timed.
                await vi.waitFor(() => expect(mergedSignal?.aborted).toBe(true));
                callerController.abort();
                return { text: "late result" };
            });
            const promise = handler.completePrompt("test prompt", {
                abortSignal: callerController.signal,
                timeoutMs: 20,
            });
            await expect(promise).rejects.toMatchObject({
                name: "TimeoutError",
                message: "The Poe completion request timed out",
            });
            expect(mergedSignal?.reason).toMatchObject({ name: "TimeoutError" });
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("reports failures with the canonical provider identifier", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockGenerateText.mockRejectedValueOnce(new Error("generation failed"));
            await expect(handler.completePrompt("complete this")).rejects.toThrow("Poe completion error: generation failed");
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                provider: providerIdentifiers.poe,
                modelId: "openai/gpt-4o",
                operation: "completePrompt",
            }));
        });
        it("keeps the caller abort signal effective when no per-request timeout is supplied", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const controller = new AbortController();
            mockGenerateText.mockResolvedValueOnce({ text: "response" });
            await handler.completePrompt("test prompt", { abortSignal: controller.signal });
            const callArgs = mockGenerateText.mock.calls[0][0];
            // No timeout was supplied: the caller's own signal is forwarded unchanged.
            expect(callArgs.abortSignal).toBe(controller.signal);
            expect(callArgs.abortSignal.aborted).toBe(false);
            controller.abort();
            expect(callArgs.abortSignal.aborted).toBe(true);
        });
        it("classifies a fired timeout against the timeoutMs value that built the signal", async () => {
            // mergeAbortSignalAndTimeout reads timeoutMs once, when the signal is built. The
            // classification side must read the same decision: a caller that rewrites
            // options.timeoutMs while the request is in flight (250 -> 0 here) would otherwise
            // make our own fired TimeoutError read as a plain caller abort. The request having
            // begun is observed rather than slept on, and the deadline is wide enough that the
            // mutation is certain to land before it fires.
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockGenerateText.mockImplementationOnce(() => new Promise((_resolve, reject) => {
                const signal = mockGenerateText.mock.calls[0][0].abortSignal;
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            }));
            const options = { timeoutMs: 250 };
            const promise = handler.completePrompt("test prompt", options);
            // Poll on the observable fact that the request started, with a 1ms interval so the
            // poll cannot itself outlast the deadline being mutated away.
            await vi.waitFor(() => expect(mockGenerateText).toHaveBeenCalledTimes(1), { interval: 1 });
            options.timeoutMs = 0;
            await expect(promise).rejects.toMatchObject({ name: "TimeoutError" });
            // Our own fired timeout is not a provider failure: no capture either.
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("reports a caller timeout abort as AbortError when no per-request timeout is configured", async () => {
            // A caller that passes AbortSignal.timeout(ms) aborts with a reason whose name is
            // "TimeoutError". With no timeoutMs of our own this method created no timeout
            // source, so that abort must stay on the caller-abort contract (AbortError) and
            // not be reported as this provider timing out. Red without the hasUsableTimeout
            // condition in abortedByTimeout().
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const controller = new AbortController();
            mockGenerateText.mockImplementationOnce(async (args) => {
                await new Promise((resolve) => {
                    args.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
                });
                return { text: "late result" };
            });
            const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal });
            controller.abort(new DOMException("caller deadline exceeded", "TimeoutError"));
            await expect(promise).rejects.toMatchObject({ name: "AbortError" });
            // A caller-side timeout signal is still a caller cancellation: no provider-failure capture.
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("does not apply a timeout when the caller supplies no options", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockGenerateText.mockResolvedValueOnce({ text: "response" });
            const result = await handler.completePrompt("test prompt");
            expect(result).toBe("response");
            // Backward compatible: no options means no timeout and no signal, matching the
            // pre-PR behavior (only a caller-supplied timeoutMs bounds the request).
            expect(mockGenerateText.mock.calls[0][0]).not.toHaveProperty("abortSignal");
        });
        it("keeps an explicit non-positive timeout disabled", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockGenerateText.mockResolvedValueOnce({ text: "response" });
            await handler.completePrompt("test prompt", { timeoutMs: 0 });
            // timeoutMs <= 0 means "no timeout"; the fallback must not override an
            // explicit disable.
            expect(mockGenerateText.mock.calls[0][0]).not.toHaveProperty("abortSignal");
        });
        it("completePrompt should merge the abort signal and timeoutMs into a combined abortSignal", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const controller = new AbortController();
            mockGenerateText.mockResolvedValueOnce({ text: "response" });
            await handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 5000 });
            expect(mockGenerateText).toHaveBeenCalledWith(expect.objectContaining({
                model: mockLanguageModel,
                prompt: "test prompt",
                abortSignal: expect.any(AbortSignal),
            }));
            // The abortSignal should be a merged signal (not the original controller.signal).
            const callArgs = mockGenerateText.mock.calls[0][0];
            expect(callArgs.abortSignal).toBeDefined();
            expect(callArgs.abortSignal).toBeInstanceOf(AbortSignal);
            expect(callArgs.abortSignal).not.toBe(controller.signal);
        });
        it.each(["a late result", "an AbortError rejection"])("completePrompt rejects with TimeoutError when the per-request timeout expires before %s settles", async (settleMode) => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            // Emulate a slow response: the generation settles only once the merged abort
            // signal (which embeds the per-request timeout) fires.
            mockGenerateText.mockImplementationOnce(async (args) => {
                await new Promise((resolve) => {
                    if (args.abortSignal?.aborted) {
                        resolve();
                    }
                    else {
                        args.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
                    }
                });
                if (settleMode === "an AbortError rejection") {
                    // The AI SDK rejects with its own abort error once the signal fires: the provider
                    // must classify it by the cause that fired first (the timeout), not by the shape
                    // the SDK reported.
                    const abortError = new Error("The operation was aborted");
                    abortError.name = "AbortError";
                    throw abortError;
                }
                return { text: "late response" };
            });
            const promise = handler.completePrompt("test prompt", { timeoutMs: 30 });
            const callArgs = mockGenerateText.mock.calls[0][0];
            // The per-request timeout is embedded in the abort signal passed to the SDK...
            expect(callArgs.abortSignal).toBeInstanceOf(AbortSignal);
            // ...and when it fires before the response settles, the provider rejects with the
            // distinct TimeoutError instead of returning the late result or reporting the SDK
            // abort shape (a timeout is not a caller cancellation). It is not captured as a
            // provider failure either way.
            await expect(promise).rejects.toMatchObject({
                name: "TimeoutError",
                message: "The Poe completion request timed out",
            });
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("completePrompt rejects with AbortError when the external signal aborts mid-flight", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const controller = new AbortController();
            // Emulate the AI SDK: the in-flight generation rejects when the abort signal fires.
            mockGenerateText.mockImplementationOnce(async (args) => {
                await new Promise((resolve) => {
                    if (args.abortSignal?.aborted) {
                        resolve();
                    }
                    else {
                        args.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
                    }
                });
                const abortError = new Error("The operation was aborted");
                abortError.name = "AbortError";
                throw abortError;
            });
            const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 5000 });
            const callArgs = mockGenerateText.mock.calls[0][0];
            expect(callArgs.abortSignal).toBeDefined();
            // Abort the external signal before the generation settles.
            controller.abort();
            await expect(promise).rejects.toMatchObject({
                name: "AbortError",
                message: "The Poe request was aborted",
            });
            // The merged signal should be aborted once the user signal aborts.
            expect(callArgs.abortSignal.aborted).toBe(true);
            // A cancellation is user-initiated: it must not be reported as a provider failure.
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("completePrompt should handle timeoutMs=0 as no timeout", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockGenerateText.mockResolvedValueOnce({ text: "response" });
            await handler.completePrompt("test prompt", { timeoutMs: 0 });
            expect(mockGenerateText).toHaveBeenCalledWith(expect.objectContaining({
                model: mockLanguageModel,
                prompt: "test prompt",
            }));
            const callArgs = mockGenerateText.mock.calls[0][0];
            expect(callArgs).not.toHaveProperty("abortSignal");
        });
        it("completePrompt should handle non-Error values in catch block", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            mockGenerateText.mockRejectedValueOnce("not an error");
            await expect(handler.completePrompt("test prompt")).rejects.toThrow("Poe completion error: not an error");
            // Mirror of the abort guards: a non-abort completion failure must be captured even
            // when the thrown value is not an Error instance.
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                provider: providerIdentifiers.poe,
                modelId: "openai/gpt-4o",
                operation: "completePrompt",
            }));
        });
        it("completePrompt rejects with AbortError when the response resolves after abort", async () => {
            const handler = new PoeHandler({ poeApiKey: "key", apiModelId: "openai/gpt-4o" });
            const controller = new AbortController();
            mockGenerateText.mockImplementationOnce(async (args) => {
                // The generation only settles once the abort signal has fired (late result).
                await new Promise((resolve) => {
                    if (args.abortSignal?.aborted) {
                        resolve();
                    }
                    else {
                        args.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
                    }
                });
                return { text: "late result" };
            });
            const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal });
            controller.abort();
            await expect(promise).rejects.toMatchObject({
                name: "AbortError",
                message: "The Poe request was aborted",
            });
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("applies adaptive metadata.reasoningEffort when reasoningEffort is Auto", async () => {
            const handler = new PoeHandler({
                poeApiKey: "key",
                apiModelId: "openai/o3",
                enableReasoningEffort: true,
            });
            mockStreamText.mockReturnValueOnce({
                fullStream: (async function* () { })(),
                usage: Promise.resolve(undefined),
            });
            await handler
                .createMessage("system", [{ role: "user", content: "hi" }], {
                taskId: "t1",
                reasoningEffort: "low",
            })
                .next();
            expect(mockStreamText).toHaveBeenCalledWith(expect.objectContaining({
                providerOptions: { poe: { reasoningEffort: "low", reasoningSummary: "auto" } },
            }));
        });
    });
});
//# sourceMappingURL=poe.spec.js.map