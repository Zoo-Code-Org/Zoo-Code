// npx vitest run src/api/transform/__tests__/gemini-format.spec.ts
import { signedAssistantMessage } from "../../../test-utils/thought-signature";
import { GEMINI_THOUGHT_SIGNATURE_BYPASS, convertAnthropicMessageToGemini } from "../gemini-format";
describe("convertAnthropicMessageToGemini", () => {
    it("should convert a simple text message", () => {
        const anthropicMessage = {
            role: "user",
            content: "Hello, world!",
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage);
        expect(result).toEqual([
            {
                role: "user",
                parts: [{ text: "Hello, world!" }],
            },
        ]);
    });
    it("should convert assistant role to model role", () => {
        const anthropicMessage = {
            role: "assistant",
            content: "I'm an assistant",
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage);
        expect(result).toEqual([
            {
                role: "model",
                parts: [{ text: "I'm an assistant" }],
            },
        ]);
    });
    it("should convert a message with text blocks", () => {
        const anthropicMessage = {
            role: "user",
            content: [
                { type: "text", text: "First paragraph" },
                { type: "text", text: "Second paragraph" },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage);
        expect(result).toEqual([
            {
                role: "user",
                parts: [{ text: "First paragraph" }, { text: "Second paragraph" }],
            },
        ]);
    });
    it("should convert a message with an image", () => {
        const anthropicMessage = {
            role: "user",
            content: [
                { type: "text", text: "Check out this image:" },
                {
                    type: "image",
                    source: {
                        type: "base64",
                        media_type: "image/jpeg",
                        data: "base64encodeddata",
                    },
                },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage);
        expect(result).toEqual([
            {
                role: "user",
                parts: [
                    { text: "Check out this image:" },
                    {
                        inlineData: {
                            data: "base64encodeddata",
                            mimeType: "image/jpeg",
                        },
                    },
                ],
            },
        ]);
    });
    it("should throw an error for unsupported image source type", () => {
        const anthropicMessage = {
            role: "user",
            content: [
                {
                    type: "image",
                    source: {
                        type: "url", // Not supported
                        url: "https://example.com/image.jpg",
                    },
                },
            ],
        };
        expect(() => convertAnthropicMessageToGemini(anthropicMessage)).toThrow("Unsupported image source type");
    });
    it("should convert a message with tool use", () => {
        const anthropicMessage = {
            role: "assistant",
            content: [
                { type: "text", text: "Let me calculate that for you." },
                {
                    type: "tool_use",
                    id: "calc-123",
                    name: "calculator",
                    input: { operation: "add", numbers: [2, 3] },
                },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage);
        // thoughtSignature must be base64-encoded: the Gemini API documents Part.thoughtSignature
        // as "Encoded as base64 string". Sending the raw bypass token without base64 encoding fails
        // on Vertex AI (Gemini 3.1/3.5 strict validation), causing empty-response loops on turn 2+.
        const expectedBypassToken = Buffer.from("skip_thought_signature_validator").toString("base64");
        expect(result).toEqual([
            {
                role: "model",
                parts: [
                    { text: "Let me calculate that for you." },
                    {
                        functionCall: {
                            name: "calculator",
                            args: { operation: "add", numbers: [2, 3] },
                        },
                        thoughtSignature: expectedBypassToken,
                    },
                ],
            },
        ]);
    });
    it("should only attach thoughtSignature to the first functionCall in the message", () => {
        const anthropicMessage = {
            role: "assistant",
            content: [
                { type: "thoughtSignature", thoughtSignature: "sig-123" },
                { type: "tool_use", id: "call-1", name: "toolA", input: { a: 1 } },
                { type: "tool_use", id: "call-2", name: "toolB", input: { b: 2 } },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage);
        expect(result).toHaveLength(1);
        const parts = result[0].parts;
        const functionCallParts = parts.filter((p) => p.functionCall);
        expect(functionCallParts).toHaveLength(2);
        expect(functionCallParts[0].thoughtSignature).toBe("sig-123");
        expect(functionCallParts[1].thoughtSignature).toBeUndefined();
    });
    it("should send the bypass instead of a signature that another backend minted", () => {
        const result = convertAnthropicMessageToGemini(signedAssistantMessage(["call-1"], {
            signature: "sig-123",
            origin: "litellm|http://localhost:4000|gemini-3-pro",
        }));
        expect(result[0]?.parts).toEqual([
            expect.objectContaining({
                functionCall: expect.anything(),
                thoughtSignature: GEMINI_THOUGHT_SIGNATURE_BYPASS,
            }),
        ]);
    });
    it("should convert a message with tool result as string", () => {
        const toolIdToName = new Map();
        toolIdToName.set("calculator-123", "calculator");
        const anthropicMessage = {
            role: "user",
            content: [
                { type: "text", text: "Here's the result:" },
                {
                    type: "tool_result",
                    tool_use_id: "calculator-123",
                    content: "The result is 5",
                },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName });
        expect(result).toEqual([
            {
                role: "user",
                parts: [
                    { text: "Here's the result:" },
                    {
                        functionResponse: {
                            name: "calculator",
                            response: {
                                name: "calculator",
                                content: "The result is 5",
                            },
                        },
                    },
                ],
            },
        ]);
    });
    it("should preserve an empty tool result as a user function response", () => {
        const toolIdToName = new Map([["calculator-123", "calculator"]]);
        const anthropicMessage = {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: "calculator-123",
                    content: "",
                },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName });
        expect(result).toEqual([
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            name: "calculator",
                            response: { name: "calculator", content: "(empty)" },
                        },
                    },
                ],
            },
        ]);
    });
    it("should preserve an empty tool result array as a user function response", () => {
        const toolIdToName = new Map([["calculator-123", "calculator"]]);
        const anthropicMessage = {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: "calculator-123",
                    content: [],
                },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName });
        expect(result).toEqual([
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            name: "calculator",
                            response: { name: "calculator", content: "(empty)" },
                        },
                    },
                ],
            },
        ]);
    });
    it("should convert a message with tool result as array with text only", () => {
        const toolIdToName = new Map();
        toolIdToName.set("search-123", "search");
        const anthropicMessage = {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: "search-123",
                    content: [
                        { type: "text", text: "First result" },
                        { type: "text", text: "Second result" },
                    ],
                },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName });
        expect(result).toEqual([
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            name: "search",
                            response: {
                                name: "search",
                                content: "First result\n\nSecond result",
                            },
                        },
                    },
                ],
            },
        ]);
    });
    it("should convert a message with tool result as array with text and images", () => {
        const toolIdToName = new Map();
        toolIdToName.set("search-123", "search");
        const anthropicMessage = {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: "search-123",
                    content: [
                        { type: "text", text: "Search results:" },
                        {
                            type: "image",
                            source: {
                                type: "base64",
                                media_type: "image/png",
                                data: "image1data",
                            },
                        },
                        {
                            type: "image",
                            source: {
                                type: "base64",
                                media_type: "image/jpeg",
                                data: "image2data",
                            },
                        },
                    ],
                },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName });
        expect(result).toEqual([
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            name: "search",
                            response: {
                                name: "search",
                                content: "Search results:\n\n(See next part for image)",
                            },
                        },
                    },
                    {
                        inlineData: {
                            data: "image1data",
                            mimeType: "image/png",
                        },
                    },
                    {
                        inlineData: {
                            data: "image2data",
                            mimeType: "image/jpeg",
                        },
                    },
                ],
            },
        ]);
    });
    it("should convert a message with tool result containing only images", () => {
        const toolIdToName = new Map();
        toolIdToName.set("imagesearch-123", "imagesearch");
        const anthropicMessage = {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: "imagesearch-123",
                    content: [
                        {
                            type: "image",
                            source: {
                                type: "base64",
                                media_type: "image/png",
                                data: "onlyimagedata",
                            },
                        },
                    ],
                },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName });
        expect(result).toEqual([
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            name: "imagesearch",
                            response: {
                                name: "imagesearch",
                                content: "\n\n(See next part for image)",
                            },
                        },
                    },
                    {
                        inlineData: {
                            data: "onlyimagedata",
                            mimeType: "image/png",
                        },
                    },
                ],
            },
        ]);
    });
    it("should handle tool names with hyphens using toolIdToName map", () => {
        const toolIdToName = new Map();
        toolIdToName.set("search-files-123", "search-files");
        const anthropicMessage = {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: "search-files-123",
                    content: "found files",
                },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName });
        expect(result).toEqual([
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            name: "search-files",
                            response: {
                                name: "search-files",
                                content: "found files",
                            },
                        },
                    },
                ],
            },
        ]);
    });
    it("should throw error when toolIdToName map is not provided", () => {
        const anthropicMessage = {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: "calculator-123",
                    content: "result is 5",
                },
            ],
        };
        expect(() => convertAnthropicMessageToGemini(anthropicMessage)).toThrow('Unable to find tool name for tool_use_id "calculator-123"');
    });
    it("should throw error when tool_use_id is not in the map", () => {
        const toolIdToName = new Map();
        toolIdToName.set("other-tool-456", "other-tool");
        const anthropicMessage = {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: "calculator-123",
                    content: "result is 5",
                },
            ],
        };
        expect(() => convertAnthropicMessageToGemini(anthropicMessage, { toolIdToName })).toThrow('Unable to find tool name for tool_use_id "calculator-123"');
    });
    it("should skip unsupported content block types", () => {
        const anthropicMessage = {
            role: "user",
            content: [
                {
                    type: "unknown_type", // Unsupported type
                    data: "some data",
                },
                { type: "text", text: "Valid content" },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage);
        expect(result).toEqual([
            {
                role: "user",
                parts: [{ text: "Valid content" }],
            },
        ]);
    });
    it("should skip reasoning content blocks", () => {
        const anthropicMessage = {
            role: "assistant",
            content: [
                {
                    type: "reasoning",
                    text: "Let me think about this...",
                },
                { type: "text", text: "Here's my answer" },
            ],
        };
        const result = convertAnthropicMessageToGemini(anthropicMessage);
        expect(result).toEqual([
            {
                role: "model",
                parts: [{ text: "Here's my answer" }],
            },
        ]);
    });
});
//# sourceMappingURL=gemini-format.spec.js.map