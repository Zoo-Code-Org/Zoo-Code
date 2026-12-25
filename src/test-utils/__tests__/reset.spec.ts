import nock from "nock"
import { describe, expect, it, vi } from "vitest"

import { clearAllMocks, deleteGlobalFetch, resetAllMocks, resetNock, restoreGlobals } from "../reset"

describe("test reset utilities", () => {
	it("clears and restores Vitest mocks", () => {
		const mock = vi.fn()
		mock()

		clearAllMocks()
		expect(mock).not.toHaveBeenCalled()

		const target = { method: () => "original" }
		vi.spyOn(target, "method").mockReturnValue("mocked")
		expect(target.method()).toBe("mocked")

		restoreGlobals()
		expect(target.method()).toBe("original")
	})

	it("drops queued one-shot responses", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 401 }))
		resetAllMocks()
		fetchSpy.mockResolvedValue(new Response(null, { status: 200 }))
		const result = await fetchSpy("https://example.invalid/")
		expect(result.status).toBe(200)
		expect(fetchSpy).toHaveBeenCalledTimes(1)
		fetchSpy.mockRestore()
	})

	it("deletes the global fetch override", () => {
		const originalFetch = globalThis.fetch
		Object.defineProperty(globalThis, "fetch", {
			configurable: true,
			writable: true,
			value: vi.fn(),
		})

		deleteGlobalFetch()

		expect("fetch" in globalThis).toBe(false)

		if (originalFetch) {
			Object.defineProperty(globalThis, "fetch", {
				configurable: true,
				writable: true,
				value: originalFetch,
			})
		}
	})

	it("cleans pending nock scopes", () => {
		nock("https://test.example").get("/health").reply(200)
		expect(nock.pendingMocks()).toHaveLength(1)

		resetNock()

		expect(nock.pendingMocks()).toEqual([])
	})
})
