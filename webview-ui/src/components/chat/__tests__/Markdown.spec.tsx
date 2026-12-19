import { fireEvent, render, screen, act } from "@/utils/test-utils"

import { Markdown } from "../Markdown"

const mockCopyWithFeedback = vi.fn().mockResolvedValue(true)
let mockShowCopyFeedback = false

vi.mock("@src/utils/clipboard", () => ({
	useCopyToClipboard: () => ({
		showCopyFeedback: mockShowCopyFeedback,
		copyWithFeedback: mockCopyWithFeedback,
	}),
}))

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, defaultValue?: string) => defaultValue ?? key,
	}),
}))

describe("Markdown", () => {
	beforeEach(() => {
		mockShowCopyFeedback = false
		mockCopyWithFeedback.mockClear()
	})

	it("renders a non-overlapping copy button below completed markdown", async () => {
		const { container } = render(<Markdown markdown="Hello world" />)
		const button = screen.getByRole("button", { name: "chat:copyAsMarkdown" })
		expect(button).toBeInTheDocument()
		expect(container.querySelector('[style*="position: absolute"]')).toBeNull()

		await act(async () => {
			fireEvent.click(button)
		})
		expect(mockCopyWithFeedback).toHaveBeenCalledWith("Hello world", expect.any(Object))
	})

	it("hides copy button when partial or showCopyButton is false", () => {
		const { rerender } = render(<Markdown markdown="Streaming..." partial />)
		expect(screen.queryByRole("button", { name: "chat:copyAsMarkdown" })).toBeNull()

		rerender(<Markdown markdown="Done" showCopyButton={false} />)
		expect(screen.queryByRole("button", { name: "chat:copyAsMarkdown" })).toBeNull()
	})
})
