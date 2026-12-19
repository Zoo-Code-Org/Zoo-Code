import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareApiConversationMessage } from "../apiConversationHistory.js";
import { providerIdentifiers } from "@roo-code/types/provider-identifiers";
describe("prepareApiConversationMessage", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-01-02T03:04:05.000Z"));
    });
    afterEach(() => {
        vi.useRealTimers();
    });
    it("creates a fresh identity for each user turn", () => {
        const api = {
            createMessage: vi.fn(),
            getModel: vi.fn(),
            countTokens: vi.fn(),
            getModelCacheScope: vi.fn(),
        };
        const options = { api, apiConfiguration: {}, apiConversationHistory: [] };
        const first = prepareApiConversationMessage({ ...options, message: { role: "user", content: "first" } });
        const second = prepareApiConversationMessage({ ...options, message: { role: "user", content: "second" } });
        expect(first.ts).toBe(Date.now());
        expect(second.ts).toBe(Date.now());
        expect(first.messageId).toMatch(/^[0-9a-f-]{36}$/);
        expect(second.messageId).toMatch(/^[0-9a-f-]{36}$/);
        expect(second.messageId).not.toBe(first.messageId);
    });
    it("prepends Anthropic thinking blocks with thought signatures", () => {
        const result = prepareApiConversationMessage({
            message: { role: "assistant", content: "answer" },
            reasoning: "private reasoning",
            api: {
                getResponseId: () => "response-1",
                getThoughtSignature: () => "signature-1",
            },
            apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiModelId: "claude-3-5-sonnet" },
            apiConversationHistory: [],
        });
        expect(result).toMatchObject({
            role: "assistant",
            id: "response-1",
            ts: Date.now(),
        });
        expect(result.content).toEqual([
            { type: "thinking", thinking: "private reasoning", signature: "signature-1" },
            { type: "text", text: "answer" },
        ]);
    });
    it("preserves non-Anthropic reasoning block shape", () => {
        const result = prepareApiConversationMessage({
            message: { role: "assistant", content: "answer" },
            reasoning: "visible reasoning",
            api: {},
            apiConfiguration: { apiProvider: providerIdentifiers.openrouter, openRouterModelId: "openai/gpt-4" },
            apiConversationHistory: [],
        });
        expect(result.content).toEqual([
            { type: "reasoning", text: "visible reasoning", summary: [] },
            { type: "text", text: "answer" },
        ]);
    });
    it("falls back to generic reasoning blocks for Anthropic messages without thought signatures", () => {
        const result = prepareApiConversationMessage({
            message: { role: "assistant", content: "answer" },
            reasoning: "private reasoning",
            api: {},
            apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiModelId: "claude-3-5-sonnet" },
            apiConversationHistory: [],
        });
        expect(result.content).toEqual([
            { type: "reasoning", text: "private reasoning", summary: [] },
            { type: "text", text: "answer" },
        ]);
        expect(result.ts).toBe(Date.now());
    });
    it("preserves encrypted reasoning content", () => {
        const result = prepareApiConversationMessage({
            message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
            api: {
                getEncryptedContent: () => ({ encrypted_content: "encrypted", id: "reasoning-1" }),
            },
            apiConfiguration: { apiProvider: providerIdentifiers.openrouter, openRouterModelId: "openai/gpt-4" },
            apiConversationHistory: [],
        });
        expect(result.content).toEqual([
            { type: "reasoning", summary: [], encrypted_content: "encrypted", id: "reasoning-1" },
            { type: "text", text: "answer" },
        ]);
    });
    it.each(["reasoning-1", undefined])("preserves encrypted reasoning alongside its visible text (id: %s)", (id) => {
        const api = {
            createMessage: vi.fn(),
            getModel: vi.fn(),
            countTokens: vi.fn(),
            getModelCacheScope: vi.fn(),
            getEncryptedContent: () => ({ encrypted_content: "encrypted", ...(id ? { id } : {}) }),
        };
        const result = prepareApiConversationMessage({
            message: {
                role: "assistant",
                content: [
                    { type: "text", text: "Reading files" },
                    { type: "tool_use", id: "call-1", name: "read_file", input: { path: "a.ts" } },
                ],
            },
            reasoning: "visible reasoning",
            api,
            apiConfiguration: { apiProvider: providerIdentifiers.openaiCodex },
            apiConversationHistory: [],
        });
        expect(result.content).toEqual([
            {
                type: "reasoning",
                text: "visible reasoning",
                summary: [],
                encrypted_content: "encrypted",
                ...(id ? { id } : {}),
            },
            { type: "text", text: "Reading files" },
            { type: "tool_use", id: "call-1", name: "read_file", input: { path: "a.ts" } },
        ]);
    });
    it("appends thought signatures for non-Anthropic protocols", () => {
        const result = prepareApiConversationMessage({
            message: { role: "assistant", content: "answer" },
            api: {
                getThoughtSignature: () => "signature-1",
                getReasoningDetails: () => [{ type: "reasoning", text: "detail" }],
            },
            apiConfiguration: { apiProvider: providerIdentifiers.openrouter, openRouterModelId: "openai/gpt-4" },
            apiConversationHistory: [],
        });
        expect(result.reasoning_details).toEqual([{ type: "reasoning", text: "detail" }]);
        expect(result.content).toEqual([
            { type: "text", text: "answer" },
            { type: "thoughtSignature", thoughtSignature: "signature-1" },
        ]);
    });
    it("stores the origin of a thought signature when the handler reports one", () => {
        const api = {
            getThoughtSignature: () => "signature-1",
            getThoughtSignatureOrigin: () => "litellm|http://localhost:4000|gemini-3-pro",
        };
        const result = prepareApiConversationMessage({
            message: { role: "assistant", content: "answer" },
            // prepareApiConversationMessage reads only the thought signature hooks of the handler.
            api: api,
            apiConfiguration: { apiProvider: providerIdentifiers.litellm, litellmModelId: "gemini-3-pro" },
            apiConversationHistory: [],
        });
        expect(result.content).toEqual([
            { type: "text", text: "answer" },
            {
                type: "thoughtSignature",
                thoughtSignature: "signature-1",
                origin: "litellm|http://localhost:4000|gemini-3-pro",
            },
        ]);
    });
    it("validates user tool_result blocks against the last effective assistant message", () => {
        const result = prepareApiConversationMessage({
            message: {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "wrong-id", content: "done" }],
            },
            api: {},
            apiConfiguration: { apiProvider: providerIdentifiers.openrouter, openRouterModelId: "openai/gpt-4" },
            apiConversationHistory: [
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "tool-1", name: "read_file", input: {} }],
                },
            ],
        });
        expect(result.content).toEqual([{ type: "tool_result", tool_use_id: "tool-1", content: "done" }]);
        expect(result.ts).toBe(Date.now());
    });
    it("converts user tool_result blocks to text when the last effective message is not assistant", () => {
        const result = prepareApiConversationMessage({
            message: {
                role: "user",
                content: [
                    { type: "tool_result", tool_use_id: "tool-1", content: "done" },
                    { type: "text", text: "next step" },
                ],
            },
            api: {},
            apiConfiguration: { apiProvider: providerIdentifiers.openrouter, openRouterModelId: "openai/gpt-4" },
            apiConversationHistory: [{ role: "user", content: "previous user message" }],
        });
        expect(result.content).toEqual([
            { type: "text", text: "Tool result:\ndone" },
            { type: "text", text: "next step" },
        ]);
        expect(result.ts).toBe(Date.now());
    });
});
//# sourceMappingURL=apiConversationHistory.spec.js.map