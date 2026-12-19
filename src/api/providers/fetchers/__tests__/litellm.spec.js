// Mocks must come first, before imports
vi.mock("axios");
import axios from "axios";
import { getLiteLLMModels } from "../litellm";
import { DEFAULT_HEADERS } from "../../constants";
const mockedAxios = axios;
const DUMMY_INVALID_KEY = "invalid-key-for-testing";
describe("getLiteLLMModels", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    it("handles base URLs with trailing slashes correctly", async () => {
        const mockResponse = {
            data: {
                data: [],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        await getLiteLLMModels("test-api-key", "http://localhost:4000/");
        expect(mockedAxios.get).toHaveBeenCalledWith("http://localhost:4000/v1/model/info", {
            headers: {
                Authorization: "Bearer test-api-key",
                "Content-Type": "application/json",
                ...DEFAULT_HEADERS,
            },
        });
    });
    it("handles base URLs with a path correctly", async () => {
        const mockResponse = {
            data: {
                data: [],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        await getLiteLLMModels("test-api-key", "http://localhost:4000/litellm");
        expect(mockedAxios.get).toHaveBeenCalledWith("http://localhost:4000/litellm/v1/model/info", {
            headers: {
                Authorization: "Bearer test-api-key",
                "Content-Type": "application/json",
                ...DEFAULT_HEADERS,
            },
        });
    });
    it("handles base URLs with a path and trailing slash correctly", async () => {
        const mockResponse = {
            data: {
                data: [],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        await getLiteLLMModels("test-api-key", "http://localhost:4000/litellm/");
        expect(mockedAxios.get).toHaveBeenCalledWith("http://localhost:4000/litellm/v1/model/info", {
            headers: {
                Authorization: "Bearer test-api-key",
                "Content-Type": "application/json",
                ...DEFAULT_HEADERS,
            },
        });
    });
    it("handles base URLs with double slashes correctly", async () => {
        const mockResponse = {
            data: {
                data: [],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        await getLiteLLMModels("test-api-key", "http://localhost:4000/litellm//");
        expect(mockedAxios.get).toHaveBeenCalledWith("http://localhost:4000/litellm/v1/model/info", {
            headers: {
                Authorization: "Bearer test-api-key",
                "Content-Type": "application/json",
                ...DEFAULT_HEADERS,
            },
        });
    });
    it("handles base URLs with query parameters correctly", async () => {
        const mockResponse = {
            data: {
                data: [],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        await getLiteLLMModels("test-api-key", "http://localhost:4000/litellm?key=value");
        expect(mockedAxios.get).toHaveBeenCalledWith("http://localhost:4000/litellm/v1/model/info?key=value", {
            headers: {
                Authorization: "Bearer test-api-key",
                "Content-Type": "application/json",
                ...DEFAULT_HEADERS,
            },
        });
    });
    it("handles base URLs with fragments correctly", async () => {
        const mockResponse = {
            data: {
                data: [],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        await getLiteLLMModels("test-api-key", "http://localhost:4000/litellm#section");
        expect(mockedAxios.get).toHaveBeenCalledWith("http://localhost:4000/litellm/v1/model/info#section", {
            headers: {
                Authorization: "Bearer test-api-key",
                "Content-Type": "application/json",
                ...DEFAULT_HEADERS,
            },
        });
    });
    it("handles base URLs with port and no path correctly", async () => {
        const mockResponse = {
            data: {
                data: [],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        await getLiteLLMModels("test-api-key", "http://localhost:4000");
        expect(mockedAxios.get).toHaveBeenCalledWith("http://localhost:4000/v1/model/info", {
            headers: {
                Authorization: "Bearer test-api-key",
                "Content-Type": "application/json",
                ...DEFAULT_HEADERS,
            },
        });
    });
    it("successfully fetches and formats LiteLLM models", async () => {
        const mockResponse = {
            data: {
                data: [
                    {
                        model_name: "claude-3-5-sonnet",
                        model_info: {
                            max_tokens: 4096,
                            max_input_tokens: 200000,
                            supports_vision: true,
                            supports_prompt_caching: false,
                            input_cost_per_token: 0.000003,
                            output_cost_per_token: 0.000015,
                            supports_computer_use: true,
                        },
                        litellm_params: {
                            model: "anthropic/claude-3.5-sonnet",
                        },
                    },
                    {
                        model_name: "gpt-4-turbo",
                        model_info: {
                            max_tokens: 8192,
                            max_input_tokens: 128000,
                            supports_vision: false,
                            supports_prompt_caching: false,
                            input_cost_per_token: 0.00001,
                            output_cost_per_token: 0.00003,
                            supports_computer_use: false,
                        },
                        litellm_params: {
                            model: "openai/gpt-4-turbo",
                        },
                    },
                ],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
        expect(mockedAxios.get).toHaveBeenCalledWith("http://localhost:4000/v1/model/info", {
            headers: {
                Authorization: "Bearer test-api-key",
                "Content-Type": "application/json",
                ...DEFAULT_HEADERS,
            },
        });
        expect(result).toEqual({
            "claude-3-5-sonnet": {
                maxTokens: 4096,
                contextWindow: 200000,
                supportsImages: true,
                supportsPromptCache: false,
                inputPrice: 3,
                outputPrice: 15,
                cacheWritesPrice: undefined,
                cacheReadsPrice: undefined,
                description: "claude-3-5-sonnet via LiteLLM proxy",
            },
            "gpt-4-turbo": {
                maxTokens: 8192,
                contextWindow: 128000,
                supportsImages: false,
                supportsPromptCache: false,
                inputPrice: 10,
                outputPrice: 30,
                cacheWritesPrice: undefined,
                cacheReadsPrice: undefined,
                description: "gpt-4-turbo via LiteLLM proxy",
            },
        });
    });
    it("marks GPT-6 Astra aliases for the documented Responses bridge", async () => {
        mockedAxios.get.mockResolvedValue({
            data: {
                data: [
                    {
                        model_name: "astra-for-zoo",
                        model_info: {
                            max_output_tokens: 128_000,
                            max_input_tokens: 922_000,
                            supports_vision: true,
                            supports_prompt_caching: true,
                            input_cost_per_token: 0.00001,
                            output_cost_per_token: 0.00005,
                            cache_creation_input_token_cost: 0.0000125,
                            cache_read_input_token_cost: 0.000001,
                        },
                        litellm_params: { model: "openai/responses/gpt-6-astra" },
                    },
                ],
            },
        });
        const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
        expect(result["astra-for-zoo"]).toMatchObject({
            maxTokens: 128_000,
            contextWindow: 1_050_000,
            supportsImages: true,
            supportsPromptCache: true,
            supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
            requiredReasoningEffort: true,
            reasoningEffort: "medium",
            supportsTemperature: false,
            requiresResponsesApi: true,
            inputPrice: 10,
            outputPrice: 50,
            cacheWritesPrice: 12.5,
            cacheReadsPrice: 1,
        });
    });
    it("does not mark a Chat Completions Astra route as Responses-backed", async () => {
        mockedAxios.get.mockResolvedValue({
            data: {
                data: [
                    {
                        model_name: "gpt-6-astra",
                        model_info: {
                            max_output_tokens: 128_000,
                            max_input_tokens: 922_000,
                            supports_vision: true,
                            supports_prompt_caching: true,
                        },
                        litellm_params: { model: "openai/gpt-6-astra" },
                    },
                    {
                        model_name: "astra-uppercase-route",
                        model_info: {
                            max_output_tokens: 128_000,
                            max_input_tokens: 922_000,
                            supports_vision: true,
                            supports_prompt_caching: true,
                        },
                        litellm_params: { model: "OpenAI/Responses/gpt-6-astra" },
                    },
                ],
            },
        });
        const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
        expect(result["gpt-6-astra"]).not.toHaveProperty("requiresResponsesApi");
        expect(result["gpt-6-astra"]).not.toHaveProperty("supportsReasoningEffort");
        expect(result["astra-uppercase-route"]).not.toHaveProperty("requiresResponsesApi");
    });
    it("makes request without authorization header when no API key provided", async () => {
        const mockResponse = {
            data: {
                data: [],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        await getLiteLLMModels("", "http://localhost:4000");
        expect(mockedAxios.get).toHaveBeenCalledWith("http://localhost:4000/v1/model/info", {
            headers: {
                "Content-Type": "application/json",
                ...DEFAULT_HEADERS,
            },
        });
    });
    it("handles computer use models correctly", async () => {
        const mockResponse = {
            data: {
                data: [
                    {
                        model_name: "test-computer-model",
                        model_info: {
                            max_tokens: 4096,
                            max_input_tokens: 200000,
                            supports_vision: true,
                            supports_computer_use: true,
                        },
                        litellm_params: {
                            model: `anthropic/test-computer-model`,
                        },
                    },
                    {
                        model_name: "test-non-computer-model",
                        model_info: {
                            max_tokens: 4096,
                            max_input_tokens: 200000,
                            supports_vision: false,
                            supports_computer_use: false,
                        },
                        litellm_params: {
                            model: `anthropic/test-non-computer-model`,
                        },
                    },
                ],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
        expect(result["test-computer-model"]).toEqual({
            maxTokens: 4096,
            contextWindow: 200000,
            supportsImages: true,
            supportsPromptCache: false,
            inputPrice: undefined,
            outputPrice: undefined,
            cacheWritesPrice: undefined,
            cacheReadsPrice: undefined,
            description: "test-computer-model via LiteLLM proxy",
        });
        expect(result["test-non-computer-model"]).toEqual({
            maxTokens: 4096,
            contextWindow: 200000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: undefined,
            outputPrice: undefined,
            cacheWritesPrice: undefined,
            cacheReadsPrice: undefined,
            description: "test-non-computer-model via LiteLLM proxy",
        });
    });
    it("throws error for unexpected response format", async () => {
        const mockResponse = {
            data: {
                // Missing 'data' field
                models: [],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        await expect(getLiteLLMModels("test-api-key", "http://localhost:4000")).rejects.toThrow("Failed to fetch LiteLLM models: Unexpected response format.");
    });
    it("throws detailed error for HTTP error responses", async () => {
        const axiosError = {
            response: {
                status: 401,
                statusText: "Unauthorized",
            },
            isAxiosError: true,
        };
        mockedAxios.isAxiosError.mockReturnValue(true);
        mockedAxios.get.mockRejectedValue(axiosError);
        await expect(getLiteLLMModels(DUMMY_INVALID_KEY, "http://localhost:4000")).rejects.toThrow("Failed to fetch LiteLLM models: 401 Unauthorized. Check base URL and API key.");
    });
    it("throws network error for request failures", async () => {
        const axiosError = {
            request: {},
            isAxiosError: true,
        };
        mockedAxios.isAxiosError.mockReturnValue(true);
        mockedAxios.get.mockRejectedValue(axiosError);
        await expect(getLiteLLMModels("test-api-key", "http://invalid-url")).rejects.toThrow("Failed to fetch LiteLLM models: No response from server. Check LiteLLM server status and base URL.");
    });
    it("throws generic error for other failures", async () => {
        const genericError = new Error("Network timeout");
        mockedAxios.isAxiosError.mockReturnValue(false);
        mockedAxios.get.mockRejectedValue(genericError);
        await expect(getLiteLLMModels("test-api-key", "http://localhost:4000")).rejects.toThrow("Failed to fetch LiteLLM models: Network timeout");
    });
    it("forwards the caller signal and sends no per-call timeout", async () => {
        const mockResponse = { data: { data: [] } };
        mockedAxios.get.mockResolvedValue(mockResponse);
        const controller = new AbortController();
        await getLiteLLMModels("test-api-key", "http://localhost:4000", { signal: controller.signal });
        // Exact-shape assertion: an added per-call option (e.g. a reintroduced
        // timeout) would fail this match, keeping the request bound single-sourced.
        expect(mockedAxios.get).toHaveBeenCalledWith("http://localhost:4000/v1/model/info", {
            headers: {
                Authorization: "Bearer test-api-key",
                "Content-Type": "application/json",
                ...DEFAULT_HEADERS,
            },
            signal: controller.signal,
        });
    });
    it("passes an undefined signal through when no options are provided", async () => {
        const mockResponse = { data: { data: [] } };
        mockedAxios.get.mockResolvedValue(mockResponse);
        await getLiteLLMModels("test-api-key", "http://localhost:4000");
        expect(mockedAxios.get).toHaveBeenCalledWith("http://localhost:4000/v1/model/info", {
            headers: {
                Authorization: "Bearer test-api-key",
                "Content-Type": "application/json",
                ...DEFAULT_HEADERS,
            },
            signal: undefined,
        });
    });
    it("rejects with an AbortError when the signal aborts the pending request", async () => {
        const controller = new AbortController();
        mockedAxios.get.mockImplementation((_url, config) => {
            // Mirror the HTTP client: a pending request rejects when its signal fires.
            return new Promise((_resolve, reject) => {
                config?.signal?.addEventListener?.("abort", () => reject(new Error("canceled")), { once: true });
            });
        });
        const fetchPromise = getLiteLLMModels("test-api-key", "http://localhost:4000", { signal: controller.signal });
        controller.abort();
        await expect(fetchPromise).rejects.toMatchObject({ name: "AbortError" });
    });
    it("returns empty object when data array is empty", async () => {
        const mockResponse = {
            data: {
                data: [],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
        expect(result).toEqual({});
    });
    it("uses fallback computer use detection when supports_computer_use is not available", async () => {
        const mockResponse = {
            data: {
                data: [
                    {
                        model_name: "claude-3-5-sonnet-latest",
                        model_info: {
                            max_tokens: 4096,
                            max_input_tokens: 200000,
                            supports_vision: true,
                            supports_prompt_caching: false,
                            // Note: no supports_computer_use field
                        },
                        litellm_params: {
                            model: "anthropic/claude-3-5-sonnet-latest", // This should match the fallback list
                        },
                    },
                    {
                        model_name: "gpt-4-turbo",
                        model_info: {
                            max_tokens: 8192,
                            max_input_tokens: 128000,
                            supports_vision: false,
                            supports_prompt_caching: false,
                            // Note: no supports_computer_use field
                        },
                        litellm_params: {
                            model: "openai/gpt-4-turbo", // This should NOT match the fallback list
                        },
                    },
                ],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
        expect(result["claude-3-5-sonnet-latest"]).toEqual({
            maxTokens: 4096,
            contextWindow: 200000,
            supportsImages: true,
            supportsPromptCache: false,
            inputPrice: undefined,
            outputPrice: undefined,
            cacheWritesPrice: undefined,
            cacheReadsPrice: undefined,
            description: "claude-3-5-sonnet-latest via LiteLLM proxy",
        });
        expect(result["gpt-4-turbo"]).toEqual({
            maxTokens: 8192,
            contextWindow: 128000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: undefined,
            outputPrice: undefined,
            cacheWritesPrice: undefined,
            cacheReadsPrice: undefined,
            description: "gpt-4-turbo via LiteLLM proxy",
        });
    });
    it("prioritizes explicit supports_computer_use over fallback detection", async () => {
        const mockResponse = {
            data: {
                data: [
                    {
                        model_name: "claude-3-5-sonnet-latest",
                        model_info: {
                            max_tokens: 4096,
                            max_input_tokens: 200000,
                            supports_vision: true,
                            supports_prompt_caching: false,
                            supports_computer_use: false, // Explicitly set to false
                        },
                        litellm_params: {
                            model: "anthropic/claude-3-5-sonnet-latest", // This matches fallback list but should be ignored
                        },
                    },
                    {
                        model_name: "custom-model",
                        model_info: {
                            max_tokens: 8192,
                            max_input_tokens: 128000,
                            supports_vision: false,
                            supports_prompt_caching: false,
                            supports_computer_use: true, // Explicitly set to true
                        },
                        litellm_params: {
                            model: "custom/custom-model", // This would NOT match fallback list
                        },
                    },
                    {
                        model_name: "another-custom-model",
                        model_info: {
                            max_tokens: 8192,
                            max_input_tokens: 128000,
                            supports_vision: false,
                            supports_prompt_caching: false,
                            supports_computer_use: false, // Explicitly set to false
                        },
                        litellm_params: {
                            model: "custom/another-custom-model", // This would NOT match fallback list
                        },
                    },
                ],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
        expect(result["claude-3-5-sonnet-latest"]).toEqual({
            maxTokens: 4096,
            contextWindow: 200000,
            supportsImages: true,
            supportsPromptCache: false,
            inputPrice: undefined,
            outputPrice: undefined,
            cacheWritesPrice: undefined,
            cacheReadsPrice: undefined,
            description: "claude-3-5-sonnet-latest via LiteLLM proxy",
        });
        expect(result["custom-model"]).toEqual({
            maxTokens: 8192,
            contextWindow: 128000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: undefined,
            outputPrice: undefined,
            cacheWritesPrice: undefined,
            cacheReadsPrice: undefined,
            description: "custom-model via LiteLLM proxy",
        });
        expect(result["another-custom-model"]).toEqual({
            maxTokens: 8192,
            contextWindow: 128000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: undefined,
            outputPrice: undefined,
            cacheWritesPrice: undefined,
            cacheReadsPrice: undefined,
            description: "another-custom-model via LiteLLM proxy",
        });
    });
    it("handles fallback detection with various model name formats", async () => {
        const mockResponse = {
            data: {
                data: [
                    {
                        model_name: "vertex-claude",
                        model_info: {
                            max_tokens: 4096,
                            max_input_tokens: 200000,
                            supports_vision: true,
                            supports_prompt_caching: false,
                        },
                        litellm_params: {
                            model: "vertex_ai/claude-3-5-sonnet", // Should match fallback list
                        },
                    },
                    {
                        model_name: "openrouter-claude",
                        model_info: {
                            max_tokens: 4096,
                            max_input_tokens: 200000,
                            supports_vision: true,
                            supports_prompt_caching: false,
                        },
                        litellm_params: {
                            model: "openrouter/anthropic/claude-3.5-sonnet", // Should match fallback list
                        },
                    },
                    {
                        model_name: "bedrock-claude",
                        model_info: {
                            max_tokens: 4096,
                            max_input_tokens: 200000,
                            supports_vision: true,
                            supports_prompt_caching: false,
                        },
                        litellm_params: {
                            model: "anthropic.claude-3-5-sonnet-20241022-v2:0", // Should match fallback list
                        },
                    },
                ],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        await getLiteLLMModels("test-api-key", "http://localhost:4000");
    });
    it("prefers max_output_tokens over max_tokens when both are present", async () => {
        const mockResponse = {
            data: {
                data: [
                    {
                        model_name: "claude-3-5-sonnet-4-5",
                        model_info: {
                            max_tokens: 200000, // This should be ignored
                            max_output_tokens: 64000, // This should be used
                            max_input_tokens: 200000,
                            supports_vision: true,
                            supports_prompt_caching: false,
                            supports_computer_use: true,
                        },
                        litellm_params: {
                            model: "anthropic/claude-3-5-sonnet-4-5",
                        },
                    },
                    {
                        model_name: "model-with-only-max-tokens",
                        model_info: {
                            max_tokens: 8192, // This should be used as fallback
                            // No max_output_tokens
                            max_input_tokens: 128000,
                            supports_vision: false,
                        },
                        litellm_params: {
                            model: "test/model-with-only-max-tokens",
                        },
                    },
                    {
                        model_name: "model-with-only-max-output-tokens",
                        model_info: {
                            // No max_tokens
                            max_output_tokens: 16384, // This should be used
                            max_input_tokens: 100000,
                            supports_vision: false,
                        },
                        litellm_params: {
                            model: "test/model-with-only-max-output-tokens",
                        },
                    },
                ],
            },
        };
        mockedAxios.get.mockResolvedValue(mockResponse);
        const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
        // Should use max_output_tokens (64000) instead of max_tokens (200000)
        expect(result["claude-3-5-sonnet-4-5"]).toEqual({
            maxTokens: 64000,
            contextWindow: 200000,
            supportsImages: true,
            supportsPromptCache: false,
            inputPrice: undefined,
            outputPrice: undefined,
            cacheWritesPrice: undefined,
            cacheReadsPrice: undefined,
            description: "claude-3-5-sonnet-4-5 via LiteLLM proxy",
        });
        // Should fall back to max_tokens when max_output_tokens is not present
        expect(result["model-with-only-max-tokens"]).toEqual({
            maxTokens: 8192,
            contextWindow: 128000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: undefined,
            outputPrice: undefined,
            cacheWritesPrice: undefined,
            cacheReadsPrice: undefined,
            description: "model-with-only-max-tokens via LiteLLM proxy",
        });
        // Should use max_output_tokens when max_tokens is not present
        expect(result["model-with-only-max-output-tokens"]).toEqual({
            maxTokens: 16384,
            contextWindow: 100000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: undefined,
            outputPrice: undefined,
            cacheWritesPrice: undefined,
            cacheReadsPrice: undefined,
            description: "model-with-only-max-output-tokens via LiteLLM proxy",
        });
    });
    describe("preserveReasoning inference", () => {
        it("sets preserveReasoning: true when only the routed model (not the alias) matches a known reasoning model id", async () => {
            const mockResponse = {
                data: {
                    data: [
                        {
                            model_name: "my-deepseek-alias",
                            model_info: {
                                max_tokens: 8192,
                                max_input_tokens: 128000,
                            },
                            litellm_params: {
                                model: "deepseek/deepseek-reasoner",
                            },
                        },
                        {
                            model_name: "my-kimi-alias",
                            model_info: {
                                max_tokens: 8192,
                                max_input_tokens: 128000,
                            },
                            litellm_params: {
                                model: "bedrock/moonshot.kimi-k2-thinking",
                            },
                        },
                    ],
                },
            };
            mockedAxios.get.mockResolvedValue(mockResponse);
            const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
            expect(result["my-deepseek-alias"]).toMatchObject({ preserveReasoning: true });
            expect(result["my-kimi-alias"]).toMatchObject({ preserveReasoning: true });
        });
        it("omits preserveReasoning when the routed model does not match a known reasoning model id", async () => {
            const mockResponse = {
                data: {
                    data: [
                        {
                            model_name: "gpt-4-turbo",
                            model_info: {
                                max_tokens: 8192,
                                max_input_tokens: 128000,
                            },
                            litellm_params: {
                                model: "openai/gpt-4-turbo",
                            },
                        },
                    ],
                },
            };
            mockedAxios.get.mockResolvedValue(mockResponse);
            const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
            expect(result["gpt-4-turbo"]).not.toHaveProperty("preserveReasoning");
        });
        it("matches against the model alias even when the routed model name does not match", async () => {
            const mockResponse = {
                data: {
                    data: [
                        {
                            model_name: "glm-5.3-flash",
                            model_info: {
                                max_tokens: 8192,
                                max_input_tokens: 128000,
                            },
                            litellm_params: {
                                model: "zai/some-custom-deployment",
                            },
                        },
                    ],
                },
            };
            mockedAxios.get.mockResolvedValue(mockResponse);
            const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
            expect(result["glm-5.3-flash"]).toMatchObject({ preserveReasoning: true });
        });
        it("does not match a model id that merely contains a known family as a substring", async () => {
            const mockResponse = {
                data: {
                    data: [
                        {
                            model_name: "glm-5-flash",
                            model_info: {
                                max_tokens: 8192,
                                max_input_tokens: 128000,
                            },
                            litellm_params: {
                                model: "zai/glm-5-flash",
                            },
                        },
                    ],
                },
            };
            mockedAxios.get.mockResolvedValue(mockResponse);
            const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
            expect(result["glm-5-flash"]).not.toHaveProperty("preserveReasoning");
        });
    });
    describe("requiresThoughtSignatures inference", () => {
        it.each([
            ["a Gemini routed model", "team-model", "gemini/gemini-3-pro", true],
            ["a Gemini name on another routed model", "gemini-4-pro", "openai/my-proxy-route", false],
            ["a non-Gemini routed model", "team-claude", "anthropic/claude-sonnet-4", false],
        ])("sets the flag from the routed model for %s", async (_case, modelName, routedModel, flagged) => {
            mockedAxios.get.mockResolvedValue({
                data: {
                    data: [
                        {
                            model_name: modelName,
                            model_info: { max_tokens: 8192, max_input_tokens: 128000 },
                            litellm_params: { model: routedModel },
                        },
                    ],
                },
            });
            const result = await getLiteLLMModels("test-api-key", "http://localhost:4000");
            expect(result[modelName]?.requiresThoughtSignatures).toBe(flagged || undefined);
        });
    });
});
//# sourceMappingURL=litellm.spec.js.map