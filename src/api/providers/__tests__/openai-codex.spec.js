// npx vitest run api/providers/__tests__/openai-codex.spec.ts
vitest.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureException: vitest.fn(),
        },
    },
}));
import { TelemetryService } from "@roo-code/telemetry";
import { OPEN_AI_CODEX_SERVICE_TIER_KEY, OpenAiCodexServiceTier, SERVICE_TIER_KEY } from "@roo-code/types";
import { OpenAiCodexHandler, transformResponsesLiteBody } from "../openai-codex";
import { openAiCodexOAuthManager } from "../../../integrations/openai-codex/oauth";
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { flushMacrotasks } from "../../../test-utils/timers";
function createCompletedStream() {
    return asyncStreamFrom([
        {
            type: "response.completed",
            response: {
                id: "response-1",
                status: "completed",
                output: [],
                usage: { input_tokens: 1, output_tokens: 1 },
            },
        },
    ]);
}
describe("OpenAiCodexHandler.getModel", () => {
    it.each(["gpt-5.1", "gpt-5", "gpt-5.1-codex", "gpt-5-codex", "gpt-5-codex-mini", "gpt-5.3-codex-spark"])("should return specified model when a valid model id is provided: %s", (apiModelId) => {
        const handler = new OpenAiCodexHandler({ apiModelId });
        const model = handler.getModel();
        expect(model.id).toBe(apiModelId);
        expect(model.info).toBeDefined();
        // Default reasoning effort for GPT-5 family
        expect(model.info.reasoningEffort).toBe("medium");
    });
    it("should fall back to default model when an invalid model id is provided", () => {
        const handler = new OpenAiCodexHandler({ apiModelId: "not-a-real-model" });
        const model = handler.getModel();
        expect(model.id).toBe("gpt-5.6-sol");
        expect(model.info).toBeDefined();
    });
    it("should use Spark-specific limits and capabilities", () => {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.3-codex-spark" });
        const model = handler.getModel();
        expect(model.id).toBe("gpt-5.3-codex-spark");
        expect(model.info.contextWindow).toBe(128000);
        expect(model.info.maxTokens).toBe(8192);
        expect(model.info.supportsImages).toBe(false);
    });
    it("should use GPT-5.4 Mini capabilities when selected", () => {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.4-mini" });
        const model = handler.getModel();
        expect(model.id).toBe("gpt-5.4-mini");
        expect(model.info).toBeDefined();
    });
    it("uses the Codex catalog capabilities for GPT-6 Astra", () => {
        const model = new OpenAiCodexHandler({ apiModelId: "gpt-6-astra" }).getModel();
        expect(model).toMatchObject({
            id: "gpt-6-astra",
            info: {
                contextWindow: 872000,
                maxTokens: 128000,
                supportsImages: true,
                supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
                requiredReasoningEffort: true,
                reasoningEffort: "low",
                supportsTemperature: false,
            },
        });
    });
});
describe("OpenAiCodexHandler.createMessage", () => {
    afterEach(() => {
        vitest.restoreAllMocks();
        vitest.unstubAllGlobals();
    });
    it("sends the priority service tier in streaming SDK requests when Fast is selected", async () => {
        const handler = new OpenAiCodexHandler({
            apiModelId: "gpt-5.6-sol",
            [OPEN_AI_CODEX_SERVICE_TIER_KEY]: OpenAiCodexServiceTier.Priority,
        });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        const mockCreate = vitest.fn().mockResolvedValue(createCompletedStream());
        Reflect.set(handler, "client", { responses: { create: mockCreate } });
        await collectStream(handler.createMessage("System prompt", []));
        const [body] = mockCreate.mock.calls[0];
        expect(body).toMatchObject({
            stream: true,
            [SERVICE_TIER_KEY]: OpenAiCodexServiceTier.Priority,
        });
    });
    it.each([
        ["an absent preference", {}],
        [
            "an explicit Standard preference from an older profile",
            { [OPEN_AI_CODEX_SERVICE_TIER_KEY]: OpenAiCodexServiceTier.Default },
        ],
    ])("omits the service tier in streaming SDK requests for %s", async (_description, serviceTierOptions) => {
        const handler = new OpenAiCodexHandler({
            apiModelId: "gpt-5.6-sol",
            ...serviceTierOptions,
        });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        const mockCreate = vitest.fn().mockResolvedValue(createCompletedStream());
        Reflect.set(handler, "client", { responses: { create: mockCreate } });
        await collectStream(handler.createMessage("System prompt", []));
        expect(mockCreate.mock.calls[0][0]).not.toHaveProperty(SERVICE_TIER_KEY);
    });
    it("preserves the priority service tier in the manual streaming fallback", async () => {
        const handler = new OpenAiCodexHandler({
            apiModelId: "gpt-5.6-sol",
            [OPEN_AI_CODEX_SERVICE_TIER_KEY]: OpenAiCodexServiceTier.Priority,
        });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        Reflect.set(handler, "client", {
            responses: { create: vitest.fn().mockRejectedValue(new Error("SDK unavailable")) },
        });
        const mockFetch = vitest.fn().mockResolvedValue({
            ok: true,
            body: new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"output":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n'));
                    controller.close();
                },
            }),
        });
        vitest.stubGlobal("fetch", mockFetch);
        await collectStream(handler.createMessage("System prompt", []));
        expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toMatchObject({
            stream: true,
            [SERVICE_TIER_KEY]: OpenAiCodexServiceTier.Priority,
        });
    });
    it("should skip URL-sourced images in formatFullConversation (only base64 emits input_image)", async () => {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.1-codex" });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        const capturedInput = [];
        handler.client = {
            responses: {
                create: vitest.fn().mockImplementation(async (body) => {
                    capturedInput.push(...(body.input ?? []));
                    return asyncStreamFrom([
                        {
                            type: "response.completed",
                            response: {
                                id: "r1",
                                status: "completed",
                                output: [],
                                usage: { input_tokens: 1, output_tokens: 1 },
                            },
                        },
                    ]);
                }),
            },
        };
        const messages = [
            {
                role: "user",
                content: [
                    { type: "text", text: "Look at this:" },
                    { type: "image", source: { type: "url", url: "https://example.com/img.png" } },
                ],
            },
        ];
        await collectStream(handler.createMessage("system", messages));
        // URL image is skipped; only the text input_text block should be present
        const userMsg = capturedInput.find((item) => item.role === "user");
        expect(userMsg?.content).toEqual([{ type: "input_text", text: "Look at this:" }]);
        expect(JSON.stringify(capturedInput)).not.toContain("input_image");
    });
    it("should emit input_image for base64 images in formatFullConversation", async () => {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.1-codex" });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        const capturedInput = [];
        handler.client = {
            responses: {
                create: vitest.fn().mockImplementation(async (body) => {
                    capturedInput.push(...(body.input ?? []));
                    return asyncStreamFrom([
                        {
                            type: "response.completed",
                            response: {
                                id: "r1",
                                status: "completed",
                                output: [],
                                usage: { input_tokens: 1, output_tokens: 1 },
                            },
                        },
                    ]);
                }),
            },
        };
        const messages = [
            {
                role: "user",
                content: [
                    { type: "text", text: "Look at this:" },
                    { type: "image", source: { type: "base64", media_type: "image/png", data: "abc123" } },
                ],
            },
        ];
        await collectStream(handler.createMessage("system", messages));
        const userMsg = capturedInput.find((item) => item.role === "user");
        expect(userMsg?.content).toContainEqual({
            type: "input_image",
            image_url: "data:image/png;base64,abc123",
        });
    });
});
describe("OpenAiCodexHandler.completePrompt service tier", () => {
    afterEach(() => {
        vitest.restoreAllMocks();
        vitest.unstubAllGlobals();
    });
    it.each([
        ["Fast", OpenAiCodexServiceTier.Priority, OpenAiCodexServiceTier.Priority],
        ["Standard", undefined, undefined],
    ])("uses the %s preference in completion requests", async (_mode, configuredTier, expectedTier) => {
        const handler = new OpenAiCodexHandler({
            apiModelId: "gpt-5.6-sol",
            ...(configuredTier ? { [OPEN_AI_CODEX_SERVICE_TIER_KEY]: configuredTier } : {}),
        });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        const create = vitest.fn().mockResolvedValue(asyncStreamFrom([
            { type: "response.output_text.delta", delta: "Complete" },
            { type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
        ]));
        Reflect.set(handler, "client", { responses: { create } });
        await expect(handler.completePrompt("Hello")).resolves.toBe("Complete");
        const body = create.mock.calls[0][0];
        // The Codex subscription endpoint rejects `stream: false` outright.
        expect(body.stream).toBe(true);
        if (expectedTier) {
            expect(body[SERVICE_TIER_KEY]).toBe(expectedTier);
        }
        else {
            expect(body).not.toHaveProperty(SERVICE_TIER_KEY);
        }
    });
});
describe("OpenAiCodexHandler.completePrompt streaming", () => {
    function createHandler() {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.6-sol" });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        return handler;
    }
    function injectStream(handler, events) {
        const create = vitest.fn().mockResolvedValue(asyncStreamFrom(events));
        Reflect.set(handler, "client", { responses: { create } });
        return create;
    }
    afterEach(() => {
        vitest.restoreAllMocks();
        vitest.unstubAllGlobals();
    });
    it("joins consecutive text deltas into one string", async () => {
        const handler = createHandler();
        injectStream(handler, [
            { type: "response.output_text.delta", delta: "feat: " },
            { type: "response.output_text.delta", delta: "add commit messages" },
            { type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
        ]);
        await expect(handler.completePrompt("Hello")).resolves.toBe("feat: add commit messages");
    });
    // The enhanced prompt is written straight into the input box, so reasoning must never become
    // part of it.
    it("omits reasoning from the completion", async () => {
        const handler = createHandler();
        injectStream(handler, [
            { type: "response.reasoning_summary_text.delta", delta: "Thinking about the diff" },
            { type: "response.output_text.delta", delta: "fix: correct the parser" },
            { type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
        ]);
        const result = await handler.completePrompt("Hello");
        expect(result).toBe("fix: correct the parser");
        expect(result).not.toContain("Thinking");
    });
    it("omits usage and tool calls from the completion", async () => {
        const handler = createHandler();
        injectStream(handler, [
            { type: "response.output_text.delta", delta: "chore: tidy" },
            {
                type: "response.output_item.done",
                item: { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
            },
            {
                type: "response.completed",
                response: {
                    id: "r1",
                    status: "completed",
                    output: [],
                    usage: { input_tokens: 10, output_tokens: 5 },
                },
            },
        ]);
        await expect(handler.completePrompt("Hello")).resolves.toBe("chore: tidy");
    });
    // A refusal is streamed as text so the chat can show it, but the non-streaming request this
    // replaced read `output_text`, which never carries refusals. Keeping them would paste
    // "[Refusal] ..." into the prompt enhancer's input box as if the model had answered.
    it("omits refusals from the completion", async () => {
        const handler = createHandler();
        injectStream(handler, [
            { type: "response.refusal.delta", delta: "I cannot help " },
            { type: "response.refusal.delta", delta: "with that request." },
            { type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
        ]);
        await expect(handler.completePrompt("Hello")).resolves.toBe("");
    });
    it("keeps the answer when a refusal arrives alongside output text", async () => {
        const handler = createHandler();
        injectStream(handler, [
            { type: "response.output_text.delta", delta: "docs: update the readme" },
            { type: "response.refusal.delta", delta: "I cannot help with the rest." },
            { type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
        ]);
        await expect(handler.completePrompt("Hello")).resolves.toBe("docs: update the readme");
    });
    // The SSE transport parses its own events, so it has a second refusal branch to keep aligned.
    it("omits refusals streamed over the SSE fallback", async () => {
        const handler = createHandler();
        Reflect.set(handler, "client", {
            responses: { create: vitest.fn().mockRejectedValue(new Error("SDK unavailable")) },
        });
        vitest.stubGlobal("fetch", vitest.fn().mockResolvedValue({
            ok: true,
            body: new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('data: {"type":"response.refusal.delta","delta":"I cannot help with that."}\n\n'));
                    controller.close();
                },
            }),
        }));
        await expect(handler.completePrompt("Hello")).resolves.toBe("");
    });
    // Dropping the refusal is specific to the one-shot completion: a chat still has to show it.
    it("still surfaces refusals to the chat stream", async () => {
        const handler = createHandler();
        injectStream(handler, [
            { type: "response.refusal.delta", delta: "I cannot help with that." },
            { type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
        ]);
        const chunks = await collectStream(handler.createMessage("system", [{ role: "user", content: "Hello" }]));
        expect(chunks).toContainEqual({ type: "text", text: "[Refusal] I cannot help with that." });
    });
    // The SDK path swallows its own errors into the SSE fallback, so an auth failure only reaches
    // the retry loop from the fallback - the same shape the streaming Luna retry test relies on.
    it("retries once with a refreshed token when the first attempt is unauthorized", async () => {
        const handler = createHandler();
        const refresh = vitest
            .spyOn(openAiCodexOAuthManager, "forceRefreshAccessToken")
            .mockResolvedValue("fresh-token");
        Reflect.set(handler, "client", {
            responses: { create: vitest.fn().mockRejectedValue(new Error("SDK unavailable")) },
        });
        const mockFetch = vitest
            .fn()
            .mockResolvedValueOnce({
            ok: false,
            status: 401,
            text: vitest.fn().mockResolvedValue('{"error":{"message":"Codex API invalid token"}}'),
        })
            .mockResolvedValueOnce({
            ok: true,
            body: new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"docs: update"}\n\n'));
                    controller.close();
                },
            }),
        });
        vitest.stubGlobal("fetch", mockFetch);
        await expect(handler.completePrompt("Hello")).resolves.toBe("docs: update");
        expect(refresh).toHaveBeenCalled();
        expect(mockFetch).toHaveBeenCalledTimes(2);
    });
    // The caller's signal is linked to the internal controller rather than passed through, so what
    // matters is that aborting the caller's one aborts the signal the request is actually using.
    // The stream then ends quietly, so rejecting is the only thing that tells the caller apart a
    // cancelled generation from a finished one.
    it("rejects and stops the request when cancelled mid-stream", async () => {
        const handler = createHandler();
        const controller = new AbortController();
        let signalDuringRequest;
        const create = vitest.fn().mockImplementation((_body, options) => {
            signalDuringRequest = options.signal;
            // Abort mid-flight, while `executeRequest`'s listener is still attached.
            controller.abort();
            return Promise.resolve(asyncStreamFrom([
                { type: "response.output_text.delta", delta: "feat: half a" },
                { type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
            ]));
        });
        Reflect.set(handler, "client", { responses: { create } });
        await expect(handler.completePrompt("Hello", { abortSignal: controller.signal })).rejects.toMatchObject({
            name: "AbortError",
        });
        expect(signalDuringRequest).toBeInstanceOf(AbortSignal);
        expect(signalDuringRequest.aborted).toBe(true);
    });
    // A request cancelled before it starts must not spend the provider setup on it: the
    // fast-fail rejects before the (here deferred, never resolving) token and account fetch
    // and before the SDK request, so a pending OAuth flow cannot hold a cancelled completion
    // hostage.
    it("fast-fails before the OAuth setup when the caller's signal is already aborted", async () => {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.6-sol" });
        const getAccessToken = vitest
            .spyOn(openAiCodexOAuthManager, "getAccessToken")
            .mockReturnValue(new Promise(() => { }));
        const getAccountId = vitest
            .spyOn(openAiCodexOAuthManager, "getAccountId")
            .mockReturnValue(new Promise(() => { }));
        const create = vitest.fn();
        Reflect.set(handler, "client", { responses: { create } });
        await expect(handler.completePrompt("Hello", { abortSignal: AbortSignal.abort() })).rejects.toMatchObject({
            name: "AbortError",
            message: "This operation was aborted",
        });
        expect(create).not.toHaveBeenCalled();
        expect(getAccessToken).not.toHaveBeenCalled();
        expect(getAccountId).not.toHaveBeenCalled();
    });
    // The abort lands while event2 is being processed: its `delta` getter fires it after
    // executeRequest's top-of-loop check has passed. The pre-yield guard must end the request
    // there, so the stream is never pulled a third time - the pull count distinguishes a flow
    // that kept pulling (a mutated guard that lets the loop's continuation run) from the
    // guarded one, and the buffered "post-abort" chunk must never be joined.
    it("settles with the abort contract and stops pulling once an event's processing aborts the request", async () => {
        const handler = createHandler();
        const controller = new AbortController();
        let sdkPulls = 0;
        const event1 = { type: "response.output_text.delta", delta: "pre-abort" };
        const event2 = {
            type: "response.output_text.delta",
            get delta() {
                controller.abort();
                return "post-abort";
            },
        };
        const create = vitest.fn().mockImplementation(() => {
            return Promise.resolve({
                [Symbol.asyncIterator]() {
                    return {
                        next: async () => {
                            sdkPulls++;
                            return { value: sdkPulls === 1 ? event1 : event2, done: false };
                        },
                        return: async () => ({ value: undefined, done: true }),
                    };
                },
            });
        });
        Reflect.set(handler, "client", { responses: { create } });
        await expect(handler.completePrompt("Hello", { abortSignal: controller.signal })).rejects.toMatchObject({
            name: "AbortError",
        });
        // event1 is pulled and joined; event2 is pulled (its getter fires the abort) and the
        // pre-yield guard ends the request before its buffered chunk is joined - a third pull
        // only happens when a mutated guard lets the event loop's continuation run.
        expect(sdkPulls).toBe(2);
    });
    // The SSE fallback is for an SDK that could not be used at all. Replaying the request after the
    // SDK has already produced output would append a second generation to the first.
    it("does not replay over SSE when the SDK fails after emitting", async () => {
        const handler = createHandler();
        const create = vitest.fn().mockResolvedValue((async function* () {
            yield { type: "response.output_text.delta", delta: "feat: add" };
            throw new Error("stream broke");
        })());
        Reflect.set(handler, "client", { responses: { create } });
        const mockFetch = vitest.fn();
        vitest.stubGlobal("fetch", mockFetch);
        await expect(handler.completePrompt("Hello")).rejects.toThrow(/completionError|stream broke/);
        expect(mockFetch).not.toHaveBeenCalled();
    });
    // The service has accepted the request by the time it emits, so refreshing the token and
    // sending it again would bill a second generation and hand the caller both.
    it("does not retry with a refreshed token when the SDK fails after emitting", async () => {
        const handler = createHandler();
        const refresh = vitest.spyOn(openAiCodexOAuthManager, "forceRefreshAccessToken");
        const create = vitest.fn().mockResolvedValue((async function* () {
            yield { type: "response.output_text.delta", delta: "feat: add" };
            throw new Error("Codex API invalid token");
        })());
        Reflect.set(handler, "client", { responses: { create } });
        const mockFetch = vitest.fn();
        vitest.stubGlobal("fetch", mockFetch);
        await expect(handler.completePrompt("Hello")).rejects.toThrow(/completionError|invalid token/);
        expect(refresh).not.toHaveBeenCalled();
        expect(create).toHaveBeenCalledTimes(1);
        expect(mockFetch).not.toHaveBeenCalled();
    });
    // An abort is not a transport failure, so spending a second request on an already-aborted
    // signal only turns the cancellation into a connection error.
    it("does not fall back to SSE when the SDK fails because the caller aborted", async () => {
        const handler = createHandler();
        const create = vitest.fn().mockRejectedValue(new Error("Request was aborted"));
        Reflect.set(handler, "client", { responses: { create } });
        const mockFetch = vitest.fn();
        vitest.stubGlobal("fetch", mockFetch);
        await expect(handler.completePrompt("Hello", { abortSignal: AbortSignal.abort() })).rejects.toMatchObject({
            name: "AbortError",
        });
        expect(mockFetch).not.toHaveBeenCalled();
    });
    // The abort arrives while the request is still in flight, before any event, which is the case
    // that only works if the caller's signal is genuinely linked to the internal controller. A
    // broken link would leave the request hanging on a signal that never fires.
    it("aborts the in-flight request when the caller cancels before any event", async () => {
        const handler = createHandler();
        const controller = new AbortController();
        let signalDuringRequest;
        const create = vitest.fn().mockImplementation((_body, options) => new Promise((_resolve, reject) => {
            signalDuringRequest = options.signal;
            // Reject the way the SDK does once the signal it was handed aborts.
            options.signal.addEventListener("abort", () => reject(new Error("Request was aborted")), {
                once: true,
            });
        }));
        Reflect.set(handler, "client", { responses: { create } });
        const mockFetch = vitest.fn();
        vitest.stubGlobal("fetch", mockFetch);
        const completion = handler.completePrompt("Hello", { abortSignal: controller.signal });
        // The token lookup and the listener that links the two signals are both async, so aborting
        // synchronously here would fire before anything is listening.
        await vitest.waitFor(() => expect(create).toHaveBeenCalled());
        controller.abort();
        await expect(completion).rejects.toMatchObject({ name: "AbortError" });
        expect(signalDuringRequest.aborted).toBe(true);
        expect(mockFetch).not.toHaveBeenCalled();
    });
    // The cancellation wins over the auth retry: force-refreshing a token for a request that is
    // already gone would spend a network round trip on a dead request and surface the
    // cancellation as an authentication failure.
    it("fails fast with the abort contract instead of force-refreshing the token after cancellation", async () => {
        const handler = createHandler();
        const refresh = vitest.spyOn(openAiCodexOAuthManager, "forceRefreshAccessToken");
        const controller = new AbortController();
        // The SDK keeps the request open until the signal it was handed aborts, then rejects the way
        // it rejects aborted requests.
        const create = vitest.fn().mockImplementation((_body, options) => new Promise((_resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(new Error("Request was aborted")), {
                once: true,
            });
        }));
        Reflect.set(handler, "client", { responses: { create } });
        const mockFetch = vitest.fn();
        vitest.stubGlobal("fetch", mockFetch);
        const completion = handler.completePrompt("Hello", { abortSignal: controller.signal });
        await vitest.waitFor(() => expect(create).toHaveBeenCalled());
        controller.abort();
        await expect(completion).rejects.toMatchObject({ name: "AbortError" });
        expect(refresh).not.toHaveBeenCalled();
        expect(create).toHaveBeenCalledTimes(1);
        expect(mockFetch).not.toHaveBeenCalled();
    });
    // The abort lands while the fallback fetch is in flight, so the cancellation must come out as
    // the shared abort contract - not a telemetry event and not a wrapped connection error.
    it("keeps the abort contract and skips telemetry when the fallback fetch is cancelled", async () => {
        const handler = createHandler();
        // The module mock keeps the spy across tests, so clear it before asserting on this request
        const captureException = vitest.mocked(TelemetryService.instance.captureException);
        captureException.mockClear();
        // The SDK path is unusable, so the request falls back to the SSE transport.
        const create = vitest.fn().mockRejectedValue(new Error("sdk down"));
        Reflect.set(handler, "client", { responses: { create } });
        const controller = new AbortController();
        // Reject the way fetch rejects once the signal it was handed aborts.
        const mockFetch = vitest.fn((_url, init) => {
            const signal = init?.signal;
            if (!signal || signal.aborted) {
                return Promise.reject(new DOMException("The operation was aborted", "AbortError"));
            }
            return new Promise((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")), { once: true });
            });
        });
        vitest.stubGlobal("fetch", mockFetch);
        const completion = handler.completePrompt("Hello", { abortSignal: controller.signal });
        await vitest.waitFor(() => expect(mockFetch).toHaveBeenCalled());
        controller.abort();
        await expect(completion).rejects.toMatchObject({ name: "AbortError" });
        expect(captureException).not.toHaveBeenCalled();
    });
    it("wraps failures from both transports as a completion error", async () => {
        const handler = createHandler();
        const create = vitest.fn().mockRejectedValue(new Error("sdk down"));
        Reflect.set(handler, "client", { responses: { create } });
        vitest.stubGlobal("fetch", vitest.fn().mockRejectedValue(new Error("network down")));
        await expect(handler.completePrompt("Hello")).rejects.toThrow(/completionError|network down/);
    });
});
describe("transformResponsesLiteBody", () => {
    it("creates the exact Responses Lite body while preserving unrelated fields and reasoning", () => {
        const tools = [{ type: "function", name: "read_file", parameters: { type: "object" } }];
        const input = [
            {
                role: "user",
                content: [
                    { type: "input_text", text: "Inspect the image", detail: "keep-text-detail" },
                    {
                        type: "input_image",
                        image_url: "data:image/png;base64,abc",
                        detail: "high",
                        metadata: { detail: "keep-nested-detail" },
                    },
                ],
                detail: "keep-message-detail",
            },
            {
                type: "wrapper",
                detail: "keep-wrapper-detail",
                items: [{ type: "input_image", image_url: "nested", detail: "low", extra: true }],
            },
        ];
        const body = {
            model: "gpt-5.6-luna",
            input,
            stream: true,
            store: false,
            instructions: "Follow these exact instructions.",
            tools,
            tool_choice: { type: "function", name: "read_file" },
            parallel_tool_calls: true,
            reasoning: { effort: "high", summary: "auto" },
            include: ["reasoning.encrypted_content"],
            custom_field: { preserved: true },
        };
        expect(transformResponsesLiteBody(body, "task-123")).toEqual({
            model: "gpt-5.6-luna",
            input: [
                { type: "additional_tools", role: "developer", tools },
                {
                    type: "message",
                    role: "developer",
                    content: [{ type: "input_text", text: "Follow these exact instructions." }],
                },
                {
                    role: "user",
                    content: [
                        { type: "input_text", text: "Inspect the image", detail: "keep-text-detail" },
                        {
                            type: "input_image",
                            image_url: "data:image/png;base64,abc",
                            metadata: { detail: "keep-nested-detail" },
                        },
                    ],
                    detail: "keep-message-detail",
                },
                {
                    type: "wrapper",
                    detail: "keep-wrapper-detail",
                    items: [{ type: "input_image", image_url: "nested", extra: true }],
                },
            ],
            stream: true,
            store: false,
            tool_choice: "auto",
            parallel_tool_calls: false,
            prompt_cache_key: "task-123",
            reasoning: { effort: "high", summary: "auto", context: "all_turns" },
            include: ["reasoning.encrypted_content"],
            custom_field: { preserved: true },
        });
    });
    it("uses empty additional tools, omits an empty instruction message, and creates reasoning context", () => {
        const input = [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }];
        expect(transformResponsesLiteBody({
            model: "gpt-5.6-luna",
            input,
            instructions: "",
            stream: false,
        }, "session-fallback")).toEqual({
            model: "gpt-5.6-luna",
            input: [{ type: "additional_tools", role: "developer", tools: [] }, ...input],
            stream: false,
            tool_choice: "auto",
            parallel_tool_calls: false,
            prompt_cache_key: "session-fallback",
            reasoning: { context: "all_turns" },
        });
    });
    it("overwrites a pre-existing reasoning context with all_turns", () => {
        const result = transformResponsesLiteBody({
            model: "gpt-5.6-luna",
            input: [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }],
            reasoning: { effort: "high", context: "current_turn" },
        }, "session-1");
        expect(result.reasoning).toEqual({ effort: "high", context: "all_turns" });
    });
    it.each([
        ["input", { input: "invalid" }, "input must be an array"],
        ["tools", { input: [], tools: {} }, "tools must be an array when provided"],
        ["instructions", { input: [], instructions: [] }, "instructions must be a string when provided"],
    ])("rejects malformed %s locally", (_field, body, expectedMessage) => {
        expect(() => transformResponsesLiteBody(body, "session-1")).toThrow(expectedMessage);
    });
});
describe("OpenAiCodexHandler Responses Lite requests", () => {
    afterEach(() => {
        vitest.restoreAllMocks();
        vitest.unstubAllGlobals();
    });
    it("uses Responses Lite with required reasoning for GPT-6 Astra", async () => {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-6-astra", reasoningEffort: "none" });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        const mockCreate = vitest.fn().mockResolvedValue(createCompletedStream());
        Reflect.set(handler, "client", { responses: { create: mockCreate } });
        await collectStream(handler.createMessage("Astra instructions", [{ role: "user", content: "Hello" }], {
            taskId: "task-astra",
            tools: [],
            tool_choice: "required",
            parallelToolCalls: true,
        }));
        const [body, options] = mockCreate.mock.calls[0];
        expect(body).toMatchObject({
            model: "gpt-6-astra",
            prompt_cache_key: "task-astra",
            tool_choice: "auto",
            parallel_tool_calls: false,
            reasoning: { effort: "low", summary: "auto", context: "all_turns" },
        });
        expect(body).not.toHaveProperty("tools");
        expect(body).not.toHaveProperty("instructions");
        expect(options.headers).toMatchObject({
            originator: "zoo-code",
            session_id: "task-astra",
            "session-id": "task-astra",
            "x-openai-internal-codex-responses-lite": "true",
            "ChatGPT-Account-Id": "acct_test",
        });
        expect(options.headers).not.toHaveProperty("x-session-affinity");
        expect(options.headers).not.toHaveProperty("version");
    });
    it("uses a single task session ID in the Luna SDK body and headers", async () => {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.6-luna", reasoningEffort: "high" });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        const mockCreate = vitest.fn().mockResolvedValue(createCompletedStream());
        handler.client = { responses: { create: mockCreate } };
        await collectStream(handler.createMessage("Luna instructions", [{ role: "user", content: "Hello" }], {
            taskId: "task-luna",
            tools: [
                {
                    type: "function",
                    function: {
                        name: "read_file",
                        description: "Read a file",
                        parameters: { type: "object", properties: { path: { type: "string" } } },
                    },
                },
            ],
            tool_choice: { type: "function", function: { name: "read_file" } },
            parallelToolCalls: true,
        }));
        const [body, options] = mockCreate.mock.calls[0];
        expect(body).toMatchObject({
            model: "gpt-5.6-luna",
            prompt_cache_key: "task-luna",
            tool_choice: "auto",
            parallel_tool_calls: false,
            reasoning: { effort: "high", summary: "auto", context: "all_turns" },
        });
        expect(body).not.toHaveProperty("tools");
        expect(body).not.toHaveProperty("instructions");
        expect(body.input).toHaveLength(3);
        expect(body.input[0]).toMatchObject({ type: "additional_tools", role: "developer" });
        expect(body.input[1]).toEqual({
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: "Luna instructions" }],
        });
        expect(body.input[2]).toEqual({
            role: "user",
            content: [{ type: "input_text", text: "Hello" }],
        });
        expect(options.headers).toMatchObject({
            originator: "zoo-code",
            session_id: "task-luna",
            "session-id": "task-luna",
            "x-session-affinity": "task-luna",
            version: "0.144.0",
            "x-openai-internal-codex-responses-lite": "true",
            "ChatGPT-Account-Id": "acct_test",
        });
    });
    it("reuses the unchanged Luna body and headers in the manual SSE fallback", async () => {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.6-luna" });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        let sdkBody;
        const mockCreate = vitest.fn().mockImplementation((body) => {
            sdkBody = body;
            throw new Error("SDK unavailable");
        });
        handler.client = { responses: { create: mockCreate } };
        const mockFetch = vitest.fn().mockResolvedValue({
            ok: true,
            body: new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"id":"response-1","output":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n'));
                    controller.close();
                },
            }),
        });
        vitest.stubGlobal("fetch", mockFetch);
        await collectStream(handler.createMessage("Instructions", [{ role: "user", content: "Fallback" }], {
            taskId: "task-fallback",
            tools: [],
        }));
        const fetchOptions = mockFetch.mock.calls[0][1];
        expect(JSON.parse(fetchOptions.body)).toEqual(sdkBody);
        expect(fetchOptions.headers).toMatchObject({
            Authorization: "Bearer test-token",
            session_id: "task-fallback",
            "session-id": "task-fallback",
            "x-session-affinity": "task-fallback",
            version: "0.144.0",
            "x-openai-internal-codex-responses-lite": "true",
        });
        expect(sdkBody.prompt_cache_key).toBe("task-fallback");
    });
    it("preserves Luna session affinity while retrying with refreshed authentication", async () => {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.6-luna" });
        const transformSpy = vitest.spyOn(handler, "buildResponsesLiteRequestBody");
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("expired-token");
        vitest.spyOn(openAiCodexOAuthManager, "forceRefreshAccessToken").mockResolvedValue("refreshed-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        handler.client = {
            responses: { create: vitest.fn().mockRejectedValue(new Error("SDK unavailable")) },
        };
        const mockFetch = vitest
            .fn()
            .mockResolvedValueOnce({
            ok: false,
            status: 401,
            text: vitest.fn().mockResolvedValue('{"error":{"message":"Codex API invalid token"}}'),
        })
            .mockResolvedValueOnce({
            ok: true,
            body: new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"id":"response-1","output":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n'));
                    controller.close();
                },
            }),
        });
        vitest.stubGlobal("fetch", mockFetch);
        await collectStream(handler.createMessage("Instructions", [{ role: "user", content: "Retry" }], {
            taskId: "task-retry",
            tools: [],
        }));
        expect(openAiCodexOAuthManager.forceRefreshAccessToken).toHaveBeenCalledOnce();
        expect(mockFetch).toHaveBeenCalledTimes(2);
        const firstOptions = mockFetch.mock.calls[0][1];
        const retryOptions = mockFetch.mock.calls[1][1];
        const firstBody = JSON.parse(firstOptions.body);
        const retryBody = JSON.parse(retryOptions.body);
        expect(retryBody).toEqual(firstBody);
        expect(transformSpy).toHaveBeenCalledTimes(1);
        expect(firstBody.prompt_cache_key).toBe("task-retry");
        expect(firstOptions.headers).toMatchObject({
            Authorization: "Bearer expired-token",
            "session-id": "task-retry",
            "x-session-affinity": "task-retry",
            version: "0.144.0",
            "x-openai-internal-codex-responses-lite": "true",
        });
        expect(retryOptions.headers).toMatchObject({
            Authorization: "Bearer refreshed-token",
            "session-id": "task-retry",
            "x-session-affinity": "task-retry",
            version: "0.144.0",
            "x-openai-internal-codex-responses-lite": "true",
        });
    });
    it("settles with the abort contract when cancellation lands during the auth retry refresh", async () => {
        // The first request fails authentication and the forced token refresh is in flight
        // when the caller aborts. The refresh must be raced against the signal: without the
        // race the handler stays suspended until the refresh settles and then surfaces the
        // authentication failure of a request that no longer exists instead of the abort.
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.6-luna" });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("expired-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        // Object.assign sidesteps the SDK client's structural type so the double stays cast-free.
        Object.assign(handler, {
            client: { responses: { create: vitest.fn().mockRejectedValue(new Error("SDK unavailable")) } },
        });
        // The OAuth operation settles (with no token) after the test aborts, mirroring a
        // slow refresh that loses the race.
        const refresh = vitest
            .spyOn(openAiCodexOAuthManager, "forceRefreshAccessToken")
            .mockImplementation(() => new Promise(() => { }));
        const mockFetch = vitest.fn().mockResolvedValueOnce({
            ok: false,
            status: 401,
            text: vitest.fn().mockResolvedValue('{"error":{"message":"Codex API invalid token"}}'),
        });
        vitest.stubGlobal("fetch", mockFetch);
        const abortController = new AbortController();
        const result = collectStream(handler.createMessage("Instructions", [{ role: "user", content: "Abort during refresh" }], {
            taskId: "task-abort-refresh",
            tools: [],
            abortSignal: abortController.signal,
        }));
        // Let the first request fail and the refresh start, then cancel the caller.
        await vitest.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
        abortController.abort();
        await expect(result).rejects.toMatchObject({ name: "AbortError" });
        expect(refresh).toHaveBeenCalledTimes(1);
        // No retry request goes out for a request that was aborted mid-refresh.
        expect(mockFetch).toHaveBeenCalledTimes(1);
    });
    it.each(["gpt-5.5", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna-alias"])("does not apply Luna behavior to %s", async (apiModelId) => {
        const handler = new OpenAiCodexHandler({ apiModelId });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        const mockCreate = vitest.fn().mockResolvedValue(createCompletedStream());
        handler.client = { responses: { create: mockCreate } };
        await collectStream(handler.createMessage("Normal instructions", [{ role: "user", content: "Hello" }], {
            taskId: "task-normal",
            tools: [],
            tool_choice: "required",
            parallelToolCalls: true,
        }));
        const [body, options] = mockCreate.mock.calls[0];
        expect(body.instructions).toBe("Normal instructions");
        expect(body.tools).toEqual([]);
        expect(body.tool_choice).toBe("required");
        expect(body.parallel_tool_calls).toBe(true);
        expect(body).not.toHaveProperty("prompt_cache_key");
        expect(body.reasoning?.context).toBeUndefined();
        expect(options.headers).not.toHaveProperty("session-id");
        expect(options.headers).not.toHaveProperty("x-session-affinity");
        expect(options.headers).not.toHaveProperty("version");
        expect(options.headers).not.toHaveProperty("x-openai-internal-codex-responses-lite");
    });
    it("uses the handler session for reasoning-disabled Luna completePrompt requests", async () => {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.6-luna", reasoningEffort: "disable" });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        // Forcing the SDK path to fail exercises the SSE fallback, which is where the request body
        // and the Codex-specific headers are assembled by hand.
        Reflect.set(handler, "client", {
            responses: { create: vitest.fn().mockRejectedValue(new Error("SDK unavailable")) },
        });
        const mockFetch = vitest.fn().mockResolvedValue({
            ok: true,
            body: new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"Complete"}\n\n'));
                    controller.close();
                },
            }),
        });
        vitest.stubGlobal("fetch", mockFetch);
        await expect(handler.completePrompt("Hello Luna")).resolves.toBe("Complete");
        const fetchOptions = mockFetch.mock.calls[0][1];
        const body = JSON.parse(fetchOptions.body);
        const sessionId = body.prompt_cache_key;
        expect(sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
        expect(body).toMatchObject({
            model: "gpt-5.6-luna",
            stream: true,
            tool_choice: "auto",
            parallel_tool_calls: false,
            reasoning: { context: "all_turns" },
        });
        expect(body).not.toHaveProperty("include");
        expect(body.input).toEqual([
            { type: "additional_tools", role: "developer", tools: [] },
            { role: "user", content: [{ type: "input_text", text: "Hello Luna" }] },
        ]);
        expect(fetchOptions.headers).toMatchObject({
            session_id: sessionId,
            "session-id": sessionId,
            "x-session-affinity": sessionId,
            version: "0.144.0",
            "x-openai-internal-codex-responses-lite": "true",
        });
    });
});
describe("OpenAiCodexHandler.completePrompt timeout", () => {
    function createHandler() {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.1-codex" });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        return handler;
    }
    function injectStream(handler, events) {
        const create = vitest.fn().mockResolvedValue(asyncStreamFrom(events));
        Reflect.set(handler, "client", { responses: { create } });
        return create;
    }
    afterEach(() => {
        vitest.restoreAllMocks();
        vitest.unstubAllGlobals();
    });
    // timeoutMs <= 0 must not install a timer: the completion runs to the end and the
    // request signal never aborts on its own.
    it("treats timeoutMs=0 as no timeout", async () => {
        const handler = createHandler();
        const create = injectStream(handler, [
            { type: "response.output_text.delta", delta: "response" },
            { type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
        ]);
        await expect(handler.completePrompt("test prompt", { timeoutMs: 0 })).resolves.toBe("response");
        expect(create.mock.calls[0][1].signal.aborted).toBe(false);
    });
    // A timeout and an external abort must cancel the same request: the signal the transport
    // receives aborts when either of them fires.
    it("merges abortSignal and timeoutMs into the request signal", async () => {
        const handler = createHandler();
        const controller = new AbortController();
        let signalDuringRequest;
        const create = vitest.fn().mockImplementation((_body, options) => {
            signalDuringRequest = options.signal;
            // Abort mid-flight, while the listener linking the caller signal is attached.
            controller.abort();
            return Promise.resolve(asyncStreamFrom([
                { type: "response.output_text.delta", delta: "feat: half a" },
                { type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
            ]));
        });
        Reflect.set(handler, "client", { responses: { create } });
        await expect(handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 5000 })).rejects.toMatchObject({ name: "AbortError" });
        expect(signalDuringRequest).toBeInstanceOf(AbortSignal);
        expect(signalDuringRequest.aborted).toBe(true);
    });
    // Native AbortSignal.timeout self-manages its timer, so a transport that rejects on abort
    // is all the timeout needs to be observed end to end.
    it("rejects with an AbortError when the timeout elapses", async () => {
        const handler = createHandler();
        let signalDuringRequest;
        const create = vitest.fn().mockImplementation((_body, options) => new Promise((_resolve, reject) => {
            signalDuringRequest = options.signal;
            // Reject the way the SDK does once the signal it was handed aborts.
            options.signal.addEventListener("abort", () => reject(new Error("The operation was aborted")), {
                once: true,
            });
        }));
        Reflect.set(handler, "client", { responses: { create } });
        const mockFetch = vitest.fn();
        vitest.stubGlobal("fetch", mockFetch);
        await expect(handler.completePrompt("test prompt", { timeoutMs: 50 })).rejects.toMatchObject({
            name: "AbortError",
        });
        // The timeout must have fired on the request signal, and a timed-out completion is not a
        // transport failure, so it must not be replayed over SSE.
        expect(signalDuringRequest.aborted).toBe(true);
        expect(mockFetch).not.toHaveBeenCalled();
    });
    it("rejects with the abort contract when the timeout fires while the token lookup is pending", async () => {
        const handler = createHandler();
        let resolveToken;
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockReturnValue(new Promise((resolve) => {
            resolveToken = resolve;
        }));
        const create = vitest.fn();
        Reflect.set(handler, "client", { responses: { create } });
        // No abort signal: the timeout is the only cancellation source, so the timeout path must
        // race the OAuth lookup itself.
        await expect(handler.completePrompt("test prompt", { timeoutMs: 20 })).rejects.toMatchObject({
            name: "AbortError",
        });
        // The lookup settling afterwards must be ignored: the request is already gone.
        resolveToken("late-token");
        expect(create).not.toHaveBeenCalled();
    });
});
describe("OpenAiCodexHandler.createMessage abort bridging", () => {
    // These tests drive createMessage directly (not completePrompt): completePrompt re-normalizes
    // any error to the shared abort contract once the caller's signal has fired, which would mask
    // regressions in the abort checks inside the transports.
    function createHandler() {
        const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.6-sol" });
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        return handler;
    }
    afterEach(() => {
        vitest.restoreAllMocks();
        vitest.unstubAllGlobals();
    });
    it("hands back the abort contract instead of force-refreshing after the caller cancels", async () => {
        const handler = createHandler();
        const refresh = vitest
            .spyOn(openAiCodexOAuthManager, "forceRefreshAccessToken")
            .mockResolvedValue("refreshed-token");
        // The SDK is wired to fail with exactly the auth-failure wording the retry path would act
        // on: the cancellation must win over the refresh-and-retry logic at every level.
        const create = vitest.fn().mockRejectedValue(new Error("401 invalid token"));
        Reflect.set(handler, "client", { responses: { create } });
        const mockFetch = vitest.fn();
        vitest.stubGlobal("fetch", mockFetch);
        await expect(collectStream(handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
            abortSignal: AbortSignal.abort(),
        }))).rejects.toMatchObject({ name: "AbortError" });
        // A pre-aborted signal settles in the OAuth race before the SDK is even reached, so there
        // is no SDK attempt, no refresh, and no SSE fallback.
        expect(refresh).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(mockFetch).not.toHaveBeenCalled();
    });
    it("settles with the abort contract before a pending token lookup resolves", async () => {
        const handler = createHandler();
        let resolveToken;
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockReturnValue(new Promise((resolve) => {
            resolveToken = resolve;
        }));
        const create = vitest.fn();
        Reflect.set(handler, "client", { responses: { create } });
        const controller = new AbortController();
        const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
            abortSignal: controller.signal,
        });
        // The first pull runs the generator up to the token lookup, which is still pending.
        const firstPull = stream.next();
        controller.abort();
        await expect(firstPull).rejects.toMatchObject({ name: "AbortError" });
        // The lookup settling afterwards must be ignored: the request is already gone.
        resolveToken("late-token");
        await flushMacrotasks();
        expect(create).not.toHaveBeenCalled();
    });
    it("settles with the abort contract before a pending account lookup resolves", async () => {
        const handler = createHandler();
        let resolveAccount;
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockReturnValue(new Promise((resolve) => {
            resolveAccount = resolve;
        }));
        const create = vitest.fn();
        Reflect.set(handler, "client", { responses: { create } });
        const controller = new AbortController();
        const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
            abortSignal: controller.signal,
        });
        const firstPull = stream.next();
        // Let the token lookup settle so the generator reaches the account lookup.
        await flushMacrotasks();
        controller.abort();
        await expect(firstPull).rejects.toMatchObject({ name: "AbortError" });
        resolveAccount("late-account");
        await flushMacrotasks();
        expect(create).not.toHaveBeenCalled();
    });
    it("settles with the abort contract before a pending account lookup resolves on the fallback", async () => {
        const handler = createHandler();
        let resolveAccount;
        // The executeRequest-level lookup settles; the fallback's own lookup stays pending.
        vitest
            .spyOn(openAiCodexOAuthManager, "getAccountId")
            .mockImplementationOnce(() => Promise.resolve("acct_sdk"))
            .mockImplementationOnce(() => new Promise((resolve) => {
            resolveAccount = resolve;
        }));
        const create = vitest.fn().mockRejectedValue(new Error("sdk down"));
        Reflect.set(handler, "client", { responses: { create } });
        const mockFetch = vitest.fn();
        vitest.stubGlobal("fetch", mockFetch);
        const controller = new AbortController();
        const stream = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
            abortSignal: controller.signal,
        });
        const firstPull = stream.next();
        // Let the SDK fail and the fallback reach its own account lookup.
        await flushMacrotasks();
        controller.abort();
        await expect(firstPull).rejects.toMatchObject({ name: "AbortError" });
        resolveAccount("late-account");
        await flushMacrotasks();
        expect(create).toHaveBeenCalledTimes(1);
        expect(mockFetch).not.toHaveBeenCalled();
    });
    it("never yields the buffered chunks of an event whose processing aborts the request", async () => {
        const handler = createHandler();
        const controller = new AbortController();
        const event1 = { type: "response.output_text.delta", delta: "pre-abort" };
        const event2 = {
            type: "response.output_text.delta",
            get delta() {
                controller.abort();
                return "post-abort";
            },
        };
        const create = vitest.fn().mockImplementation(() => {
            return Promise.resolve({
                [Symbol.asyncIterator]() {
                    let pulls = 0;
                    return {
                        next: async () => {
                            pulls++;
                            return { value: pulls === 1 ? event1 : event2, done: false };
                        },
                        return: async () => ({ value: undefined, done: true }),
                    };
                },
            });
        });
        Reflect.set(handler, "client", { responses: { create } });
        const mockFetch = vitest.fn();
        vitest.stubGlobal("fetch", mockFetch);
        const iter = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
            abortSignal: controller.signal,
        });
        // event1's chunk streams; the abort lands while event2 is being processed, so its buffered
        // "post-abort" chunk must not reach the caller - createMessage has no consumer-side guard.
        expect(await iter.next()).toMatchObject({ value: { type: "text", text: "pre-abort" } });
        await expect(iter.next()).rejects.toMatchObject({ name: "AbortError" });
        expect(mockFetch).not.toHaveBeenCalled();
    });
    it("never yields a buffered SSE line after a cancellation that lands between lines", async () => {
        const handler = createHandler();
        const create = vitest.fn().mockRejectedValue(new Error("sdk down"));
        Reflect.set(handler, "client", { responses: { create } });
        const controller = new AbortController();
        const encoder = new TextEncoder();
        const body = new ReadableStream({
            start(streamController) {
                // A single chunk: both lines land in one read so the second is buffered in the
                // handler's line loop when the cancellation lands.
                streamController.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"one"}\n\ndata: {"type":"response.output_text.delta","delta":"two"}\n\n'));
                streamController.close();
            },
        });
        const mockFetch = vitest.fn().mockResolvedValue({ ok: true, body });
        vitest.stubGlobal("fetch", mockFetch);
        const iter = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
            abortSignal: controller.signal,
        });
        expect(await iter.next()).toMatchObject({ value: { type: "text", text: "one" } });
        controller.abort();
        // The second line was enqueued before the cancellation but must not stream: the delegate
        // guard hands back the abort contract instead of yielding its chunk.
        await expect(iter.next()).rejects.toMatchObject({ name: "AbortError" });
    });
    it("never yields the remaining complete-response chunks once the caller cancels", async () => {
        const handler = createHandler();
        const create = vitest.fn().mockRejectedValue(new Error("sdk down"));
        Reflect.set(handler, "client", { responses: { create } });
        const controller = new AbortController();
        const encoder = new TextEncoder();
        const complete = {
            response: {
                id: "resp_test",
                output: [
                    { type: "text", content: [{ type: "text", text: "first" }] },
                    { type: "text", content: [{ type: "text", text: "second" }] },
                ],
            },
        };
        const body = new ReadableStream({
            start(streamController) {
                streamController.enqueue(encoder.encode(`data: ${JSON.stringify(complete)}\n\n`));
                streamController.close();
            },
        });
        const mockFetch = vitest.fn().mockResolvedValue({ ok: true, body });
        vitest.stubGlobal("fetch", mockFetch);
        const iter = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
            abortSignal: controller.signal,
        });
        expect(await iter.next()).toMatchObject({ value: { type: "text", text: "first" } });
        controller.abort();
        // The second text item was buffered before the cancellation but must not stream: the
        // guard before the yield breaks out of the item loop, and the while-top guard ends the read.
        const chunks = await collectStream(iter);
        expect(chunks).toEqual([]);
    });
    it("streams every direct SSE chunk shape the fallback supports", async () => {
        const handler = createHandler();
        const create = vitest.fn().mockRejectedValue(new Error("sdk down"));
        Reflect.set(handler, "client", { responses: { create } });
        const encoder = new TextEncoder();
        const complete = {
            response: {
                output: [
                    { type: "text", content: [{ type: "text", text: "complete-text" }] },
                    { type: "reasoning", summary: [{ type: "summary_text", text: "complete-summary" }] },
                ],
                usage: { input_tokens: 7, output_tokens: 11 },
            },
        };
        const lines = [
            `data: ${JSON.stringify(complete)}`,
            'data: {"type":"response.output_text.delta","delta":"delegated"}',
            'data: {"choices":[{"delta":{"content":"choices-text"}}]}',
            'data: {"item":{"type":"text","text":"item-text"}}',
            'data: {"usage":{"input_tokens":3,"output_tokens":4}}',
            '{"content":"plain-text"}',
        ];
        const body = new ReadableStream({
            start(streamController) {
                for (const line of lines) {
                    streamController.enqueue(encoder.encode(`${line}\n\n`));
                }
                streamController.close();
            },
        });
        const mockFetch = vitest.fn().mockResolvedValue({ ok: true, body });
        vitest.stubGlobal("fetch", mockFetch);
        const chunks = await collectStream(handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
        }));
        // One stream, every direct SSE shape: the complete-response block (text, reasoning,
        // usage), the delegated delta, the legacy choices/item/usage shapes, and a plain JSON
        // line. The sequence also pins the order the fallback emits them in.
        expect(chunks).toEqual([
            { type: "text", text: "complete-text" },
            { type: "reasoning", text: "complete-summary" },
            { type: "usage", inputTokens: 7, outputTokens: 11, cacheWriteTokens: 0, cacheReadTokens: 0, totalCost: 0 },
            { type: "text", text: "delegated" },
            { type: "text", text: "choices-text" },
            { type: "text", text: "item-text" },
            { type: "usage", inputTokens: 3, outputTokens: 4, cacheWriteTokens: 0, cacheReadTokens: 0, totalCost: 0 },
            { type: "text", text: "plain-text" },
        ]);
    });
    it("propagates a non-abort token failure as-is when no cancellation is involved", async () => {
        const handler = createHandler();
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockRejectedValue(new Error("oauth down"));
        const create = vitest.fn();
        Reflect.set(handler, "client", { responses: { create } });
        // No abort signal: a genuine lookup failure must reach the caller unchanged, not be
        // normalized into the abort contract.
        await expect(collectStream(handler.createMessage("System", [{ role: "user", content: "Hello" }], { taskId: "task-test" }))).rejects.toThrow("oauth down");
        expect(create).not.toHaveBeenCalled();
    });
    it("settles with the abort contract when the SDK stream fails at the moment the caller cancels", async () => {
        const handler = createHandler();
        const refresh = vitest
            .spyOn(openAiCodexOAuthManager, "forceRefreshAccessToken")
            .mockResolvedValue("refreshed-token");
        const controller = new AbortController();
        const event1 = { type: "response.output_text.delta", delta: "pre-abort" };
        const create = vitest.fn().mockImplementation(() => {
            return Promise.resolve({
                [Symbol.asyncIterator]() {
                    let pulls = 0;
                    return {
                        next: async () => {
                            pulls++;
                            if (pulls === 1) {
                                return { value: event1, done: false };
                            }
                            // The cancellation lands while the second pull is in flight: the top-of-loop
                            // check has already passed, so the failure must settle via the retry-catch
                            // abort check, not the auth-refresh path.
                            controller.abort();
                            throw new Error("401 invalid token");
                        },
                        return: async () => ({ value: undefined, done: true }),
                    };
                },
            });
        });
        Reflect.set(handler, "client", { responses: { create } });
        const mockFetch = vitest.fn();
        vitest.stubGlobal("fetch", mockFetch);
        const iter = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
            abortSignal: controller.signal,
        });
        expect(await iter.next()).toMatchObject({ value: { type: "text", text: "pre-abort" } });
        await expect(iter.next()).rejects.toMatchObject({ name: "AbortError" });
        // The cancellation wins over the auth-failure wording: no refresh, no SSE fallback.
        expect(refresh).not.toHaveBeenCalled();
        expect(create).toHaveBeenCalledTimes(1);
        expect(mockFetch).not.toHaveBeenCalled();
    });
    it("settles with the abort contract when the signal aborts as the token lookup settles", async () => {
        const handler = createHandler();
        const controller = new AbortController();
        const create = vitest.fn();
        Reflect.set(handler, "client", { responses: { create } });
        const mockFetch = vitest.fn();
        vitest.stubGlobal("fetch", mockFetch);
        const iter = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
            abortSignal: controller.signal,
        });
        // The first pull runs the generator up to the token race. The token is already resolved, so
        // the race settles on the next microtask and detaches its abort listener; queueing the abort
        // after that microtask lands it in the window where only the request-local bridge can still
        // see it.
        const firstPull = iter.next();
        queueMicrotask(() => controller.abort());
        await expect(firstPull).rejects.toMatchObject({ name: "AbortError" });
        expect(create).not.toHaveBeenCalled();
        expect(mockFetch).not.toHaveBeenCalled();
    });
    // Each case streams one line before the cancellation and buffers the target line in the
    // handler's line loop: the target's pre-yield guard must break before its chunk streams.
    const sseData = (obj) => "data: " + JSON.stringify(obj);
    const completeTextLine = (t) => sseData({ response: { output: [{ type: "text", content: [{ type: "text", text: t }] }] } });
    const completeReasoningLine = (t) => sseData({ response: { output: [{ type: "reasoning", summary: [{ type: "summary_text", text: t }] }] } });
    const completeUsageLine = (t) => sseData({
        response: {
            output: [{ type: "text", content: [{ type: "text", text: t }] }],
            usage: { input_tokens: 1, output_tokens: 1 },
        },
    });
    const choicesLine = (t) => sseData({ choices: [{ delta: { content: t } }] });
    const itemLine = (t) => sseData({ item: { type: "text", text: t } });
    const usageLine = sseData({ usage: { input_tokens: 1, output_tokens: 1 } });
    const plainLine = (t) => JSON.stringify({ content: t });
    const sseGuardCases = [
        [
            "a complete-response reasoning summary",
            completeTextLine("a"),
            completeReasoningLine("b"),
            { type: "text", text: "a" },
        ],
        ["a complete-response usage chunk", completeTextLine("a"), completeUsageLine("b"), { type: "text", text: "a" }],
        ["a legacy choices delta", itemLine("a"), choicesLine("b"), { type: "text", text: "a" }],
        ["a legacy item text", choicesLine("a"), itemLine("b"), { type: "text", text: "a" }],
        ["a legacy usage object", itemLine("a"), usageLine, { type: "text", text: "a" }],
        ["a plain JSON line", usageLine, plainLine("b"), { type: "usage", inputTokens: 1, outputTokens: 1 }],
    ];
    for (const [name, firstLine, targetLine, firstChunk] of sseGuardCases) {
        it(`never yields ${name} once the caller cancels before the handler reads it`, async () => {
            const handler = createHandler();
            const create = vitest.fn().mockRejectedValue(new Error("sdk down"));
            Reflect.set(handler, "client", { responses: { create } });
            const controller = new AbortController();
            const encoder = new TextEncoder();
            const body = new ReadableStream({
                start(streamController) {
                    // A single chunk: both lines land in one read so the target is buffered in the
                    // handler's line loop when the cancellation lands.
                    streamController.enqueue(encoder.encode(`${firstLine}\n\n${targetLine}\n\n`));
                    streamController.close();
                },
            });
            const mockFetch = vitest.fn().mockResolvedValue({ ok: true, body });
            vitest.stubGlobal("fetch", mockFetch);
            const iter = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
                taskId: "task-test",
                abortSignal: controller.signal,
            });
            expect(await iter.next()).toMatchObject({ value: firstChunk });
            controller.abort();
            // The target line was buffered before the cancellation, but its pre-yield guard
            // breaks out of the line loop and the while-top guard ends the read.
            expect(await collectStream(iter)).toEqual([]);
        });
    }
    it("emits nothing once the caller cancels before the first SDK event", async () => {
        const handler = createHandler();
        const controller = new AbortController();
        const create = vitest.fn().mockImplementation(() => {
            // The caller cancels while the SDK is still delivering, so the loop's abort check must
            // stop every event from reaching the caller.
            controller.abort();
            return Promise.resolve(asyncStreamFrom([
                { type: "response.output_text.delta", delta: "feat: half a" },
                { type: "response.output_text.delta", delta: "and the rest" },
                { type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
            ]));
        });
        Reflect.set(handler, "client", { responses: { create } });
        const mockFetch = vitest.fn();
        vitest.stubGlobal("fetch", mockFetch);
        const chunks = await collectStream(handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
            abortSignal: controller.signal,
        }));
        // The generators end quietly on abort - they break rather than throw - so an empty stream
        // is the observable proof that nothing was processed after the cancellation.
        expect(chunks).toEqual([]);
        expect(mockFetch).not.toHaveBeenCalled();
    });
    it("stops reading the fallback stream once the request aborts", async () => {
        const handler = createHandler();
        const create = vitest.fn().mockRejectedValue(new Error("sdk down"));
        Reflect.set(handler, "client", { responses: { create } });
        const controller = new AbortController();
        const encoder = new TextEncoder();
        const body = new ReadableStream({
            start(streamController) {
                streamController.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"one"}\n\n'));
                streamController.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"two"}\n\n'));
                streamController.close();
            },
        });
        const mockFetch = vitest.fn().mockResolvedValue({ ok: true, body });
        vitest.stubGlobal("fetch", mockFetch);
        const iter = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
            abortSignal: controller.signal,
        });
        expect(await iter.next()).toMatchObject({ value: { type: "text", text: "one" } });
        // The cancellation lands between two stream reads, exactly where the loop's check runs.
        controller.abort();
        const chunks = await collectStream(iter);
        // Everything enqueued after the cancellation must stay unread.
        expect(chunks).toEqual([]);
    });
    it("hands back the abort contract when the fallback stream tears down while the caller cancels", async () => {
        const handler = createHandler();
        const captureException = vitest.mocked(TelemetryService.instance.captureException);
        captureException.mockClear();
        const create = vitest.fn().mockRejectedValue(new Error("sdk down"));
        Reflect.set(handler, "client", { responses: { create } });
        const controller = new AbortController();
        const encoder = new TextEncoder();
        let pullStartedResolve;
        let failRead;
        const pullStarted = new Promise((resolve) => {
            pullStartedResolve = resolve;
        });
        const failGate = new Promise((resolve) => {
            failRead = resolve;
        });
        const body = new ReadableStream({
            start(streamController) {
                streamController.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"one"}\n\n'));
            },
            pull(streamController) {
                // The second read is pending; tear the stream down on the test's signal.
                pullStartedResolve();
                return failGate.then(() => {
                    streamController.error(new Error("stream torn down"));
                });
            },
        });
        const mockFetch = vitest.fn().mockResolvedValue({ ok: true, body });
        vitest.stubGlobal("fetch", mockFetch);
        const iter = handler.createMessage("System", [{ role: "user", content: "Hello" }], {
            taskId: "task-test",
            abortSignal: controller.signal,
        });
        expect(await iter.next()).toMatchObject({ value: { type: "text", text: "one" } });
        const pending = collectStream(iter);
        await pullStarted;
        // The cancellation lands while the second read is in flight, i.e. after the loop's check.
        controller.abort();
        failRead();
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        // Cancellation is the caller's own doing, so neither catch may report it to telemetry.
        expect(captureException).not.toHaveBeenCalled();
    });
    it("wraps a torn-down fallback stream as a stream error when nothing was aborted", async () => {
        const handler = createHandler();
        const captureException = vitest.mocked(TelemetryService.instance.captureException);
        captureException.mockClear();
        const create = vitest.fn().mockRejectedValue(new Error("sdk down"));
        Reflect.set(handler, "client", { responses: { create } });
        const encoder = new TextEncoder();
        const body = new ReadableStream({
            start(streamController) {
                streamController.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"one"}\n\n'));
            },
            pull(streamController) {
                streamController.error(new Error("stream torn down"));
            },
        });
        const mockFetch = vitest.fn().mockResolvedValue({ ok: true, body });
        vitest.stubGlobal("fetch", mockFetch);
        const iter = handler.createMessage("System", [{ role: "user", content: "Hello" }]);
        expect(await iter.next()).toMatchObject({ value: { type: "text", text: "one" } });
        // The wrap chain surfaces the connection-failure key in every case, so the message alone
        // cannot prove the innermost check classified this as a stream failure: an always-true
        // check would swap in the shared abort contract, and the request-level catch would wrap
        // that in the same key. The telemetry count is the witness: the stream-processing catch
        // and the request catch both report the failure (twice); the abort path skips the first.
        await expect(collectStream(iter)).rejects.toThrow(/connectionFailed|stream torn down/);
        expect(captureException).toHaveBeenCalledTimes(2);
    });
});
describe("OpenAiCodexHandler verbosity", () => {
    afterEach(() => {
        vitest.restoreAllMocks();
        vitest.unstubAllGlobals();
    });
    function createHandler(options) {
        const handler = new OpenAiCodexHandler(options);
        vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vitest.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("acct_test");
        const create = vitest.fn().mockResolvedValue(asyncStreamFrom([
            { type: "response.output_text.delta", delta: "ok" },
            { type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
        ]));
        Reflect.set(handler, "client", { responses: { create } });
        return { handler, create };
    }
    const sendRequest = {
        chat: (handler) => collectStream(handler.createMessage("System prompt", [])),
        "one-shot": (handler) => handler.completePrompt("Hello"),
    };
    // gpt-5 uses ordinary Responses; gpt-6.1-sol goes through Responses Lite.
    const supportedCases = ["gpt-5", "gpt-6.1-sol"].flatMap((apiModelId) => ["chat", "one-shot"].flatMap((call) => [
        ["low", "low"],
        ["medium", "medium"],
        ["high", "high"],
        [undefined, "medium"],
    ].map(([setting, expected]) => ({ apiModelId, call, verbosity: setting ?? "unset", setting, expected }))));
    it.each(supportedCases)("$apiModelId $call request sends text.verbosity $expected when verbosity is $verbosity", async ({ apiModelId, call, setting, expected }) => {
        const { handler, create } = createHandler({ apiModelId, ...(setting ? { verbosity: setting } : {}) });
        await sendRequest[call](handler);
        expect(create.mock.calls[0][0].text).toEqual({ verbosity: expected });
    });
    it.each(["chat", "one-shot"])("omits text.verbosity for a model without verbosity support (%s)", async (call) => {
        const { handler, create } = createHandler({ apiModelId: "gpt-5-codex", verbosity: "high" });
        await sendRequest[call](handler);
        expect(create.mock.calls[0][0]).not.toHaveProperty("text");
    });
});
//# sourceMappingURL=openai-codex.spec.js.map