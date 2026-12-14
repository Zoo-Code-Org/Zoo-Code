import { deepSeekModels } from "@roo-code/types"

import { getDeepSeekModels } from "../deepseek"

describe("getDeepSeekModels", () => {
	const originalFetch = globalThis.fetch
	const originalFallbackFlag = process.env.E2E_MOCK_MODEL_LIST_FALLBACK

	afterEach(() => {
		globalThis.fetch = originalFetch
		if (originalFallbackFlag === undefined) {
			delete process.env.E2E_MOCK_MODEL_LIST_FALLBACK
		} else {
			process.env.E2E_MOCK_MODEL_LIST_FALLBACK = originalFallbackFlag
		}
		vi.restoreAllMocks()
	})

	it("falls back to static models when explicit e2e fallback flag is enabled and /models returns 404", async () => {
		process.env.E2E_MOCK_MODEL_LIST_FALLBACK = "true"

		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: false,
			status: 404,
			statusText: "Not Found",
			text: vi.fn().mockResolvedValue('{"error":{"message":"Not found","type":"not_found"}}'),
		}) as unknown as typeof fetch

		const models = await getDeepSeekModels("http://127.0.0.1:43123/v1", "mock-key")

		expect(globalThis.fetch).toHaveBeenCalledWith("http://127.0.0.1:43123/models", expect.any(Object))
		expect(models["deepseek-flash"]).toEqual(deepSeekModels["deepseek-flash"])
		expect(models["deepseek-v4-flash"]).toEqual(deepSeekModels["deepseek-v4-flash"])
		expect(models["deepseek-v4-pro"]).toEqual(deepSeekModels["deepseek-v4-pro"])
		expect(models["deepseek-v4-flash-vision-exp"]).toEqual(deepSeekModels["deepseek-v4-flash-vision-exp"])
	})

	it("applies vision metadata to the canonical Flash model returned by DeepSeek", async () => {
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: vi.fn().mockResolvedValue({ data: [{ id: "deepseek-flash" }] }),
		}) as unknown as typeof fetch

		const models = await getDeepSeekModels(undefined, "test-key")

		expect(models["deepseek-flash"]).toEqual(deepSeekModels["deepseek-flash"])
		expect(models["deepseek-flash"].supportsImages).toBe(true)
	})

	it("keeps every static picker model when /models omits it (issue 1876)", async () => {
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: vi.fn().mockResolvedValue({
				data: [{ id: "deepseek-v4-flash" }, { id: "deepseek-v4-pro" }, { id: "deepseek-custom-x" }],
			}),
		}) as unknown as typeof fetch

		const models = await getDeepSeekModels(undefined, "test-key")

		// The picker shows the static map. The router catalog feeds
		// validation, so it must carry every static ID or validation
		// rejects a picker-visible model (issue 1876). IDs the mock
		// returns keep their fetched specs; omitted IDs keep the seeded
		// static specs, so assert exact equality only for those. The
		// unknown fetched ID proves the fetched-entry loop still runs:
		// removing it would drop unknown models from the catalog.
		expect(Object.keys(models).sort()).toEqual([...Object.keys(deepSeekModels), "deepseek-custom-x"].sort())
		expect(models["deepseek-flash"]).toEqual(deepSeekModels["deepseek-flash"])
		expect(models["deepseek-v4-flash-vision-exp"]).toEqual(deepSeekModels["deepseek-v4-flash-vision-exp"])
		expect(models["deepseek-custom-x"]).toMatchObject({
			contextWindow: 128_000,
			supportsImages: false,
			description: "DeepSeek model: deepseek-custom-x",
		})
	})

	it("throws for 404 responses when fallback flag is not enabled", async () => {
		delete process.env.E2E_MOCK_MODEL_LIST_FALLBACK

		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: false,
			status: 404,
			statusText: "Not Found",
			text: vi.fn().mockResolvedValue('{"error":{"message":"Not found","type":"not_found"}}'),
		}) as unknown as typeof fetch

		await expect(getDeepSeekModels("http://127.0.0.1:43123/v1", "mock-key")).rejects.toThrow("HTTP 404: Not Found")
	})

	it("passes the caller's abort signal to the request", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }))
		const controller = new AbortController()

		await getDeepSeekModels(undefined, "test-key", { signal: controller.signal })

		expect(fetchSpy).toHaveBeenCalledWith(
			"https://api.deepseek.com/models",
			expect.objectContaining({ signal: controller.signal }),
		)
	})

	it("rejects instead of serving the static fallback when the signal is aborted during an error response", async () => {
		process.env.E2E_MOCK_MODEL_LIST_FALLBACK = "true"
		const controller = new AbortController()
		controller.abort()

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response('{"error":{"message":"Not found","type":"not_found"}}', {
				status: 404,
				statusText: "Not Found",
			}),
		)

		await expect(
			getDeepSeekModels("http://127.0.0.1:43123/v1", "mock-key", { signal: controller.signal }),
		).rejects.toMatchObject({ name: "AbortError" })
	})
})
