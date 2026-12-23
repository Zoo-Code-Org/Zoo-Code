// npx vitest run src/api/providers/fetchers/__tests__/zoo-gateway.spec.ts

import axios from "axios"

import { getZooCodeBaseUrl, resolveZooGatewaySessionToken } from "../../../../services/zoo-code-auth"
import {
	getConfiguredZooGatewayBaseUrl,
	getTrustedZooGatewayBaseUrl,
	getZooGatewayModels,
	parseZooGatewayModel,
} from "../zoo-gateway"

vitest.mock("axios")
vitest.mock("../../../../services/zoo-code-auth", () => ({
	getCachedZooCodeToken: vitest.fn(function () {
		return ""
	}),
	getZooCodeBaseUrl: vitest.fn(function () {
		return "https://example.test"
	}),
	resolveZooGatewaySessionToken: vitest.fn(function (profileToken?: string) {
		return profileToken || undefined
	}),
}))
const mockedAxios = vitest.mocked(axios)

describe("Zoo Gateway Fetchers", () => {
	beforeEach(() => {
		vitest.clearAllMocks()
		vitest.mocked(getZooCodeBaseUrl).mockReturnValue("https://example.test")
	})

	describe("getZooGatewayModels", () => {
		const baseUrl = "https://example.test/api/gateway/v1"
		const token = "zoo_ext_test_token"

		it.each([
			["https://example.test/api/gateway/v1", baseUrl],
			["https://EXAMPLE.test:443/api/gateway/v1/", baseUrl],
			["https://user@example.test/api/gateway/v1", undefined],
			["https://example.test/api/gateway/v1?x=1", undefined],
			["https://example.test/api/gateway/v1#x", undefined],
			["https://example.test/api/gateway/v1/other", undefined],
		])("binds profile URL %s to expected gateway destination", (candidate, expected) => {
			expect(getTrustedZooGatewayBaseUrl(candidate)).toBe(expected)
		})

		const mockResponse = {
			data: {
				object: "list",
				data: [
					{
						id: "anthropic/claude-sonnet-4",
						object: "model",
						created: 1640995200,
						owned_by: "anthropic",
						name: "Claude Sonnet 4",
						description: "Sonnet 4",
						context_window: 200000,
						max_tokens: 64000,
						type: "language",
						pricing: {
							input: "3.00",
							output: "15.00",
							input_cache_write: "3.75",
							input_cache_read: "0.30",
						},
					},
					{
						id: "image/dall-e-3",
						object: "model",
						created: 1640995200,
						owned_by: "openai",
						name: "DALL-E 3",
						description: "Image",
						context_window: 4000,
						max_tokens: 1000,
						type: "image",
						pricing: { input: "40.00", output: "0.00" },
					},
				],
			},
		}

		it("forwards the bearer token and timeout, filters non-language models", async () => {
			vitest.mocked(resolveZooGatewaySessionToken).mockReturnValueOnce(token)
			mockedAxios.get.mockResolvedValueOnce(mockResponse)

			const models = await getZooGatewayModels({ zooGatewayBaseUrl: `${baseUrl}/` })

			expect(mockedAxios.get).toHaveBeenCalledWith(
				`${baseUrl}/models`,
				expect.objectContaining({
					headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
					timeout: expect.any(Number),
					maxRedirects: 0,
				}),
			)
			expect(Object.keys(models)).toHaveLength(1)
			expect(models["anthropic/claude-sonnet-4"]).toBeDefined()
		})

		it("loads Zoo Pass models from its fixed endpoint", async () => {
			vitest.mocked(resolveZooGatewaySessionToken).mockReturnValueOnce(token)
			mockedAxios.get.mockResolvedValueOnce(mockResponse)
			const passBaseUrl = "https://example.test/api/zoo-pass/v1"

			const models = await getZooGatewayModels({ zooGatewayBaseUrl: passBaseUrl }, "Zoo Pass", "/api/zoo-pass/v1")

			expect(mockedAxios.get).toHaveBeenCalledWith(
				`${passBaseUrl}/models`,
				expect.objectContaining({
					headers: { Authorization: `Bearer ${token}` },
					maxRedirects: 0,
				}),
			)
			expect(models["anthropic/claude-sonnet-4"]).toBeDefined()
		})

		it("uses the configured staging endpoint when its base URL ends in a slash", async () => {
			vitest.mocked(getZooCodeBaseUrl).mockReturnValue("https://staging.example.test/")
			expect(getConfiguredZooGatewayBaseUrl()).toBe("https://staging.example.test/api/gateway/v1")
			expect(getTrustedZooGatewayBaseUrl("https://staging.example.test//api/gateway/v1")).toBe(
				"https://staging.example.test/api/gateway/v1",
			)
			vitest.mocked(resolveZooGatewaySessionToken).mockReturnValueOnce(token)
			mockedAxios.get.mockResolvedValueOnce(mockResponse)
			await getZooGatewayModels({ zooGatewayBaseUrl: "https://staging.example.test//api/gateway/v1" })
			expect(mockedAxios.get).toHaveBeenCalledWith(
				"https://staging.example.test/api/gateway/v1/models",
				expect.objectContaining({ maxRedirects: 0 }),
			)
		})

		it.each([
			"https://other.example/api/gateway/v1",
			"https://example.test/other",
			"https://example.test/api/gateway/v1?extra=1",
			"https://example.test/api/gateway/v1#fragment",
			"https://user@example.test/api/gateway/v1",
			"http://example.test/api/gateway/v1",
		])("skips discovery for gateway URL %s", async (zooGatewayBaseUrl) => {
			const resolver = vitest.mocked(resolveZooGatewaySessionToken)
			resolver.mockReturnValue(token)
			try {
				expect(await getZooGatewayModels({ zooGatewayBaseUrl })).toEqual({})
				expect(resolver).not.toHaveBeenCalled()
				expect(mockedAxios.get).not.toHaveBeenCalled()
			} finally {
				resolver.mockImplementation((profileToken) => profileToken || undefined)
			}
		})

		it("skips the request and returns {} when no token is available", async () => {
			const models = await getZooGatewayModels({ zooGatewayBaseUrl: baseUrl })

			expect(mockedAxios.get).not.toHaveBeenCalled()
			expect(models).toEqual({})
		})

		it("returns {} and never leaks the error object when the request fails", async () => {
			const consoleErrorSpy = vitest.spyOn(console, "error").mockImplementation(function () {})
			// Simulate axios attaching the request config (which contains the bearer token).
			const failure = Object.assign(new Error("Network error"), {
				config: { headers: { Authorization: "Bearer should-never-be-logged" } },
				code: "ECONNRESET",
				response: { status: 502, statusText: "Bad Gateway" },
			})
			mockedAxios.get.mockRejectedValueOnce(failure)

			const models = await getZooGatewayModels({
				zooGatewayBaseUrl: baseUrl,
				zooSessionToken: token,
			})

			expect(models).toEqual({})
			const logged = consoleErrorSpy.mock.calls.map((args) => String(args[0])).join("\n")
			expect(logged).toContain("status=502")
			expect(logged).toContain("code=ECONNRESET")
			expect(logged).not.toContain("should-never-be-logged")
			expect(logged).not.toContain("Authorization")
			consoleErrorSpy.mockRestore()
		})

		it("accepts gateway catalog models without created or description (e.g. Bedrock)", async () => {
			mockedAxios.get.mockResolvedValueOnce({
				data: {
					object: "list",
					data: [
						{
							id: "anthropic/claude-sonnet-4",
							object: "model",
							owned_by: "anthropic",
							name: "Claude Sonnet 4",
							context_window: 200000,
							max_tokens: 64000,
							type: "language",
							pricing: {
								input: "3.00",
								output: "15.00",
							},
						},
					],
				},
			})

			const models = await getZooGatewayModels({
				zooGatewayBaseUrl: baseUrl,
				zooSessionToken: token,
			})

			expect(Object.keys(models)).toEqual(["anthropic/claude-sonnet-4"])
			expect(models["anthropic/claude-sonnet-4"].description).toBe("Claude Sonnet 4")
		})
		it("returns {} on a structurally broken response instead of throwing", async () => {
			const consoleErrorSpy = vitest.spyOn(console, "error").mockImplementation(function () {})
			mockedAxios.get.mockResolvedValueOnce({ data: { unexpected: true } })

			const models = await getZooGatewayModels({
				zooGatewayBaseUrl: baseUrl,
				zooSessionToken: token,
			})

			expect(models).toEqual({})
			expect(consoleErrorSpy).toHaveBeenCalled()
			consoleErrorSpy.mockRestore()
		})
	})

	describe("parseZooGatewayModel", () => {
		it("enables image attachment from Zoo Gateway vision tags", () => {
			const result = parseZooGatewayModel({
				id: "anthropic/claude-sonnet-4.5",
				model: {
					id: "anthropic/claude-sonnet-4.5",
					object: "model",
					owned_by: "anthropic",
					name: "Claude Sonnet 4.5",
					context_window: 200000,
					max_tokens: 64000,
					type: "language",
					tags: ["tool-use", "vision"],
					pricing: {
						input: "3.00",
						output: "15.00",
					},
				},
			})

			expect(result.supportsImages).toBe(true)
		})

		it("delegates to the vercel-ai-gateway parser", () => {
			const result = parseZooGatewayModel({
				id: "anthropic/claude-sonnet-4",
				model: {
					id: "anthropic/claude-sonnet-4",
					object: "model",
					created: 0,
					owned_by: "anthropic",
					name: "Claude Sonnet 4",
					description: "Sonnet",
					context_window: 200000,
					max_tokens: 64000,
					type: "language",
					pricing: {
						input: "3.00",
						output: "15.00",
						input_cache_write: "3.75",
						input_cache_read: "0.30",
					},
				} as any,
			})

			expect(result.contextWindow).toBe(200000)
			expect(result.maxTokens).toBe(64000)
			expect(result.supportsPromptCache).toBe(true)
		})
	})
})
