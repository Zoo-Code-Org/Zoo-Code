import { act, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { InProgressRow } from "../context-management/InProgressRow"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) =>
			key === "chat:contextManagement.condensation.inProgress"
				? "Condensing context..."
				: "Truncating context...",
	}),
}))

describe("InProgressRow", () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it("shows elapsed time from the recorded start", () => {
		vi.useFakeTimers()
		const now = 1_000_000
		vi.setSystemTime(now)

		render(<InProgressRow eventType="condense_context" startedAt={now - 5000} />)

		expect(screen.getByText("Condensing context... 5s")).toBeInTheDocument()
	})

	it("ticks every second while the operation is running", () => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000_000)

		render(<InProgressRow eventType="condense_context" startedAt={1_000_000} />)
		expect(screen.getByText("Condensing context...")).toBeInTheDocument()

		act(() => {
			vi.advanceTimersByTime(3000)
		})
		expect(screen.getByText("Condensing context... 3s")).toBeInTheDocument()
	})

	it("formats minute-long waits", () => {
		vi.useFakeTimers()
		const now = 1_000_000
		vi.setSystemTime(now)

		render(<InProgressRow eventType="sliding_window_truncation" startedAt={now - 83_000} />)

		expect(screen.getByText("Truncating context... 1m 23s")).toBeInTheDocument()
	})
})
