import React from "react"
import { fireEvent, render, screen } from "@/utils/test-utils"
import { describe, expect, it, vi } from "vitest"

import { BrowserActionToolBlock } from "../BrowserActionToolBlock"

vi.mock("../../common/Thumbnails", () => ({
	default: ({ images }: { images: string[] }) => <div data-testid="browser-thumbnails">{images.length} image(s)</div>,
}))

describe("BrowserActionToolBlock", () => {
	const t = (key: string, options?: Record<string, unknown>) =>
		options?.action ? `${key}:${String(options.action)}` : key

	it("renders browser ask title, masked detail, thumbnails, and toggles logs", () => {
		const onToggleExpand = vi.fn()
		const { rerender } = render(
			<BrowserActionToolBlock
				tool={{
					tool: "browserAction",
					action: "fill",
					text: "••• (6 chars)",
					logs: "[console.log] submitted",
				}}
				isAsk={true}
				images={["data:image/jpeg;base64,ZmFrZQ=="]}
				isExpanded={false}
				onToggleExpand={onToggleExpand}
				headerStyle={{ display: "flex" }}
				t={t}
			/>,
		)

		expect(screen.getByText("chat:browser.wantsTo:chat:browser.actions.fill")).toBeInTheDocument()
		expect(screen.getByText("••• (6 chars)")).toBeInTheDocument()
		expect(screen.getByTestId("browser-thumbnails")).toHaveTextContent("1 image(s)")
		expect(screen.queryByText("[console.log] submitted")).not.toBeInTheDocument()

		fireEvent.click(screen.getByText("••• (6 chars)"))
		expect(onToggleExpand).toHaveBeenCalledTimes(1)

		rerender(
			<BrowserActionToolBlock
				tool={{
					tool: "browserAction",
					action: "fill",
					text: "••• (6 chars)",
					logs: "[console.log] submitted",
				}}
				isAsk={false}
				images={["data:image/jpeg;base64,ZmFrZQ=="]}
				isExpanded={true}
				onToggleExpand={onToggleExpand}
				headerStyle={{ display: "flex" }}
				t={t}
			/>,
		)

		expect(screen.getByText("chat:browser.did:chat:browser.actions.fill")).toBeInTheDocument()
		expect(screen.getByText("[console.log] submitted")).toBeInTheDocument()
	})
})
