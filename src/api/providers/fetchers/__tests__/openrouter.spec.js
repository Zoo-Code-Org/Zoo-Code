// npx vitest run api/providers/fetchers/__tests__/openrouter.spec.ts
import http from "http";
import nock from "nock";
import * as path from "path";
import { back as nockBack } from "nock";
import { OPEN_ROUTER_PROMPT_CACHING_MODELS, OPEN_ROUTER_REASONING_BUDGET_MODELS } from "@roo-code/types";
import { MODEL_CATALOG_FETCH_TIMEOUT_MS } from "../modelCache";
import { applyOpenRouterMoonshotK3Profile, getOpenRouterModelEndpoints, getOpenRouterModels, parseOpenRouterModel, } from "../openrouter";
nockBack.fixtures = path.join(__dirname, "fixtures");
nockBack.setMode("lockdown");
describe("OpenRouter API", () => {
    describe("getOpenRouterModels", () => {
        it("fetches models and validates schema", async () => {
            const { nockDone } = await nockBack("openrouter-models.json");
            const models = await getOpenRouterModels();
            expect(models["anthropic/claude-3.7-sonnet"]).toEqual({
                maxTokens: 8192,
                contextWindow: 200000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 3,
                outputPrice: 15,
                cacheWritesPrice: 3.75,
                cacheReadsPrice: 0.3,
                description: expect.any(String),
                supportsReasoningBudget: false,
                supportsReasoningEffort: false,
                supportedParameters: ["max_tokens", "temperature", "reasoning", "include_reasoning"],
            });
            expect(models["anthropic/claude-3.7-sonnet:thinking"]).toEqual({
                maxTokens: 128000,
                contextWindow: 200000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 3,
                outputPrice: 15,
                cacheWritesPrice: 3.75,
                cacheReadsPrice: 0.3,
                description: expect.any(String),
                supportsReasoningBudget: true,
                requiredReasoningBudget: true,
                supportsReasoningEffort: true,
                supportedParameters: ["max_tokens", "temperature", "reasoning", "include_reasoning"],
            });
            expect(models["google/gemini-2.5-flash-preview-05-20"].maxTokens).toEqual(65535);
            const anthropicModels = Object.entries(models)
                .filter(([id, _]) => id.startsWith("anthropic/claude-3"))
                .map(([id, model]) => ({ id, maxTokens: model.maxTokens }))
                .sort(({ id: a }, { id: b }) => a.localeCompare(b));
            expect(anthropicModels).toEqual([
                { id: "anthropic/claude-3-haiku", maxTokens: 4096 },
                { id: "anthropic/claude-3-haiku:beta", maxTokens: 4096 },
                { id: "anthropic/claude-3-opus", maxTokens: 4096 },
                { id: "anthropic/claude-3-opus:beta", maxTokens: 4096 },
                { id: "anthropic/claude-3-sonnet", maxTokens: 4096 },
                { id: "anthropic/claude-3-sonnet:beta", maxTokens: 4096 },
                { id: "anthropic/claude-3.5-haiku", maxTokens: 8192 },
                { id: "anthropic/claude-3.5-haiku-20241022", maxTokens: 8192 },
                { id: "anthropic/claude-3.5-haiku-20241022:beta", maxTokens: 8192 },
                { id: "anthropic/claude-3.5-haiku:beta", maxTokens: 8192 },
                { id: "anthropic/claude-3.5-sonnet", maxTokens: 8192 },
                { id: "anthropic/claude-3.5-sonnet-20240620", maxTokens: 8192 },
                { id: "anthropic/claude-3.5-sonnet-20240620:beta", maxTokens: 8192 },
                { id: "anthropic/claude-3.5-sonnet:beta", maxTokens: 8192 },
                { id: "anthropic/claude-3.7-sonnet", maxTokens: 8192 },
                { id: "anthropic/claude-3.7-sonnet:beta", maxTokens: 128000 },
                { id: "anthropic/claude-3.7-sonnet:thinking", maxTokens: 128000 },
            ]);
            nockDone();
        });
        it("passes the caller's abort signal to the catalog request", async () => {
            const controller = new AbortController();
            const axios = await import("axios");
            const getSpy = vi.spyOn(axios.default, "get").mockResolvedValue({ data: { data: [] } });
            await getOpenRouterModels(undefined, { signal: controller.signal });
            expect(getSpy).toHaveBeenCalledWith("https://openrouter.ai/api/v1/models", { signal: controller.signal });
            getSpy.mockRestore();
        });
        it("rejects with an AbortError when the signal aborts the pending request", async () => {
            const controller = new AbortController();
            const axios = await import("axios");
            const getSpy = vi.spyOn(axios.default, "get").mockImplementation((_url, config) => {
                // Mirror the HTTP client: a pending request rejects when its signal fires.
                return new Promise((_resolve, reject) => {
                    config?.signal?.addEventListener?.("abort", () => reject(new Error("canceled")), { once: true });
                });
            });
            const fetchPromise = getOpenRouterModels(undefined, { signal: controller.signal });
            controller.abort();
            await expect(fetchPromise).rejects.toMatchObject({ name: "AbortError" });
            getSpy.mockRestore();
        });
        it("requests the catalog without a signal when none is provided", async () => {
            const axios = await import("axios");
            const getSpy = vi.spyOn(axios.default, "get").mockResolvedValue({ data: { data: [] } });
            const models = await getOpenRouterModels();
            expect(getSpy).toHaveBeenCalledWith("https://openrouter.ai/api/v1/models", { signal: undefined });
            expect(models).toEqual({});
            getSpy.mockRestore();
        });
    });
    describe("getOpenRouterModelEndpoints", () => {
        it("fetches model endpoints and validates schema", async () => {
            const mockEndpointsResponse = {
                data: {
                    data: {
                        id: "google/gemini-2.5-pro-preview",
                        name: "Gemini 2.5 Pro Preview",
                        architecture: {
                            input_modalities: ["text", "image"],
                            output_modalities: ["text"],
                        },
                        endpoints: [
                            {
                                provider_name: "Google Vertex",
                                tag: "google-vertex",
                                context_length: 1048576,
                                max_completion_tokens: 65535,
                                pricing: {
                                    prompt: "0.00000125",
                                    completion: "0.00001",
                                    input_cache_write: "0.000001625",
                                    input_cache_read: "0.00000031",
                                },
                            },
                            {
                                provider_name: "Google AI Studio",
                                tag: "google-ai-studio",
                                context_length: 1048576,
                                max_completion_tokens: 65536,
                                pricing: {
                                    prompt: "0.00000125",
                                    completion: "0.00001",
                                    input_cache_write: "0.000001625",
                                    input_cache_read: "0.00000031",
                                },
                            },
                        ],
                    },
                },
            };
            // Mock cached parent model data
            const mockCachedModels = {
                "google/gemini-2.5-pro-preview": {
                    maxTokens: 65536,
                    contextWindow: 1048576,
                    supportsImages: true,
                    supportsPromptCache: true,
                    supportsReasoningBudget: true,
                    inputPrice: 1.25,
                    outputPrice: 10,
                    cacheWritesPrice: 1.625,
                    cacheReadsPrice: 0.31,
                    supportsReasoningEffort: true,
                    // Tool support is handled via metadata/tools at request time.
                    supportedParameters: ["max_tokens", "temperature", "reasoning"],
                },
            };
            const axios = await import("axios");
            const getSpy = vi.spyOn(axios.default, "get").mockResolvedValue(mockEndpointsResponse);
            const endpoints = await getOpenRouterModelEndpoints("google/gemini-2.5-pro-preview");
            // Simulate what modelEndpointCache does - copy capabilities from parent
            const parentModel = mockCachedModels["google/gemini-2.5-pro-preview"];
            if (parentModel) {
                for (const key of Object.keys(endpoints)) {
                    endpoints[key].supportsReasoningEffort = parentModel.supportsReasoningEffort;
                    endpoints[key].supportedParameters = parentModel.supportedParameters;
                }
            }
            expect(endpoints).toEqual({
                "google-vertex": {
                    maxTokens: 65535,
                    contextWindow: 1048576,
                    supportsImages: true,
                    supportsPromptCache: true,
                    supportsReasoningBudget: true,
                    inputPrice: 1.25,
                    outputPrice: 10,
                    cacheWritesPrice: 1.625,
                    cacheReadsPrice: 0.31,
                    description: undefined,
                    supportsReasoningEffort: true,
                    supportedParameters: ["max_tokens", "temperature", "reasoning"],
                },
                "google-ai-studio": {
                    maxTokens: 65536,
                    contextWindow: 1048576,
                    supportsImages: true,
                    supportsPromptCache: true,
                    supportsReasoningBudget: true,
                    inputPrice: 1.25,
                    outputPrice: 10,
                    cacheWritesPrice: 1.625,
                    cacheReadsPrice: 0.31,
                    description: undefined,
                    supportsReasoningEffort: true,
                    supportedParameters: ["max_tokens", "temperature", "reasoning"],
                },
            });
            getSpy.mockRestore();
        });
        it("copies model-level capabilities from parent model to endpoint models", async () => {
            const mockEndpointsResponse = {
                data: {
                    data: {
                        id: "anthropic/claude-sonnet-4",
                        name: "Claude Sonnet 4",
                        description: "Latest Claude model",
                        architecture: {
                            input_modalities: ["text", "image"],
                            output_modalities: ["text"],
                        },
                        endpoints: [
                            {
                                provider_name: "Anthropic",
                                name: "Claude Sonnet 4",
                                context_length: 200000,
                                max_completion_tokens: 8192,
                                pricing: {
                                    prompt: "0.000003",
                                    completion: "0.000015",
                                    input_cache_write: "0.00000375",
                                    input_cache_read: "0.0000003",
                                },
                            },
                        ],
                    },
                },
            };
            // Mock cached parent model capabilities
            const mockCachedModels = {
                "anthropic/claude-sonnet-4": {
                    maxTokens: 8192,
                    contextWindow: 200000,
                    supportsImages: true,
                    supportsPromptCache: true,
                    supportsReasoningBudget: true,
                    inputPrice: 3,
                    outputPrice: 15,
                    cacheWritesPrice: 3.75,
                    cacheReadsPrice: 0.3,
                    supportsReasoningEffort: true,
                    // Tool support is handled via metadata/tools at request time.
                    supportedParameters: ["max_tokens", "temperature", "reasoning"],
                },
            };
            const axios = await import("axios");
            const getSpy = vi.spyOn(axios.default, "get").mockResolvedValue(mockEndpointsResponse);
            const endpoints = await getOpenRouterModelEndpoints("anthropic/claude-sonnet-4");
            // Simulate what modelEndpointCache does - copy capabilities from parent
            const parentModel = mockCachedModels["anthropic/claude-sonnet-4"];
            if (parentModel) {
                for (const key of Object.keys(endpoints)) {
                    endpoints[key].supportsReasoningEffort = parentModel.supportsReasoningEffort;
                    endpoints[key].supportedParameters = parentModel.supportedParameters;
                }
            }
            expect(endpoints["Anthropic"]).toEqual({
                maxTokens: 8192,
                contextWindow: 200000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 3,
                outputPrice: 15,
                cacheWritesPrice: 3.75,
                cacheReadsPrice: 0.3,
                description: undefined,
                supportsReasoningBudget: true,
                supportsReasoningEffort: true,
                supportedParameters: ["max_tokens", "temperature", "reasoning"],
            });
            getSpy.mockRestore();
        });
        it("bounds the endpoints request with the model-catalog fetch timeout", async () => {
            const axios = await import("axios");
            const getSpy = vi.spyOn(axios.default, "get").mockResolvedValue({
                data: { data: { id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4", endpoints: [] } },
            });
            await getOpenRouterModelEndpoints("anthropic/claude-sonnet-4");
            // This request bypasses getModels()' single-flight, so it must carry its own
            // bound: without a timeout a stalled response keeps the caller's shared
            // catalog load pending and later callers join it instead of retrying.
            expect(getSpy).toHaveBeenCalledWith("https://openrouter.ai/api/v1/models/anthropic/claude-sonnet-4/endpoints", {
                timeout: MODEL_CATALOG_FETCH_TIMEOUT_MS,
                signal: expect.any(AbortSignal),
                maxContentLength: 1024 * 1024,
            });
            getSpy.mockRestore();
        });
        it("returns no endpoints for an image-output model", async () => {
            const axios = await import("axios");
            const getSpy = vi.spyOn(axios.default, "get").mockResolvedValue({
                data: {
                    data: {
                        id: "vendor/image-model",
                        name: "Image Model",
                        architecture: { output_modalities: ["image"] },
                        endpoints: [{ provider_name: "P", context_length: 1000 }],
                    },
                },
            });
            await expect(getOpenRouterModelEndpoints("vendor/image-model")).resolves.toEqual({});
            getSpy.mockRestore();
        });
        it.each([
            ["a non-numeric", "bad", false],
            ["a numeric", 4096, true],
        ])("with untrustedBaseUrl handles %s context_length", async (_name, contextLength, accepted) => {
            const axios = await import("axios");
            const endpoint = { name: "P", provider_name: "P", context_length: contextLength };
            const body = { data: { id: "m", name: "M", endpoints: [endpoint] } };
            const getSpy = vi.spyOn(axios.default, "get").mockResolvedValue({ data: body });
            vi.spyOn(console, "error").mockImplementation(() => { });
            const result = await getOpenRouterModelEndpoints("m", undefined, { untrustedBaseUrl: true });
            if (accepted) {
                expect(Object.keys(result)).toEqual(["P"]);
                expect(result["P"]).toMatchObject({ contextWindow: 4096 });
            }
            else {
                expect(result).toEqual({});
                // Trusted callers keep the lenient fallback.
                await expect(getOpenRouterModelEndpoints("m")).resolves.toHaveProperty("P");
            }
            getSpy.mockRestore();
        });
        it("bounds the total time of a body that streams slowly after the headers arrive", async () => {
            const server = http.createServer((_req, res) => {
                res.writeHead(200, { "Content-Type": "application/json" });
                // One byte at a time keeps the socket active, so only a total deadline can stop it.
                const timer = setInterval(() => res.write(" "), 50);
                res.on("close", () => clearInterval(timer));
            });
            await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
            const { port } = server.address();
            vi.spyOn(console, "error").mockImplementation(() => { });
            nock.enableNetConnect("127.0.0.1");
            try {
                const start = Date.now();
                const result = await getOpenRouterModelEndpoints("m", { openRouterBaseUrl: `http://127.0.0.1:${port}` }, { untrustedBaseUrl: true, timeoutMs: 300 });
                expect(result).toEqual({});
                expect(Date.now() - start).toBeLessThan(2000);
            }
            finally {
                nock.disableNetConnect();
                server.closeAllConnections();
                await new Promise((resolve) => server.close(resolve));
            }
        });
        it("uses the caller timeout when given", async () => {
            const axios = await import("axios");
            const getSpy = vi.spyOn(axios.default, "get").mockResolvedValue({
                data: { data: { id: "m", name: "M", endpoints: [] } },
            });
            await getOpenRouterModelEndpoints("m", undefined, { timeoutMs: 10_000 });
            expect(getSpy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ timeout: 10_000 }));
            getSpy.mockRestore();
        });
        it("with untrustedBaseUrl logs no host name when the request fails", async () => {
            const axios = await import("axios");
            const getSpy = vi
                .spyOn(axios.default, "get")
                .mockRejectedValue(new Error("getaddrinfo ENOTFOUND secret.example.com"));
            const errorSpy = vi.spyOn(console, "error").mockImplementation(() => { });
            await getOpenRouterModelEndpoints("m", { openRouterBaseUrl: "https://secret.example.com" }, { untrustedBaseUrl: true });
            expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("secret.example.com");
            getSpy.mockRestore();
        });
        it("returns no endpoints for a body without an endpoints list", async () => {
            const axios = await import("axios");
            const getSpy = vi.spyOn(axios.default, "get").mockResolvedValue({ data: { data: { id: "m" } } });
            vi.spyOn(console, "error").mockImplementation(() => { });
            await expect(getOpenRouterModelEndpoints("m")).resolves.toEqual({});
            getSpy.mockRestore();
        });
    });
    describe("parseOpenRouterModel", () => {
        it.each(["openai/gpt-6-astra", "openai/gpt-6-astra-pro"])("applies required Astra request constraints to %s", (id) => {
            const result = parseOpenRouterModel({
                id,
                model: {
                    name: "GPT-6 Astra",
                    description: "Test model",
                    context_length: 1_050_000,
                    max_completion_tokens: 128_000,
                    pricing: { prompt: "0.00001", completion: "0.00005" },
                },
                inputModality: ["text", "image"],
                outputModality: ["text"],
                maxTokens: 128_000,
                supportedParameters: ["reasoning", "reasoning_effort", "tools"],
            });
            expect(result).toMatchObject({
                supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
                requiredReasoningEffort: true,
                reasoningEffort: "medium",
                supportsTemperature: false,
            });
        });
        it("sets claude-sonnet-4.6 model to Anthropic max tokens", () => {
            const mockModel = {
                name: "Claude Sonnet 4.6",
                description: "Test model",
                context_length: 200000,
                max_completion_tokens: 8192,
                pricing: {
                    prompt: "0.000003",
                    completion: "0.000015",
                },
            };
            const result = parseOpenRouterModel({
                id: "anthropic/claude-sonnet-4.6",
                model: mockModel,
                inputModality: ["text"],
                outputModality: ["text"],
                maxTokens: 8192,
            });
            expect(result.maxTokens).toBe(64000);
            expect(result.contextWindow).toBe(200000);
        });
        it("sets claude-fable-5 model to Anthropic max tokens and omits temperature", () => {
            const mockModel = {
                name: "Claude Fable 5",
                description: "Test model",
                context_length: 1000000,
                max_completion_tokens: 128000,
                pricing: {
                    prompt: "0.00001",
                    completion: "0.00005",
                },
            };
            const result = parseOpenRouterModel({
                id: "anthropic/claude-fable-5",
                model: mockModel,
                inputModality: ["text", "image"],
                outputModality: ["text"],
                maxTokens: 128000,
                supportedParameters: ["reasoning", "include_reasoning"],
            });
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsTemperature).toBe(false);
            expect(result.supportsReasoningBudget).toBe(true);
            expect(result.supportsReasoningBinary).toBe(true);
        });
        it("sets claude-fable-5.1 model to Anthropic max tokens and omits temperature", () => {
            const result = parseOpenRouterModel({
                id: "anthropic/claude-fable-5.1",
                model: {
                    name: "Claude Fable 5.1",
                    description: "Test model",
                    context_length: 1000000,
                    max_completion_tokens: 128000,
                    pricing: {
                        prompt: "0.00001",
                        completion: "0.00005",
                        input_cache_read: "0.00000025",
                        input_cache_write: "0.0000125",
                    },
                },
                inputModality: ["text", "image"],
                outputModality: ["text"],
                maxTokens: 128000,
                supportedParameters: ["reasoning", "reasoning_effort", "include_reasoning"],
            });
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.cacheReadsPrice).toBe(0.25);
            expect(result.supportsTemperature).toBe(false);
            expect(result.supportsReasoningBudget).toBe(true);
            expect(result.supportsReasoningBinary).toBe(true);
        });
        it("sets claude-sonnet-5 model to Anthropic max tokens and omits temperature", () => {
            const mockModel = {
                name: "Claude Sonnet 5",
                description: "Test model",
                context_length: 1000000,
                max_completion_tokens: 128000,
                pricing: {
                    prompt: "0.000003",
                    completion: "0.000015",
                },
            };
            const result = parseOpenRouterModel({
                id: "anthropic/claude-sonnet-5",
                model: mockModel,
                inputModality: ["text", "image"],
                outputModality: ["text"],
                maxTokens: 128000,
                supportedParameters: ["reasoning", "include_reasoning"],
            });
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsTemperature).toBe(false);
            expect(result.supportsReasoningBudget).toBe(true);
            expect(result.supportsReasoningBinary).toBe(true);
        });
        it("sets claude-sonnet-5.5 model to Anthropic max tokens and omits temperature", () => {
            const result = parseOpenRouterModel({
                id: "anthropic/claude-sonnet-5.5",
                model: {
                    name: "Claude Sonnet 5.5",
                    description: "Test model",
                    context_length: 1000000,
                    max_completion_tokens: 128000,
                    pricing: { prompt: "0.000002", completion: "0.00001" },
                },
                inputModality: ["text", "image"],
                outputModality: ["text"],
                maxTokens: 8192,
                supportedParameters: ["reasoning", "include_reasoning"],
            });
            expect(OPEN_ROUTER_PROMPT_CACHING_MODELS.has("anthropic/claude-sonnet-5.5")).toBe(true);
            expect(OPEN_ROUTER_REASONING_BUDGET_MODELS.has("anthropic/claude-sonnet-5.5")).toBe(true);
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsTemperature).toBe(false);
            expect(result.supportsReasoningBudget).toBe(true);
            expect(result.supportsReasoningBinary).toBe(true);
        });
        it("sets claude-opus-5 model to Anthropic max tokens and omits temperature", () => {
            const mockModel = {
                name: "Claude Opus 5",
                description: "Test model",
                context_length: 1000000,
                max_completion_tokens: 128000,
                pricing: {
                    prompt: "0.000005",
                    completion: "0.000025",
                },
            };
            const result = parseOpenRouterModel({
                id: "anthropic/claude-opus-5",
                model: mockModel,
                inputModality: ["text", "image"],
                outputModality: ["text"],
                maxTokens: 128000,
                supportedParameters: ["reasoning", "include_reasoning"],
            });
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsTemperature).toBe(false);
            expect(result.supportsReasoningBudget).toBe(true);
            expect(result.supportsReasoningBinary).toBe(true);
        });
        it("sets claude-opus-5-5 model to Anthropic max tokens and omits temperature", () => {
            const mockModel = {
                name: "Claude Opus 5.5",
                description: "Test model",
                context_length: 1000000,
                max_completion_tokens: 128000,
                pricing: {
                    prompt: "0.000004",
                    completion: "0.00002",
                },
            };
            const result = parseOpenRouterModel({
                id: "anthropic/claude-opus-5-5",
                model: mockModel,
                inputModality: ["text", "image"],
                outputModality: ["text"],
                maxTokens: 128000,
                supportedParameters: ["reasoning", "include_reasoning"],
            });
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsTemperature).toBe(false);
            expect(result.supportsReasoningBudget).toBe(true);
            expect(result.supportsReasoningBinary).toBe(true);
        });
        it("sets claude-haiku-5-5 model to Anthropic max tokens and omits temperature", () => {
            const mockModel = {
                name: "Claude Haiku 5.5",
                description: "Test model",
                context_length: 1000000,
                max_completion_tokens: 64000,
                pricing: {
                    prompt: "0.0000001",
                    completion: "0.0000005",
                },
            };
            const result = parseOpenRouterModel({
                id: "anthropic/claude-haiku-5.5",
                model: mockModel,
                inputModality: ["text", "image"],
                outputModality: ["text"],
                maxTokens: 64000,
                supportedParameters: ["reasoning", "include_reasoning"],
            });
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsTemperature).toBe(false);
            expect(result.supportsReasoningBudget).toBe(true);
            expect(result.supportsReasoningBinary).toBe(true);
        });
        it("sets horizon-alpha model to 32k max tokens", () => {
            const mockModel = {
                name: "Horizon Alpha",
                description: "Test model",
                context_length: 128000,
                max_completion_tokens: 128000,
                pricing: {
                    prompt: "0.000003",
                    completion: "0.000015",
                },
            };
            const result = parseOpenRouterModel({
                id: "openrouter/horizon-alpha",
                model: mockModel,
                inputModality: ["text"],
                outputModality: ["text"],
                maxTokens: 128000,
            });
            expect(result.maxTokens).toBe(32768);
            expect(result.contextWindow).toBe(128000);
        });
        it("sets horizon-beta model to 32k max tokens", () => {
            const mockModel = {
                name: "Horizon Beta",
                description: "Test model",
                context_length: 128000,
                max_completion_tokens: 128000,
                pricing: {
                    prompt: "0.000003",
                    completion: "0.000015",
                },
            };
            const result = parseOpenRouterModel({
                id: "openrouter/horizon-beta",
                model: mockModel,
                inputModality: ["text"],
                outputModality: ["text"],
                maxTokens: 128000,
            });
            expect(result.maxTokens).toBe(32768);
            expect(result.contextWindow).toBe(128000);
        });
        it("applies the Moonshot K3 profile for moonshotai/kimi-k3", () => {
            const mockModel = {
                name: "Kimi K3",
                description: "Test model",
                context_length: 1000000,
                max_completion_tokens: null,
                pricing: {
                    prompt: "0.0000006",
                    completion: "0.000003",
                },
            };
            const result = parseOpenRouterModel({
                id: "moonshotai/kimi-k3",
                model: mockModel,
                inputModality: ["text", "image"],
                outputModality: ["text"],
                maxTokens: null,
                supportedParameters: ["reasoning"],
            });
            expect(result.maxTokens).toBe(32768);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsReasoningEffort).toEqual(["low", "high", "max"]);
            expect(result.reasoningEffort).toBe("high");
            expect(result.supportsTemperature).toBe(true);
            expect(result.defaultTemperature).toBe(1);
        });
        it("applies the Moonshot K3 profile for ~moonshotai/kimi-latest", () => {
            const mockModel = {
                name: "Kimi Latest",
                description: "Test model",
                context_length: 1000000,
                max_completion_tokens: null,
                pricing: {
                    prompt: "0.0000006",
                    completion: "0.000003",
                },
            };
            const result = parseOpenRouterModel({
                id: "~moonshotai/kimi-latest",
                model: mockModel,
                inputModality: ["text", "image"],
                outputModality: ["text"],
                maxTokens: null,
                supportedParameters: ["reasoning"],
            });
            expect(result.maxTokens).toBe(32768);
            expect(result.supportsReasoningEffort).toEqual(["low", "high", "max"]);
            expect(result.reasoningEffort).toBe("high");
            expect(result.supportsTemperature).toBe(true);
            expect(result.defaultTemperature).toBe(1);
        });
        it("does not override max tokens for other models", () => {
            const mockModel = {
                name: "Other Model",
                description: "Test model",
                context_length: 128000,
                max_completion_tokens: 64000,
                pricing: {
                    prompt: "0.000003",
                    completion: "0.000015",
                },
            };
            const result = parseOpenRouterModel({
                id: "openrouter/other-model",
                model: mockModel,
                inputModality: ["text"],
                outputModality: ["text"],
                maxTokens: 64000,
            });
            expect(result.maxTokens).toBe(64000);
            expect(result.contextWindow).toBe(128000);
        });
        it("filters out image generation models", () => {
            const mockImageModel = {
                name: "Image Model",
                description: "Test image generation model",
                context_length: 128000,
                max_completion_tokens: 64000,
                pricing: {
                    prompt: "0.000003",
                    completion: "0.000015",
                },
            };
            const mockTextModel = {
                name: "Text Model",
                description: "Test text generation model",
                context_length: 128000,
                max_completion_tokens: 64000,
                pricing: {
                    prompt: "0.000003",
                    completion: "0.000015",
                },
            };
            // Model with image output should be filtered out - we only test parseOpenRouterModel
            // since the filtering happens in getOpenRouterModels/getOpenRouterModelEndpoints
            const textResult = parseOpenRouterModel({
                id: "test/text-model",
                model: mockTextModel,
                inputModality: ["text"],
                outputModality: ["text"],
                maxTokens: 64000,
            });
            const imageResult = parseOpenRouterModel({
                id: "test/image-model",
                model: mockImageModel,
                inputModality: ["text"],
                outputModality: ["image"],
                maxTokens: 64000,
            });
            // Both should parse successfully (filtering happens at a higher level)
            expect(textResult.maxTokens).toBe(64000);
            expect(imageResult.maxTokens).toBe(64000);
        });
        it("treats supportedParameters containing tools as allowed", () => {
            const mockModel = {
                name: "Tools Model",
                description: "Model with native tool support",
                context_length: 128000,
                max_completion_tokens: 8192,
                pricing: {
                    prompt: "0.000003",
                    completion: "0.000015",
                },
            };
            const resultWithTools = parseOpenRouterModel({
                id: "test/tools-model",
                model: mockModel,
                inputModality: ["text"],
                outputModality: ["text"],
                maxTokens: 8192,
                supportedParameters: ["tools", "max_tokens", "temperature"],
            });
            expect(resultWithTools.supportedParameters).toContain("max_tokens");
        });
        it("treats supportedParameters without tools as allowed", () => {
            const mockModel = {
                name: "No Tools Model",
                description: "Model without native tool support",
                context_length: 128000,
                max_completion_tokens: 8192,
                pricing: {
                    prompt: "0.000003",
                    completion: "0.000015",
                },
            };
            const resultWithoutTools = parseOpenRouterModel({
                id: "test/no-tools-model",
                model: mockModel,
                inputModality: ["text"],
                outputModality: ["text"],
                maxTokens: 8192,
                supportedParameters: ["max_tokens", "temperature"],
            });
            expect(resultWithoutTools.supportedParameters).toContain("max_tokens");
        });
    });
    describe("applyOpenRouterMoonshotK3Profile", () => {
        it("overrides stale cached values for moonshotai/kimi-k3", () => {
            const stale = {
                maxTokens: 209716,
                contextWindow: 1000000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 0.6,
                outputPrice: 3,
                supportsReasoningEffort: true,
            };
            const result = applyOpenRouterMoonshotK3Profile("moonshotai/kimi-k3", stale);
            expect(result).toEqual({
                ...stale,
                maxTokens: 32768,
                supportsReasoningEffort: ["low", "high", "max"],
                reasoningEffort: "high",
                supportsTemperature: true,
                defaultTemperature: 1,
            });
            // The original record (e.g. a shared cache entry) must not be mutated.
            expect(stale.maxTokens).toBe(209716);
            expect(stale.supportsReasoningEffort).toBe(true);
        });
        it("applies the profile to ~moonshotai/kimi-latest", () => {
            const stale = {
                maxTokens: 209716,
                contextWindow: 1000000,
                supportsPromptCache: true,
                supportsReasoningEffort: true,
            };
            const result = applyOpenRouterMoonshotK3Profile("~moonshotai/kimi-latest", stale);
            expect(result.maxTokens).toBe(32768);
            expect(result.supportsReasoningEffort).toEqual(["low", "high", "max"]);
            expect(result.reasoningEffort).toBe("high");
            expect(result.supportsTemperature).toBe(true);
            expect(result.defaultTemperature).toBe(1);
        });
        it("returns other models unchanged", () => {
            const info = {
                maxTokens: 8192,
                contextWindow: 200000,
                supportsPromptCache: true,
            };
            expect(applyOpenRouterMoonshotK3Profile("openai/gpt-4o", info)).toBe(info);
        });
    });
});
//# sourceMappingURL=openrouter.spec.js.map