// Issue #1335 (stacked on #1954 / PR for ChatAskStreaming):
// the auto-approval limit warning parsed its message text with an
// unguarded JSON.parse in the render body. A malformed or stale
// persisted text threw during render and took the panel down.
// The host emits valid JSON today; this test drives the corrupt
// text a stale history can carry, through the real component.
//
// Invariant under test (ChatAskStreaming.tla, PanelStaysUp):
// - a warning push with a malformed text keeps the panel rendered
//   and falls back to the default requests wording,
// - a valid cost text still selects the cost wording.

import React from "react"
import { render, screen } from "@/utils/test-utils"

import type { ClineMessage } from "@roo-code/types"

import { AutoApprovedRequestLimitWarning } from "../AutoApprovedRequestLimitWarning"

vi.mock("@src/utils/vscode", () => ({
	vscode: { postMessage: vi.fn() },
}))

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("react-i18next", () => ({
	Trans: ({ i18nKey, children }: { i18nKey: string; children?: React.ReactNode }) => <>{children || i18nKey}</>,
}))

const warningMessage = (text?: string): ClineMessage =>
	({
		ts: 42,
		type: "ask",
		ask: "auto_approval_max_req_reached",
		text,
	}) as ClineMessage

describe("AutoApprovedRequestLimitWarning malformed text containment", () => {
	it("renders with the default requests wording on a malformed text", () => {
		render(<AutoApprovedRequestLimitWarning message={warningMessage("{not json")} />)

		expect(screen.getByText("ask.autoApprovedRequestLimitReached.title")).toBeTruthy()
		expect(screen.getByText("ask.autoApprovedRequestLimitReached.description")).toBeTruthy()
	})

	it("renders with the default requests wording on an empty text", () => {
		render(<AutoApprovedRequestLimitWarning message={warningMessage("")} />)

		expect(screen.getByText("ask.autoApprovedRequestLimitReached.title")).toBeTruthy()
	})

	it("renders with the default requests wording when the text is missing", () => {
		render(<AutoApprovedRequestLimitWarning message={warningMessage(undefined)} />)

		expect(screen.getByText("ask.autoApprovedRequestLimitReached.title")).toBeTruthy()
	})

	it("keeps the cost wording on a valid cost text", () => {
		render(<AutoApprovedRequestLimitWarning message={warningMessage('{"count":"1.00","type":"cost"}')} />)

		expect(screen.getByText("ask.autoApprovedCostLimitReached.title")).toBeTruthy()
		expect(screen.getByText("ask.autoApprovedCostLimitReached.description")).toBeTruthy()
	})

	it("keeps the requests wording on a valid requests text", () => {
		render(<AutoApprovedRequestLimitWarning message={warningMessage('{"count":50,"type":"requests"}')} />)

		expect(screen.getByText("ask.autoApprovedRequestLimitReached.title")).toBeTruthy()
	})
})
