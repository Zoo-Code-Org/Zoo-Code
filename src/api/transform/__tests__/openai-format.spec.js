// pnpm exec vitest run api/transform/__tests__/openai-format.spec.ts
import { convertToOpenAiMessages, consolidateReasoningDetails, sanitizeGeminiMessages, } from "../openai-format";
import { normalizeMistralToolCallId } from "../mistral-format";
import { expectNoLoneSurrogates } from "../../../test-utils/surrogates";
describe("convertToOpenAiMessages", () => {
    it("should convert simple text messages", () => {
        const anthropicMessages = [
            {
                role: "user",
                content: "Hello",
            },
            {
                role: "assistant",
                content: "Hi there!",
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        expect(openAiMessages).toHaveLength(2);
        expect(openAiMessages[0]).toEqual({
            role: "user",
            content: "Hello",
        });
        expect(openAiMessages[1]).toEqual({
            role: "assistant",
            content: "Hi there!",
        });
    });
    it("should handle messages with image content", () => {
        const anthropicMessages = [
            {
                role: "user",
                content: [
                    {
                        type: "text",
                        text: "What is in this image?",
                    },
                    {
                        type: "image",
                        source: {
                            type: "base64",
                            media_type: "image/jpeg",
                            data: "base64data",
                        },
                    },
                ],
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        expect(openAiMessages).toHaveLength(1);
        expect(openAiMessages[0].role).toBe("user");
        const content = openAiMessages[0].content;
        expect(Array.isArray(content)).toBe(true);
        expect(content).toHaveLength(2);
        expect(content[0]).toEqual({ type: "text", text: "What is in this image?" });
        expect(content[1]).toEqual({
            type: "image_url",
            image_url: { url: "data:image/jpeg;base64,base64data" },
        });
    });
    it("should handle messages with URL image content", () => {
        const anthropicMessages = [
            {
                role: "user",
                content: [
                    { type: "text", text: "What is in this image?" },
                    {
                        type: "image",
                        source: { type: "url", url: "https://example.com/image.png" },
                    },
                ],
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        const content = openAiMessages[0].content;
        expect(content[1]).toEqual({
            type: "image_url",
            image_url: { url: "https://example.com/image.png" },
        });
    });
    it("should fall back to [Image] placeholder for unsupported image source types", () => {
        const anthropicMessages = [
            {
                role: "user",
                content: [
                    {
                        type: "image",
                        source: { type: "file" },
                    },
                ],
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        const content = openAiMessages[0].content;
        expect(content[0]).toEqual({ type: "text", text: "[Image]" });
    });
    it("should handle non-text/non-image blocks in tool results as empty string", () => {
        const anthropicMessages = [
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "tool-1",
                        content: [
                            { type: "text", text: "some text" },
                            {
                                type: "document",
                                source: { type: "base64", media_type: "application/pdf", data: "abc" },
                            },
                        ],
                    },
                ],
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        expect(openAiMessages[0].role).toBe("tool");
        expect(openAiMessages[0].content).toBe("some text\n");
    });
    it("should handle base64 image in tool result with placeholder", () => {
        const anthropicMessages = [
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "tool-1",
                        content: [
                            {
                                type: "image",
                                source: { type: "base64", media_type: "image/png", data: "base64data" },
                            },
                        ],
                    },
                ],
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        expect(openAiMessages[0].role).toBe("tool");
        // base64 images in tool results emit a placeholder; the image itself is
        // flushed in a separate user message (see comment block in openai-format.ts)
        expect(openAiMessages[0].content).toBe("(see following user message for image)");
    });
    it("should render [Image] placeholder for URL image in tool result", () => {
        const anthropicMessages = [
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "tool-1",
                        content: [
                            {
                                type: "image",
                                source: { type: "url", url: "https://example.com/img.png" },
                            },
                        ],
                    },
                ],
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        expect(openAiMessages[0].role).toBe("tool");
        expect(openAiMessages[0].content).toBe("[Image]");
    });
    it("should handle assistant messages with tool use (no normalization without normalizeToolCallId)", () => {
        const anthropicMessages = [
            {
                role: "assistant",
                content: [
                    {
                        type: "text",
                        text: "Let me check the weather.",
                    },
                    {
                        type: "tool_use",
                        id: "weather-123",
                        name: "get_weather",
                        input: { city: "London" },
                    },
                ],
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        expect(openAiMessages).toHaveLength(1);
        const assistantMessage = openAiMessages[0];
        expect(assistantMessage.role).toBe("assistant");
        expect(assistantMessage.content).toBe("Let me check the weather.");
        expect(assistantMessage.tool_calls).toHaveLength(1);
        expect(assistantMessage.tool_calls[0]).toEqual({
            id: "weather-123", // Not normalized without normalizeToolCallId function
            type: "function",
            function: {
                name: "get_weather",
                arguments: JSON.stringify({ city: "London" }),
            },
        });
    });
    it("should handle user messages with tool results (no normalization without normalizeToolCallId)", () => {
        const anthropicMessages = [
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "weather-123",
                        content: "Current temperature in London: 20°C",
                    },
                ],
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        expect(openAiMessages).toHaveLength(1);
        const toolMessage = openAiMessages[0];
        expect(toolMessage.role).toBe("tool");
        expect(toolMessage.tool_call_id).toBe("weather-123"); // Not normalized without normalizeToolCallId function
        expect(toolMessage.content).toBe("Current temperature in London: 20°C");
    });
    it("should normalize tool call IDs when normalizeToolCallId function is provided", () => {
        const anthropicMessages = [
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_use",
                        id: "call_5019f900a247472bacde0b82",
                        name: "read_file",
                        input: { path: "test.ts" },
                    },
                ],
            },
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "call_5019f900a247472bacde0b82",
                        content: "file contents",
                    },
                ],
            },
        ];
        // With normalizeToolCallId function - should normalize
        const openAiMessages = convertToOpenAiMessages(anthropicMessages, {
            normalizeToolCallId: normalizeMistralToolCallId,
        });
        const assistantMessage = openAiMessages[0];
        expect(assistantMessage.tool_calls[0].id).toBe(normalizeMistralToolCallId("call_5019f900a247472bacde0b82"));
        const toolMessage = openAiMessages[1];
        expect(toolMessage.tool_call_id).toBe(normalizeMistralToolCallId("call_5019f900a247472bacde0b82"));
    });
    it("should not normalize tool call IDs when normalizeToolCallId function is not provided", () => {
        const anthropicMessages = [
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_use",
                        id: "call_5019f900a247472bacde0b82",
                        name: "read_file",
                        input: { path: "test.ts" },
                    },
                ],
            },
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "call_5019f900a247472bacde0b82",
                        content: "file contents",
                    },
                ],
            },
        ];
        // Without normalizeToolCallId function - should NOT normalize
        const openAiMessages = convertToOpenAiMessages(anthropicMessages, {});
        const assistantMessage = openAiMessages[0];
        expect(assistantMessage.tool_calls[0].id).toBe("call_5019f900a247472bacde0b82");
        const toolMessage = openAiMessages[1];
        expect(toolMessage.tool_call_id).toBe("call_5019f900a247472bacde0b82");
    });
    it("should use custom normalization function when provided", () => {
        const anthropicMessages = [
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_use",
                        id: "toolu_123",
                        name: "test_tool",
                        input: {},
                    },
                ],
            },
        ];
        // Custom normalization function that prefixes with "custom_"
        const customNormalizer = (id) => `custom_${id}`;
        const openAiMessages = convertToOpenAiMessages(anthropicMessages, { normalizeToolCallId: customNormalizer });
        const assistantMessage = openAiMessages[0];
        expect(assistantMessage.tool_calls[0].id).toBe("custom_toolu_123");
    });
    it("should use empty string for content when assistant message has only tool calls (Gemini compatibility)", () => {
        // This test ensures that assistant messages with only tool_use blocks (no text)
        // have content set to "" instead of undefined. Gemini (via OpenRouter) requires
        // every message to have at least one "parts" field, which fails if content is undefined.
        // See: ROO-425
        const anthropicMessages = [
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_use",
                        id: "tool-123",
                        name: "read_file",
                        input: { path: "test.ts" },
                    },
                ],
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        expect(openAiMessages).toHaveLength(1);
        const assistantMessage = openAiMessages[0];
        expect(assistantMessage.role).toBe("assistant");
        // Content should be an empty string, NOT undefined
        expect(assistantMessage.content).toBe("");
        expect(assistantMessage.tool_calls).toHaveLength(1);
        expect(assistantMessage.tool_calls[0].id).toBe("tool-123");
    });
    it('should use "(empty)" placeholder for tool result with empty content (Gemini compatibility)', () => {
        // This test ensures that tool messages with empty content get a placeholder instead
        // of an empty string. Gemini (via OpenRouter) requires function responses to have
        // non-empty content in the "parts" field, and an empty string causes validation failure
        // with error: "Unable to submit request because it must include at least one parts field"
        const anthropicMessages = [
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "tool-123",
                        content: "", // Empty string content
                    },
                ],
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        expect(openAiMessages).toHaveLength(1);
        const toolMessage = openAiMessages[0];
        expect(toolMessage.role).toBe("tool");
        expect(toolMessage.tool_call_id).toBe("tool-123");
        // Content should be "(empty)" placeholder, NOT empty string
        expect(toolMessage.content).toBe("(empty)");
    });
    it('should use "(empty)" placeholder for tool result with undefined content (Gemini compatibility)', () => {
        const anthropicMessages = [
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "tool-456",
                        // content is undefined/not provided
                    },
                ],
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        expect(openAiMessages).toHaveLength(1);
        const toolMessage = openAiMessages[0];
        expect(toolMessage.role).toBe("tool");
        expect(toolMessage.content).toBe("(empty)");
    });
    it('should use "(empty)" placeholder for tool result with empty array content (Gemini compatibility)', () => {
        const anthropicMessages = [
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "tool-789",
                        content: [], // Empty array
                    },
                ],
            },
        ];
        const openAiMessages = convertToOpenAiMessages(anthropicMessages);
        expect(openAiMessages).toHaveLength(1);
        const toolMessage = openAiMessages[0];
        expect(toolMessage.role).toBe("tool");
        expect(toolMessage.content).toBe("(empty)");
    });
    describe("empty text block filtering", () => {
        it("should filter out empty text blocks from user messages (Gemini compatibility)", () => {
            // This test ensures that user messages with empty text blocks are filtered out
            // to prevent "must include at least one parts field" error from Gemini (via OpenRouter).
            // Empty text blocks can occur in edge cases during message construction.
            const anthropicMessages = [
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: "", // Empty text block should be filtered out
                        },
                        {
                            type: "text",
                            text: "Hello, how are you?",
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            expect(openAiMessages).toHaveLength(1);
            expect(openAiMessages[0].role).toBe("user");
            const content = openAiMessages[0].content;
            // Should only have the non-empty text block
            expect(content).toHaveLength(1);
            expect(content[0]).toEqual({ type: "text", text: "Hello, how are you?" });
        });
        it("should not create user message when all text blocks are empty (Gemini compatibility)", () => {
            // If all text blocks are empty, no user message should be created
            const anthropicMessages = [
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: "", // Empty
                        },
                        {
                            type: "text",
                            text: "", // Also empty
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            // No messages should be created since all content is empty
            expect(openAiMessages).toHaveLength(0);
        });
        it("should preserve image blocks when filtering empty text blocks", () => {
            const anthropicMessages = [
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: "", // Empty text block should be filtered out
                        },
                        {
                            type: "image",
                            source: {
                                type: "base64",
                                media_type: "image/png",
                                data: "base64data",
                            },
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            expect(openAiMessages).toHaveLength(1);
            expect(openAiMessages[0].role).toBe("user");
            const content = openAiMessages[0].content;
            // Should only have the image block
            expect(content).toHaveLength(1);
            expect(content[0]).toEqual({
                type: "image_url",
                image_url: { url: "data:image/png;base64,base64data" },
            });
        });
    });
    describe("mergeToolResultText option", () => {
        it("should merge text content into last tool message when mergeToolResultText is true", () => {
            const anthropicMessages = [
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: "tool-123",
                            content: "Tool result content",
                        },
                        {
                            type: "text",
                            text: "<environment_details>\nSome context\n</environment_details>",
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages, { mergeToolResultText: true });
            // Should produce only one tool message with merged content
            expect(openAiMessages).toHaveLength(1);
            const toolMessage = openAiMessages[0];
            expect(toolMessage.role).toBe("tool");
            expect(toolMessage.tool_call_id).toBe("tool-123");
            expect(toolMessage.content).toBe("Tool result content\n\n<environment_details>\nSome context\n</environment_details>");
        });
        it("should merge text into last tool message when multiple tool results exist", () => {
            const anthropicMessages = [
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: "call_1",
                            content: "First result",
                        },
                        {
                            type: "tool_result",
                            tool_use_id: "call_2",
                            content: "Second result",
                        },
                        {
                            type: "text",
                            text: "<environment_details>Context</environment_details>",
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages, { mergeToolResultText: true });
            // Should produce two tool messages, with text merged into the last one
            expect(openAiMessages).toHaveLength(2);
            expect(openAiMessages[0].content).toBe("First result");
            expect(openAiMessages[1].content).toBe("Second result\n\n<environment_details>Context</environment_details>");
        });
        it("should NOT merge text when images are present (fall back to user message)", () => {
            const anthropicMessages = [
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: "tool-123",
                            content: "Tool result content",
                        },
                        {
                            type: "image",
                            source: {
                                type: "base64",
                                media_type: "image/png",
                                data: "base64data",
                            },
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages, { mergeToolResultText: true });
            // Should produce a tool message AND a user message (because image is present)
            expect(openAiMessages).toHaveLength(2);
            expect(openAiMessages[0].role).toBe("tool");
            expect(openAiMessages[1].role).toBe("user");
        });
        it("should create separate user message when mergeToolResultText is false", () => {
            const anthropicMessages = [
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: "tool-123",
                            content: "Tool result content",
                        },
                        {
                            type: "text",
                            text: "<environment_details>\nSome context\n</environment_details>",
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages, { mergeToolResultText: false });
            // Should produce a tool message AND a separate user message (default behavior)
            expect(openAiMessages).toHaveLength(2);
            expect(openAiMessages[0].role).toBe("tool");
            expect(openAiMessages[0].content).toBe("Tool result content");
            expect(openAiMessages[1].role).toBe("user");
        });
        it("should work with normalizeToolCallId when mergeToolResultText is true", () => {
            const anthropicMessages = [
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: "call_5019f900a247472bacde0b82",
                            content: "Tool result content",
                        },
                        {
                            type: "text",
                            text: "<environment_details>Context</environment_details>",
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages, {
                mergeToolResultText: true,
                normalizeToolCallId: normalizeMistralToolCallId,
            });
            // Should merge AND normalize the ID
            expect(openAiMessages).toHaveLength(1);
            const toolMessage = openAiMessages[0];
            expect(toolMessage.role).toBe("tool");
            expect(toolMessage.tool_call_id).toBe(normalizeMistralToolCallId("call_5019f900a247472bacde0b82"));
            expect(toolMessage.content).toBe("Tool result content\n\n<environment_details>Context</environment_details>");
        });
        it("should handle user messages with only text content (no tool results)", () => {
            const anthropicMessages = [
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: "Hello, how are you?",
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages, { mergeToolResultText: true });
            // Should produce a normal user message
            expect(openAiMessages).toHaveLength(1);
            expect(openAiMessages[0].role).toBe("user");
        });
    });
    describe("reasoning_details transformation", () => {
        it("should preserve reasoning_details when assistant content is a string", () => {
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: "Why don't scientists trust atoms? Because they make up everything!",
                    reasoning_details: [
                        {
                            type: "reasoning.summary",
                            summary: "The user asked for a joke.",
                            format: "xai-responses-v1",
                            index: 0,
                        },
                        {
                            type: "reasoning.encrypted",
                            data: "encrypted_data_here",
                            id: "rs_abc",
                            format: "xai-responses-v1",
                            index: 0,
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            expect(openAiMessages).toHaveLength(1);
            const assistantMessage = openAiMessages[0];
            expect(assistantMessage.role).toBe("assistant");
            expect(assistantMessage.content).toBe("Why don't scientists trust atoms? Because they make up everything!");
            expect(assistantMessage.reasoning_details).toHaveLength(2);
            expect(assistantMessage.reasoning_details[0].type).toBe("reasoning.summary");
            expect(assistantMessage.reasoning_details[1].type).toBe("reasoning.encrypted");
            expect(assistantMessage.reasoning_details[1].id).toBe("rs_abc");
        });
        it("should strip id from openai-responses-v1 blocks even when assistant content is a string", () => {
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: "Ok.",
                    reasoning_details: [
                        {
                            type: "reasoning.summary",
                            id: "rs_should_be_stripped",
                            format: "openai-responses-v1",
                            index: 0,
                            summary: "internal",
                            data: "gAAAAA...",
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            expect(openAiMessages).toHaveLength(1);
            const assistantMessage = openAiMessages[0];
            expect(assistantMessage.reasoning_details).toHaveLength(1);
            expect(assistantMessage.reasoning_details[0].format).toBe("openai-responses-v1");
            expect(assistantMessage.reasoning_details[0].id).toBeUndefined();
        });
        it("should pass through all reasoning_details without extracting to top-level reasoning", () => {
            // This simulates the stored format after receiving from xAI/Roo API
            // The provider (roo.ts) now consolidates all reasoning into reasoning_details
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "I'll help you with that." }],
                    reasoning_details: [
                        {
                            type: "reasoning.summary",
                            summary: '<xai:function_call name="update_todo_list">\n\n## Reviewing task progress',
                            format: "xai-responses-v1",
                            index: 0,
                        },
                        {
                            type: "reasoning.encrypted",
                            data: "PParvy65fOb8AhUd9an7yZ3wBF2KCQPL3zhjPNve8parmyG/Xw2K7HZn...",
                            id: "rs_ce73018c-40cc-49b1-c589-902c53f4a16a",
                            format: "xai-responses-v1",
                            index: 0,
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            expect(openAiMessages).toHaveLength(1);
            const assistantMessage = openAiMessages[0];
            expect(assistantMessage.role).toBe("assistant");
            // Should NOT have top-level reasoning field - we only use reasoning_details now
            expect(assistantMessage.reasoning).toBeUndefined();
            // Should pass through all reasoning_details preserving all fields
            expect(assistantMessage.reasoning_details).toHaveLength(2);
            expect(assistantMessage.reasoning_details[0].type).toBe("reasoning.summary");
            expect(assistantMessage.reasoning_details[0].summary).toBe('<xai:function_call name="update_todo_list">\n\n## Reviewing task progress');
            expect(assistantMessage.reasoning_details[1].type).toBe("reasoning.encrypted");
            expect(assistantMessage.reasoning_details[1].id).toBe("rs_ce73018c-40cc-49b1-c589-902c53f4a16a");
            expect(assistantMessage.reasoning_details[1].data).toBe("PParvy65fOb8AhUd9an7yZ3wBF2KCQPL3zhjPNve8parmyG/Xw2K7HZn...");
        });
        it("should strip id from openai-responses-v1 blocks to avoid 404 errors (store: false)", () => {
            // IMPORTANT: OpenAI's API returns a 404 error when we send back an `id` for
            // reasoning blocks with format "openai-responses-v1" because we don't use
            // `store: true` (we handle conversation state client-side). The error message is:
            // "'{id}' not found. Items are not persisted when `store` is set to false."
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [
                        {
                            type: "tool_use",
                            id: "call_Tb4KVEmEpEAA8W1QcxjyD5Nh",
                            name: "attempt_completion",
                            input: {
                                result: "Why did the developer go broke?\n\nBecause they used up all their cache.",
                            },
                        },
                    ],
                    reasoning_details: [
                        {
                            type: "reasoning.summary",
                            id: "rs_0de1fb80387fb36501694ad8d71c3081949934e6bb177e5ec5",
                            format: "openai-responses-v1",
                            index: 0,
                            summary: "It looks like I need to make sure I'm using the tool every time.",
                            data: "gAAAAABpStjXioDMX8RUobc7k-eKqax9WrI97bok93IkBI6X6eBY...",
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            expect(openAiMessages).toHaveLength(1);
            const assistantMessage = openAiMessages[0];
            // Should NOT have top-level reasoning field - we only use reasoning_details now
            expect(assistantMessage.reasoning).toBeUndefined();
            // Should pass through reasoning_details preserving most fields BUT stripping id
            expect(assistantMessage.reasoning_details).toHaveLength(1);
            expect(assistantMessage.reasoning_details[0].type).toBe("reasoning.summary");
            // id should be STRIPPED for openai-responses-v1 format to avoid 404 errors
            expect(assistantMessage.reasoning_details[0].id).toBeUndefined();
            expect(assistantMessage.reasoning_details[0].summary).toBe("It looks like I need to make sure I'm using the tool every time.");
            expect(assistantMessage.reasoning_details[0].data).toBe("gAAAAABpStjXioDMX8RUobc7k-eKqax9WrI97bok93IkBI6X6eBY...");
            expect(assistantMessage.reasoning_details[0].format).toBe("openai-responses-v1");
            // Should have tool_calls
            expect(assistantMessage.tool_calls).toHaveLength(1);
            expect(assistantMessage.tool_calls[0].id).toBe("call_Tb4KVEmEpEAA8W1QcxjyD5Nh");
        });
        it("should preserve id for non-openai-responses-v1 formats (e.g., xai-responses-v1)", () => {
            // For other formats like xai-responses-v1, we should preserve the id
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Response" }],
                    reasoning_details: [
                        {
                            type: "reasoning.encrypted",
                            id: "rs_ce73018c-40cc-49b1-c589-902c53f4a16a",
                            format: "xai-responses-v1",
                            data: "encrypted_data_here",
                            index: 0,
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            expect(openAiMessages).toHaveLength(1);
            const assistantMessage = openAiMessages[0];
            // Should preserve id for xai-responses-v1 format
            expect(assistantMessage.reasoning_details).toHaveLength(1);
            expect(assistantMessage.reasoning_details[0].id).toBe("rs_ce73018c-40cc-49b1-c589-902c53f4a16a");
            expect(assistantMessage.reasoning_details[0].format).toBe("xai-responses-v1");
        });
        it("should handle assistant messages with tool_calls and reasoning_details", () => {
            // This simulates a message with both tool calls and reasoning
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [
                        {
                            type: "tool_use",
                            id: "call_62462410",
                            name: "read_file",
                            input: { files: [{ path: "alphametics.go" }] },
                        },
                    ],
                    reasoning_details: [
                        {
                            type: "reasoning.summary",
                            summary: "## Reading the file to understand the structure",
                            format: "xai-responses-v1",
                            index: 0,
                        },
                        {
                            type: "reasoning.encrypted",
                            data: "encrypted_data_here",
                            id: "rs_12345",
                            format: "xai-responses-v1",
                            index: 0,
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            expect(openAiMessages).toHaveLength(1);
            const assistantMessage = openAiMessages[0];
            // Should NOT have top-level reasoning field
            expect(assistantMessage.reasoning).toBeUndefined();
            // Should pass through all reasoning_details
            expect(assistantMessage.reasoning_details).toHaveLength(2);
            // Should have tool_calls
            expect(assistantMessage.tool_calls).toHaveLength(1);
            expect(assistantMessage.tool_calls[0].id).toBe("call_62462410");
            expect(assistantMessage.tool_calls[0].function.name).toBe("read_file");
        });
        it("should pass through reasoning_details with only encrypted blocks", () => {
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Response text" }],
                    reasoning_details: [
                        {
                            type: "reasoning.encrypted",
                            data: "encrypted_data",
                            id: "rs_only_encrypted",
                            format: "xai-responses-v1",
                            index: 0,
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            expect(openAiMessages).toHaveLength(1);
            const assistantMessage = openAiMessages[0];
            // Should NOT have reasoning field
            expect(assistantMessage.reasoning).toBeUndefined();
            // Should still pass through reasoning_details
            expect(assistantMessage.reasoning_details).toHaveLength(1);
            expect(assistantMessage.reasoning_details[0].type).toBe("reasoning.encrypted");
        });
        it("should pass through reasoning_details even when only summary blocks exist (no encrypted)", () => {
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Response text" }],
                    reasoning_details: [
                        {
                            type: "reasoning.summary",
                            summary: "Just a summary, no encrypted content",
                            format: "xai-responses-v1",
                            index: 0,
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            expect(openAiMessages).toHaveLength(1);
            const assistantMessage = openAiMessages[0];
            // Should NOT have top-level reasoning field
            expect(assistantMessage.reasoning).toBeUndefined();
            // Should pass through reasoning_details preserving the summary block
            expect(assistantMessage.reasoning_details).toHaveLength(1);
            expect(assistantMessage.reasoning_details[0].type).toBe("reasoning.summary");
            expect(assistantMessage.reasoning_details[0].summary).toBe("Just a summary, no encrypted content");
        });
        it("should handle messages without reasoning_details", () => {
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Simple response" }],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            expect(openAiMessages).toHaveLength(1);
            const assistantMessage = openAiMessages[0];
            // Should not have reasoning or reasoning_details
            expect(assistantMessage.reasoning).toBeUndefined();
            expect(assistantMessage.reasoning_details).toBeUndefined();
        });
        it("should pass through multiple reasoning_details blocks preserving all fields", () => {
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Response" }],
                    reasoning_details: [
                        {
                            type: "reasoning.summary",
                            summary: "First part of thinking. ",
                            format: "xai-responses-v1",
                            index: 0,
                        },
                        {
                            type: "reasoning.summary",
                            summary: "Second part of thinking.",
                            format: "xai-responses-v1",
                            index: 1,
                        },
                        {
                            type: "reasoning.encrypted",
                            data: "encrypted_data",
                            id: "rs_multi",
                            format: "xai-responses-v1",
                            index: 0,
                        },
                    ],
                },
            ];
            const openAiMessages = convertToOpenAiMessages(anthropicMessages);
            expect(openAiMessages).toHaveLength(1);
            const assistantMessage = openAiMessages[0];
            // Should NOT have top-level reasoning field
            expect(assistantMessage.reasoning).toBeUndefined();
            // Should pass through all reasoning_details
            expect(assistantMessage.reasoning_details).toHaveLength(3);
            expect(assistantMessage.reasoning_details[0].summary).toBe("First part of thinking. ");
            expect(assistantMessage.reasoning_details[1].summary).toBe("Second part of thinking.");
            expect(assistantMessage.reasoning_details[2].data).toBe("encrypted_data");
        });
    });
    describe("reasoning_content round-trip for DeepSeek / Z.ai thinking mode", () => {
        it("should pass through top-level reasoning_content on assistant messages", () => {
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: "Here is my answer.",
                    reasoning_content: "Let me think about this carefully...",
                },
            ];
            const result = convertToOpenAiMessages(anthropicMessages);
            expect(result).toHaveLength(1);
            expect(result[0].reasoning_content).toBe("Let me think about this carefully...");
        });
        it("should extract reasoning_content from reasoning content block", () => {
            // buildCleanConversationHistory stores reasoning as a content block when preserveReasoning=true
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [
                        { type: "reasoning", text: "Let me think...", summary: [] },
                        { type: "text", text: "My answer." },
                    ],
                },
            ];
            const result = convertToOpenAiMessages(anthropicMessages);
            expect(result).toHaveLength(1);
            const msg = result[0];
            expect(msg.reasoning_content).toBe("Let me think...");
            expect(msg.content).toBe("My answer.");
        });
        it("should extract reasoning_content from reasoning block alongside tool calls", () => {
            // The critical case: DeepSeek thinking + tool call in the same turn.
            // Without reasoning_content on the second request, DeepSeek returns 400:
            // "The reasoning_content in the thinking mode must be passed back to the API."
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [
                        { type: "reasoning", text: "I need to read a file.", summary: [] },
                        {
                            type: "tool_use",
                            id: "call_abc",
                            name: "read_file",
                            input: { path: "foo.txt" },
                        },
                    ],
                },
            ];
            const result = convertToOpenAiMessages(anthropicMessages);
            expect(result).toHaveLength(1);
            const msg = result[0];
            expect(msg.reasoning_content).toBe("I need to read a file.");
            expect(msg.tool_calls).toHaveLength(1);
            expect(msg.tool_calls[0].id).toBe("call_abc");
        });
        it("should accumulate multiple reasoning blocks in order, separated by a tool call", () => {
            // DeepSeek / Z.ai interleaved thinking can emit more than one reasoning block per
            // turn. A regression that overwrites (instead of accumulates) would silently drop
            // all but the last block.
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [
                        { type: "reasoning", text: "First, I should check the file.", summary: [] },
                        {
                            type: "tool_use",
                            id: "call_abc",
                            name: "read_file",
                            input: { path: "foo.txt" },
                        },
                        { type: "reasoning", text: "Now I know what to do next.", summary: [] },
                    ],
                },
            ];
            const result = convertToOpenAiMessages(anthropicMessages);
            expect(result).toHaveLength(1);
            const msg = result[0];
            expect(msg.reasoning_content).toBe("First, I should check the file.Now I know what to do next.");
            expect(msg.tool_calls).toHaveLength(1);
            expect(msg.tool_calls[0].id).toBe("call_abc");
        });
        it("should prefer top-level reasoning_content over content block", () => {
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [
                        { type: "reasoning", text: "block reasoning", summary: [] },
                        { type: "text", text: "answer" },
                    ],
                    reasoning_content: "top-level reasoning",
                },
            ];
            const result = convertToOpenAiMessages(anthropicMessages);
            expect(result[0].reasoning_content).toBe("top-level reasoning");
        });
        it("should not set reasoning_content when there is none", () => {
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: [
                        {
                            type: "tool_use",
                            id: "call_abc",
                            name: "read_file",
                            input: { path: "foo.txt" },
                        },
                    ],
                },
            ];
            const result = convertToOpenAiMessages(anthropicMessages);
            expect(result).toHaveLength(1);
            expect(result[0].reasoning_content).toBeUndefined();
        });
        it("should ignore non-object content parts without crashing (defensive guard)", () => {
            // getReasoningBlockText guards against non-object parts (e.g. a stray
            // string in the content array). Such parts are not reasoning blocks and
            // must be skipped rather than crashing or being misread as reasoning.
            const anthropicMessages = [
                {
                    role: "assistant",
                    content: ["not-a-block", { type: "text", text: "answer" }],
                },
            ];
            const result = convertToOpenAiMessages(anthropicMessages);
            expect(result).toHaveLength(1);
            const msg = result[0];
            expect(msg.content).toBe("answer");
            expect(msg.reasoning_content).toBeUndefined();
        });
    });
});
describe("consolidateReasoningDetails", () => {
    it("should return empty array for empty input", () => {
        expect(consolidateReasoningDetails([])).toEqual([]);
    });
    it("should return empty array for undefined input", () => {
        expect(consolidateReasoningDetails(undefined)).toEqual([]);
    });
    it("should filter out corrupted encrypted blocks (missing data field)", () => {
        const details = [
            {
                type: "reasoning.encrypted",
                // Missing data field - this should be filtered out
                id: "rs_corrupted",
                format: "google-gemini-v1",
                index: 0,
            },
            {
                type: "reasoning.text",
                text: "Valid reasoning",
                id: "rs_valid",
                format: "google-gemini-v1",
                index: 0,
            },
        ];
        const result = consolidateReasoningDetails(details);
        // Should only have the text block, not the corrupted encrypted block
        expect(result).toHaveLength(1);
        expect(result[0].type).toBe("reasoning.text");
        expect(result[0].text).toBe("Valid reasoning");
    });
    it("should concatenate text from multiple entries with same index", () => {
        const details = [
            {
                type: "reasoning.text",
                text: "First part. ",
                format: "google-gemini-v1",
                index: 0,
            },
            {
                type: "reasoning.text",
                text: "Second part.",
                format: "google-gemini-v1",
                index: 0,
            },
        ];
        const result = consolidateReasoningDetails(details);
        expect(result).toHaveLength(1);
        expect(result[0].text).toBe("First part. Second part.");
    });
    it("should keep only the last encrypted block per index", () => {
        const details = [
            {
                type: "reasoning.encrypted",
                data: "first_encrypted_data",
                id: "rs_1",
                format: "google-gemini-v1",
                index: 0,
            },
            {
                type: "reasoning.encrypted",
                data: "second_encrypted_data",
                id: "rs_2",
                format: "google-gemini-v1",
                index: 0,
            },
        ];
        const result = consolidateReasoningDetails(details);
        // Should only have one encrypted block - the last one
        expect(result).toHaveLength(1);
        expect(result[0].type).toBe("reasoning.encrypted");
        expect(result[0].data).toBe("second_encrypted_data");
        expect(result[0].id).toBe("rs_2");
    });
    it("should keep last signature and id from multiple entries", () => {
        const details = [
            {
                type: "reasoning.text",
                text: "Part 1",
                signature: "sig_1",
                id: "id_1",
                format: "google-gemini-v1",
                index: 0,
            },
            {
                type: "reasoning.text",
                text: "Part 2",
                signature: "sig_2",
                id: "id_2",
                format: "google-gemini-v1",
                index: 0,
            },
        ];
        const result = consolidateReasoningDetails(details);
        expect(result).toHaveLength(1);
        expect(result[0].signature).toBe("sig_2");
        expect(result[0].id).toBe("id_2");
    });
    it("should group by index correctly", () => {
        const details = [
            {
                type: "reasoning.text",
                text: "Index 0 text",
                format: "google-gemini-v1",
                index: 0,
            },
            {
                type: "reasoning.text",
                text: "Index 1 text",
                format: "google-gemini-v1",
                index: 1,
            },
        ];
        const result = consolidateReasoningDetails(details);
        expect(result).toHaveLength(2);
        expect(result.find((r) => r.index === 0)?.text).toBe("Index 0 text");
        expect(result.find((r) => r.index === 1)?.text).toBe("Index 1 text");
    });
    it("should handle summary blocks", () => {
        const details = [
            {
                type: "reasoning.summary",
                summary: "Summary part 1",
                format: "google-gemini-v1",
                index: 0,
            },
            {
                type: "reasoning.summary",
                summary: "Summary part 2",
                format: "google-gemini-v1",
                index: 0,
            },
        ];
        const result = consolidateReasoningDetails(details);
        // Summary should be concatenated when there's no text
        expect(result).toHaveLength(1);
        expect(result[0].summary).toBe("Summary part 1Summary part 2");
    });
});
describe("sanitizeGeminiMessages", () => {
    it("should return messages unchanged for non-Gemini models", () => {
        const messages = [
            { role: "system", content: "You are helpful" },
            { role: "user", content: "Hello" },
        ];
        const result = sanitizeGeminiMessages(messages, "anthropic/claude-3-5-sonnet");
        expect(result).toEqual(messages);
    });
    it("should drop tool calls without reasoning_details for Gemini models", () => {
        const messages = [
            { role: "system", content: "You are helpful" },
            {
                role: "assistant",
                content: "Let me read the file",
                tool_calls: [
                    {
                        id: "call_123",
                        type: "function",
                        function: { name: "read_file", arguments: '{"path":"test.ts"}' },
                    },
                ],
                // No reasoning_details
            },
            { role: "tool", tool_call_id: "call_123", content: "file contents" },
        ];
        const result = sanitizeGeminiMessages(messages, "google/gemini-3-flash-preview");
        // Should have 2 messages: system and assistant (with content but no tool_calls)
        // Tool message should be dropped
        expect(result).toHaveLength(2);
        expect(result[0].role).toBe("system");
        expect(result[1].role).toBe("assistant");
        expect(result[1].tool_calls).toBeUndefined();
    });
    it("should filter reasoning_details to only include entries matching tool call IDs", () => {
        const messages = [
            {
                role: "assistant",
                content: "",
                tool_calls: [
                    {
                        id: "call_abc",
                        type: "function",
                        function: { name: "read_file", arguments: "{}" },
                    },
                ],
                reasoning_details: [
                    {
                        type: "reasoning.encrypted",
                        data: "valid_data",
                        id: "call_abc", // Matches tool call
                        format: "google-gemini-v1",
                        index: 0,
                    },
                    {
                        type: "reasoning.encrypted",
                        data: "mismatched_data",
                        id: "call_xyz", // Does NOT match any tool call
                        format: "google-gemini-v1",
                        index: 1,
                    },
                ],
            },
        ];
        const result = sanitizeGeminiMessages(messages, "google/gemini-3-flash-preview");
        expect(result).toHaveLength(1);
        const assistantMsg = result[0];
        expect(assistantMsg.tool_calls).toHaveLength(1);
        expect(assistantMsg.reasoning_details).toHaveLength(1);
        expect(assistantMsg.reasoning_details[0].id).toBe("call_abc");
    });
    it("should drop tool calls without matching reasoning_details", () => {
        const messages = [
            {
                role: "assistant",
                content: "Some text",
                tool_calls: [
                    {
                        id: "call_abc",
                        type: "function",
                        function: { name: "tool_a", arguments: "{}" },
                    },
                    {
                        id: "call_def",
                        type: "function",
                        function: { name: "tool_b", arguments: "{}" },
                    },
                ],
                reasoning_details: [
                    {
                        type: "reasoning.encrypted",
                        data: "data_for_abc",
                        id: "call_abc", // Only matches first tool call
                        format: "google-gemini-v1",
                        index: 0,
                    },
                ],
            },
            { role: "tool", tool_call_id: "call_abc", content: "result a" },
            { role: "tool", tool_call_id: "call_def", content: "result b" },
        ];
        const result = sanitizeGeminiMessages(messages, "google/gemini-3-flash-preview");
        // Should have: assistant with 1 tool_call, 1 tool message
        expect(result).toHaveLength(2);
        const assistantMsg = result[0];
        expect(assistantMsg.tool_calls).toHaveLength(1);
        expect(assistantMsg.tool_calls[0].id).toBe("call_abc");
        // Only the tool result for call_abc should remain
        expect(result[1].role).toBe("tool");
        expect(result[1].tool_call_id).toBe("call_abc");
    });
    it("should include reasoning_details without id (legacy format)", () => {
        const messages = [
            {
                role: "assistant",
                content: "",
                tool_calls: [
                    {
                        id: "call_abc",
                        type: "function",
                        function: { name: "read_file", arguments: "{}" },
                    },
                ],
                reasoning_details: [
                    {
                        type: "reasoning.text",
                        text: "Some reasoning without id",
                        format: "google-gemini-v1",
                        index: 0,
                        // No id field
                    },
                    {
                        type: "reasoning.encrypted",
                        data: "encrypted_data",
                        id: "call_abc",
                        format: "google-gemini-v1",
                        index: 0,
                    },
                ],
            },
        ];
        const result = sanitizeGeminiMessages(messages, "google/gemini-3-flash-preview");
        expect(result).toHaveLength(1);
        const assistantMsg = result[0];
        // Both details should be included (one by matching id, one by having no id)
        expect(assistantMsg.reasoning_details.length).toBeGreaterThanOrEqual(1);
    });
    it("should preserve messages without tool_calls", () => {
        const messages = [
            { role: "system", content: "You are helpful" },
            { role: "user", content: "Hello" },
            { role: "assistant", content: "Hi there!" },
        ];
        const result = sanitizeGeminiMessages(messages, "google/gemini-3-flash-preview");
        expect(result).toEqual(messages);
    });
});
describe("convertToOpenAiMessages lone surrogate sanitization (#461)", () => {
    const lone = "bad\uD800end";
    const sanitized = "bad\uFFFDend";
    it("sanitizes a simple string message", () => {
        const result = convertToOpenAiMessages([{ role: "user", content: lone }]);
        expect(result[0]).toEqual({ role: "user", content: sanitized });
    });
    it("sanitizes user text blocks", () => {
        const result = convertToOpenAiMessages([{ role: "user", content: [{ type: "text", text: lone }] }]);
        expect(result[0]).toEqual({ role: "user", content: [{ type: "text", text: sanitized }] });
    });
    it("sanitizes string tool_result content", () => {
        const result = convertToOpenAiMessages([
            { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: lone }] },
        ]);
        expect(result[0]).toEqual({ role: "tool", tool_call_id: "tool-1", content: sanitized });
    });
    it("sanitizes tool_result text blocks", () => {
        const result = convertToOpenAiMessages([
            {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "tool-1", content: [{ type: "text", text: lone }] }],
            },
        ]);
        expect(result[0]).toEqual({ role: "tool", tool_call_id: "tool-1", content: sanitized });
    });
    it("sanitizes assistant text blocks", () => {
        const result = convertToOpenAiMessages([{ role: "assistant", content: [{ type: "text", text: lone }] }]);
        expect(result[0]).toMatchObject({ role: "assistant", content: sanitized });
    });
    it("sanitizes strings nested in tool_use input", () => {
        const result = convertToOpenAiMessages([
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_use",
                        id: "tool-1",
                        name: "read_file",
                        input: { path: lone, nested: { list: [lone] } },
                    },
                ],
            },
        ]);
        const toolCalls = result[0]
            .tool_calls;
        expect(JSON.parse(toolCalls[0].function.arguments)).toEqual({ path: sanitized, nested: { list: [sanitized] } });
    });
    it("sanitizes tool_use name", () => {
        const result = convertToOpenAiMessages([
            { role: "assistant", content: [{ type: "tool_use", id: "tool-1", name: `read${lone}`, input: {} }] },
        ]);
        const toolCalls = result[0]
            .tool_calls;
        expect(toolCalls[0].function.name).toBe(`read${sanitized}`);
    });
    it("sanitizes tool_use ids injectively and keeps them paired with tool_result ids", () => {
        const loneIdA = "call-\uD800";
        const loneIdB = "call-\uD801";
        const result = convertToOpenAiMessages([
            {
                role: "assistant",
                content: [
                    { type: "tool_use", id: loneIdA, name: "read_file", input: {} },
                    { type: "tool_use", id: loneIdB, name: "read_file", input: {} },
                ],
            },
            {
                role: "user",
                content: [
                    { type: "tool_result", tool_use_id: loneIdA, content: "ok" },
                    { type: "tool_result", tool_use_id: loneIdB, content: "ok" },
                ],
            },
        ]);
        const toolCalls = result[0]
            .tool_calls;
        const toolMessages = result.slice(1);
        // Injective: the two ids must not collapse onto the same replacement.
        expect(toolCalls[0].id).not.toBe(toolCalls[1].id);
        // Pairing: each tool result addresses its own call after sanitization.
        expect(toolMessages[0].tool_call_id).toBe(toolCalls[0].id);
        expect(toolMessages[1].tool_call_id).toBe(toolCalls[1].id);
    });
    it("composes id sanitization with normalizeToolCallId", () => {
        const result = convertToOpenAiMessages([{ role: "user", content: [{ type: "tool_result", tool_use_id: "call-\uD800", content: "ok" }] }], 
        // Lowercase makes the composition order observable: the caller normalizer runs
        // first, then sanitization. Swapping the order would also lowercase the encoded
        // hex suffix (producing call-\uFFFdd800), so this assertion would fail.
        { normalizeToolCallId: (id) => id.toLowerCase() });
        expect(result[0].tool_call_id).toBe("call-\uFFFD" + "D800");
    });
    it("sanitizes reasoning_content pass-through", () => {
        const result = convertToOpenAiMessages([
            Object.assign({ role: "assistant", content: lone }, { reasoning_content: lone }),
        ]);
        expect(result[0]).toMatchObject({ content: sanitized, reasoning_content: sanitized });
    });
    it("sanitizes reasoning_content on the array-content assistant path", () => {
        const result = convertToOpenAiMessages([
            Object.assign({ role: "assistant", content: [{ type: "text", text: lone }] }, { reasoning_content: lone }),
        ]);
        expect(result[0]).toEqual({ role: "assistant", content: sanitized, reasoning_content: sanitized });
    });
    it("sanitizes reasoning_content extracted from a reasoning content block", () => {
        // No top-level reasoning_content is set, so the outgoing value can only come from
        // getReasoningBlockText extracting the { type: "reasoning" } block, not from the
        // top-level pass-through covered by the test above.
        // The "reasoning" block is a DeepSeek / Z.ai shape outside Anthropic's
        // ContentBlockParam union, so the array needs one explicit widening. Double
        // assertion (not `any`) keeps this file's lint suppression count unchanged.
        const anthropicMessages = [
            {
                role: "assistant",
                content: [
                    { type: "reasoning", text: lone, summary: [] },
                    { type: "text", text: "answer" },
                ],
            },
        ];
        const result = convertToOpenAiMessages(anthropicMessages);
        expect(result[0]).toEqual({ role: "assistant", content: "answer", reasoning_content: sanitized });
    });
    it("sanitizes text merged into the last tool message after tool_result blocks", () => {
        const result = convertToOpenAiMessages([
            {
                role: "user",
                content: [
                    { type: "tool_result", tool_use_id: "tool-1", content: lone },
                    { type: "text", text: lone },
                ],
            },
        ], { mergeToolResultText: true });
        expect(result).toEqual([{ role: "tool", tool_call_id: "tool-1", content: `${sanitized}\n\n${sanitized}` }]);
    });
    it("leaves valid surrogate pairs untouched", () => {
        const pair = "emoji \uD83D\uDE00 done";
        const result = convertToOpenAiMessages([{ role: "user", content: pair }]);
        expect(result[0]).toEqual({ role: "user", content: pair });
    });
    it("produces a request body free of lone surrogates", () => {
        const result = convertToOpenAiMessages([
            { role: "user", content: lone },
            {
                role: "assistant",
                content: [{ type: "tool_use", id: "call-\uD800", name: "read_file", input: { path: lone } }],
            },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "call-\uD800", content: lone }] },
        ]);
        // Inspect the raw values: JSON.stringify escapes lone surrogates as \udXXX text,
        // so a regex over the serialized body can never fail. See expectNoLoneSurrogates.
        expectNoLoneSurrogates(result);
    });
});
//# sourceMappingURL=openai-format.spec.js.map