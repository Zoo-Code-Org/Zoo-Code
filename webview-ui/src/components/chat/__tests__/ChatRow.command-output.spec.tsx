import React from "react"

import { fireEvent, renderWithExtensionState, screen } from "@/utils/test-utils"

import { ChatRowContent } from "../ChatRow"

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
	Trans: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
	initReactI18next: { type: "3rdParty", init: () => {} },
}))

const renderRead = (text: string, isExpanded = false, onToggleExpand = vi.fn()) =>
	renderWithExtensionState(
		<ChatRowContent
			message={{ type: "say", say: "tool", ts: 10, text }}
			isExpanded={isExpanded}
			isLast={false}
			isStreaming={false}
			onToggleExpand={onToggleExpand}
		/>,
	)

describe("command output read display", () => {
	it("keeps an individual read's range visible", () => {
		renderRead(JSON.stringify({ tool: "readCommandOutput", readStart: 0, readEnd: 5300, totalBytes: 12000 }))

		expect(screen.getByText("(0 B - 5.2 KB of 11.7 KB)")).toBeInTheDocument()
	})

	it("shows the total size for an older read with no range", () => {
		renderRead(JSON.stringify({ tool: "readCommandOutput", totalBytes: 1024 }))

		expect(screen.getByText("(1.0 KB)")).toBeInTheDocument()
	})

	it("formats byte, kibibyte and mebibyte boundaries in a single read", () => {
		renderRead(JSON.stringify({ tool: "readCommandOutput", readStart: 1023, readEnd: 1024, totalBytes: 1048576 }))
		expect(screen.getByText("(1023 B - 1.0 KB of 1.0 MB)")).toBeInTheDocument()
	})

	it("shows a zero-match search in an individual read", () => {
		renderRead(JSON.stringify({ tool: "readCommandOutput", searchPattern: "absent", matchCount: 0 }))
		expect(screen.getByText('(search: "absent" · 0 matches)')).toBeInTheDocument()
	})

	it("can render a read with no byte metadata", () => {
		renderRead(JSON.stringify({ tool: "readCommandOutput" }))

		expect(screen.getByText("chat:readCommandOutput.title")).toBeInTheDocument()
		expect(screen.queryByText(/\(/)).not.toBeInTheDocument()
	})

	it("collapses grouped reads and reveals each range on demand", () => {
		const onToggleExpand = vi.fn()
		const message = JSON.stringify({
			tool: "readCommandOutput",
			batchCommandOutputReads: [
				{ readStart: 0, readEnd: 5300, totalBytes: 12000 },
				{ readStart: 5300, readEnd: 8000, totalBytes: 12000 },
			],
		})
		renderRead(message, false, onToggleExpand)

		const toggle = screen.getByRole("button", { name: "chat:readCommandOutput.title ×2" })
		expect(toggle).toHaveAttribute("aria-expanded", "false")
		expect(screen.queryByText("0 B - 5.2 KB of 11.7 KB")).not.toBeInTheDocument()
		fireEvent.click(toggle)
		expect(onToggleExpand).toHaveBeenCalledWith(10)
	})

	it.each([
		{ reads: [], expected: "(2.0 KB)" },
		{ reads: [{ searchPattern: "warning", matchCount: 1 }], expected: '(search: "warning" · 1 match)' },
	])("uses the individual display for $reads", ({ reads, expected }) => {
		renderRead(JSON.stringify({ tool: "readCommandOutput", totalBytes: 2048, batchCommandOutputReads: reads }))
		expect(screen.getByText(expected)).toBeInTheDocument()
		expect(screen.queryByRole("button", { name: /readCommandOutput.title/ })).not.toBeInTheDocument()
	})

	it("shows grouped sizes without a full range and omits an unknown match count", () => {
		renderRead(
			JSON.stringify({
				tool: "readCommandOutput",
				batchCommandOutputReads: [{ readEnd: 1024, totalBytes: 2048 }, { searchPattern: "missing" }],
			}),
			true,
		)
		expect(screen.getByText("2.0 KB")).toBeInTheDocument()
		expect(screen.getByText('search: "missing"')).toBeInTheDocument()
	})

	it("uses available metadata for each partial read descriptor", () => {
		renderRead(
			JSON.stringify({
				tool: "readCommandOutput",
				batchCommandOutputReads: [
					{ readStart: 0, totalBytes: 4096 },
					{ readStart: 0, readEnd: 512 },
					{ searchPattern: "literal", matchCount: 1 },
				],
			}),
			true,
		)
		const items = screen.getAllByRole("listitem")
		expect(items[0]).toHaveTextContent("4.0 KB")
		expect(items[1]).toBeEmptyDOMElement()
		expect(items[2]).toHaveTextContent(/literal.+1 match$/)
	})

	it("shows every grouped read when expanded", () => {
		const message = JSON.stringify({
			tool: "readCommandOutput",
			batchCommandOutputReads: [
				{ readStart: 0, readEnd: 5300, totalBytes: 12000 },
				{ searchPattern: "failed", matchCount: 2 },
			],
		})
		renderRead(message, true)

		expect(screen.getByText("0 B - 5.2 KB of 11.7 KB")).toBeInTheDocument()
		expect(screen.getByText('search: "failed" · 2 matches')).toBeInTheDocument()
		expect(screen.getByRole("button", { name: "chat:readCommandOutput.title ×2" })).toHaveAttribute(
			"aria-expanded",
			"true",
		)
	})
})
