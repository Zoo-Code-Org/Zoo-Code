// npx vitest run api/providers/__tests__/qwen-code.spec.ts
// Mock filesystem - must come before other imports
vi.mock("node:fs", () => ({
    promises: {
        readFile: vi.fn(),
        writeFile: vi.fn(),
    },
}));
const mockCreate = vi.fn();
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { clearAllMocks } from "../../../test-utils/reset";
vi.mock("openai", () => {
    return {
        __esModule: true,
        default: vi.fn().mockImplementation(function () {
            return {
                apiKey: "test-key",
                baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
                chat: {
                    completions: {
                        create: mockCreate,
                    },
                },
            };
        }),
    };
});
import { promises as fs } from "node:fs";
import { QwenCodeHandler } from "../qwen-code";
describe("QwenCodeHandler abort wiring", () => {
    let handler;
    let mockOptions;
    // Mirror the OpenAI SDK's APIUserAbortError shape: name "Error", message
    // "Request was aborted." It does not satisfy the Task.ts abort contract
    // (message must end in "aborted"), so the provider must normalize it.
    const sdkAbortError = () => {
        const err = new Error("Request was aborted.");
        err.name = "Error";
        return err;
    };
    const unauthorizedError = () => Object.assign(new Error("unauthorized"), { status: 401 });
    const tokenResponse = () => ({
        ok: true,
        json: async () => ({
            access_token: "new-access-token",
            refresh_token: "new-refresh-token",
            token_type: "Bearer",
            expires_in: 3600,
        }),
    });
    const waitForSignalAbort = (signal) => {
        return new Promise((resolve, reject) => {
            if (!signal) {
                reject(new Error("SDK create was called without a signal"));
                return;
            }
            if (signal.aborted) {
                resolve();
                return;
            }
            signal.addEventListener("abort", () => resolve(), { once: true });
        });
    };
    afterEach(() => {
        vi.unstubAllGlobals();
    });
    beforeEach(() => {
        clearAllMocks();
        // Mock credentials file
        const mockCredentials = {
            access_token: "test-access-token",
            refresh_token: "test-refresh-token",
            token_type: "Bearer",
            expiry_date: Date.now() + 3600000, // 1 hour from now
            resource_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        };
        vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockCredentials));
        vi.mocked(fs.writeFile).mockResolvedValue(undefined);
        mockOptions = {
            apiModelId: "qwen3-coder-plus",
        };
        handler = new QwenCodeHandler(mockOptions);
    });
    describe("callApiWithRetry", () => {
        it("normalizes a first-attempt SDK abort error", async () => {
            mockCreate.mockRejectedValueOnce(sdkAbortError());
            let caught;
            try {
                await handler.completePrompt("hi");
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            expect(caught.name).toBe("AbortError");
            expect(caught.message).toBe("The Qwen Code request was aborted");
        });
        it("rethrows a non-abort, non-401 error unchanged", async () => {
            const apiError = new Error("server exploded");
            Object.assign(apiError, { status: 500 });
            mockCreate.mockRejectedValueOnce(apiError);
            let caught;
            try {
                await handler.completePrompt("hi");
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBe(apiError);
        });
        it("rethrows a non-object rejection unchanged", async () => {
            // A null rejection is not an object: the optional status read must
            // yield undefined (not throw) and fall through to the rethrow.
            mockCreate.mockRejectedValueOnce(null);
            let caught;
            try {
                await handler.completePrompt("hi");
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBeNull();
        });
        it("retries once after 401 and succeeds", async () => {
            vi.stubGlobal("fetch", vi.fn().mockResolvedValue(tokenResponse()));
            mockCreate
                .mockRejectedValueOnce(unauthorizedError())
                .mockResolvedValueOnce({ choices: [{ message: { content: "retried" } }] });
            const result = await handler.completePrompt("hi", { abortSignal: new AbortController().signal });
            expect(result).toBe("retried");
            expect(mockCreate).toHaveBeenCalledTimes(2);
        });
        it("retries after 401 when no external signal is provided", async () => {
            vi.stubGlobal("fetch", vi.fn().mockResolvedValue(tokenResponse()));
            mockCreate
                .mockRejectedValueOnce(unauthorizedError())
                .mockResolvedValueOnce({ choices: [{ message: { content: "retried" } }] });
            const result = await handler.completePrompt("hi");
            expect(result).toBe("retried");
            expect(mockCreate).toHaveBeenCalledTimes(2);
        });
        it("does not retry after 401 once the signal aborts during the refresh", async () => {
            const external = new AbortController();
            // The token endpoint never responds. The abort must fire only after
            // the request has started and settleOnAbort has registered its
            // listener on the established wait — aborting inside the fetch mock
            // would land before the wait exists and only exercise the
            // already-aborted fast path, not the in-flight cut.
            const fetchMock = vi.fn().mockImplementation(() => new Promise(() => { }));
            vi.stubGlobal("fetch", fetchMock);
            mockCreate.mockRejectedValueOnce(unauthorizedError());
            const promise = handler.completePrompt("hi", { abortSignal: external.signal });
            // Let the 401 attempt fail and the refresh fetch start, so the wait
            // is established (listener registered) before the abort lands.
            await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
            external.abort(); // Stop pressed while the token refresh wait is established
            let caught;
            try {
                await promise;
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            expect(caught.name).toBe("AbortError");
            expect(caught.message).toBe("The Qwen Code request was aborted");
            expect(mockCreate).toHaveBeenCalledTimes(1); // the retried request was never sent
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });
        it("keeps in-memory credentials current when the wait is cut before the refresh settles", async () => {
            const external = new AbortController();
            // The token endpoint stays pending until released: the abort cuts the
            // established wait (skipping the caller's credentials assignment)
            // while the shared refresh keeps running in the background.
            let releaseToken;
            const fetchMock = vi.fn().mockImplementation(() => new Promise((resolve) => {
                releaseToken = () => resolve(tokenResponse());
            }));
            vi.stubGlobal("fetch", fetchMock);
            mockCreate.mockRejectedValueOnce(unauthorizedError());
            const promise = handler.completePrompt("hi", { abortSignal: external.signal });
            await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
            external.abort(); // Stop pressed while the token refresh wait is established
            let caught;
            try {
                await promise;
            }
            catch (error) {
                caught = error;
            }
            expect(caught.name).toBe("AbortError");
            // The shared refresh settles in the background. The in-memory
            // credentials must carry the refreshed token even though the
            // waiting caller's assignment was skipped by the abort; a later
            // request must not reuse the stale token and trigger a second 401
            // refresh for a token we already hold.
            releaseToken(); // assigned once the fetch mock was called (asserted above)
            // The constructor does not load credentials: ensureAuthenticated loads them from the
            // mocked file while the first request runs, so the handler's in-memory credentials must
            // hold the refreshed token even though this caller's assignment was skipped by the abort.
            await vi.waitFor(() => expect(handler["credentials"]?.access_token).toBe("new-access-token"));
            expect(mockCreate).toHaveBeenCalledTimes(1); // the retried request was never sent
        });
        it("normalizes an abort error from the 401 retry", async () => {
            vi.stubGlobal("fetch", vi.fn().mockResolvedValue(tokenResponse()));
            const external = new AbortController();
            mockCreate.mockRejectedValueOnce(unauthorizedError()).mockImplementationOnce(() => {
                external.abort(); // Stop pressed while the retried request is in flight
                return Promise.reject(sdkAbortError());
            });
            let caught;
            try {
                await handler.completePrompt("hi", { abortSignal: external.signal });
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            expect(caught.name).toBe("AbortError");
            expect(caught.message).toBe("The Qwen Code request was aborted");
            expect(mockCreate).toHaveBeenCalledTimes(2); // first attempt 401, then the aborted retry
        });
        it("rethrows a non-abort error from the 401 retry unchanged", async () => {
            vi.stubGlobal("fetch", vi.fn().mockResolvedValue(tokenResponse()));
            const apiError = new Error("boom");
            mockCreate.mockRejectedValueOnce(unauthorizedError()).mockRejectedValueOnce(apiError);
            let caught;
            try {
                await handler.completePrompt("hi", { abortSignal: new AbortController().signal });
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBe(apiError);
            expect(mockCreate).toHaveBeenCalledTimes(2);
        });
    });
    describe("credential load sharing", () => {
        it("reuses the in-flight credential load when a cancelled request is followed by a retry", async () => {
            // The credential read hangs until released: the first request's Stop
            // cuts only its wait, the load keeps running, and a second request
            // that starts while the load is still in flight must reuse it
            // instead of issuing a fresh credential read.
            const creds = {
                access_token: "test-access-token",
                refresh_token: "test-refresh-token",
                token_type: "Bearer",
                expiry_date: Date.now() + 3600000,
                resource_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
            };
            let releaseLoad;
            vi.mocked(fs.readFile).mockImplementation(() => new Promise((resolve) => {
                releaseLoad = resolve;
            }));
            // Release the hung read even when an assertion fails, so a failing
            // run cannot leak the pending load (and the queued create mock)
            // into later tests.
            try {
                const first = new AbortController();
                const firstRun = collectStream(handler.createMessage("test prompt", [], { taskId: "t1", abortSignal: first.signal })).catch((error) => error);
                await vi.waitFor(() => expect(fs.readFile).toHaveBeenCalledTimes(1));
                first.abort(); // Stop lands while the credential load is in flight
                const firstError = await firstRun;
                expect(firstError.name).toBe("AbortError");
                // A second request starting while the first load still runs reuses it.
                mockCreate.mockResolvedValueOnce(asyncStreamFrom([{ choices: [{ delta: { content: "ok" } }] }]));
                const secondRun = collectStream(handler.createMessage("test prompt", [], { taskId: "t2" })).catch((error) => error);
                await Promise.resolve(); // let the second request enter the shared wait
                expect(fs.readFile).toHaveBeenCalledTimes(1); // no duplicate credential read
                releaseLoad(JSON.stringify(creds)); // the shared load finishes for both waiters
                const chunks = await secondRun;
                expect(chunks).toContainEqual({ type: "text", text: "ok" });
                expect(fs.readFile).toHaveBeenCalledTimes(1);
                // The settled load is cleared so later failures can start a fresh read.
                expect(handler["credentialLoad"]).toBeNull();
            }
            finally {
                releaseLoad?.(JSON.stringify(creds));
            }
        });
        it("clears the shared credential load after a failure so the next request retries the load", async () => {
            vi.mocked(fs.readFile).mockRejectedValueOnce(new Error("read failed"));
            let caught;
            try {
                await handler.completePrompt("hi");
            }
            catch (error) {
                caught = error;
            }
            expect(caught.message).toMatch(/Failed to load Qwen OAuth credentials/);
            expect(handler["credentialLoad"]).toBeNull();
            // The settled (failed) load must be cleared: the next request starts
            // a fresh read rather than reusing the rejected promise.
            mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "ok" } }] });
            expect(await handler.completePrompt("hi")).toBe("ok");
            expect(fs.readFile).toHaveBeenCalledTimes(2);
        });
    });
    describe("createMessage", () => {
        it("passes a request-local signal and bridges the external abort", async () => {
            const external = new AbortController();
            const addSpy = vi.spyOn(external.signal, "addEventListener");
            const removeSpy = vi.spyOn(external.signal, "removeEventListener");
            mockCreate.mockResolvedValueOnce(asyncStreamFrom([{ choices: [{ delta: { content: "x" } }] }]));
            const stream = handler.createMessage("test prompt", [], { taskId: "t1", abortSignal: external.signal });
            const first = await stream.next();
            expect(first.value?.type).toBe("text");
            const opts = mockCreate.mock.calls[0][1];
            expect(opts?.signal).toBeInstanceOf(AbortSignal);
            expect(opts.signal).not.toBe(external.signal); // request-local, not the external signal
            const listener = addSpy.mock.calls.find(([type]) => type === "abort")?.[1];
            expect(typeof listener).toBe("function");
            external.abort();
            expect(opts.signal.aborted).toBe(true); // the external abort is bridged to the SDK signal
            // Draining after the stop settles with the abort contract: the SDK's own
            // iterator swallows the abort, so the generator has to report it.
            let caught;
            try {
                await stream.next();
            }
            catch (error) {
                caught = error;
            }
            expect(caught.name).toBe("AbortError");
            expect(caught.message).toBe("The Qwen Code request was aborted");
            // The exact registered listener must be removed - removing a
            // different function would leak the bridge on the shared Task signal.
            expect(removeSpy).toHaveBeenCalledWith("abort", listener);
        });
        it("fast-fails with the abort contract error for a pre-aborted signal", async () => {
            const external = new AbortController();
            external.abort();
            const stream = handler.createMessage("test prompt", [], { taskId: "t1", abortSignal: external.signal });
            let caught;
            try {
                await stream.next();
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            expect(caught.name).toBe("AbortError");
            expect(caught.message).toBe("This operation was aborted");
            expect(mockCreate).not.toHaveBeenCalled();
        });
        it("settles with the abort contract when the signal aborts while the credential load is pending", async () => {
            // The cached credential load never settles, so without the race the
            // generator would wait for fs.readFile forever after a Stop.
            vi.mocked(fs.readFile).mockImplementation(() => new Promise(() => { }));
            const external = new AbortController();
            const stream = handler.createMessage("test prompt", [], { taskId: "t1", abortSignal: external.signal });
            const pending = stream.next();
            // The pending credential load is observable: the generator reached it once readFile runs.
            await vi.waitFor(() => expect(vi.mocked(fs.readFile)).toHaveBeenCalled());
            external.abort();
            let caught;
            try {
                await pending;
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            expect(caught.name).toBe("AbortError");
            expect(caught.message).toBe("The Qwen Code request was aborted");
            expect(mockCreate).not.toHaveBeenCalled();
        });
        it("settles with the abort contract when the signal aborts while the token refresh is pending, and the shared refresh still completes", async () => {
            // Expired cached credentials force a refresh; its fetch stays
            // pending until the Stop lands, then settles in the background —
            // the request-local abort must cut only the wait, not the shared
            // refresh that other requests dedupe against.
            const expiredCredentials = {
                access_token: "expired-access-token",
                refresh_token: "test-refresh-token",
                token_type: "Bearer",
                expiry_date: Date.now() - 1000, // expired
                resource_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
            };
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(expiredCredentials));
            let resolveFetch;
            const fetchMock = vi.fn().mockImplementation(() => new Promise((resolve) => {
                resolveFetch = resolve;
            }));
            vi.stubGlobal("fetch", fetchMock);
            const external = new AbortController();
            const stream = handler.createMessage("test prompt", [], { taskId: "t1", abortSignal: external.signal });
            const pending = stream.next();
            // The pending refresh is observable: the generator reached it once the fetch starts.
            await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
            external.abort();
            let caught;
            try {
                await pending;
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            expect(caught.name).toBe("AbortError");
            expect(caught.message).toBe("The Qwen Code request was aborted");
            expect(mockCreate).not.toHaveBeenCalled();
            // The shared refresh keeps running: once its fetch settles, the new
            // credentials are persisted even though this request gave up.
            resolveFetch(tokenResponse());
            // The shared refresh keeps running: wait for it to persist the new credentials.
            await vi.waitFor(() => expect(fs.writeFile).toHaveBeenCalled());
        });
        it("streams content, strips repeated prefixes and splits think tags", async () => {
            mockCreate.mockResolvedValueOnce(asyncStreamFrom([
                { choices: [{ delta: { content: "Hello" } }] },
                // A full duplicate chunk strips to empty content and must
                // emit no chunk (it exercises the empty newText guard).
                { choices: [{ delta: { content: "Hello" } }] },
                { choices: [{ delta: { content: "Hello world" } }] },
                { choices: [{ delta: { content: "bye" } }] },
                { choices: [{ delta: { content: "a<think>b</think>c" } }] },
                { choices: [{ delta: { content: "only<think>tag" } }] },
            ]));
            const chunks = await collectStream(handler.createMessage("test prompt", []));
            expect(chunks).toEqual([
                { type: "text", text: "Hello" },
                { type: "text", text: " world" },
                { type: "text", text: "bye" },
                { type: "text", text: "a" },
                { type: "reasoning", text: "b" },
                { type: "text", text: "c" },
                { type: "text", text: "only" },
                { type: "reasoning", text: "tag" },
            ]);
        });
        it("yields no chunks for empty thinking tags", async () => {
            mockCreate.mockResolvedValueOnce(asyncStreamFrom([{ choices: [{ delta: { content: "<think></think>" } }] }]));
            const chunks = await collectStream(handler.createMessage("test prompt", []));
            expect(chunks).toEqual([]);
        });
        it("emits reasoning from reasoning_content and tolerates malformed deltas", async () => {
            mockCreate.mockResolvedValueOnce(asyncStreamFrom([
                { choices: [{ delta: { reasoning_content: "thinking" } }] },
                { choices: [{}] }, // no delta at all
                { choices: [] }, // empty choices
                { choices: [{ delta: { content: "" } }] }, // empty content
            ]));
            const chunks = await collectStream(handler.createMessage("test prompt", []));
            expect(chunks).toEqual([{ type: "reasoning", text: "thinking" }]);
        });
        it("emits content equal to the Stryker sentinel as-is", async () => {
            // fullContent must start empty: a first chunk that happens to begin
            // with the sentinel string must not be treated as a repeated prefix.
            mockCreate.mockResolvedValueOnce(asyncStreamFrom([{ choices: [{ delta: { content: "Stryker was here!done" } }] }]));
            const chunks = await collectStream(handler.createMessage("test prompt", []));
            expect(chunks).toEqual([{ type: "text", text: "Stryker was here!done" }]);
        });
        it("builds the streaming request with strict defaults when no metadata is provided", async () => {
            mockCreate.mockResolvedValueOnce(asyncStreamFrom([{ choices: [{ delta: { content: "hello" } }] }]));
            const chunks = await collectStream(handler.createMessage("test prompt", []));
            expect(chunks).toContainEqual({ type: "text", text: "hello" });
            expect(mockCreate.mock.calls[0][0]).toEqual(expect.objectContaining({
                model: "qwen3-coder-plus",
                temperature: 0,
                stream: true,
                stream_options: { include_usage: true },
                parallel_tool_calls: true,
                messages: [{ role: "system", content: "test prompt" }],
            }));
        });
        it("emits tool_call_partial chunks and tool_call_end on finish_reason", async () => {
            mockCreate.mockResolvedValueOnce(asyncStreamFrom([
                {
                    choices: [
                        {
                            delta: {
                                tool_calls: [
                                    { index: 0, id: "call_1", function: { name: "tool_x", arguments: '{"a":1}' } },
                                ],
                            },
                        },
                    ],
                },
                { choices: [{ delta: { tool_calls: [{ index: 1, id: "call_2" }] } }] },
                { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
            ]));
            const stream = handler.createMessage("test prompt", []);
            // Collect the provider stream; the provider itself emits the
            // tool_call_end events for the tool calls seen in the partial
            // chunks once the finish chunk arrives.
            const chunks = [];
            for await (const chunk of stream) {
                chunks.push(chunk);
            }
            expect(chunks).toEqual([
                { type: "tool_call_partial", index: 0, id: "call_1", name: "tool_x", arguments: '{"a":1}' },
                { type: "tool_call_partial", index: 1, id: "call_2", name: undefined, arguments: undefined },
                { type: "tool_call_end", id: "call_1" },
                { type: "tool_call_end", id: "call_2" },
            ]);
        });
        it("emits a usage chunk from the stream usage field", async () => {
            mockCreate.mockResolvedValueOnce(asyncStreamFrom([
                { choices: [{ delta: {} }], usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 } },
            ]));
            const chunks = await collectStream(handler.createMessage("test prompt", []));
            expect(chunks).toEqual([{ type: "usage", inputTokens: 42, outputTokens: 7 }]);
        });
        it("normalizes an abort error thrown mid-stream", async () => {
            const external = new AbortController();
            // Simulate the OpenAI SDK stream: yield once, then reject with its
            // abort error once the request-local signal is aborted.
            mockCreate.mockImplementationOnce((_params, opts) => {
                return (async function* () {
                    yield { choices: [{ delta: { content: "partial" } }] };
                    await waitForSignalAbort(opts?.signal);
                    throw sdkAbortError();
                })();
            });
            const stream = handler.createMessage("test prompt", [], { taskId: "t1", abortSignal: external.signal });
            let caught;
            try {
                for await (const chunk of stream) {
                    if (chunk.type === "text") {
                        external.abort();
                    }
                }
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            expect(caught.name).toBe("AbortError");
            expect(caught.message).toBe("The Qwen Code request was aborted");
        });
        it("settles with the abort contract when the SDK stream stops quietly after an abort", async () => {
            const external = new AbortController();
            // openai/core/streaming.js turns an aborted controller into a quiet end of the
            // iteration (isAbortError -> return), so the stream loop cannot rely on a thrown
            // error: the generator has to notice the abort itself.
            mockCreate.mockImplementationOnce((_params, opts) => {
                return (async function* () {
                    yield { choices: [{ delta: { content: "partial" } }] };
                    await waitForSignalAbort(opts?.signal);
                    // No throw: this is exactly how the SDK iterator ends when its controller aborts.
                })();
            });
            const stream = handler.createMessage("test prompt", [], { taskId: "t1", abortSignal: external.signal });
            const chunkTypes = [];
            let caught;
            try {
                for await (const chunk of stream) {
                    chunkTypes.push(chunk.type);
                    if (chunk.type === "text") {
                        external.abort();
                    }
                }
            }
            catch (error) {
                caught = error;
            }
            expect(chunkTypes).toEqual(["text"]); // the stop cut the stream before any usage chunk
            expect(caught).toBeInstanceOf(Error);
            expect(caught.name).toBe("AbortError");
            expect(caught.message).toBe("The Qwen Code request was aborted");
        });
        it("rethrows a non-abort stream error unchanged", async () => {
            const apiError = new Error("stream exploded");
            mockCreate.mockImplementationOnce(() => {
                return (async function* () {
                    yield { choices: [{ delta: { content: "partial" } }] };
                    throw apiError;
                })();
            });
            let caught;
            try {
                await collectStream(handler.createMessage("test prompt", []));
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBe(apiError);
        });
        it("aborts the request-local signal when the consumer stops early", async () => {
            mockCreate.mockImplementationOnce((_params, opts) => {
                return (async function* () {
                    yield { choices: [{ delta: { content: "x" } }] };
                    await waitForSignalAbort(opts?.signal); // stay open until the SDK signal aborts
                })();
            });
            const stream = handler.createMessage("test prompt", []);
            const first = await stream.next();
            expect(first.value?.type).toBe("text");
            const opts = mockCreate.mock.calls[0][1];
            await stream.return(undefined); // consumer stops early; finally must cancel the request
            expect(opts?.signal.aborted).toBe(true);
        });
        it("keeps a concurrent request's SDK signal live when the other request is aborted", async () => {
            const externalA = new AbortController();
            const externalB = new AbortController();
            const signals = [];
            const recordSignal = (opts) => {
                if (opts?.signal) {
                    signals.push(opts.signal);
                }
            };
            mockCreate.mockImplementationOnce((_params, opts) => {
                recordSignal(opts);
                return asyncStreamFrom([{ choices: [{ delta: { content: "a" } }] }]);
            });
            mockCreate.mockImplementationOnce((_params, opts) => {
                recordSignal(opts);
                return asyncStreamFrom([{ choices: [{ delta: { content: "b" } }] }]);
            });
            const streamA = handler.createMessage("prompt a", [], { taskId: "t-a", abortSignal: externalA.signal });
            const streamB = handler.createMessage("prompt b", [], { taskId: "t-b", abortSignal: externalB.signal });
            expect((await streamA.next()).value?.type).toBe("text");
            expect((await streamB.next()).value?.type).toBe("text");
            expect(signals.length).toBe(2);
            expect(signals[0]).not.toBe(signals[1]); // one handler, two requests: no shared controller
            externalA.abort(); // Stop one request while the other is still in flight
            expect(signals[0].aborted).toBe(true);
            expect(signals[1].aborted).toBe(false); // the concurrent request keeps running
            let caught;
            try {
                await collectStream(streamA);
            }
            catch (error) {
                caught = error;
            }
            expect(caught.name).toBe("AbortError");
            await collectStream(streamB);
            expect(signals[1].aborted).toBe(true); // B's own completion cancels its request
        });
        it("removes the external abort listener when the stream completes", async () => {
            const external = new AbortController();
            const addSpy = vi.spyOn(external.signal, "addEventListener");
            const removeSpy = vi.spyOn(external.signal, "removeEventListener");
            mockCreate.mockResolvedValueOnce(asyncStreamFrom([{ choices: [{ delta: { content: "ok" } }] }]));
            await collectStream(handler.createMessage("test prompt", [], { taskId: "t1", abortSignal: external.signal }));
            const listener = addSpy.mock.calls.find(([type]) => type === "abort")?.[1];
            expect(typeof listener).toBe("function");
            expect(removeSpy).toHaveBeenCalledWith("abort", listener);
        });
    });
    describe("completePrompt", () => {
        it("reports an elapsed timeout as TimeoutError while the caller signal stays live", async () => {
            mockCreate.mockImplementationOnce((_params, opts) => {
                return new Promise((_resolve, reject) => {
                    const signal = opts?.signal;
                    if (!signal) {
                        reject(new Error("SDK create was called without a signal"));
                        return;
                    }
                    signal.addEventListener("abort", () => reject(Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" })), { once: true });
                });
            });
            const caller = new AbortController();
            let caught;
            try {
                await handler.completePrompt("hi", { abortSignal: caller.signal, timeoutMs: 20 });
            }
            catch (error) {
                caught = error;
            }
            // The merged signal fired its own timeout while the caller's signal
            // stayed live: that is a deadline, not a user stop.
            expect(caller.signal.aborted).toBe(false);
            expect(caught).toBeInstanceOf(Error);
            expect(caught.name).toBe("TimeoutError");
            expect(caught.message).toBe("The Qwen Code completion request timed out");
        });
        it("passes the merged signal through and nothing without options", async () => {
            mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "qwen ok" } }] });
            expect(await handler.completePrompt("hi")).toBe("qwen ok");
            expect(mockCreate.mock.calls[0][1]).toBeUndefined(); // no signal, no timeout: nothing reaches the SDK
            const external = new AbortController();
            mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "qwen ok" } }] });
            expect(await handler.completePrompt("hi", { abortSignal: external.signal })).toBe("qwen ok");
            // no timeout: the merged signal is the external signal itself
            expect(mockCreate.mock.calls[1][1]?.signal).toBe(external.signal);
        });
        it("fast-fails with the abort contract error for a pre-aborted signal", async () => {
            const external = new AbortController();
            external.abort();
            let caught;
            try {
                await handler.completePrompt("hi", { abortSignal: external.signal });
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            expect(caught.name).toBe("AbortError");
            expect(caught.message).toBe("This operation was aborted");
            expect(mockCreate).not.toHaveBeenCalled();
            expect(fs.readFile).not.toHaveBeenCalled(); // no work starts after a pre-aborted signal
        });
        it("settles with the abort contract when the signal aborts while the credential load is pending", async () => {
            // The cached credential load never settles, so without the race the
            // call would wait for fs.readFile forever after a Stop.
            vi.mocked(fs.readFile).mockImplementation(() => new Promise(() => { }));
            const external = new AbortController();
            const pending = handler.completePrompt("hi", { abortSignal: external.signal });
            // The pending credential load is observable: the call reached it once readFile runs.
            await vi.waitFor(() => expect(vi.mocked(fs.readFile)).toHaveBeenCalled());
            external.abort();
            let caught;
            try {
                await pending;
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            expect(caught.name).toBe("AbortError");
            expect(caught.message).toBe("The Qwen Code request was aborted");
            expect(mockCreate).not.toHaveBeenCalled();
        });
        it("settles with the abort contract when the signal aborts while the token refresh is pending, and the shared refresh still completes", async () => {
            // Expired cached credentials force a refresh; its fetch stays
            // pending until the Stop lands, then settles in the background —
            // the abort must cut only the wait, not the shared refresh that
            // other requests dedupe against.
            const expiredCredentials = {
                access_token: "expired-access-token",
                refresh_token: "test-refresh-token",
                token_type: "Bearer",
                expiry_date: Date.now() - 1000, // expired
                resource_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
            };
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(expiredCredentials));
            let resolveFetch;
            const fetchMock = vi.fn().mockImplementation(() => new Promise((resolve) => {
                resolveFetch = resolve;
            }));
            vi.stubGlobal("fetch", fetchMock);
            const external = new AbortController();
            const pending = handler.completePrompt("hi", { abortSignal: external.signal });
            // The pending refresh is observable: the call reached it once the fetch starts.
            await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
            external.abort();
            let caught;
            try {
                await pending;
            }
            catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            expect(caught.name).toBe("AbortError");
            expect(caught.message).toBe("The Qwen Code request was aborted");
            expect(mockCreate).not.toHaveBeenCalled();
            // The shared refresh keeps running: once its fetch settles, the new
            // credentials are persisted even though this request gave up.
            resolveFetch(tokenResponse());
            // The shared refresh keeps running: wait for it to persist the new credentials.
            await vi.waitFor(() => expect(fs.writeFile).toHaveBeenCalled());
        });
    });
});
//# sourceMappingURL=qwen-code.spec.js.map