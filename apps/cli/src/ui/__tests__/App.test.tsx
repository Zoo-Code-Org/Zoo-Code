import { act } from "react"
import { render } from "ink-testing-library"
import { providerIdentifiers } from "@roo-code/types"

import { App, type TUIAppProps } from "../App.js"
import { toFileResult } from "../components/autocomplete/index.js"
import { useCLIStore } from "../store.js"
import { useUIStateStore } from "../stores/uiStateStore.js"
import { useToastStore } from "../hooks/useToast.js"

// ink-testing-library does not set the flag act() requires in React 19.
declare global {
	var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// The extension host is the process boundary of this test. The hook that owns
// the host connection is mocked here, with a sendToExtension that records
// every message. Everything above it runs real: message handlers, task
// submit, picker handlers and the countdown. A followup answer must reach
// this boundary as an askResponse message (PR #2851 round 2).
const { sentMessages } = vi.hoisted(() => ({ sentMessages: [] as unknown[] }))

vi.mock("../hooks/useExtensionHost.js", () => ({
	useExtensionHost: () => ({
		sendToExtension: (msg: unknown) => {
			sentMessages.push(msg)
		},
		runTask: vi.fn(async () => {}),
		cleanup: vi.fn(async () => {}),
	}),
}))

const COPY_TOAST = "Copied last response to clipboard"
const TODO_CONTENT = "Implement core logic"
const FOLLOWUP_QUESTION = "What should happen next?"

const mountedApps: Array<ReturnType<typeof render>> = []

function renderApp(): ReturnType<typeof render> & { sent: Array<Record<string, unknown>> } {
	sentMessages.length = 0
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
	return { ...instance, sent: sentMessages as Array<Record<string, unknown>> }
}

type AskResponse = { type: "askResponse"; askResponse: string; text?: string }

function askResponses(sent: Array<Record<string, unknown>>): AskResponse[] {
	return sent.filter((msg): msg is AskResponse => msg.type === "askResponse")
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
	})

	it("auto-selects the first suggestion when the visible countdown expires", async () => {
		showFollowupAsk()
		const { lastFrame, sent } = renderApp()
		await flushRender()

		// The visible counter ticks down while the user can see it. The hook
		// starts at FOLLOWUP_TIMEOUT_SECONDS; pin the counter near expiry so
		// the wall-clock wait stays short.
		expect(lastFrame()).toContain("Auto-select in")
		useUIStateStore.getState().setCountdownSeconds(3)
		await vi.waitFor(() => expect(lastFrame()).toContain("Auto-select in 1s"), { timeout: 8000, interval: 100 })
		expect(askResponses(sent)).toEqual([])

		// The real submission flow reaches the host boundary with the first
		// suggestion and clears the pending ask.
		await vi.waitFor(() => expect(askResponses(sent)).toHaveLength(1), { timeout: 8000, interval: 100 })
		expect(askResponses(sent)).toEqual([{ type: "askResponse", askResponse: "messageResponse", text: "Yes" }])
		expect(useCLIStore.getState().pendingAsk).toBeNull()
		expect(lastFrame()).not.toContain("Auto-select in")
	})

	it("holds the countdown while a toast hides its row and submits after the row returns", async () => {
		showFollowupAsk()
		const { lastFrame, sent } = renderApp()
		await flushRender()
		// The finding's scenario: Ctrl+O lands with two seconds remaining.
		useUIStateStore.getState().setCountdownSeconds(2)
		await vi.waitFor(() => expect(lastFrame()).toContain("Auto-select in 2s"), { timeout: 8000, interval: 100 })
		expect(askResponses(sent)).toEqual([])

		// A toast replaces the hint row. The toast lives 4 s, longer than the
		// two remaining ticks, so an unpaced countdown would submit under it.
		act(() => {
			useToastStore.getState().addToast(COPY_TOAST, "success", 4000)
		})
		expect(lastFrame()).toContain(COPY_TOAST)

		// While the row is hidden the counter holds: two unpaced ticks would
		// have submitted by now, so 2.5 s of silence proves the hold. The
		// hint row shows the toast, so the held value is read from the store.
		await new Promise((resolve) => setTimeout(resolve, 2500))
		expect(askResponses(sent)).toEqual([])
		expect(lastFrame()).toContain(COPY_TOAST)
		expect(useUIStateStore.getState().countdownSeconds).toBe(2)

		// The toast clears; the counter resumes at the held value and the
		// real submission flow reaches the host boundary. A resumed tick may
		// already have counted 2 down to 1 before the poll lands.
		await vi.waitFor(() => expect(lastFrame()).not.toContain(COPY_TOAST), { timeout: 6000, interval: 100 })
		expect(lastFrame()).toMatch(/Auto-select in [12]s/)
		await vi.waitFor(() => expect(askResponses(sent)).toHaveLength(1), { timeout: 8000, interval: 100 })
		expect(askResponses(sent)).toEqual([{ type: "askResponse", askResponse: "messageResponse", text: "Yes" }])
		expect(useCLIStore.getState().pendingAsk).toBeNull()
	})
})
