import axios from "axios"
import { LMStudioClient, LLMInstanceInfo, LLMInfo } from "@lmstudio/sdk"

import { ModelInfo, lMStudioDefaultModelInfo, providerIdentifiers } from "@roo-code/types"

import {
	forceFullModelDetailsLoad,
	getLMStudioModels,
	hasLoadedFullDetails,
	parseLMStudioModel,
	parseLMStudioRestModels,
} from "../lmstudio"
import type { ApiHandler } from "../../../index"

const mockFlushModels = vi.hoisted(() => vi.fn())

vi.mock("../modelCache", () => ({
	flushModels: mockFlushModels,
	getModels: vi.fn(),
}))

// Mock axios
vi.mock("axios")
const mockedAxios = axios as any

// Mock @lmstudio/sdk
const mockGetModelInfo = vi.fn()
const mockListLoaded = vi.fn()
const mockListDownloadedModels = vi.fn()
const mockLoadModel = vi.fn()
vi.mock("@lmstudio/sdk", () => {
	return {
		LMStudioClient: vi.fn().mockImplementation(function () {
			return {
				llm: {
					listLoaded: mockListLoaded,
					model: mockLoadModel,
				},
				system: {
					listDownloadedModels: mockListDownloadedModels,
				},
			}
		}),
	}
})
const MockedLMStudioClientConstructor = LMStudioClient as any

describe("LMStudio Fetcher", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		MockedLMStudioClientConstructor.mockClear()
		mockListLoaded.mockClear()
		mockGetModelInfo.mockClear()
		mockListDownloadedModels.mockClear()
		mockLoadModel.mockClear()
		mockFlushModels.mockClear()
	})

	describe("forceFullModelDetailsLoad", () => {
		it("loads the selected model before refreshing its server-scoped cache and recording full details", async () => {
			const baseUrl = "https://securehost:4321"
			const modelId = "mistralai/devstral-small-2505"
			await getLMStudioModels("not a valid URL")
			vi.clearAllMocks()
			mockedAxios.get.mockResolvedValueOnce({ data: { status: "ok" } })
			mockLoadModel.mockResolvedValueOnce({})
			mockFlushModels.mockResolvedValueOnce(undefined)

			expect(hasLoadedFullDetails(modelId)).toBe(false)

			const handler = {
				fetchModels: vi.fn(),
				getModelCacheScope: () => ({ urlScoped: true, keyScoped: false, authScoped: false }),
			} as unknown as ApiHandler

			await forceFullModelDetailsLoad(baseUrl, modelId, handler)

			expect(mockedAxios.get).toHaveBeenCalledWith(`${baseUrl}/v1/models`)
			expect(MockedLMStudioClientConstructor).toHaveBeenCalledWith({ baseUrl: "wss://securehost:4321" })
			expect(mockLoadModel).toHaveBeenCalledWith(modelId)
			expect(mockFlushModels).toHaveBeenCalledWith(
				{ provider: providerIdentifiers.lmstudio, baseUrl },
				handler,
				true,
			)
			expect(hasLoadedFullDetails(modelId)).toBe(true)
		})

		it("warns with only the origin when the connection is refused for a URL with credentials and a query", async () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(function () {})
			try {
				const error = new Error("Connection refused")
				;(error as NodeJS.ErrnoException).code = "ECONNREFUSED"
				mockedAxios.get.mockRejectedValueOnce(error)
				const handler = { fetchModels: vi.fn() } as unknown as ApiHandler

				await forceFullModelDetailsLoad(
					"http://user:pass@localhost:1234/path?token=secret",
					"any-model",
					handler,
				)

				expect(warnSpy).toHaveBeenCalledWith("Error connecting to LMStudio at http://localhost:1234")
			} finally {
				warnSpy.mockRestore()
			}
		})
	})

	describe("parseLMStudioModel", () => {
		it("should correctly parse raw LLMInfo to ModelInfo", () => {
			const rawModel: LLMInstanceInfo = {
				type: "llm",
				modelKey: "mistralai/devstral-small-2505",
				format: "safetensors",
				displayName: "Devstral Small 2505",
				path: "mistralai/devstral-small-2505",
				sizeBytes: 13277565112,
				architecture: "mistral",
				identifier: "mistralai/devstral-small-2505",
				instanceReference: "RAP5qbeHVjJgBiGFQ6STCuTJ",
				vision: false,
				trainedForToolUse: false,
				maxContextLength: 131072,
				contextLength: 7161,
			}

			const expectedModelInfo: ModelInfo = {
				...lMStudioDefaultModelInfo,
				description: `${rawModel.displayName} - ${rawModel.path}`,
				contextWindow: rawModel.contextLength,
				supportsPromptCache: true,
				supportsImages: rawModel.vision,
				maxTokens: rawModel.contextLength,
				inputPrice: 0,
				outputPrice: 0,
				cacheWritesPrice: 0,
				cacheReadsPrice: 0,
			}

			const result = parseLMStudioModel(rawModel)
			expect(result).toEqual(expectedModelInfo)
		})
	})

	describe("parseLMStudioRestModels", () => {
		const expectedRestModel = (id: string): ModelInfo => ({
			...lMStudioDefaultModelInfo,
			description: id,
			// A REST listing carries no vision metadata: image support must
			// not be assumed for an id-only entry.
			supportsImages: false,
		})

		it("keeps valid ids, rejects malformed entries, and dedupes repeated ids", () => {
			const result = parseLMStudioRestModels({
				data: {
					data: [null, {}, { id: 123 }, { id: "" }, { id: "m1" }, { id: "m1" }, { id: "m2" }],
				},
			})

			expect(result).toStrictEqual({
				m1: expectedRestModel("m1"),
				m2: expectedRestModel("m2"),
			})
		})

		it("rejects a non-array data field instead of building a catalog", () => {
			expect(parseLMStudioRestModels({ data: { data: "m1,m2" } })).toStrictEqual({})
			expect(parseLMStudioRestModels({ data: {} })).toStrictEqual({})
			expect(parseLMStudioRestModels({})).toStrictEqual({})
		})
	})

	describe("getLMStudioModels", () => {
		const baseUrl = "http://localhost:1234"
		const lmsUrl = "ws://localhost:1234"

		const mockRawModel: LLMInstanceInfo = {
			architecture: "test-arch",
			identifier: "mistralai/devstral-small-2505",
			instanceReference: "RAP5qbeHVjJgBiGFQ6STCuTJ",
			modelKey: "test-model-key-1",
			path: "/path/to/test-model-1",
			type: "llm",
			displayName: "Test Model One",
			maxContextLength: 2048,
			contextLength: 7161,
			paramsString: "1B params, 2k context",
			vision: true,
			format: "gguf",
			sizeBytes: 1000000000,
			trainedForToolUse: false, // Added
		}

		it("should fetch downloaded models using system.listDownloadedModels", async () => {
			const mockLLMInfo: LLMInfo = {
				type: "llm" as const,
				modelKey: "mistralai/devstral-small-2505",
				format: "safetensors",
				displayName: "Devstral Small 2505",
				path: "mistralai/devstral-small-2505",
				sizeBytes: 13277565112,
				architecture: "mistral",
				vision: false,
				trainedForToolUse: false,
				maxContextLength: 131072,
			}

			mockedAxios.get.mockResolvedValueOnce({ data: { status: "ok" } })
			mockListDownloadedModels.mockResolvedValueOnce([mockLLMInfo])

			const result = await getLMStudioModels(baseUrl)

			expect(mockedAxios.get).toHaveBeenCalledTimes(1)
			expect(mockedAxios.get).toHaveBeenCalledWith(`${baseUrl}/v1/models`, { signal: undefined })
			expect(MockedLMStudioClientConstructor).toHaveBeenCalledTimes(1)
			expect(MockedLMStudioClientConstructor).toHaveBeenCalledWith({ baseUrl: lmsUrl })
			expect(mockListDownloadedModels).toHaveBeenCalledTimes(1)
			expect(mockListDownloadedModels).toHaveBeenCalledWith("llm")
			expect(mockListLoaded).toHaveBeenCalled() // we now call it to get context data

			const expectedParsedModel = parseLMStudioModel(mockLLMInfo)
			expect(result).toEqual({ [mockLLMInfo.path]: expectedParsedModel })
		})

		it("should fall back to listLoaded when listDownloadedModels fails", async () => {
			mockedAxios.get.mockResolvedValueOnce({ data: { status: "ok" } })
			mockListDownloadedModels.mockRejectedValueOnce(new Error("Method not available"))
			mockListLoaded.mockResolvedValueOnce([{ getModelInfo: mockGetModelInfo }])
			mockGetModelInfo.mockResolvedValueOnce(mockRawModel)

			const result = await getLMStudioModels(baseUrl)

			expect(mockedAxios.get).toHaveBeenCalledTimes(1)
			expect(mockedAxios.get).toHaveBeenCalledWith(`${baseUrl}/v1/models`, { signal: undefined })
			expect(MockedLMStudioClientConstructor).toHaveBeenCalledTimes(1)
			expect(MockedLMStudioClientConstructor).toHaveBeenCalledWith({ baseUrl: lmsUrl })
			expect(mockListDownloadedModels).toHaveBeenCalledTimes(1)
			expect(mockListLoaded).toHaveBeenCalledTimes(1)

			const expectedParsedModel = parseLMStudioModel(mockRawModel)
			expect(result).toEqual({ [mockRawModel.modelKey]: expectedParsedModel })
		})

		it("should deduplicate models when both downloaded and loaded", async () => {
			const mockDownloadedModel: LLMInfo = {
				type: "llm" as const,
				modelKey: "mistralai/devstral-small-2505",
				format: "safetensors",
				displayName: "Devstral Small 2505",
				path: "mistralai/devstral-small-2505",
				sizeBytes: 13277565112,
				architecture: "mistral",
				vision: false,
				trainedForToolUse: false,
				maxContextLength: 131072,
			}

			const mockLoadedModel: LLMInstanceInfo = {
				type: "llm",
				modelKey: "devstral-small-2505", // Different key but should match case-insensitively
				format: "safetensors",
				displayName: "Devstral Small 2505",
				path: "mistralai/devstral-small-2505",
				sizeBytes: 13277565112,
				architecture: "mistral",
				identifier: "mistralai/devstral-small-2505",
				instanceReference: "RAP5qbeHVjJgBiGFQ6STCuTJ",
				vision: false,
				trainedForToolUse: false,
				maxContextLength: 131072,
				contextLength: 7161, // Runtime context info
			}

			mockedAxios.get.mockResolvedValueOnce({ data: { status: "ok" } })
			mockListDownloadedModels.mockResolvedValueOnce([mockDownloadedModel])
			mockListLoaded.mockResolvedValueOnce([{ getModelInfo: vi.fn().mockResolvedValueOnce(mockLoadedModel) }])

			const result = await getLMStudioModels(baseUrl)

			// Should only have one model, with the loaded model replacing the downloaded one
			expect(Object.keys(result)).toHaveLength(1)

			// The loaded model's key should be used, with loaded model's data
			const expectedParsedModel = parseLMStudioModel(mockLoadedModel)
			expect(result[mockLoadedModel.modelKey]).toEqual(expectedParsedModel)

			// The downloaded model should have been removed
			expect(result[mockDownloadedModel.path]).toBeUndefined()
		})

		it("should handle deduplication with path-based matching", async () => {
			const mockDownloadedModel: LLMInfo = {
				type: "llm" as const,
				modelKey: "Meta/Llama-3.1/8B-Instruct",
				format: "gguf",
				displayName: "Llama 3.1 8B Instruct",
				path: "Meta/Llama-3.1/8B-Instruct",
				sizeBytes: 8000000000,
				architecture: "llama",
				vision: false,
				trainedForToolUse: false,
				maxContextLength: 8192,
			}

			const mockLoadedModel: LLMInstanceInfo = {
				type: "llm",
				modelKey: "Llama-3.1", // Should match the path segment
				format: "gguf",
				displayName: "Llama 3.1",
				path: "Meta/Llama-3.1/8B-Instruct",
				sizeBytes: 8000000000,
				architecture: "llama",
				identifier: "Meta/Llama-3.1/8B-Instruct",
				instanceReference: "ABC123",
				vision: false,
				trainedForToolUse: false,
				maxContextLength: 8192,
				contextLength: 4096,
			}

			mockedAxios.get.mockResolvedValueOnce({ data: { status: "ok" } })
			mockListDownloadedModels.mockResolvedValueOnce([mockDownloadedModel])
			mockListLoaded.mockResolvedValueOnce([{ getModelInfo: vi.fn().mockResolvedValueOnce(mockLoadedModel) }])

			const result = await getLMStudioModels(baseUrl)

			expect(Object.keys(result)).toHaveLength(1)
			expect(result[mockLoadedModel.modelKey]).toBeDefined()
			expect(result[mockDownloadedModel.path]).toBeUndefined()
		})

		it("should not deduplicate models with similar but distinct names", async () => {
			const mockDownloadedModels: LLMInfo[] = [
				{
					type: "llm" as const,
					modelKey: "mistral-7b",
					format: "gguf",
					displayName: "Mistral 7B",
					path: "mistralai/mistral-7b-instruct",
					sizeBytes: 7000000000,
					architecture: "mistral",
					vision: false,
					trainedForToolUse: false,
					maxContextLength: 4096,
				},
				{
					type: "llm" as const,
					modelKey: "codellama",
					format: "gguf",
					displayName: "Code Llama",
					path: "meta/codellama/7b",
					sizeBytes: 7000000000,
					architecture: "llama",
					vision: false,
					trainedForToolUse: false,
					maxContextLength: 4096,
				},
			]

			const mockLoadedModel: LLMInstanceInfo = {
				type: "llm",
				modelKey: "llama", // Should not match "codellama" or "mistral-7b"
				format: "gguf",
				displayName: "Llama",
				path: "meta/llama/7b",
				sizeBytes: 7000000000,
				architecture: "llama",
				identifier: "meta/llama/7b",
				instanceReference: "XYZ789",
				vision: false,
				trainedForToolUse: false,
				maxContextLength: 4096,
				contextLength: 2048,
			}

			mockedAxios.get.mockResolvedValueOnce({ data: { status: "ok" } })
			mockListDownloadedModels.mockResolvedValueOnce(mockDownloadedModels)
			mockListLoaded.mockResolvedValueOnce([{ getModelInfo: vi.fn().mockResolvedValueOnce(mockLoadedModel) }])

			const result = await getLMStudioModels(baseUrl)

			// Should have 3 models: mistral-7b (not deduped), codellama (not deduped), and llama (loaded)
			expect(Object.keys(result)).toHaveLength(3)
			expect(result["mistralai/mistral-7b-instruct"]).toBeDefined() // Should NOT be removed
			expect(result["meta/codellama/7b"]).toBeDefined() // Should NOT be removed (codellama != llama)
			expect(result[mockLoadedModel.modelKey]).toBeDefined()
		})

		it("should handle multiple loaded models with various duplicate scenarios", async () => {
			const mockDownloadedModels: LLMInfo[] = [
				{
					type: "llm" as const,
					modelKey: "mistral-7b",
					format: "gguf",
					displayName: "Mistral 7B",
					path: "mistralai/mistral-7b/instruct",
					sizeBytes: 7000000000,
					architecture: "mistral",
					vision: false,
					trainedForToolUse: false,
					maxContextLength: 8192,
				},
				{
					type: "llm" as const,
					modelKey: "llama-3.1",
					format: "gguf",
					displayName: "Llama 3.1",
					path: "meta/llama-3.1/8b",
					sizeBytes: 8000000000,
					architecture: "llama",
					vision: false,
					trainedForToolUse: false,
					maxContextLength: 8192,
				},
			]

			const mockLoadedModels: LLMInstanceInfo[] = [
				{
					type: "llm",
					modelKey: "mistral-7b", // Exact match with path segment
					format: "gguf",
					displayName: "Mistral 7B",
					path: "mistralai/mistral-7b/instruct",
					sizeBytes: 7000000000,
					architecture: "mistral",
					identifier: "mistralai/mistral-7b/instruct",
					instanceReference: "REF1",
					vision: false,
					trainedForToolUse: false,
					maxContextLength: 8192,
					contextLength: 4096,
				},
				{
					type: "llm",
					modelKey: "gpt-4", // No match, new model
					format: "gguf",
					displayName: "GPT-4",
					path: "openai/gpt-4",
					sizeBytes: 10000000000,
					architecture: "gpt",
					identifier: "openai/gpt-4",
					instanceReference: "REF2",
					vision: true,
					trainedForToolUse: true,
					maxContextLength: 32768,
					contextLength: 16384,
				},
			]

			mockedAxios.get.mockResolvedValueOnce({ data: { status: "ok" } })
			mockListDownloadedModels.mockResolvedValueOnce(mockDownloadedModels)
			mockListLoaded.mockResolvedValueOnce(
				mockLoadedModels.map((model) => ({ getModelInfo: vi.fn().mockResolvedValueOnce(model) })),
			)

			const result = await getLMStudioModels(baseUrl)

			// Should have 3 models: llama-3.1 (downloaded), mistral-7b (loaded, replaced), gpt-4 (loaded, new)
			expect(Object.keys(result)).toHaveLength(3)
			expect(result["meta/llama-3.1/8b"]).toBeDefined() // Downloaded, not replaced
			expect(result["mistralai/mistral-7b/instruct"]).toBeUndefined() // Downloaded, replaced
			expect(result["mistral-7b"]).toBeDefined() // Loaded, replaced downloaded
			expect(result["gpt-4"]).toBeDefined() // Loaded, new
		})

		it("should use default baseUrl if an empty string is provided", async () => {
			const defaultBaseUrl = "http://localhost:1234"
			const defaultLmsUrl = "ws://localhost:1234"
			mockedAxios.get.mockResolvedValueOnce({ data: {} })
			mockListLoaded.mockResolvedValueOnce([])

			await getLMStudioModels("")

			expect(mockedAxios.get).toHaveBeenCalledWith(`${defaultBaseUrl}/v1/models`, { signal: undefined })
			expect(MockedLMStudioClientConstructor).toHaveBeenCalledWith({ baseUrl: defaultLmsUrl })
		})

		it("should transform https baseUrl to wss for LMStudioClient", async () => {
			const httpsBaseUrl = "https://securehost:4321"
			const wssLmsUrl = "wss://securehost:4321"
			mockedAxios.get.mockResolvedValueOnce({ data: {} })
			mockListLoaded.mockResolvedValueOnce([])

			await getLMStudioModels(httpsBaseUrl)

			expect(mockedAxios.get).toHaveBeenCalledWith(`${httpsBaseUrl}/v1/models`, { signal: undefined })
			expect(MockedLMStudioClientConstructor).toHaveBeenCalledWith({ baseUrl: wssLmsUrl })
		})

		it("should return an empty object if lmsUrl is unparsable", async () => {
			const unparsableBaseUrl = "http://localhost:invalid:port" // Leads to ws://localhost:invalid:port

			const result = await getLMStudioModels(unparsableBaseUrl)

			expect(result).toEqual({})
			expect(mockedAxios.get).not.toHaveBeenCalled()
			expect(MockedLMStudioClientConstructor).not.toHaveBeenCalled()
		})

		it("should return an empty object and log error if axios.get fails with a generic error", async () => {
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(function () {})
			const networkError = new Error("Network connection failed")
			mockedAxios.get.mockRejectedValueOnce(networkError)

			const result = await getLMStudioModels(baseUrl)

			expect(mockedAxios.get).toHaveBeenCalledTimes(1)
			expect(mockedAxios.get).toHaveBeenCalledWith(`${baseUrl}/v1/models`, { signal: undefined })
			expect(MockedLMStudioClientConstructor).not.toHaveBeenCalled()
			expect(mockListLoaded).not.toHaveBeenCalled()
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				`Error fetching LMStudio models: ${JSON.stringify(networkError, Object.getOwnPropertyNames(networkError), 2)}`,
			)
			expect(result).toEqual({})
			consoleErrorSpy.mockRestore()
		})

		it("should return an empty object and log info if axios.get fails with ECONNREFUSED", async () => {
			const consoleInfoSpy = vi.spyOn(console, "warn").mockImplementation(function () {})
			const econnrefusedError = new Error("Connection refused")
			;(econnrefusedError as any).code = "ECONNREFUSED"
			mockedAxios.get.mockRejectedValueOnce(econnrefusedError)

			const result = await getLMStudioModels(baseUrl)

			expect(mockedAxios.get).toHaveBeenCalledTimes(1)
			expect(mockedAxios.get).toHaveBeenCalledWith(`${baseUrl}/v1/models`, { signal: undefined })
			expect(MockedLMStudioClientConstructor).not.toHaveBeenCalled()
			expect(mockListLoaded).not.toHaveBeenCalled()
			expect(consoleInfoSpy).toHaveBeenCalledWith(`Error connecting to LMStudio at ${baseUrl}`)
			expect(result).toEqual({})
			consoleInfoSpy.mockRestore()
		})

		it("should log only the origin of a base URL that holds credentials and a query", async () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(function () {})
			const error = new Error("Connection refused")
			;(error as NodeJS.ErrnoException).code = "ECONNREFUSED"
			mockedAxios.get.mockRejectedValueOnce(error)

			await getLMStudioModels("http://user:pass@localhost:1234/path?token=secret")

			expect(warnSpy).toHaveBeenCalledWith("Error connecting to LMStudio at http://localhost:1234")
			warnSpy.mockRestore()
		})

		it("keeps an empty catalog and warns when both SDK listings fail", async () => {
			const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(function () {})
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(function () {})
			const listError = new Error("LMStudio SDK internal error")

			mockedAxios.get.mockResolvedValueOnce({ data: {} })
			mockListDownloadedModels.mockRejectedValueOnce(new Error("Method not available"))
			mockListLoaded.mockRejectedValueOnce(listError)

			const result = await getLMStudioModels(baseUrl)

			expect(mockedAxios.get).toHaveBeenCalledTimes(1)
			expect(MockedLMStudioClientConstructor).toHaveBeenCalledTimes(1)
			expect(MockedLMStudioClientConstructor).toHaveBeenCalledWith({ baseUrl: lmsUrl })
			expect(mockListLoaded).toHaveBeenCalledTimes(1)
			expect(consoleWarnSpy).toHaveBeenCalledTimes(2)
			expect(consoleErrorSpy).not.toHaveBeenCalled()
			expect(result).toEqual({})
			consoleWarnSpy.mockRestore()
			consoleErrorSpy.mockRestore()
		})

		it("keeps downloaded models when listing loaded models fails", async () => {
			const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(function () {})
			const mockLLMInfo: LLMInfo = {
				type: "llm" as const,
				modelKey: "mistralai/devstral-small-2505",
				format: "safetensors",
				displayName: "Devstral Small 2505",
				path: "mistralai/devstral-small-2505",
				sizeBytes: 13277565112,
				architecture: "mistral",
				vision: false,
				trainedForToolUse: false,
				maxContextLength: 131072,
			}

			mockedAxios.get.mockResolvedValueOnce({ data: {} })
			mockListDownloadedModels.mockResolvedValueOnce([mockLLMInfo])
			mockListLoaded.mockRejectedValueOnce(new Error("channel closed"))

			const result = await getLMStudioModels(baseUrl)

			const expectedParsedModel = parseLMStudioModel(mockLLMInfo)
			expect(result).toEqual({ [mockLLMInfo.path]: expectedParsedModel })
			consoleWarnSpy.mockRestore()
		})

		it("falls back to the OpenAI-compatible catalog when the SDK channel yields nothing", async () => {
			const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(function () {})
			const fallbackModel = { ...lMStudioDefaultModelInfo, description: "m1", supportsImages: false }

			mockedAxios.get.mockResolvedValueOnce({ data: { data: [{ id: "m1" }] } })
			mockListDownloadedModels.mockRejectedValueOnce(new Error("ws unavailable"))
			mockListLoaded.mockRejectedValueOnce(new Error("ws unavailable"))

			const result = await getLMStudioModels(baseUrl)

			expect(result).toEqual({ m1: fallbackModel })
			consoleWarnSpy.mockRestore()
		})

		it("does not replace the SDK catalog with the OpenAI-compatible one", async () => {
			const mockLLMInfo: LLMInfo = {
				type: "llm" as const,
				modelKey: "mistralai/devstral-small-2505",
				format: "safetensors",
				displayName: "Devstral Small 2505",
				path: "mistralai/devstral-small-2505",
				sizeBytes: 13277565112,
				architecture: "mistral",
				vision: false,
				trainedForToolUse: false,
				maxContextLength: 131072,
			}

			mockedAxios.get.mockResolvedValueOnce({ data: { data: [{ id: "m1" }] } })
			mockListDownloadedModels.mockResolvedValueOnce([mockLLMInfo])
			mockListLoaded.mockResolvedValueOnce([])

			const result = await getLMStudioModels(baseUrl)

			expect(Object.keys(result)).toEqual(["mistralai/devstral-small-2505"])
		})

		// Property table for the LmStudioCatalogReply spec invariants: the
		// reply catalog is a function of the probe answer and the SDK listing
		// outcomes. A failed loaded listing must not lose downloaded models,
		// and an empty SDK catalog must fall back to the probe catalog.
		const makeTableDownloaded = (): LLMInfo =>
			({
				type: "llm" as const,
				modelKey: "d1",
				format: "safetensors",
				displayName: "Downloaded One",
				path: "d1",
				sizeBytes: 1000,
				architecture: "test",
				vision: false,
				trainedForToolUse: false,
				maxContextLength: 4096,
			}) satisfies LLMInfo

		const makeTableLoaded = (): LLMInstanceInfo =>
			({
				architecture: "test-arch",
				identifier: "d1",
				instanceReference: "ref-1",
				modelKey: "d1",
				path: "d1",
				type: "llm",
				displayName: "Loaded One",
				maxContextLength: 4096,
				contextLength: 4096,
				paramsString: "1B params",
				vision: false,
				format: "gguf",
				sizeBytes: 1000,
				trainedForToolUse: false,
			}) satisfies LLMInstanceInfo

		it.each([
			{
				name: "downloaded and loaded succeed with the probe listing ids",
				probe: "ids",
				sdkUp: true,
				downloaded: "ids",
				loaded: "ok",
				expected: ["d1"],
			},
			{
				name: "a failed loaded listing keeps the downloaded catalog",
				probe: "ids",
				sdkUp: true,
				downloaded: "ids",
				loaded: "fail",
				expected: ["d1"],
			},
			{
				name: "a loaded model fills an empty downloaded listing",
				probe: "ids",
				sdkUp: true,
				downloaded: "empty",
				loaded: "ok",
				expected: ["d1"],
			},
			{
				name: "a successful empty loaded listing still falls back to the probe ids",
				probe: "ids",
				sdkUp: true,
				downloaded: "empty",
				loaded: "empty",
				expected: ["m1"],
			},
			{
				name: "an empty SDK catalog falls back to the probe ids",
				probe: "ids",
				sdkUp: true,
				downloaded: "empty",
				loaded: "fail",
				expected: ["m1"],
			},
			{
				name: "failed SDK listings fall back to the probe ids",
				probe: "ids",
				sdkUp: true,
				downloaded: "fail",
				loaded: "fail",
				expected: ["m1"],
			},
			{
				name: "downloaded models survive without probe ids",
				probe: "empty",
				sdkUp: true,
				downloaded: "ids",
				loaded: "ok",
				expected: ["d1"],
			},
			{
				name: "nothing anywhere yields an empty catalog",
				probe: "empty",
				sdkUp: true,
				downloaded: "empty",
				loaded: "fail",
				expected: [],
			},
			{
				name: "a dead SDK channel still serves the probe ids",
				probe: "ids",
				sdkUp: false,
				downloaded: "fail",
				loaded: "fail",
				expected: ["m1"],
			},
			{
				name: "an unreachable server yields an empty catalog",
				probe: "fail",
				sdkUp: true,
				downloaded: "fail",
				loaded: "fail",
				expected: [],
			},
		])("catalog reply: $name", async ({ probe, sdkUp, downloaded, loaded, expected }) => {
			if (probe === "ids") {
				mockedAxios.get.mockResolvedValueOnce({ data: { data: [{ id: "m1" }] } })
			} else if (probe === "empty") {
				mockedAxios.get.mockResolvedValueOnce({ data: {} })
			} else {
				mockedAxios.get.mockRejectedValueOnce(new Error("Connection refused"))
			}

			if (probe !== "fail") {
				if (!sdkUp || downloaded === "fail") {
					mockListDownloadedModels.mockRejectedValueOnce(new Error("ws unavailable"))
				} else if (downloaded === "ids") {
					mockListDownloadedModels.mockResolvedValueOnce([makeTableDownloaded()])
				} else {
					mockListDownloadedModels.mockResolvedValueOnce([])
				}

				if (!sdkUp || loaded === "fail") {
					mockListLoaded.mockRejectedValueOnce(new Error("ws unavailable"))
				} else if (loaded === "empty") {
					mockListLoaded.mockResolvedValueOnce([])
				} else {
					mockGetModelInfo.mockResolvedValueOnce(makeTableLoaded())
					mockListLoaded.mockResolvedValueOnce([{ getModelInfo: mockGetModelInfo }])
				}
			}

			const result = await getLMStudioModels(baseUrl)

			expect(Object.keys(result).sort()).toEqual(expected)
		})

		it("should pass the caller's abort signal to the connection probe", async () => {
			const controller = new AbortController()
			mockedAxios.get.mockResolvedValueOnce({ data: { status: "ok" } })
			mockListDownloadedModels.mockResolvedValueOnce([])
			mockListLoaded.mockResolvedValueOnce([])

			await getLMStudioModels(baseUrl, { signal: controller.signal })

			expect(mockedAxios.get).toHaveBeenCalledWith(`${baseUrl}/v1/models`, { signal: controller.signal })
		})

		it("should reject with an AbortError when the signal aborts the probe, without calling the SDK", async () => {
			const controller = new AbortController()
			mockedAxios.get.mockImplementation((_url: string, config?: { signal?: AbortSignal }) => {
				// Mirror the HTTP client: a request rejects when its signal fires,
				// including when the signal was already aborted when the request started.
				return new Promise<never>((_resolve, reject) => {
					if (config?.signal?.aborted) {
						reject(new Error("canceled"))
						return
					}
					config?.signal?.addEventListener?.("abort", () => reject(new Error("canceled")), { once: true })
				})
			})

			const fetchPromise = getLMStudioModels(baseUrl, { signal: controller.signal })
			controller.abort()

			await expect(fetchPromise).rejects.toMatchObject({ name: "AbortError" })
			expect(MockedLMStudioClientConstructor).not.toHaveBeenCalled()
			expect(mockListDownloadedModels).not.toHaveBeenCalled()
			expect(mockListLoaded).not.toHaveBeenCalled()
		})
	})
})
