import { PARTIAL_MESSAGE_UPDATE_INTERVAL_MS } from "../Task"

// The webview reasoning throttle uses the same interval as the host partial posts.
// REASONING_RENDER_INTERVAL_MS lives in the webview bundle and cannot import this
// extension-host module, so this test pins the numeric contract on both sides.
const REASONING_RENDER_INTERVAL_MS = 120

describe("streaming render interval contract", () => {
	it("keeps the host post interval equal to the webview reasoning throttle window", () => {
		expect(PARTIAL_MESSAGE_UPDATE_INTERVAL_MS).toBe(REASONING_RENDER_INTERVAL_MS)
	})
})
