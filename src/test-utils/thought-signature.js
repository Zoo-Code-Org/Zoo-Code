export const TEST_THOUGHT_SIGNATURE = "AY89a18ErUKBAfkTYnDbzq6mGnRG5QS8VFogncpDzYVXzC0i+aDwY5o/0123456789abcdef==";
/** A LiteLLM `__thought__` id after the history sanitizer changed `+`, `/` and `=` to `_`. */
export const SANITIZED_LITELLM_TOOL_CALL_ID = "call_1__thought__AY89a18ErUKBAfkTYnDbzq6mGnRG5QS8VFogncpDzYVXzC0i_aDwY5o_0";
export function signedAssistantMessage(toolUseIds, { signature = TEST_THOUGHT_SIGNATURE, origin, leadingBlocks = [], } = {}) {
    const content = [
        ...leadingBlocks,
        ...toolUseIds.map((id) => ({ type: "tool_use", id, name: "read_file", input: {} })),
        { type: "thoughtSignature", thoughtSignature: signature, ...(origin ? { origin } : {}) },
    ];
    // The history stores the non-Anthropic thoughtSignature block next to the tool_use blocks.
    return { role: "assistant", content: content };
}
export function toolResultsMessage(toolUseIds) {
    return {
        role: "user",
        content: toolUseIds.map((id) => ({ type: "tool_result", tool_use_id: id, content: "ok" })),
    };
}
export function sentToolCalls(create) {
    const request = create.mock.calls.at(-1)?.[0];
    if (!request) {
        throw new Error("sentToolCalls: the mocked create() was never called");
    }
    const assistant = request.messages.find((msg) => msg.role === "assistant" && msg.tool_calls?.length);
    return assistant?.role === "assistant" ? assistant.tool_calls : undefined;
}
//# sourceMappingURL=thought-signature.js.map