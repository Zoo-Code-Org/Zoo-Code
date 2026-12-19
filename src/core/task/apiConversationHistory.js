import crypto from "crypto";
import { getApiProtocol, getModelId, isRetiredProvider } from "@roo-code/types";
import { getEffectiveApiHistory } from "../condense";
import { validateAndFixToolResultIds } from "./validateToolResultIds";
export function prepareApiConversationMessage({ message, reasoning, api, apiConfiguration, apiConversationHistory, }) {
    if (message.role === "assistant") {
        return prepareAssistantMessage(message, reasoning, api, apiConfiguration);
    }
    return prepareUserMessage(message, apiConversationHistory);
}
function prepareAssistantMessage(message, reasoning, handler, apiConfiguration) {
    const responseId = handler.getResponseId?.();
    const reasoningData = handler.getEncryptedContent?.();
    const thoughtSignature = handler.getThoughtSignature?.();
    const thoughtSignatureOrigin = handler.getThoughtSignatureOrigin?.();
    const reasoningDetails = handler.getReasoningDetails?.();
    const modelId = getModelId(apiConfiguration);
    const apiProvider = apiConfiguration.apiProvider;
    const apiProtocol = getApiProtocol(apiProvider && !isRetiredProvider(apiProvider) ? apiProvider : undefined, modelId);
    const isAnthropicProtocol = apiProtocol === "anthropic";
    const messageWithTs = {
        ...message,
        messageId: crypto.randomUUID(),
        ...(responseId ? { id: responseId } : {}),
        ts: Date.now(),
    };
    if (reasoningDetails) {
        messageWithTs.reasoning_details = reasoningDetails;
    }
    if (isAnthropicProtocol && reasoning && thoughtSignature && !reasoningDetails) {
        const thinkingBlock = {
            type: "thinking",
            thinking: reasoning,
            signature: thoughtSignature,
        };
        prependContentBlock(messageWithTs, thinkingBlock);
    }
    else if (reasoning && !reasoningDetails) {
        // The original Task.ts also duck-typed getSummary?.(), but no provider implements it.
        // Keep the explicit empty summary to preserve the existing reasoning-block wire shape.
        const reasoningBlock = {
            type: "reasoning",
            text: reasoning,
            summary: [],
            // A visible summary must not discard the encrypted state needed for continuation.
            ...(reasoningData?.encrypted_content
                ? {
                    encrypted_content: reasoningData.encrypted_content,
                    ...(reasoningData.id ? { id: reasoningData.id } : {}),
                }
                : {}),
        };
        prependContentBlock(messageWithTs, reasoningBlock);
    }
    else if (reasoningData?.encrypted_content) {
        const reasoningBlock = {
            type: "reasoning",
            summary: [],
            encrypted_content: reasoningData.encrypted_content,
            ...(reasoningData.id ? { id: reasoningData.id } : {}),
        };
        prependContentBlock(messageWithTs, reasoningBlock);
    }
    if (thoughtSignature && !isAnthropicProtocol) {
        const thoughtSignatureBlock = {
            type: "thoughtSignature",
            thoughtSignature,
            ...(thoughtSignatureOrigin ? { origin: thoughtSignatureOrigin } : {}),
        };
        appendContentBlock(messageWithTs, thoughtSignatureBlock);
    }
    return messageWithTs;
}
function prepareUserMessage(message, apiConversationHistory) {
    const effectiveHistoryForValidation = getEffectiveApiHistory(apiConversationHistory);
    const lastEffective = effectiveHistoryForValidation[effectiveHistoryForValidation.length - 1];
    const historyForValidation = lastEffective?.role === "assistant" ? effectiveHistoryForValidation : [];
    let messageToAdd = message;
    if (lastEffective?.role !== "assistant" && Array.isArray(message.content)) {
        messageToAdd = {
            ...message,
            content: message.content.map((block) => block.type === "tool_result"
                ? {
                    type: "text",
                    text: `Tool result:\n${typeof block.content === "string" ? block.content : JSON.stringify(block.content)}`,
                }
                : block),
        };
    }
    const validatedMessage = validateAndFixToolResultIds(messageToAdd, historyForValidation);
    return {
        ...validatedMessage,
        messageId: crypto.randomUUID(),
        ts: Date.now(),
    };
}
function prependContentBlock(message, block) {
    if (typeof message.content === "string") {
        message.content = [block, { type: "text", text: message.content }];
    }
    else if (Array.isArray(message.content)) {
        message.content = [block, ...message.content];
    }
    else if (!message.content) {
        message.content = [block];
    }
}
function appendContentBlock(message, block) {
    if (typeof message.content === "string") {
        message.content = [{ type: "text", text: message.content }, block];
    }
    else if (Array.isArray(message.content)) {
        message.content = [...message.content, block];
    }
    else if (!message.content) {
        message.content = [block];
    }
}
//# sourceMappingURL=apiConversationHistory.js.map