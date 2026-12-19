import { providerIdentifiers } from "@roo-code/types";
import { createHash } from "node:crypto";
/** Reads only the fields needed to replay an opaque Responses reasoning item. */
export function readResponsesReasoningItem(value) {
    if (!value || typeof value !== "object")
        return undefined;
    const item = value;
    if (item.type !== "reasoning" ||
        typeof item.id !== "string" ||
        !item.id ||
        typeof item.encrypted_content !== "string" ||
        !item.encrypted_content)
        return undefined;
    const summary = item.summary ?? [];
    if (!Array.isArray(summary))
        return undefined;
    const summaries = [];
    for (const part of summary) {
        if (!part || typeof part !== "object" || part.type !== "summary_text" || typeof part.text !== "string")
            return undefined;
        summaries.push({ type: "summary_text", text: part.text });
    }
    return { type: "reasoning", id: item.id, encrypted_content: item.encrypted_content, summary: summaries };
}
/** Identifies the effective SDK endpoint without storing URL credentials or query secrets. */
export function responsesReasoningScope(baseURL) {
    return createHash("sha256").update(baseURL.replace(/\/+$/, "")).digest("hex");
}
/** Tagged history is private to its originating provider and effective endpoint. */
export function readReplayableResponsesReasoning(value, endpoint) {
    if (!value || typeof value !== "object")
        return undefined;
    const item = value;
    if (endpoint !== undefined || item.format === "openai-responses-v1") {
        if (endpoint === undefined ||
            item.format !== "openai-responses-v1" ||
            item.provider !== providerIdentifiers.openai ||
            item.endpoint !== endpoint)
            return undefined;
    }
    return readResponsesReasoningItem(value);
}
//# sourceMappingURL=responses-api-reasoning.js.map