import { sanitizeIdentifierSurrogates, sanitizeSurrogates, sanitizeSurrogatesDeep } from "./sanitize-surrogates";
/**
 * Consolidates reasoning_details by grouping by index and type.
 * - Filters out corrupted encrypted blocks (missing `data` field)
 * - For text blocks: concatenates text, keeps last signature/id/format
 * - For encrypted blocks: keeps only the last one per index
 *
 * @param reasoningDetails - Array of reasoning detail objects
 * @returns Consolidated array of reasoning details
 * @see https://github.com/cline/cline/issues/8214
 */
export function consolidateReasoningDetails(reasoningDetails) {
    if (!reasoningDetails || reasoningDetails.length === 0) {
        return [];
    }
    // Group by index
    const groupedByIndex = new Map();
    for (const detail of reasoningDetails) {
        // Drop corrupted encrypted reasoning blocks that would otherwise trigger:
        // "Invalid input: expected string, received undefined" for reasoning_details.*.data
        // See: https://github.com/cline/cline/issues/8214
        if (detail.type === "reasoning.encrypted" && !detail.data) {
            continue;
        }
        const index = detail.index ?? 0;
        if (!groupedByIndex.has(index)) {
            groupedByIndex.set(index, []);
        }
        groupedByIndex.get(index).push(detail);
    }
    // Consolidate each group
    const consolidated = [];
    for (const [index, details] of groupedByIndex.entries()) {
        // Concatenate all text parts
        let concatenatedText = "";
        let concatenatedSummary = "";
        let signature;
        let id;
        let format = "unknown";
        let type = "reasoning.text";
        for (const detail of details) {
            if (detail.text) {
                concatenatedText += detail.text;
            }
            if (detail.summary) {
                concatenatedSummary += detail.summary;
            }
            // Keep the signature from the last item that has one
            if (detail.signature) {
                signature = detail.signature;
            }
            // Keep the id from the last item that has one
            if (detail.id) {
                id = detail.id;
            }
            // Keep format and type from any item (they should all be the same)
            if (detail.format) {
                format = detail.format;
            }
            if (detail.type) {
                type = detail.type;
            }
        }
        // Create consolidated entry for text
        if (concatenatedText) {
            const consolidatedEntry = {
                type: type,
                text: concatenatedText,
                signature: signature ?? undefined,
                id: id ?? undefined,
                format: format,
                index: index,
            };
            consolidated.push(consolidatedEntry);
        }
        // Create consolidated entry for summary (used by some providers)
        if (concatenatedSummary && !concatenatedText) {
            const consolidatedEntry = {
                type: type,
                summary: concatenatedSummary,
                signature: signature ?? undefined,
                id: id ?? undefined,
                format: format,
                index: index,
            };
            consolidated.push(consolidatedEntry);
        }
        // For encrypted chunks (data), only keep the last one
        let lastDataEntry;
        for (const detail of details) {
            if (detail.data) {
                lastDataEntry = {
                    type: detail.type,
                    data: detail.data,
                    signature: detail.signature ?? undefined,
                    id: detail.id ?? undefined,
                    format: detail.format,
                    index: index,
                };
            }
        }
        if (lastDataEntry) {
            consolidated.push(lastDataEntry);
        }
    }
    return consolidated;
}
/**
 * Sanitizes OpenAI messages for Gemini models by filtering reasoning_details
 * to only include entries that match the tool call IDs.
 *
 * Gemini models require thought signatures for tool calls. When switching providers
 * mid-conversation, historical tool calls may not include Gemini reasoning details,
 * which can poison the next request. This function:
 * 1. Filters reasoning_details to only include entries matching tool call IDs
 * 2. Drops tool_calls that lack any matching reasoning_details
 * 3. Removes corresponding tool result messages for dropped tool calls
 *
 * @param messages - Array of OpenAI chat completion messages
 * @param modelId - The model ID to check if sanitization is needed
 * @returns Sanitized array of messages (unchanged if not a Gemini model)
 * @see https://github.com/cline/cline/issues/8214
 */
export function sanitizeGeminiMessages(messages, modelId) {
    // Only sanitize for Gemini models
    if (!modelId.includes("gemini")) {
        return messages;
    }
    const droppedToolCallIds = new Set();
    const sanitized = [];
    for (const msg of messages) {
        if (msg.role === "assistant") {
            const anyMsg = msg;
            const toolCalls = anyMsg.tool_calls;
            const reasoningDetails = anyMsg.reasoning_details;
            if (Array.isArray(toolCalls) && toolCalls.length > 0) {
                const hasReasoningDetails = Array.isArray(reasoningDetails) && reasoningDetails.length > 0;
                if (!hasReasoningDetails) {
                    // No reasoning_details at all - drop all tool calls
                    for (const tc of toolCalls) {
                        if (tc?.id) {
                            droppedToolCallIds.add(tc.id);
                        }
                    }
                    // Keep any textual content, but drop the tool_calls themselves
                    if (anyMsg.content) {
                        sanitized.push({ role: "assistant", content: anyMsg.content });
                    }
                    continue;
                }
                // Filter reasoning_details to only include entries matching tool call IDs
                // This prevents mismatched reasoning details from poisoning the request
                const validToolCalls = [];
                const validReasoningDetails = [];
                for (const tc of toolCalls) {
                    // Check if there's a reasoning_detail with matching id
                    const matchingDetails = reasoningDetails.filter((d) => d.id === tc.id);
                    if (matchingDetails.length > 0) {
                        validToolCalls.push(tc);
                        validReasoningDetails.push(...matchingDetails);
                    }
                    else {
                        // No matching reasoning_detail - drop this tool call
                        if (tc?.id) {
                            droppedToolCallIds.add(tc.id);
                        }
                    }
                }
                // Also include reasoning_details that don't have an id (legacy format)
                const detailsWithoutId = reasoningDetails.filter((d) => !d.id);
                validReasoningDetails.push(...detailsWithoutId);
                // Build the sanitized message
                const sanitizedMsg = {
                    role: "assistant",
                    content: anyMsg.content ?? "",
                };
                if (validReasoningDetails.length > 0) {
                    sanitizedMsg.reasoning_details = consolidateReasoningDetails(validReasoningDetails);
                }
                if (validToolCalls.length > 0) {
                    sanitizedMsg.tool_calls = validToolCalls;
                }
                sanitized.push(sanitizedMsg);
                continue;
            }
        }
        if (msg.role === "tool") {
            const anyMsg = msg;
            if (anyMsg.tool_call_id && droppedToolCallIds.has(anyMsg.tool_call_id)) {
                // Skip tool result for dropped tool call
                continue;
            }
        }
        sanitized.push(msg);
    }
    return sanitized;
}
/**
 * Extracts the reasoning text if `part` is a reasoning content block (DeepSeek / Z.ai interleaved
 * thinking, i.e. `{ type: "reasoning", text?: string }`), or `undefined` otherwise. Providers like
 * DeepSeek / Z.ai emit a `"reasoning"` content block that isn't part of Anthropic's
 * `ContentBlockParam` union, so `part` is treated as `unknown` and its shape is
 * validated at runtime rather than assumed via a cast. A boolean type-guard isn't viable here:
 * TypeScript can't narrow `part` to a reasoning block because their `type` literals don't
 * overlap with any variant of `ContentBlockParam`, so the narrowed type collapses to `never`.
 */
function getReasoningBlockText(part) {
    if (!part || typeof part !== "object") {
        return undefined;
    }
    const block = part;
    return block.type === "reasoning" && typeof block.text === "string" ? block.text : undefined;
}
export function convertToOpenAiMessages(anthropicMessages, options) {
    const openAiMessages = [];
    const mapReasoningDetails = (details) => {
        if (!Array.isArray(details)) {
            return undefined;
        }
        // Raw Responses items are endpoint-scoped and cannot be sent through Chat Completions.
        const filtered = details.filter((detail) => detail?.type !== "reasoning");
        if (!filtered.length)
            return undefined;
        return filtered.map((detail) => {
            // Strip `id` from openai-responses-v1 blocks because OpenAI's Responses API
            // requires `store: true` to persist reasoning blocks. Since we manage
            // conversation state client-side, we don't use `store: true`, and sending
            // back the `id` field causes a 404 error.
            if (detail?.format === "openai-responses-v1" && detail?.id) {
                const { id: _id, ...rest } = detail;
                return rest;
            }
            return detail;
        });
    };
    // Use provided normalization function or identity function
    const normalizeId = options?.normalizeToolCallId ?? ((id) => id);
    for (const anthropicMessage of anthropicMessages) {
        if (typeof anthropicMessage.content === "string") {
            // Some upstream transforms (e.g. [`Task.buildCleanConversationHistory()`](src/core/task/Task.ts:4048))
            // will convert a single text block into a string for compactness.
            // If a message also contains reasoning_details (Gemini 3 / xAI / o-series, etc.),
            // we must preserve it here as well.
            const messageWithDetails = anthropicMessage;
            const baseMessage = {
                role: anthropicMessage.role,
                // Sanitize lone UTF-16 surrogates: providers validating the JSON body
                // (e.g. DeepSeek) reject the whole request otherwise. See #461.
                content: sanitizeSurrogates(anthropicMessage.content),
            };
            if (anthropicMessage.role === "assistant") {
                const mapped = mapReasoningDetails(messageWithDetails.reasoning_details);
                if (mapped) {
                    baseMessage.reasoning_details = mapped;
                }
                // Pass through reasoning_content for DeepSeek / Z.ai thinking mode.
                if (typeof messageWithDetails.reasoning_content === "string" && messageWithDetails.reasoning_content) {
                    baseMessage.reasoning_content = sanitizeSurrogates(messageWithDetails.reasoning_content);
                }
            }
            openAiMessages.push(baseMessage);
        }
        else {
            // image_url.url is base64 encoded image data
            // ensure it contains the content-type of the image: data:image/png;base64,
            /*
        { role: "user", content: "" | { type: "text", text: string } | { type: "image_url", image_url: { url: string } } },
         // content required unless tool_calls is present
        { role: "assistant", content?: "" | null, tool_calls?: [{ id: "", function: { name: "", arguments: "" }, type: "function" }] },
        { role: "tool", tool_call_id: "", content: ""}
         */
            if (anthropicMessage.role === "user") {
                const { nonToolMessages, toolMessages } = anthropicMessage.content.reduce((acc, part) => {
                    if (part.type === "tool_result") {
                        acc.toolMessages.push(part);
                    }
                    else if (part.type === "text" || part.type === "image") {
                        acc.nonToolMessages.push(part);
                    } // user cannot send tool_use messages
                    return acc;
                }, { nonToolMessages: [], toolMessages: [] });
                // Process tool result messages FIRST since they must follow the tool use messages
                const toolResultImages = [];
                toolMessages.forEach((toolMessage) => {
                    // The Anthropic SDK allows tool results to be a string or an array of text and image blocks, enabling rich and structured content. In contrast, the OpenAI SDK only supports tool results as a single string, so we map the Anthropic tool result parts into one concatenated string to maintain compatibility.
                    let content;
                    if (typeof toolMessage.content === "string") {
                        content = sanitizeSurrogates(toolMessage.content);
                    }
                    else {
                        content =
                            toolMessage.content
                                ?.map((part) => {
                                if (part.type === "image") {
                                    if (part.source.type === "base64") {
                                        toolResultImages.push(part);
                                        return "(see following user message for image)";
                                    }
                                    return "[Image]";
                                }
                                if (part.type === "text") {
                                    return sanitizeSurrogates(part.text);
                                }
                                return "";
                            })
                                .join("\n") ?? "";
                    }
                    openAiMessages.push({
                        role: "tool",
                        // Injective sanitization keeps the id paired with its tool_use after
                        // lone surrogates are replaced. See #461.
                        tool_call_id: sanitizeIdentifierSurrogates(normalizeId(toolMessage.tool_use_id)),
                        // Use "(empty)" placeholder for empty content to satisfy providers like Gemini (via OpenRouter)
                        content: content || "(empty)",
                    });
                });
                // If tool results contain images, send as a separate user message
                // I ran into an issue where if I gave feedback for one of many tool uses, the request would fail.
                // "Messages following `tool_use` blocks must begin with a matching number of `tool_result` blocks."
                // Therefore we need to send these images after the tool result messages
                // NOTE: it's actually okay to have multiple user messages in a row, the model will treat them as a continuation of the same input (this way works better than combining them into one message, since the tool result specifically mentions (see following user message for image)
                // UPDATE v2.0: we don't use tools anymore, but if we did it's important to note that the openrouter prompt caching mechanism requires one user message at a time, so we would need to add these images to the user content array instead.
                // if (toolResultImages.length > 0) {
                // 	openAiMessages.push({
                // 		role: "user",
                // 		content: toolResultImages.map((part) => ({
                // 			type: "image_url",
                // 			image_url: { url: `data:${part.source.media_type};base64,${part.source.data}` },
                // 		})),
                // 	})
                // }
                // Process non-tool messages
                // Filter out empty text blocks to prevent "must include at least one parts field" error
                // from Gemini (via OpenRouter). Images always have content (base64 data).
                const filteredNonToolMessages = nonToolMessages.filter((part) => part.type === "image" || (part.type === "text" && part.text));
                if (filteredNonToolMessages.length > 0) {
                    // Check if we should merge text into the last tool message
                    // This is critical for reasoning/thinking models where a user message
                    // after tool results causes the model to drop all previous reasoning_content
                    const hasOnlyTextContent = filteredNonToolMessages.every((part) => part.type === "text");
                    const hasToolMessages = toolMessages.length > 0;
                    const shouldMergeIntoToolMessage = options?.mergeToolResultText && hasToolMessages && hasOnlyTextContent;
                    if (shouldMergeIntoToolMessage) {
                        // Merge text content into the last tool message
                        const lastToolMessage = openAiMessages[openAiMessages.length - 1];
                        if (lastToolMessage?.role === "tool") {
                            const additionalText = filteredNonToolMessages
                                .map((part) => sanitizeSurrogates(part.text))
                                .join("\n");
                            lastToolMessage.content = `${lastToolMessage.content}\n\n${additionalText}`;
                        }
                    }
                    else {
                        // Standard behavior: add user message with text/image content
                        openAiMessages.push({
                            role: "user",
                            content: filteredNonToolMessages.map((part) => {
                                if (part.type === "image") {
                                    if (part.source.type === "base64") {
                                        return {
                                            type: "image_url",
                                            image_url: {
                                                url: `data:${part.source.media_type};base64,${part.source.data}`,
                                            },
                                        };
                                    }
                                    if (part.source.type === "url") {
                                        return {
                                            type: "image_url",
                                            image_url: { url: part.source.url },
                                        };
                                    }
                                    return { type: "text", text: "[Image]" };
                                }
                                return { type: "text", text: sanitizeSurrogates(part.text) };
                            }),
                        });
                    }
                }
            }
            else if (anthropicMessage.role === "assistant") {
                const messageWithDetails = anthropicMessage;
                let extractedReasoning;
                const { nonToolMessages, toolMessages } = anthropicMessage.content.reduce((acc, part) => {
                    if (part.type === "tool_use") {
                        acc.toolMessages.push(part);
                    }
                    else if (part.type === "text" || part.type === "image") {
                        acc.nonToolMessages.push(part);
                    }
                    else {
                        const reasoningText = getReasoningBlockText(part);
                        if (reasoningText) {
                            // Extract reasoning stored as a content block (DeepSeek / Z.ai interleaved thinking).
                            // Must be passed back as top-level reasoning_content so providers like DeepSeek
                            // don't reject the request with "reasoning_content must be passed back to the API".
                            // Accumulate all blocks (a turn may have more than one) to preserve order.
                            extractedReasoning = extractedReasoning
                                ? extractedReasoning + reasoningText
                                : reasoningText;
                        }
                    } // assistant cannot send tool_result messages
                    return acc;
                }, { nonToolMessages: [], toolMessages: [] });
                // Process non-tool messages
                let content;
                if (nonToolMessages.length > 0) {
                    content = nonToolMessages
                        .map((part) => {
                        if (part.type === "image") {
                            return ""; // impossible as the assistant cannot send images
                        }
                        return sanitizeSurrogates(part.text);
                    })
                        .join("\n");
                }
                // Process tool use messages
                const tool_calls = toolMessages.map((toolMessage) => ({
                    // Injective sanitization keeps the id paired with its tool_result after
                    // lone surrogates are replaced. See #461.
                    id: sanitizeIdentifierSurrogates(normalizeId(toolMessage.id)),
                    type: "function",
                    function: {
                        name: sanitizeSurrogates(toolMessage.name),
                        // json string (deep-sanitized: a lone surrogate anywhere in the payload
                        // makes providers like DeepSeek reject the whole request)
                        arguments: JSON.stringify(sanitizeSurrogatesDeep(toolMessage.input)),
                    },
                }));
                // Build message with reasoning_details BEFORE tool_calls to preserve
                // the order expected by providers like Roo. Property order matters
                // when sending messages back to some APIs.
                const baseMessage = {
                    role: "assistant",
                    // Use empty string instead of undefined for providers like Gemini (via OpenRouter)
                    // that require every message to have content in the "parts" field
                    content: content ?? "",
                };
                // Pass through reasoning_details to preserve the original shape from the API.
                // The `id` field is stripped from openai-responses-v1 blocks (see mapReasoningDetails).
                const mapped = mapReasoningDetails(messageWithDetails.reasoning_details);
                if (mapped) {
                    baseMessage.reasoning_details = mapped;
                }
                // Pass through reasoning_content for providers that require it in history
                // (e.g. DeepSeek thinking mode: "reasoning_content must be passed back to the API").
                // Prefer top-level field (already round-tripped); fall back to reasoning from content blocks.
                const outgoingReasoningContent = (typeof messageWithDetails.reasoning_content === "string" &&
                    messageWithDetails.reasoning_content.length > 0
                    ? messageWithDetails.reasoning_content
                    : undefined) ?? extractedReasoning;
                if (outgoingReasoningContent) {
                    baseMessage.reasoning_content = sanitizeSurrogates(outgoingReasoningContent);
                }
                // Add tool_calls after reasoning_details
                // Cannot be an empty array. API expects an array with minimum length 1, and will respond with an error if it's empty
                if (tool_calls.length > 0) {
                    baseMessage.tool_calls = tool_calls;
                }
                openAiMessages.push(baseMessage);
            }
        }
    }
    return openAiMessages;
}
//# sourceMappingURL=openai-format.js.map