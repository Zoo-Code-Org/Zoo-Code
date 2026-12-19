import { sanitizeOpenAiCallId } from "../../utils/tool-id";
/** Stand-in text for a turn whose only content was filtered reasoning (Bedrock rejects blank text). */
export const REASONING_ONLY_PLACEHOLDER = "[Reasoning omitted]";
/**
 * Convert Anthropic messages to Bedrock Converse format
 * @param anthropicMessages Messages in Anthropic format
 * @param options.preserveReasoning Replay reasoning/thinking blocks as `reasoningContent` while a tool loop
 *   continues; reasoning followed by a new user message is dropped.
 *   Otherwise they are dropped, matching Task's stripping for models without `preserveReasoning`.
 */
export function convertToBedrockConverseMessages(anthropicMessages, { preserveReasoning = false } = {}) {
    return anthropicMessages.map((anthropicMessage, index) => {
        // Map Anthropic roles to Bedrock roles
        const role = anthropicMessage.role === "assistant" ? "assistant" : "user";
        if (typeof anthropicMessage.content === "string") {
            return {
                role,
                content: [
                    {
                        text: anthropicMessage.content,
                    },
                ],
            };
        }
        // Signed thinking blocks (e.g. from MiniMax) bypass Task's reasoning filter, so they can reach
        // any Bedrock model after a provider switch. Unsigned reasoning is only safe for models that
        // opt in; Claude would receive thinking it cannot verify.
        // Reasoning continuity only spans a tool loop: a following new user message ends it.
        const next = anthropicMessages[index + 1];
        const endsAtNewUserMessage = next?.role === "user" &&
            (typeof next.content === "string" ||
                !next.content.some((block) => block.type === "tool_result"));
        const blocks = preserveReasoning && !endsAtNewUserMessage
            ? anthropicMessage.content
            : anthropicMessage.content.filter((block) => {
                const type = block.type;
                return type !== "reasoning" && type !== "thinking";
            });
        // Process complex content types
        const content = blocks.map((block) => {
            const messageBlock = block;
            if (messageBlock.type === "text") {
                return {
                    text: messageBlock.text || "",
                };
            }
            if (messageBlock.type === "reasoning" && typeof messageBlock.text === "string") {
                return {
                    reasoningContent: {
                        reasoningText: { text: messageBlock.text },
                    },
                };
            }
            if (messageBlock.type === "thinking" && typeof messageBlock.thinking === "string") {
                // Bedrock does not capture its own signatures, so any stored signature was issued by
                // another provider (e.g. MiniMax) and would fail Bedrock's verification. Unsigned
                // reasoning is accepted (`signature` is optional), so replay the text only.
                return {
                    reasoningContent: {
                        reasoningText: { text: messageBlock.thinking },
                    },
                };
            }
            if (messageBlock.type === "image" && messageBlock.source) {
                // Convert base64 string to byte array if needed
                let byteArray;
                if (typeof messageBlock.source.data === "string") {
                    const binaryString = atob(messageBlock.source.data);
                    byteArray = new Uint8Array(binaryString.length);
                    for (let i = 0; i < binaryString.length; i++) {
                        byteArray[i] = binaryString.charCodeAt(i);
                    }
                }
                else {
                    byteArray = messageBlock.source.data;
                }
                // Extract format from media_type (e.g., "image/jpeg" -> "jpeg")
                const format = messageBlock.source.media_type.split("/")[1];
                if (!["png", "jpeg", "gif", "webp"].includes(format)) {
                    throw new Error(`Unsupported image format: ${format}`);
                }
                return {
                    image: {
                        format: format,
                        source: {
                            bytes: byteArray,
                        },
                    },
                };
            }
            if (messageBlock.type === "tool_use") {
                // Native-only: keep input as JSON object for Bedrock's toolUse format
                return {
                    toolUse: {
                        toolUseId: sanitizeOpenAiCallId(messageBlock.id || ""),
                        name: messageBlock.name || "",
                        input: messageBlock.input || {},
                    },
                };
            }
            if (messageBlock.type === "tool_result") {
                // Handle content field - can be string or array (native tool format)
                if (messageBlock.content) {
                    // Content is a string
                    if (typeof messageBlock.content === "string") {
                        return {
                            toolResult: {
                                toolUseId: sanitizeOpenAiCallId(messageBlock.tool_use_id || ""),
                                content: [
                                    {
                                        text: messageBlock.content,
                                    },
                                ],
                                status: "success",
                            },
                        };
                    }
                    // Content is an array of content blocks
                    if (Array.isArray(messageBlock.content)) {
                        return {
                            toolResult: {
                                toolUseId: sanitizeOpenAiCallId(messageBlock.tool_use_id || ""),
                                content: messageBlock.content.map((item) => ({
                                    text: typeof item === "string" ? item : item.text || String(item),
                                })),
                                status: "success",
                            },
                        };
                    }
                }
                // Fall back to output handling if content is not available
                if (messageBlock.output && typeof messageBlock.output === "string") {
                    return {
                        toolResult: {
                            toolUseId: sanitizeOpenAiCallId(messageBlock.tool_use_id || ""),
                            content: [
                                {
                                    text: messageBlock.output,
                                },
                            ],
                            status: "success",
                        },
                    };
                }
                // Handle array of content blocks if output is an array
                if (Array.isArray(messageBlock.output)) {
                    return {
                        toolResult: {
                            toolUseId: sanitizeOpenAiCallId(messageBlock.tool_use_id || ""),
                            content: messageBlock.output.map((part) => {
                                if (typeof part === "object" && "text" in part) {
                                    return { text: part.text };
                                }
                                // Skip images in tool results as they're handled separately
                                if (typeof part === "object" && "type" in part && part.type === "image") {
                                    return { text: "(see following message for image)" };
                                }
                                return { text: String(part) };
                            }),
                            status: "success",
                        },
                    };
                }
                // Default case
                return {
                    toolResult: {
                        toolUseId: sanitizeOpenAiCallId(messageBlock.tool_use_id || ""),
                        content: [
                            {
                                text: String(messageBlock.output || ""),
                            },
                        ],
                        status: "success",
                    },
                };
            }
            if (messageBlock.type === "video") {
                const videoContent = messageBlock.s3Location
                    ? {
                        s3Location: {
                            uri: messageBlock.s3Location.uri,
                            bucketOwner: messageBlock.s3Location.bucketOwner,
                        },
                    }
                    : messageBlock.source;
                return {
                    video: {
                        format: "mp4", // Default to mp4, adjust based on actual format if needed
                        source: videoContent,
                    },
                };
            }
            // Default case for unknown block types
            return {
                text: "[Unknown Block Type]",
            };
        });
        return {
            role,
            // Bedrock rejects an empty content array and blank text blocks, so a turn that held only
            // reasoning keeps its place in the conversation with a short non-blank placeholder.
            content: content.length === 0 && anthropicMessage.content.length > 0
                ? [{ text: REASONING_ONLY_PLACEHOLDER }]
                : content,
        };
    });
}
//# sourceMappingURL=bedrock-converse-format.js.map