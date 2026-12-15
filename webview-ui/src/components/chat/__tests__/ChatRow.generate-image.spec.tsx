import { renderWithExtensionState, screen } from "@/utils/test-utils"
import i18n from "@src/i18n/setup"
import { ChatRowContent } from "../ChatRow"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: i18n.getFixedT("en") }),
}))

it.each([undefined, "/fixtures/reference.png"])(
	"shows the image upload disclosure only with an input (%s)",
	(inputImage) => {
		renderWithExtensionState(
			<ChatRowContent
				message={{
					type: "ask",
					ask: "tool",
					ts: 1,
					text: JSON.stringify({ tool: "generateImage", path: "output.png", content: "Resize", inputImage }),
				}}
				isExpanded={false}
				isLast={true}
				isStreaming={false}
				onToggleExpand={() => {}}
				onSuggestionClick={() => {}}
				onBatchFileResponse={() => {}}
				onFollowUpUnmount={() => {}}
				isFollowUpAnswered={false}
			/>,
		)

		expect(screen.getByText("output.png")).toBeInTheDocument()
		if (inputImage) {
			expect(screen.getByText(inputImage)).toBeInTheDocument()
			expect(screen.getByText(/Send this input image to OpenRouter/)).toBeInTheDocument()
		} else {
			expect(screen.queryByText(/Send this input image to OpenRouter/)).not.toBeInTheDocument()
		}
	},
)
