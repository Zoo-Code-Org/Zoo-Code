vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

import { vscode } from "@src/utils/vscode"

import { getCurrentLmStudioRequestId, requestLmStudioModels } from "../useLmStudioModels"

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
