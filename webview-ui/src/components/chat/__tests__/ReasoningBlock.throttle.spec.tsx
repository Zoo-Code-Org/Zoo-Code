import React from "react"

import { render } from "@/utils/test-utils"

import { REASONING_RENDER_INTERVAL_MS, ReasoningBlock } from "../ReasoningBlock"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, opts?: { count?: number }) => (opts?.count !== undefined ? `${key}:${opts.count}` : key),
	}),
}))

vi.mock("@src/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ reasoningBlockCollapsed: false }),
}))

const mdSpy = vi.hoisted(() => ({ renders: 0 }))

vi.mock("@src/components/common/MarkdownBlock", () => ({
	default: ({ markdown }: { markdown?: string }) => {
		mdSpy.renders += 1
		return <div data-testid="md">{markdown}</div>
	},
}))

const renderBlock = (content: string, partial: boolean) =>
	render(<ReasoningBlock content={content} ts={1} isStreaming={partial} isLast={true} />)

describe("ReasoningBlock streaming render throttle", () => {
	beforeEach(() => {
		mdSpy.renders = 0
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("parses markdown at most once per tick window while streaming", () => {
		const { rerender } = renderBlock("chunk-1", true)
		rerender(<ReasoningBlock content="chunk-2" ts={1} isStreaming={true} isLast={true} />)
		rerender(<ReasoningBlock content="chunk-3" ts={1} isStreaming={true} isLast={true} />)

		// Host posts arrive every 120ms. Three rapid posts must not parse three times.
		expect(mdSpy.renders).toBe(1)
	})

	it("delivers the latest held text after the window opens", () => {
		const { rerender, getByTestId } = renderBlock("chunk-1", true)
		rerender(<ReasoningBlock content="chunk-2" ts={1} isStreaming={true} isLast={true} />)
		rerender(<ReasoningBlock content="chunk-3" ts={1} isStreaming={true} isLast={true} />)

		vi.advanceTimersByTime(120)
		rerender(<ReasoningBlock content="chunk-3" ts={1} isStreaming={true} isLast={true} />)

		expect(getByTestId("md").textContent).toContain("chunk-3")
		expect(mdSpy.renders).toBe(2)
	})

	it("renders completed text immediately and in full", () => {
		const { rerender, getByTestId } = renderBlock("chunk-1", true)
		rerender(<ReasoningBlock content="final text" ts={1} isStreaming={false} isLast={true} />)

		expect(getByTestId("md").textContent).toContain("final text")
	})

	it("shows the completed markdown when streaming ends after held text", () => {
		const { rerender, getByTestId } = renderBlock("chunk-1", true)
		rerender(<ReasoningBlock content="chunk-2" ts={1} isStreaming={true} isLast={true} />)
		rerender(<ReasoningBlock content="chunk-2" ts={1} isStreaming={false} isLast={true} />)

		expect(getByTestId("md").textContent).toContain("chunk-2")
	})

	it("keeps the elapsed timer from re-parsing markdown", () => {
		const { getByTestId } = renderBlock("chunk-1", true)
		const before = mdSpy.renders

		vi.advanceTimersByTime(3000)

		expect(mdSpy.renders).toBe(before)
		expect(getByTestId("md").textContent).toContain("chunk-1")
	})

	it("pins the webview throttle window to the host post interval", () => {
		// Host side (StreamingRenderInterval.spec.ts) pins PARTIAL_MESSAGE_UPDATE_INTERVAL_MS to 120.
		expect(REASONING_RENDER_INTERVAL_MS).toBe(120)
	})

	it("does no parse work after unmount with an open window", () => {
		const { unmount } = renderBlock("chunk-1", true)
		const before = mdSpy.renders

		unmount()
		vi.advanceTimersByTime(120)

		expect(mdSpy.renders).toBe(before)
	})
})
