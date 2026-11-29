import type { MockedClass, MockedFunction } from "vitest"
import { OpenAI } from "openai"
import { OpenAICompatibleEmbedder } from "../openai-compatible"
import { MAX_BATCH_TOKENS, MAX_ITEM_TOKENS } from "../../constants"
import { clearAllMocks, restoreGlobals } from "../../../../test-utils/reset"

// Mock the OpenAI SDK
vitest.mock("openai")

// Mock global fetch
global.fetch = vitest.fn()

// Mock TelemetryService
vitest.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureEvent: vitest.fn(),
		},
	},
}))

// Mock i18n
vitest.mock("../../../../i18n", () => ({
	t: (key: string, params?: Record<string, unknown>) => {
		const translations: Record<string, string> = {
			"embeddings:authenticationFailed":
				"Failed to create embeddings: Authentication failed. Please check your API key.",
			"embeddings:failedWithStatus": `Failed to create embeddings: HTTP ${params?.statusCode} - ${params?.errorMessage}`,
			"embeddings:failedWithError": `Failed to create embeddings: ${params?.errorMessage}`,
			"embeddings:failedMaxAttempts": `Failed to create embeddings`,
			"embeddings:textExceedsTokenLimit": `Text at index ${params?.index} exceeds maximum token limit (${params?.itemTokens} > ${params?.maxTokens}). Skipping.`,
			"embeddings:rateLimitRetry": `Rate limit hit, retrying in ${params?.delayMs}ms (attempt ${params?.attempt}/${params?.maxRetries})`,
			"embeddings:unknownError": "Unknown error",
			"common:errors.api.invalidKeyInvalidChars":
				"API key contains invalid characters. Please check your API key for special characters.",
		}
		return translations[key] || key
	},
}))

// Mock i18n/setup module used by the error handler
vitest.mock("../../../../i18n/setup", () => ({
	default: {
		t: (key: string) => {
			const translations: Record<string, string> = {
				"common:errors.api.invalidKeyInvalidChars":
					"API key contains invalid characters. Please check your API key for special characters.",
			}
			return translations[key] || key
		},
	},
}))

const MockedOpenAI = OpenAI as MockedClass<typeof OpenAI>

describe("OpenAICompatibleEmbedder", () => {
	let embedder: OpenAICompatibleEmbedder
	let mockOpenAIInstance: { embeddings: { create: typeof mockEmbeddingsCreate } }
	let mockEmbeddingsCreate: ReturnType<typeof vi.fn<(...arguments_: unknown[]) => Promise<unknown>>>

	const testBaseUrl = "https://api.example.com/v1"
	const testApiKey = "test-api-key"
	const testModelId = "text-embedding-3-small"

	beforeEach(() => {
		clearAllMocks()
		vitest.spyOn(console, "warn").mockImplementation(function () {})
		vitest.spyOn(console, "error").mockImplementation(function () {})

		// Setup mock OpenAI instance
		mockEmbeddingsCreate = vitest.fn()
		mockOpenAIInstance = {
			embeddings: {
				create: mockEmbeddingsCreate,
			},
		}

		MockedOpenAI.mockImplementation(function () {
			// The embedder only uses embeddings.create on this client double.
			return mockOpenAIInstance as unknown as OpenAI
		})
	})

	afterEach(() => {
		vi.useRealTimers()
		restoreGlobals()
	})

	describe("constructor", () => {
		it("should create embedder with valid configuration", () => {
			embedder = new OpenAICompatibleEmbedder(testBaseUrl, testApiKey, testModelId)

			expect(MockedOpenAI).toHaveBeenCalledWith({
				baseURL: testBaseUrl,
				apiKey: testApiKey,
				maxRetries: 0,
			})
			expect(embedder).toBeDefined()
		})

		it("should use default model when modelId is not provided", () => {
			embedder = new OpenAICompatibleEmbedder(testBaseUrl, testApiKey)

			expect(MockedOpenAI).toHaveBeenCalledWith({
				baseURL: testBaseUrl,
				apiKey: testApiKey,
				maxRetries: 0,
			})
			expect(embedder).toBeDefined()
		})

		it("should throw error when baseUrl is missing", () => {
			expect(() => new OpenAICompatibleEmbedder("", testApiKey, testModelId)).toThrow(
				"embeddings:validation.baseUrlRequired",
			)
		})

		it("should throw error when apiKey is missing", () => {
			expect(() => new OpenAICompatibleEmbedder(testBaseUrl, "", testModelId)).toThrow(
				"embeddings:validation.apiKeyRequired",
			)
		})

		it("should throw error when both baseUrl and apiKey are missing", () => {
			expect(() => new OpenAICompatibleEmbedder("", "", testModelId)).toThrow(
				"embeddings:validation.baseUrlRequired",
			)
		})

		it("should handle API key with invalid characters (ByteString conversion error)", () => {
			// API key with special characters that cause ByteString conversion error
			const invalidApiKey = "sk-test•invalid" // Contains bullet character (U+2022)

			// Mock the OpenAI constructor to throw ByteString error
			MockedOpenAI.mockImplementationOnce(() => {
				throw new Error(
					"Cannot convert argument to a ByteString because the character at index 7 has a value of 8226 which is greater than 255.",
				)
			})

			expect(() => new OpenAICompatibleEmbedder(testBaseUrl, invalidApiKey, testModelId)).toThrow(
				"API key contains invalid characters",
			)
		})
	})

	describe("embedderInfo", () => {
		beforeEach(() => {
			embedder = new OpenAICompatibleEmbedder(testBaseUrl, testApiKey, testModelId)
		})

		it("should return correct embedder info", () => {
			const info = embedder.embedderInfo

			expect(info).toEqual({
				name: "openai-compatible",
			})
		})
	})

	describe("createEmbeddings", () => {
		beforeEach(() => {
			embedder = new OpenAICompatibleEmbedder(testBaseUrl, testApiKey, testModelId)
		})

		it("should create embeddings for single text", async () => {
			const testTexts = ["Hello world"]
			const mockResponse = {
				data: [{ embedding: [0.1, 0.2, 0.3] }],
				usage: { prompt_tokens: 10, total_tokens: 15 },
			}
			mockEmbeddingsCreate.mockResolvedValue(mockResponse)

			const result = await embedder.createEmbeddings(testTexts)

			expect(mockEmbeddingsCreate).toHaveBeenCalledWith({
				input: testTexts,
				model: testModelId,
				encoding_format: "base64",
			})
			expect(result).toEqual({
				embeddings: [[0.1, 0.2, 0.3]],
				usage: { promptTokens: 10, totalTokens: 15 },
			})
		})

		it("should create embeddings for multiple texts", async () => {
			const testTexts = ["Hello world", "Goodbye world"]
			const mockResponse = {
				data: [{ embedding: [0.1, 0.2, 0.3] }, { embedding: [0.4, 0.5, 0.6] }],
				usage: { prompt_tokens: 20, total_tokens: 30 },
			}
			mockEmbeddingsCreate.mockResolvedValue(mockResponse)

			const result = await embedder.createEmbeddings(testTexts)

			expect(mockEmbeddingsCreate).toHaveBeenCalledWith({
				input: testTexts,
				model: testModelId,
				encoding_format: "base64",
			})
			expect(result).toEqual({
				embeddings: [
					[0.1, 0.2, 0.3],
					[0.4, 0.5, 0.6],
				],
				usage: { promptTokens: 20, totalTokens: 30 },
			})
		})

		it("should use custom model when provided", async () => {
			const testTexts = ["Hello world"]
			const customModel = "custom-embedding-model"
			const mockResponse = {
				data: [{ embedding: [0.1, 0.2, 0.3] }],
				usage: { prompt_tokens: 10, total_tokens: 15 },
			}
			mockEmbeddingsCreate.mockResolvedValue(mockResponse)

			await embedder.createEmbeddings(testTexts, customModel)

			expect(mockEmbeddingsCreate).toHaveBeenCalledWith({
				input: testTexts,
				model: customModel,
				encoding_format: "base64",
			})
		})

		it("should handle missing usage data gracefully", async () => {
			const testTexts = ["Hello world"]
			const mockResponse = {
				data: [{ embedding: [0.1, 0.2, 0.3] }],
				usage: undefined,
			}
			mockEmbeddingsCreate.mockResolvedValue(mockResponse)

			const result = await embedder.createEmbeddings(testTexts)

			expect(result).toEqual({
				embeddings: [[0.1, 0.2, 0.3]],
				usage: { promptTokens: 0, totalTokens: 0 },
			})
		})

		/**
		 * Test base64 conversion logic
		 */
		describe("base64 conversion", () => {
			it("should convert base64 encoded embeddings to float arrays", async () => {
				const testTexts = ["Hello world"]

				// Create a Float32Array with test values that can be exactly represented in Float32
				const testEmbedding = new Float32Array([0.25, 0.5, 0.75, 1.0])

				// Convert to base64 string (simulating what OpenAI API returns)
				const buffer = Buffer.from(testEmbedding.buffer)
				const base64String = buffer.toString("base64")

				const mockResponse = {
					data: [{ embedding: base64String }], // Base64 string instead of array
					usage: { prompt_tokens: 10, total_tokens: 15 },
				}
				mockEmbeddingsCreate.mockResolvedValue(mockResponse)

				const result = await embedder.createEmbeddings(testTexts)

				expect(mockEmbeddingsCreate).toHaveBeenCalledWith({
					input: testTexts,
					model: testModelId,
					encoding_format: "base64",
				})

				// Verify the base64 string was converted back to the original float array
				expect(result).toEqual({
					embeddings: [[0.25, 0.5, 0.75, 1.0]],
					usage: { promptTokens: 10, totalTokens: 15 },
				})
			})

			it("should handle multiple base64 encoded embeddings", async () => {
				const testTexts = ["Hello world", "Goodbye world"]

				// Create test embeddings with values that can be exactly represented in Float32
				const embedding1 = new Float32Array([0.25, 0.5, 0.75])
				const embedding2 = new Float32Array([1.0, 1.25, 1.5])

				// Convert to base64 strings
				const base64String1 = Buffer.from(embedding1.buffer).toString("base64")
				const base64String2 = Buffer.from(embedding2.buffer).toString("base64")

				const mockResponse = {
					data: [{ embedding: base64String1 }, { embedding: base64String2 }],
					usage: { prompt_tokens: 20, total_tokens: 30 },
				}
				mockEmbeddingsCreate.mockResolvedValue(mockResponse)

				const result = await embedder.createEmbeddings(testTexts)

				expect(result).toEqual({
					embeddings: [
						[0.25, 0.5, 0.75],
						[1.0, 1.25, 1.5],
					],
					usage: { promptTokens: 20, totalTokens: 30 },
				})
			})

			it("should handle mixed base64 and array embeddings", async () => {
				const testTexts = ["Hello world", "Goodbye world"]

				// Create one base64 embedding and one regular array (edge case)
				const embedding1 = new Float32Array([0.25, 0.5, 0.75])
				const base64String1 = Buffer.from(embedding1.buffer).toString("base64")

				const mockResponse = {
					data: [
						{ embedding: base64String1 }, // Base64 string
						{ embedding: [1.0, 1.25, 1.5] }, // Regular array
					],
					usage: { prompt_tokens: 20, total_tokens: 30 },
				}
				mockEmbeddingsCreate.mockResolvedValue(mockResponse)

				const result = await embedder.createEmbeddings(testTexts)

				expect(result).toEqual({
					embeddings: [
						[0.25, 0.5, 0.75],
						[1.0, 1.25, 1.5],
					],
					usage: { promptTokens: 20, totalTokens: 30 },
				})
			})
		})

		/**
		 * Test batching logic when texts exceed token limits
		 */
		describe("batching logic", () => {
			it("should process texts in batches", async () => {
				// Use normal sized texts that won't be skipped
				const testTexts = ["text1", "text2", "text3"]

				mockEmbeddingsCreate.mockResolvedValue({
					data: [
						{ embedding: [0.1, 0.2, 0.3] },
						{ embedding: [0.4, 0.5, 0.6] },
						{ embedding: [0.7, 0.8, 0.9] },
					],
					usage: { prompt_tokens: 10, total_tokens: 15 },
				})

				await embedder.createEmbeddings(testTexts)

				// Should be called once for normal texts
				expect(mockEmbeddingsCreate).toHaveBeenCalledTimes(1)
			})

			it("should skip texts that exceed MAX_ITEM_TOKENS", async () => {
				const normalText = "Hello world"
				const oversizedText = "a".repeat(MAX_ITEM_TOKENS * 5) // Exceeds MAX_ITEM_TOKENS
				const testTexts = [normalText, oversizedText, normalText]

				const mockResponse = {
					data: [{ embedding: [0.1, 0.2, 0.3] }, { embedding: [0.4, 0.5, 0.6] }],
					usage: { prompt_tokens: 10, total_tokens: 15 },
				}
				mockEmbeddingsCreate.mockResolvedValue(mockResponse)

				await embedder.createEmbeddings(testTexts)

				// Should warn about oversized text
				expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("exceeds maximum token limit"))

				// Should only process normal texts (1 call for 2 normal texts batched together)
				expect(mockEmbeddingsCreate).toHaveBeenCalledTimes(1)
			})

			it("should return correct usage statistics", async () => {
				const testTexts = ["text1", "text2"]

				mockEmbeddingsCreate.mockResolvedValue({
					data: [{ embedding: [0.1, 0.2, 0.3] }, { embedding: [0.4, 0.5, 0.6] }],
					usage: { prompt_tokens: 10, total_tokens: 15 },
				})

				const result = await embedder.createEmbeddings(testTexts)

				expect(result.usage).toEqual({
					promptTokens: 10,
					totalTokens: 15,
				})
			})
		})

		/**
		 * Test retry logic with exponential backoff
		 */
		describe("retry logic", () => {
			beforeEach(() => {
				vitest.useFakeTimers()
			})

			afterEach(() => {
				vitest.useRealTimers()
			})

			it("returns rate limits without internal retries", async () => {
				const cause = Object.assign(new Error("rate limited"), { status: 429, name: "ThrottlingException" })
				mockEmbeddingsCreate.mockRejectedValue(cause)
				await expect(embedder.createEmbeddings(["test"])).rejects.toMatchObject({
					classification: "rate-limit",
					statusCode: 429,
					cause,
				})
				expect(mockEmbeddingsCreate).toHaveBeenCalledTimes(1)
				expect(vi.getTimerCount()).toBe(0)
			})

			it("should not retry on non-rate-limit errors", async () => {
				const testTexts = ["Hello world"]
				const authError = new Error("Unauthorized")
				Object.assign(authError, { status: 401 })

				mockEmbeddingsCreate.mockRejectedValue(authError)

				await expect(embedder.createEmbeddings(testTexts)).rejects.toThrow(
					"Failed to create embeddings: Authentication failed. Please check your API key.",
				)

				expect(mockEmbeddingsCreate).toHaveBeenCalledTimes(1)
				expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining("Rate limit hit"))
			})

			it("should throw error immediately on non-retryable errors", async () => {
				const testTexts = ["Hello world"]
				const serverError = new Error("Internal server error")
				Object.assign(serverError, { status: 500 })

				mockEmbeddingsCreate.mockRejectedValue(serverError)

				await expect(embedder.createEmbeddings(testTexts)).rejects.toThrow(
					"Failed to create embeddings: HTTP 500 - Internal server error",
				)

				expect(mockEmbeddingsCreate).toHaveBeenCalledTimes(1)
			})
		})

		/**
		 * Test error handling scenarios
		 */
		describe("error handling", () => {
			it("should handle API errors gracefully", async () => {
				const testTexts = ["Hello world"]
				const apiError = new Error("API connection failed")

				mockEmbeddingsCreate.mockRejectedValue(apiError)

				await expect(embedder.createEmbeddings(testTexts)).rejects.toThrow(
					"Failed to create embeddings: API connection failed",
				)

				expect(console.error).toHaveBeenCalledWith(
					expect.stringContaining("OpenAI Compatible embedder error"),
					apiError,
				)
			})

			it("should handle batch processing errors", async () => {
				const testTexts = ["text1", "text2"]
				const batchError = new Error("Batch processing failed")

				mockEmbeddingsCreate.mockRejectedValue(batchError)

				await expect(embedder.createEmbeddings(testTexts)).rejects.toThrow(
					"Failed to create embeddings: Batch processing failed",
				)

				expect(console.error).toHaveBeenCalledWith(
					expect.stringContaining("OpenAI Compatible embedder error"),
					expect.any(Error),
				)
			})

			it("should handle empty text arrays", async () => {
				const testTexts: string[] = []

				const result = await embedder.createEmbeddings(testTexts)

				expect(result).toEqual({
					embeddings: [],
					usage: { promptTokens: 0, totalTokens: 0 },
				})
				expect(mockEmbeddingsCreate).not.toHaveBeenCalled()
			})

			it("should handle malformed API responses", async () => {
				const testTexts = ["Hello world"]
				const malformedResponse = {
					data: null,
					usage: { prompt_tokens: 10, total_tokens: 15 },
				}

				mockEmbeddingsCreate.mockResolvedValue(malformedResponse)

				await expect(embedder.createEmbeddings(testTexts)).rejects.toThrow()
			})

			it("should provide specific authentication error message", async () => {
				const testTexts = ["Hello world"]
				const authError = new Error("Invalid API key")
				Object.assign(authError, { status: 401 })

				mockEmbeddingsCreate.mockRejectedValue(authError)

				await expect(embedder.createEmbeddings(testTexts)).rejects.toThrow(
					"Failed to create embeddings: Authentication failed. Please check your API key.",
				)
			})

			it("should provide detailed error message for HTTP errors", async () => {
				const testTexts = ["Hello world"]
				const httpError = new Error("Bad request")
				Object.assign(httpError, { status: 400 })

				mockEmbeddingsCreate.mockRejectedValue(httpError)

				await expect(embedder.createEmbeddings(testTexts)).rejects.toThrow(
					"Failed to create embeddings: HTTP 400 - Bad request",
				)
			})

			it("should handle errors without status codes", async () => {
				const testTexts = ["Hello world"]
				const networkError = new Error("Network timeout")

				mockEmbeddingsCreate.mockRejectedValue(networkError)

				await expect(embedder.createEmbeddings(testTexts)).rejects.toThrow(
					"Failed to create embeddings: Network timeout",
				)
			})

			it("should handle errors without message property", async () => {
				const testTexts = ["Hello world"]
				const weirdError = { toString: () => "Custom error object" }

				mockEmbeddingsCreate.mockRejectedValue(weirdError)

				await expect(embedder.createEmbeddings(testTexts)).rejects.toThrow(
					"Failed to create embeddings: Custom error object",
				)
			})

			it("should handle completely unknown error types", async () => {
				const testTexts = ["Hello world"]
				const unknownError = null

				mockEmbeddingsCreate.mockRejectedValue(unknownError)

				await expect(embedder.createEmbeddings(testTexts)).rejects.toThrow(
					"Failed to create embeddings: Unknown error",
				)
			})
		})

		it("keeps base64 strings unparsed at the SDK boundary", async () => {
			const { OpenAI: ActualOpenAI } = await vi.importActual<typeof import("openai")>("openai")
			const encodedEmbedding = Buffer.from(new Float32Array([0.25, 0.5]).buffer).toString("base64")
			const client = new ActualOpenAI({
				apiKey: testApiKey,
				maxRetries: 0,
				fetch: async () =>
					new Response(JSON.stringify({ data: [{ embedding: encodedEmbedding }] }), {
						headers: { "content-type": "application/json" },
					}),
			})
			const response = await client.embeddings.create({
				input: ["test"],
				model: testModelId,
				encoding_format: "base64",
			})
			expect(response.data[0].embedding).toBe(encodedEmbedding)
		})

		/**
		 * Test Azure OpenAI compatibility with helper functions for conciseness
		 */
		describe("Azure OpenAI compatibility", () => {
			const azureUrl =
				"https://myresource.openai.azure.com/openai/deployments/mymodel/embeddings?api-version=2024-02-01"
			const baseUrl = "https://api.openai.com/v1"

			// Helper to create mock fetch response
			const createMockResponse = (data: unknown, status = 200, _ok = true) =>
				new Response(status === 200 ? JSON.stringify(data) : "Error message", { status })

			// Helper to create base64 embedding
			const createBase64Embedding = (values: number[]) => {
				const embedding = new Float32Array(values)
				return Buffer.from(embedding.buffer).toString("base64")
			}

			// Helper to verify embedding values with floating-point tolerance
			const expectEmbeddingValues = (actual: number[], expected: number[]) => {
				expect(actual).toHaveLength(expected.length)
				expected.forEach((val, i) => expect(actual[i]).toBeCloseTo(val, 5))
			}

			beforeEach(() => {
				clearAllMocks()
				;(global.fetch as MockedFunction<typeof fetch>).mockReset()
			})

			describe("URL detection", () => {
				it.each([
					[
						"https://myresource.openai.azure.com/openai/deployments/mymodel/embeddings?api-version=2024-02-01",
						true,
					],
					["https://myresource.openai.azure.com/openai/deployments/text-embedding-ada-002/embeddings", true],
					["https://api.openai.com/v1", false],
					["https://api.example.com", false],
					["http://localhost:8080", false],
				])("should detect URL type correctly: %s -> %s", (url, expected) => {
					const embedder = new OpenAICompatibleEmbedder(url, testApiKey, testModelId)
					const isFullUrl = embedder["isFullEndpointUrl"](url)
					expect(isFullUrl).toBe(expected)
				})

				// Edge cases where 'embeddings' or 'deployments' appear in non-endpoint contexts
				it("should return false for URLs with 'embeddings' in non-endpoint contexts", () => {
					const testUrls = [
						"https://api.example.com/embeddings-service/v1",
						"https://embeddings.example.com/api",
						"https://api.example.com/v1/embeddings-api",
						"https://my-embeddings-provider.com/v1",
					]

					testUrls.forEach((url) => {
						const embedder = new OpenAICompatibleEmbedder(url, testApiKey, testModelId)
						const isFullUrl = embedder["isFullEndpointUrl"](url)
						expect(isFullUrl).toBe(false)
					})
				})

				it("should return false for URLs with 'deployments' in non-endpoint contexts", () => {
					const testUrls = [
						"https://deployments.example.com/api",
						"https://api.deployments.com/v1",
						"https://my-deployments-service.com/api/v1",
						"https://deployments-manager.example.com",
					]

					testUrls.forEach((url) => {
						const embedder = new OpenAICompatibleEmbedder(url, testApiKey, testModelId)
						const isFullUrl = embedder["isFullEndpointUrl"](url)
						expect(isFullUrl).toBe(false)
					})
				})

				it("should correctly identify actual endpoint URLs", () => {
					const endpointUrls = [
						"https://api.example.com/v1/embeddings",
						"https://api.example.com/v1/embeddings?api-version=2024",
						"https://myresource.openai.azure.com/openai/deployments/mymodel/embeddings",
						"https://api.example.com/embed",
						"https://api.example.com/embed?version=1",
					]

					endpointUrls.forEach((url) => {
						const embedder = new OpenAICompatibleEmbedder(url, testApiKey, testModelId)
						const isFullUrl = embedder["isFullEndpointUrl"](url)
						expect(isFullUrl).toBe(true)
					})
				})
			})

			describe("direct HTTP requests", () => {
				it("should use direct fetch for Azure URLs and SDK for base URLs", async () => {
					const testTexts = ["Test text"]
					const base64String = createBase64Embedding([0.1, 0.2, 0.3])

					// Test Azure URL (direct fetch)
					const azureEmbedder = new OpenAICompatibleEmbedder(azureUrl, testApiKey, testModelId)
					const mockFetchResponse = createMockResponse({
						data: [{ embedding: base64String }],
						usage: { prompt_tokens: 10, total_tokens: 15 },
					})
					;(global.fetch as MockedFunction<typeof fetch>).mockResolvedValue(mockFetchResponse)

					const azureResult = await azureEmbedder.createEmbeddings(testTexts)
					expect(global.fetch).toHaveBeenCalledWith(
						azureUrl,
						expect.objectContaining({
							method: "POST",
							headers: expect.objectContaining({
								"api-key": testApiKey,
								Authorization: `Bearer ${testApiKey}`,
							}),
						}),
					)
					expect(mockEmbeddingsCreate).not.toHaveBeenCalled()
					expectEmbeddingValues(azureResult.embeddings[0], [0.1, 0.2, 0.3])

					// Reset and test base URL (SDK)
					clearAllMocks()
					const baseEmbedder = new OpenAICompatibleEmbedder(baseUrl, testApiKey, testModelId)
					mockEmbeddingsCreate.mockResolvedValue({
						data: [{ embedding: [0.4, 0.5, 0.6] }],
						usage: { prompt_tokens: 10, total_tokens: 15 },
					})

					const baseResult = await baseEmbedder.createEmbeddings(testTexts)
					expect(mockEmbeddingsCreate).toHaveBeenCalled()
					expect(global.fetch).not.toHaveBeenCalled()
					expect(baseResult.embeddings[0]).toEqual([0.4, 0.5, 0.6])
				})

				it.each([
					[401, "Authentication failed. Please check your API key."],
					[500, "Failed to create embeddings"],
				])("should handle HTTP errors: %d", async (status, expectedMessage) => {
					const embedder = new OpenAICompatibleEmbedder(azureUrl, testApiKey, testModelId)
					const mockResponse = createMockResponse({}, status, false)
					;(global.fetch as MockedFunction<typeof fetch>).mockResolvedValue(mockResponse)

					await expect(embedder.createEmbeddings(["test"])).rejects.toThrow(expectedMessage)
				})

				it("keeps the structured quota code from a direct-fetch 429", async () => {
					const embedder = new OpenAICompatibleEmbedder(azureUrl, testApiKey, testModelId)
					const body = JSON.stringify({ error: { code: "insufficient_quota" } })
					vi.mocked(global.fetch).mockResolvedValue(new Response(body, { status: 429 }))
					await expect(embedder.createEmbeddings(["test"])).rejects.toMatchObject({
						classification: "permanent",
						message: "embeddings:quotaExceeded",
					})
				})

				it("does not resend a batch that succeeded before a later 429 and keeps its usage", async () => {
					const embedder = new OpenAICompatibleEmbedder(azureUrl, testApiKey, testModelId, MAX_BATCH_TOKENS)
					// Each text fills most of a batch, so the two texts go in two requests.
					const texts = ["a", "b"].map((letter) => letter.repeat((MAX_BATCH_TOKENS - 1) * 4))
					const ok = (values: number[]) =>
						createMockResponse({
							data: [{ embedding: createBase64Embedding(values) }],
							usage: { prompt_tokens: 10 * values[0], total_tokens: 10 * values[0] },
						})
					vi.mocked(global.fetch)
						.mockResolvedValueOnce(ok([1]))
						.mockResolvedValueOnce(new Response("limited", { status: 429 }))
						.mockResolvedValueOnce(ok([2]))
					await expect(embedder.createEmbeddings(texts)).rejects.toMatchObject({ statusCode: 429 })
					const result = await embedder.createEmbeddings(texts)
					expect(global.fetch).toHaveBeenCalledTimes(3)
					expectEmbeddingValues(result.embeddings[0], [1])
					expectEmbeddingValues(result.embeddings[1], [2])
					expect(result.usage).toEqual({ promptTokens: 30, totalTokens: 30 })
				})

				it("counts one response once when identical batches reuse it, and kept usage once after a 429", async () => {
					const embedder = new OpenAICompatibleEmbedder(azureUrl, testApiKey, testModelId, MAX_BATCH_TOKENS)
					const [a, b] = ["a", "b"].map((letter) => letter.repeat((MAX_BATCH_TOKENS - 1) * 4))
					const ok = (value: number) =>
						createMockResponse({
							data: [{ embedding: createBase64Embedding([value]) }],
							usage: { prompt_tokens: 10 * value, total_tokens: 10 * value },
						})
					vi.mocked(global.fetch)
						.mockResolvedValueOnce(ok(1))
						.mockResolvedValueOnce(new Response("limited", { status: 429 }))
						.mockResolvedValueOnce(ok(2))
					await expect(embedder.createEmbeddings([a, a, b])).rejects.toMatchObject({ statusCode: 429 })
					const result = await embedder.createEmbeddings([a, a, b])
					expect(global.fetch).toHaveBeenCalledTimes(3)
					expectEmbeddingValues(result.embeddings[0], [1])
					expectEmbeddingValues(result.embeddings[1], [1])
					expectEmbeddingValues(result.embeddings[2], [2])
					expect(result.usage).toEqual({ promptTokens: 30, totalTokens: 30 })
				})

				it("drops kept batches when a later call on the embedder succeeds", async () => {
					const embedder = new OpenAICompatibleEmbedder(azureUrl, testApiKey, testModelId, MAX_BATCH_TOKENS)
					const texts = ["a", "b"].map((letter) => letter.repeat((MAX_BATCH_TOKENS - 1) * 4))
					const ok = (values: number[]) =>
						createMockResponse({ data: [{ embedding: createBase64Embedding(values) }], usage: {} })
					vi.mocked(global.fetch)
						.mockResolvedValueOnce(ok([1]))
						.mockResolvedValueOnce(new Response("limited", { status: 429 }))
						.mockResolvedValueOnce(ok([9]))
						.mockResolvedValueOnce(ok([3]))
						.mockResolvedValueOnce(ok([2]))
					await expect(embedder.createEmbeddings(texts)).rejects.toMatchObject({ statusCode: 429 })
					await embedder.createEmbeddings(["other"])
					expect(embedder["completedEmbeddings"].size).toBe(0)
					const result = await embedder.createEmbeddings(texts)
					expect(global.fetch).toHaveBeenCalledTimes(5)
					expectEmbeddingValues(result.embeddings[0], [3])
				})

				it("drops batches that succeeded before a non-rate-limit failure", async () => {
					const embedder = new OpenAICompatibleEmbedder(azureUrl, testApiKey, testModelId, MAX_BATCH_TOKENS)
					const texts = ["a", "b"].map((letter) => letter.repeat((MAX_BATCH_TOKENS - 1) * 4))
					const ok = (values: number[]) =>
						createMockResponse({ data: [{ embedding: createBase64Embedding(values) }], usage: {} })
					vi.mocked(global.fetch)
						.mockResolvedValueOnce(ok([1]))
						.mockResolvedValueOnce(new Response("bad", { status: 400 }))
						.mockResolvedValueOnce(ok([3]))
						.mockResolvedValueOnce(ok([2]))
					await expect(embedder.createEmbeddings(texts)).rejects.toMatchObject({
						statusCode: 400,
						classification: "permanent",
					})
					const result = await embedder.createEmbeddings(texts)
					expect(global.fetch).toHaveBeenCalledTimes(4)
					expectEmbeddingValues(result.embeddings[0], [3])
				})

				it("returns direct-fetch rate limits without retrying", async () => {
					const embedder = new OpenAICompatibleEmbedder(azureUrl, testApiKey, testModelId)
					vi.mocked(global.fetch).mockResolvedValue(new Response("rate limited", { status: 429 }))
					await expect(embedder.createEmbeddings(["test"])).rejects.toMatchObject({
						classification: "rate-limit",
						statusCode: 429,
					})
					expect(global.fetch).toHaveBeenCalledTimes(1)
				})

				it("should handle multiple embeddings and network errors", async () => {
					const embedder = new OpenAICompatibleEmbedder(azureUrl, testApiKey, testModelId)

					// Test multiple embeddings
					const base64_1 = createBase64Embedding([0.25, 0.5])
					const base64_2 = createBase64Embedding([0.75, 1.0])
					const mockResponse = createMockResponse({
						data: [{ embedding: base64_1 }, { embedding: base64_2 }],
						usage: { prompt_tokens: 20, total_tokens: 30 },
					})
					;(global.fetch as MockedFunction<typeof fetch>).mockResolvedValue(mockResponse)

					const result = await embedder.createEmbeddings(["test1", "test2"])
					expect(result.embeddings).toHaveLength(2)
					expectEmbeddingValues(result.embeddings[0], [0.25, 0.5])
					expectEmbeddingValues(result.embeddings[1], [0.75, 1.0])

					// Test network error
					const networkError = new Error("Network failed")
					;(global.fetch as MockedFunction<typeof fetch>).mockRejectedValue(networkError)
					await expect(embedder.createEmbeddings(["test"])).rejects.toThrow("Failed to create embeddings")
				})
			})
		})
	})

	describe("URL detection", () => {
		it("should detect Azure deployment URLs as full endpoints", async () => {
			const embedder = new OpenAICompatibleEmbedder(
				"https://myinstance.openai.azure.com/openai/deployments/my-deployment/embeddings?api-version=2023-05-15",
				"test-key",
			)

			// The private method is tested indirectly through the createEmbeddings behavior
			// If it's detected as a full URL, it will make a direct HTTP request
			const mockFetch = vitest.fn().mockResolvedValue({
				ok: true,
				json: async () => ({
					data: [{ embedding: [0.1, 0.2] }],
					usage: { prompt_tokens: 10, total_tokens: 15 },
				}),
			})
			global.fetch = mockFetch

			await embedder.createEmbeddings(["test"])

			// Should make direct HTTP request to the full URL
			expect(mockFetch).toHaveBeenCalledWith(
				"https://myinstance.openai.azure.com/openai/deployments/my-deployment/embeddings?api-version=2023-05-15",
				expect.any(Object),
			)
		})

		it("should detect /embed endpoints as full URLs", async () => {
			const embedder = new OpenAICompatibleEmbedder("https://api.example.com/v1/embed", "test-key")

			const mockFetch = vitest.fn().mockResolvedValue({
				ok: true,
				json: async () => ({
					data: [{ embedding: [0.1, 0.2] }],
					usage: { prompt_tokens: 10, total_tokens: 15 },
				}),
			})
			global.fetch = mockFetch

			await embedder.createEmbeddings(["test"])

			// Should make direct HTTP request to the full URL
			expect(mockFetch).toHaveBeenCalledWith("https://api.example.com/v1/embed", expect.any(Object))
		})

		it("should treat base URLs without endpoint patterns as SDK URLs", async () => {
			const embedder = new OpenAICompatibleEmbedder("https://api.openai.com/v1", "test-key")

			// Mock the OpenAI SDK's embeddings.create method
			const mockCreate = vitest.fn().mockResolvedValue({
				data: [{ embedding: [0.1, 0.2] }],
				usage: { prompt_tokens: 10, total_tokens: 15 },
			})
			// Only embeddings.create is used; the SDK resource's private client is not needed.
			embedder["embeddingsClient"].embeddings = {
				create: mockCreate,
			} as unknown as OpenAI.Embeddings

			await embedder.createEmbeddings(["test"])

			// Should use SDK which will append /embeddings
			expect(mockCreate).toHaveBeenCalled()
		})
	})

	describe("validateConfiguration", () => {
		let embedder: OpenAICompatibleEmbedder
		let mockFetch: MockedFunction<typeof fetch>

		beforeEach(() => {
			clearAllMocks()
			// Reset and re-assign the global fetch mock
			global.fetch = vitest.fn()
			mockFetch = global.fetch as MockedFunction<typeof fetch>
		})

		it("should validate successfully with valid configuration and base URL", async () => {
			embedder = new OpenAICompatibleEmbedder(testBaseUrl, testApiKey, testModelId)

			const mockResponse = {
				data: [{ embedding: [0.1, 0.2, 0.3] }],
				usage: { prompt_tokens: 2, total_tokens: 2 },
			}
			mockEmbeddingsCreate.mockResolvedValue(mockResponse)

			const result = await embedder.validateConfiguration()

			expect(result.valid).toBe(true)
			expect(result.error).toBeUndefined()
			expect(mockEmbeddingsCreate).toHaveBeenCalledWith({
				input: ["test"],
				model: testModelId,
				encoding_format: "base64",
			})
		})

		it("should validate successfully with full endpoint URL", async () => {
			const fullUrl = "https://api.example.com/v1/embeddings"
			embedder = new OpenAICompatibleEmbedder(fullUrl, testApiKey, testModelId)

			mockFetch.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: async () => ({
					data: [{ embedding: [0.1, 0.2, 0.3] }],
					usage: { prompt_tokens: 2, total_tokens: 2 },
				}),
				text: async () => "",
			} as Response)

			const result = await embedder.validateConfiguration()

			expect(result.valid).toBe(true)
			expect(result.error).toBeUndefined()
			expect(mockFetch).toHaveBeenCalledWith(
				fullUrl,
				expect.objectContaining({
					method: "POST",
					headers: expect.objectContaining({
						Authorization: `Bearer ${testApiKey}`,
					}),
				}),
			)
		})

		it("should fail validation with authentication error", async () => {
			embedder = new OpenAICompatibleEmbedder(testBaseUrl, testApiKey, testModelId)

			const authError = new Error("Invalid API key")
			Object.assign(authError, { status: 401 })
			mockEmbeddingsCreate.mockRejectedValue(authError)

			const result = await embedder.validateConfiguration()

			expect(result.valid).toBe(false)
			expect(result.error).toBe("embeddings:validation.authenticationFailed")
		})

		it("should fail validation with connection error", async () => {
			embedder = new OpenAICompatibleEmbedder(testBaseUrl, testApiKey, testModelId)

			const connectionError = new Error("ECONNREFUSED")
			mockEmbeddingsCreate.mockRejectedValue(connectionError)

			const result = await embedder.validateConfiguration()

			expect(result.valid).toBe(false)
			expect(result.error).toBe("embeddings:validation.connectionFailed")
		})

		it("should fail validation with invalid endpoint for full URL", async () => {
			const fullUrl = "https://api.example.com/v1/embeddings"
			embedder = new OpenAICompatibleEmbedder(fullUrl, testApiKey, testModelId)

			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 404,
				json: async () => ({ error: "Not found" }),
				text: async () => "Not found",
			} as Response)

			const result = await embedder.validateConfiguration()

			expect(result.valid).toBe(false)
			expect(result.error).toBe("embeddings:validation.invalidEndpoint")
		})

		it("should fail validation with rate limit error", async () => {
			embedder = new OpenAICompatibleEmbedder(testBaseUrl, testApiKey, testModelId)

			const rateLimitError = new Error("Rate limit exceeded")
			Object.assign(rateLimitError, { status: 429 })
			mockEmbeddingsCreate.mockRejectedValue(rateLimitError)

			const result = await embedder.validateConfiguration()

			expect(result).toEqual({ valid: false, error: "embeddings:validation.serviceUnavailable" })
		})

		it("should fail validation with generic error after bounded retries", async () => {
			vi.useFakeTimers()
			embedder = new OpenAICompatibleEmbedder(testBaseUrl, testApiKey, testModelId)

			const genericError = new Error("Unknown error")
			Object.assign(genericError, { status: 500 })
			mockEmbeddingsCreate.mockRejectedValue(genericError)

			const pending = embedder.validateConfiguration()
			await vi.advanceTimersByTimeAsync(499)
			expect(mockEmbeddingsCreate).toHaveBeenCalledTimes(1)
			await vi.advanceTimersByTimeAsync(1)
			expect(mockEmbeddingsCreate).toHaveBeenCalledTimes(2)
			await vi.advanceTimersByTimeAsync(999)
			expect(mockEmbeddingsCreate).toHaveBeenCalledTimes(2)
			await vi.advanceTimersByTimeAsync(1)
			const result = await pending

			expect(mockEmbeddingsCreate).toHaveBeenCalledTimes(3)
			expect(result.valid).toBe(false)
			expect(result.error).toBe("embeddings:validation.configurationError")
		})

		it("recovers from a temporary 503 during validation", async () => {
			vi.useFakeTimers()
			embedder = new OpenAICompatibleEmbedder(testBaseUrl, testApiKey, testModelId)
			mockEmbeddingsCreate
				.mockRejectedValueOnce(Object.assign(new Error("unavailable"), { status: 503 }))
				.mockResolvedValueOnce({ data: [{ embedding: [0.1] }], usage: {} })
			const pending = embedder.validateConfiguration()
			await vi.advanceTimersByTimeAsync(499)
			expect(mockEmbeddingsCreate).toHaveBeenCalledOnce()
			await vi.advanceTimersByTimeAsync(1)
			await expect(pending).resolves.toEqual({ valid: true })
		})
	})
})
