import { fireEvent, render, screen } from "@/utils/test-utils"

import CodeAccordion from "../CodeAccordion"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		// Echo keys so assertions fail if the component renders hardcoded English instead of calling t()
		t: (key: string, options?: Record<string, unknown>) =>
			key === "chat:codeAccordion.openFileAriaLabel" ? `${key} ${JSON.stringify(options)}` : key,
	}),
}))

vi.mock("@src/components/common/CodeBlock", () => ({
	default: () => null,
}))

describe("CodeAccordion", () => {
	it("renders the translated open-file aria label when a jump-to-file handler is provided", () => {
		render(
			<CodeAccordion
				path="src/example.ts"
				code="const x = 1"
				language="typescript"
				isExpanded={false}
				onToggleExpand={() => {}}
				onJumpToFile={() => {}}
			/>,
		)

		expect(
			screen.getByLabelText(`chat:codeAccordion.openFileAriaLabel ${JSON.stringify({ path: "src/example.ts" })}`),
		).toBeInTheDocument()
	})

	it("renders the translated user-edits label for feedback", () => {
		render(
			<CodeAccordion
				code="const x = 1"
				language="typescript"
				isExpanded={false}
				isFeedback={true}
				onToggleExpand={() => {}}
			/>,
		)

		expect(screen.getByText("chat:codeAccordion.userEdits")).toBeInTheDocument()
	})

	it("opens editor diff when clicking a file-row while keeping inline toggle on its chevron button", () => {
		const onOpenDiff = vi.fn()
		const onToggleExpand = vi.fn()

		render(
			<CodeAccordion
				path="src/example.ts"
				code="+added"
				language="diff"
				variant="file-row"
				isExpanded={false}
				onOpenDiff={onOpenDiff}
				onToggleExpand={onToggleExpand}
			/>,
		)

		fireEvent.click(screen.getByText("example.ts"))
		expect(onOpenDiff).toHaveBeenCalledTimes(1)
		expect(onToggleExpand).not.toHaveBeenCalled()

		fireEvent.click(screen.getByLabelText("chat:fileChangesInConversation.toggleInlineDiff"))
		expect(onToggleExpand).toHaveBeenCalledTimes(1)
		expect(onOpenDiff).toHaveBeenCalledTimes(1)
	})
})
