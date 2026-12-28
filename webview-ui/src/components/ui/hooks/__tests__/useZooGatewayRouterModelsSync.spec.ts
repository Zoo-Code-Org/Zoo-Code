// npx vitest src/components/ui/hooks/__tests__/useZooGatewayRouterModelsSync.spec.ts

import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

import { createTestQueryClient } from "@/utils/test-utils"
import { renderHook, waitFor } from "@testing-library/react"
import type { Mock } from "vitest"

import { providerIdentifiers, type ModelInfo, type RouterModels } from "@roo-code/types"

import { useZooGatewayRouterModelsSync } from "../useZooGatewayRouterModelsSync"
import { fetchRouterModels } from "../useRouterModels"
import { useExtensionState } from "@src/context/ExtensionStateContext"

vi.mock("../useRouterModels")
vi.mock("@src/context/ExtensionStateContext")

const mockFetchRouterModels = fetchRouterModels as Mock<typeof fetchRouterModels>
const mockUseExtensionState = useExtensionState as unknown as Mock

const modelInfo: ModelInfo = {
	maxTokens: 8192,
	contextWindow: 200000,
	supportsImages: false,
	supportsPromptCache: false,
}

const gatewayModels = { "anthropic/claude-sonnet-4": modelInfo }
const passModels = { "zai/glm-5.3-flash": modelInfo }

// Test fixtures intentionally carry a single provider key; RouterModels requires
// every provider key, so cast through unknown for these partial literals.
const asRouterModels = (value: Record<string, Record<string, ModelInfo>>) => value as unknown as RouterModels

const setAuthenticated = (zooCodeIsAuthenticated: boolean) => {
	mockUseExtensionState.mockReturnValue({ zooCodeIsAuthenticated })
}

const renderSyncHook = (queryClient: QueryClient) =>
	renderHook(() => useZooGatewayRouterModelsSync(), {
		wrapper: ({ children }: { children: React.ReactNode }) =>
			React.createElement(QueryClientProvider, { client: queryClient }, children),
	})

const makeQueryClient = () => createTestQueryClient()

beforeEach(() => {
	vi.clearAllMocks()
	mockFetchRouterModels.mockImplementation(async (provider) =>
		provider === providerIdentifiers.zooPass
			? asRouterModels({ "zoo-pass": passModels })
			: asRouterModels({ "zoo-gateway": gatewayModels }),
	)
})

describe("useZooGatewayRouterModelsSync", () => {
	it("does not fetch when the user is not authenticated", async () => {
		setAuthenticated(false)
		const queryClient = makeQueryClient()

		renderSyncHook(queryClient)
		window.dispatchEvent(new MessageEvent("message", { data: { type: "zooGatewayCredentialsReady" } }))

		await Promise.resolve()
		expect(mockFetchRouterModels).not.toHaveBeenCalled()
	})

	it("fetches both Zoo provider catalogs on the credentials-ready message when authenticated", async () => {
		setAuthenticated(true)
		const queryClient = makeQueryClient()

		renderSyncHook(queryClient)
		window.dispatchEvent(new MessageEvent("message", { data: { type: "zooGatewayCredentialsReady" } }))

		await waitFor(() => {
			expect(mockFetchRouterModels).toHaveBeenCalledWith("zoo-gateway")
			expect(mockFetchRouterModels).toHaveBeenCalledWith("zoo-pass")
		})
	})

	it("fetches once on the false -> true authentication transition", async () => {
		setAuthenticated(false)
		const queryClient = makeQueryClient()

		const { rerender } = renderSyncHook(queryClient)
		expect(mockFetchRouterModels).not.toHaveBeenCalled()

		setAuthenticated(true)
		rerender()

		await waitFor(() => {
			expect(mockFetchRouterModels.mock.calls).toEqual(expect.arrayContaining([["zoo-gateway"], ["zoo-pass"]]))
			expect(mockFetchRouterModels).toHaveBeenCalledTimes(2)
			expect(queryClient.getQueryData(["routerModels", "zoo-gateway"])).toEqual({
				"zoo-gateway": gatewayModels,
			})
			expect(queryClient.getQueryData(["routerModels", "zoo-pass"])).toEqual({ "zoo-pass": passModels })
		})
	})

	it("merges into the routerModels cache without clobbering other providers", async () => {
		setAuthenticated(true)
		const queryClient = makeQueryClient()
		queryClient.setQueryData(["routerModels", "zoo-pass"], asRouterModels({ "zoo-pass": {} }))
		const existingOpenrouter = { "openai/gpt-4": modelInfo }
		queryClient.setQueryData(["routerModels", "all"], asRouterModels({ openrouter: existingOpenrouter }))

		renderSyncHook(queryClient)
		window.dispatchEvent(new MessageEvent("message", { data: { type: "zooGatewayCredentialsReady" } }))

		await waitFor(() => {
			const cached = queryClient.getQueryData<RouterModels>(["routerModels", "all"])
			expect(cached?.["zoo-gateway"]).toEqual(gatewayModels)
			expect(cached?.["zoo-pass"]).toEqual(passModels)
			expect(cached?.openrouter).toEqual(existingOpenrouter)
			expect(queryClient.getQueryData(["routerModels", "zoo-pass"])).toEqual({ "zoo-pass": passModels })
		})
	})

	it("clears the previous Gateway catalog when the replacement account has no models", async () => {
		setAuthenticated(true)
		mockFetchRouterModels.mockResolvedValue(asRouterModels({ "zoo-gateway": {} }))
		const queryClient = makeQueryClient()
		queryClient.setQueryData(
			["routerModels", "all"],
			asRouterModels({ openrouter: { "openai/gpt-4": modelInfo }, "zoo-gateway": gatewayModels }),
		)

		renderSyncHook(queryClient)
		window.dispatchEvent(new MessageEvent("message", { data: { type: "zooGatewayCredentialsReady" } }))

		await waitFor(() => expect(mockFetchRouterModels).toHaveBeenCalled())
		const cached = queryClient.getQueryData<RouterModels>(["routerModels", "all"])
		expect(cached?.["zoo-gateway"]).toEqual({})
		// The whole cache must survive an empty result, not just the zoo-gateway key.
		expect(cached?.openrouter).toEqual({ "openai/gpt-4": modelInfo })
	})

	it("swallows fetch errors", async () => {
		setAuthenticated(true)
		mockFetchRouterModels.mockRejectedValue(new Error("router fetch in flight"))
		const queryClient = makeQueryClient()

		renderSyncHook(queryClient)
		expect(() =>
			window.dispatchEvent(new MessageEvent("message", { data: { type: "zooGatewayCredentialsReady" } })),
		).not.toThrow()

		await waitFor(() => expect(mockFetchRouterModels).toHaveBeenCalled())
	})
})
