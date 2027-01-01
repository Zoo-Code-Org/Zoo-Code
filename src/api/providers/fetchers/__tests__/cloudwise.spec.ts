// npx vitest run src/api/providers/fetchers/__tests__/cloudwise.spec.ts

import axios from "axios"

import { CLOUDWISE_BASE_URL } from "@roo-code/types"

import { parseCloudWiseModel, getCloudWiseModels } from "../cloudwise"

vitest.mock("axios")
const mockedAxios = axios as unknown as { get: ReturnType<typeof vi.fn> }

const textModel = {
	id: "glm-5.3",
	name: "glm-5.3",
	description: "Z.ai GLM-5.3",
	context_length: 1048576,
	architecture: { input_modalities: ["text"], output_modalities: ["text"] },
	pricing: { prompt: "0.0000014", completion: "0.0000044", input_cache_read: "0.00000026" },
	top_provider: { max_completion_tokens: 65536 },
}

describe("CloudWise Fetchers", () => {
	beforeEach(() => {
		vitest.clearAllMocks()
	})

	describe("parseCloudWiseModel", () => {
		it("maps pricing, context window and caching", () => {
			expect(parseCloudWiseModel(textModel)).toEqual({
				maxTokens: 65536,
				contextWindow: 1048576,
				supportsImages: false,
				supportsPromptCache: true,
				inputPrice: 1.4,
				outputPrice: 4.4,
				cacheReadsPrice: 0.26,
				cacheWritesPrice: undefined,
				description: "Z.ai GLM-5.3",
			})
		})

		it("reports images when the model accepts image input", () => {
			const info = parseCloudWiseModel({
				...textModel,
				architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
			})
			expect(info.supportsImages).toBe(true)
		})

		it("derives the output budget when top_provider is absent", () => {
			expect(parseCloudWiseModel({ ...textModel, top_provider: null }).maxTokens).toBe(Math.ceil(1048576 * 0.2))
		})

		it("falls back to the default context window when context_length is missing", () => {
			expect(parseCloudWiseModel({ ...textModel, context_length: null }).contextWindow).toBe(1048576)
		})

		it("reports no prompt cache when the catalog publishes no cache-read price", () => {
			const info = parseCloudWiseModel({
				...textModel,
				pricing: { prompt: "0.0000014", completion: "0.0000044" },
			})
			expect(info.supportsPromptCache).toBe(false)
		})
	})

	describe("getCloudWiseModels", () => {
		it("fetches the catalog from the default base URL", async () => {
			mockedAxios.get.mockResolvedValue({ data: { data: [textModel] } })

			const models = await getCloudWiseModels()

			expect(mockedAxios.get).toHaveBeenCalledWith(`${CLOUDWISE_BASE_URL}/models`, { signal: undefined })
			expect(Object.keys(models)).toEqual(["glm-5.3"])
		})

		it("honors a configured base URL", async () => {
			mockedAxios.get.mockResolvedValue({ data: { data: [] } })

			await getCloudWiseModels({ baseUrl: "https://example.test/api/v1" })

			expect(mockedAxios.get).toHaveBeenCalledWith("https://example.test/api/v1/models", {
				signal: undefined,
			})
		})

		it("skips image and video generators", async () => {
			mockedAxios.get.mockResolvedValue({
				data: {
					data: [
						textModel,
						{
							...textModel,
							id: "gpt-image-2",
							architecture: { input_modalities: ["text"], output_modalities: ["image"] },
						},
						{
							...textModel,
							id: "wan3.0-video",
							architecture: { input_modalities: ["text"], output_modalities: ["video"] },
						},
					],
				},
			})

			const models = await getCloudWiseModels()

			expect(Object.keys(models)).toEqual(["glm-5.3"])
		})

		it("skips entries without a context window", async () => {
			mockedAxios.get.mockResolvedValue({
				data: { data: [textModel, { ...textModel, id: "auto", context_length: null }] },
			})

			expect(Object.keys(await getCloudWiseModels())).toEqual(["glm-5.3"])
		})

		it("skips malformed entries instead of failing the whole catalog", async () => {
			mockedAxios.get.mockResolvedValue({ data: { data: [textModel, { id: 42 }] } })

			expect(Object.keys(await getCloudWiseModels())).toEqual(["glm-5.3"])
		})

		it("returns an empty record when the request fails", async () => {
			mockedAxios.get.mockRejectedValue(new Error("network down"))

			await expect(getCloudWiseModels()).resolves.toEqual({})
		})
	})

	describe("cancellation", () => {
		it("forwards the signal and rejects with an AbortError when aborted mid-flight", async () => {
			const controller = new AbortController()
			let seenSignal: AbortSignal | undefined
			let rejectPending: ((error: unknown) => void) | undefined

			mockedAxios.get.mockImplementation((_url: string, config: { signal?: AbortSignal }) => {
				seenSignal = config?.signal
				return new Promise((_resolve, reject) => {
					rejectPending = reject
				})
			})

			const pending = getCloudWiseModels({ signal: controller.signal })

			// The call is still pending: the forwarded signal must already be the
			// caller's, otherwise cancellation can never reach the request.
			expect(seenSignal).toBe(controller.signal)

			const abortError = new Error("This operation was aborted")
			abortError.name = "AbortError"
			controller.abort()
			rejectPending?.(abortError)

			await expect(pending).rejects.toMatchObject({ name: "AbortError" })
		})
	})
})
