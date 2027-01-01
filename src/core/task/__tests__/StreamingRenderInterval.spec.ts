import { PARTIAL_MESSAGE_UPDATE_INTERVAL_MS } from "../Task"

// The webview reasoning throttle uses the same interval as the host partial posts.
// REASONING_RENDER_INTERVAL_MS lives in the webview bundle and cannot import this
// extension-host module. This test pins the host side to 120. A webview-side test
// (ReasoningBlock.throttle.spec.tsx) imports the real webview constant and pins it
// to the same value. Together they enforce the pair.
const WEBVIEW_REASONING_RENDER_INTERVAL_MS = 120

describe("streaming render interval contract", () => {
	it("keeps the host post interval at the shared throttle window", () => {
		expect(PARTIAL_MESSAGE_UPDATE_INTERVAL_MS).toBe(WEBVIEW_REASONING_RENDER_INTERVAL_MS)
	})
})
