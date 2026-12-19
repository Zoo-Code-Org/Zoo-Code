import { DEFAULT_SINGLE_COMPLETION_TIMEOUT_MS, singleCompletionHandler } from "../single-completion-handler";
import { providerIdentifiers } from "@roo-code/types";
const { mockCompletePrompt, mockDispose } = vi.hoisted(() => ({
    mockCompletePrompt: vi.fn(),
    mockDispose: vi.fn(),
}));
vi.mock("../../api", () => ({
    buildApiHandler: () => ({ completePrompt: mockCompletePrompt }),
    disposeApiHandler: mockDispose,
}));
const config = {
    apiProvider: providerIdentifiers.openai,
    apiKey: "test-key",
    apiModelId: "gpt-4",
};
describe("singleCompletionHandler", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    afterEach(() => {
        vi.useRealTimers();
    });
    it("passes a default timeout and abort signal to the provider", async () => {
        mockCompletePrompt.mockResolvedValue("done");
        await expect(singleCompletionHandler(config, "prompt")).resolves.toBe("done");
        const [, options] = mockCompletePrompt.mock.calls[0];
        expect(options.timeoutMs).toBe(DEFAULT_SINGLE_COMPLETION_TIMEOUT_MS);
        expect(options.abortSignal).toBeInstanceOf(AbortSignal);
        expect(mockDispose).toHaveBeenCalledTimes(1);
    });
    it("rejects and aborts the request when the completion times out", async () => {
        vi.useFakeTimers();
        let capturedSignal;
        mockCompletePrompt.mockImplementation((_prompt, options) => {
            capturedSignal = options.abortSignal;
            return new Promise(() => { });
        });
        const pending = singleCompletionHandler(config, "prompt");
        const expectation = expect(pending).rejects.toThrow("Completion timed out");
        await vi.advanceTimersByTimeAsync(DEFAULT_SINGLE_COMPLETION_TIMEOUT_MS + 1);
        await expectation;
        expect(capturedSignal?.aborted).toBe(true);
        expect(mockDispose).toHaveBeenCalledTimes(1);
    });
    it("propagates an already aborted caller signal", async () => {
        const controller = new AbortController();
        controller.abort();
        mockCompletePrompt.mockImplementation((_prompt, options) => {
            expect(options.abortSignal?.aborted).toBe(true);
            return Promise.resolve("done");
        });
        await expect(singleCompletionHandler(config, "prompt", { abortSignal: controller.signal })).resolves.toBe("done");
    });
});
//# sourceMappingURL=single-completion-handler.spec.js.map