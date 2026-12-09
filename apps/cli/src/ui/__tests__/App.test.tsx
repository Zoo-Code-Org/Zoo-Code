import { act } from "react"
import { render } from "ink-testing-library"
import { providerIdentifiers } from "@roo-code/types"

import { App, type TUIAppProps } from "../App.js"
import { toFileResult } from "../components/autocomplete/index.js"
import { useCLIStore } from "../store.js"
import { useUIStateStore } from "../stores/uiStateStore.js"
import { useToastStore } from "../hooks/useToast.js"
import { FOLLOWUP_TIMEOUT_SECONDS } from "../../types/constants.js"

// ink-testing-library does not set the flag act() requires in React 19.
declare global {
	var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// The extension host and the task flow are outside this test. Only the render
// tree of the input area is under test. The countdown hook stays real: the
// followup tests must see countdown updates and automatic submission
// (PR #2851 round 2).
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

const { handleSubmitMock } = vi.hoisted(() => ({
	handleSubmitMock: vi.fn(),
}))

vi.mock("../hooks/useTaskSubmit.js", () => ({
	useTaskSubmit: () => ({
		handleSubmit: handleSubmitMock,
		handleApprove: vi.fn(),
		handleReject: vi.fn(),
	}),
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

const mountedApps: Array<ReturnType<typeof render>> = []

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
	const instance = render(<App {...props} />)
	mountedApps.push(instance)
	return instance
}

function showCopyToast(): void {
	useToastStore.getState().addToast(COPY_TOAST, "success")
}

function showFollowupAsk(): void {
	useCLIStore.setState({
		pendingAsk: {
			id: "ask-1",
			type: "followup",
			content: FOLLOWUP_QUESTION,
			suggestions: [{ answer: "Yes" }, { answer: "No" }],
		},
	})
}

// React schedules store-driven re-renders on the microtask queue; two turns
// let ink commit the new frame before the assertion reads it.
async function flushRender(): Promise<void> {
	await Promise.resolve()
	await Promise.resolve()
}

afterEach(() => {
	// useToast and useGlobalInput clear their timers on unmount only, so a
	// surviving timer could change a shared store during a later test
	// (PR #2851 round 2).
	for (const instance of mountedApps.splice(0)) {
		instance.unmount()
	}
})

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
		showFollowupAsk()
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

describe("App followup countdown", () => {
	beforeEach(() => {
		useToastStore.getState().clearToasts()
		useUIStateStore.getState().resetUIState()
		useCLIStore.setState({ messages: [], pendingAsk: null, isLoading: false, currentTodos: [], error: null })
		handleSubmitMock.mockClear()
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("auto-selects the first suggestion when the visible countdown expires", async () => {
		showFollowupAsk()
		const { lastFrame } = renderApp()
		await flushRender()

		// The countdown ticks down while the user can see it.
		await act(async () => {
			vi.advanceTimersByTime((FOLLOWUP_TIMEOUT_SECONDS - 1) * 1000)
		})
		expect(lastFrame()).toContain("Auto-select in 1s")
		expect(handleSubmitMock).not.toHaveBeenCalled()

		await act(async () => {
			vi.advanceTimersByTime(1000)
		})
		expect(handleSubmitMock).toHaveBeenCalledTimes(1)
		expect(handleSubmitMock).toHaveBeenCalledWith("Yes")
		expect(lastFrame()).not.toContain("Auto-select in")
	})

	it("holds the countdown while a toast hides its row and submits after the row returns", async () => {
		showFollowupAsk()
		const { lastFrame } = renderApp()
		await flushRender()

		await act(async () => {
			vi.advanceTimersByTime((FOLLOWUP_TIMEOUT_SECONDS - 2) * 1000)
		})
		expect(lastFrame()).toContain("Auto-select in 2s")
		expect(handleSubmitMock).not.toHaveBeenCalled()

		await act(async () => {
			showCopyToast()
		})
		expect(lastFrame()).toContain(COPY_TOAST)

		// The toast lives 3 s; the countdown may not expire under it.
		await act(async () => {
			vi.advanceTimersByTime(2999)
		})
		expect(handleSubmitMock).not.toHaveBeenCalled()
		expect(lastFrame()).toContain(COPY_TOAST)

		await act(async () => {
			vi.advanceTimersByTime(1)
		})
		expect(lastFrame()).not.toContain(COPY_TOAST)
		// The countdown held at 2 s under the toast; it did not expire unseen.
		expect(lastFrame()).toContain("Auto-select in 2s")

		await act(async () => {
			vi.advanceTimersByTime(2000)
		})
		expect(handleSubmitMock).toHaveBeenCalledTimes(1)
		expect(handleSubmitMock).toHaveBeenCalledWith("Yes")
	})
})
