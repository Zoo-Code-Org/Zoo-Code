import { render } from "ink-testing-library"
import { describe, expect, it } from "vitest"

import { TerminalSizeProvider } from "../../hooks/index.js"
import Header, { type HeaderProps } from "../Header.js"

function baseProps(): HeaderProps {
	return {
		workspacePath: "/tmp/workspace",
		extensionPath: "/tmp/extension",
		provider: "flag-provider",
		model: "flag-model",
		reasoningEffort: "medium",
		mode: "code",
		nonInteractive: false,
		ephemeral: false,
		debug: false,
		exitOnComplete: false,
		version: "0.1.17",
		tokenUsage: null,
		contextWindow: undefined,
	} satisfies HeaderProps
}

function renderHeader(props: HeaderProps) {
	return render(
		<TerminalSizeProvider>
			<Header {...props} />
		</TerminalSizeProvider>,
	)
}

describe("Header", () => {
	it("shows the identity props it is given", () => {
		const props = { ...baseProps(), provider: "profile-provider", model: "profile-model", reasoningEffort: "low" }

		const { lastFrame } = renderHeader(props)

		expect(lastFrame()).toContain("profile-provider: profile-model [low]")
	})

	it("shows the mode line with the flag identity", () => {
		const { lastFrame } = renderHeader(baseProps())

		expect(lastFrame()).toContain("flag-provider: flag-model [medium]")
		expect(lastFrame()).toContain("mode: code")
	})

	it("hides the YOLO marker in interactive mode", () => {
		const { lastFrame } = renderHeader(baseProps())

		expect(lastFrame()).not.toContain("(YOLO)")
	})

	it("shows the YOLO marker in non-interactive mode", () => {
		const props = { ...baseProps(), nonInteractive: true }

		const { lastFrame } = renderHeader(props)

		expect(lastFrame()).toContain("mode: code (YOLO)")
	})
})
