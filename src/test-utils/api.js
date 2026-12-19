import { expect, vi } from "vitest";
export function makeApiHandlerOptions(overrides = {}) {
    return {
        apiModelId: "gpt-4.1",
        openAiNativeApiKey: "test-api-key",
        ...overrides,
    };
}
/**
 * Build request-message metadata for provider tests. Defaults a taskId so tests
 * only pass the fields they care about (for example an abortSignal).
 */
export function makeCreateMessageMetadata(overrides = {}) {
    return {
        taskId: "test-task",
        ...overrides,
    };
}
export function mockOpenAiResponsesClient(create) {
    return {
        __esModule: true,
        default: vi.fn().mockImplementation(function () {
            return {
                responses: { create },
            };
        }),
    };
}
export function expectRequestObjectContaining(value) {
    return expect.objectContaining(value);
}
//# sourceMappingURL=api.js.map