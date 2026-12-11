// npx vitest run api/providers/fetchers/__tests__/mock-model-list-fallback.spec.ts

import axios from "axios"

import { getNanoGptModels } from "../nanogpt"
import { getOpenRouterModelEndpoints, getOpenRouterModels } from "../openrouter"
import { getVercelAiGatewayModels } from "../vercel-ai-gateway"

vitest.mock("axios")

const FLAG = "E2E_MOCK_MODEL_LIST_FALLBACK"

// Every real-network catalog fetcher the mock e2e host reaches: the two
// OpenRouter catalog reads plus the Vercel AI Gateway and NanoGPT catalogs
// the background cache refresh fans out to at activation. Under the mock
// flag none of them may issue a request: a runner-network stall would hold
// each fetch to the 15s abort bound and starve the 30s e2e wait budget.
const catalogFetchers = [
	{ name: "getOpenRouterModels", call: () => getOpenRouterModels() },
	{
		name: "getOpenRouterModelEndpoints",
		call: () => getOpenRouterModelEndpoints("openai/gpt-4.1"),
	},
	{ name: "getVercelAiGatewayModels", call: () => getVercelAiGatewayModels() },
	{ name: "getNanoGptModels", call: () => getNanoGptModels() },
] as const

describe("mock model list fallback", () => {
	const originalFlag = process.env[FLAG]

	beforeEach(() => {
		vi.mocked(axios.get).mockReset()
	})

	afterEach(() => {
		if (originalFlag === undefined) {
			delete process.env[FLAG]
		} else {
			process.env[FLAG] = originalFlag
		}
	})

	describe("flag set (mock e2e)", () => {
		beforeEach(() => {
			process.env[FLAG] = "true"
			// Reject so an unguarded fetch fails fast and visibly instead of
			// hanging the suite on a transport that never settles.
			vi.mocked(axios.get).mockRejectedValue(new Error("REAL-NETWORK-MISS"))
		})

		it.each(catalogFetchers)("$name resolves without any network request", async ({ call }) => {
			const models = await call()
			expect(vi.mocked(axios.get)).not.toHaveBeenCalled()
			expect(models).toStrictEqual({})
		})
	})

	describe("flag unset (product runs keep the real fetch)", () => {
		beforeEach(() => {
			delete process.env[FLAG]
		})

		it.each(catalogFetchers)("$name issues its request when the flag is absent", async ({ call }) => {
			vi.mocked(axios.get).mockRejectedValueOnce(new Error("REAL-NETWORK-MISS"))
			await call()
			expect(vi.mocked(axios.get)).toHaveBeenCalled()
		})
	})

	// The guard compares against the exact string "true". Pin that a defined
	// "false" value keeps the real fetch, so a truthiness check cannot pass.
	describe('flag "false" (a defined non-true value keeps the real fetch)', () => {
		beforeEach(() => {
			process.env[FLAG] = "false"
		})

		it.each(catalogFetchers)('$name issues its request when the flag is "false"', async ({ call }) => {
			vi.mocked(axios.get).mockRejectedValueOnce(new Error("REAL-NETWORK-MISS"))
			await call()
			expect(vi.mocked(axios.get)).toHaveBeenCalled()
		})
	})
})
