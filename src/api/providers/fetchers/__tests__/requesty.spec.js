// npx vitest run api/providers/fetchers/__tests__/requesty.spec.ts
import axios from "axios";
import { getRequestyModels } from "../requesty";
vi.mock("axios");
const mockAxiosGet = vi.mocked(axios.get);
function makeRawModel(overrides) {
    return {
        id: "some/model",
        max_output_tokens: 8192,
        context_window: 200000,
        supports_caching: false,
        supports_vision: false,
        supports_reasoning: false,
        input_price: "0.000003",
        output_price: "0.000015",
        description: "Test model",
        caching_price: null,
        cached_price: null,
        ...overrides,
    };
}
describe("getRequestyModels", () => {
    it.each(["https://custom.example:bad/v1", "not-a-url", "ftp://custom.example/v1"])("does not send a key to a fallback for %s", async (baseUrl) => {
        mockAxiosGet.mockClear();
        await getRequestyModels(baseUrl, "custom-key");
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });
    it("sends a key to the configured model origin", async () => {
        mockAxiosGet.mockClear();
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [] } });
        await getRequestyModels("https://router.custom.example/v1", "custom-key");
        expect(mockAxiosGet).toHaveBeenCalledWith("https://router.custom.example/v1/models", expect.objectContaining({ headers: { Authorization: "Bearer custom-key" } }));
    });
    // Property: exact members receive all overrides. Other models keep catalog capabilities.
    it.each([
        { id: "anthropic/claude-fable-5.1", overridden: true },
        { id: "anthropic/claude-fable-5", overridden: true },
        { id: "anthropic/claude-sonnet-5", overridden: true },
        { id: "anthropic/claude-sonnet-5-5", overridden: true },
        { id: "anthropic/claude-opus-5", overridden: true },
        { id: "anthropic/claude-opus-5-5", overridden: true },
        { id: "anthropic/claude-haiku-5-5", overridden: true },
        { id: "anthropic/claude-sonnet-4", overridden: false },
        { id: "anthropic/claude-sonnet-5-50", overridden: false },
        { id: "anthropic/claude-sonnet-5.5", overridden: false },
    ].flatMap((model) => [true, false, undefined].map((supports_reasoning) => ({ ...model, supports_reasoning }))))("preserves overrides for $id with catalog reasoning $supports_reasoning", async ({ id, overridden, supports_reasoning }) => {
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [makeRawModel({ id, supports_reasoning })] } });
        const model = (await getRequestyModels())[id];
        expect(model.supportsReasoningBudget).toBe(overridden ? true : supports_reasoning);
        expect(model.supportsReasoningBinary).toBe(overridden ? true : undefined);
        expect(model.supportsTemperature).toBe(overridden ? false : undefined);
    });
    it("applies Fable 5.1 overrides when parsing anthropic/claude-fable-5.1", async () => {
        const rawFable51 = makeRawModel({
            id: "anthropic/claude-fable-5.1",
            max_output_tokens: 128000,
            context_window: 1000000,
            supports_caching: true,
            supports_vision: true,
            supports_reasoning: true,
            input_price: "0.00001",
            output_price: "0.00005",
            caching_price: "0.0000125",
            cached_price: "0.00000025",
        });
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [rawFable51] } });
        const models = await getRequestyModels();
        const fable51 = models["anthropic/claude-fable-5.1"];
        expect(fable51).toBeDefined();
        expect(fable51.cacheReadsPrice).toBe(0.25);
        expect(fable51.supportsReasoningBudget).toBe(true);
        expect(fable51.supportsReasoningBinary).toBe(true);
        expect(fable51.supportsTemperature).toBe(false);
    });
    it("applies Fable 5 overrides when parsing anthropic/claude-fable-5", async () => {
        const rawFable5 = makeRawModel({
            id: "anthropic/claude-fable-5",
            max_output_tokens: 128000,
            context_window: 1000000,
            supports_caching: true,
            supports_vision: true,
            supports_reasoning: true,
            input_price: "0.00001",
            output_price: "0.00005",
            caching_price: "0.0000125",
            cached_price: "0.000001",
        });
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [rawFable5] } });
        const models = await getRequestyModels();
        const fable5 = models["anthropic/claude-fable-5"];
        expect(fable5).toBeDefined();
        expect(fable5.supportsReasoningBudget).toBe(true);
        expect(fable5.supportsReasoningBinary).toBe(true);
        expect(fable5.supportsTemperature).toBe(false);
    });
    it("applies Sonnet 5 overrides when parsing anthropic/claude-sonnet-5", async () => {
        const rawSonnet5 = makeRawModel({
            id: "anthropic/claude-sonnet-5",
            max_output_tokens: 128000,
            context_window: 1000000,
            supports_caching: true,
            supports_vision: true,
            supports_reasoning: true,
            input_price: "0.000003",
            output_price: "0.000015",
            caching_price: "0.00000375",
            cached_price: "0.0000003",
        });
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [rawSonnet5] } });
        const models = await getRequestyModels();
        const sonnet5 = models["anthropic/claude-sonnet-5"];
        expect(sonnet5).toBeDefined();
        expect(sonnet5.supportsReasoningBudget).toBe(true);
        expect(sonnet5.supportsReasoningBinary).toBe(true);
        expect(sonnet5.supportsTemperature).toBe(false);
    });
    it.each([true, false])("applies Sonnet 5.5 overrides with supports_reasoning %s", async (supports_reasoning) => {
        const rawSonnet55 = makeRawModel({
            id: "anthropic/claude-sonnet-5-5",
            max_output_tokens: 128000,
            context_window: 1000000,
            supports_caching: true,
            supports_vision: true,
            supports_reasoning,
            input_price: "0.000002",
            output_price: "0.00001",
            caching_price: "0.0000025",
            cached_price: "0.0000001",
        });
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [rawSonnet55] } });
        const sonnet55 = (await getRequestyModels())["anthropic/claude-sonnet-5-5"];
        expect(sonnet55).toBeDefined();
        expect(sonnet55.supportsReasoningBudget).toBe(true);
        expect(sonnet55.supportsReasoningBinary).toBe(true);
        expect(sonnet55.supportsTemperature).toBe(false);
    });
    it("applies Opus 5 overrides when parsing anthropic/claude-opus-5", async () => {
        const rawOpus5 = makeRawModel({
            id: "anthropic/claude-opus-5",
            max_output_tokens: 128000,
            context_window: 1000000,
            supports_caching: true,
            supports_vision: true,
            supports_reasoning: true,
            input_price: "0.000005",
            output_price: "0.000025",
            caching_price: "0.00000625",
            cached_price: "0.0000005",
        });
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [rawOpus5] } });
        const models = await getRequestyModels();
        const opus5 = models["anthropic/claude-opus-5"];
        expect(opus5).toBeDefined();
        expect(opus5.supportsReasoningBudget).toBe(true);
        expect(opus5.supportsReasoningBinary).toBe(true);
        expect(opus5.supportsTemperature).toBe(false);
    });
    it("applies Opus 5.5 overrides when parsing anthropic/claude-opus-5-5", async () => {
        const rawOpus55 = makeRawModel({
            id: "anthropic/claude-opus-5-5",
            max_output_tokens: 128000,
            context_window: 1000000,
            supports_caching: true,
            supports_vision: true,
            supports_reasoning: true,
            input_price: "0.000004",
            output_price: "0.00002",
            caching_price: "0.000005",
            cached_price: "0.0000002",
        });
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [rawOpus55] } });
        const models = await getRequestyModels();
        const opus55 = models["anthropic/claude-opus-5-5"];
        expect(opus55).toBeDefined();
        expect(opus55.supportsReasoningBudget).toBe(true);
        expect(opus55.supportsReasoningBinary).toBe(true);
        expect(opus55.supportsTemperature).toBe(false);
    });
    it("applies Haiku 5.5 overrides when parsing anthropic/claude-haiku-5-5", async () => {
        const rawHaiku55 = makeRawModel({
            id: "anthropic/claude-haiku-5-5",
            max_output_tokens: 128000,
            context_window: 1000000,
            supports_caching: true,
            supports_vision: true,
            supports_reasoning: true,
            input_price: "0.0000001",
            output_price: "0.0000005",
            caching_price: "0.000000125",
            cached_price: "0.00000001",
        });
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [rawHaiku55] } });
        const models = await getRequestyModels();
        const haiku55 = models["anthropic/claude-haiku-5-5"];
        expect(haiku55).toBeDefined();
        expect(haiku55.supportsReasoningBudget).toBe(true);
        expect(haiku55.supportsReasoningBinary).toBe(true);
        expect(haiku55.supportsTemperature).toBe(false);
    });
    it("does not apply Fable 5 overrides to other models", async () => {
        const rawSonnet = makeRawModel({
            id: "anthropic/claude-sonnet-4.6",
            supports_reasoning: true,
        });
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [rawSonnet] } });
        const models = await getRequestyModels();
        const sonnet = models["anthropic/claude-sonnet-4.6"];
        expect(sonnet.supportsReasoningBinary).toBeUndefined();
        expect(sonnet.supportsTemperature).toBeUndefined();
    });
    it("passes the caller's abort signal to the catalog request", async () => {
        const controller = new AbortController();
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [] } });
        await getRequestyModels(undefined, undefined, { signal: controller.signal });
        expect(mockAxiosGet).toHaveBeenCalledWith("https://router.requesty.ai/v1/models", {
            headers: {},
            signal: controller.signal,
        });
    });
    it("rejects with an AbortError when the signal aborts the pending request", async () => {
        const controller = new AbortController();
        mockAxiosGet.mockImplementation((_url, config) => {
            // Mirror the HTTP client: a request rejects when its signal fires,
            // including when the signal was already aborted when the request started.
            return new Promise((_resolve, reject) => {
                if (config?.signal?.aborted) {
                    reject(new Error("canceled"));
                    return;
                }
                config?.signal?.addEventListener?.("abort", () => reject(new Error("canceled")), { once: true });
            });
        });
        const fetchPromise = getRequestyModels(undefined, undefined, { signal: controller.signal });
        controller.abort();
        await expect(fetchPromise).rejects.toMatchObject({ name: "AbortError" });
    });
});
//# sourceMappingURL=requesty.spec.js.map