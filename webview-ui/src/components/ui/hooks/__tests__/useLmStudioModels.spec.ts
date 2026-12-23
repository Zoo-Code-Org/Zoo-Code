vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

import { LmStudioModelsMessageType } from "@roo-code/types"

import { vscode } from "@src/utils/vscode"

import { getCurrentLmStudioRequestId, getLmStudioModels, requestLmStudioModels } from "../useLmStudioModels"

describe("getLmStudioModels query identity", () => {
	it("does not change the current preview request id when a query starts after a preview request", async () => {
		// Preview request for endpoint B is in flight.
		requestLmStudioModels("http://localhost:1234")
		const previewId = getCurrentLmStudioRequestId()

		const queryPromise = getLmStudioModels()

		// The query minted its id from the shared counter without touching
		// preview currency, so the picker still treats B as current.
		expect(getCurrentLmStudioRequestId()).toBe(previewId)

		// Capture the query's id from its own post: one shared monotonic
		// counter guarantees it never collides with any preview id.
		const postedQuery = vi.mocked(vscode.postMessage).mock.lastCall?.[0]
		expect(postedQuery?.type).toBe(LmStudioModelsMessageType.requestLmStudioModels)
		const queryId = postedQuery?.values?.requestId as number
		expect(queryId).toBeGreaterThan(previewId ?? 0)

		window.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: LmStudioModelsMessageType.lmStudioModels,
					lmStudioRequestId: queryId,
					lmStudioModels: { "query-model": {} },
				},
			}),
		)

		await expect(queryPromise).resolves.toStrictEqual({ "query-model": {} })
		expect(getCurrentLmStudioRequestId()).toBe(previewId)
	})

	it("ignores a stale reply carrying a foreign id and resolves only on the matching reply", async () => {
		// A superseded request exists; a stale reply would carry its id.
		requestLmStudioModels()
		const staleId = getCurrentLmStudioRequestId()

		const queryPromise = getLmStudioModels()
		const postedQuery = vi.mocked(vscode.postMessage).mock.lastCall?.[0]
		expect(postedQuery?.type).toBe(LmStudioModelsMessageType.requestLmStudioModels)
		const queryId = postedQuery?.values?.requestId as number
		expect(queryId).toBeGreaterThan(staleId ?? 0)

		// Stale empty catalog answering the superseded request arrives
		// first; it must not settle the query.
		window.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: LmStudioModelsMessageType.lmStudioModels,
					lmStudioRequestId: staleId,
					lmStudioModels: {},
				},
			}),
		)

		// The reply carrying the query's own id resolves it. If the stale
		// reply had wrongly settled the query, this fails: a settled
		// promise cannot settle again.
		window.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: LmStudioModelsMessageType.lmStudioModels,
					lmStudioRequestId: queryId,
					lmStudioModels: { "query-model": {} },
				},
			}),
		)

		await expect(queryPromise).resolves.toStrictEqual({ "query-model": {} })
	})
})

describe("requestLmStudioModels", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("includes the current unsaved base URL when requesting models", () => {
		requestLmStudioModels("http://127.0.0.1:1234")

		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "requestLmStudioModels",
			values: { baseUrl: "http://127.0.0.1:1234", requestId: expect.any(Number) },
		})
	})

	it("preserves an empty base URL so the extension can fall back to the default", () => {
		requestLmStudioModels("")

		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "requestLmStudioModels",
			values: { baseUrl: "", requestId: expect.any(Number) },
		})
	})

	it("stamps a monotonic requestId and records it as the current request", () => {
		requestLmStudioModels("http://127.0.0.1:1234")
		requestLmStudioModels("")

		const firstId = vi.mocked(vscode.postMessage).mock.calls[0][0].values?.requestId as number
		const secondId = vi.mocked(vscode.postMessage).mock.calls[1][0].values?.requestId as number

		expect(typeof firstId).toBe("number")
		expect(secondId).toBe(firstId + 1)
		expect(getCurrentLmStudioRequestId()).toBe(secondId)
	})
})
