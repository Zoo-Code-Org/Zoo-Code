import { render } from "ink-testing-library"
import { providerIdentifiers } from "@roo-code/types"

import { App, type TUIAppProps } from "../App.js"
import { toFileResult } from "../components/autocomplete/index.js"
import { useCLIStore } from "../store.js"
import { useUIStateStore } from "../stores/uiStateStore.js"
import { useToastStore } from "../hooks/useToast.js"

// The extension host and the task flow are outside this test. Only the render
// tree of the input area is under test.
vi.mock("../hooks/useExtensionHost.js", () => ({
	useExtensionHost: () => ({ sendToExtension: null, runTask: vi.fn(), cleanup: vi.fn(async () => {}) }),
}))

vi.mock("../hooks/useMessageHandlers.js", () => ({
	useMessageHandlers: () => ({
		handleExtensionMessage: vi.fn(),
		seenMessageIds: { current: new Set<string>() },
		pendingCommandRef: { current: null },
		firstTextMessageSkipped: { current: false },
	}),
}))

vi.mock("../hooks/useTaskSubmit.js", () => ({
	useTaskSubmit: () => ({ handleSubmit: vi.fn(), handleApprove: vi.fn(), handleReject: vi.fn() }),
}))

vi.mock("../hooks/useFollowupCountdown.js", () => ({
	useFollowupCountdown: () => ({ cancelCountdown: vi.fn() }),
}))

vi.mock("../hooks/usePickerHandlers.js", () => ({
	usePickerHandlers: () => ({
		handlePickerStateChange: vi.fn(),
		handlePickerSelect: vi.fn(),
		handlePickerClose: vi.fn(),
		handlePickerIndexChange: vi.fn(),
	}),
}))

const COPY_TOAST = "Copied last response to clipboard"
const TODO_CONTENT = "Implement core logic"
const FOLLOWUP_QUESTION = "What should happen next?"

function renderApp(): ReturnType<typeof render> {
	const props = {
		createExtensionHost: vi.fn(),
		version: "test",
		mode: "code",
		provider: providerIdentifiers.anthropic,
		model: "test-model",
		workspacePath: "/tmp/workspace",
		extensionPath: "/tmp/extension",
		ephemeral: false,
		debug: false,
		exitOnComplete: false,
	} satisfies TUIAppProps
	return render(<App {...props} />)
}

function showCopyToast(): void {
	useToastStore.getState().addToast(COPY_TOAST, "success")
}

describe("App copy feedback in the views that replace the status bar", () => {
	beforeEach(() => {
		useToastStore.getState().clearToasts()
		useUIStateStore.getState().resetUIState()
		useCLIStore.setState({ messages: [], pendingAsk: null, isLoading: false, currentTodos: [], error: null })
	})

	it("shows the toast in the status bar of the plain input view", () => {
		showCopyToast()

		const { lastFrame } = renderApp()

		expect(lastFrame()).toContain(COPY_TOAST)
	})

	it("shows the toast in place of the close hint while the TODO viewer is open", () => {
		useCLIStore.setState({ currentTodos: [{ id: "1", content: TODO_CONTENT, status: "in_progress" }] })
		useUIStateStore.setState({ showTodoViewer: true })
		showCopyToast()

		const { lastFrame } = renderApp()
		const output = lastFrame()

		// The view stays open and its hint row shows the copy feedback.
		expect(output).toContain(TODO_CONTENT)
		expect(output).toContain(COPY_TOAST)
		expect(output).not.toContain("Ctrl+T to close")
	})

	it("keeps the TODO close hint when no toast is active", () => {
		useCLIStore.setState({ currentTodos: [{ id: "1", content: TODO_CONTENT, status: "in_progress" }] })
		useUIStateStore.setState({ showTodoViewer: true })

		const { lastFrame } = renderApp()

		expect(lastFrame()).toContain("Ctrl+T to close")
	})

	it("shows the toast below the open picker without closing it", () => {
		useUIStateStore.setState({
			pickerState: {
				activeTrigger: null,
				results: [toFileResult({ path: "src/test.ts", type: "file" })],
				selectedIndex: 0,
				isOpen: true,
				isLoading: false,
				triggerInfo: null,
			},
		})
		showCopyToast()

		const { lastFrame } = renderApp()
		const output = lastFrame()

		expect(output).toContain("src/test.ts")
		expect(output).toContain(COPY_TOAST)
	})

	it("shows the toast in place of the suggestion hint while followup suggestions are shown", () => {
		useCLIStore.setState({
			pendingAsk: {
				id: "ask-1",
				type: "followup",
				content: FOLLOWUP_QUESTION,
				suggestions: [{ answer: "Yes" }, { answer: "No" }],
			},
		})
		showCopyToast()

		const { lastFrame } = renderApp()
		const output = lastFrame()

		// The suggestion list stays open and its hint row shows the copy feedback.
		expect(output).toContain(FOLLOWUP_QUESTION)
		expect(output).toContain("Yes")
		expect(output).toContain(COPY_TOAST)
		expect(output).not.toContain("navigate")
	})
})
