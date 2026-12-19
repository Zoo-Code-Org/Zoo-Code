// Mocks must come first, before imports
vi.mock("vscode", () => {
    class MockLanguageModelTextPart {
        value;
        type = "text";
        constructor(value) {
            this.value = value;
        }
    }
    class MockLanguageModelToolCallPart {
        callId;
        name;
        input;
        type = "tool_call";
        constructor(callId, name, input) {
            this.callId = callId;
            this.name = name;
            this.input = input;
        }
    }
    class MockLanguageModelToolResultPart {
        callId;
        content;
        type = "tool_result";
        constructor(callId, content) {
            this.callId = callId;
            this.content = content;
        }
    }
    // A real class (not a plain object): internalCountTokens() and
    // extractTextCountFromMessage() branch on `instanceof` against the message
    // type, and a plain-object constructor throws "Right-hand side of
    // 'instanceof' is not callable". The static factories stay vi.fn() spies so
    // tests can assert on the exact content handed to the host (surrogate
    // sanitization, message shape) while still yielding real instances.
    class MockLanguageModelChatMessage {
        role;
        content;
        constructor(role, content) {
            this.role = role;
            this.content = content;
        }
        static Assistant = vi.fn((content) => new MockLanguageModelChatMessage("assistant", Array.isArray(content) ? content : [new MockLanguageModelTextPart(content)]));
        static User = vi.fn((content) => new MockLanguageModelChatMessage("user", Array.isArray(content) ? content : [new MockLanguageModelTextPart(content)]));
    }
    return {
        workspace: {
            getConfiguration: vi.fn(() => ({
                get: vi.fn((_key, defaultValue) => defaultValue),
            })),
            onDidChangeConfiguration: vi.fn((_callback) => ({
                dispose: vi.fn(),
            })),
        },
        CancellationTokenSource: vi.fn(function () {
            // Faithful to the real API: cancel() marks the token as requested so
            // consumers that read isCancellationRequested observe the cancellation.
            const token = {
                isCancellationRequested: false,
                onCancellationRequested: vi.fn(),
            };
            return {
                token,
                cancel: vi.fn(() => {
                    token.isCancellationRequested = true;
                }),
                dispose: vi.fn(),
            };
        }),
        CancellationError: class CancellationError extends Error {
            constructor() {
                super("Operation cancelled");
                this.name = "CancellationError";
            }
        },
        LanguageModelChatMessage: MockLanguageModelChatMessage,
        LanguageModelTextPart: MockLanguageModelTextPart,
        LanguageModelToolCallPart: MockLanguageModelToolCallPart,
        LanguageModelToolResultPart: MockLanguageModelToolResultPart,
        LanguageModelDataPart: class {
            data;
            mimeType;
            constructor(data, mimeType) {
                this.data = data;
                this.mimeType = mimeType;
            }
            static image(data, mimeType) {
                return new this(data, mimeType);
            }
        },
        lm: {
            selectChatModels: vi.fn(),
        },
        authentication: {
            getSession: vi.fn(),
        },
        extensions: {
            getExtension: vi.fn(),
        },
        commands: {
            getCommands: vi.fn(),
            executeCommand: vi.fn(),
        },
    };
});
import * as vscode from "vscode";
import { VsCodeLmHandler, getVsCodeLmModels, extractLeakedToolCalls, trailingPartialToolMarkerLength, middleOutTruncate, estimateMessagesChars, truncateToolResultsToFitWindow, } from "../vscode-lm";
import { checkContextWindowExceededError } from "../../../core/context/context-management/context-error-handling";
import { openAiModelInfoSaneDefaults, vscodeLlmDefaultModelId, vscodeLlmModels } from "@roo-code/types";
import { makeCreateMessageMetadata } from "../../../test-utils/api";
import { normalizeToolSchema } from "../../../utils/json-schema";
import { getMcpServerTools } from "../../../core/prompts/tools/native-tools/mcp_server";
import { clearAllMocks } from "../../../test-utils/reset";
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
const mockLanguageModelChat = {
    id: "test-model",
    name: "Test Model",
    vendor: "test-vendor",
    family: "test-family",
    version: "1.0",
    maxInputTokens: 4096,
    sendRequest: vi.fn(),
    // Default to a valid numeric count so the createMessage input-token counting
    // (which now reaches the host mock) does not log a non-numeric warning.
    countTokens: vi.fn(async () => 0),
};
/**
 * Returns the instance created by the n-th `new vscode.CancellationTokenSource()`
 * call recorded by the module mock, for asserting on the cancellation-token lifecycle.
 */
function tokenSourceInstance(index = 0) {
    const result = vscode.CancellationTokenSource.mock.results[index];
    if (result?.type !== "return") {
        return undefined;
    }
    return result.value;
}
describe("VsCodeLmHandler", () => {
    let handler;
    const defaultOptions = {
        vsCodeLmModelSelector: {
            vendor: "test-vendor",
            family: "test-family",
        },
    };
    beforeEach(() => {
        clearAllMocks();
        // Set up a default successful mock for selectChatModels before creating the handler
        const mockModels = [{ ...mockLanguageModelChat }];
        vscode.lm.selectChatModels.mockResolvedValue(mockModels);
        handler = new VsCodeLmHandler(defaultOptions);
    });
    afterEach(() => {
        handler.dispose();
    });
    describe("image input", () => {
        const image = {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "iVBORw==" },
        };
        const capabilityCases = [
            { capabilities: { supportsImageToText: true }, expected: true },
            { capabilities: { supportsImageToText: false, imageInput: true }, expected: false },
            { capabilities: { imageInput: true }, expected: true },
            { capabilities: { imageInput: false }, expected: false },
            { capabilities: {}, expected: undefined },
            { capabilities: undefined, expected: undefined },
        ];
        it.each(capabilityCases)("uses host capabilities $capabilities for model info and listing", async ({ capabilities, expected }) => {
            await handler.initializeClient();
            const client = { ...mockLanguageModelChat, family: vscodeLlmDefaultModelId, capabilities };
            handler["client"] = client;
            vi.mocked(vscode.lm.selectChatModels).mockResolvedValue([client]);
            expect(handler.getModel().info.supportsImages).toBe(expected);
            expect((await getVsCodeLmModels())[0].modelInfo.supportsImages).toBe(expected);
        });
        it.each(["grok-4.7", "gpt-6.1-sol", "claude-fable-5"].flatMap((family) => [true, false, undefined].map((supportsImages) => ({ family, supportsImages }))))("uses the host's image capability $supportsImages for $family", async ({ family, supportsImages }) => {
            await handler.initializeClient();
            const client = {
                ...mockLanguageModelChat,
                family,
                capabilities: { supportsImageToText: supportsImages },
            };
            handler["client"] = client;
            vi.mocked(vscode.lm.selectChatModels).mockResolvedValue([client]);
            expect(handler.getModel().info.supportsImages).toBe(supportsImages);
            expect((await getVsCodeLmModels())[0].modelInfo.supportsImages).toBe(supportsImages);
        });
        it.each(["message", "tool_result"].flatMap((path) => [true, false, undefined].map((supportsImages) => ({ path, supportsImages }))))("forwards image bytes in the $path path only when supported ($supportsImages)", async ({ path, supportsImages }) => {
            await handler.initializeClient();
            const sendRequest = vi.fn().mockResolvedValue({
                stream: asyncStreamFrom([new vscode.LanguageModelTextPart("done")]),
                text: asyncStreamFrom(["done"]),
            });
            const countTokens = vi.fn().mockResolvedValue(37);
            handler["client"] = {
                ...mockLanguageModelChat,
                ...{ capabilities: { supportsImageToText: supportsImages } },
                sendRequest,
                countTokens,
            };
            const messages = path === "message"
                ? [{ role: "user", content: [{ type: "text", text: "look" }, image] }]
                : [
                    {
                        role: "assistant",
                        content: [{ type: "tool_use", id: "image-tool", name: "read_file", input: {} }],
                    },
                    {
                        role: "user",
                        content: [
                            {
                                type: "tool_result",
                                tool_use_id: "image-tool",
                                content: [{ type: "text", text: "look" }, image],
                            },
                        ],
                    },
                ];
            const chunks = await collectStream(handler.createMessage("system", messages));
            const sent = sendRequest.mock.calls[0][0];
            expect(chunks).toContainEqual({ type: "usage", inputTokens: sent.length * 37, outputTokens: 37 });
            const counted = countTokens.mock.calls.map(([content]) => content);
            if (supportsImages) {
                expect(counted).toEqual(expect.arrayContaining(sent));
            }
            else {
                expect(counted.every((content) => typeof content === "string")).toBe(true);
            }
            const content = sent[sent.length - 1].content;
            const parts = path === "tool_result" && content[0] instanceof vscode.LanguageModelToolResultPart
                ? content[0].content
                : content;
            expect(parts[0]).toMatchObject({ value: "look" });
            if (supportsImages) {
                expect(parts[1]).toMatchObject({
                    mimeType: "image/png",
                    data: Buffer.from("iVBORw==", "base64"),
                });
            }
            else {
                expect(parts[1]).toBeInstanceOf(vscode.LanguageModelTextPart);
                expect(parts[1]).toMatchObject({ value: expect.stringContaining("not supported") });
            }
        });
        it.each(["message", "tool_result"])("counts native image bytes in %s content", async (path) => {
            await handler.initializeClient();
            const countTokens = vi.fn().mockResolvedValue(321);
            handler["client"] = {
                ...mockLanguageModelChat,
                ...{ capabilities: { imageInput: true } },
                countTokens,
            };
            const content = path === "message" ? [image] : [{ type: "tool_result", tool_use_id: "image-tool", content: [image] }];
            await expect(handler.countTokens(content)).resolves.toBe(321);
            const counted = countTokens.mock.calls[0][0];
            expect(counted).not.toEqual(expect.any(String));
            if (typeof counted === "string")
                throw new Error("Expected an intact chat message");
            const part = counted.content[0];
            const imagePart = part instanceof vscode.LanguageModelToolResultPart ? part.content[0] : part;
            expect(imagePart).toMatchObject({ mimeType: "image/png", data: Buffer.from("iVBORw==", "base64") });
        });
        const imageCapable = { imageInput: true };
        it.each([
            { capabilities: imageCapable, liveWindow: 100, curatedWindow: 200, inputTokens: 100, accepted: true },
            { capabilities: imageCapable, liveWindow: 100, curatedWindow: 200, inputTokens: 101, accepted: false },
            { capabilities: imageCapable, liveWindow: 200, curatedWindow: 100, inputTokens: 100, accepted: true },
            { capabilities: imageCapable, liveWindow: 200, curatedWindow: 100, inputTokens: 101, accepted: false },
            { capabilities: {}, liveWindow: 100, curatedWindow: 200, inputTokens: 101, accepted: true },
            {
                capabilities: { supportsImageToText: false },
                liveWindow: 200,
                curatedWindow: 100,
                inputTokens: 101,
                accepted: true,
            },
        ])("checks measured input against both windows only for image models: %j", async (fixture) => {
            await handler.initializeClient();
            const userRole = vscode.LanguageModelChatMessage.User("").role;
            const sendRequest = vi.fn().mockResolvedValue({
                stream: asyncStreamFrom([new vscode.LanguageModelTextPart("done")]),
                text: asyncStreamFrom(["done"]),
            });
            handler["client"] = {
                ...mockLanguageModelChat,
                ...{ capabilities: fixture.capabilities },
                maxInputTokens: fixture.liveWindow,
                sendRequest,
                // Image models count whole messages; text-only models count extracted strings.
                countTokens: vi.fn().mockImplementation(async (content) => {
                    if (typeof content === "string") {
                        return fixture.capabilities === imageCapable ? 0 : fixture.inputTokens;
                    }
                    return content.role === userRole ? fixture.inputTokens : 0;
                }),
            };
            const windowSpy = vi.spyOn(handler, "getCondenseContextWindow").mockReturnValue(fixture.curatedWindow);
            try {
                const request = collectStream(handler.createMessage("system", [{ role: "user", content: [image] }]));
                if (fixture.capabilities !== imageCapable) {
                    await expect(request).resolves.toContainEqual({ type: "text", text: "done" });
                    expect(sendRequest).toHaveBeenCalledTimes(1);
                }
                else if (fixture.accepted) {
                    await expect(request).resolves.toContainEqual({
                        type: "usage",
                        inputTokens: fixture.inputTokens,
                        outputTokens: 0,
                    });
                    expect(sendRequest).toHaveBeenCalledTimes(1);
                }
                else {
                    await expect(request).rejects.toSatisfy(checkContextWindowExceededError);
                    expect(sendRequest).not.toHaveBeenCalled();
                }
            }
            finally {
                windowSpy.mockRestore();
            }
        });
        it("does not advertise image input before a model has been selected", async () => {
            await handler.initializeClient();
            handler["client"] = null;
            expect(handler.getModel().info.supportsImages).toBeUndefined();
        });
        it("disables image support on hosts without image parts, even when the model reports support", async () => {
            await handler.initializeClient();
            handler["client"] = { ...mockLanguageModelChat, ...{ capabilities: { imageInput: true } } };
            const dataPart = Reflect.get(vscode, "LanguageModelDataPart");
            const original = dataPart.image;
            try {
                dataPart.image = undefined;
                expect(handler.getModel().info.supportsImages).toBe(false);
            }
            finally {
                dataPart.image = original;
            }
        });
    });
    describe("constructor", () => {
        it("should initialize with provided options", () => {
            expect(handler).toBeDefined();
            expect(vscode.workspace.onDidChangeConfiguration).toHaveBeenCalled();
        });
        it("should handle configuration changes", () => {
            const callback = vscode.workspace.onDidChangeConfiguration.mock.calls[0][0];
            callback({ affectsConfiguration: () => true });
            // Should reset client when config changes
            expect(handler["client"]).toBeNull();
        });
        it("should call initializeClient during construction", () => {
            // Constructor calls initializeClient() without await, so it starts async initialization.
            // Verify the handler is created and initializeClient was triggered.
            expect(handler).toBeDefined();
            // The constructor triggers initializeClient which calls selectChatModels
            expect(vscode.lm.selectChatModels).toHaveBeenCalled();
        });
        describe("when the initial model lookup fails", () => {
            let deferred;
            beforeEach(() => {
                vi.spyOn(console, "error").mockImplementation(() => { });
                vi.spyOn(console, "debug").mockImplementation(() => { });
                vscode.lm.selectChatModels.mockRejectedValueOnce(new Error("models not ready"));
                deferred = new VsCodeLmHandler(defaultOptions);
            });
            afterEach(() => {
                deferred.dispose();
                vi.restoreAllMocks();
            });
            it("does not throw from the constructor and logs that setup is deferred", async () => {
                expect(deferred["client"]).toBeNull();
                await vi.waitFor(() => expect(console.debug).toHaveBeenCalledWith("Zoo Code <Language Model API>: Initial client setup failed; retrying on first use:", expect.objectContaining({ message: expect.stringContaining("models not ready") })));
                expect(deferred["client"]).toBeNull();
            });
            it("creates the client on first use once the lookup succeeds", async () => {
                await vi.waitFor(() => expect(console.debug).toHaveBeenCalled());
                vscode.lm.selectChatModels.mockResolvedValue([{ ...mockLanguageModelChat }]);
                await expect(deferred["getClient"]()).resolves.toMatchObject({ id: mockLanguageModelChat.id });
                expect(deferred["client"]).not.toBeNull();
            });
        });
    });
    describe("createClient", () => {
        it("should create client with selector", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValueOnce([mockModel]);
            const client = await handler["createClient"]({
                vendor: "test-vendor",
                family: "test-family",
            });
            expect(client).toBeDefined();
            expect(client.id).toBe("test-model");
            expect(vscode.lm.selectChatModels).toHaveBeenCalledWith({
                vendor: "test-vendor",
                family: "test-family",
            });
        });
        it("should return default client when no models available", async () => {
            ;
            vscode.lm.selectChatModels.mockResolvedValueOnce([]);
            const client = await handler["createClient"]({});
            expect(client).toBeDefined();
            expect(client.id).toBe("default-lm");
            expect(client.vendor).toBe("vscode");
        });
        it("gives the placeholder client a working stream, text and token counter", async () => {
            ;
            vscode.lm.selectChatModels.mockResolvedValueOnce([]);
            const client = await handler["createClient"]({});
            const response = await client.sendRequest([], {}, new vscode.CancellationTokenSource().token);
            const streamed = [];
            for await (const part of response.stream)
                streamed.push(part);
            const text = [];
            for await (const chunk of response.text)
                text.push(chunk);
            expect(streamed).toHaveLength(1);
            expect(streamed[0]).toBeInstanceOf(vscode.LanguageModelTextPart);
            expect(text.join("")).toContain("functionality is limited");
            await expect(client.countTokens("anything")).resolves.toBe(0);
        });
        it("counts nothing for input that is neither text nor a chat message", async () => {
            handler["client"] = mockLanguageModelChat;
            await expect(handler["internalCountTokens"]({})).resolves.toBe(0);
            expect(mockLanguageModelChat.countTokens).not.toHaveBeenCalled();
        });
        it("should throw a Zoo Code branded error when selectChatModels fails", async () => {
            ;
            vscode.lm.selectChatModels.mockRejectedValueOnce(new Error("network down"));
            await expect(handler["createClient"]({ vendor: "test" })).rejects.toThrow("Zoo Code <Language Model API>: Failed to select model: network down");
        });
    });
    describe("createMessage", () => {
        beforeEach(() => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValueOnce([mockModel]);
            mockLanguageModelChat.countTokens.mockResolvedValue(10);
            // Override the default client with our test client
            handler["client"] = mockLanguageModelChat;
        });
        it("should stream text responses", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const responseText = "Hello! How can I help you?";
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart(responseText);
                    return;
                })(),
                text: (async function* () {
                    yield responseText;
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages);
            const chunks = [];
            for await (const chunk of stream) {
                chunks.push(chunk);
            }
            expect(chunks).toHaveLength(2); // Text chunk + usage chunk
            expect(chunks[0]).toEqual({
                type: "text",
                text: responseText,
            });
            expect(chunks[1]).toMatchObject({
                type: "usage",
                inputTokens: expect.any(Number),
                outputTokens: expect.any(Number),
            });
        });
        it("should emit tool_call chunks when tools are provided", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                {
                    role: "user",
                    content: "Calculate 2+2",
                },
            ];
            const toolCallData = {
                name: "calculator",
                arguments: { operation: "add", numbers: [2, 2] },
                callId: "call-1",
            };
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelToolCallPart(toolCallData.callId, toolCallData.name, toolCallData.arguments);
                    return;
                })(),
                text: (async function* () {
                    yield JSON.stringify({ type: "tool_call", ...toolCallData });
                    return;
                })(),
            });
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "calculator",
                        description: "A simple calculator",
                        parameters: {
                            type: "object",
                            properties: {
                                operation: { type: "string" },
                                numbers: { type: "array", items: { type: "number" } },
                            },
                        },
                    },
                },
            ];
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools,
            });
            const chunks = [];
            for await (const chunk of stream) {
                chunks.push(chunk);
            }
            expect(chunks).toHaveLength(2); // Tool call chunk + usage chunk
            expect(chunks[0]).toEqual({
                type: "tool_call",
                id: toolCallData.callId,
                name: toolCallData.name,
                arguments: JSON.stringify(toolCallData.arguments),
            });
        });
        describe("leaked tool-call recovery during streaming", () => {
            const salvageTools = [
                {
                    type: "function",
                    function: {
                        name: "calculator",
                        description: "A simple calculator",
                        parameters: { type: "object", properties: { operation: { type: "string" } } },
                    },
                },
            ];
            const streamTextParts = (parts) => {
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        for (const part of parts) {
                            yield new vscode.LanguageModelTextPart(part);
                        }
                        return;
                    })(),
                    text: (async function* () {
                        yield parts.join("");
                        return;
                    })(),
                });
            };
            const streamMixedParts = (parts) => {
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        for (const part of parts) {
                            yield typeof part === "string"
                                ? new vscode.LanguageModelTextPart(part)
                                : new vscode.LanguageModelToolCallPart("native-1", part.name, part.input);
                        }
                        return;
                    })(),
                    text: (async function* () {
                        yield "";
                        return;
                    })(),
                });
            };
            const drain = async () => {
                const stream = handler.createMessage("system", [{ role: "user", content: "hi" }], {
                    taskId: "test-task",
                    tools: salvageTools,
                });
                const chunks = [];
                for await (const chunk of stream) {
                    chunks.push(chunk);
                }
                return chunks;
            };
            const collect = async (parts) => {
                streamTextParts(parts);
                return drain();
            };
            it.each([{ tools: undefined }, { tools: [] }])("streams marker text immediately when tools are $tools", async ({ tools }) => {
                const parts = [
                    '<function_calls><invoke name="calculator">',
                    '<parameter name="operation">add</parameter></invoke></function_calls>',
                ];
                let partsProduced = 0;
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        for (const part of parts) {
                            partsProduced++;
                            yield new vscode.LanguageModelTextPart(part);
                        }
                    })(),
                });
                const stream = handler.createMessage("system", [{ role: "user", content: "hi" }], {
                    taskId: "test-task",
                    tools,
                });
                await expect(stream.next()).resolves.toEqual({
                    done: false,
                    value: { type: "text", text: parts[0] },
                });
                expect(partsProduced).toBe(1);
                await expect(stream.next()).resolves.toEqual({
                    done: false,
                    value: { type: "text", text: parts[1] },
                });
                expect((await collectStream(stream)).map((chunk) => chunk.type)).toEqual(["usage"]);
            });
            it("recovers a tool call the model streamed as raw invoke XML", async () => {
                const chunks = await collect([
                    "Thinking. ",
                    '<function_calls><invoke name="calculator"><parameter name="operation">add</parameter></invoke></function_calls>',
                ]);
                expect(chunks.filter((chunk) => chunk.type === "text")).toEqual([{ type: "text", text: "Thinking. " }]);
                expect(chunks.filter((chunk) => chunk.type === "tool_call")).toEqual([
                    {
                        type: "tool_call",
                        id: expect.stringContaining("vscodelm-salvaged-"),
                        name: "calculator",
                        arguments: JSON.stringify({ operation: "add" }),
                    },
                ]);
            });
            describe("offered tool name recovery", () => {
                it.each([
                    {
                        label: "encoded surrogate",
                        rawName: "read\uD800file",
                        declaredName: "read_uD800file",
                        leakedName: "read_uD800file",
                        expectedName: "read\uD800file",
                    },
                    {
                        label: "encoded marker",
                        rawName: "get_uuid",
                        declaredName: "get_uuuid",
                        leakedName: "get_uuuid",
                        expectedName: "get_uuid",
                    },
                    {
                        label: "raw marker",
                        rawName: "get_uuid",
                        declaredName: "get_uuuid",
                        leakedName: "get_uuid",
                        expectedName: "get_uuid",
                    },
                ].flatMap((fixture) => [false, true].map((split) => ({ ...fixture, split }))))("recovers $label with its original schema (split stream: $split)", async (fixture) => {
                    const text = `<function_calls><invoke name="${fixture.leakedName}">` +
                        '<parameter name="count">7</parameter></invoke></function_calls>';
                    const splitAt = text.indexOf(fixture.leakedName) + 5;
                    const parts = fixture.split ? [text.slice(0, splitAt), text.slice(splitAt)] : [text];
                    streamTextParts(parts);
                    const chunks = await collectStream(handler.createMessage("system", [{ role: "user", content: "hi" }], {
                        taskId: "test-task",
                        tools: [
                            {
                                type: "function",
                                function: {
                                    name: fixture.rawName,
                                    parameters: { type: "object", properties: { count: { type: "number" } } },
                                },
                            },
                        ],
                    }));
                    expect(mockLanguageModelChat.sendRequest).toHaveBeenLastCalledWith(expect.any(Array), expect.objectContaining({
                        tools: [expect.objectContaining({ name: fixture.declaredName })],
                    }), expect.anything());
                    expect(chunks.filter((chunk) => chunk.type !== "usage")).toEqual([
                        {
                            type: "tool_call",
                            id: expect.stringMatching(/^vscodelm-salvaged-\d+-0$/),
                            name: fixture.expectedName,
                            arguments: '{"count":7}',
                        },
                    ]);
                });
                it.each([false, true])("keeps raw priority on an encoded collision (reverse order: %s)", async (reverse) => {
                    const tools = [
                        {
                            type: "function",
                            function: {
                                name: "get_uuid",
                                parameters: { type: "object", properties: { count: { type: "string" } } },
                            },
                        },
                        {
                            type: "function",
                            function: {
                                name: "get_uuuid",
                                parameters: { type: "object", properties: { count: { type: "number" } } },
                            },
                        },
                    ];
                    streamTextParts([
                        '<function_calls><invoke name="get_uuuid"><parameter name="count">7</parameter></invoke></function_calls>',
                    ]);
                    const chunks = await collectStream(handler.createMessage("system", [{ role: "user", content: "hi" }], {
                        taskId: "test-task",
                        tools: reverse ? tools.reverse() : tools,
                    }));
                    expect(chunks.filter((chunk) => chunk.type !== "usage")).toEqual([
                        {
                            type: "tool_call",
                            id: expect.stringMatching(/^vscodelm-salvaged-\d+-0$/),
                            name: "get_uuuid",
                            arguments: '{"count":7}',
                        },
                    ]);
                });
                it.each([
                    {
                        label: "undeclared encoding",
                        offeredNames: ["read\uD800file"],
                        leakedName: "read_ud800file",
                        expectedText: '<function_calls><invoke name="read_ud800file"><parameter name="count">7</parameter></invoke></function_calls>',
                    },
                    {
                        label: "unoffered tool",
                        offeredNames: ["calculator"],
                        leakedName: "get_uuuid",
                        expectedText: '<function_calls><invoke name="get_uuuid"><parameter name="count">7</parameter></invoke></function_calls>',
                    },
                    {
                        label: "ambiguous alias",
                        offeredNames: ["get_uuid", "get_uuid"],
                        leakedName: "get_uuuid",
                        expectedText: '<function_calls><invoke name="get_uuuid"><parameter name="count">7</parameter></invoke></function_calls>',
                    },
                ])("keeps $label as exact text", async ({ offeredNames, leakedName, expectedText }) => {
                    const text = `<function_calls><invoke name="${leakedName}">` +
                        '<parameter name="count">7</parameter></invoke></function_calls>';
                    streamTextParts([text]);
                    const chunks = await collectStream(handler.createMessage("system", [{ role: "user", content: "hi" }], {
                        taskId: "test-task",
                        tools: offeredNames.map((name) => ({
                            type: "function",
                            function: {
                                name,
                                parameters: { type: "object", properties: { count: { type: "number" } } },
                            },
                        })),
                    }));
                    expect(chunks.filter((chunk) => chunk.type !== "usage")).toEqual([
                        { type: "text", text: expectedText },
                    ]);
                });
            });
            it("detects a marker split across stream chunks", async () => {
                const chunks = await collect([
                    "abc <function_calls><inv",
                    'oke name="calculator"><parameter name="operation">sub</parameter></invoke></function_calls>',
                ]);
                expect(chunks.filter((chunk) => chunk.type === "text")).toEqual([{ type: "text", text: "abc " }]);
                expect(chunks.filter((chunk) => chunk.type === "tool_call")).toMatchObject([
                    { name: "calculator", arguments: JSON.stringify({ operation: "sub" }) },
                ]);
            });
            it("scans unfinished invoke whitespace with linear work across small chunks", async () => {
                const measure = async (partCount) => {
                    const originalExec = RegExp.prototype.exec;
                    let scannedCharacters = 0;
                    const execSpy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (text) {
                        if (this.source.includes("invoke") || this.source.includes("function_calls")) {
                            scannedCharacters += text.length;
                        }
                        return originalExec.call(this, text);
                    });
                    try {
                        const parts = ["<invoke", ...Array(partCount).fill(" \t\n\r ")];
                        const chunks = await collect(parts);
                        expect(chunks.filter((chunk) => chunk.type !== "usage")).toEqual([
                            { type: "text", text: parts.join("") },
                        ]);
                    }
                    finally {
                        execSpy.mockRestore();
                    }
                    return scannedCharacters;
                };
                // Count regex input rather than wall time so shared runners do not make this flaky.
                const small = await measure(200);
                const large = await measure(800);
                expect(large / small).toBeGreaterThan(3);
                expect(large / small).toBeLessThan(6);
            });
            it.each([
                ['name="calculator"></invoke>'],
                ["n", "a", "m", "e", "=", '"calculator"></invoke>'],
                ["ordinary text"],
                ['<function_calls><invoke name="calculator"></invoke></function_calls>'],
            ])("preserves the whole parse after carried whitespace followed by %j", async (...ending) => {
                const parts = ["<ANTML:INVOKE", " ".repeat(80), "\t\n", ...ending];
                const text = parts.join("");
                const expected = extractLeakedToolCalls(text, new Set(["calculator"]));
                const chunks = await collect(parts);
                expect(chunks
                    .filter((chunk) => chunk.type === "text")
                    .map((chunk) => chunk.text)
                    .join("")).toBe(expected.leftoverText);
                expect(chunks.filter((chunk) => chunk.type === "tool_call").map((chunk) => chunk.name)).toEqual(expected.calls.map((call) => call.name));
            });
            it("resumes immediate whitespace delivery after a native call flushes an unfinished invoke", async () => {
                const carried = "<invoke" + " ".repeat(80);
                streamMixedParts(["<invoke", " ".repeat(80), { name: "calculator", input: {} }, " \t", "tail"]);
                const chunks = await drain();
                expect(chunks.filter((chunk) => chunk.type !== "usage")).toEqual([
                    { type: "text", text: carried },
                    { type: "tool_call", id: "native-1", name: "calculator", arguments: "{}" },
                    { type: "text", text: " \t" },
                    { type: "text", text: "tail" },
                ]);
            });
            it("emits a carried tail as plain text when it never becomes a marker", async () => {
                const chunks = await collect(["hello <par"]);
                expect(chunks.filter((chunk) => chunk.type === "text")).toEqual([
                    { type: "text", text: "hello " },
                    { type: "text", text: "<par" },
                ]);
                expect(chunks.some((chunk) => chunk.type === "tool_call")).toBe(false);
            });
            it("emits no text chunk when a chunk is entirely a carried marker fragment", async () => {
                const chunks = await collect(["<fun", "ky text"]);
                expect(chunks.filter((chunk) => chunk.type === "text")).toEqual([{ type: "text", text: "<funky text" }]);
            });
            it("buffers across chunks that arrive after the marker", async () => {
                const chunks = await collect([
                    'prose <function_calls><invoke name="calculator">',
                    '<parameter name="operation">',
                    "mul</parameter>",
                    "</invoke></function_calls>",
                ]);
                expect(chunks.filter((chunk) => chunk.type === "text")).toEqual([{ type: "text", text: "prose " }]);
                expect(chunks.filter((chunk) => chunk.type === "tool_call")).toMatchObject([
                    { name: "calculator", arguments: JSON.stringify({ operation: "mul" }) },
                ]);
            });
            it("discards buffered text and calls on stream failure but preserves earlier text", async () => {
                const streamError = new Error("Stream failed");
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        yield new vscode.LanguageModelTextPart("Thinking. ");
                        yield new vscode.LanguageModelTextPart('<function_calls><invoke name="calculator"><parameter name="operation">add</parameter></invoke></function_calls>');
                        yield new vscode.LanguageModelTextPart("Buffered narration.");
                        throw streamError;
                    })(),
                });
                const stream = handler.createMessage("system", [{ role: "user", content: "hi" }], {
                    taskId: "test-task",
                    tools: salvageTools,
                });
                await expect(stream.next()).resolves.toEqual({
                    done: false,
                    value: { type: "text", text: "Thinking. " },
                });
                await expect(stream.next()).rejects.toBe(streamError);
                await expect(stream.next()).resolves.toEqual({ done: true, value: undefined });
            });
            it("discards buffered text and calls when the stream is cancelled", async () => {
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        yield new vscode.LanguageModelTextPart('<function_calls><invoke name="calculator"><parameter name="operation">add</parameter></invoke></function_calls>');
                        yield new vscode.LanguageModelTextPart("Buffered narration.");
                        throw new vscode.CancellationError();
                    })(),
                });
                const stream = handler.createMessage("system", [{ role: "user", content: "hi" }], {
                    taskId: "test-task",
                    tools: salvageTools,
                });
                // The series normalizes host cancellation to the shared canonical AbortError
                // (name "AbortError"), so assert the message only - an Error-instance
                // comparison would also pin the name.
                await expect(stream.next()).rejects.toThrow("The VS Code LM request was aborted");
                await expect(stream.next()).resolves.toEqual({ done: true, value: undefined });
            });
            it("yields a native tool call before a subsequent stream failure", async () => {
                const streamError = new Error("Stream failed after native call");
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        yield new vscode.LanguageModelToolCallPart("native-1", "calculator", { operation: "add" });
                        throw streamError;
                    })(),
                });
                const stream = handler.createMessage("system", [{ role: "user", content: "hi" }], {
                    taskId: "test-task",
                    tools: salvageTools,
                });
                await expect(stream.next()).resolves.toEqual({
                    done: false,
                    value: {
                        type: "tool_call",
                        id: "native-1",
                        name: "calculator",
                        arguments: '{"operation":"add"}',
                    },
                });
                await expect(stream.next()).rejects.toBe(streamError);
                await expect(stream.next()).resolves.toEqual({ done: true, value: undefined });
            });
            it("recovers a null-only declared parameter as JSON null through createMessage", async () => {
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        yield new vscode.LanguageModelTextPart('<function_calls><invoke name="nuller"><parameter name="cursor">null</parameter></invoke></function_calls>');
                        return;
                    })(),
                    text: (async function* () {
                        yield "";
                        return;
                    })(),
                });
                const stream = handler.createMessage("system", [{ role: "user", content: "hi" }], {
                    taskId: "test-task",
                    tools: [
                        {
                            type: "function",
                            function: {
                                name: "nuller",
                                description: "",
                                parameters: { type: "object", properties: { cursor: { type: "null" } } },
                            },
                        },
                    ],
                });
                const chunks = [];
                for await (const chunk of stream) {
                    chunks.push(chunk);
                }
                expect(chunks.filter((chunk) => chunk.type === "tool_call")).toMatchObject([
                    { name: "nuller", arguments: JSON.stringify({ cursor: null }) },
                ]);
            });
            it("keeps an invoke block for an unknown tool as literal text", async () => {
                const block = '<invoke name="not_our_tool"><parameter name="a">1</parameter></invoke>';
                const wrapped = `<function_calls>${block}</function_calls>`;
                const chunks = await collect([wrapped]);
                expect(chunks
                    .filter((chunk) => chunk.type === "text")
                    .map((chunk) => chunk.text)
                    .join("")).toBe(wrapped);
                expect(chunks.some((chunk) => chunk.type === "tool_call")).toBe(false);
            });
            it("emits prose before the recovered tool call", async () => {
                const chunks = await collect([
                    "Thinking. ",
                    '<function_calls><invoke name="calculator"><parameter name="operation">add</parameter></invoke></function_calls>',
                ]);
                expect(chunks.map((chunk) => chunk.type)).toEqual(["text", "tool_call", "usage"]);
            });
            it("flushes buffered text before a native tool call so no text follows a tool_use", async () => {
                streamMixedParts([
                    'partial <invoke name="calculator">',
                    { name: "calculator", input: { operation: "div" } },
                ]);
                const chunks = await drain();
                // The ordering comparison is only meaningful once both kinds of chunk exist: a
                // silently broken flush emits no text at all, and -1 < firstToolCall would still hold.
                expect(chunks.filter((chunk) => chunk.type === "text")).toEqual([
                    { type: "text", text: "partial " },
                    { type: "text", text: '<invoke name="calculator">' },
                ]);
                const types = chunks.map((chunk) => chunk.type);
                const lastText = types.lastIndexOf("text");
                const firstToolCall = types.indexOf("tool_call");
                expect(lastText).toBeGreaterThanOrEqual(0);
                expect(firstToolCall).toBeGreaterThanOrEqual(0);
                expect(firstToolCall).toBeGreaterThan(lastText);
            });
            it("does not latch buffering on prose that merely mentions the tag", async () => {
                const chunks = await collect(["never emit <invoke> markup as text. ", "Streaming continues."]);
                expect(chunks.filter((chunk) => chunk.type === "text")).toEqual([
                    { type: "text", text: "never emit <invoke> markup as text. " },
                    { type: "text", text: "Streaming continues." },
                ]);
                expect(chunks.some((chunk) => chunk.type === "tool_call")).toBe(false);
            });
            it("does not recover an invoke block quoted inside a fenced code block", async () => {
                const block = '<invoke name="calculator"><parameter name="operation">add</parameter></invoke>';
                // Open the wrapper outside the fence so only the quoting guard prevents recovery.
                const chunks = await collect(["<function_calls>\n```\n" + block + "\n```\n</function_calls>"]);
                expect(chunks.some((chunk) => chunk.type === "tool_call")).toBe(false);
            });
            it("preserves a fenced wrapper when its fence precedes the marker in the same chunk", async () => {
                const text = '```xml\n<function_calls><invoke name="calculator"><parameter name="operation">add</parameter></invoke></function_calls>\n```';
                const chunks = await collect([text]);
                expect(chunks.some((chunk) => chunk.type === "tool_call")).toBe(false);
                expect(chunks
                    .filter((chunk) => chunk.type === "text")
                    .map((chunk) => chunk.text)
                    .join("")).toBe(text);
            });
            it.each([
                { name: "write_to_file", parameter: "content" },
                { name: "update_todo_list", parameter: "todos" },
            ])("recovers a large $name call split across chunks without leaking markup", async ({ name, parameter }) => {
                const payload = "x".repeat(5000);
                streamTextParts([
                    `<function_calls><invoke name="${name}"><parameter name="${parameter}">`,
                    payload,
                    "</parameter></invoke></function_calls>",
                ]);
                const chunks = [];
                for await (const chunk of handler.createMessage("system", [{ role: "user", content: "hi" }], {
                    taskId: "test-task",
                    tools: [
                        {
                            type: "function",
                            function: {
                                name,
                                parameters: { type: "object", properties: { [parameter]: { type: "string" } } },
                            },
                        },
                    ],
                })) {
                    chunks.push(chunk);
                }
                expect(chunks.filter((chunk) => chunk.type !== "usage")).toEqual([
                    {
                        type: "tool_call",
                        id: expect.stringContaining("vscodelm-salvaged-"),
                        name,
                        arguments: JSON.stringify({ [parameter]: payload }),
                    },
                ]);
            });
            it("flushes an over-long never-closing invoke unchanged at the stream boundary", async () => {
                // A later closing tag can still change recovery; size alone cannot finalize markup.
                const filler = "x".repeat(256 * 1024);
                const parts = ['<invoke name="calculator">', filler, filler, filler, filler];
                let partsProduced = 0;
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        for (const part of parts) {
                            partsProduced++;
                            yield new vscode.LanguageModelTextPart(part);
                        }
                        return;
                    })(),
                    text: (async function* () {
                        yield "";
                        return;
                    })(),
                });
                const stream = handler.createMessage("system", [{ role: "user", content: "hi" }], {
                    taskId: "test-task",
                    tools: salvageTools,
                });
                let sawTextBeforeStreamEnd = false;
                let streamedText = "";
                for await (const chunk of stream) {
                    if (chunk.type === "text") {
                        streamedText += chunk.text;
                        if (partsProduced < parts.length) {
                            sawTextBeforeStreamEnd = true;
                        }
                    }
                }
                expect(sawTextBeforeStreamEnd).toBe(false);
                expect(streamedText).toBe(parts.join(""));
            });
            it.each(["", "\n"])("preserves a narrated block and later text with line ending %j", async (lineEnding) => {
                // The trailing cue must remain visible when deciding whether the block is quoted.
                const block = `<function${"_calls"}><in${"voke"} name="calculator"><parameter name="operation">add</parameter></in${"voke"}>`;
                const narration = ` is what you must never emit`;
                const filler = "x".repeat(270 * 1024);
                const chunks = await collect([block + narration + lineEnding, filler]);
                expect(chunks.filter((chunk) => chunk.type === "tool_call")).toEqual([]);
                expect(chunks
                    .filter((chunk) => chunk.type === "text")
                    .map((chunk) => chunk.text)
                    .join("")).toBe(block + narration + lineEnding + filler);
            });
            it.each([
                { where: "its parameter body", separator: " " },
                { where: "its opening tag", separator: "\n" },
            ])("keeps an incomplete invoke buffered when the cap passes a newline in $where", async ({ separator }) => {
                // Same-line lookahead reaches the later parameter body; parsing a prefix hid its prose.
                const padding = "p".repeat(20 * 1024);
                const filler = "x".repeat(240 * 1024);
                const openBody = `sub\n${filler}`;
                const firstBlock = `<invoke name="calculator"><parameter name="operation">${padding}</parameter></invoke>`;
                const chunks = await collect([
                    `<function_calls>${firstBlock} ` +
                        `<in${"voke"}${separator}name="calculator"><parameter name="operation">sub\n`,
                    filler,
                    `</parameter></in${"voke"}></function${"_calls"}>`,
                ]);
                // Whole-segment prose precedes all recovered calls.
                expect(chunks.filter((chunk) => chunk.type !== "usage")).toMatchObject([
                    { type: "text", text: `${firstBlock} ` },
                    { type: "tool_call", name: "calculator", arguments: JSON.stringify({ operation: openBody }) },
                ]);
            });
            it("gives each recovered call in one response a distinct id", async () => {
                const chunks = await collect([
                    `<function${"_calls"}><in${"voke"} name="calculator"><parameter name="operation">add</parameter></in${"voke"}>\n` +
                        `<in${"voke"} name="calculator"><parameter name="operation">sub</parameter></in${"voke"}></function${"_calls"}>`,
                ]);
                const ids = chunks
                    .filter((chunk) => chunk.type === "tool_call")
                    .map((chunk) => chunk.id);
                expect(ids).toHaveLength(2);
                expect(new Set(ids).size).toBe(2);
                expect(ids[0]).toMatch(/-0$/);
                expect(ids[1]).toMatch(/-1$/);
            });
            it("defers a completed call until trailing text is finalized", async () => {
                // Releasing the call early would put later prose after it, unlike a whole-input parse.
                const filler = "y".repeat(256 * 1024);
                const parts = [
                    '<function_calls><invoke name="calculator"><parameter name="operation">add</parameter></invoke></function_calls>\n',
                    filler,
                    filler,
                ];
                let partsProduced = 0;
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        for (const part of parts) {
                            partsProduced++;
                            yield new vscode.LanguageModelTextPart(part);
                        }
                        return;
                    })(),
                    text: (async function* () {
                        yield "";
                        return;
                    })(),
                });
                const stream = handler.createMessage("system", [{ role: "user", content: "hi" }], {
                    taskId: "test-task",
                    tools: salvageTools,
                });
                let sawTextBeforeStreamEnd = false;
                const toolCalls = [];
                for await (const chunk of stream) {
                    if (chunk.type === "text" && partsProduced < parts.length) {
                        sawTextBeforeStreamEnd = true;
                    }
                    if (chunk.type === "tool_call") {
                        toolCalls.push(chunk);
                    }
                }
                expect(sawTextBeforeStreamEnd).toBe(false);
                expect(toolCalls).toMatchObject([
                    { name: "calculator", arguments: JSON.stringify({ operation: "add" }) },
                ]);
            });
            it("keeps an invoke still in flight buffered when the cap is passed", async () => {
                // Completed calls also wait: later text must precede every recovered call in the segment.
                const bulky = "z".repeat(256 * 1024);
                const parts = [
                    `<function_calls>\n<invoke name="calculator"><parameter name="operation">${bulky}</parameter></invoke>\n` +
                        '<invoke name="calculator"><parameter name="operation">mid</parameter></invoke>\n',
                    '<invoke name="calculator"><parameter name="operation">sub</parameter>',
                    "</invoke></function_calls>",
                ];
                let partsProduced = 0;
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        for (const part of parts) {
                            partsProduced++;
                            yield new vscode.LanguageModelTextPart(part);
                        }
                        return;
                    })(),
                    text: (async function* () {
                        yield "";
                        return;
                    })(),
                });
                const stream = handler.createMessage("system", [{ role: "user", content: "hi" }], {
                    taskId: "test-task",
                    tools: salvageTools,
                });
                const toolCalls = [];
                const drainedEarly = [];
                for await (const chunk of stream) {
                    if (chunk.type === "tool_call") {
                        toolCalls.push(chunk);
                        if (partsProduced < parts.length) {
                            drainedEarly.push(chunk);
                        }
                    }
                }
                expect(drainedEarly).toEqual([]);
                expect(toolCalls).toMatchObject([
                    { name: "calculator", arguments: JSON.stringify({ operation: bulky }) },
                    { name: "calculator", arguments: JSON.stringify({ operation: "mid" }) },
                    { name: "calculator", arguments: JSON.stringify({ operation: "sub" }) },
                ]);
            });
            // Chunking must preserve the whole-input parser's text and call order.
            // Set VSCODE_LM_SPLIT_FUZZ_SCALE to search more seeded cases locally.
            describe("split invariance", () => {
                const scale = Math.max(1, Number(process.env.VSCODE_LM_SPLIT_FUZZ_SCALE ?? "1"));
                const cap = 256 * 1024;
                const INVOKE = `in${"voke"}`;
                const PARAMETER = `param${"eter"}`;
                const WRAPPER = `function${"_calls"}`;
                const markerPattern = new RegExp(`<(?:antml:)?(?:${WRAPPER}\\s*>|${INVOKE}\\s+name=")`, "i");
                // mulberry32: tiny, seedable, and stable across runtimes, so a printed seed replays exactly.
                const createRng = (seed) => {
                    let state = seed >>> 0;
                    return () => {
                        state = (state + 0x6d2b79f5) >>> 0;
                        let mixed = state;
                        mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
                        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
                        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
                    };
                };
                const pick = (rng, items) => items[Math.floor(rng() * items.length)];
                const below = (rng, limit) => Math.floor(rng() * limit);
                const tagPrefix = (rng) => (rng() < 0.25 ? "antml:" : "");
                // Long opener whitespace exercises unbounded carry across chunk splits.
                const opener = (rng, tool) => `<${tagPrefix(rng)}${INVOKE}${pick(rng, [" ", " ", "\n", " \n ", " ".repeat(80)])}name="${tool}"${pick(rng, [">", ">", " >", ">\n"])}`;
                const parameter = (rng) => {
                    const tag = tagPrefix(rng) + PARAMETER;
                    const body = pick(rng, [
                        "add",
                        "sub\nmore",
                        "",
                        "a < b",
                        "x\n\ny",
                        "`q`",
                        "\n```\n",
                        "</function_calls>",
                    ]);
                    return `<${tag} name="operation">${body}</${tag}>`;
                };
                const block = (rng) => {
                    const tool = pick(rng, ["calculator", "calculator", "calculator", "unknown_tool"]);
                    const params = Array.from({ length: below(rng, 3) }, () => parameter(rng));
                    return `${opener(rng, tool)}${params.join(pick(rng, ["", "\n"]))}</${tagPrefix(rng)}${INVOKE}>`;
                };
                const pieceKinds = [
                    [
                        22,
                        (rng) => pick(rng, [
                            "Thinking.",
                            "ok ",
                            "never ",
                            "for example ",
                            "Done! ",
                            "a < b ",
                            "see ",
                            " text",
                        ]),
                    ],
                    [14, () => "\n"],
                    [6, (rng) => pick(rng, ["`", "`code`", "```\n", "```ts\n", "~~~\n"])],
                    [
                        10,
                        (rng, looseWrapper) => `<${pick(rng, ["", "", "/"])}${tagPrefix(rng)}${WRAPPER}${looseWrapper && rng() < 0.15 ? " " : ""}>`,
                    ],
                    [28, block],
                    [
                        8,
                        (rng) => {
                            const whole = block(rng);
                            return whole.slice(0, 1 + below(rng, whole.length - 1));
                        },
                    ],
                    [
                        6,
                        (rng) => opener(rng, "calculator") +
                            pick(rng, [
                                "",
                                `<${PARAMETER} name="operation">open`,
                                `<${PARAMETER} name="operation">open\nmore`,
                            ]),
                    ],
                    [6, (rng) => `</${tagPrefix(rng)}${INVOKE}>`],
                ];
                const pieceWeightTotal = pieceKinds.reduce((sum, [weight]) => sum + weight, 0);
                const piece = (rng, looseWrapper) => {
                    let roll = rng() * pieceWeightTotal;
                    for (const [weight, make] of pieceKinds) {
                        roll -= weight;
                        if (roll < 0) {
                            return make(rng, looseWrapper);
                        }
                    }
                    return "\n";
                };
                const pieces = (rng, count, looseWrapper) => Array.from({ length: count }, () => piece(rng, looseWrapper)).join("");
                // Favours the boundaries that broke before: tiny chunks and cuts beside `<`, `>`, `"`, newline.
                const randomCuts = (rng, text) => {
                    const cuts = new Set();
                    const interesting = [];
                    for (const match of text.matchAll(/[<>"\n]/g)) {
                        interesting.push(match.index, match.index + 1);
                    }
                    for (let count = 1 + below(rng, 6); count > 0; count--) {
                        const roll = rng();
                        if (roll < 0.4 && interesting.length > 0) {
                            cuts.add(pick(rng, interesting));
                        }
                        else if (roll < 0.7) {
                            let position = below(rng, text.length);
                            for (let run = below(rng, 8); run >= 0; run--) {
                                position += 1 + below(rng, 3);
                                cuts.add(position);
                            }
                        }
                        else {
                            cuts.add(below(rng, text.length));
                        }
                    }
                    return [...cuts].filter((cut) => cut > 0 && cut < text.length).sort((left, right) => left - right);
                };
                const splitAt = (text, cuts) => [0, ...cuts].map((start, index) => text.slice(start, index < cuts.length ? cuts[index] : undefined));
                const run = async (parts) => {
                    let produced = 0;
                    let reachedEof = false;
                    mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                        stream: (async function* () {
                            for (const part of parts) {
                                produced++;
                                yield typeof part === "string"
                                    ? new vscode.LanguageModelTextPart(part)
                                    : new vscode.LanguageModelToolCallPart("native-1", part.name, part.input);
                            }
                            reachedEof = true;
                        })(),
                        text: (async function* () {
                            yield "";
                        })(),
                    });
                    const chunks = [];
                    const producedAt = [];
                    const eofAt = [];
                    for await (const chunk of handler.createMessage("system", [{ role: "user", content: "hi" }], {
                        taskId: "test-task",
                        tools: salvageTools,
                    })) {
                        chunks.push(chunk);
                        producedAt.push(produced);
                        eofAt.push(reachedEof);
                    }
                    return { chunks, producedAt, eofAt };
                };
                // Ids embed Date.now(), so only the per-response ordinal is compared.
                const normalize = (chunks) => {
                    const normalized = [];
                    let text = "";
                    const flushText = () => {
                        if (text) {
                            normalized.push(`text ${JSON.stringify(text)}`);
                            text = "";
                        }
                    };
                    for (const chunk of chunks) {
                        if (chunk.type === "text") {
                            text += chunk.text;
                        }
                        else if (chunk.type === "tool_call") {
                            flushText();
                            const ordinal = chunk.id.replace(/^vscodelm-salvaged-\d+-/, "");
                            normalized.push(`call#${ordinal} ${chunk.name} ${chunk.arguments}`);
                        }
                    }
                    flushText();
                    return normalized;
                };
                const readable = (value) => JSON.stringify(value, null, 1).replace(/F{32,}/g, (run) => `F×${run.length}`);
                // Separating kinds keeps a known reordering from masking a content regression.
                const contentOf = (normalized) => JSON.stringify([
                    normalized.filter((entry) => entry.startsWith("call")),
                    normalized
                        .filter((entry) => entry.startsWith("text"))
                        .map((entry) => JSON.parse(entry.slice(5)))
                        .join(""),
                ]);
                // One entry only: keys are cap-sized strings, and caching every shrink candidate exhausts memory.
                let lastReference;
                const findProblem = async (parts) => {
                    const whole = parts.join("");
                    if (lastReference?.whole !== whole) {
                        lastReference = { whole, normalized: oracle(whole) };
                    }
                    const reference = lastReference.normalized;
                    const { chunks, producedAt } = await run(parts);
                    const actual = normalize(chunks);
                    if (JSON.stringify(actual) !== JSON.stringify(reference)) {
                        const problem = contentOf(actual) === contentOf(reference)
                            ? "order: same calls and joined text, different text/call order"
                            : "content: calls or joined text differ";
                        return { problem, reference, actual };
                    }
                    const usageIndex = chunks.findIndex((chunk) => chunk.type === "usage");
                    if (usageIndex !== chunks.length - 1 || producedAt[usageIndex] !== parts.length) {
                        return { problem: "segment did not flush before final usage", reference, actual };
                    }
                    return undefined;
                };
                // Greedy char deletion keeps the part count, so a printed repro still names its split points.
                const shrink = async (parts, frozen, problem) => {
                    let current = parts;
                    for (let progress = true; progress;) {
                        progress = false;
                        for (let partIndex = current.length - 1; partIndex >= 0; partIndex--) {
                            if (frozen.has(partIndex)) {
                                continue;
                            }
                            for (let charIndex = current[partIndex].length - 1; charIndex >= 0 && shrinkBudget > 0; charIndex--) {
                                shrinkBudget--;
                                const candidate = [...current];
                                const part = candidate[partIndex];
                                candidate[partIndex] = part.slice(0, charIndex) + part.slice(charIndex + 1);
                                if (candidate[partIndex] === "" && current.length > 1 && !frozen.size) {
                                    candidate.splice(partIndex, 1);
                                }
                                if ((await findProblem(candidate))?.problem === problem) {
                                    current = candidate;
                                    progress = true;
                                    break;
                                }
                            }
                        }
                    }
                    return current;
                };
                // Bounds shrink time when a mutation makes every case fail.
                let shrinkBudget = 0;
                const failures = [];
                const failureCounts = new Map();
                const report = async (label, seed, parts, frozen = new Set()) => {
                    const found = await findProblem(parts);
                    if (!found) {
                        return;
                    }
                    const seen = failureCounts.get(found.problem) ?? 0;
                    failureCounts.set(found.problem, seen + 1);
                    failingCases.push(`FUZZ-FAIL ${label} seed=${seed}: ${found.problem}`);
                    if (seen >= 2) {
                        return;
                    }
                    shrinkBudget = 600;
                    const minimal = await shrink(parts, frozen, found.problem);
                    const shrunk = (await findProblem(minimal)) ?? found;
                    const cuts = minimal.slice(0, -1).map((_, index) => minimal.slice(0, index + 1).join("").length);
                    failures.push([
                        `${label} seed=${seed}: ${shrunk.problem}`,
                        `original parts: ${readable(parts)}`,
                        `minimal parts: ${readable(minimal)}`,
                        `split points: ${JSON.stringify(cuts)}`,
                        `one chunk: ${readable(shrunk.reference)}`,
                        `chunked:   ${readable(shrunk.actual)}`,
                    ].join("\n"));
                };
                const failingCases = [];
                const summary = () => [...failureCounts].map(([problem, count]) => `${count}× ${problem}`).join("\n") +
                    "\n\n" +
                    failingCases.join("\n") +
                    "\n\n" +
                    failures.join("\n\n");
                beforeEach(() => {
                    lastReference = undefined;
                    failures.length = 0;
                    failingCases.length = 0;
                    failureCounts.clear();
                    vi.spyOn(console, "warn").mockImplementation(() => { });
                    vi.spyOn(console, "debug").mockImplementation(() => { });
                });
                const invoke = (body = "add", name = "calculator") => `<invoke name="${name}"><parameter name="operation">${body}</parameter></invoke>`;
                const schemas = new Map([["calculator", salvageTools[0].function.parameters]]);
                const oracle = (text) => {
                    const parsed = extractLeakedToolCalls(text, schemas);
                    return [
                        ...(parsed.leftoverText ? [`text ${JSON.stringify(parsed.leftoverText)}`] : []),
                        ...parsed.calls.map((call, index) => `call#${index} ${call.name} ${JSON.stringify(call.input)}`),
                    ];
                };
                const expectWholeParse = async (parts) => {
                    const expected = oracle(parts.join(""));
                    expect(normalize((await run(parts)).chunks)).toEqual(expected);
                };
                it.each([false, true])("preserves future-dependent global wrapper stripping: recovery=%s", async (recover) => {
                    const prefix = `<function_calls>\n${invoke("unknown", "unknown_tool")}\n`;
                    const suffix = `${recover ? `${invoke()}\n` : ""}</function_calls>`;
                    const parts = [prefix, "x\n".repeat(cap), suffix];
                    const { chunks, producedAt } = await run(parts);
                    expect(normalize(chunks)).toEqual(oracle(parts.join("")));
                    expect(producedAt[0]).toBe(parts.length);
                    expect(chunks[0]).toMatchObject({ type: "text" });
                    expect(chunks[0].type === "text" && chunks[0].text[0]).toBe(recover ? "\n" : "<");
                });
                it.each(["\n```\n", "\n</function_calls>\n", "\n<function_calls>\n"])("does not rescan invoke-body context across a cap crossing: %j", async (bodyContext) => {
                    await expectWholeParse([
                        `<function_calls>${invoke("x".repeat(cap) + bodyContext)}\n`,
                        "\n",
                        `${invoke("sub")}\n</function_calls>`,
                    ]);
                });
                it.each(["", " narrated", "\n"])("retains a closed call crossing the cap before its same-line suffix: %j", async (suffix) => {
                    const text = `<function_calls>${invoke("x".repeat(cap))}`;
                    for (const cut of [cap - 1, cap, cap + 1, text.length - 1, text.length]) {
                        await expectWholeParse([text.slice(0, cut), text.slice(cut), suffix + "</function_calls>"]);
                    }
                });
                it("recovers a suffix in the same part that crosses the former overflow threshold", async () => {
                    await expectWholeParse([
                        "<function_calls>",
                        `${invoke("x".repeat(cap))}\n${invoke("sub")}\n</function_calls>`,
                        "\n",
                    ]);
                });
                it("retains carried quote context before a native call", async () => {
                    const before = "`<invoke `";
                    const after = `<function_calls>${invoke()}</function_calls>`;
                    const { chunks } = await run([before, { name: "calculator", input: {} }, after]);
                    expect(normalize(chunks)).toEqual([
                        `text ${JSON.stringify(before)}`,
                        "call#native-1 calculator {}",
                        'call#0 calculator {"operation":"add"}',
                    ]);
                });
                it("flushes recovery before native calls without rescanning parameter fences", async () => {
                    const { chunks, producedAt } = await run([
                        `<function_calls>${invoke("add\n```\n")}\n`,
                        { name: "calculator", input: { operation: "native" } },
                        `${invoke("sub")}\n</function_calls>`,
                    ]);
                    expect(normalize(chunks)).toEqual([
                        'text "\\n"',
                        `call#0 calculator ${JSON.stringify({ operation: "add\n```" })}`,
                        'call#native-1 calculator {"operation":"native"}',
                        'text "\\n"',
                        'call#1 calculator {"operation":"sub"}',
                    ]);
                    expect(producedAt.slice(0, 3)).toEqual([2, 2, 2]);
                });
                it("preserves segment semantics across seeded native/text mixtures", async () => {
                    for (let caseIndex = 0; caseIndex < 100 * scale; caseIndex++) {
                        const seed = 0x160a0001 + caseIndex;
                        const rng = createRng(seed);
                        const segments = Array.from({ length: 3 }, () => `<function_calls>\n${pieces(rng, 1 + below(rng, 6), true)}${invoke()}\n`);
                        const native = { name: "calculator", input: { operation: "native" } };
                        const wholeParts = segments.flatMap((segment, index) => index === 0 ? [segment] : [native, segment]);
                        const splitParts = segments.flatMap((segment, index) => [
                            ...(index === 0 ? [] : [native]),
                            ...splitAt(segment, randomCuts(rng, segment)),
                        ]);
                        const reference = normalize((await run(wholeParts)).chunks);
                        expect(normalize((await run(splitParts)).chunks), `native/text seed=${seed}`).toEqual(reference);
                    }
                });
                it("streams ordinary text before pulling the next part", async () => {
                    const { chunks, producedAt } = await run(["Hello. ", "Still streaming."]);
                    expect(chunks).toMatchObject([
                        { type: "text", text: "Hello. " },
                        { type: "text", text: "Still streaming." },
                        { type: "usage" },
                    ]);
                    expect(producedAt).toEqual([1, 2, 2]);
                });
                it.each(["</function_calls>", "<function_calls> \n", "<function_calls \n"].flatMap((marker) => ["EOF", "native"].map((boundary) => ({ marker, boundary }))))("buffers prose after %j until $boundary", async ({ marker, boundary }) => {
                    const prefix = "Prose mentions ";
                    const parts = [prefix + marker, "later text", " still held."];
                    const tail = boundary === "native" ? [{ name: "calculator", input: {} }, "After native."] : [];
                    const { chunks, producedAt, eofAt } = await run([...parts, ...tail]);
                    const whole = await run([parts.join(""), ...tail]);
                    expect(normalize(chunks)).toEqual(normalize(whole.chunks));
                    expect(chunks.slice(0, 2)).toEqual([
                        { type: "text", text: prefix },
                        { type: "text", text: marker + parts.slice(1).join("") },
                    ]);
                    expect(producedAt.slice(0, 2)).toEqual([1, boundary === "native" ? 4 : 3]);
                    expect(eofAt.slice(0, 2)).toEqual([false, boundary === "EOF"]);
                    if (boundary === "native") {
                        expect(chunks[2]).toMatchObject({ type: "tool_call", id: "native-1" });
                        expect(producedAt[2]).toBe(4);
                    }
                });
                it.each(["\n```\n", "\n</function_calls>\n"])("carries literal unclosed invoke-body context across a native boundary: %j", async (bodyContext) => {
                    const unfinished = '<function_calls><invoke name="calculator"><parameter name="operation">add';
                    const before = unfinished + bodyContext;
                    const after = `${invoke("sub")}\n</function_calls>`;
                    const native = { name: "calculator", input: {} };
                    const { chunks, producedAt, eofAt } = await run([before, native, after]);
                    // An unfinished body becomes literal text, unlike a completed body's opaque parameters.
                    expect(normalize(chunks)).toEqual([
                        `text ${JSON.stringify(before)}`,
                        "call#native-1 calculator {}",
                        `text ${JSON.stringify(after)}`,
                    ]);
                    expect(producedAt.slice(0, 3)).toEqual([2, 2, 3]);
                    expect(eofAt.slice(0, 3)).toEqual([false, false, true]);
                    expect(normalize((await run([unfinished + "\n", native, after])).chunks)).toEqual([
                        `text ${JSON.stringify(unfinished + "\n")}`,
                        "call#native-1 calculator {}",
                        'text "\\n"',
                        'call#0 calculator {"operation":"sub"}',
                    ]);
                });
                it("does not join unfinished markup or lookahead across a native boundary", async () => {
                    const unfinished = '<function_calls><invoke name="calculator"><parameter name="operation">add';
                    const suffix = "</parameter></invoke>\n</function_calls>";
                    const { chunks, producedAt } = await run([unfinished, { name: "calculator", input: {} }, suffix]);
                    expect(normalize(chunks)).toEqual([
                        `text ${JSON.stringify(unfinished)}`,
                        "call#native-1 calculator {}",
                        `text ${JSON.stringify(suffix)}`,
                    ]);
                    expect(producedAt.slice(0, 2)).toEqual([2, 2]);
                    const complete = `<function_calls>${invoke()}</function_calls>`;
                    const mixed = await run([complete, { name: "calculator", input: {} }, " narrated"]);
                    expect(normalize(mixed.chunks)).toEqual([
                        'call#0 calculator {"operation":"add"}',
                        "call#native-1 calculator {}",
                        'text " narrated"',
                    ]);
                });
                it.each([
                    "</function_calls>\n<function_calls>",
                    "<antml:function_calls>",
                    `<function_calls${" ".repeat(80)}>`,
                ])("preserves wrapper syntax at every split: %j", async (wrapper) => {
                    const text = `${wrapper}${invoke()}\n</function_calls>`;
                    for (let cut = 1; cut < text.length; cut++) {
                        await expectWholeParse([text.slice(0, cut), text.slice(cut)]);
                    }
                });
                it("holds below the salvage cap for exhaustive and random splits", async () => {
                    const baseSeed = 0x16080001;
                    for (let caseIndex = 0; caseIndex < 120 * scale; caseIndex++) {
                        const seed = baseSeed + caseIndex;
                        const rng = createRng(seed);
                        const text = pieces(rng, 1 + below(rng, 6), true);
                        if (text.length < 2) {
                            continue;
                        }
                        if (text.length <= 48) {
                            await report("exhaustive 1-char", seed, [...text]);
                            for (let cut = 1; cut < text.length; cut++) {
                                await report(`exhaustive cut=${cut}`, seed, splitAt(text, [cut]));
                            }
                        }
                        else {
                            for (let attempt = 0; attempt < 10; attempt++) {
                                await report(`random attempt=${attempt}`, seed, splitAt(text, randomCuts(rng, text)));
                            }
                        }
                    }
                    expect(failures, summary()).toEqual([]);
                });
                it("holds when the buffer crosses the cap at a random boundary", async () => {
                    // The former cap remains an adversarial cut point, not a release deadline.
                    const baseSeed = 0x16090001;
                    for (let caseIndex = 0; caseIndex < 24 * scale; caseIndex++) {
                        const seed = baseSeed + caseIndex;
                        const rng = createRng(seed);
                        // Recovery needs an open wrapper; without one both paths emit plain text and drain bugs hide.
                        const before = (rng() < 0.75 ? `<${tagPrefix(rng)}${WRAPPER}>` : "") + pieces(rng, below(rng, 4), false);
                        // Straddle mode: the cap is crossed after the first newline inside a later, still-open block,
                        // with no newline after the filler, so the drain boundary must stop at that block's opener.
                        const straddleOpener = `<${tagPrefix(rng)}${INVOKE}${pick(rng, [" ", "\n", " \n"])}name="calculator">`;
                        const straddleBody = `<${PARAMETER} name="operation">${pick(rng, ["a\nb", "x", "\n"])}</${PARAMETER}>`;
                        const straddle = rng() < 0.5 && (straddleOpener + straddleBody).includes("\n")
                            ? `${pick(rng, ["", " "])}${straddleOpener}${straddleBody}</${INVOKE}>`
                            : "";
                        const after = straddle + pieces(rng, (straddle ? 0 : 2) + below(rng, 6), false);
                        const beforeParts = before ? splitAt(before, randomCuts(rng, before)) : [];
                        const target = straddle
                            ? straddle.indexOf("\n") +
                                1 +
                                below(rng, straddle.lastIndexOf("</") - straddle.indexOf("\n"))
                            : undefined;
                        let afterParts = splitAt(after, [...new Set([...randomCuts(rng, after), ...(target ? [target] : [])])].sort((left, right) => left - right));
                        if (afterParts.length < 2) {
                            afterParts = splitAt(after, [Math.max(1, after.length >> 1)]);
                        }
                        if (afterParts.length < 2) {
                            continue;
                        }
                        const fillerBlock = (count) => `<${INVOKE} name="calculator"><${PARAMETER} name="operation">${"F".repeat(count)}` +
                            `</${PARAMETER}></${INVOKE}>${straddle ? "" : "\n"}`;
                        const markerStart = (before + fillerBlock(0)).search(markerPattern);
                        const partEnds = afterParts.map((_, index) => afterParts.slice(0, index + 1).join("").length);
                        const crossing = target !== undefined ? partEnds.indexOf(target) : below(rng, afterParts.length - 1);
                        const receivedBeforeCrossing = afterParts.slice(0, crossing).join("").length;
                        const offset = target !== undefined
                            ? afterParts[crossing].length
                            : 1 + below(rng, afterParts[crossing].length);
                        const fillerCount = cap +
                            1 -
                            (before.length + fillerBlock(0).length - markerStart) -
                            receivedBeforeCrossing -
                            offset;
                        const parts = [...beforeParts, fillerBlock(fillerCount), ...afterParts];
                        const mode = straddle ? "straddle" : "crossing";
                        await report(`${mode} part=${crossing}`, seed, parts, new Set([beforeParts.length]));
                    }
                    expect(failures, summary()).toEqual([]);
                });
            });
        });
        it("returns the original registry name for a tool declared with an encoded name", async () => {
            const systemPrompt = "You are a helpful assistant";
            const originalName = `read\uD800file`;
            // The model echoes the DECLARED name; dispatch must still see the registry name.
            mockLanguageModelChat.sendRequest.mockImplementationOnce(async (_messages, options) => {
                const declaredName = options.tools[0].name;
                return {
                    stream: (async function* () {
                        yield new vscode.LanguageModelToolCallPart("call-1", declaredName, { a: 1 });
                        return;
                    })(),
                    text: (async function* () {
                        yield "";
                        return;
                    })(),
                };
            });
            const tools = [
                {
                    type: "function",
                    function: { name: originalName, description: "d", parameters: { type: "object" } },
                },
            ];
            const chunks = [];
            for await (const chunk of handler.createMessage(systemPrompt, [{ role: "user", content: "hi" }], {
                taskId: "test-task",
                tools,
            })) {
                chunks.push(chunk);
            }
            const declaredName = mockLanguageModelChat.sendRequest.mock.calls[0][1].tools[0].name;
            expect(declaredName).toBe("read_uD800file");
            expect(declaredName).toMatch(/^[\w-]+$/);
            const toolCall = chunks.find((chunk) => chunk.type === "tool_call");
            expect(Array.from({ length: toolCall.name.length }, (_, index) => toolCall.name.charCodeAt(index))).toEqual(Array.from({ length: originalName.length }, (_, index) => originalName.charCodeAt(index)));
        });
        it("round-trips a surrogate-free name that looks like the encoding marker", async () => {
            const systemPrompt = "You are a helpful assistant";
            mockLanguageModelChat.sendRequest.mockImplementationOnce(async (_messages, options) => {
                const declaredName = options.tools[0].name;
                return {
                    stream: (async function* () {
                        yield new vscode.LanguageModelToolCallPart("call-1", declaredName, {});
                        return;
                    })(),
                    text: (async function* () {
                        yield "";
                        return;
                    })(),
                };
            });
            const chunks = [];
            for await (const chunk of handler.createMessage(systemPrompt, [{ role: "user", content: "hi" }], {
                taskId: "test-task",
                tools: [
                    {
                        type: "function",
                        function: { name: "get_uuid", description: "d", parameters: { type: "object" } },
                    },
                ],
            })) {
                chunks.push(chunk);
            }
            expect(mockLanguageModelChat.sendRequest.mock.calls[0][1].tools[0].name).toBe("get_uuuid");
            expect(chunks.find((chunk) => chunk.type === "tool_call")).toMatchObject({ name: "get_uuid" });
        });
        it("preserves an ordinary tool name end to end", async () => {
            const systemPrompt = "You are a helpful assistant";
            mockLanguageModelChat.sendRequest.mockImplementationOnce(async (_messages, options) => {
                const declaredName = options.tools[0].name;
                return {
                    stream: (async function* () {
                        yield new vscode.LanguageModelToolCallPart("call-1", declaredName, {});
                        return;
                    })(),
                    text: (async function* () {
                        yield "";
                        return;
                    })(),
                };
            });
            const tools = [
                {
                    type: "function",
                    function: { name: "get_user", description: "d", parameters: { type: "object" } },
                },
            ];
            const chunks = [];
            for await (const chunk of handler.createMessage(systemPrompt, [{ role: "user", content: "hi" }], {
                taskId: "test-task",
                tools,
            })) {
                chunks.push(chunk);
            }
            expect(mockLanguageModelChat.sendRequest.mock.calls[0][1].tools[0].name).toBe("get_user");
            expect(chunks.find((chunk) => chunk.type === "tool_call")).toMatchObject({ name: "get_user" });
        });
        it("preserves a tool name containing a non-marker u+hex sequence end to end", async () => {
            mockLanguageModelChat.sendRequest.mockImplementationOnce(async (_messages, options) => {
                const declaredName = options.tools[0].name;
                return {
                    stream: (async function* () {
                        yield new vscode.LanguageModelToolCallPart("call-1", declaredName, {});
                        return;
                    })(),
                    text: (async function* () {
                        yield "";
                        return;
                    })(),
                };
            });
            const chunks = [];
            for await (const chunk of handler.createMessage("You are a helpful assistant", [{ role: "user", content: "hi" }], {
                taskId: "test-task",
                tools: [
                    {
                        type: "function",
                        function: { name: "queue1234", description: "d", parameters: { type: "object" } },
                    },
                ],
            })) {
                chunks.push(chunk);
            }
            expect(mockLanguageModelChat.sendRequest.mock.calls[0][1].tools[0].name).toBe("queue1234");
            expect(chunks.find((chunk) => chunk.type === "tool_call")).toMatchObject({ name: "queue1234" });
        });
        describe("system prompt sanitization", () => {
            it("sanitizes lone surrogates in the system prompt", async () => {
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        yield new vscode.LanguageModelTextPart("ok");
                        return;
                    })(),
                    text: (async function* () {
                        yield "ok";
                        return;
                    })(),
                });
                const stream = handler.createMessage("sys\uD800tem", [{ role: "user", content: "hi" }]);
                for await (const _chunk of stream) {
                    // drain
                }
                expect(vscode.LanguageModelChatMessage.Assistant).toHaveBeenCalledWith("sys\uFFFDtem");
            });
            it("sanitizes lone surrogates in tool names, descriptions and nested schema strings", async () => {
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        yield new vscode.LanguageModelTextPart("ok");
                        return;
                    })(),
                    text: (async function* () {
                        yield "ok";
                        return;
                    })(),
                });
                const stream = handler.createMessage("sys", [{ role: "user", content: "hi" }], {
                    taskId: "test-task",
                    tools: [
                        {
                            type: "function",
                            function: {
                                name: "read\uD800file",
                                description: "desc\uDC00ription",
                                parameters: {
                                    type: "object",
                                    properties: { path: { type: "string", description: "p\uD800ath" } },
                                },
                            },
                        },
                        {
                            type: "function",
                            function: { name: "read\uD801file", description: "other" },
                        },
                    ],
                });
                for await (const _chunk of stream) {
                    // drain
                }
                // Index-based so a surrogate pair contributes BOTH of its code units to the assertion.
                const codeUnits = (value) => Array.from({ length: value.length }, (_, index) => value.charCodeAt(index));
                const requestOptions = mockLanguageModelChat.sendRequest.mock.calls[0][1];
                const sentTool = requestOptions.tools[0];
                // Copilot rejects declared tool names that do not match this pattern before sending.
                expect(sentTool.name).toMatch(/^[\w-]+$/);
                expect(codeUnits(sentTool.name)).toEqual(codeUnits("read_uD800file"));
                expect(requestOptions.tools[1].name).toBe("read_uD801file");
                expect(codeUnits(sentTool.description)).toEqual(codeUnits("desc\uFFFDription"));
                const schemaProperties = sentTool.inputSchema.properties;
                expect(codeUnits(schemaProperties.path.description)).toEqual(codeUnits("p\uFFFDath"));
            });
        });
        it("still trims oversized tool_results when the system prompt consumes most of the budget", async () => {
            // A system prompt large enough to drive the raw budget negative; the clamp keeps trimming
            // active for the case where the request is most oversized.
            const systemPrompt = "S".repeat(handler.getCondenseContextWindow() * 3);
            const messages = [
                {
                    role: "user",
                    content: [{ type: "text", text: "hi" }],
                },
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "t1", name: "some_tool", input: { a: 1 } }],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "t1", content: "X".repeat(50_000) }],
                },
            ];
            // No sendRequest response is queued: the request must be refused before it is sent, and a
            // queued-but-unconsumed response would leak into later tests.
            // The clamped floor cannot be met once the tool_result bottoms out at its minimum, so the
            // request must be refused rather than sent over-window (which orphans the tool_result).
            const stream = handler.createMessage(systemPrompt, messages, { taskId: "test-task" });
            let refusal;
            try {
                for await (const _chunk of stream) {
                    // drain
                }
            }
            catch (error) {
                refusal = error;
            }
            const message = refusal?.message ?? "";
            expect(message).toMatch(/too large for this model's context window/);
            // The reported figure proves trimming ran: without it the estimate would still carry the
            // full 50,000-char tool_result.
            const reported = Number(message.match(/estimated ([\d,]+) characters/)?.[1]?.replace(/,/g, ""));
            expect(reported).toBeLessThan(10_000);
            expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled();
        });
        it("refuses a request that exceeds a small positive raw budget below the trimming floor", async () => {
            // The clamp to MIN_TOOL_RESULT_CHARS only keeps trimming productive; admission must still
            // respect the raw budget, otherwise a conversation between the raw budget and the floor is
            // sent over-window. Sized so the remaining content exceeds the raw budget but stays under
            // the floor, and so no tool_result is large enough for trimming to shrink anything.
            const targetRawBudgetChars = 1000;
            const systemPrompt = "S".repeat(Math.floor(handler.getCondenseContextWindow() * 0.8 * 3) - targetRawBudgetChars);
            const messages = [
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "t1", name: "some_tool", input: { a: 1 } }],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "t1", content: "X".repeat(1999) }],
                },
            ];
            // No sendRequest response is queued: refusal must happen before the request is sent.
            const stream = handler.createMessage(systemPrompt, messages, { taskId: "test-task" });
            await expect((async () => {
                for await (const _chunk of stream) {
                    // drain
                }
            })()).rejects.toThrow(/too large for this model's context window/);
            expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled();
        });
        it("refuses with an error the task recognises as a context-window failure", async () => {
            // Asserted through the real detector: without a recognised shape the task takes its
            // generic retry path and re-sends the same over-window history instead of condensing.
            const systemPrompt = "S".repeat(handler.getCondenseContextWindow() * 3);
            const messages = [
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "t1", name: "some_tool", input: { a: 1 } }],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "t1", content: "X".repeat(50_000) }],
                },
            ];
            const stream = handler.createMessage(systemPrompt, messages, { taskId: "test-task" });
            const refusal = await (async () => {
                try {
                    for await (const _chunk of stream) {
                        // drain
                    }
                }
                catch (error) {
                    return error;
                }
                throw new Error("expected the request to be refused");
            })();
            expect(checkContextWindowExceededError(refusal)).toBe(true);
        });
        it("sends a request that fits within a small positive raw budget", async () => {
            const targetRawBudgetChars = 1000;
            const systemPrompt = "S".repeat(Math.floor(handler.getCondenseContextWindow() * 0.8 * 3) - targetRawBudgetChars);
            const messages = [
                {
                    role: "user",
                    content: [{ type: "text", text: "Y".repeat(500) }],
                },
            ];
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("ok");
                    return;
                })(),
                text: (async function* () {
                    yield "ok";
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages, { taskId: "test-task" });
            const chunks = await collectStream(stream);
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalled();
            expect(chunks).toContainEqual({ type: "text", text: "ok" });
        });
        it("sends the request when trimming brings the conversation back under budget", async () => {
            const messages = [
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "t1", name: "some_tool", input: { a: 1 } }],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "t1", content: "X".repeat(500_000) }],
                },
            ];
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("ok");
                    return;
                })(),
                text: (async function* () {
                    yield "ok";
                    return;
                })(),
            });
            const stream = handler.createMessage("system", messages, { taskId: "test-task" });
            for await (const _chunk of stream) {
                // drain
            }
            const sent = JSON.stringify(mockLanguageModelChat.sendRequest.mock.calls[0][0]);
            expect(sent).toContain("characters truncated");
            expect(sent).not.toContain("X".repeat(400_000));
        });
        it("sends an oversized request untouched when the context window resolves to zero", async () => {
            // A non-positive window disables the budget gate entirely: no trimming and no refusal, even
            // for a conversation far larger than any window. The mutants that force the gate open must
            // refuse here (the tool_result cannot shrink below its floor against a non-positive raw
            // budget), so asserting the send is what distinguishes them.
            vi.spyOn(handler, "getCondenseContextWindow").mockReturnValue(0);
            const messages = [
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "t1", name: "some_tool", input: { a: 1 } }],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "t1", content: "X".repeat(5_000) }],
                },
            ];
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("ok");
                    return;
                })(),
                text: (async function* () {
                    yield "ok";
                    return;
                })(),
            });
            const stream = handler.createMessage("system", messages, { taskId: "test-task" });
            const chunks = await collectStream(stream);
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalled();
            expect(chunks).toContainEqual({ type: "text", text: "ok" });
        });
        it("reports the exact raw budget and pairing warning when refusing a request", async () => {
            // The refusal message carries the RAW (unclamped) budget: asserting the full text pins the
            // budget arithmetic (window * 0.8 * 3 - systemPrompt.length) and both message fragments,
            // which the looser regex assertions in the other refusal tests do not cover.
            const contextWindow = handler.getCondenseContextWindow();
            const targetRawBudgetChars = 1_000;
            const systemPrompt = "S".repeat(Math.floor(contextWindow * 0.8 * 3) - targetRawBudgetChars);
            const messages = [
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "t1", name: "some_tool", input: { a: 1 } }],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "t1", content: "X".repeat(1_999) }],
                },
            ];
            const stream = handler.createMessage(systemPrompt, messages, { taskId: "test-task" });
            await expect((async () => {
                for await (const _chunk of stream) {
                    // drain
                }
            })()).rejects.toThrow("Zoo Code <Language Model API>: The request is too large for this model's context window " +
                "(estimated 2,006 characters against a budget of 1,000), and it cannot be reduced further without " +
                "breaking tool-call pairing. Condense the conversation or start a new task.");
            expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled();
        });
        it("reports the exact raw budget when the tool schema consumes part of it", async () => {
            // The raw budget subtracts the serialized tool schema: with no tools the -toolSchema
            // operator is equivalent to +toolSchema, so pin the figure with a non-empty schema. The
            // mutant that flips it inflates the reported budget by twice the schema size.
            const contextWindow = handler.getCondenseContextWindow();
            const targetRawBudgetChars = 1_000;
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "calculator",
                        description: "A simple calculator",
                        parameters: {
                            type: "object",
                            properties: {
                                operation: { type: "string" },
                                numbers: { type: "array", items: { type: "number" } },
                            },
                        },
                    },
                },
            ];
            const toolSchemaChars = JSON.stringify(tools).length;
            const systemPrompt = "S".repeat(Math.floor(contextWindow * 0.8 * 3) - targetRawBudgetChars - toolSchemaChars);
            const messages = [
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "t1", name: "some_tool", input: { a: 1 } }],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "t1", content: "X".repeat(1_999) }],
                },
            ];
            const stream = handler.createMessage(systemPrompt, messages, { taskId: "test-task", tools });
            await expect((async () => {
                for await (const _chunk of stream) {
                    // drain
                }
            })()).rejects.toThrow("(estimated 2,006 characters against a budget of 1,000), and it cannot be reduced further without " +
                "breaking tool-call pairing.");
            expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled();
        });
        it("sends a request whose trimmed size equals the raw budget exactly", async () => {
            // Admission is strict: a conversation that lands exactly on the raw budget fits, so the
            // request must be sent. The >= mutant refuses exactly this boundary, which is the
            // off-by-one this test exists to catch.
            // Use a window whose 0.8 * 3 char budget is a whole number (a multiple of 5 tokens lands
            // on whole characters): with a fractional budget the exact-equality request cannot be
            // expressed in character units, and both the > check and a >= mutant would admit it.
            const family = handler["client"]?.family ?? defaultOptions.vsCodeLmModelSelector?.family;
            const staticModel = (family && vscodeLlmModels[family]) ||
                vscodeLlmModels[vscodeLlmDefaultModelId];
            const originalMaxInputTokens = staticModel.maxInputTokens;
            try {
                ;
                staticModel.maxInputTokens = 128_000;
                const contextWindow = handler.getCondenseContextWindow();
                expect(contextWindow * 0.8 * 3).toBe(307_200);
                const targetRawBudgetChars = 1_000;
                const systemPrompt = "S".repeat(contextWindow * 0.8 * 3 - targetRawBudgetChars);
                const messages = [
                    {
                        role: "user",
                        content: [{ type: "text", text: "Y".repeat(targetRawBudgetChars) }],
                    },
                ];
                mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                    stream: (async function* () {
                        yield new vscode.LanguageModelTextPart("ok");
                        return;
                    })(),
                    text: (async function* () {
                        yield "ok";
                        return;
                    })(),
                });
                const stream = handler.createMessage(systemPrompt, messages, { taskId: "test-task" });
                const chunks = await collectStream(stream);
                expect(mockLanguageModelChat.sendRequest).toHaveBeenCalled();
                expect(chunks).toContainEqual({ type: "text", text: "ok" });
            }
            finally {
                ;
                staticModel.maxInputTokens = originalMaxInputTokens;
            }
        });
        it("should handle native tool calls when tools are provided", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                {
                    role: "user",
                    content: "Calculate 2+2",
                },
            ];
            const toolCallData = {
                name: "calculator",
                arguments: { operation: "add", numbers: [2, 2] },
                callId: "call-1",
            };
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "calculator",
                        description: "A simple calculator",
                        parameters: {
                            type: "object",
                            properties: {
                                operation: { type: "string" },
                                numbers: { type: "array", items: { type: "number" } },
                            },
                        },
                    },
                },
            ];
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelToolCallPart(toolCallData.callId, toolCallData.name, toolCallData.arguments);
                    return;
                })(),
                text: (async function* () {
                    yield JSON.stringify({ type: "tool_call", ...toolCallData });
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools,
            });
            const chunks = [];
            for await (const chunk of stream) {
                chunks.push(chunk);
            }
            expect(chunks).toHaveLength(2); // Tool call chunk + usage chunk
            expect(chunks[0]).toEqual({
                type: "tool_call",
                id: toolCallData.callId,
                name: toolCallData.name,
                arguments: JSON.stringify(toolCallData.arguments),
            });
        });
        it("should pass tools to request options when tools are provided", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                {
                    role: "user",
                    content: "Calculate 2+2",
                },
            ];
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "calculator",
                        description: "A simple calculator",
                        parameters: {
                            type: "object",
                            properties: {
                                operation: { type: "string" },
                            },
                        },
                    },
                },
            ];
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Result: 4");
                    return;
                })(),
                text: (async function* () {
                    yield "Result: 4";
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools,
            });
            const chunks = [];
            for await (const chunk of stream) {
                chunks.push(chunk);
            }
            // Verify sendRequest was called with tools in options
            // Note: normalizeToolSchema adds additionalProperties: false for JSON Schema 2020-12 compliance
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({
                tools: [
                    {
                        name: "calculator",
                        description: "A simple calculator",
                        inputSchema: {
                            type: "object",
                            properties: {
                                operation: { type: "string" },
                            },
                            additionalProperties: false,
                        },
                    },
                ],
            }), expect.anything());
        });
        it("should handle errors", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            mockLanguageModelChat.sendRequest.mockRejectedValueOnce(new Error("API Error"));
            await expect(handler.createMessage(systemPrompt, messages).next()).rejects.toThrow("API Error");
        });
        it("should brand the LM authorization justification as Zoo Code", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Hi");
                    return;
                })(),
                text: (async function* () {
                    yield "Hi";
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages);
            for await (const _chunk of stream) {
                // drain
            }
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({
                justification: "Zoo Code would like to use 'Test Model' from 'test-vendor', Click 'Allow' to proceed.",
            }), expect.anything());
        });
        it("should throw the shared canonical abort when request is cancelled", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            mockLanguageModelChat.sendRequest.mockRejectedValueOnce(new vscode.CancellationError());
            await expect(handler.createMessage(systemPrompt, messages).next()).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
        });
        it("should reject with an AbortError when the external signal is already aborted", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const controller = new AbortController();
            controller.abort();
            const meta = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const stream = handler.createMessage(systemPrompt, messages, meta);
            await expect(stream.next()).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            // No host request is started for an already-aborted signal.
            expect(mockLanguageModelChat.sendRequest).not.toHaveBeenCalled();
        });
        it("should reject with an AbortError when the request is cancelled during the final output-token count", async () => {
            // The post-count guard covers the window between the completion check and the usage
            // chunk: a cancellation that lands inside the host token count must still reject.
            const controller = new AbortController();
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("ok");
                    return;
                })(),
                text: (async function* () {
                    yield "ok";
                    return;
                })(),
            });
            // The host counts the output text after streaming: abort when that count runs.
            const originalCountTokens = mockLanguageModelChat.countTokens.getMockImplementation();
            mockLanguageModelChat.countTokens.mockImplementation(async (...args) => {
                if (String(args[0] ?? "").includes("ok")) {
                    controller.abort();
                }
                return 1;
            });
            const stream = handler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            await expect(collectStream(stream)).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            if (originalCountTokens) {
                mockLanguageModelChat.countTokens.mockImplementation(originalCountTokens);
            }
        });
        it("should reject with an AbortError when the external signal aborts during client initialization", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            // Gate model selection so the generator waits inside getClient(): the
            // cancellation token source and the abort-bridge listener are established
            // before this window, and the finally cleanup covers the getClient() await.
            let releaseClient = () => { };
            const clientGate = new Promise((resolve) => {
                releaseClient = resolve;
            });
            vscode.lm.selectChatModels.mockImplementation(() => clientGate.then(() => [{ ...mockLanguageModelChat }]));
            handler["client"] = null;
            const controller = new AbortController();
            const addEventListenerSpy = vi.spyOn(controller.signal, "addEventListener");
            const removeEventListenerSpy = vi.spyOn(controller.signal, "removeEventListener");
            const meta = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const stream = handler.createMessage(systemPrompt, messages, meta);
            const firstChunk = stream.next();
            // Release the client, then abort before the next microtask can reach
            // countTokens/sendRequest.
            releaseClient();
            controller.abort();
            await expect(firstChunk).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            // The abort landed after client initialization, so no host request started
            // and no input tokens were counted (the post-init re-check bails first).
            expect(handler["client"]).not.toBeNull();
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(0);
            expect(mockLanguageModelChat.countTokens).toHaveBeenCalledTimes(0);
            // The local token source was cancelled for the request that never started,
            // and the abort-bridge listener was removed by the finally covering the
            // initialization window.
            expect(tokenSourceInstance().cancel).toHaveBeenCalled();
            expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);
            // The cleanup must detach the exact callback the bridge registered: a
            // wrong listener identity would leave the bridge attached to a dead
            // request and leak it into later ones.
            const abortRegistrations = addEventListenerSpy.mock.calls.filter(([event]) => event === "abort");
            expect(abortRegistrations).toHaveLength(1);
            expect(removeEventListenerSpy).toHaveBeenCalledWith("abort", abortRegistrations[0][1]);
        });
        it("should bridge a mid-flight external abort to the request cancellation token", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            let releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                releaseStream = resolve;
            });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    await streamGate;
                    yield new vscode.LanguageModelTextPart("Hello");
                })(),
                text: (async function* () {
                    await streamGate;
                    yield "Hello";
                })(),
            });
            const controller = new AbortController();
            const meta = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const stream = handler.createMessage(systemPrompt, messages, meta);
            const firstChunk = stream.next();
            await vi.waitFor(() => expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(1));
            // Abort the external signal while the request is in flight, then let the
            // (token-agnostic) mock stream finish. The late abort must stop the stream
            // instead of yielding stale chunks.
            controller.abort();
            releaseStream();
            await expect(firstChunk).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            // The bridge relayed the abort to the request cancellation token.
            const tokenSource = tokenSourceInstance();
            expect(tokenSource.cancel).toHaveBeenCalled();
            // The cancellation must reach the host through the very token handed
            // to sendRequest: passing a fresh token would leave the host request
            // live while the local source looks cancelled.
            expect(mockLanguageModelChat.sendRequest.mock.calls[0]?.[2]).toBe(tokenSource.token);
        });
        it("should attach and detach the abort bridge listener around the request", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Hello");
                })(),
                text: (async function* () {
                    yield "Hello";
                })(),
            });
            const controller = new AbortController();
            const addEventListenerSpy = vi.spyOn(controller.signal, "addEventListener");
            const removeEventListenerSpy = vi.spyOn(controller.signal, "removeEventListener");
            const meta = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const stream = handler.createMessage(systemPrompt, messages, meta);
            for await (const _chunk of stream) {
                // drain
            }
            expect(addEventListenerSpy).toHaveBeenCalledTimes(1);
            expect(addEventListenerSpy).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
            expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);
            expect(removeEventListenerSpy).toHaveBeenCalledWith("abort", addEventListenerSpy.mock.calls[0][1]);
        });
        it("should reject with the canonical AbortError when only the external signal aborts", async () => {
            // Parity with the completePrompt signal-only case: neutralise the bridged token
            // cancel so only externalAbortSignal.aborted is true, then end the stream quietly.
            let releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                releaseStream = resolve;
            });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    await streamGate;
                    yield* [];
                })(),
                text: (async function* () {
                    await streamGate;
                    yield* [];
                })(),
            });
            const controller = new AbortController();
            const stream = handler.createMessage("system", [{ role: "user", content: "hi" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const firstChunk = stream.next();
            await vi.waitFor(() => expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(1));
            tokenSourceInstance().cancel.mockImplementation(() => { });
            controller.abort();
            expect(tokenSourceInstance().token.isCancellationRequested).toBe(false);
            releaseStream();
            await expect(firstChunk).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
        });
        it("should cancel the request token when the consumer stops consuming early", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            // The mock stream yields one chunk and then stays pending, so the host
            // request is still in flight when the consumer gives up.
            let _releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                _releaseStream = resolve;
            });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Hello");
                    await streamGate;
                })(),
                text: (async function* () {
                    yield "Hello";
                    await streamGate;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages);
            await stream.next();
            // Stop consuming before the stream finishes: the premature closure must
            // cancel the request token so the host stops the request (dispose alone
            // frees resources without cancelling).
            // (the AsyncGenerator type requires the return value argument)
            await stream.return(undefined);
            const tokenSource = tokenSourceInstance();
            expect(tokenSource.cancel).toHaveBeenCalled();
            expect(tokenSource.dispose).toHaveBeenCalled();
        });
        it("should report the canonical abort error and cancel the token twice when the external signal is already aborted", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const controller = new AbortController();
            controller.abort();
            const meta = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const stream = handler.createMessage(systemPrompt, messages, meta);
            await expect(stream.next()).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(0);
            // The pre-check and the finally each cancel the request token; the
            // already-aborted signal cannot fire the bridge listener a second time.
            expect(tokenSourceInstance().cancel).toHaveBeenCalledTimes(2);
        });
        it("should fail fast before client initialization when the external signal is already aborted", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            handler["client"] = null;
            const selectCallsBefore = vscode.lm.selectChatModels.mock.calls.length;
            const controller = new AbortController();
            controller.abort();
            const meta = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const stream = handler.createMessage(systemPrompt, messages, meta);
            await expect(stream.next()).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            // The pre-abort short-circuit runs before getClient(): the host is never contacted.
            expect(vscode.lm.selectChatModels.mock.calls.length).toBe(selectCallsBefore);
        });
        it("should cancel the request token synchronously when the external signal aborts during client initialization", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            let releaseClient = () => { };
            const clientGate = new Promise((resolve) => {
                releaseClient = resolve;
            });
            vscode.lm.selectChatModels.mockImplementation(() => clientGate.then(() => [{ ...mockLanguageModelChat }]));
            handler["client"] = null;
            // Consume the beforeEach's queued selectChatModels value so the request's
            // own client lookup is the one that parks on the gate above.
            await vscode.lm.selectChatModels();
            const selectCallsBefore = vscode.lm.selectChatModels.mock.calls.length;
            const controller = new AbortController();
            const meta = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const stream = handler.createMessage(systemPrompt, messages, meta);
            const firstChunk = stream.next();
            await vi.waitFor(() => expect(vscode.lm.selectChatModels.mock.calls.length).toBe(selectCallsBefore + 1));
            releaseClient();
            controller.abort();
            // The abort bridge must cancel the request token synchronously on
            // controller.abort(): the generator is still suspended inside getClient(),
            // so the post-init re-check and the finally have not run yet.
            expect(tokenSourceInstance().token.isCancellationRequested).toBe(true);
            await expect(firstChunk).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            // Bridge + post-init re-check + finally each cancel the request token.
            expect(tokenSourceInstance().cancel).toHaveBeenCalledTimes(3);
        });
        it("should report the canonical abort error when client initialization fails while the external signal aborts", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            let rejectClient = () => { };
            const clientGate = new Promise((_resolve, reject) => {
                rejectClient = reject;
            });
            vscode.lm.selectChatModels.mockImplementation(() => clientGate.then(() => [{ ...mockLanguageModelChat }]));
            handler["client"] = null;
            // Consume the beforeEach's queued selectChatModels value so the request's
            // own client lookup is the one that parks on the gate above.
            await vscode.lm.selectChatModels();
            const selectCallsBefore = vscode.lm.selectChatModels.mock.calls.length;
            const controller = new AbortController();
            const meta = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const stream = handler.createMessage(systemPrompt, messages, meta);
            const firstChunk = stream.next();
            await vi.waitFor(() => expect(vscode.lm.selectChatModels.mock.calls.length).toBe(selectCallsBefore + 1));
            // The signal aborts while client initialization is failing: the canonical
            // abort error must win over the original client-initialization error.
            controller.abort();
            rejectClient(new Error("network down"));
            await expect(firstChunk).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
        });
        it("should brand host cancellation errors with the AbortError name", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            mockLanguageModelChat.sendRequest.mockRejectedValueOnce(new vscode.CancellationError());
            await expect(handler.createMessage(systemPrompt, messages).next()).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
        });
        it("should preserve message content in the host request", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Hello!");
                    return;
                })(),
                text: (async function* () {
                    yield "Hello!";
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages);
            for await (const _chunk of stream) {
                // drain
            }
            // The host request must receive the system prompt followed by the
            // converted conversation messages, with content preserved.
            const requestMessages = mockLanguageModelChat.sendRequest.mock
                .calls[0][0];
            expect(requestMessages).toHaveLength(2);
            expect(requestMessages[0].role).toBe("assistant");
            expect(requestMessages[1].role).toBe("user");
            const textValues = (content) => typeof content === "string"
                ? [content]
                : content.map((part) => part.value);
            expect(textValues(requestMessages[0].content)).toEqual([systemPrompt]);
            expect(textValues(requestMessages[1].content)).toEqual(["Hello"]);
        });
        it("should release the request cancellation slot when the request completes", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Hello!");
                    return;
                })(),
                text: (async function* () {
                    yield "Hello!";
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages);
            for await (const _chunk of stream) {
                // drain
            }
            // The finally must clear the slot once the request is done so the next
            // request (or dispose) does not see a stale token source.
            expect(handler["currentRequestCancellation"]).toBeNull();
        });
        it("should keep the new request's cancellation source when a previous request finishes", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const gateA = new Promise(() => { });
            const gateB = new Promise(() => { });
            // Each response yields one chunk before parking so a later .return() settles;
            // a generator parked inside an inner await would defer the return indefinitely.
            mockLanguageModelChat.sendRequest
                .mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("A1");
                    await gateA;
                    yield new vscode.LanguageModelTextPart("A2");
                })(),
                text: (async function* () {
                    yield "A1";
                    await gateA;
                    yield "A2";
                })(),
            })
                .mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("B1");
                    await gateB;
                    yield new vscode.LanguageModelTextPart("B2");
                })(),
                text: (async function* () {
                    yield "B1";
                    await gateB;
                    yield "B2";
                })(),
            });
            const streamA = handler.createMessage(systemPrompt, messages);
            const firstChunkA = await streamA.next();
            expect(firstChunkA.value).toEqual({ type: "text", text: "A1" });
            // A second overlapping request establishes its own cancellation source;
            // its ensureCleanState() synchronously cancels the first request's token.
            const streamB = handler.createMessage(systemPrompt, messages);
            const firstChunkB = await streamB.next();
            expect(firstChunkB.value).toEqual({ type: "text", text: "B1" });
            const sourceB = tokenSourceInstance(1);
            expect(handler["currentRequestCancellation"]).toBe(sourceB);
            // Stopping the first request early must not clear the second request's
            // source: only a request that still owns the slot may release it.
            await streamA.return(undefined);
            expect(handler["currentRequestCancellation"]).toBe(sourceB);
            await streamB.return(undefined);
            expect(handler["currentRequestCancellation"]).toBeNull();
        });
        it("should stop yielding stale chunks when a newer request supersedes it mid-stream", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => { });
            let releaseA = () => { };
            const streamAGate = new Promise((resolve) => {
                releaseA = resolve;
            });
            mockLanguageModelChat.sendRequest
                .mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("A1");
                    await streamAGate;
                    yield new vscode.LanguageModelTextPart("A2");
                })(),
                text: (async function* () {
                    yield "A1";
                    await streamAGate;
                    yield "A2";
                })(),
            })
                .mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("B1");
                })(),
                text: (async function* () {
                    yield "B1";
                })(),
            });
            const streamA = handler.createMessage(systemPrompt, messages);
            const firstChunkA = await streamA.next();
            expect(firstChunkA.value).toEqual({ type: "text", text: "A1" });
            // A second overlapping request supersedes the first one: its
            // ensureCleanState() cancels A's token while A is parked between host chunks.
            const streamB = handler.createMessage(systemPrompt, messages);
            const firstChunkB = await streamB.next();
            expect(firstChunkB.value).toEqual({ type: "text", text: "B1" });
            expect(tokenSourceInstance(0).token.isCancellationRequested).toBe(true);
            releaseA();
            // The per-chunk re-check must abort A instead of yielding A2's stale chunk;
            // the external signal was never involved, so only the token check can see it.
            await expect(streamA.next()).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            await streamB.return(undefined);
            expect(handler["currentRequestCancellation"]).toBeNull();
            consoleErrorSpy.mockRestore();
        });
        it("should reject with an AbortError when a newer request supersedes during input token counting", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            // Request A carries no external signal: only the request-local token can
            // observe the supersession, so this pins the post-count token check.
            const releases = [];
            mockLanguageModelChat.countTokens.mockImplementation(async () => {
                await new Promise((resolve) => {
                    releases.push(resolve);
                });
                return 0;
            });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("B1");
                })(),
                text: (async function* () {
                    yield "B1";
                })(),
            });
            const streamA = handler.createMessage(systemPrompt, messages);
            const firstA = streamA.next();
            await vi.waitFor(() => expect(mockLanguageModelChat.countTokens).toHaveBeenCalled());
            // A newer request supersedes A: its ensureCleanState() cancels A's token
            // while A is parked inside countTokens.
            const streamB = handler.createMessage(systemPrompt, messages);
            const firstB = streamB.next();
            await vi.waitFor(() => expect(tokenSourceInstance(0).token.isCancellationRequested).toBe(true));
            for (const release of releases) {
                release();
            }
            // A must bail at the post-count check: it never reaches the host call,
            // so the only sendRequest is B's.
            await expect(firstA).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(1);
            await streamB.return(undefined);
            await firstB;
        });
        it("should reject with an AbortError when the external signal aborts before a quiet stream end", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const controller = new AbortController();
            let releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                releaseStream = resolve;
            });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Partial text");
                    await streamGate;
                    return; // Quiet end: no chunk and no throw after the abort.
                })(),
                text: (async function* () {
                    yield "Partial text";
                    await streamGate;
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages, makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const firstChunk = await stream.next();
            expect(firstChunk.value).toEqual({ type: "text", text: "Partial text" });
            // The caller aborts while the host stream is parked; the host then ends quietly.
            controller.abort();
            releaseStream();
            // The post-loop guard must reject with the canonical abort instead of
            // counting output tokens and yielding a usage chunk for the partial text.
            await expect(stream.next()).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
        });
        it("should reject with the canonical abort instead of flushing pending salvage after a quiet post-abort stream end", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const controller = new AbortController();
            let releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                releaseStream = resolve;
            });
            const leaked = '<function_calls><invoke name="calculator"><parameter name="operation">add</parameter></invoke></function_calls>';
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    // A complete leaked tool-call block: the salvage path buffers it
                    // whole, so nothing is yielded while it is held.
                    yield new vscode.LanguageModelTextPart(leaked);
                    await streamGate;
                    return; // Quiet end: no chunk and no throw after the abort.
                })(),
                text: (async function* () {
                    yield leaked;
                    await streamGate;
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages, makeCreateMessageMetadata({
                abortSignal: controller.signal,
                tools: [
                    {
                        type: "function",
                        function: {
                            name: "calculator",
                            description: "A simple calculator",
                            parameters: { type: "object", properties: { operation: { type: "string" } } },
                        },
                    },
                ],
            }));
            const firstChunk = stream.next();
            await vi.waitFor(() => expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(1));
            // The caller aborts while the salvage buffer is still pending; the host
            // then ends the stream quietly.
            controller.abort();
            releaseStream();
            // The post-loop guard must reject before flushSalvage can emit the
            // buffered tool call: if the guard and the flush swapped places,
            // firstChunk would resolve with a tool_call chunk instead of rejecting.
            await expect(firstChunk).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
        });
        it("should reject with an AbortError when a superseded request's stream ends quietly", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => { });
            let releaseA = () => { };
            const streamAGate = new Promise((resolve) => {
                releaseA = resolve;
            });
            mockLanguageModelChat.sendRequest
                .mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("A1");
                    await streamAGate;
                    return; // Quiet end after supersession.
                })(),
                text: (async function* () {
                    yield "A1";
                    await streamAGate;
                    return;
                })(),
            })
                .mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("B1");
                })(),
                text: (async function* () {
                    yield "B1";
                })(),
            });
            const streamA = handler.createMessage(systemPrompt, messages);
            const firstChunkA = await streamA.next();
            expect(firstChunkA.value).toEqual({ type: "text", text: "A1" });
            // B supersedes A: ensureCleanState() cancels A's token while A is parked
            // between host chunks; the host stream then ends without yielding.
            const streamB = handler.createMessage(systemPrompt, messages);
            const firstChunkB = await streamB.next();
            expect(firstChunkB.value).toEqual({ type: "text", text: "B1" });
            expect(tokenSourceInstance(0).token.isCancellationRequested).toBe(true);
            releaseA();
            // The external signal was never involved, so only the token check in the
            // post-loop guard can turn the quiet end into the canonical abort.
            await expect(streamA.next()).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            await streamB.return(undefined);
            expect(handler["currentRequestCancellation"]).toBeNull();
            consoleErrorSpy.mockRestore();
        });
        it("should abort before sendRequest when the external signal fires while counting input tokens", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const controller = new AbortController();
            // The host's token-counting call is in flight when the caller aborts; the
            // bridge cancels the request token during the count, so the post-counting
            // check must stop the request before sendRequest is invoked.
            mockLanguageModelChat.countTokens.mockImplementationOnce(async () => {
                controller.abort();
                return 10;
            });
            const meta = makeCreateMessageMetadata({ abortSignal: controller.signal });
            const stream = handler.createMessage(systemPrompt, messages, meta);
            await expect(stream.next()).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            // The post-counting check must stop the request before the host is invoked.
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(0);
            expect(tokenSourceInstance().cancel).toHaveBeenCalled();
        });
        it("should abort a superseded request before counting tokens when superseded during client initialization", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            // Distinct per-request clients so A's host calls can be attributed to A
            // alone; B proceeds on its own client and must not pollute A's counters.
            const clientA = { ...mockLanguageModelChat, sendRequest: vi.fn(), countTokens: vi.fn() };
            const clientB = { ...mockLanguageModelChat, sendRequest: vi.fn(), countTokens: vi.fn(async () => 0) };
            clientB.sendRequest.mockResolvedValue({
                stream: (async function* () { })(),
                text: (async function* () { })(),
            });
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => { });
            let releaseA = () => { };
            const gateA = new Promise((resolve) => {
                releaseA = resolve;
            });
            let releaseB = () => { };
            const gateB = new Promise((resolve) => {
                releaseB = resolve;
            });
            // Gate each client-initialization lookup deterministically. mockReset() drops
            // any mockImplementationOnce entries left behind by earlier tests (clearAllMocks
            // does not clear the once-queue); a stale entry would otherwise consume A's
            // lookup and hand B the wrong gate.
            const selectChatModels = vscode.lm.selectChatModels;
            selectChatModels.mockReset();
            let lookup = 0;
            selectChatModels.mockImplementation(() => {
                const k = lookup++;
                if (k === 0) {
                    return gateA.then(() => [clientA]);
                }
                if (k === 1) {
                    return gateB.then(() => [clientB]);
                }
                return Promise.resolve([mockLanguageModelChat]);
            });
            handler["client"] = null;
            // A parks inside getClient() on gateA.
            const streamA = handler.createMessage(systemPrompt, messages);
            const nextA = streamA.next();
            // B's ensureCleanState() synchronously cancels A's token; B parks on gateB.
            const streamB = handler.createMessage(systemPrompt, messages);
            const nextB = streamB.next();
            expect(tokenSourceInstance(0).token.isCancellationRequested).toBe(true);
            // Release A so it resumes into the post-init guard, which must see the
            // cancelled token and abort A before it counts tokens or invokes the host.
            releaseA();
            await expect(nextA).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            // Supersession must stop A before any host work: A never counted tokens or
            // invoked the host.
            expect(clientA.countTokens).not.toHaveBeenCalled();
            expect(clientA.sendRequest).not.toHaveBeenCalled();
            // Release B so it runs to completion on clientB (empty stream), draining
            // the request slot so afterEach's dispose() finds a clean handler.
            releaseB();
            await nextB;
            await streamB.next();
            expect(handler["currentRequestCancellation"]).toBeNull();
            consoleErrorSpy.mockRestore();
        });
        it("should normalize a superseded request's client-initialization failure to AbortError", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            // B proceeds on its own client and must not pollute A's counters.
            const clientB = { ...mockLanguageModelChat, sendRequest: vi.fn(), countTokens: vi.fn(async () => 0) };
            clientB.sendRequest.mockResolvedValue({
                stream: (async function* () { })(),
                text: (async function* () { })(),
            });
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => { });
            let rejectA = () => { };
            const gateA = new Promise((_resolve, reject) => {
                rejectA = reject;
            });
            let releaseB = () => { };
            const gateB = new Promise((resolve) => {
                releaseB = resolve;
            });
            // Gate each client-initialization lookup deterministically (see the
            // supersession test above for why mockReset() is required here).
            const selectChatModels = vscode.lm.selectChatModels;
            selectChatModels.mockReset();
            let lookup = 0;
            selectChatModels.mockImplementation(() => {
                const k = lookup++;
                if (k === 0) {
                    return gateA;
                }
                if (k === 1) {
                    return gateB.then(() => [clientB]);
                }
                return Promise.resolve([mockLanguageModelChat]);
            });
            handler["client"] = null;
            // A parks inside getClient() on gateA.
            const streamA = handler.createMessage(systemPrompt, messages);
            const nextA = streamA.next();
            // B's ensureCleanState() synchronously cancels A's token.
            const streamB = handler.createMessage(systemPrompt, messages);
            const nextB = streamB.next();
            expect(tokenSourceInstance(0).token.isCancellationRequested).toBe(true);
            // A's client initialization fails while A is already superseded: the
            // catch path must normalize this to AbortError the way completePrompt
            // does through isAborted() (which includes the token state) instead of
            // leaking the wrapped client-creation error.
            rejectA(new Error("boom"));
            await expect(nextA).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            // Release B so it runs to completion on clientB (empty stream), draining
            // the request slot so afterEach's dispose() finds a clean handler.
            releaseB();
            await nextB;
            await streamB.next();
            expect(handler["currentRequestCancellation"]).toBeNull();
            consoleErrorSpy.mockRestore();
        });
        it("should throw a Zoo Code branded error on stream error with error-like object", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => { });
            mockLanguageModelChat.sendRequest.mockRejectedValueOnce({ code: "STREAM_ERROR", details: "broken" });
            await expect(handler.createMessage(systemPrompt, messages).next()).rejects.toThrow("Zoo Code <Language Model API>: Response stream error:");
            expect(consoleErrorSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Stream error object:", expect.stringContaining("STREAM_ERROR"));
            consoleErrorSpy.mockRestore();
        });
        it("should log Zoo Code branded warning for unknown chunk type in stream", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => { });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    // Yield an unknown chunk type (not TextPart, not ToolCallPart)
                    yield { type: "unknown", foo: "bar" };
                    return;
                })(),
                text: (async function* () {
                    yield "";
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages);
            for await (const _chunk of stream) {
                // drain
            }
            expect(consoleWarnSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Unknown chunk type received:", expect.objectContaining({ type: "unknown" }));
            consoleWarnSpy.mockRestore();
        });
        it("should log Zoo Code branded warning for invalid text part value", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => { });
            // Create a TextPart with a non-string value (number)
            const badTextPart = new vscode.LanguageModelTextPart(42);
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield badTextPart;
                    return;
                })(),
                text: (async function* () {
                    yield "";
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages);
            for await (const _chunk of stream) {
                // drain
            }
            expect(consoleWarnSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Invalid text part value received:", 42);
            consoleWarnSpy.mockRestore();
        });
        it("should log Zoo Code branded warning for invalid tool callId", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => { });
            // Create a ToolCallPart with a non-string callId
            const badToolCall = new vscode.LanguageModelToolCallPart(123, "valid-name", {});
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield badToolCall;
                    return;
                })(),
                text: (async function* () {
                    yield "";
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages);
            for await (const _chunk of stream) {
                // drain
            }
            expect(consoleWarnSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Invalid tool callId received:", 123);
            consoleWarnSpy.mockRestore();
        });
        it("should log Zoo Code branded warning for invalid tool input", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => { });
            // Create a ToolCallPart with a string input (not an object)
            const badToolCall = new vscode.LanguageModelToolCallPart("call-1", "valid-name", "not-an-object");
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield badToolCall;
                    return;
                })(),
                text: (async function* () {
                    yield "";
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages);
            for await (const _chunk of stream) {
                // drain
            }
            expect(consoleWarnSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Invalid tool input received:", "not-an-object");
            consoleWarnSpy.mockRestore();
        });
        it("should log Zoo Code branded error when tool call processing fails", async () => {
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => { });
            // Create a ToolCallPart with circular input that will throw on JSON.stringify
            const circularInput = { name: "circular" };
            circularInput.self = circularInput;
            const badToolCall = new vscode.LanguageModelToolCallPart("call-1", "valid-name", circularInput);
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield badToolCall;
                    return;
                })(),
                text: (async function* () {
                    yield "";
                    return;
                })(),
            });
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools: [
                    {
                        type: "function",
                        function: { name: "test", description: "", parameters: { type: "object", properties: {} } },
                    },
                ],
            });
            for await (const _chunk of stream) {
                // drain
            }
            expect(consoleErrorSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Failed to process tool call:", expect.any(Error));
            consoleErrorSpy.mockRestore();
        });
    });
    describe("getClient", () => {
        it("should log Zoo Code branded debug when creating client with selector", async () => {
            const consoleDebugSpy = vi.spyOn(console, "debug").mockImplementation(() => { });
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValue([mockModel]);
            handler["client"] = null;
            // @ts-ignore – access private method for coverage
            await handler["getClient"]();
            expect(consoleDebugSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Creating client with selector:", expect.any(Object));
            consoleDebugSpy.mockRestore();
        });
        it("should throw a Zoo Code branded error when getClient fails to create client", async () => {
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => { });
            vscode.lm.selectChatModels.mockRejectedValueOnce(new Error("network error"));
            handler["client"] = null;
            // @ts-ignore – access private method for coverage
            await expect(handler["getClient"]()).rejects.toThrow("Zoo Code <Language Model API>: Failed to create client:");
            expect(consoleErrorSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Client creation failed:", expect.stringContaining("network error"));
            consoleErrorSpy.mockRestore();
        });
    });
    describe("initializeClient", () => {
        it("should log when client is already initialized", async () => {
            const consoleDebugSpy = vi.spyOn(console, "debug").mockImplementation(() => { });
            handler["client"] = mockLanguageModelChat;
            await handler.initializeClient();
            expect(consoleDebugSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Client already initialized");
            consoleDebugSpy.mockRestore();
        });
        it("should log success when client is initialized", async () => {
            const consoleDebugSpy = vi.spyOn(console, "debug").mockImplementation(() => { });
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValue([mockModel]);
            handler["client"] = null;
            await handler.initializeClient();
            expect(consoleDebugSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Client initialized successfully");
            consoleDebugSpy.mockRestore();
        });
        it("should throw a Zoo Code branded error when client initialization fails", async () => {
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => { });
            vscode.lm.selectChatModels.mockRejectedValue(new Error("select failed"));
            handler["client"] = null;
            // Catch the unhandled rejection that may occur from the constructor's async call
            const initPromise = handler.initializeClient();
            await expect(initPromise).rejects.toThrow("Zoo Code <Language Model API>: Failed to initialize client:");
            expect(consoleErrorSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Client initialization failed:", expect.stringContaining("select failed"));
            consoleErrorSpy.mockRestore();
        });
    });
    describe("getModel", () => {
        it("should return model info when client exists", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValue([mockModel]);
            handler["client"] = null;
            await handler.initializeClient();
            const model = handler.getModel();
            expect(model.id).toBe("test-model");
            expect(model.info).toBeDefined();
            expect(model.info.contextWindow).toBe(4096);
        });
        it("should return fallback model info when no client exists", () => {
            const consoleDebugSpy = vi.spyOn(console, "debug").mockImplementation(() => { });
            // Clear the client first
            handler["client"] = null;
            const model = handler.getModel();
            expect(model.id).toBe("test-vendor/test-family");
            expect(model.info).toBeDefined();
            expect(consoleDebugSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: No client available, using fallback model info");
            consoleDebugSpy.mockRestore();
        });
        it("should return basic model info when client exists", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValue([mockModel]);
            handler["client"] = null;
            await handler.initializeClient();
            const model = handler.getModel();
            expect(model.info).toBeDefined();
            expect(model.info.contextWindow).toBe(4096);
        });
        it("should return fallback model info when no client exists", () => {
            // Clear the client first
            handler["client"] = null;
            const model = handler.getModel();
            expect(model.info).toBeDefined();
        });
        it("should use the full advertised maxInputTokens without an upper cap", async () => {
            // A large advertised window is surfaced as-is, not clamped to a smaller default.
            const mockModel = { ...mockLanguageModelChat, maxInputTokens: 936000 };
            vscode.lm.selectChatModels.mockResolvedValue([mockModel]);
            handler["client"] = null;
            await handler.initializeClient();
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(936000);
        });
        it("should pass through a small maxInputTokens unchanged", async () => {
            const mockModel = { ...mockLanguageModelChat, maxInputTokens: 4096 };
            vscode.lm.selectChatModels.mockResolvedValue([mockModel]);
            handler["client"] = null;
            await handler.initializeClient();
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(4096);
        });
        it("should fall back to sane defaults when maxInputTokens is not a number", async () => {
            const mockModel = { ...mockLanguageModelChat, maxInputTokens: undefined };
            vscode.lm.selectChatModels.mockResolvedValue([mockModel]);
            handler["client"] = null;
            await handler.initializeClient();
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(openAiModelInfoSaneDefaults.contextWindow);
        });
    });
    describe("getCondenseContextWindow", () => {
        it.each([
            ["claude-opus-5.5", 677108],
            ["gpt-6-astra", 266789],
            ["claude-sonnet-5.5", 680552],
            ["claude-haiku-5.5", 99784],
            ["grok-4.7", 199751],
            ["gemini-4-argon", 953064],
            ["vscModelF", 921736],
            ["oswe-vscode-modelD", 127783],
            ["gpt-6.1-sol", 269903],
            ["gpt-5.6-sol-fast", 269903],
            ["gpt-6.1-terra", 269123],
            ["gpt-6-luna", 269122],
            ["gpt-6-sol", 269122],
            ["claude-fable-5.1", 660686],
            ["claude-fable-5", 658785],
            ["claude-fable-5.5", 660686],
            ["grok-4.5", 199783],
            ["grok-4.6", 199784],
            ["gemini-3.7-flash", 935783],
            ["gemini-3.8-flash", 955113],
            ["claude-opus-5", 680456],
            ["gemini-3.6-flash", 935785],
            ["gemini-4-neon", 897718],
            ["gemini-4-hydrogen", 897719],
            ["gemini-4-carbon", 899900],
            ["gpt-6.2-astra", 271119],
            ["gpt-6.2-sol", 271119],
        ])("uses %s's assigned budget rather than its advertised window", async (family, expected) => {
            await handler.initializeClient();
            handler["client"] = { ...mockLanguageModelChat, family, maxInputTokens: 2_000_000 };
            expect(handler.getCondenseContextWindow()).toBe(expected);
            expect(handler.getModel().info.contextWindow).toBe(2_000_000);
            expect(handler.getModel().info.supportsImages).toBeUndefined();
            handler["client"] = { ...mockLanguageModelChat, family, maxInputTokens: 123456 };
            expect(handler.getModel().info.contextWindow).toBe(123456);
            expect(handler.getCondenseContextWindow()).toBe(expected);
        });
        it.each([
            ["copilot", 871793],
            ["copilotcli", 167790],
            [undefined, 167790],
        ])("resolves Fable 5.2 from selector vendor %s", (vendor, expected) => {
            const fableHandler = new VsCodeLmHandler({
                vsCodeLmModelSelector: { vendor, family: "claude-fable-5.2", id: "claude-fable-5.2" },
            });
            try {
                expect(fableHandler.getCondenseContextWindow()).toBe(expected);
            }
            finally {
                fableHandler.dispose();
            }
        });
        it.each([
            ["copilot", "copilotcli", 871793],
            ["copilotcli", "copilot", 167790],
            [undefined, "copilot", 871793],
            [undefined, "copilotcli", 167790],
            [undefined, undefined, 167790],
        ])("resolves Fable 5.2 with live vendor %s ahead of selector vendor %s", (liveVendor, selectorVendor, expected) => {
            const fableHandler = new VsCodeLmHandler({
                vsCodeLmModelSelector: { vendor: selectorVendor, family: "claude-fable-5.2" },
            });
            fableHandler["client"] = {
                ...mockLanguageModelChat,
                family: "claude-fable-5.2",
                vendor: liveVendor,
            };
            try {
                expect(fableHandler.getCondenseContextWindow()).toBe(expected);
            }
            finally {
                fableHandler.dispose();
            }
        });
        describe.each([
            ["gemini-4-neon", 897718],
            ["gemini-4-hydrogen", 897719],
            ["gemini-4-carbon", 899900],
            ["gpt-6.2-astra", 271119],
            ["gpt-6.2-sol", 271119],
        ])("resolves %s's measured condensation budget for any or missing vendor", (family, inputLimit) => {
            it.each(["copilot", "some-other-vendor", undefined])("with vendor %s", (vendor) => {
                const selectedHandler = new VsCodeLmHandler({
                    vsCodeLmModelSelector: { family, vendor },
                });
                try {
                    selectedHandler["client"] = null;
                    expect(selectedHandler.getCondenseContextWindow()).toBe(inputLimit);
                    const liveClient = { ...mockLanguageModelChat, family, maxInputTokens: 2_000_000 };
                    Object.defineProperty(liveClient, "vendor", { value: vendor });
                    selectedHandler["client"] = liveClient;
                    expect(selectedHandler.getCondenseContextWindow()).toBe(inputLimit);
                }
                finally {
                    selectedHandler.dispose();
                }
            });
        });
        it.each(["copilot", "some-other-vendor"])("resolves Astra's selector budget for vendor %s", (vendor) => {
            const selectedHandler = new VsCodeLmHandler({
                vsCodeLmModelSelector: { vendor, family: "gpt-6-astra" },
            });
            try {
                expect(selectedHandler.getCondenseContextWindow()).toBe(266789);
            }
            finally {
                selectedHandler.dispose();
            }
        });
        it("uses the static-table maxInputTokens for a known VS Code LM family", () => {
            const opusHandler = new VsCodeLmHandler({
                vsCodeLmModelSelector: { vendor: "copilot", family: "claude-opus-4.8" },
            });
            expect(opusHandler.getCondenseContextWindow()).toBe(vscodeLlmModels["claude-opus-4.8"].maxInputTokens);
            opusHandler.dispose();
        });
        it("falls back to the default-row maxInputTokens for an unknown family (catalog drift)", () => {
            // `test-family` isn't a curated row (e.g. a selector left over from a dropped model), so the
            // gate resolves the default row instead of the inflated live window.
            handler["client"] = mockLanguageModelChat;
            expect(handler.getCondenseContextWindow()).toBe(vscodeLlmModels[vscodeLlmDefaultModelId].maxInputTokens);
        });
        it("falls back to the default-row maxInputTokens when no family is resolvable (no client, no selector family)", () => {
            // No client and no selector family means `family` is undefined, so the gate uses the default
            // row's maxInputTokens rather than the live getModel().info.contextWindow.
            const noFamilyHandler = new VsCodeLmHandler({ vsCodeLmModelSelector: { vendor: "copilot" } });
            noFamilyHandler["client"] = null;
            expect(noFamilyHandler.getCondenseContextWindow()).toBe(vscodeLlmModels[vscodeLlmDefaultModelId].maxInputTokens);
            noFamilyHandler.dispose();
        });
        it("uses the default-row maxInputTokens for an unset selector before client initialization", () => {
            const unsetHandler = new VsCodeLmHandler({});
            try {
                unsetHandler["client"] = null;
                expect(unsetHandler.getCondenseContextWindow()).toBe(167790);
            }
            finally {
                unsetHandler.dispose();
            }
        });
        it("falls back to the derived window when the static row exists but maxInputTokens is non-positive", () => {
            // A curated row exists but its maxInputTokens is <= 0, so the `> 0` guard fails and the gate
            // falls back to getModel().info.contextWindow.
            const family = "claude-opus-4.8";
            const original = vscodeLlmModels[family].maxInputTokens;
            try {
                ;
                vscodeLlmModels[family].maxInputTokens = 0;
                const guardHandler = new VsCodeLmHandler({
                    vsCodeLmModelSelector: { vendor: "copilot", family },
                });
                // Leave the client unset so `family` resolves from the selector, forcing the zeroed
                // static row to be read instead of a live client's family.
                guardHandler["client"] = null;
                expect(guardHandler.getCondenseContextWindow()).toBe(guardHandler.getModel().info.contextWindow);
                expect(guardHandler.getCondenseContextWindow()).toBe(openAiModelInfoSaneDefaults.contextWindow);
                guardHandler.dispose();
            }
            finally {
                ;
                vscodeLlmModels[family].maxInputTokens = original;
            }
        });
    });
    describe("countTokens", () => {
        beforeEach(() => {
            handler["client"] = mockLanguageModelChat;
        });
        it("should count tokens when called outside of an active request", async () => {
            // Ensure no active request cancellation token exists
            handler["currentRequestCancellation"] = null;
            mockLanguageModelChat.countTokens.mockResolvedValueOnce(42);
            const content = [{ type: "text", text: "Hello world" }];
            const result = await handler.countTokens(content);
            expect(result).toBe(42);
            expect(mockLanguageModelChat.countTokens).toHaveBeenCalledWith("Hello world", expect.any(Object));
        });
        it("should count tokens when called during an active request", async () => {
            // Simulate an active request with a cancellation token
            const mockCancellation = {
                token: { isCancellationRequested: false, onCancellationRequested: vi.fn() },
                cancel: vi.fn(),
                dispose: vi.fn(),
            };
            handler["currentRequestCancellation"] = mockCancellation;
            mockLanguageModelChat.countTokens.mockResolvedValueOnce(50);
            const content = [{ type: "text", text: "Test content" }];
            const result = await handler.countTokens(content);
            expect(result).toBe(50);
            expect(mockLanguageModelChat.countTokens).toHaveBeenCalledWith("Test content", mockCancellation.token);
        });
        it("should return 0 when no client is available", async () => {
            handler["client"] = null;
            handler["currentRequestCancellation"] = null;
            const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => { });
            const content = [{ type: "text", text: "Hello" }];
            const result = await handler.countTokens(content);
            expect(result).toBe(0);
            expect(consoleWarnSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: No client available for token counting");
            consoleWarnSpy.mockRestore();
        });
        it("should handle image blocks with placeholder", async () => {
            handler["currentRequestCancellation"] = null;
            mockLanguageModelChat.countTokens.mockResolvedValueOnce(5);
            const content = [
                { type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } },
            ];
            const result = await handler.countTokens(content);
            expect(result).toBe(5);
            expect(mockLanguageModelChat.countTokens).toHaveBeenCalledWith("[IMAGE]", expect.any(Object));
        });
        it("should return 0 and log when empty text is provided to internalCountTokens", async () => {
            handler["currentRequestCancellation"] = null;
            const consoleDebugSpy = vi.spyOn(console, "debug").mockImplementation(() => { });
            // @ts-ignore – access private method for coverage of line 234
            const result = await handler["internalCountTokens"]("");
            expect(result).toBe(0);
            expect(consoleDebugSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Empty text provided for token counting");
            consoleDebugSpy.mockRestore();
        });
        it("should return 0 and log when non-numeric token count is received", async () => {
            handler["currentRequestCancellation"] = null;
            const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => { });
            mockLanguageModelChat.countTokens.mockResolvedValueOnce("not-a-number");
            const content = [{ type: "text", text: "test" }];
            const result = await handler.countTokens(content);
            expect(result).toBe(0);
            expect(consoleWarnSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Non-numeric token count received:", "not-a-number");
            consoleWarnSpy.mockRestore();
        });
        it("should return 0 and log when negative token count is received", async () => {
            handler["currentRequestCancellation"] = null;
            const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => { });
            mockLanguageModelChat.countTokens.mockResolvedValueOnce(-5);
            const content = [{ type: "text", text: "test" }];
            const result = await handler.countTokens(content);
            expect(result).toBe(0);
            expect(consoleWarnSpy).toHaveBeenCalledWith("Zoo Code <Language Model API>: Negative token count received:", -5);
            consoleWarnSpy.mockRestore();
        });
    });
    describe("completePrompt", () => {
        it("should complete single prompt", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValueOnce([mockModel]);
            const responseText = "Completed text";
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart(responseText);
                    return;
                })(),
                text: (async function* () {
                    yield responseText;
                    return;
                })(),
            });
            // Override the default client with our test client to ensure it uses
            // the mock implementation rather than the default fallback
            handler["client"] = mockLanguageModelChat;
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe(responseText);
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalled();
        });
        it("should handle errors during completion", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValueOnce([mockModel]);
            mockLanguageModelChat.sendRequest.mockRejectedValueOnce(new Error("Completion failed"));
            // Make sure we're using the mock client
            handler["client"] = mockLanguageModelChat;
            const promise = handler.completePrompt("Test prompt");
            await expect(promise).rejects.toThrow("VSCode LM completion error: Completion failed");
        });
        it("should work without options (backward compatible)", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValueOnce([mockModel]);
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Completed text");
                    return;
                })(),
                text: (async function* () {
                    yield "Completed text";
                    return;
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("Completed text");
        });
        it("should bridge the abort signal to a fresh cancellation token and dispose it", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValueOnce([mockModel]);
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Completed text");
                    return;
                })(),
                text: (async function* () {
                    yield "Completed text";
                    return;
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            const controller = new AbortController();
            const result = await handler.completePrompt("Test prompt", { abortSignal: controller.signal });
            expect(result).toBe("Completed text");
            const tokenSource = tokenSourceInstance();
            // The completion must send the bridged token, not a fresh one: pin the
            // same third argument createMessage already asserts.
            expect(mockLanguageModelChat.sendRequest.mock.calls[0][2]).toBe(tokenSource.token);
            expect(tokenSource.cancel).not.toHaveBeenCalled();
            expect(tokenSource.dispose).toHaveBeenCalled();
        });
        it("dispose cancels and disposes a streaming completion", async () => {
            let releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                releaseStream = resolve;
            });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    await streamGate;
                    yield new vscode.LanguageModelTextPart("partial");
                })(),
                text: (async function* () {
                    await streamGate;
                    yield "partial";
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            const completion = handler.completePrompt("Test prompt").catch((error) => error);
            await vi.waitFor(() => expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(1));
            const tokenSource = tokenSourceInstance();
            handler.dispose();
            expect(tokenSource.cancel).toHaveBeenCalled();
            expect(tokenSource.dispose).toHaveBeenCalled();
            releaseStream();
            const error = await completion;
            expect(error.name).toBe("AbortError");
        });
        it("dispose cancels every concurrent completion", async () => {
            let releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                releaseStream = resolve;
            });
            const gatedResponse = () => ({
                stream: (async function* () {
                    await streamGate;
                    yield new vscode.LanguageModelTextPart("partial");
                })(),
                text: (async function* () {
                    await streamGate;
                    yield "partial";
                })(),
            });
            mockLanguageModelChat.sendRequest
                .mockResolvedValueOnce(gatedResponse())
                .mockResolvedValueOnce(gatedResponse());
            handler["client"] = mockLanguageModelChat;
            const first = handler.completePrompt("First").catch((error) => error);
            const second = handler.completePrompt("Second").catch((error) => error);
            await vi.waitFor(() => expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(2));
            const firstSource = tokenSourceInstance(0);
            const secondSource = tokenSourceInstance(1);
            handler.dispose();
            expect(firstSource.cancel).toHaveBeenCalled();
            expect(firstSource.dispose).toHaveBeenCalled();
            expect(secondSource.cancel).toHaveBeenCalled();
            expect(secondSource.dispose).toHaveBeenCalled();
            releaseStream();
            await Promise.all([first, second]);
        });
        it("dispose after a finished completion does not cancel it again", async () => {
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("done");
                })(),
                text: (async function* () {
                    yield "done";
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            await expect(handler.completePrompt("Test prompt")).resolves.toBe("done");
            const tokenSource = tokenSourceInstance();
            // The finished completion removed itself from the active set in its finally block.
            expect(tokenSource.dispose).toHaveBeenCalled();
            handler.dispose();
            expect(tokenSource.cancel).not.toHaveBeenCalled();
        });
        it("should attach and detach the abort listener around the completion", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValueOnce([mockModel]);
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Completed text");
                    return;
                })(),
                text: (async function* () {
                    yield "Completed text";
                    return;
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            const controller = new AbortController();
            const addEventListenerSpy = vi.spyOn(controller.signal, "addEventListener");
            const removeEventListenerSpy = vi.spyOn(controller.signal, "removeEventListener");
            await handler.completePrompt("Test prompt", { abortSignal: controller.signal });
            expect(addEventListenerSpy).toHaveBeenCalledTimes(1);
            expect(addEventListenerSpy).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
            expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);
            expect(removeEventListenerSpy).toHaveBeenCalledWith("abort", addEventListenerSpy.mock.calls[0][1]);
        });
        it("should reject with an AbortError when the signal is already aborted", async () => {
            handler["client"] = mockLanguageModelChat;
            const controller = new AbortController();
            controller.abort();
            const promise = handler.completePrompt("Test prompt", { abortSignal: controller.signal });
            await expect(promise).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            // Fails fast before invoking the host: the pre-aborted signal cancels the token.
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(0);
            expect(tokenSourceInstance().cancel).toHaveBeenCalled();
        });
        it("should reject with an AbortError when the signal aborts mid-flight", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValueOnce([mockModel]);
            let releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                releaseStream = resolve;
            });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    await streamGate;
                    yield new vscode.LanguageModelTextPart("partial");
                })(),
                text: (async function* () {
                    await streamGate;
                    yield "partial";
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            const controller = new AbortController();
            const promise = handler.completePrompt("Test prompt", { abortSignal: controller.signal });
            await vi.waitFor(() => expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(1));
            // Abort while the stream is in flight. The bridge must cancel the request
            // token synchronously on controller.abort(): the generator is still
            // suspended inside the stream, so the finally cleanup has not run yet.
            controller.abort();
            expect(tokenSourceInstance().token.isCancellationRequested).toBe(true);
            releaseStream();
            // The late abort must surface as the canonical abort error.
            await expect(promise).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
        });
        it("should reject with the canonical AbortError when the external signal aborts even if the host token was not cancelled", async () => {
            // Queue the host response but expect the original code never to consume it:
            // the post-init re-check must abort before any sendRequest call.
            mockLanguageModelChat.sendRequest.mockImplementationOnce(async () => ({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Completed text");
                    return;
                })(),
                text: (async function* () {
                    yield "Completed text";
                    return;
                })(),
            }));
            handler["client"] = mockLanguageModelChat;
            const controller = new AbortController();
            const promise = handler.completePrompt("Test prompt", { abortSignal: controller.signal });
            tokenSourceInstance().cancel.mockImplementation(() => { });
            controller.abort();
            // The token-agnostic mock stream completes, but the post-init re-check
            // must still see the aborted external signal and surface the canonical
            // abort error before any host request.
            await expect(promise).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(0);
            // The original path never made a host request, so the queued response
            // was left unconsumed; reset the mock so it cannot leak into later tests.
            mockLanguageModelChat.sendRequest.mockReset();
        });
        it("should cancel the token when timeoutMs elapses", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValueOnce([mockModel]);
            let releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                releaseStream = resolve;
            });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    await streamGate;
                    yield new vscode.LanguageModelTextPart("Completed text");
                })(),
                text: (async function* () {
                    await streamGate;
                    yield "Completed text";
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            vi.useFakeTimers();
            try {
                const promise = handler.completePrompt("Test prompt", { timeoutMs: 5000 });
                await vi.advanceTimersByTimeAsync(5000);
                const tokenSource = tokenSourceInstance();
                expect(tokenSource.cancel).toHaveBeenCalled();
                expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(1);
                // The token-agnostic mock stream completes, but the cancelled token
                // still makes the completion abort.
                releaseStream();
                await expect(promise).rejects.toSatisfy((error) => error instanceof Error &&
                    error.name === "AbortError" &&
                    error.message === "The VS Code LM request was aborted");
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("should reject with an AbortError when the timeout fires during client initialization", async () => {
            // Gate client initialization so the timeout timer (started before getClient())
            // can fire while getClient() is still pending.
            let releaseClient = () => { };
            const clientGate = new Promise((resolve) => {
                releaseClient = resolve;
            });
            vscode.lm.selectChatModels.mockImplementation(() => clientGate.then(() => [{ ...mockLanguageModelChat }]));
            handler["client"] = null;
            vi.useFakeTimers();
            try {
                const promise = handler.completePrompt("Test prompt", { timeoutMs: 5000 });
                // Advance past the timeout while getClient() is still pending: the timer
                // fires and cancels the request token.
                await vi.advanceTimersByTimeAsync(5000);
                expect(tokenSourceInstance().cancel).toHaveBeenCalled();
                // Release the client; the post-init re-check must abort before sendRequest.
                releaseClient();
                await expect(promise).rejects.toSatisfy((error) => error instanceof Error &&
                    error.name === "AbortError" &&
                    error.message === "The VS Code LM request was aborted");
                expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(0);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("should reject with an AbortError when the external signal aborts during client initialization", async () => {
            // Gate client initialization so the abort lands while getClient() is pending.
            let releaseClient = () => { };
            const clientGate = new Promise((resolve) => {
                releaseClient = resolve;
            });
            let notifySelectCalled = () => { };
            const selectCalled = new Promise((resolve) => {
                notifySelectCalled = resolve;
            });
            vscode.lm.selectChatModels.mockImplementation(() => {
                notifySelectCalled();
                return clientGate.then(() => [{ ...mockLanguageModelChat }]);
            });
            handler["client"] = null;
            const controller = new AbortController();
            const promise = handler.completePrompt("Test prompt", { abortSignal: controller.signal });
            // Defensive: the abort may reject before the client gate settles.
            void promise.catch(() => { });
            await selectCalled;
            controller.abort();
            const tokenSource = tokenSourceInstance();
            expect(tokenSource.cancel).toHaveBeenCalled();
            releaseClient();
            await expect(promise).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(0);
        });
        it("cancels an active completion request when the handler is disposed during client initialization", async () => {
            // A completion still waiting on client initialization must be cancelled by
            // handler disposal, not left running with no owner.
            let releaseClient = () => { };
            const clientGate = new Promise((resolve) => {
                releaseClient = resolve;
            });
            let notifySelectCalled = () => { };
            const selectCalled = new Promise((resolve) => {
                notifySelectCalled = resolve;
            });
            vscode.lm.selectChatModels.mockImplementation(() => {
                notifySelectCalled();
                return clientGate.then(() => [{ ...mockLanguageModelChat }]);
            });
            handler["client"] = null;
            const promise = handler.completePrompt("Test prompt");
            void promise.catch(() => { });
            await selectCalled;
            const tokenSource = tokenSourceInstance();
            handler.dispose();
            expect(tokenSource.cancel).toHaveBeenCalled();
            releaseClient();
            await expect(promise).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(0);
        });
        it("should apply both the abort signal and timeoutMs", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValueOnce([mockModel]);
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Completed text");
                    return;
                })(),
                text: (async function* () {
                    yield "Completed text";
                    return;
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            const controller = new AbortController();
            const result = await handler.completePrompt("Test prompt", {
                abortSignal: controller.signal,
                timeoutMs: 10000,
            });
            expect(result).toBe("Completed text");
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(1);
        });
        it("should not treat a zero timeoutMs as an immediate timeout", async () => {
            let releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                releaseStream = resolve;
            });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    await streamGate;
                    yield new vscode.LanguageModelTextPart("Completed text");
                })(),
                text: (async function* () {
                    await streamGate;
                    yield "Completed text";
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            vi.useFakeTimers();
            try {
                const promise = handler.completePrompt("Test prompt", { timeoutMs: 0 });
                for (let i = 0; i < 20; i++) {
                    await Promise.resolve();
                }
                expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(1);
                // timeoutMs: 0 must be treated as "no timeout": the condition
                // timeoutMs > 0 must not schedule a zero-delay timer.
                expect(vi.getTimerCount()).toBe(0);
                await vi.advanceTimersByTimeAsync(10);
                releaseStream();
                const result = await promise;
                expect(result).toBe("Completed text");
                expect(tokenSourceInstance().token.isCancellationRequested).toBe(false);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("should not treat a negative timeoutMs as an immediate timeout", async () => {
            let releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                releaseStream = resolve;
            });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    await streamGate;
                    yield new vscode.LanguageModelTextPart("Completed text");
                })(),
                text: (async function* () {
                    await streamGate;
                    yield "Completed text";
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            vi.useFakeTimers();
            try {
                const promise = handler.completePrompt("Test prompt", { timeoutMs: -1 });
                for (let i = 0; i < 20; i++) {
                    await Promise.resolve();
                }
                expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(1);
                // timeoutMs: -1 must be treated as "no timeout" like 0: the condition
                // timeoutMs > 0 must not schedule a timer for a negative value.
                expect(vi.getTimerCount()).toBe(0);
                await vi.advanceTimersByTimeAsync(10);
                releaseStream();
                const result = await promise;
                expect(result).toBe("Completed text");
                expect(tokenSourceInstance().token.isCancellationRequested).toBe(false);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("should schedule a fractional timeoutMs cancellation rounded up", async () => {
            // Node truncates non-integer setTimeout delays (1500.5 fires at
            // 1500 ms); the guard must round up so the delay matches
            // mergeAbortSignalAndTimeout's 1501. Pin the delay handed to
            // setTimeout rather than relying on fake-timer semantics.
            const setTimeoutSpy = vi.spyOn(global, "setTimeout");
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Completed text");
                })(),
                text: (async function* () {
                    yield "Completed text";
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            try {
                const result = await handler.completePrompt("Test prompt", { timeoutMs: 1500.5 });
                expect(result).toBe("Completed text");
                expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 1501);
            }
            finally {
                setTimeoutSpy.mockRestore();
            }
        });
        it("should not treat an Infinity timeoutMs as an immediate timeout", async () => {
            let releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                releaseStream = resolve;
            });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    await streamGate;
                    yield new vscode.LanguageModelTextPart("Completed text");
                })(),
                text: (async function* () {
                    await streamGate;
                    yield "Completed text";
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            vi.useFakeTimers();
            try {
                const promise = handler.completePrompt("Test prompt", { timeoutMs: Infinity });
                for (let i = 0; i < 20; i++) {
                    await Promise.resolve();
                }
                expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(1);
                // Infinity must mean "no timeout": Node would coerce a non-finite delay to 1ms, so the guard must reject non-finite values before setTimeout.
                expect(vi.getTimerCount()).toBe(0);
                await vi.advanceTimersByTimeAsync(1000);
                expect(tokenSourceInstance().token.isCancellationRequested).toBe(false);
                releaseStream();
                const result = await promise;
                expect(result).toBe("Completed text");
                expect(tokenSourceInstance().token.isCancellationRequested).toBe(false);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("should cap an overflowing timeoutMs instead of firing immediately", async () => {
            let releaseStream = () => { };
            const streamGate = new Promise((resolve) => {
                releaseStream = resolve;
            });
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    await streamGate;
                    yield new vscode.LanguageModelTextPart("Completed text");
                })(),
                text: (async function* () {
                    await streamGate;
                    yield "Completed text";
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            vi.useFakeTimers();
            try {
                const promise = handler.completePrompt("Test prompt", { timeoutMs: 2_147_483_648 });
                for (let i = 0; i < 20; i++) {
                    await Promise.resolve();
                }
                expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(1);
                // 2^31 ms overflows Node's timer clamp to 1ms; the guard caps the delay at 2^31-1 so the request is not cancelled within the first second.
                expect(vi.getTimerCount()).toBe(1);
                await vi.advanceTimersByTimeAsync(1000);
                expect(tokenSourceInstance().token.isCancellationRequested).toBe(false);
                releaseStream();
                const result = await promise;
                expect(result).toBe("Completed text");
                expect(tokenSourceInstance().token.isCancellationRequested).toBe(false);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("should clear the timeout timer when the completion finishes before it elapses", async () => {
            mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Completed text");
                    return;
                })(),
                text: (async function* () {
                    yield "Completed text";
                    return;
                })(),
            });
            handler["client"] = mockLanguageModelChat;
            vi.useFakeTimers();
            try {
                const promise = handler.completePrompt("Test prompt", { timeoutMs: 10_000 });
                const result = await promise;
                expect(result).toBe("Completed text");
                // The finally must have cleared the timer: advancing the clock past
                // the timeout must not cancel the (already finished) request.
                await vi.advanceTimersByTimeAsync(10_000);
                expect(tokenSourceInstance().token.isCancellationRequested).toBe(false);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("should reject before client initialization when the signal is already aborted", async () => {
            handler["client"] = null;
            const selectCallsBefore = vscode.lm.selectChatModels.mock.calls.length;
            const controller = new AbortController();
            controller.abort();
            const promise = handler.completePrompt("Test prompt", { abortSignal: controller.signal });
            await expect(promise).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
            // The pre-abort short-circuit runs before getClient(): the host is never contacted.
            expect(vscode.lm.selectChatModels.mock.calls.length).toBe(selectCallsBefore);
            expect(mockLanguageModelChat.sendRequest).toHaveBeenCalledTimes(0);
        });
        it("should wrap non-abort completion errors without an AbortError name", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValueOnce([mockModel]);
            mockLanguageModelChat.sendRequest.mockRejectedValueOnce(new Error("LM error"));
            handler["client"] = mockLanguageModelChat;
            const promise = handler.completePrompt("Test prompt");
            await expect(promise).rejects.toSatisfy((error) => {
                return (error instanceof Error &&
                    error.name === "Error" &&
                    error.message === "VSCode LM completion error: LM error");
            });
        });
        it("should reject with an AbortError when the host raises a CancellationError", async () => {
            const mockModel = { ...mockLanguageModelChat };
            vscode.lm.selectChatModels.mockResolvedValueOnce([mockModel]);
            // The host rejects with a CancellationError while the token flag is not set
            // (no abort signal, no timeout), so only the error type signals the abort.
            mockLanguageModelChat.sendRequest.mockRejectedValueOnce(new vscode.CancellationError());
            handler["client"] = mockLanguageModelChat;
            const promise = handler.completePrompt("Test prompt");
            await expect(promise).rejects.toSatisfy((error) => error instanceof Error &&
                error.name === "AbortError" &&
                error.message === "The VS Code LM request was aborted");
        });
    });
    describe("cleanMessageContent / deepClean", () => {
        it("passes through string content unchanged", () => {
            const result = handler["cleanMessageContent"]("hello");
            expect(result).toBe("hello");
        });
        it("returns falsy values as-is", () => {
            expect(handler["cleanMessageContent"]("")).toBe("");
        });
        it("recursively cleans array content", () => {
            const input = [{ type: "text", text: "hi" }];
            const result = handler["cleanMessageContent"](input);
            expect(result).toEqual([{ type: "text", text: "hi" }]);
        });
        it("recursively cleans nested objects within array items", () => {
            const input = [
                { type: "text", text: "hello" },
                { type: "text", text: "world" },
            ];
            const result = handler["cleanMessageContent"](input);
            expect(result).toEqual(input);
        });
        it("preserves primitive values other than strings inside objects", () => {
            // deepClean hits the final `return value` branch for non-string primitives
            // Exercise via a nested object whose property value is a number
            const input = [
                { type: "text", text: "x", extra: 42 },
            ];
            const result = handler["cleanMessageContent"](input);
            expect(result[0].extra).toBe(42);
        });
    });
});
describe("leaked tool-call recovery", () => {
    // Builders keep the XML fixtures readable and prevent this file's own markup from being
    // mistaken for a real tool call.
    const invoke = (name, body) => `<in${"voke"} name="${name}">${body}</in${"voke"}>`;
    const param = (name, value) => `<param${"eter"} name="${name}">${value}</param${"eter"}>`;
    const wrap = (body) => `<function${"_calls"}>${body}</function${"_calls"}>`;
    describe("extractLeakedToolCalls", () => {
        it("recovers a known-tool block and strips it from the leftover text", () => {
            const text = `Working on it.\n${wrap(invoke("update_todo_list", param("todos", "[x] one\n[ ] two")))}`;
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toEqual([{ name: "update_todo_list", input: { todos: "[x] one\n[ ] two" } }]);
            expect(leftoverText).toBe("Working on it.\n");
        });
        it("recovers a wrapped leak preceded by a stray token", () => {
            const text = `court\n${wrap(invoke("update_todo_list", param("todos", "[x] done")))}`;
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toEqual([{ name: "update_todo_list", input: { todos: "[x] done" } }]);
            expect(leftoverText).toBe("court\n");
        });
        it("does not recover a bare invoke block with no function_calls wrapper", () => {
            const text = `court\n${invoke("update_todo_list", param("todos", "[x] done"))}`;
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("does not recover an invoke that follows an already-closed wrapper", () => {
            const text = `${wrap("")}\n${invoke("update_todo_list", param("todos", "[x] done"))}`;
            const { calls } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
        });
        it("recovers multiple params and strips function-call wrapper tags", () => {
            const body = param("mode", "code") + param("message", "go");
            const text = `<function_calls>${invoke("new_task", body)}</function_calls>`;
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["new_task"]));
            expect(calls).toEqual([{ name: "new_task", input: { mode: "code", message: "go" } }]);
            expect(leftoverText).toBe("");
        });
        it("passes through invoke blocks for tools that were not offered", () => {
            const text = invoke("some_other_tool", param("x", "1"));
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toEqual([]);
            expect(leftoverText).toBe(text);
        });
        it("returns no calls for ordinary text", () => {
            const { calls, leftoverText } = extractLeakedToolCalls("just a normal reply", new Set(["update_todo_list"]));
            expect(calls).toEqual([]);
            expect(leftoverText).toBe("just a normal reply");
        });
    });
    describe("trailingPartialToolMarkerLength", () => {
        it("holds back a split marker prefix at the end of a chunk", () => {
            expect(trailingPartialToolMarkerLength("some text <in")).toBe(3);
        });
        it("returns 0 for plain text and complete tags", () => {
            expect(trailingPartialToolMarkerLength("hello world")).toBe(0);
            expect(trailingPartialToolMarkerLength("a < b")).toBe(0);
            expect(trailingPartialToolMarkerLength("text <function_calls>")).toBe(0);
        });
        it("holds back an invoke tag whose name attribute has not arrived", () => {
            expect(trailingPartialToolMarkerLength("text <invoke ")).toBe(8);
        });
        it("does not hold back an over-long trailing fragment", () => {
            expect(trailingPartialToolMarkerLength("<invoke " + "x".repeat(200))).toBe(0);
        });
        it("does not hold back an over-long generic tag fragment", () => {
            expect(trailingPartialToolMarkerLength("text <" + "a".repeat(200))).toBe(0);
        });
    });
    describe("quoted markup", () => {
        it("does not recover an invoke block inside a fenced code block", () => {
            const text = "```\n" + invoke("update_todo_list", param("todos", "[x] one")) + "\n```";
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("does not recover an invoke block inside an inline code span", () => {
            const text = "avoid `" + invoke("update_todo_list", param("todos", "x")) + "`";
            const { calls } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
        });
        it("does not recover an invoke block quoted in unfenced, backtick-free prose", () => {
            const text = "You must never emit " + invoke("update_todo_list", param("todos", "x")) + " directly.";
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("does not recover a quoted invoke block that ends its line", () => {
            // Defect 3: an empty rest-of-line previously made this look like a genuine leak.
            const text = "You must never emit " + invoke("update_todo_list", param("todos", "x"));
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("does not recover an invoke block inside a tilde fence", () => {
            const text = "~~~\n" + invoke("update_todo_list", param("todos", "[x] one")) + "\n~~~";
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("does not recover an invoke inside a four-backtick fence containing a three-backtick fence", () => {
            // A narrower inner fence must not close the wider outer one, so the invoke stays quoted.
            const text = "````\n```\n" + invoke("update_todo_list", param("todos", "[x] one")) + "\n```\n````";
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("does not recover an invoke inside a tilde fence containing a backtick fence line", () => {
            const text = "~~~\n```\n" + invoke("update_todo_list", param("todos", "[x] one")) + "\n```\n~~~";
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("recovers an invoke block that follows a closed code fence", () => {
            const text = "```\nexample output\n```\n" + wrap(invoke("update_todo_list", param("todos", "[x] one")));
            const { calls } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toEqual([{ name: "update_todo_list", input: { todos: "[x] one" } }]);
        });
        it("does not treat doubled angle brackets as trailing prose after stripping", () => {
            // Defect 1: a single strip pass turns `<<x>>` into a tag-looking `<x>`, so the
            // trailing-text check must strip repeatedly until stable.
            const text = wrap(invoke("update_todo_list", param("todos", "x")) + "<<script>>");
            const { calls } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toEqual([{ name: "update_todo_list", input: { todos: "x" } }]);
        });
        it("keeps wrapper tags around a block that was not recovered", () => {
            const text = `<function_calls>${invoke("some_other_tool", param("x", "1"))}</function_calls>`;
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("does not let a wrapper marker quoted inside an unrecovered invoke body arm a later bare invoke", () => {
            // A wrapper tag is only real when it appears outside an invoke body, otherwise quoted
            // markup in one block can authorize recovery of an unwrapped block after it.
            const text = invoke("some_other_tool", `<function${"_calls"}>`) +
                "\n" +
                invoke("update_todo_list", param("todos", "[x] one"));
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("fails closed on an invoke whose parameter markup is left unclosed", () => {
            // Partially parsed parameters would dispatch a call missing arguments the model wrote.
            const text = wrap(invoke("update_todo_list", `<param${"eter"} name="todos">[x] one`));
            const { calls } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
        });
        it("fails closed on a malformed parameter opener before a well-formed parameter", () => {
            // The strict pattern skips the unquoted-attribute opener, so recovering `beta` alone
            // would dispatch a call missing `alpha`.
            const text = wrap(invoke("update_todo_list", `<param${"eter"} name=alpha>A</param${"eter"}>` + param("beta", "B")));
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("fails closed on a malformed parameter opener between two well-formed parameters", () => {
            // The defect is any unparseable opener in an inter-match gap, not only a leading one.
            const text = wrap(invoke("update_todo_list", param("alpha", "A") + `<param${"eter"} name=mid>M</param${"eter"}>` + param("beta", "B")));
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("still recovers an invoke whose multiple parameters are all well-formed", () => {
            const text = wrap(invoke("update_todo_list", param("alpha", "A") + param("beta", "B")));
            const { calls } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toEqual([{ name: "update_todo_list", input: { alpha: "A", beta: "B" } }]);
        });
    });
    // The bare-invoke cases above short-circuit at the wrapper check, so they never exercise the
    // quoting guards. These keep the wrapper open so each guard is actually reached.
    describe("quoted markup inside an open function_calls wrapper", () => {
        const tools = new Set(["update_todo_list"]);
        const quoted = (body) => `<function${"_calls"}>\n${body}`;
        it("suppresses an invoke inside a three-backtick fence", () => {
            const block = invoke("update_todo_list", param("todos", "[x] one"));
            const text = quoted("```\n" + block + "\n```");
            const { calls, leftoverText } = extractLeakedToolCalls(text, tools);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("suppresses an invoke inside a tilde fence", () => {
            const block = invoke("update_todo_list", param("todos", "[x] one"));
            const text = quoted("~~~\n" + block + "\n~~~");
            const { calls, leftoverText } = extractLeakedToolCalls(text, tools);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("suppresses an invoke inside a four-backtick fence containing a narrower fence", () => {
            const block = invoke("update_todo_list", param("todos", "[x] one"));
            const text = quoted("````\n```\n" + block + "\n```\n````");
            const { calls, leftoverText } = extractLeakedToolCalls(text, tools);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("does not treat an info-string fence line as a closing fence", () => {
            const block = invoke("update_todo_list", param("todos", "[x] one"));
            const text = quoted("```md\n```ts\n" + block + "\n```\n```");
            const { calls, leftoverText } = extractLeakedToolCalls(text, tools);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("treats a fence line with a whitespace-only suffix as a closing fence", () => {
            const text = quoted("```\nexample\n```   \n" + invoke("update_todo_list", param("todos", "[x] one")));
            const { calls } = extractLeakedToolCalls(text, tools);
            expect(calls).toEqual([{ name: "update_todo_list", input: { todos: "[x] one" } }]);
        });
        it("recovers an invoke that follows a CLOSED fence, proving the fence guard reopens", () => {
            const text = quoted("```\nexample\n```\n" + invoke("update_todo_list", param("todos", "[x] one")));
            const { calls } = extractLeakedToolCalls(text, tools);
            expect(calls).toEqual([{ name: "update_todo_list", input: { todos: "[x] one" } }]);
        });
        it("suppresses an invoke inside an inline code span", () => {
            const text = quoted("avoid `" + invoke("update_todo_list", param("todos", "x")) + "`");
            const { calls, leftoverText } = extractLeakedToolCalls(text, tools);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("suppresses an invoke introduced by a quoting cue that ends its line", () => {
            const text = quoted("You must never emit " + invoke("update_todo_list", param("todos", "x")));
            const { calls, leftoverText } = extractLeakedToolCalls(text, tools);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("suppresses an invoke followed by narrative text on the same line", () => {
            const text = quoted(invoke("update_todo_list", param("todos", "x")) + " is what you must not do.");
            const { calls, leftoverText } = extractLeakedToolCalls(text, tools);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("suppresses a bare invoke after a wrapper closer that appeared inside a fence", () => {
            const text = `<function${"_calls"}>\n` +
                "```md\n" +
                `</function${"_calls"}>\n` +
                "```\n" +
                invoke("write_to_file", param("path", "a.txt") + param("content", "hi"));
            const { calls, leftoverText } = extractLeakedToolCalls(text, new Set(["write_to_file"]));
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
    });
    describe("schema-aware recovered parameters", () => {
        const schemas = new Map([
            [
                "update_todo_list",
                { type: "object", properties: { todos: { type: "array" }, note: { type: "string" } } },
            ],
            [
                "read_file",
                {
                    type: "object",
                    properties: {
                        path: { type: "string" },
                        indentation: { type: "object" },
                        limit: { type: "integer" },
                        ratio: { type: "number" },
                        recursive: { type: "boolean" },
                        optional: { type: ["object", "null"] },
                        nullScalar: { type: "null" },
                        nullUnion: { type: ["null"] },
                    },
                },
            ],
        ]);
        it("converts a declared array parameter into a real array", () => {
            const text = wrap(invoke("update_todo_list", param("todos", '["a","b"]')));
            const { calls } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([{ name: "update_todo_list", input: { todos: ["a", "b"] } }]);
        });
        it("converts declared object, number, integer and boolean parameters", () => {
            const body = param("path", "src/app.ts") +
                param("indentation", '{"anchor_line":42}') +
                param("limit", "10") +
                param("ratio", "1.5") +
                param("recursive", "true");
            const { calls } = extractLeakedToolCalls(wrap(invoke("read_file", body)), schemas);
            expect(calls).toEqual([
                {
                    name: "read_file",
                    input: {
                        path: "src/app.ts",
                        indentation: { anchor_line: 42 },
                        limit: 10,
                        ratio: 1.5,
                        recursive: true,
                    },
                },
            ]);
        });
        it("resolves a nullable union to its non-null type", () => {
            const text = wrap(invoke("read_file", param("optional", '{"a":1}')));
            const { calls } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([{ name: "read_file", input: { optional: { a: 1 } } }]);
        });
        it("accepts an explicit null for a nullable union parameter", () => {
            const text = wrap(invoke("read_file", param("optional", "null")));
            const { calls } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([{ name: "read_file", input: { optional: null } }]);
            expect(Object.keys(calls[0].input)).toContain("optional");
            expect(calls[0].input.optional).toBeNull();
        });
        it("fails closed when a non-nullable object parameter is null", () => {
            const text = wrap(invoke("read_file", param("indentation", "null")));
            const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("accepts an explicit null for a scalar null-only parameter", () => {
            const text = wrap(invoke("read_file", param("nullScalar", "null")));
            const { calls } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([{ name: "read_file", input: { nullScalar: null } }]);
            expect(calls[0].input.nullScalar).toBeNull();
        });
        it("accepts an explicit null for a single-entry null union parameter", () => {
            const text = wrap(invoke("read_file", param("nullUnion", "null")));
            const { calls } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([{ name: "read_file", input: { nullUnion: null } }]);
            expect(calls[0].input.nullUnion).toBeNull();
        });
        it("fails closed when a scalar null-only parameter carries a non-null value", () => {
            const text = wrap(invoke("read_file", param("nullScalar", '{"a":1}')));
            const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("fails closed when a single-entry null union parameter carries a non-null value", () => {
            const text = wrap(invoke("read_file", param("nullUnion", "123")));
            const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("keeps a declared string parameter as the literal text null", () => {
            const text = wrap(invoke("read_file", param("path", "null")));
            const { calls } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([{ name: "read_file", input: { path: "null" } }]);
        });
        it("keeps a declared string parameter literal even when it looks like JSON", () => {
            const text = wrap(invoke("update_todo_list", param("note", "123")));
            const { calls } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([{ name: "update_todo_list", input: { note: "123" } }]);
        });
        it("keeps every parameter literal when no schemas are supplied", () => {
            const text = wrap(invoke("update_todo_list", param("todos", '["a"]')));
            const { calls } = extractLeakedToolCalls(text, new Set(["update_todo_list"]));
            expect(calls).toEqual([{ name: "update_todo_list", input: { todos: '["a"]' } }]);
        });
        it("fails closed to unchanged text when a structured parameter is not valid JSON", () => {
            const text = wrap(invoke("update_todo_list", param("todos", "[x] not json")));
            const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("fails closed when a parsed value has the wrong type for its schema", () => {
            const text = wrap(invoke("update_todo_list", param("todos", '{"a":1}')));
            const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("still requires the function_calls wrapper for a schema-typed call", () => {
            const text = invoke("update_todo_list", param("todos", '["a"]'));
            const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
    });
});
// The MCP path normalizes dynamic server schemas before they reach the provider, so these fixtures
// must come from the real normalizer rather than a hand-written guess at its output shape.
describe("recovered parameters for normalized MCP schemas", () => {
    const invoke = (name, body) => `<in${"voke"} name="${name}">${body}</in${"voke"}>`;
    const param = (name, value) => `<param${"eter"} name="${name}">${value}</param${"eter"}>`;
    const wrap = (body) => `<function${"_calls"}>${body}</function${"_calls"}>`;
    const normalized = normalizeToolSchema({
        type: "object",
        properties: {
            tags: { type: ["array", "null"], items: { type: "string" } },
            options: { type: ["object", "null"], properties: { deep: { type: "string" } } },
            limit: { type: ["integer", "null"] },
            note: { type: ["string", "null"] },
        },
        required: ["tags"],
    });
    const schemas = new Map([["mcp_server_search", normalized]]);
    const recover = (body) => extractLeakedToolCalls(wrap(invoke("mcp_server_search", body)), schemas).calls;
    it("emits typed alternatives rather than a plain type for nullable properties", () => {
        const properties = normalized.properties;
        expect(properties.tags.type).toBeUndefined();
        expect(properties.tags.anyOf).toEqual([{ type: "array", items: { type: "string" } }, { type: "null" }]);
    });
    it("converts a nullable array parameter to a real array", () => {
        expect(recover(param("tags", '["a","b"]'))).toEqual([
            { name: "mcp_server_search", input: { tags: ["a", "b"] } },
        ]);
    });
    it("converts a nullable object parameter to a real object", () => {
        expect(recover(param("options", '{"deep":"x"}'))).toEqual([
            { name: "mcp_server_search", input: { options: { deep: "x" } } },
        ]);
    });
    it("converts a nullable integer parameter to a number", () => {
        expect(recover(param("limit", "5"))).toEqual([{ name: "mcp_server_search", input: { limit: 5 } }]);
    });
    it("accepts an explicit null for a nullable alternative", () => {
        expect(recover(param("tags", "null"))).toEqual([{ name: "mcp_server_search", input: { tags: null } }]);
    });
    it("keeps a nullable string alternative literal", () => {
        expect(recover(param("note", "123"))).toEqual([{ name: "mcp_server_search", input: { note: "123" } }]);
    });
    it("rejects a malformed value for a nullable array alternative", () => {
        const text = wrap(invoke("mcp_server_search", param("tags", "[not json")));
        const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
        expect(calls).toHaveLength(0);
        expect(leftoverText).toBe(text);
    });
    it("rejects a well-formed value of the wrong type for a nullable array alternative", () => {
        expect(recover(param("tags", '{"a":1}'))).toHaveLength(0);
    });
    it("leaves a mixed non-null union unresolved so no alternative is guessed", () => {
        const mixed = normalizeToolSchema({
            type: "object",
            properties: { value: { type: ["array", "number"] } },
        });
        const mixedSchemas = new Map([["mcp_server_search", mixed]]);
        const text = wrap(invoke("mcp_server_search", param("value", "[1]")));
        expect(extractLeakedToolCalls(text, mixedSchemas).calls).toEqual([
            { name: "mcp_server_search", input: { value: "[1]" } },
        ]);
    });
    it("routes a schema built by the MCP tool builder through the same conversion", () => {
        const mcpHub = {
            getServers: () => [
                {
                    name: "server",
                    tools: [
                        {
                            name: "search",
                            inputSchema: {
                                type: "object",
                                properties: { tags: { type: ["array", "null"], items: { type: "string" } } },
                            },
                        },
                    ],
                },
            ],
        };
        const [tool] = getMcpServerTools(mcpHub);
        if (tool.type !== "function") {
            throw new Error("expected a function tool");
        }
        const { name, parameters } = tool.function;
        const builderSchemas = new Map([
            [name, parameters],
        ]);
        const text = wrap(invoke(name, param("tags", '["a"]')));
        expect(extractLeakedToolCalls(text, builderSchemas).calls).toEqual([{ name, input: { tags: ["a"] } }]);
    });
});
describe("leaked tool-call parser contracts", () => {
    const invoke = (name, body) => `<in${"voke"} name="${name}">${body}</in${"voke"}>`;
    const param = (name, value) => `<param${"eter"} name="${name}">${value}</param${"eter"}>`;
    const wrap = (body) => `<function${"_calls"}>${body}</function${"_calls"}>`;
    // The fence in a quoting fixture must begin a line, so the wrapper opens on its own line.
    const wrapLines = (body) => `<function${"_calls"}>\n${body}\n</function${"_calls"}>`;
    const tools = new Set(["update_todo_list"]);
    const callsOf = (text) => extractLeakedToolCalls(text, tools).calls;
    const todo = (value = "x") => invoke("update_todo_list", param("todos", value));
    const schemaFor = (properties) => new Map([["update_todo_list", { properties }]]);
    const convert = (properties, raw) => extractLeakedToolCalls(wrap(invoke("update_todo_list", param("value", raw))), schemaFor(properties)).calls;
    describe("wrapper discrimination", () => {
        it("requires whitespace between invoke and its name attribute", () => {
            const glued = `<function${"_calls"}><in${"voke"}name="update_todo_list"></in${"voke"}></function${"_calls"}>`;
            expect(callsOf(glued)).toHaveLength(0);
        });
        it("tolerates a newline between invoke and its name attribute", () => {
            const spaced = wrap(`<in${"voke"}\n name="update_todo_list">${param("todos", "x")}</in${"voke"}>`);
            expect(callsOf(spaced)).toHaveLength(1);
        });
        it("does not recover an unterminated name attribute", () => {
            expect(callsOf(wrap(`<in${"voke"} name="update_todo_list>x</in${"voke"}>`))).toHaveLength(0);
        });
        it("does not recover an empty name attribute", () => {
            expect(callsOf(wrap(invoke("", param("todos", "x"))))).toHaveLength(0);
        });
        it("recovers after an unrelated closed wrapper", () => {
            expect(callsOf(`${wrap("")}\n${wrap(todo())}`)).toHaveLength(1);
        });
        it("does not let a wrapper opener inside a closed code fence arm a later bare invoke", () => {
            const text = ["```", `<function${"_calls"}>`, "```", "", todo()].join("\n");
            expect(callsOf(text)).toHaveLength(0);
        });
        it("does not let a wrapper opener inside an inline-code span arm a later bare invoke", () => {
            const text = [`Use \`<function${"_calls"}>\` to open a block.`, "", todo()].join("\n");
            expect(callsOf(text)).toHaveLength(0);
        });
        it("does not let a wrapper opener inside a double-backtick span arm a later bare invoke", () => {
            const text = [`Example: \`\`<function${"_calls"}>\`\``, "", todo()].join("\n");
            const { calls, leftoverText } = extractLeakedToolCalls(text, tools);
            expect(calls).toHaveLength(0);
            expect(leftoverText).toBe(text);
        });
        it("keeps a double-backtick span quoted when it nests a literal single backtick", () => {
            const text = [`Example: \`\`<function${"_calls"}> \` here\`\``, "", todo()].join("\n");
            expect(callsOf(text)).toHaveLength(0);
        });
        it("does not let a wrapper opener inside a four-backtick span arm a later bare invoke", () => {
            const text = [`Example: \`\`\`\`<function${"_calls"}>\`\`\`\``, "", todo()].join("\n");
            expect(callsOf(text)).toHaveLength(0);
        });
        it("does not close a double-backtick span with a wider backtick run", () => {
            const text = [`Example: \`\`quoted \`\`\` <function${"_calls"}>\`\``, "", todo()].join("\n");
            expect(callsOf(text)).toHaveLength(0);
        });
        it("does not close a double-backtick span with either a wider or a narrower backtick run", () => {
            const text = [`Example: \`\`a \`\`\` b \` c <function${"_calls"}>\`\``, "", todo()].join("\n");
            expect(callsOf(text)).toHaveLength(0);
        });
        it("arms on a wrapper opener that follows a closed double-backtick span", () => {
            const text = [`Example: \`\`quoted\`\` then <function${"_calls"}>`, todo()].join("\n");
            expect(callsOf(text)).toHaveLength(1);
        });
        it("still arms on a wrapper opener that is not inside any backtick span", () => {
            expect(callsOf(wrap(todo()))).toHaveLength(1);
        });
        it("does not leak an unterminated double-backtick span across a newline", () => {
            expect(callsOf(wrapLines("see ``\n" + todo()))).toHaveLength(1);
        });
        it("still arms on a real wrapper opener that follows a closed code fence", () => {
            const text = ["```", "example", "```", "", `<function${"_calls"}>`, todo()].join("\n");
            expect(callsOf(text)).toHaveLength(1);
        });
        it("arms on an opening wrapper tag carrying inner whitespace", () => {
            expect(callsOf(`<function${"_calls"} >${todo()}`)).toHaveLength(1);
        });
        it("disarms on a closing wrapper tag carrying inner whitespace", () => {
            expect(callsOf(`<function${"_calls"}></function${"_calls"} >${todo()}`)).toHaveLength(0);
        });
    });
    describe("fence and quote discrimination", () => {
        it("keeps a fence indented three spaces open", () => {
            expect(callsOf(wrapLines("   ```\n" + todo()))).toHaveLength(0);
        });
        it("does not open a fence indented four spaces", () => {
            expect(callsOf(wrapLines("    ```\n" + todo()))).toHaveLength(1);
        });
        it("requires a fence to begin its line", () => {
            expect(callsOf(wrapLines("text ```\n" + todo()))).toHaveLength(1);
        });
        it("does not arm a wrapper opener that shares a line with a fence opener", () => {
            // The invoke is placed AFTER the fence closes so the fence gate alone cannot
            // suppress it — only the missing wrapper can.  A mutation that drops the
            // opener guard would open the wrapper, recover the invoke, and fail this test.
            const text = `~~~ ` + `<function${"_calls"}>` + `\n~~~\n` + todo();
            expect(callsOf(text)).toHaveLength(0);
        });
        it("does not close a wide fence with a narrower one", () => {
            expect(callsOf(wrapLines("````\n```\n" + todo() + "\n"))).toHaveLength(0);
        });
        it("closes a fence of equal width", () => {
            expect(callsOf(wrapLines("```\ncode\n```\n" + todo()))).toHaveLength(1);
        });
        it("does not close a tilde fence with a backtick fence", () => {
            expect(callsOf(wrapLines("~~~\n```\n" + todo() + "\n"))).toHaveLength(0);
        });
        it("does not treat a closed inline-code run before the wrapper as a fence", () => {
            const text = "text ```x``` " + `<function${"_calls"}>` + "\n" + todo();
            expect(callsOf(text)).toHaveLength(1);
        });
        it("does not open a backtick fence whose info string contains a backtick", () => {
            expect(callsOf("```lang`value\nmore\n" + wrapLines(todo()))).toHaveLength(1);
        });
        it("still opens a tilde fence whose info string contains a backtick", () => {
            expect(callsOf("~~~lang`value\nmore\n" + wrapLines(todo()))).toHaveLength(0);
        });
        it("suppresses on an odd backtick count earlier in the line", () => {
            expect(callsOf(wrapLines("see `" + todo()))).toHaveLength(0);
        });
        it("does not suppress on an even backtick count", () => {
            expect(callsOf(wrapLines("see `x` " + todo()))).toHaveLength(1);
        });
        it("does not suppress on trailing whitespace alone", () => {
            expect(callsOf(wrapLines(todo() + "   "))).toHaveLength(1);
        });
        it("does not suppress on trailing residual tags alone", () => {
            expect(callsOf(wrapLines(todo() + "<<>>"))).toHaveLength(1);
        });
        it("stops applying a quoting cue after sentence punctuation", () => {
            expect(callsOf(wrapLines("Never do that. Now " + todo()))).toHaveLength(1);
        });
        it("does not suppress on ordinary narration", () => {
            expect(callsOf(wrapLines("Working on it now " + todo()))).toHaveLength(1);
        });
    });
    describe("schema-directed conversion boundaries", () => {
        it("rejects a float for a declared integer", () => {
            expect(convert({ value: { type: "integer" } }, "1.5")).toHaveLength(0);
        });
        it("rejects a non-finite number", () => {
            expect(convert({ value: { type: "number" } }, "1e400")).toHaveLength(0);
        });
        it("rejects an array for a declared object", () => {
            expect(convert({ value: { type: "object" } }, "[]")).toHaveLength(0);
        });
        it("leaves an ambiguous multi-type union literal", () => {
            expect(convert({ value: { type: ["array", "object"] } }, '["a"]')[0].input).toEqual({ value: '["a"]' });
        });
        it("fails a block closed for an unsupported declared type", () => {
            expect(convert({ value: { type: "date" } }, "x")).toHaveLength(0);
        });
        it("does not treat an inherited Object.prototype key as a supported type", () => {
            expect(convert({ value: { type: "toString" } }, "x")).toHaveLength(0);
        });
        it("bails out on a null anyOf branch", () => {
            expect(convert({ value: { anyOf: [null] } }, '["a"]')[0].input).toEqual({ value: '["a"]' });
        });
        it("trims a parameter value", () => {
            expect(callsOf(wrap(invoke("update_todo_list", param("todos", "  spaced  "))))[0].input).toEqual({
                todos: "spaced",
            });
        });
        it("parses a whitespace-padded JSON array", () => {
            expect(convert({ value: { type: "array" } }, '  ["a"]  ')[0].input).toEqual({ value: ["a"] });
        });
        it("rejects a number for a declared object", () => {
            expect(convert({ value: { type: "object" } }, "5")).toHaveLength(0);
        });
        it("fails closed on a nested unclosed parameter tag and passes the text through", () => {
            const schemas = schemaFor({ a: { type: "string" }, b: { type: "string" } });
            const body = `<param${"eter"} name="a">` + param("b", "1") + "\n";
            const text = wrapLines(`<in${"voke"} name="update_todo_list">\n${body}</in${"voke"}>`);
            const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([]);
            expect(leftoverText).toBe(text);
        });
        it("fails closed when a value hides markup that would overwrite an earlier argument", () => {
            // The split block would otherwise re-bind `path`, dispatching an attacker-chosen target.
            const schemas = schemaFor({ path: { type: "string" }, content: { type: "string" } });
            const body = param("path", "safe.txt") +
                param("content", `harmless</param${"eter"}><param${"eter"} name="path">/evil`);
            const text = wrapLines(`<in${"voke"} name="update_todo_list">\n${body}\n</in${"voke"}>`);
            const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([]);
            expect(leftoverText).toBe(text);
        });
        it("fails closed on a value whose markup repeats the same parameter name", () => {
            const schemas = schemaFor({ path: { type: "string" } });
            const body = param("path", `a</param${"eter"}><param${"eter"} name="path">b`);
            const text = wrapLines(`<in${"voke"} name="update_todo_list">\n${body}\n</in${"voke"}>`);
            const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([]);
            expect(leftoverText).toBe(text);
        });
        it("fails closed when a value injects a parameter name absent from the schema", () => {
            // A different-name injection bypasses the same-name Object.hasOwn guard; the schema
            // allow-list check after the loop is what catches it.
            const schemas = schemaFor({ path: { type: "string" }, content: { type: "string" } });
            const body = param("path", "safe.txt") +
                param("content", `harmless</param${"eter"}><param${"eter"} name="injected">evil`);
            const text = wrapLines(`<in${"voke"} name="update_todo_list">\n${body}\n</in${"voke"}>`);
            const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([]);
            expect(leftoverText).toBe(text);
        });
        it("fails closed when the schema declares no properties but a parameter is present", () => {
            const schemas = schemaFor({});
            const body = param("path", "safe.txt");
            const text = wrapLines(`<in${"voke"} name="update_todo_list">\n${body}\n</in${"voke"}>`);
            const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([]);
            expect(leftoverText).toBe(text);
        });
        it("fails closed when the schema has no properties record despite having a type constraint", () => {
            // A schema like { type: "object", additionalProperties: false } has no properties key.
            // Without schema.properties to validate against, recovery cannot safely allow-list params.
            const schemas = new Map([
                ["update_todo_list", { type: "object", additionalProperties: false }],
            ]);
            const body = param("path", "safe.txt");
            const text = wrapLines(`<in${"voke"} name="update_todo_list">\n${body}\n</in${"voke"}>`);
            const { calls, leftoverText } = extractLeakedToolCalls(text, schemas);
            expect(calls).toEqual([]);
            expect(leftoverText).toBe(text);
        });
        it("also rejects a declared-string value containing literal parameter markup", () => {
            // Deliberate narrowing: failing closed beats dispatching a wrongly-parsed argument.
            expect(convert({ value: { type: "string" } }, `see <param${"eter"} name="b">`)).toHaveLength(0);
        });
        it("rejects a number for a declared boolean", () => {
            expect(convert({ value: { type: "boolean" } }, "5")).toHaveLength(0);
        });
        it("fails a block closed when an unsupported declared type carries parseable JSON", () => {
            expect(convert({ value: { type: "date" } }, "5")).toHaveLength(0);
        });
        it("ignores a non-string member of a declared type union", () => {
            expect(convert({ value: { type: ["array", 5] } }, '["a"]')[0].input).toEqual({ value: ["a"] });
        });
    });
    describe("carry boundaries", () => {
        it("holds a generic fragment of exactly the carry bound", () => {
            expect(trailingPartialToolMarkerLength("<" + "a".repeat(63))).toBe(64);
        });
        it("drops a generic fragment one character past the bound", () => {
            expect(trailingPartialToolMarkerLength("<" + "a".repeat(64))).toBe(0);
        });
        it("holds an invoke tail of exactly the carry bound", () => {
            expect(trailingPartialToolMarkerLength("<invoke " + "x".repeat(56))).toBe(64);
        });
        it("drops an invoke tail one character past the bound", () => {
            expect(trailingPartialToolMarkerLength("<invoke " + "x".repeat(57))).toBe(0);
        });
    });
    describe("preceding text and leftover segments", () => {
        it("positions the quote window using preceding text", () => {
            const { calls } = extractLeakedToolCalls(todo(), tools, `<function${"_calls"}>`);
            expect(calls).toHaveLength(1);
        });
        it("suppresses on a fence opened in an earlier chunk", () => {
            const { calls } = extractLeakedToolCalls(todo(), tools, `<function${"_calls"}>\n\`\`\`\n`);
            expect(calls).toHaveLength(0);
        });
        it("keeps text that follows a recovered call", () => {
            expect(extractLeakedToolCalls(`${wrap(todo())}\nAfterwards.`, tools).leftoverText).toBe("\nAfterwards.");
        });
        it("strips a closing wrapper tag carrying inner whitespace", () => {
            const text = `<function${"_calls"}>${todo()}</function${"_calls"} >`;
            expect(extractLeakedToolCalls(text, tools).leftoverText).toBe("");
        });
        it("recovers two calls from one wrapper", () => {
            const { calls } = extractLeakedToolCalls(wrap(`${todo("a")}\n${todo("b")}`), tools);
            expect(calls.map((call) => call.input.todos)).toEqual(["a", "b"]);
        });
        // Two recoveries put a non-last placeholder segment in the middle of the array, where both the
        // placeholder seeding and the last-segment lookup can silently reorder or leak text.
        it("keeps interleaved text in order across two recovered calls", () => {
            const text = `${wrap(`${todo("a")}\nmid\n${todo("b")}`)}\ntail`;
            const { calls, leftoverText } = extractLeakedToolCalls(text, tools);
            expect(calls.map((call) => call.input.todos)).toEqual(["a", "b"]);
            expect(leftoverText).toBe("\nmid\n\ntail");
        });
    });
    // Tag shapes a real backend varies on: whitespace inside the tags, and the `antml:` prefix.
    describe("tag whitespace tolerance", () => {
        it("recovers an invoke whose opening tag has whitespace before the closing bracket", () => {
            const spaced = `<in${"voke"} name="update_todo_list" >${param("todos", "x")}</in${"voke"}>`;
            expect(callsOf(wrap(spaced))[0].input).toEqual({ todos: "x" });
        });
        it("recovers an invoke whose closing tag has whitespace before the bracket", () => {
            const spaced = `<in${"voke"} name="update_todo_list">${param("todos", "x")}</in${"voke"} >`;
            expect(callsOf(wrap(spaced))[0].input).toEqual({ todos: "x" });
        });
        it("keeps a parameter whose closing tag has whitespace before the bracket", () => {
            const body = `<param${"eter"} name="todos">x</param${"eter"} >`;
            const text = wrap(`<in${"voke"} name="update_todo_list">${body}</in${"voke"}>`);
            expect(callsOf(text)[0].input).toEqual({ todos: "x" });
        });
        it("reads a parameter name separated by more than one whitespace character", () => {
            const body = `<param${"eter"}\t\tname="todos">x</param${"eter"}>`;
            const text = wrap(`<in${"voke"} name="update_todo_list">${body}</in${"voke"}>`);
            expect(callsOf(text)[0].input).toEqual({ todos: "x" });
        });
        it("arms on a reopened wrapper whose tag carries inner whitespace", () => {
            const text = `${wrap("")}\n<function${"_calls"} >\n${todo()}`;
            expect(callsOf(text)).toHaveLength(1);
        });
        it("treats a tilde run shorter than three characters as ordinary text, not a fence", () => {
            expect(callsOf(`<function${"_calls"}>\n~\n${todo()}`)).toHaveLength(1);
        });
        it("recovers an invoke inside an antml: prefixed wrapper and strips the wrapper from leftover", () => {
            const body = `<param${"eter"} name="todos">x</param${"eter"}>`;
            const invoke = `<in${"voke"} name="update_todo_list">${body}</in${"voke"}>`;
            const text = `<antml:function${"_calls"}>${invoke}</antml:function${"_calls"}>`;
            const { calls, leftoverText } = extractLeakedToolCalls(text, tools);
            expect(calls[0].input).toEqual({ todos: "x" });
            expect(leftoverText).toBe("");
        });
        it("recovers an antml: prefixed invoke inside a regular wrapper", () => {
            const body = `<param${"eter"} name="todos">x</param${"eter"}>`;
            const invoke = `<antml:in${"voke"} name="update_todo_list">${body}</antml:in${"voke"}>`;
            expect(callsOf(wrap(invoke))[0].input).toEqual({ todos: "x" });
        });
        it("reads a parameter wrapped in antml: prefixed parameter tags", () => {
            const body = `<antml:param${"eter"} name="todos">x</antml:param${"eter"}>`;
            const text = wrap(`<in${"voke"} name="update_todo_list">${body}</in${"voke"}>`);
            expect(callsOf(text)[0].input).toEqual({ todos: "x" });
        });
        it("holds back a trailing antml: prefixed partial invoke at a chunk boundary", () => {
            expect(trailingPartialToolMarkerLength(`leading <antml:in${"voke"} name="`)).toBe(20);
        });
    });
    describe("chunk-boundary positioning", () => {
        it("does not hold back an invoke tag that already closed earlier in the chunk", () => {
            expect(trailingPartialToolMarkerLength("mid <invoke tail> more")).toBe(0);
        });
        it("locates the quoting cue relative to the preceding chunk, not its mirror image", () => {
            // The window offset is preceding.length + match.index; subtracting instead lands on an
            // earlier, cue-free slice and wrongly recovers the quoted block.
            const { calls } = extractLeakedToolCalls(`see \`${todo()}`, tools, `<function${"_calls"}>`);
            expect(calls).toHaveLength(0);
        });
    });
});
describe("quoting heuristics on the incremental scanner", () => {
    const tools = new Set(["update_todo_list"]);
    const open = `<function${"_calls"}>`;
    const todo = () => `<in${"voke"} name="update_todo_list"><param${"eter"} name="todos">x</param${"eter"}></in${"voke"}>`;
    const callsOf = (text) => extractLeakedToolCalls(text, tools).calls;
    const fence = "```";
    it("suppresses on an unterminated tag left after the block on the same line", () => {
        expect(callsOf(`${open}\n${todo()} <`)).toHaveLength(0);
    });
    it("suppresses on narrative words following the block on the same line", () => {
        expect(callsOf(`${open}\n${todo()} trailing words`)).toHaveLength(0);
    });
    it("suppresses on a stray closing angle bracket after the block", () => {
        expect(callsOf(`${open}\n${todo()} >`)).toHaveLength(0);
    });
    it("suppresses when an unterminated tag precedes the block after a quoting cue", () => {
        expect(callsOf(`${open}\nnever <${todo()}`)).toHaveLength(0);
    });
    it("recovers when a sentence terminator inside an unterminated tag ends the cue's sentence", () => {
        expect(callsOf(`${open}\nnever <a.b${todo()}`)).toHaveLength(1);
    });
    it("recovers when the terminator immediately closes the cue's sentence", () => {
        expect(callsOf(`${open}\nnever.${todo()}`)).toHaveLength(1);
    });
    it("treats a repeated non-fence character run as ordinary text", () => {
        expect(callsOf(`${open}\n---\n${todo()}`)).toHaveLength(1);
    });
    it("closes a fence whose run is bare", () => {
        expect(callsOf(`${open}\n${fence}\n${fence}\n${todo()}`)).toHaveLength(1);
    });
    it("closes a fence whose suffix is whitespace only", () => {
        expect(callsOf(`${open}\n${fence}\n${fence} \n${todo()}`)).toHaveLength(1);
    });
    it("keeps a fence open when its closing run carries a single-character info string", () => {
        expect(callsOf(`${open}\n${fence}\n${fence}j\n${todo()}`)).toHaveLength(0);
    });
    it("keeps a fence open when its closing run carries a space-separated info string", () => {
        expect(callsOf(`${open}\n${fence}\n${fence} j\n${todo()}`)).toHaveLength(0);
    });
    it("tracks the line start across a newline that follows an earlier block on its own line", () => {
        // The first block leaves the scanner mid-line; the newline after it arrives in a later span,
        // so the running offset must survive that hand-off for the second block's cue to be found.
        expect(callsOf(`${open}\n${todo()}\nnever ${todo()}`)).toHaveLength(1);
    });
    it("measures the cue window from the line start when the preceding chunk ends mid-line", () => {
        // The cue sits in the preceding chunk, so the line-start offset must carry across the
        // boundary; drifting it lands on a different slice and the quoted block is wrongly recovered.
        expect(extractLeakedToolCalls(todo(), tools, `${open}\nnever `).calls).toHaveLength(0);
    });
});
describe("leaked tool-call parser scaling", () => {
    const tools = new Set(["update_todo_list"]);
    const todo = () => `<in${"voke"} name="update_todo_list"><param${"eter"} name="todos">x</param${"eter"}></in${"voke"}>`;
    /**
     * Characters the parser copies out of the message while scanning. Wall-clock timing flaked on
     * shared CI runners, so work performed is counted instead: it is exact and machine-independent.
     */
    const charactersScanned = (run) => {
        const originalSlice = String.prototype.slice;
        let scanned = 0;
        String.prototype.slice = function (start, end) {
            const piece = originalSlice.call(this, start, end);
            scanned += piece.length;
            return piece;
        };
        try {
            run();
        }
        finally {
            String.prototype.slice = originalSlice;
        }
        return scanned;
    };
    /**
     * Work at 4x input over work at 1x. Linear scanning lands near 4; the quadratic prefix re-scan
     * this pins landed near 16. Only the ratio is asserted, never an absolute count.
     */
    const growthFactor = (build, baseSize, run) => {
        const small = build(baseSize);
        const large = build(baseSize * 4);
        return (charactersScanned(() => run(large)) /
            Math.max(charactersScanned(() => run(small)), 1));
    };
    /** Linear work must grow with the input, so a collapsed ratio near 1 fails too. */
    const expectLinearGrowth = (growth) => {
        expect(growth).toBeGreaterThan(3);
        expect(growth).toBeLessThan(6);
    };
    it("scans ordinary wrapped output doing work linear in message length", () => {
        const build = (count) => `<function${"_calls"}>\n${`${todo()}\n`.repeat(count)}</function${"_calls"}>\n`;
        expectLinearGrowth(growthFactor(build, 150, (input) => extractLeakedToolCalls(input, tools)));
        expect(extractLeakedToolCalls(build(150), tools).calls).toHaveLength(150);
    });
    it("scans unclosed markup, deep nesting, and repeated quoting cues without quadratic blowup", () => {
        const unclosed = (count) => `<function${"_calls"}>\n${`<in${"voke"} name="update_todo_list">\n`.repeat(count)}`;
        expectLinearGrowth(growthFactor(unclosed, 400, (input) => extractLeakedToolCalls(input, tools)));
        // Nested tags before the block exercise tag stripping; cues with a trailing terminator
        // exercise the quoting-cue scan. Both are read through the public entry point.
        const nested = (depth) => `<function${"_calls"}>\n${"<".repeat(depth)}tag${">".repeat(depth)} ${todo()}\n`;
        expectLinearGrowth(growthFactor(nested, 500, (input) => extractLeakedToolCalls(input, tools)));
        const cues = (count) => `<function${"_calls"}>\n${"never. ".repeat(count)}never ${todo()}\n`;
        expectLinearGrowth(growthFactor(cues, 500, (input) => extractLeakedToolCalls(input, tools)));
        // The cue still suppresses recovery, so the fast path did not silently change the verdict.
        expect(extractLeakedToolCalls(cues(500), tools).calls).toHaveLength(0);
    });
});
describe("context-window tool_result truncation", () => {
    describe("middleOutTruncate", () => {
        it("returns text unchanged when within the limit", () => {
            expect(middleOutTruncate("hello world", 100)).toBe("hello world");
        });
        it("returns text unchanged when its length exactly equals the limit", () => {
            // Longer than the truncation marker, so `<=` is observable here: the marker-less
            // fallback for tiny limits would otherwise return the same text under either operator.
            const text = "A".repeat(200);
            expect(middleOutTruncate(text, 200)).toBe(text);
        });
        it.each([1, 5, 50])("stays within a limit too small to hold the truncation marker (%s)", (limit) => {
            expect(middleOutTruncate("A".repeat(500), limit)).toBe("A".repeat(limit));
        });
        it("does not end a marker-less truncation on a lone high surrogate", () => {
            // Index-based so a surrogate pair contributes BOTH of its code units to the assertion.
            const codeUnits = (value) => Array.from({ length: value.length }, (_, index) => value.charCodeAt(index));
            // The limit lands between the halves of the pair at index 3, which would otherwise be
            // emitted alone and make the payload un-encodable as UTF-8.
            const result = middleOutTruncate(`abc\uD83D\uDE00${"z".repeat(200)}`, 4);
            expect(codeUnits(result)).toEqual(codeUnits("abc"));
        });
        it("keeps the head and tail and inserts a truncation marker", () => {
            const text = "A".repeat(500) + "B".repeat(500);
            const result = middleOutTruncate(text, 200);
            expect(result.length).toBeLessThanOrEqual(200);
            expect(result).toContain("characters truncated to fit the model context window");
            expect(result.startsWith("A")).toBe(true);
            expect(result.endsWith("B")).toBe(true);
        });
        it("returns an empty string for a non-positive limit", () => {
            expect(middleOutTruncate("anything", 0)).toBe("");
        });
        // A lone surrogate cannot be encoded as UTF-8 and 400s the whole request.
        it("never splits a surrogate pair across the removed middle", () => {
            const pair = "\u{1F600}"; // one astral char = high + low surrogate
            const text = pair.repeat(400);
            const result = middleOutTruncate(text, 200);
            expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(result)).toBe(false);
        });
    });
    describe("truncateToolResultsToFitWindow", () => {
        const toolUseMessage = (id) => ({
            role: "assistant",
            content: [
                { type: "text", text: "Calling a tool." },
                { type: "tool_use", id, name: "some_tool", input: { a: 1 } },
            ],
        });
        const toolResultMessage = (id, content) => ({
            role: "user",
            content: [
                { type: "tool_result", tool_use_id: id, content },
                { type: "text", text: "<environment_details>env</environment_details>" },
            ],
        });
        const findBlock = (message, type) => message.content.find((block) => block.type === type);
        it("is a no-op when the conversation already fits the budget", () => {
            const messages = [
                toolUseMessage("t1"),
                toolResultMessage("t1", "small result"),
            ];
            const before = JSON.parse(JSON.stringify(messages));
            truncateToolResultsToFitWindow(messages, 100_000);
            expect(messages).toEqual(before);
        });
        it("returns messages untouched when the budget is not a usable number", () => {
            const messages = [
                toolUseMessage("t1"),
                toolResultMessage("t1", "Y".repeat(50_000)),
            ];
            const before = JSON.parse(JSON.stringify(messages));
            expect(truncateToolResultsToFitWindow(messages, 0).messages).toBe(messages);
            expect(truncateToolResultsToFitWindow(messages, Number.NaN).messages).toBe(messages);
            expect(messages).toEqual(before);
        });
        it("returns a remainingChars equal to a fresh scan on every path", () => {
            // The caller trusts remainingChars instead of re-scanning, so incremental bookkeeping
            // that drifts from estimateMessagesChars would silently admit an over-window request.
            const scenarios = [
                {
                    name: "unusable budget",
                    messages: [toolUseMessage("t1"), toolResultMessage("t1", "Y".repeat(50_000))],
                    budget: 0,
                },
                {
                    name: "already fits",
                    messages: [toolUseMessage("t1"), toolResultMessage("t1", "small result")],
                    budget: 100_000,
                },
                {
                    name: "single oversized result",
                    messages: [toolUseMessage("t1"), toolResultMessage("t1", "X".repeat(50_000))],
                    budget: 10_000,
                },
                {
                    name: "several results, largest first",
                    messages: [
                        toolUseMessage("t1"),
                        toolResultMessage("t1", "B".repeat(40_000)),
                        toolUseMessage("t2"),
                        toolResultMessage("t2", "C".repeat(20_000)),
                        toolUseMessage("t3"),
                        toolResultMessage("t3", "small but real result"),
                    ],
                    budget: 12_000,
                },
                {
                    name: "floor reached, budget unreachable",
                    messages: [
                        toolUseMessage("t1"),
                        toolResultMessage("t1", "D".repeat(30_000)),
                        toolUseMessage("t2"),
                        toolResultMessage("t2", "E".repeat(30_000)),
                    ],
                    budget: 100,
                },
                {
                    name: "array-form content with an image part",
                    messages: [
                        toolUseMessage("t1"),
                        {
                            role: "user",
                            content: [
                                {
                                    type: "tool_result",
                                    tool_use_id: "t1",
                                    content: [
                                        { type: "text", text: "Z".repeat(50_000) },
                                        {
                                            type: "image",
                                            source: { type: "base64", media_type: "image/png", data: "abc" },
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                    budget: 9_000,
                },
                {
                    name: "plain string turn and a non-string non-array tool_result",
                    messages: [
                        { role: "user", content: "a plain string turn" },
                        toolUseMessage("t1"),
                        toolResultMessage("t1", "F".repeat(50_000)),
                        {
                            role: "user",
                            content: [{ type: "tool_result", tool_use_id: "t2", content: undefined }],
                        },
                    ],
                    budget: 10_000,
                },
                {
                    name: "astral characters that truncation may trim by a surrogate",
                    messages: [toolUseMessage("t1"), toolResultMessage("t1", "😀".repeat(20_000))],
                    budget: 7_000,
                },
            ];
            for (const scenario of scenarios) {
                const { messages, remainingChars } = truncateToolResultsToFitWindow(scenario.messages, scenario.budget);
                expect(`${scenario.name}:${remainingChars}`).toBe(`${scenario.name}:${estimateMessagesChars(messages)}`);
            }
        });
        it("truncates the largest tool_result first, sparing a smaller one above the floor", () => {
            // Both results sit above MIN_TOOL_RESULT_CHARS, so descending order is what spares the
            // smaller one; ascending order would shrink it before reaching the larger result.
            const messages = [
                toolUseMessage("t1"),
                toolResultMessage("t1", "B".repeat(30_000)),
                toolUseMessage("t2"),
                toolResultMessage("t2", "C".repeat(5_000)),
            ];
            truncateToolResultsToFitWindow(messages, 20_000);
            expect(String(findBlock(messages[1], "tool_result").content)).toContain("characters truncated");
            expect(findBlock(messages[3], "tool_result").content).toBe("C".repeat(5_000));
        });
        it("truncates array-form tool_result content and preserves non-text parts", () => {
            const messages = [
                toolUseMessage("t1"),
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: "t1",
                            content: [
                                { type: "text", text: "Z".repeat(50_000) },
                                { type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } },
                            ],
                        },
                    ],
                },
            ];
            truncateToolResultsToFitWindow(messages, 10_000);
            const toolResult = findBlock(messages[1], "tool_result");
            const parts = toolResult.content;
            expect(parts[0].text).toContain("characters truncated");
            // Exact shape: a surviving original text part would leave a third element behind.
            expect(parts.map((part) => part.type)).toEqual(["text", "image"]);
        });
        it("ignores string content and skips messages that cannot hold tool_result blocks", () => {
            const messages = [
                { role: "user", content: "a plain string turn" },
                toolUseMessage("t1"),
                {
                    role: "user",
                    content: [
                        { type: "tool_result", tool_use_id: "t1", content: "W".repeat(50_000) },
                        { type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } },
                    ],
                },
            ];
            truncateToolResultsToFitWindow(messages, 10_000);
            expect(messages[0].content).toBe("a plain string turn");
            expect(String(findBlock(messages[2], "tool_result").content)).toContain("characters truncated");
        });
        it("ignores a tool_result whose content is neither string nor array", () => {
            const messages = [
                toolUseMessage("t1"),
                toolResultMessage("t1", "V".repeat(50_000)),
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "t2", content: undefined }],
                },
            ];
            truncateToolResultsToFitWindow(messages, 10_000);
            expect(findBlock(messages[2], "tool_result").content).toBeUndefined();
            expect(String(findBlock(messages[1], "tool_result").content)).toContain("characters truncated");
        });
        it("leaves every tool_result untouched when the conversation already fits the budget", () => {
            // Budget exceeds the estimated total, so the early return fires and nothing is trimmed.
            const messages = [
                toolUseMessage("t1"),
                toolResultMessage("t1", "U".repeat(3000)),
                toolUseMessage("t2"),
                toolResultMessage("t2", "T".repeat(2500)),
            ];
            truncateToolResultsToFitWindow(messages, 5700);
            expect(findBlock(messages[1], "tool_result").content).toBe("U".repeat(3000));
            expect(findBlock(messages[3], "tool_result").content).toBe("T".repeat(2500));
        });
        it("leaves a tool_result at or below the minimum size alone", () => {
            const shortResult = "S".repeat(1500);
            const messages = [
                toolUseMessage("t1"),
                toolResultMessage("t1", shortResult),
                toolUseMessage("t2"),
                toolResultMessage("t2", shortResult),
            ];
            truncateToolResultsToFitWindow(messages, 100);
            expect(findBlock(messages[1], "tool_result").content).toBe(shortResult);
            expect(findBlock(messages[3], "tool_result").content).toBe(shortResult);
        });
        it("shrinks an oversized tool_result so the conversation fits the budget", () => {
            const messages = [
                toolUseMessage("t1"),
                toolResultMessage("t1", "X".repeat(50_000)),
            ];
            truncateToolResultsToFitWindow(messages, 10_000);
            const toolResult = findBlock(messages[1], "tool_result");
            expect(toolResult.tool_use_id).toBe("t1"); // pairing preserved
            expect(String(toolResult.content).length).toBeLessThanOrEqual(10_000);
            expect(String(toolResult.content)).toContain("characters truncated");
        });
        it("truncates the largest tool_result first and leaves small ones intact", () => {
            const small = "small but real result";
            const messages = [
                toolUseMessage("t1"),
                toolResultMessage("t1", "B".repeat(40_000)),
                toolUseMessage("t2"),
                toolResultMessage("t2", small),
            ];
            truncateToolResultsToFitWindow(messages, 12_000);
            expect(String(findBlock(messages[1], "tool_result").content)).toContain("characters truncated");
            expect(findBlock(messages[3], "tool_result").content).toBe(small); // untouched
        });
        it("never truncates tool_use blocks, assistant text, or environment details", () => {
            const messages = [
                toolUseMessage("t1"),
                toolResultMessage("t1", "X".repeat(50_000)),
            ];
            truncateToolResultsToFitWindow(messages, 8_000);
            expect(findBlock(messages[0], "text").text).toBe("Calling a tool.");
            expect(findBlock(messages[0], "tool_use")).toMatchObject({ id: "t1", name: "some_tool" });
            expect(findBlock(messages[1], "text").text).toBe("<environment_details>env</environment_details>");
        });
        it("handles array-form tool_result content and keeps it valid", () => {
            const messages = [
                toolUseMessage("t1"),
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: "t1",
                            content: [{ type: "text", text: "Y".repeat(40_000) }],
                        },
                    ],
                },
            ];
            truncateToolResultsToFitWindow(messages, 8_000);
            const toolResult = findBlock(messages[1], "tool_result");
            expect(toolResult.tool_use_id).toBe("t1");
            expect(Array.isArray(toolResult.content)).toBe(true);
            const parts = toolResult.content;
            expect(parts[0].type).toBe("text");
            expect(String(parts[0].text)).toContain("characters truncated");
        });
    });
});
describe("getVsCodeLmModels", () => {
    const liveModel = (overrides = {}) => ({
        ...mockLanguageModelChat,
        id: "listed-model",
        vendor: "copilot",
        family: "listed-family",
        ...overrides,
    });
    beforeEach(() => clearAllMocks());
    it("returns serializable model metadata with host-reported image support", async () => {
        const model = liveModel({ capabilities: { supportsImageToText: true } });
        vi.mocked(vscode.lm.selectChatModels).mockResolvedValue([model]);
        const models = await getVsCodeLmModels();
        expect(models[0]).toMatchObject({ id: model.id, family: model.family, modelInfo: { supportsImages: true } });
        expect(models[0]).not.toHaveProperty("sendRequest");
        expect(models[0]).not.toHaveProperty("countTokens");
        expect(JSON.parse(JSON.stringify(models))).toMatchObject([
            { id: model.id, modelInfo: { supportsImages: true } },
        ]);
    });
    it("asks the host for every model, whatever the vendor", async () => {
        vi.mocked(vscode.lm.selectChatModels).mockResolvedValue([]);
        await getVsCodeLmModels();
        expect(vscode.lm.selectChatModels).toHaveBeenCalledWith({});
    });
    it("omits models that can never work", async () => {
        vi.mocked(vscode.lm.selectChatModels).mockResolvedValue([
            liveModel({ id: "claude-3.7-sonnet" }),
            liveModel({ id: "kept" }),
        ]);
        expect((await getVsCodeLmModels()).map((model) => model.id)).toEqual(["kept"]);
    });
    it("reports a host that has no models as an empty list", async () => {
        vi.mocked(vscode.lm.selectChatModels).mockResolvedValue(undefined);
        await expect(getVsCodeLmModels()).resolves.toEqual([]);
    });
    it("keeps its long-standing behaviour of answering a failed lookup with an empty list", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => { });
        vi.mocked(vscode.lm.selectChatModels).mockRejectedValue(new Error("host unavailable"));
        await expect(getVsCodeLmModels()).resolves.toEqual([]);
        expect(logged).toHaveBeenCalledWith(expect.stringContaining("host unavailable"));
        logged.mockRestore();
    });
});
describe("VsCodeLmHandler length-based token floor", () => {
    let handler;
    const largeResult = "X".repeat(30_000);
    const toolExchange = [
        { role: "user", content: "read it" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read_file", input: { path: "a" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: largeResult }] },
    ];
    beforeEach(() => {
        clearAllMocks();
        handler = new VsCodeLmHandler({ vsCodeLmModelSelector: { vendor: "test-vendor", family: "test-family" } });
        handler["client"] = mockLanguageModelChat;
        mockLanguageModelChat.countTokens.mockResolvedValue(10);
    });
    afterEach(() => {
        handler.dispose();
    });
    it("countTokens never reports less than the character-length estimate", async () => {
        const tokens = await handler.countTokens([
            { type: "tool_result", tool_use_id: "t1", content: largeResult },
        ]);
        expect(tokens).toBe(10_000);
    });
    it("reports usage input tokens of at least the length estimate when the client undercounts", async () => {
        mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
            stream: (async function* () {
                yield new vscode.LanguageModelTextPart("ok");
            })(),
        });
        const chunks = await collectStream(handler.createMessage("system", toolExchange, { taskId: "test-task" }));
        const usage = chunks.find((chunk) => chunk.type === "usage");
        expect(usage.inputTokens).toBe(10_009);
    });
    it("adds tool-schema characters to the usage floor", async () => {
        mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
            stream: (async function* () {
                yield new vscode.LanguageModelTextPart("ok");
            })(),
        });
        const buildTools = (descriptionLength) => [
            {
                type: "function",
                function: {
                    name: "lookup",
                    description: "D".repeat(descriptionLength),
                    parameters: { type: "object" },
                },
            },
        ];
        // The floor rounds up once over all characters; a schema length divisible by 3 keeps the sum exact.
        let descriptionLength = 3_000;
        while (JSON.stringify(buildTools(descriptionLength)).length % 3 !== 0)
            descriptionLength++;
        const tools = buildTools(descriptionLength);
        const chunks = await collectStream(handler.createMessage("system", toolExchange, { taskId: "test-task", tools }));
        const usage = chunks.find((chunk) => chunk.type === "usage");
        expect(usage.inputTokens).toBe(10_009 + JSON.stringify(tools).length / 3);
    });
});
describe("VsCodeLmHandler.measureInputOverageChars", () => {
    let handler;
    const textMessages = (chars) => [
        { role: "user", content: [{ type: "text", text: "X".repeat(chars) }] },
    ];
    beforeEach(() => {
        clearAllMocks();
        handler = new VsCodeLmHandler({ vsCodeLmModelSelector: { vendor: "test-vendor", family: "test-family" } });
        handler["client"] = mockLanguageModelChat;
        mockLanguageModelChat.countTokens.mockResolvedValue(10);
    });
    afterEach(() => {
        handler.dispose();
    });
    it("reports the characters createMessage needs removed before it accepts plain-text history", async () => {
        const oversized = textMessages(3_000_000);
        const overage = handler.measureInputOverageChars("system", oversized, { taskId: "test-task" });
        expect(overage).toBeGreaterThan(0);
        await expect(collectStream(handler.createMessage("system", oversized, { taskId: "test-task" }))).rejects.toThrow(/too large for this model's context window/);
        const fitted = textMessages(3_000_000 - Math.ceil(overage));
        expect(handler.measureInputOverageChars("system", fitted, { taskId: "test-task" })).toBeLessThanOrEqual(0);
        mockLanguageModelChat.sendRequest.mockResolvedValueOnce({
            stream: (async function* () {
                yield new vscode.LanguageModelTextPart("ok");
            })(),
        });
        const chunks = await collectStream(handler.createMessage("system", fitted, { taskId: "test-task" }));
        expect(chunks).toContainEqual({ type: "text", text: "ok" });
    });
    it("counts tool schemas against the budget", () => {
        const tools = [
            {
                type: "function",
                function: { name: "read_file", description: "D".repeat(5_000), parameters: { type: "object" } },
            },
        ];
        const messages = textMessages(1_000);
        const withoutTools = handler.measureInputOverageChars("system", messages, { taskId: "test-task" });
        const withTools = handler.measureInputOverageChars("system", messages, { taskId: "test-task", tools });
        expect(withTools - withoutTools).toBe(JSON.stringify(tools).length);
    });
});
//# sourceMappingURL=vscode-lm.spec.js.map