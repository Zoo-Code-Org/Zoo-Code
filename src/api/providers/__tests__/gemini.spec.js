// npx vitest run src/api/providers/__tests__/gemini.spec.ts
const mockCaptureException = vitest.fn();
vitest.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureException: (...args) => mockCaptureException(...args),
        },
    },
}));
import { geminiDefaultModelId, ApiProviderError } from "@roo-code/types";
import { t } from "i18next";
import { GeminiHandler } from "../gemini";
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { makeCreateMessageMetadata } from "../../../test-utils/api";
import { flushMacrotasks } from "../../../test-utils/timers";
import { withSettleGuard } from "../../../test-utils/settle-guard";
const GEMINI_MODEL_NAME = geminiDefaultModelId;
// @google/genai's GenerateContentResponse exposes `text` via a getter backed by
// `candidates`, so the stub only carries the field the provider reads; the double
// cast is the least-friction way to satisfy the class type in mocks.
const stubGenerateContentResponse = (text) => ({ text });
describe("GeminiHandler", () => {
    let handler;
    let mockGenerateContentStream;
    beforeEach(() => {
        // Reset mocks
        mockCaptureException.mockClear();
        // Create mock functions
        mockGenerateContentStream = vitest.fn();
        const mockGenerateContent = vitest.fn();
        const mockGetGenerativeModel = vitest.fn();
        handler = new GeminiHandler({
            apiKey: "test-key",
            apiModelId: GEMINI_MODEL_NAME,
            geminiApiKey: "test-key",
        });
        // Replace the client with our mock
        handler["client"] = {
            models: {
                generateContentStream: mockGenerateContentStream,
                generateContent: mockGenerateContent,
                getGenerativeModel: mockGetGenerativeModel,
            },
        };
    });
    describe("constructor", () => {
        it("should initialize with provided config", () => {
            expect(handler["options"].geminiApiKey).toBe("test-key");
            expect(handler["options"].apiModelId).toBe(GEMINI_MODEL_NAME);
        });
    });
    describe("thoughtSignature round-trip (issue #536)", () => {
        const systemPrompt = "You are a helpful assistant";
        const toolMetadata = { tools: [{ function: { name: "read_file", description: "", parameters: {} } }] };
        // Helper: build a mock async-iterable stream from chunks
        function makeStream(chunks) {
            return asyncStreamFrom(chunks);
        }
        // Simulate a Gemini 3.x response: thoughtSignature arrives on its own part,
        // alongside a functionCall part (the way the real Gemini 3 API returns it).
        const turn1Response = makeStream([
            {
                candidates: [
                    {
                        content: {
                            parts: [
                                { thought: true, text: "thinking…" },
                                { functionCall: { name: "read_file", args: { path: "foo.ts" } } },
                                { thoughtSignature: "sig-abc123" },
                            ],
                        },
                    },
                ],
            },
            { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } },
        ]);
        it("captures thoughtSignature from the stream after turn 1", async () => {
            ;
            handler["client"].models.generateContentStream.mockResolvedValue(turn1Response);
            const messages = [{ role: "user", content: "Read foo.ts" }];
            await collectStream(handler.createMessage(systemPrompt, messages, toolMetadata));
            expect(handler.getThoughtSignature()).toBe("sig-abc123");
        });
        it("sends thoughtSignature from history on turn 2 (core regression)", async () => {
            // This is the bug from issue #536: after turn 1 the thoughtSignature block is
            // persisted into apiConversationHistory. On turn 2 the handler must include it
            // in the outgoing request, otherwise Gemini 3.x returns an empty response.
            const historyAfterTurn1 = [
                { role: "user", content: "Read foo.ts" },
                {
                    role: "assistant",
                    // assistant turn as stored by prepareApiConversationMessage:
                    // tool_use block + appended thoughtSignature block
                    content: [
                        { type: "tool_use", id: "call-1", name: "read_file", input: { path: "foo.ts" } },
                        { type: "thoughtSignature", thoughtSignature: "sig-abc123" },
                    ],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "call-1", content: "file contents here" }],
                },
            ];
            handler["client"].models.generateContentStream.mockResolvedValue(makeStream([
                { candidates: [{ content: { parts: [{ text: "Done." }] } }] },
                { usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 } },
            ]));
            await collectStream(handler.createMessage(systemPrompt, historyAfterTurn1, toolMetadata));
            const callArgs = handler["client"].models.generateContentStream.mock.calls[0][0];
            const contents = callArgs.contents;
            // The model turn in the outgoing request must carry the thoughtSignature on its functionCall part
            const modelTurn = contents.find((c) => c.role === "model");
            expect(modelTurn).toBeDefined();
            const fnPart = modelTurn.parts.find((p) => p.functionCall);
            expect(fnPart).toBeDefined();
            expect(fnPart.thoughtSignature).toBe("sig-abc123");
        });
        it("falls back to base64-encoded skip_thought_signature_validator when history has no signature", async () => {
            // Cross-model history scenario: prior session used a non-Gemini model, no signature stored.
            // The fallback bypass token must be base64-encoded because Part.thoughtSignature is
            // documented as a base64 field. Vertex AI validates this strictly.
            const historyNoSig = [
                { role: "user", content: "Read foo.ts" },
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "call-1", name: "read_file", input: { path: "foo.ts" } }],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "call-1", content: "file contents" }],
                },
            ];
            handler["client"].models.generateContentStream.mockResolvedValue(makeStream([
                { candidates: [{ content: { parts: [{ text: "Done." }] } }] },
                { usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 } },
            ]));
            await collectStream(handler.createMessage(systemPrompt, historyNoSig, toolMetadata));
            const callArgs = handler["client"].models.generateContentStream.mock.calls[0][0];
            const contents = callArgs.contents;
            const modelTurn = contents.find((c) => c.role === "model");
            const fnPart = modelTurn?.parts.find((p) => p.functionCall);
            expect(fnPart).toBeDefined();
            const expectedBypass = Buffer.from("skip_thought_signature_validator").toString("base64");
            expect(fnPart.thoughtSignature).toBe(expectedBypass);
        });
        it("sends thoughtSignature even when reasoningEffort is disabled", async () => {
            // If the user disables reasoning effort, thinkingConfig=undefined.
            // The old code: includeThoughtSignatures = Boolean(thinkingConfig) || Boolean(metadata?.tools?.length)
            // With tools present this is still true — but if called with no tools it would be false.
            // Verify the signature is sent regardless when tools are in the metadata.
            const handlerNoReasoning = new GeminiHandler({
                apiKey: "test-key",
                geminiApiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                reasoningEffort: "disable",
            });
            handlerNoReasoning["client"] = handler["client"];
            const historyWithSig = [
                { role: "user", content: "Read foo.ts" },
                {
                    role: "assistant",
                    content: [
                        { type: "tool_use", id: "call-1", name: "read_file", input: { path: "foo.ts" } },
                        { type: "thoughtSignature", thoughtSignature: "sig-xyz" },
                    ],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "call-1", content: "file contents" }],
                },
            ];
            handler["client"].models.generateContentStream.mockResolvedValue(makeStream([
                { candidates: [{ content: { parts: [{ text: "Done." }] } }] },
                { usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 } },
            ]));
            await collectStream(handlerNoReasoning.createMessage(systemPrompt, historyWithSig, toolMetadata));
            const callArgs = handler["client"].models.generateContentStream.mock.calls[0][0];
            const contents = callArgs.contents;
            const modelTurn = contents.find((c) => c.role === "model");
            const fnPart = modelTurn?.parts.find((p) => p.functionCall);
            expect(fnPart).toBeDefined();
            expect(fnPart.thoughtSignature).toBe("sig-xyz");
        });
        it("does NOT capture thoughtSignature when there are no tools in metadata", async () => {
            // Without tools, includeThoughtSignatures=false when thinkingConfig is also absent.
            // This tests the boundary so we don't over-eagerly store signatures for non-tool calls.
            const handlerNoReasoning = new GeminiHandler({
                apiKey: "test-key",
                geminiApiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                reasoningEffort: "disable",
            });
            handlerNoReasoning["client"] = handler["client"];
            handler["client"].models.generateContentStream.mockResolvedValue(makeStream([
                {
                    candidates: [
                        {
                            content: {
                                parts: [
                                    { functionCall: { name: "read_file", args: { path: "foo.ts" } } },
                                    { thoughtSignature: "sig-should-not-be-captured" },
                                ],
                            },
                        },
                    ],
                },
                { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } },
            ]));
            // No tools in metadata, no thinkingConfig → includeThoughtSignatures=false
            await collectStream(handlerNoReasoning.createMessage(systemPrompt, [{ role: "user", content: "hi" }]));
            expect(handlerNoReasoning.getThoughtSignature()).toBeUndefined();
        });
    });
    describe("createMessage", () => {
        const mockMessages = [
            {
                role: "user",
                content: "Hello",
            },
            {
                role: "assistant",
                content: "Hi there!",
            },
        ];
        const systemPrompt = "You are a helpful assistant";
        it("should handle text messages correctly", async () => {
            // Setup the mock implementation to return an async generator
            ;
            handler["client"].models.generateContentStream.mockResolvedValue(asyncStreamFrom([
                { text: "Hello" },
                { text: " world!" },
                { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } },
            ]));
            const stream = handler.createMessage(systemPrompt, mockMessages);
            const chunks = await collectStream(stream);
            // Should have 3 chunks: 'Hello', ' world!', and usage info
            expect(chunks.length).toBe(3);
            expect(chunks[0]).toEqual({ type: "text", text: "Hello" });
            expect(chunks[1]).toEqual({ type: "text", text: " world!" });
            expect(chunks[2]).toMatchObject({ type: "usage", inputTokens: 10, outputTokens: 5 });
            // Verify the call to generateContentStream
            expect(handler["client"].models.generateContentStream).toHaveBeenCalledWith(expect.objectContaining({
                model: GEMINI_MODEL_NAME,
                config: expect.objectContaining({
                    temperature: 1,
                    systemInstruction: systemPrompt,
                }),
            }));
        });
        it("should keep an empty tool result as the final user turn", async () => {
            const messages = [
                { role: "user", content: "Run the tool" },
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "call-1", name: "read_file", input: { path: "empty.txt" } }],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "call-1", content: "" }],
                },
            ];
            const metadata = {
                taskId: "test-task",
                tools: [{ type: "function", function: { name: "read_file", description: "", parameters: {} } }],
            };
            mockGenerateContentStream.mockResolvedValue(asyncStreamFrom([{ candidates: [{ content: { parts: [{ text: "Done" }] } }] }]));
            await collectStream(handler.createMessage(systemPrompt, messages, metadata));
            const params = mockGenerateContentStream.mock.calls[0][0];
            expect(params.contents.at(-1)).toEqual({
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            name: "read_file",
                            response: { name: "read_file", content: "(empty)" },
                        },
                    },
                ],
            });
        });
        it("generates request-unique tool call IDs across requests (#1714)", async () => {
            const metadata = {
                taskId: "test-task",
                tools: [{ type: "function", function: { name: "new_task", description: "", parameters: {} } }],
            };
            const messages = [{ role: "user", content: "Delegate" }];
            // Each request restarts the tool-call counter at zero, so the
            // synthesized ID must carry a request-unique component to keep
            // persisted pending-action IDs distinct across requests.
            const firstCallIds = [];
            for (let request = 0; request < 2; request++) {
                mockGenerateContentStream.mockResolvedValueOnce(asyncStreamFrom([
                    {
                        candidates: [{ content: { parts: [{ functionCall: { name: "new_task", args: {} } }] } }],
                    },
                ]));
                const chunks = await collectStream(handler.createMessage(systemPrompt, messages, metadata));
                const partials = chunks
                    .filter((chunk) => chunk.type === "tool_call_partial")
                    .map((chunk) => chunk);
                // The handler emits one name partial and one arguments partial
                // for the synthesized call. Assert both semantic halves so a
                // duplicate name partial cannot satisfy the ID comparison.
                expect(partials).toHaveLength(2);
                expect(partials.filter(({ name, arguments: args }) => name === "new_task" && args === undefined)).toHaveLength(1);
                expect(partials.filter(({ name, arguments: args }) => name === undefined && args === "{}")).toHaveLength(1);
                const partialIds = partials.map(({ id }) => id);
                expect(new Set(partialIds).size).toBe(1);
                firstCallIds.push(partialIds[0]);
            }
            // The first call of each request must not collide.
            expect(firstCallIds[0]).not.toBe(firstCallIds[1]);
            for (const id of firstCallIds) {
                expect(id).toMatch(/^new_task-.+-0$/);
                expect(id).not.toBe("new_task-0");
            }
        });
        it("should handle API errors", async () => {
            const mockError = new Error("Gemini API error");
            handler["client"].models.generateContentStream.mockRejectedValue(mockError);
            const stream = handler.createMessage(systemPrompt, mockMessages);
            await expect(collectStream(stream)).rejects.toThrow();
        });
    });
    describe("completePrompt", () => {
        it("should complete prompt successfully", async () => {
            // Mock the response with text property
            ;
            handler["client"].models.generateContent.mockResolvedValue({
                text: "Test response",
            });
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("Test response");
            // Verify the call to generateContent
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith({
                model: GEMINI_MODEL_NAME,
                contents: [{ role: "user", parts: [{ text: "Test prompt" }] }],
                config: {
                    httpOptions: undefined,
                    temperature: 1,
                },
            });
        });
        it("should handle API errors", async () => {
            const mockError = new Error("Gemini API error");
            handler["client"].models.generateContent.mockRejectedValue(mockError);
            await expect(handler.completePrompt("Test prompt")).rejects.toThrow(t("common:errors.gemini.generate_complete_prompt", { error: "Gemini API error" }));
        });
        it("should handle empty response", async () => {
            // Mock the response with empty text
            ;
            handler["client"].models.generateContent.mockResolvedValue({
                text: "",
            });
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("");
        });
        it("should pass abort signal through to client via config.abortSignal", async () => {
            const controller = new AbortController();
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("response"));
            await handler.completePrompt("test prompt", { abortSignal: controller.signal });
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith({
                model: GEMINI_MODEL_NAME,
                contents: [{ role: "user", parts: [{ text: "test prompt" }] }],
                config: {
                    abortSignal: controller.signal,
                    httpOptions: undefined,
                    temperature: 1,
                },
            });
        });
        it("should reject immediately with AbortError when the external signal is pre-aborted, before the request is built", async () => {
            const controller = new AbortController();
            controller.abort();
            const error = await handler
                .completePrompt("Test prompt", { abortSignal: controller.signal })
                .catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("This operation was aborted");
            // The fast-fail must run before the client is touched.
            expect(handler["client"].models.generateContent).not.toHaveBeenCalled();
        });
        it("should work without options (backward compatible)", async () => {
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("response"));
            const result = await handler.completePrompt("test prompt");
            expect(result).toBe("response");
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith({
                model: GEMINI_MODEL_NAME,
                contents: [{ role: "user", parts: [{ text: "test prompt" }] }],
                config: {
                    httpOptions: undefined,
                    temperature: 1,
                },
            });
        });
        it("should pass timeoutMs through to client via httpOptions with abortSignal on config", async () => {
            const controller = new AbortController();
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("response"));
            await handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 10000 });
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith({
                model: GEMINI_MODEL_NAME,
                contents: [{ role: "user", parts: [{ text: "test prompt" }] }],
                config: {
                    abortSignal: controller.signal,
                    httpOptions: { timeout: 10000 },
                    temperature: 1,
                },
            });
        });
        it("should pass only timeoutMs when no signal is provided", async () => {
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("response"));
            await handler.completePrompt("test prompt", { timeoutMs: 5000 });
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith({
                model: GEMINI_MODEL_NAME,
                contents: [{ role: "user", parts: [{ text: "test prompt" }] }],
                config: {
                    httpOptions: { timeout: 5000 },
                    temperature: 1,
                },
            });
        });
        it("should omit httpOptions entirely for timeoutMs=0 (0 disables the timeout)", async () => {
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("response"));
            await handler.completePrompt("test prompt", { timeoutMs: 0 });
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith({
                model: GEMINI_MODEL_NAME,
                contents: [{ role: "user", parts: [{ text: "test prompt" }] }],
                config: {
                    httpOptions: undefined,
                    temperature: 1,
                },
            });
        });
        it("should surface a standard AbortError when the signal is aborted while the request is in flight", async () => {
            const controller = new AbortController();
            // The request stays pending until the external signal aborts it; the
            // mock rejects with a plain (non-abort) error once the signal has
            // aborted, so the catch block must classify it via signal.aborted.
            vi.mocked(handler["client"].models.generateContent).mockImplementationOnce(() => {
                return new Promise((_resolve, reject) => {
                    const fail = () => reject(new Error("Gemini API error"));
                    if (controller.signal.aborted) {
                        fail();
                        return;
                    }
                    controller.signal.addEventListener("abort", fail, { once: true });
                });
            });
            const promise = handler.completePrompt("Test prompt", { abortSignal: controller.signal });
            // Abort after entry — the pre-abort fast-fail must not apply, and the
            // catch block handles the failure.
            controller.abort();
            const error = await promise.catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Gemini request was aborted");
        });
        it("rethrows non-Error completion failures as-is after capturing telemetry", async () => {
            // The instanceof branch only covers Error instances; a non-Error rejection
            // must be rethrown untouched (wrapping it would lose the original value).
            vi.mocked(handler["client"].models.generateContent).mockRejectedValueOnce("Gemini: not an error object");
            const error = await handler.completePrompt("Test prompt").catch((e) => e);
            expect(error).toBe("Gemini: not an error object");
            expect(error).not.toBeInstanceOf(Error);
        });
        it("wraps completion failures in a new error before rethrowing", async () => {
            // The consumer-facing error must be the provider's wrap (a NEW Error
            // built from the localized template), not the raw SDK error instance:
            // this is what the instanceof branch is for (and what makes the branch
            // observable to the mutation gate). Unit tests cannot assert the i18n
            // string itself (i18next is not initialized with resources here).
            const mockError = new Error("Gemini completion failure");
            vi.mocked(handler["client"].models.generateContent).mockRejectedValueOnce(mockError);
            const error = await handler.completePrompt("Test prompt").catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBe(mockError);
        });
        it("should surface a standard AbortError when the SDK throws an abort error before the signal flag propagates", async () => {
            // The signal flag has not propagated yet, but the SDK rejects with its
            // own abort error: isRequestAborted must catch the error-name branch.
            const controller = new AbortController();
            vi.mocked(handler["client"].models.generateContent).mockRejectedValue(Object.assign(new Error("Request was aborted."), { name: "AbortError" }));
            const error = await handler
                .completePrompt("Test prompt", { abortSignal: controller.signal })
                .catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Gemini request was aborted");
        });
        it("reports a configured request timeout as TimeoutError, not as caller cancellation", async () => {
            // The SDK's HTTP timeout rejects with an abort-shaped error while the
            // caller's signal stays live: that is a timeout, not a user stop. The
            // LiteLLM unit in this PR sets the same contract.
            const controller = new AbortController();
            vi.mocked(handler["client"].models.generateContent).mockRejectedValue(Object.assign(new Error("Request was aborted."), { name: "AbortError" }));
            const error = await handler
                .completePrompt("Test prompt", { abortSignal: controller.signal, timeoutMs: 50 })
                .catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("TimeoutError");
            expect(error.message).toBe("The Gemini completion request timed out");
        });
        it("keeps AbortError when the caller cancels a request that also has a timeout", async () => {
            const controller = new AbortController();
            vi.mocked(handler["client"].models.generateContent).mockImplementationOnce(() => {
                controller.abort();
                return Promise.reject(Object.assign(new Error("Request was aborted."), { name: "AbortError" }));
            });
            const error = await handler
                .completePrompt("Test prompt", { abortSignal: controller.signal, timeoutMs: 50 })
                .catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Gemini request was aborted");
        });
        it("should surface the wrapped provider error when the request fails without options", async () => {
            const mockError = new Error("Gemini API error");
            vi.mocked(handler["client"].models.generateContent).mockRejectedValue(mockError);
            const error = await handler.completePrompt("Test prompt").catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            // The catch must take the non-abort wrapping path (not a raw rethrow and
            // not the abort path). i18next is not initialized with resources here, so
            // pin the wrapping path by its observable shape: a NEW Error with a
            // non-raw message and a non-AbortError name (same shape as the
            // createMessage sibling tests below).
            expect(error).not.toBe(mockError);
            expect(error.name).not.toBe("AbortError");
            expect(error.message).not.toBe("Gemini API error");
        });
        it("should surface the wrapped provider error when the request fails with options but no signal", async () => {
            const mockError = new Error("Gemini API error");
            vi.mocked(handler["client"].models.generateContent).mockRejectedValue(mockError);
            const error = await handler.completePrompt("Test prompt", { timeoutMs: 0 }).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            // Options exist but no signal: `options?.abortSignal` yields undefined
            // and the catch must still take the non-abort wrapping path.
            expect(error).not.toBe(mockError);
            expect(error.name).not.toBe("AbortError");
            expect(error.message).not.toBe("Gemini API error");
        });
    });
    describe("googleGeminiBaseUrl security (CWE-319)", () => {
        it("should reject a non-HTTPS non-loopback googleGeminiBaseUrl in completePrompt", async () => {
            const insecureHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "http://gemini.example.test",
            });
            insecureHandler["client"] = handler["client"];
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("Response"));
            await expect(insecureHandler.completePrompt("Test prompt")).rejects.toThrow(t("common:errors.gemini.generate_complete_prompt", {
                error: "Google Gemini base URL must use HTTPS (or a loopback HTTP endpoint for local test proxies)",
            }));
            expect(handler["client"].models.generateContent).not.toHaveBeenCalled();
        });
        it("should allow a loopback HTTP googleGeminiBaseUrl in completePrompt", async () => {
            const loopbackHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "http://127.0.0.1:8080",
            });
            loopbackHandler["client"] = handler["client"];
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("Response"));
            const result = await loopbackHandler.completePrompt("Test prompt");
            expect(result).toBe("Response");
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith(expect.objectContaining({
                config: expect.objectContaining({
                    httpOptions: {
                        baseUrl: "http://127.0.0.1:8080",
                    },
                }),
            }));
        });
        it("should reject a non-HTTPS non-loopback googleGeminiBaseUrl in createMessage", async () => {
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const stub = vi.fn().mockReturnValue((async function* () { })());
            const insecureHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "http://insecure.example.com",
            });
            insecureHandler["client"] = handler["client"];
            handler["client"].models.generateContentStream = stub;
            const stream = insecureHandler.createMessage("You are a helpful assistant", messages);
            const error = await collectStream(stream).catch((e) => e);
            expect(error).toBeInstanceOf(ApiProviderError);
            expect(error.message).toBe("Google Gemini base URL must use HTTPS (or a loopback HTTP endpoint for local test proxies)");
            expect(error.provider).toBe("Gemini");
            expect(error.operation).toBe("createMessage");
            expect(stub).not.toHaveBeenCalled();
        });
        it("should allow a loopback HTTP googleGeminiBaseUrl in createMessage", async () => {
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const stub = vi.fn().mockReturnValue((async function* () { })());
            const loopbackHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "http://127.0.0.1:8080",
            });
            loopbackHandler["client"] = handler["client"];
            handler["client"].models.generateContentStream = stub;
            await collectStream(loopbackHandler.createMessage("You are a helpful assistant", messages));
            const config = stub.mock.calls[0][0].config;
            expect(config.httpOptions).toEqual({ baseUrl: "http://127.0.0.1:8080" });
        });
        it("should allow an http://localhost googleGeminiBaseUrl in createMessage", async () => {
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const stub = vi.fn().mockReturnValue((async function* () { })());
            const localhostHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "http://localhost:8080",
            });
            localhostHandler["client"] = handler["client"];
            handler["client"].models.generateContentStream = stub;
            await collectStream(localhostHandler.createMessage("You are a helpful assistant", messages));
            expect(stub.mock.calls[0][0].config.httpOptions).toEqual({ baseUrl: "http://localhost:8080" });
        });
        it("should allow an http://[::1] googleGeminiBaseUrl (IPv6 loopback host)", async () => {
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const stub = vi.fn().mockReturnValue((async function* () { })());
            const ipv6Handler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "http://[::1]:8080",
            });
            ipv6Handler["client"] = handler["client"];
            handler["client"].models.generateContentStream = stub;
            await collectStream(ipv6Handler.createMessage("You are a helpful assistant", messages));
            expect(stub.mock.calls[0][0].config.httpOptions).toEqual({ baseUrl: "http://[::1]:8080" });
        });
        it("should reject hostnames that only resemble the 127. range", async () => {
            // "127a.b" is not a four-part 127.0.0.0/8 literal, so it must not
            // pass the loopback check. A prefix-style "starts with 127." test
            // would have matched it and wrongly allowed cleartext. (Hosts such
            // as a127.0.0.1 are rejected by new URL() outright — its mixed
            // digit-led/letter-led label rule — so they never reach the check.)
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const stub = vi.fn().mockReturnValue((async function* () { })());
            const restrictedHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "http://127a.b:8080",
            });
            restrictedHandler["client"] = handler["client"];
            handler["client"].models.generateContentStream = stub;
            const error = await collectStream(restrictedHandler.createMessage("You are a helpful assistant", messages)).catch((e) => e);
            expect(error).toBeInstanceOf(ApiProviderError);
            expect(error.message).toBe("Google Gemini base URL must use HTTPS (or a loopback HTTP endpoint for local test proxies)");
            expect(error.provider).toBe("Gemini");
            expect(stub).not.toHaveBeenCalled();
        });
        it("should reject a valid hostname containing the 127. substring that is not loopback", async () => {
            // "foo127.bar" is accepted by new URL() (a syntactically valid
            // hostname) and contains the "127." substring, yet is not a
            // loopback address: its first label is "foo127", not the literal
            // 127 octet, so the four-part 127.0.0.0/8 check rejects it.
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const stub = vi.fn().mockReturnValue((async function* () { })());
            const restrictedHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "http://foo127.bar:8080",
            });
            restrictedHandler["client"] = handler["client"];
            handler["client"].models.generateContentStream = stub;
            const error = await collectStream(restrictedHandler.createMessage("You are a helpful assistant", messages)).catch((e) => e);
            expect(error).toBeInstanceOf(ApiProviderError);
            expect(error.message).toBe("Google Gemini base URL must use HTTPS (or a loopback HTTP endpoint for local test proxies)");
            expect(error.provider).toBe("Gemini");
            expect(stub).not.toHaveBeenCalled();
        });
        const INSECURE_BASE_URL_CASES = [
            // "127.example.test" is a syntactically valid hostname (a digit-led
            // first label is legal DNS) that new URL() accepts, but it is a
            // public domain — not a literal 127.0.0.0/8 address — so cleartext
            // must be rejected. A "starts with 127." prefix check would wrongly
            // allow it and leak the API key in cleartext.
            ["a public hostname whose first label is 127", "http://127.example.test:8080"],
            // "127.0.0.a" is accepted by new URL() (a non-digit last label
            // skips IPv4 validation), but the last label is not a decimal
            // octet, so the host is not loopback and cleartext must be
            // rejected.
            ["a four-part host with a non-numeric last octet", "http://127.0.0.a:8080"],
            // "127.0.a.b" is accepted by new URL(), but its third label is
            // not a decimal octet, so the host is not loopback and cleartext
            // must be rejected even though the first and fourth labels are
            // numeric.
            ["a four-part host with a non-numeric middle octet", "http://127.0.a.b:8080"],
            // "127.0.0.1.a" is a hostname (not an IPv4 literal) that new
            // URL() accepts: its five labels mean it must not pass the
            // four-part 127.0.0.0/8 check, so cleartext must be rejected.
            ["a five-part host that starts with a loopback address", "http://127.0.0.1.a:8080"],
            // "10.0.0.1" is a valid IPv4 literal that new URL() accepts, but its
            // first octet is not 127, so it is not loopback and cleartext must
            // be rejected. This pins the 127 label comparison itself.
            ["a four-part IPv4 host outside the 127.0.0.0/8 range", "http://10.0.0.1:8080"],
            // The parsed hostname is evil.example.test: "127.0.0.1@" is userinfo.
            ["a loopback address used only as userinfo", "http://127.0.0.1@evil.example.test:8080"],
            // new URL() normalizes this to [::ffff:7f00:1], which is not [::1].
            ["an IPv4-mapped IPv6 loopback address", "http://[::ffff:127.0.0.1]:8080"],
        ];
        it.each(INSECURE_BASE_URL_CASES)("should reject %s in completePrompt", async (_name, googleGeminiBaseUrl) => {
            const restrictedHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl,
            });
            restrictedHandler["client"] = handler["client"];
            await expect(restrictedHandler.completePrompt("Test prompt")).rejects.toThrow(t("common:errors.gemini.generate_complete_prompt", {
                error: "Google Gemini base URL must use HTTPS (or a loopback HTTP endpoint for local test proxies)",
            }));
            expect(handler["client"].models.generateContent).not.toHaveBeenCalled();
        });
        it("should allow an HTTPS googleGeminiBaseUrl in createMessage", async () => {
            const stub = vi.fn().mockReturnValue((async function* () { })());
            const httpsHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "https://gemini.example.test",
            });
            httpsHandler["client"] = handler["client"];
            handler["client"].models.generateContentStream = stub;
            await collectStream(httpsHandler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }]));
            expect(stub.mock.calls[0][0].config.httpOptions).toEqual({ baseUrl: "https://gemini.example.test" });
        });
        it("should allow an HTTPS googleGeminiBaseUrl in completePrompt", async () => {
            const httpsHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "https://gemini.example.test",
            });
            httpsHandler["client"] = handler["client"];
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("Response"));
            await expect(httpsHandler.completePrompt("Test prompt")).resolves.toBe("Response");
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith(expect.objectContaining({
                config: expect.objectContaining({ httpOptions: { baseUrl: "https://gemini.example.test" } }),
            }));
        });
        it.each(INSECURE_BASE_URL_CASES)("should reject %s", async (_name, googleGeminiBaseUrl) => {
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const stub = vi.fn().mockReturnValue((async function* () { })());
            const restrictedHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl,
            });
            restrictedHandler["client"] = handler["client"];
            handler["client"].models.generateContentStream = stub;
            const error = await collectStream(restrictedHandler.createMessage("You are a helpful assistant", messages)).catch((e) => e);
            expect(error).toBeInstanceOf(ApiProviderError);
            expect(error.message).toBe("Google Gemini base URL must use HTTPS (or a loopback HTTP endpoint for local test proxies)");
            expect(error.provider).toBe("Gemini");
            expect(stub).not.toHaveBeenCalled();
        });
        it("should allow the full 127.0.0.0/8 range including 127.255.255.255", async () => {
            // The octet boundary is inclusive: 255 is the largest valid decimal
            // octet and must be accepted as loopback. A < instead of <= (or a
            // lowered boundary) would wrongly reject valid loopback endpoints.
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const stub = vi.fn().mockReturnValue((async function* () { })());
            const loopbackHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "http://127.255.255.255:8080",
            });
            loopbackHandler["client"] = handler["client"];
            handler["client"].models.generateContentStream = stub;
            await collectStream(loopbackHandler.createMessage("You are a helpful assistant", messages));
            const config = stub.mock.calls[0][0].config;
            expect(config.httpOptions).toEqual({ baseUrl: "http://127.255.255.255:8080" });
        });
        it("should reject a non-HTTP loopback scheme such as ftp://localhost", async () => {
            // The protocol operand (left of the && in the loopback exception) must
            // still be enforced: a non-HTTP scheme aimed at a loopback host is not
            // a local test proxy and must be rejected like any other non-HTTPS URL.
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const stub = vi.fn().mockReturnValue((async function* () { })());
            const ftpHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "ftp://localhost:8080",
            });
            ftpHandler["client"] = handler["client"];
            handler["client"].models.generateContentStream = stub;
            const error = await collectStream(ftpHandler.createMessage("You are a helpful assistant", messages)).catch((e) => e);
            expect(error).toBeInstanceOf(ApiProviderError);
            expect(error.message).toBe("Google Gemini base URL must use HTTPS (or a loopback HTTP endpoint for local test proxies)");
            expect(error.provider).toBe("Gemini");
            expect(stub).not.toHaveBeenCalled();
        });
        it("should reject an invalid googleGeminiBaseUrl in createMessage", async () => {
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const stub = vi.fn().mockReturnValue((async function* () { })());
            const invalidHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "not a valid url",
            });
            invalidHandler["client"] = handler["client"];
            handler["client"].models.generateContentStream = stub;
            const error = await collectStream(invalidHandler.createMessage("You are a helpful assistant", messages)).catch((e) => e);
            expect(error).toBeInstanceOf(ApiProviderError);
            expect(error.message).toBe("Invalid Google Gemini base URL (not a valid URL)");
            expect(error.provider).toBe("Gemini");
            expect(error.operation).toBe("createMessage");
            expect(stub).not.toHaveBeenCalled();
        });
    });
    describe("getModel", () => {
        it("should return correct model info", () => {
            const modelInfo = handler.getModel();
            expect(modelInfo.id).toBe(GEMINI_MODEL_NAME);
            expect(modelInfo.info).toBeDefined();
        });
        it("should return default model if invalid model specified", () => {
            const invalidHandler = new GeminiHandler({
                apiModelId: "invalid-model",
                geminiApiKey: "test-key",
            });
            const modelInfo = invalidHandler.getModel();
            expect(modelInfo.id).toBe(geminiDefaultModelId); // Default model
        });
        it("should honor a custom gemini model id not present in geminiModels (#227)", () => {
            const customHandler = new GeminiHandler({
                apiModelId: "gemini-9.9-nonexistent",
                geminiApiKey: "test-key",
            });
            const modelInfo = customHandler.getModel();
            // The configured id must be invoked, not silently swapped for the default.
            expect(modelInfo.id).toBe("gemini-9.9-nonexistent");
            expect(modelInfo.id).not.toBe(geminiDefaultModelId);
            // A baseline ModelInfo is provided so downstream params resolve.
            expect(modelInfo.info).toBeDefined();
            // Pricing is unknown for a custom model, so cost should not be reported
            // against the default model's rates.
            expect(modelInfo.info.inputPrice).toBeUndefined();
            expect(modelInfo.info.outputPrice).toBeUndefined();
            expect(modelInfo.info.cacheReadsPrice).toBeUndefined();
            expect(modelInfo.info.cacheWritesPrice).toBeUndefined();
            expect(modelInfo.info.tiers).toBeUndefined();
        });
        it("should not treat Object prototype keys as known models", () => {
            // `"toString" in geminiModels` is true via the prototype chain, which would
            // otherwise resolve `info` to a function. An own-property check avoids this.
            const protoHandler = new GeminiHandler({
                apiModelId: "toString",
                geminiApiKey: "test-key",
            });
            const modelInfo = protoHandler.getModel();
            expect(modelInfo.id).toBe(geminiDefaultModelId);
            expect(modelInfo.info).toBeDefined();
        });
        it("should exclude apply_diff and include edit in tool preferences", () => {
            const modelInfo = handler.getModel();
            expect(modelInfo.info.excludedTools).toContain("apply_diff");
            expect(modelInfo.info.includedTools).toContain("edit");
        });
        it("should not duplicate tool entries if already present", () => {
            const modelInfo = handler.getModel();
            const excludedCount = modelInfo.info.excludedTools.filter((t) => t === "apply_diff").length;
            const includedCount = modelInfo.info.includedTools.filter((t) => t === "edit").length;
            expect(excludedCount).toBe(1);
            expect(includedCount).toBe(1);
        });
    });
    describe("calculateCost", () => {
        // Mock ModelInfo based on gemini-1.5-flash-latest pricing (per 1M tokens)
        // Removed 'id' and 'name' as they are not part of ModelInfo type directly
        const mockInfo = {
            inputPrice: 0.125, // $/1M tokens
            outputPrice: 0.375, // $/1M tokens
            cacheWritesPrice: 0.125, // Assume same as input for test
            cacheReadsPrice: 0.125 * 0.25, // Assume 0.25x input for test
            contextWindow: 1_000_000,
            maxTokens: 8192,
            supportsPromptCache: true, // Enable cache calculations for tests
        };
        it("should calculate cost correctly based on input and output tokens", () => {
            const inputTokens = 10000; // Use larger numbers for per-million pricing
            const outputTokens = 20000;
            // Added non-null assertions (!) as mockInfo guarantees these values
            const expectedCost = (inputTokens / 1_000_000) * mockInfo.inputPrice + (outputTokens / 1_000_000) * mockInfo.outputPrice;
            const cost = handler.calculateCost({ info: mockInfo, inputTokens, outputTokens });
            expect(cost).toBeCloseTo(expectedCost);
        });
        it("should return 0 if token counts are zero", () => {
            // Note: The method expects numbers, not undefined. Passing undefined would be a type error.
            // The calculateCost method itself returns undefined if prices are missing, but 0 if tokens are 0 and prices exist.
            expect(handler.calculateCost({ info: mockInfo, inputTokens: 0, outputTokens: 0 })).toBe(0);
        });
        it("should handle only input tokens", () => {
            const inputTokens = 5000;
            // Added non-null assertion (!)
            const expectedCost = (inputTokens / 1_000_000) * mockInfo.inputPrice;
            expect(handler.calculateCost({ info: mockInfo, inputTokens, outputTokens: 0 })).toBeCloseTo(expectedCost);
        });
        it("should handle only output tokens", () => {
            const outputTokens = 15000;
            // Added non-null assertion (!)
            const expectedCost = (outputTokens / 1_000_000) * mockInfo.outputPrice;
            expect(handler.calculateCost({ info: mockInfo, inputTokens: 0, outputTokens })).toBeCloseTo(expectedCost);
        });
        it("should calculate cost with cache read tokens", () => {
            const inputTokens = 10000; // Total logical input
            const outputTokens = 20000;
            const cacheReadTokens = 8000; // Part of inputTokens read from cache
            const uncachedReadTokens = inputTokens - cacheReadTokens;
            // Added non-null assertions (!)
            const expectedInputCost = (uncachedReadTokens / 1_000_000) * mockInfo.inputPrice;
            const expectedOutputCost = (outputTokens / 1_000_000) * mockInfo.outputPrice;
            const expectedCacheReadCost = mockInfo.cacheReadsPrice * (cacheReadTokens / 1_000_000);
            const expectedCost = expectedInputCost + expectedOutputCost + expectedCacheReadCost;
            const cost = handler.calculateCost({ info: mockInfo, inputTokens, outputTokens, cacheReadTokens });
            expect(cost).toBeCloseTo(expectedCost);
        });
        it("should return undefined if pricing info is missing", () => {
            // Create a copy and explicitly set a price to undefined
            const incompleteInfo = { ...mockInfo, outputPrice: undefined };
            const cost = handler.calculateCost({ info: incompleteInfo, inputTokens: 1000, outputTokens: 1000 });
            expect(cost).toBeUndefined();
        });
    });
    describe("completePrompt request options", () => {
        it("applies the explicit model temperature when the model supports temperature", async () => {
            const temperatureHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                modelTemperature: 0.5,
            });
            temperatureHandler["client"] = handler["client"];
            const baseInfo = temperatureHandler.getModel();
            // Explicit supportsTemperature: true makes the `!== false` check observable —
            // with the default model info (undefined) the literal cannot be mutated.
            vi.spyOn(temperatureHandler, "getModel").mockReturnValue({
                ...baseInfo,
                info: {
                    ...baseInfo.info,
                    supportsTemperature: true,
                    defaultTemperature: 1,
                },
            });
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("Response"));
            await temperatureHandler.completePrompt("Test prompt");
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith(expect.objectContaining({
                config: expect.objectContaining({ temperature: 0.5 }),
            }));
        });
        it("ignores the explicit model temperature when the model does not support temperature", async () => {
            const noTemperatureHandler = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                modelTemperature: 0.5,
            });
            noTemperatureHandler["client"] = handler["client"];
            const baseInfo = noTemperatureHandler.getModel();
            vi.spyOn(noTemperatureHandler, "getModel").mockReturnValue({
                ...baseInfo,
                info: {
                    ...baseInfo.info,
                    supportsTemperature: false,
                    defaultTemperature: 0.3,
                },
            });
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("Response"));
            await noTemperatureHandler.completePrompt("Test prompt");
            // supportsTemperature: false forces the fallback to the model default —
            // the user's explicit modelTemperature must not be applied.
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith(expect.objectContaining({
                config: expect.objectContaining({ temperature: 0.3 }),
            }));
        });
        it("should pass timeout and baseUrl through httpOptions", async () => {
            const handlerWithBaseUrl = new GeminiHandler({
                apiKey: "test-key",
                apiModelId: GEMINI_MODEL_NAME,
                geminiApiKey: "test-key",
                googleGeminiBaseUrl: "https://gemini.example.test",
            });
            handlerWithBaseUrl["client"] = handler["client"];
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("Response"));
            const result = await handlerWithBaseUrl.completePrompt("Test prompt", { timeoutMs: 1234 });
            expect(result).toBe("Response");
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith(expect.objectContaining({
                config: expect.objectContaining({
                    httpOptions: {
                        timeout: 1234,
                        baseUrl: "https://gemini.example.test",
                    },
                }),
            }));
        });
        it("should pass abortSignal on config instead of httpOptions", async () => {
            const controller = new AbortController();
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("Response"));
            await handler.completePrompt("Test prompt", { abortSignal: controller.signal });
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith(expect.objectContaining({
                config: expect.objectContaining({
                    abortSignal: controller.signal,
                    httpOptions: undefined,
                }),
            }));
        });
        it("should omit httpOptions when timeoutMs and baseUrl are not provided", async () => {
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("Response"));
            await handler.completePrompt("Test prompt");
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith(expect.objectContaining({
                config: expect.objectContaining({
                    httpOptions: undefined,
                }),
            }));
        });
    });
    describe("createMessage abort signal (bridging)", () => {
        const messages = [
            {
                role: "user",
                content: "Hello",
            },
        ];
        it("should reject immediately with AbortError when the external signal is pre-aborted", async () => {
            const controller = new AbortController();
            controller.abort();
            const stream = handler.createMessage("You are a helpful assistant", messages, makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const error = await collectStream(stream).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("This operation was aborted");
            expect(handler["client"].models.generateContentStream).not.toHaveBeenCalled();
        });
        it("should abort the in-flight request when the external signal is triggered", async () => {
            const controller = new AbortController();
            const addEventListenerSpy = vi.spyOn(controller.signal, "addEventListener");
            const removeEventListenerSpy = vi.spyOn(controller.signal, "removeEventListener");
            let capturedSignal;
            const stub = vi.fn().mockImplementation(async (params) => {
                capturedSignal = params.config?.abortSignal;
                return (async function* () {
                    yield { text: "partial" };
                    if (capturedSignal?.aborted) {
                        throw new DOMException("aborted", "AbortError");
                    }
                    await new Promise((_resolve, reject) => {
                        capturedSignal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
                    });
                })();
            });
            handler["client"].models.generateContentStream = stub;
            const stream = handler.createMessage("You are a helpful assistant", messages, makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const collector = collectStream(stream).catch((e) => e);
            await flushMacrotasks();
            controller.abort();
            // Bound the wait so a broken abort bridge fails this test fast (and fails
            // the Stryker mutant) instead of hanging until the runner timeout.
            const error = await withSettleGuard(collector, 3000);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Gemini request was aborted");
            expect(capturedSignal).toBeDefined();
            // The in-flight request must run against a request-local merged signal, not
            // the external one forwarded by reference.
            expect(capturedSignal).not.toBe(controller.signal);
            expect(capturedSignal?.aborted).toBe(true);
            // The bridge (RequestConfigBuilder.addMergedSignal) uses AbortSignal.any,
            // so the external signal must never be managed with manual listeners.
            expect(addEventListenerSpy).not.toHaveBeenCalled();
            expect(removeEventListenerSpy).not.toHaveBeenCalled();
        });
        it("should set a live request-local config.abortSignal when no external signal is provided", async () => {
            const stub = vi.fn().mockReturnValue((async function* () { })());
            handler["client"].models.generateContentStream = stub;
            await collectStream(handler.createMessage("You are a helpful assistant", messages));
            const config = stub.mock.calls[0][0].config;
            // The request-local controller signal is always present so the provider
            // keeps its own abort handle; with no external signal it never aborts.
            expect(config.abortSignal).toBeInstanceOf(AbortSignal);
            expect(config.abortSignal?.aborted).toBe(false);
        });
        it("should wrap a non-abort stream failure with the i18n message and capture telemetry", async () => {
            const mockError = new Error("Gemini stream failure");
            handler["client"].models.generateContentStream = vi.fn().mockRejectedValue(mockError);
            const stream = handler.createMessage("You are a helpful assistant", messages, makeCreateMessageMetadata());
            const error = await collectStream(stream).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            // The catch must take the non-abort wrapping path, not the abort path
            // and not a raw rethrow. i18next is not initialized with resources in
            // unit tests (see "wraps stream failures in a new error before
            // rethrowing"), so the localized template string is not assertable
            // here; pin the wrapping path by its observable shape instead: a NEW
            // Error (not the raw SDK instance), a message that is not the raw
            // message, and a name that is not "AbortError". A removed wrapper
            // fails the instance/message checks; an abort-path misclassification
            // fails the name check.
            expect(error).not.toBe(mockError);
            expect(error.name).not.toBe("AbortError");
            expect(error.message).not.toBe("Gemini stream failure");
            expect(mockCaptureException).toHaveBeenCalledTimes(1);
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "Gemini stream failure",
                provider: "Gemini",
                operation: "createMessage",
            }));
        });
        it("should wrap a stream failure when no metadata is provided at all", async () => {
            const mockError = new Error("Gemini stream failure");
            handler["client"].models.generateContentStream = vi.fn().mockRejectedValue(mockError);
            const stream = handler.createMessage("You are a helpful assistant", messages);
            const error = await collectStream(stream).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            // No metadata at all: exercises the first optional-chain position,
            // which would crash here if the `?.` were removed. Pin the wrapping
            // path by its observable shape (see the sibling test above): a NEW
            // Error with a non-raw message and a non-AbortError name.
            expect(error).not.toBe(mockError);
            expect(error.name).not.toBe("AbortError");
            expect(error.message).not.toBe("Gemini stream failure");
        });
    });
    describe("error telemetry", () => {
        const mockMessages = [
            {
                role: "user",
                content: "Hello",
            },
        ];
        const systemPrompt = "You are a helpful assistant";
        it("should capture telemetry on createMessage error", async () => {
            const mockError = new Error("Gemini API error");
            handler["client"].models.generateContentStream.mockRejectedValue(mockError);
            const stream = handler.createMessage(systemPrompt, mockMessages);
            await expect(collectStream(stream)).rejects.toThrow();
            // Verify telemetry was captured
            expect(mockCaptureException).toHaveBeenCalledTimes(1);
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "Gemini API error",
                provider: "Gemini",
                modelId: GEMINI_MODEL_NAME,
                operation: "createMessage",
            }));
            // Verify it's an ApiProviderError
            const capturedError = mockCaptureException.mock.calls[0][0];
            expect(capturedError).toBeInstanceOf(ApiProviderError);
        });
        it("rethrows non-Error stream failures as-is after capturing telemetry", async () => {
            // The instanceof branch only covers Error instances; a non-Error throw
            // must be rethrown untouched (wrapping it would lose the original value).
            handler["client"].models.generateContentStream = vi.fn().mockReturnValue((async function* () {
                yield { candidates: [] };
                throw "Gemini stream: not an error object";
            })());
            const error = await collectStream(handler.createMessage(systemPrompt, mockMessages)).catch((e) => e);
            expect(error).toBe("Gemini stream: not an error object");
            expect(error).not.toBeInstanceOf(Error);
            // Telemetry still captures the stringified failure.
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "Gemini stream: not an error object",
                operation: "createMessage",
            }));
        });
        it("wraps stream failures in a new error before rethrowing", async () => {
            // The consumer-facing error must be the provider's wrap (a NEW Error
            // built from the localized template), not the raw SDK error instance:
            // this is what the instanceof branch is for (and what makes the branch
            // observable to the mutation gate). Unit tests cannot assert the i18n
            // string itself (i18next is not initialized with resources here).
            const mockError = new Error("Gemini stream failure");
            handler["client"].models.generateContentStream = vi.fn().mockRejectedValue(mockError);
            const error = await collectStream(handler.createMessage(systemPrompt, mockMessages)).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBe(mockError);
        });
        it("should capture telemetry on completePrompt error", async () => {
            const mockError = new Error("Gemini completion error");
            handler["client"].models.generateContent.mockRejectedValue(mockError);
            await expect(handler.completePrompt("Test prompt")).rejects.toThrow();
            // Verify telemetry was captured
            expect(mockCaptureException).toHaveBeenCalledTimes(1);
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "Gemini completion error",
                provider: "Gemini",
                modelId: GEMINI_MODEL_NAME,
                operation: "completePrompt",
            }));
            // Verify it's an ApiProviderError
            const capturedError = mockCaptureException.mock.calls[0][0];
            expect(capturedError).toBeInstanceOf(ApiProviderError);
        });
        it("should still throw the error after capturing telemetry", async () => {
            const mockError = new Error("Gemini API error");
            handler["client"].models.generateContentStream.mockRejectedValue(mockError);
            const stream = handler.createMessage(systemPrompt, mockMessages);
            // Verify the error is still thrown
            await expect(collectStream(stream)).rejects.toThrow();
            // Telemetry should have been captured before the error was thrown
            expect(mockCaptureException).toHaveBeenCalled();
        });
    });
    describe("createMessage responseId capture", () => {
        const messages = [
            {
                role: "user",
                content: "Hello",
            },
        ];
        it("captures the final response's responseId so api history can store it", async () => {
            handler["client"].models.generateContentStream = vi.fn().mockReturnValue(asyncStreamFrom([
                {
                    candidates: [
                        {
                            content: { parts: [{ text: "final" }] },
                            finishReason: "STOP",
                        },
                    ],
                    responseId: "resp-123",
                },
            ]));
            await collectStream(handler.createMessage("You are a helpful assistant", messages));
            expect(handler["lastResponseId"]).toBe("resp-123");
        });
    });
    describe("createMessage streaming loop abort defense", () => {
        const messages = [
            {
                role: "user",
                content: "Hello",
            },
        ];
        function makePartsChunk(parts) {
            return {
                candidates: [
                    {
                        content: { parts },
                    },
                ],
            };
        }
        function startStream(signal, generator) {
            handler["client"].models.generateContentStream = vi.fn().mockReturnValue(generator);
            return handler.createMessage("You are a helpful assistant", messages, makeCreateMessageMetadata({ abortSignal: signal }));
        }
        it("rejects with AbortError instead of yielding text content after a mid-chunk abort", async () => {
            const controller = new AbortController();
            const stream = startStream(controller.signal, asyncStreamFrom([makePartsChunk([{ thought: true, text: "reasoning" }, { text: "content" }])]));
            const first = await stream.next();
            expect(first.value?.type).toBe("reasoning");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Gemini request was aborted");
        });
        it("rejects with AbortError instead of yielding reasoning after a mid-chunk abort (text-first chunk)", async () => {
            const controller = new AbortController();
            const stream = startStream(controller.signal, asyncStreamFrom([makePartsChunk([{ text: "content" }, { thought: true, text: "reasoning" }])]));
            const first = await stream.next();
            expect(first.value?.type).toBe("text");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Gemini request was aborted");
        });
        it("rejects with AbortError instead of yielding a tool-call name after a mid-chunk abort", async () => {
            const controller = new AbortController();
            const stream = startStream(controller.signal, asyncStreamFrom([makePartsChunk([{ text: "content" }, { functionCall: { name: "f", args: {} } }])]));
            const first = await stream.next();
            expect(first.value?.type).toBe("text");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Gemini request was aborted");
        });
        it("rejects with AbortError instead of yielding tool-call arguments after a mid-chunk abort", async () => {
            const controller = new AbortController();
            const stream = startStream(controller.signal, asyncStreamFrom([
                makePartsChunk([
                    { functionCall: { name: "f", args: {} } },
                    { functionCall: { name: "g", args: {} } },
                ]),
            ]));
            const name = await stream.next();
            expect(name.value?.type).toBe("tool_call_partial");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Gemini request was aborted");
        });
        it("does not process or pull chunks beyond the aborted point and surfaces AbortError instead of completing the stream", async () => {
            const controller = new AbortController();
            let pulls = 0;
            const generator = (async function* () {
                pulls++;
                yield makePartsChunk([{ text: "first chunk" }]);
                pulls++;
                // Fallback shape (no candidates): its text yield is the first yield
                // of the iteration and carries no pre-yield guard, so only the
                // top-of-loop break prevents it from leaking.
                yield { text: "buffered chunk" };
                pulls++;
                yield makePartsChunk([{ text: "third chunk" }]);
            })();
            const stream = startStream(controller.signal, generator);
            const first = await stream.next();
            expect(first.value?.type).toBe("text");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Gemini request was aborted");
            // The for-await mechanism pulls the already-buffered chunk before the
            // top-of-loop check runs; the break must ensure it is not processed and
            // that no chunk beyond it is pulled.
            expect(pulls).toBe(2);
        });
    });
});
//# sourceMappingURL=gemini.spec.js.map