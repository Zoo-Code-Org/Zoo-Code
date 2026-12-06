// pnpm --filter @roo-code/vscode-webview test src/components/chat/__tests__/ChatView.spec.tsx

import React from "react"
import {
	makeExtensionState,
	mockVscodePostMessage,
	renderWithExtensionState,
	waitFor,
	screen,
	act,
	fireEvent,
} from "@/utils/test-utils"

import { vscode } from "@src/utils/vscode"
import type { SuggestionItem } from "@roo-code/types"

import ChatView, { ChatViewProps } from "../ChatView"

const mockVirtuosoState = vi.hoisted(() => ({
	lastConfig: null as {
		computeItemKey?: (index: number, item: ClineMessage) => React.Key
		defaultItemHeight?: number
		increaseViewportBy?: number | { top?: number; bottom?: number }
	} | null,
	lastData: [] as ClineMessage[],
}))

// Define minimal types needed for testing
interface ClineMessage {
	type: "say" | "ask"
	say?: string
	ask?: string
	ts: number
	text?: string
	partial?: boolean
}

// Mock vscode API
vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

// Mock use-sound hook
const mockPlayFunction = vi.fn()
vi.mock("use-sound", () => ({
	default: vi.fn().mockImplementation(() => {
		return [mockPlayFunction]
	}),
}))

let nextRowInstance = 0

// Mock components that use ESM dependencies
vi.mock("../ChatRow", () => ({
	default: function MockChatRow({
		message,
		onSuggestionClick,
		isFollowUpAnswered,
	}: {
		message: ClineMessage
		onSuggestionClick?: (suggestion: SuggestionItem, event?: React.MouseEvent) => void
		isFollowUpAnswered?: boolean
	}) {
		const [instance] = React.useState(() => ++nextRowInstance)
		if (message.type === "ask" && message.ask === "followup" && message.text) {
			try {
				const followUp = JSON.parse(message.text) as { suggest?: SuggestionItem[] }
				return (
					<div data-testid="chat-row" data-answered={isFollowUpAnswered === true ? "true" : "false"}>
						{followUp.suggest?.map((suggestion) => (
							<button
								key={suggestion.answer}
								type="button"
								data-testid="followup-suggestion"
								onClick={(event) => onSuggestionClick?.(suggestion, event)}>
								{suggestion.answer}
							</button>
						))}
					</div>
				)
			} catch {
				// Fall through to the generic row renderer.
			}
		}

		return (
			<div data-testid="chat-row" data-instance={instance}>
				{JSON.stringify(message)}
			</div>
		)
	},
}))

const mockTaskHeaderState = vi.hoisted(() => ({
	renders: [] as Array<{ taskId?: string; aggregatedCost?: number }>,
}))

vi.mock("../TaskHeader", () => ({
	default: function MockTaskHeader({
		task,
		aggregatedCost,
		handleCondenseContext,
	}: {
		task: ClineMessage
		aggregatedCost?: number
		handleCondenseContext?: (taskId: string) => void
	}) {
		mockTaskHeaderState.renders.push({ taskId: task.text, aggregatedCost })

		return (
			<div
				data-aggregated-cost={aggregatedCost ?? ""}
				data-task-id={task.text}
				data-task-ts={task.ts}
				data-testid="task-header">
				<button data-testid="mock-condense" onClick={() => handleCondenseContext?.("test-task-id")} />
			</div>
		)
	},
}))

vi.mock("../AutoApproveMenu", () => ({
	default: () => null,
}))

// Mock react-virtuoso to render items directly without virtualization
// This allows tests to verify items rendered in the chat list
vi.mock("react-virtuoso", () => ({
	Virtuoso: function MockVirtuoso({
		data,
		itemContent,
		computeItemKey,
		defaultItemHeight,
		increaseViewportBy,
	}: {
		data: ClineMessage[]
		itemContent: (index: number, item: ClineMessage) => React.ReactNode
		computeItemKey?: (index: number, item: ClineMessage) => React.Key
		defaultItemHeight?: number
		increaseViewportBy?: number | { top?: number; bottom?: number }
	}) {
		mockVirtuosoState.lastConfig = {
			computeItemKey,
			defaultItemHeight,
			increaseViewportBy,
		}
		mockVirtuosoState.lastData = data

		return (
			<div data-testid="virtuoso-item-list">
				{data.map((item, index) => (
					<div key={computeItemKey?.(index, item) ?? item.ts} data-testid={`virtuoso-item-${index}`}>
						{itemContent(index, item)}
					</div>
				))}
			</div>
		)
	},
}))

// Mock VersionIndicator - returns null by default to prevent rendering in tests
vi.mock("../../common/VersionIndicator", () => ({
	default: vi.fn(() => null),
}))

// Get the mock function after the module is mocked
const mockVersionIndicator = vi.mocked((await import("../../common/VersionIndicator")).default)

vi.mock("../Announcement", () => ({
	default: function MockAnnouncement({ hideAnnouncement }: { hideAnnouncement: () => void }) {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		const React = require("react")
		return React.createElement(
			"div",
			{ "data-testid": "announcement-modal" },
			React.createElement("div", null, "What's New"),
			React.createElement("button", { onClick: hideAnnouncement }, "Close"),
		)
	},
}))

// Mock QueuedMessages component
vi.mock("../QueuedMessages", () => ({
	QueuedMessages: function MockQueuedMessages({
		queue = [],
		onRemove,
	}: {
		queue?: Array<{ id: string; text: string; images?: string[] }>
		onRemove?: (index: number) => void
		onUpdate?: (index: number, newText: string) => void
	}) {
		if (!queue || queue.length === 0) {
			return null
		}
		return (
			<div data-testid="queued-messages">
				{queue.map((msg, index) => (
					<div key={msg.id}>
						<span>{msg.text}</span>
						<button aria-label="Remove message" onClick={() => onRemove?.(index)}>
							Remove
						</button>
					</div>
				))}
			</div>
		)
	},
}))

// Mock RooTips component
vi.mock("@src/components/welcome/RooTips", () => ({
	default: function MockRooTips() {
		return <div data-testid="roo-tips">Tips content</div>
	},
}))

// Mock RooHero component
vi.mock("@src/components/welcome/RooHero", () => ({
	default: function MockRooHero() {
		return <div data-testid="roo-hero">Hero content</div>
	},
}))

// Mock TelemetryBanner component
vi.mock("../common/TelemetryBanner", () => ({
	default: function MockTelemetryBanner() {
		return null // Don't render anything to avoid interference
	},
}))

// Mock i18n
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, options?: any) => {
			if (key === "chat:versionIndicator.ariaLabel" && options?.version) {
				return `Version ${options.version}`
			}
			return key
		},
	}),
}))

vi.mock("react-i18next", () => ({
	Trans: ({ i18nKey, children }: { i18nKey: string; children?: React.ReactNode }) => {
		return <>{children || i18nKey}</>
	},
}))

interface ChatTextAreaProps {
	onSend: () => void
	inputValue?: string
	setInputValue?: (value: string) => void
	sendingDisabled?: boolean
	placeholderText?: string
	selectedImages?: string[]
	shouldDisableImages?: boolean
	isStreaming?: boolean
	onStop?: () => void
}

const mockInputRef = React.createRef<HTMLInputElement>()
const mockFocus = vi.fn()

vi.mock("../ChatTextArea", () => {
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const mockReact = require("react")

	const ChatTextAreaComponent = mockReact.forwardRef(function MockChatTextArea(
		props: ChatTextAreaProps,
		ref: React.ForwardedRef<{ focus: () => void }>,
	) {
		// Use useImperativeHandle to expose the mock focus method
		mockReact.useImperativeHandle(ref, () => ({
			focus: mockFocus,
		}))

		return (
			<div data-testid="chat-textarea">
				<button data-testid="mock-stop" onClick={() => props.onStop?.()}>
					stop
				</button>
				<input
					ref={mockInputRef}
					type="text"
					value={props.inputValue || ""}
					onChange={(e) => {
						// Use parent's setInputValue if available
						if (props.setInputValue) {
							props.setInputValue(e.target.value)
						}
					}}
					onKeyDown={(e) => {
						// Only call onSend when Enter is pressed (simulating real behavior)
						if (e.key === "Enter" && !e.shiftKey) {
							e.preventDefault()
							props.onSend()
						}
					}}
					data-sending-disabled={props.sendingDisabled}
					data-is-streaming={props.isStreaming}
				/>
			</div>
		)
	})

	return {
		default: ChatTextAreaComponent,
		ChatTextArea: ChatTextAreaComponent, // Export as named export too
	}
})

// Mock VSCode components
vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeButton: function MockVSCodeButton({
		children,
		onClick,
		appearance,
	}: {
		children: React.ReactNode
		onClick?: () => void
		appearance?: string
	}) {
		return (
			<button onClick={onClick} data-appearance={appearance}>
				{children}
			</button>
		)
	},
	VSCodeCheckbox: function MockVSCodeCheckbox({
		children,
		checked,
		onChange,
	}: {
		children: React.ReactNode
		checked?: boolean
		onChange?: (event: React.ChangeEvent<HTMLInputElement>) => void
	}) {
		return (
			<label>
				<input type="checkbox" checked={checked} onChange={onChange} />
				{children}
			</label>
		)
	},
	VSCodeTextField: function MockVSCodeTextField({
		value,
		onInput,
		placeholder,
	}: {
		value?: string
		onInput?: (e: { target: { value: string } }) => void
		placeholder?: string
	}) {
		return (
			<input
				type="text"
				value={value}
				onChange={(e) => onInput?.({ target: { value: e.target.value } })}
				placeholder={placeholder}
			/>
		)
	},
	VSCodeLink: function MockVSCodeLink({ children, href }: { children: React.ReactNode; href?: string }) {
		return <a href={href}>{children}</a>
	},
	VSCodeProgressRing: function MockVSCodeProgressRing() {
		return <div data-testid="vscode-progress-ring" />
	},
}))

// Mock window.postMessage to trigger state hydration
const vscodePostMessageMock = mockVscodePostMessage(vi.mocked(vscode.postMessage))

const mockPostMessage = (state: Record<string, unknown>) => {
	window.postMessage(
		{
			type: "state",
			state: makeExtensionState(state),
		},
		"*",
	)
}

const dispatchExtensionMessage = async (data: Record<string, unknown>) => {
	await act(async () => {
		window.dispatchEvent(new MessageEvent("message", { data }))
	})
}

const dispatchTaskState = async (id: string, taskTs: number, childIds: string[] = []) => {
	await dispatchExtensionMessage({
		type: "state",
		state: makeExtensionState({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: taskTs,
					text: id,
				},
			],
			currentTaskId: id,
			currentTaskItem: {
				id,
				number: 1,
				ts: taskTs,
				task: id,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
				childIds,
			},
		}),
	})
}

const dispatchAggregatedCosts = async (taskId: string, totalCost: number) => {
	await dispatchExtensionMessage({
		type: "taskWithAggregatedCosts",
		text: taskId,
		aggregatedCosts: {
			totalCost,
			ownCost: 1,
			childrenCost: totalCost - 1,
		},
	})
}

const defaultProps: ChatViewProps = {
	isHidden: false,
	showAnnouncement: false,
	hideAnnouncement: () => {},
}

const renderChatView = (props: Partial<ChatViewProps> = {}) => {
	return renderWithExtensionState(<ChatView {...defaultProps} {...props} />)
}

describe("ChatView - Tool Batching Tests", () => {
	beforeEach(() => vi.clearAllMocks())

	it("batches readFile asks separated by an API request row", async () => {
		renderChatView()

		mockPostMessage({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: 1,
					text: "Initial task",
				},
				{
					type: "ask",
					ask: "tool",
					ts: 2,
					text: JSON.stringify({ tool: "readFile", path: "a.ts" }),
				},
				{
					type: "say",
					say: "api_req_started",
					ts: 3,
					text: JSON.stringify({ apiProtocol: "anthropic" }),
				},
				{
					type: "ask",
					ask: "tool",
					ts: 4,
					text: JSON.stringify({ tool: "readFile", path: "b.ts" }),
				},
			],
		})

		await waitFor(() => {
			const toolRows = mockVirtuosoState.lastData.filter(
				(message) => message.type === "ask" && message.ask === "tool",
			)
			const [toolRow] = toolRows

			expect(toolRows).toHaveLength(1)
			expect(toolRow?.text).toContain('"batchFiles"')
			expect(toolRow?.text).toContain('"path":"a.ts"')
			expect(toolRow?.text).toContain('"path":"b.ts"')
		})
	})

	it("shows a repeated assistant preamble once while batching readFile asks", async () => {
		renderChatView()
		const preamble = "I'll read the files now."

		mockPostMessage({
			clineMessages: [
				{ type: "say", say: "task", ts: 1, text: "Read the relevant files." },
				{ type: "say", say: "text", ts: 2, text: preamble },
				{
					type: "ask",
					ask: "tool",
					ts: 3,
					text: JSON.stringify({ tool: "readFile", path: "a.ts" }),
				},
				{ type: "say", say: "text", ts: 4, text: preamble },
				{
					type: "ask",
					ask: "tool",
					ts: 5,
					text: JSON.stringify({ tool: "readFile", path: "b.ts" }),
				},
			],
		})

		await waitFor(() => {
			const textRows = mockVirtuosoState.lastData.filter(
				(message) => message.type === "say" && message.say === "text" && message.text === preamble,
			)
			const toolRows = mockVirtuosoState.lastData.filter(
				(message) => message.type === "ask" && message.ask === "tool",
			)

			expect(textRows).toHaveLength(1)
			expect(toolRows).toHaveLength(1)
			const toolPayload = JSON.parse(toolRows[0]?.text ?? "{}") as { batchFiles?: Array<{ path?: string }> }
			expect(toolPayload.batchFiles?.map(({ path }) => path)).toEqual(["a.ts", "b.ts"])
		})
	})
})

describe("ChatView - Aggregated Costs Lifecycle", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockTaskHeaderState.renders.length = 0
	})

	it("clears cached aggregated costs when switching tasks", async () => {
		const { getByTestId } = renderChatView()

		await dispatchTaskState("task-a", 1_000, ["child-a"])
		await dispatchAggregatedCosts("task-a", 9)

		await waitFor(() => {
			expect(getByTestId("task-header")).toHaveAttribute("data-aggregated-cost", "9")
		})

		// Use the same message timestamp to prove task identity, rather than task.ts,
		// drives the reset.
		await dispatchTaskState("task-b", 1_000)
		await waitFor(() => {
			expect(getByTestId("task-header")).toHaveAttribute("data-task-id", "task-b")
			expect(getByTestId("task-header")).toHaveAttribute("data-aggregated-cost", "")
		})

		await dispatchTaskState("task-a", 1_000, ["child-a"])
		await waitFor(() => {
			expect(getByTestId("task-header")).toHaveAttribute("data-task-id", "task-a")
			expect(getByTestId("task-header")).toHaveAttribute("data-aggregated-cost", "")
		})
	})

	it("rejects a delayed aggregated-cost response from the previous task", async () => {
		const { getByTestId } = renderChatView()

		await dispatchTaskState("task-a", 1_001, ["child-a"])
		await dispatchTaskState("task-b", 2_001)
		await dispatchAggregatedCosts("task-a", 13)

		await waitFor(() => {
			expect(getByTestId("task-header")).toHaveAttribute("data-task-id", "task-b")
			expect(getByTestId("task-header")).toHaveAttribute("data-aggregated-cost", "")
		})

		mockTaskHeaderState.renders.length = 0
		await dispatchTaskState("task-a", 1_001, ["child-a"])

		await waitFor(() => {
			expect(getByTestId("task-header")).toHaveAttribute("data-task-id", "task-a")
			expect(getByTestId("task-header")).toHaveAttribute("data-aggregated-cost", "")
		})

		expect(
			mockTaskHeaderState.renders.some(
				({ taskId, aggregatedCost }) => taskId === "task-a" && aggregatedCost === 13,
			),
		).toBe(false)
	})
})

describe("ChatView - Sound Playing Tests", () => {
	beforeEach(() => vi.clearAllMocks())

	it("plays celebration sound for completion results", async () => {
		renderChatView()

		// First hydrate state with initial task
		mockPostMessage({
			soundEnabled: true, // Enable sound
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
			],
		})

		// Clear any initial calls
		mockPlayFunction.mockClear()

		// Add completion result
		mockPostMessage({
			soundEnabled: true, // Enable sound
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
				{
					type: "ask",
					ask: "completion_result",
					ts: Date.now(),
					text: "Task completed successfully",
					partial: false, // Ensure it's not partial
				},
			],
		})

		// Wait for sound to be played
		await waitFor(() => {
			expect(mockPlayFunction).toHaveBeenCalled()
		})
	})

	it("plays progress_loop sound for api failures", async () => {
		renderChatView()

		// First hydrate state with initial task
		mockPostMessage({
			soundEnabled: true, // Enable sound
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
			],
		})

		// Clear any initial calls
		mockPlayFunction.mockClear()

		// Add API failure
		mockPostMessage({
			soundEnabled: true, // Enable sound
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
				{
					type: "ask",
					ask: "api_req_failed",
					ts: Date.now(),
					text: "API request failed",
					partial: false, // Ensure it's not partial
				},
			],
		})

		// Wait for sound to be played
		await waitFor(() => {
			expect(mockPlayFunction).toHaveBeenCalled()
		})
	})

	it("does not play sound when resuming a task from history", () => {
		renderChatView()

		// Clear any initial calls
		mockPlayFunction.mockClear()

		// Hydrate state with a task that has a resumeTaskId (indicating it's resumed from history)
		mockPostMessage({
			resumeTaskId: "task-123",
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Resumed task",
				},
				{
					type: "ask",
					ask: "tool",
					ts: Date.now(),
					text: JSON.stringify({ tool: "readFile", path: "test.txt" }),
				},
			],
		})

		// Should not play sound when resuming from history
		expect(mockPlayFunction).not.toHaveBeenCalled()
	})

	it("does not play sound when resuming a completed task from history", () => {
		renderChatView()

		// Clear any initial calls
		mockPlayFunction.mockClear()

		// Hydrate state with a completed task that has a resumeTaskId
		mockPostMessage({
			resumeTaskId: "task-123",
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Resumed task",
				},
				{
					type: "ask",
					ask: "completion_result",
					ts: Date.now(),
					text: "Task completed",
				},
			],
		})

		// Should not play sound for completion when resuming from history
		expect(mockPlayFunction).not.toHaveBeenCalled()
	})
})

describe("ChatView - Virtualization Configuration", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockVirtuosoState.lastConfig = null
	})

	it("preserves the row instance when a partial message completes", async () => {
		renderChatView()
		const task: ClineMessage = { type: "say", say: "task", ts: 1, text: "Task" }
		const partial: ClineMessage = { type: "say", say: "text", ts: 2, text: "Streaming", partial: true }
		mockPostMessage({ clineMessages: [task, partial] })
		const row = await screen.findByTestId("chat-row")
		const instance = row.getAttribute("data-instance")
		expect(instance).not.toBeNull()
		await dispatchExtensionMessage({
			type: "messageUpdated",
			clineMessage: { ...partial, text: "Completed", partial: false },
		})
		await waitFor(() => expect(screen.getByTestId("chat-row")).toHaveTextContent("Completed"))
		expect(screen.getByTestId("chat-row").getAttribute("data-instance")).toBe(instance)
	})

	it("keeps the off-screen render buffer tight for chat rows", async () => {
		renderChatView()

		const taskTs = Date.now() - 100
		const rowTs = Date.now()

		mockPostMessage({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: taskTs,
					text: "Initial task",
				},
				{
					type: "say",
					say: "text",
					ts: rowTs,
					text: "Visible row",
				},
			],
		})

		await waitFor(() => {
			expect(mockVirtuosoState.lastConfig).not.toBeNull()
		})

		expect(mockVirtuosoState.lastConfig?.defaultItemHeight).toBe(180)
		expect(mockVirtuosoState.lastConfig?.increaseViewportBy).toEqual({ top: 600, bottom: 800 })
		expect(mockVirtuosoState.lastConfig?.computeItemKey?.(1, { type: "say", ts: rowTs })).toBe(`${rowTs}-1`)
		expect(mockVirtuosoState.lastConfig?.computeItemKey?.(1, { type: "say", ts: rowTs, partial: true })).toBe(
			`${rowTs}-1`,
		)
	})
})

describe("ChatView - Focus Grabbing Tests", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.spyOn(document, "hasFocus").mockReturnValue(false)
	})

	afterEach(() => vi.mocked(document.hasFocus).mockRestore())

	it("does not focus input when mounted or shown while this document is unfocused", async () => {
		vi.useFakeTimers()
		try {
			const { rerender } = renderChatView()
			await act(async () => vi.advanceTimersByTime(100))
			expect(mockFocus).not.toHaveBeenCalled()
			rerender(<ChatView {...defaultProps} isHidden={true} />)
			rerender(<ChatView {...defaultProps} isHidden={false} />)
			await act(async () => vi.advanceTimersByTime(100))
			expect(mockFocus).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	it("does not focus input on passive visibility notifications but preserves explicit focus requests", async () => {
		renderChatView()
		mockFocus.mockClear()
		await dispatchExtensionMessage({ type: "action", action: "didBecomeVisible" })
		expect(mockFocus).not.toHaveBeenCalled()
		await dispatchExtensionMessage({ type: "action", action: "focusInput" })
		expect(mockFocus).toHaveBeenCalledTimes(1)
	})

	it("autofocuses input when the user opens a focused chat", async () => {
		vi.mocked(document.hasFocus).mockReturnValue(true)
		vi.useFakeTimers()
		try {
			renderChatView()
			await act(async () => vi.advanceTimersByTime(100))
			expect(mockFocus).toHaveBeenCalledTimes(1)
			mockFocus.mockClear()
			await dispatchExtensionMessage({ type: "action", action: "didBecomeVisible" })
			expect(mockFocus).toHaveBeenCalledTimes(1)
		} finally {
			vi.useRealTimers()
		}
	})

	it("does not run delayed autofocus after focus moves back to the editor", async () => {
		vi.mocked(document.hasFocus).mockReturnValue(true)
		vi.useFakeTimers()
		try {
			renderChatView()
			vi.mocked(document.hasFocus).mockReturnValue(false)
			await act(async () => vi.advanceTimersByTime(100))
			expect(mockFocus).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	it.each([false, true])("only refocuses re-enabled input when this document has focus=%s", async (hasFocus) => {
		vi.mocked(document.hasFocus).mockReturnValue(hasFocus)
		vi.useFakeTimers()
		try {
			const { getByRole } = renderChatView()
			await dispatchTaskState("background task", 1)
			await dispatchExtensionMessage({ type: "invoke", invoke: "newChat" })
			expect(getByRole("textbox")).toHaveAttribute("data-sending-disabled", "true")
			await act(async () => vi.advanceTimersByTime(100))
			mockFocus.mockClear()
			await dispatchExtensionMessage({ type: "state", state: makeExtensionState({ clineMessages: [] }) })
			expect(getByRole("textbox")).toHaveAttribute("data-sending-disabled", "false")
			await act(async () => vi.advanceTimersByTime(100))
			expect(mockFocus).toHaveBeenCalledTimes(hasFocus ? 1 : 0)
		} finally {
			vi.useRealTimers()
		}
	})

	it("does not grab focus when follow-up question presented", async () => {
		const { getByTestId } = renderChatView()

		// First hydrate state with initial task
		mockPostMessage({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
			],
		})

		// Wait for the component to fully render and settle before clearing mocks
		await waitFor(() => {
			expect(getByTestId("chat-textarea")).toBeInTheDocument()
		})

		// Clear any initial calls after state has settled
		mockFocus.mockClear()

		// Add follow-up question
		mockPostMessage({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
				{
					type: "ask",
					ask: "followup",
					ts: Date.now(),
					text: "Should I continue?",
				},
			],
		})

		// Wait for state update to complete
		await waitFor(() => {
			expect(getByTestId("chat-textarea")).toBeInTheDocument()
		})

		// Should not grab focus for follow-up questions
		expect(mockFocus).not.toHaveBeenCalled()
	})
})

describe("ChatView - Version Indicator Tests", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		// Reset the mock to return null by default
		mockVersionIndicator.mockReturnValue(null)
	})

	it("displays version indicator button", () => {
		// Mock VersionIndicator to return a button
		mockVersionIndicator.mockReturnValue(
			React.createElement("button", {
				"data-testid": "version-indicator",
				"aria-label": "Version 1.0.0",
				className: "version-indicator-button",
			}),
		)

		const { getByTestId } = renderChatView()

		// Hydrate state with no active task
		mockPostMessage({
			version: "1.0.0",
			clineMessages: [],
		})

		// Should display version indicator
		expect(getByTestId("version-indicator")).toBeInTheDocument()
	})

	it("opens announcement modal when version indicator is clicked", async () => {
		// Mock VersionIndicator to return a button with onClick
		mockVersionIndicator.mockImplementation(({ onClick }: { onClick?: () => void }) =>
			React.createElement("button", {
				"data-testid": "version-indicator",
				onClick,
			}),
		)

		const { getByTestId, queryByTestId } = renderChatView({ showAnnouncement: false })

		// Hydrate state
		mockPostMessage({
			version: "1.0.0",
			clineMessages: [],
		})

		// Wait for component to render
		await waitFor(() => {
			expect(getByTestId("version-indicator")).toBeInTheDocument()
		})

		// Click version indicator
		const versionIndicator = getByTestId("version-indicator")
		act(() => {
			versionIndicator.click()
		})

		// Wait for announcement modal to appear
		await waitFor(() => {
			expect(queryByTestId("announcement-modal")).toBeInTheDocument()
		})
	})

	it("version indicator has correct styling classes", () => {
		// Mock VersionIndicator to return a button with specific classes
		mockVersionIndicator.mockReturnValue(
			React.createElement("button", {
				"data-testid": "version-indicator",
				className: "version-indicator-button absolute top-2 right-2",
			}),
		)

		const { getByTestId } = renderChatView()

		// Hydrate state
		mockPostMessage({
			version: "1.0.0",
			clineMessages: [],
		})

		const versionIndicator = getByTestId("version-indicator")
		expect(versionIndicator.className).toContain("version-indicator-button")
		expect(versionIndicator.className).toContain("absolute")
		expect(versionIndicator.className).toContain("top-2")
		expect(versionIndicator.className).toContain("right-2")
	})

	it("version indicator has proper accessibility attributes", () => {
		// Mock VersionIndicator to return a button with aria-label
		mockVersionIndicator.mockReturnValue(
			React.createElement("button", {
				"data-testid": "version-indicator",
				"aria-label": "Version 1.0.0",
				role: "button",
			}),
		)

		const { getByTestId } = renderChatView()

		// Hydrate state
		mockPostMessage({
			version: "1.0.0",
			clineMessages: [],
		})

		const versionIndicator = getByTestId("version-indicator")
		expect(versionIndicator.getAttribute("aria-label")).toBe("Version 1.0.0")
		expect(versionIndicator.getAttribute("role")).toBe("button")
	})

	it("does not display version indicator when there is an active task", () => {
		// Mock VersionIndicator to return null (simulating hidden state)
		mockVersionIndicator.mockReturnValue(null)

		const { queryByTestId } = renderChatView()

		// Hydrate state with active task
		mockPostMessage({
			version: "1.0.0",
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now(),
					text: "Active task",
				},
			],
		})

		// Should not display version indicator during active task
		expect(queryByTestId("version-indicator")).not.toBeInTheDocument()
	})

	it("displays version indicator only on welcome screen (no task)", () => {
		// Mock VersionIndicator to return a button
		mockVersionIndicator.mockReturnValue(React.createElement("button", { "data-testid": "version-indicator" }))

		const { queryByTestId } = renderChatView()

		// Hydrate state with no active task
		mockPostMessage({
			version: "1.0.0",
			clineMessages: [],
		})

		// Should display version indicator on welcome screen
		expect(queryByTestId("version-indicator")).toBeInTheDocument()
	})
})

describe("ChatView - Welcome Screen Display Tests", () => {
	beforeEach(() => vi.clearAllMocks())

	it("shows RooTips on the welcome screen regardless of task history or cloud auth", async () => {
		const { getByTestId, queryByTestId } = renderChatView()

		mockPostMessage({
			cloudIsAuthenticated: false,
			taskHistory: [
				{ id: "1", ts: Date.now() - 6000 },
				{ id: "2", ts: Date.now() - 5000 },
				{ id: "3", ts: Date.now() - 4000 },
				{ id: "4", ts: Date.now() - 3000 },
				{ id: "5", ts: Date.now() - 2000 },
				{ id: "6", ts: Date.now() - 1000 },
				{ id: "7", ts: Date.now() },
			],
			clineMessages: [], // No active task
		})

		await waitFor(() => {
			expect(getByTestId("roo-tips")).toBeInTheDocument()
		})
		expect(queryByTestId("dismissible-upsell")).not.toBeInTheDocument()
	})

	it("does not show welcome content when there is an active task", async () => {
		const { queryByTestId } = renderChatView()

		mockPostMessage({
			cloudIsAuthenticated: false,
			taskHistory: [
				{ id: "1", ts: Date.now() - 3000 },
				{ id: "2", ts: Date.now() - 2000 },
				{ id: "3", ts: Date.now() - 1000 },
				{ id: "4", ts: Date.now() },
			],
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now(),
					text: "Active task",
				},
			],
		})

		await waitFor(() => {
			expect(queryByTestId("dismissible-upsell")).not.toBeInTheDocument()
			expect(queryByTestId("roo-tips")).not.toBeInTheDocument()
			expect(queryByTestId("roo-hero")).not.toBeInTheDocument()
		})
	})
})

describe("ChatView - Message Queueing Tests", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		// Reset the mock to clear any initial calls
		vscodePostMessageMock.cleanup()
	})

	it("shows sending is disabled when task is active", async () => {
		const { getByTestId } = renderChatView()

		// Hydrate state with active task that should disable sending
		mockPostMessage({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 1000,
					text: "Task in progress",
				},
				{
					type: "ask",
					ask: "tool",
					ts: Date.now(),
					text: JSON.stringify({ tool: "readFile", path: "test.txt" }),
					partial: true, // Partial messages disable sending
				},
			],
		})

		// Wait for state to be updated and check that sending is disabled
		await waitFor(() => {
			const chatTextArea = getByTestId("chat-textarea")
			const input = chatTextArea.querySelector("input")!
			expect(input.getAttribute("data-sending-disabled")).toBe("true")
		})
	})

	it("shows sending is enabled when no task is active", async () => {
		const { getByTestId } = renderChatView()

		// Hydrate state with completed task
		mockPostMessage({
			clineMessages: [
				{
					type: "ask",
					ask: "completion_result",
					ts: Date.now(),
					text: "Task completed",
					partial: false,
				},
			],
		})

		// Wait for state to be updated
		await waitFor(() => {
			expect(getByTestId("chat-textarea")).toBeInTheDocument()
		})

		// Check that sending is enabled
		const chatTextArea = getByTestId("chat-textarea")
		const input = chatTextArea.querySelector("input")!
		expect(input.getAttribute("data-sending-disabled")).toBe("false")
	})

	it("queues messages when API request is in progress (spinner visible)", async () => {
		const { getByTestId } = renderChatView()

		// First hydrate state with initial task
		mockPostMessage({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
			],
		})

		// Clear any initial calls
		vscodePostMessageMock.cleanup()

		// Add api_req_started without cost (spinner state - API request in progress)
		mockPostMessage({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
				{
					type: "say",
					say: "api_req_started",
					ts: Date.now(),
					text: JSON.stringify({ apiProtocol: "anthropic" }), // No cost = still streaming
				},
			],
		})

		// Wait for state to be updated
		await waitFor(() => {
			expect(getByTestId("chat-textarea")).toBeInTheDocument()
		})

		// Clear message calls before simulating user input
		vscodePostMessageMock.cleanup()

		// Simulate user typing and sending a message during the spinner
		const chatTextArea = getByTestId("chat-textarea")
		const input = chatTextArea.querySelector("input")! as HTMLInputElement

		// Trigger message send by simulating typing and Enter key press
		await act(async () => {
			// Use fireEvent to properly trigger React's onChange handler
			fireEvent.change(input, { target: { value: "follow-up question during spinner" } })

			// Simulate pressing Enter to send
			fireEvent.keyDown(input, { key: "Enter", code: "Enter" })
		})

		// Verify that the message was queued, not sent as askResponse
		await waitFor(() => {
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "queueMessage",
				text: "follow-up question during spinner",
				images: [],
				segments: [{ text: "follow-up question during spinner", source: "user" }],
			})
		})

		// Verify it was NOT sent as a direct askResponse (which would get lost)
		expect(vscode.postMessage).not.toHaveBeenCalledWith(
			expect.objectContaining({
				type: "askResponse",
				askResponse: "messageResponse",
			}),
		)
	})

	it("sends messages normally when API request is complete (cost present)", async () => {
		const { getByTestId } = renderChatView()

		// Hydrate state with completed API request (cost present)
		mockPostMessage({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
				{
					type: "say",
					say: "api_req_started",
					ts: Date.now(),
					text: JSON.stringify({
						apiProtocol: "anthropic",
						cost: 0.05, // Cost present = streaming complete
						tokensIn: 100,
						tokensOut: 50,
					}),
				},
				{
					type: "say",
					say: "text",
					ts: Date.now(),
					text: "Response from API",
				},
			],
		})

		// Wait for state to be updated
		await waitFor(() => {
			expect(getByTestId("chat-textarea")).toBeInTheDocument()
		})

		// Clear message calls before simulating user input
		vscodePostMessageMock.cleanup()

		// Simulate user sending a message when API is done
		const chatTextArea = getByTestId("chat-textarea")
		const input = chatTextArea.querySelector("input")! as HTMLInputElement

		await act(async () => {
			// Use fireEvent to properly trigger React's onChange handler
			fireEvent.change(input, { target: { value: "follow-up after completion" } })

			// Simulate pressing Enter to send
			fireEvent.keyDown(input, { key: "Enter", code: "Enter" })
		})

		// Verify that the message was sent as askResponse, not queued
		await waitFor(() => {
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "askResponse",
				askResponse: "messageResponse",
				text: "follow-up after completion",
				images: [],
				segments: [{ text: "follow-up after completion", source: "user" }],
			})
		})

		// Verify it was NOT queued
		expect(vscode.postMessage).not.toHaveBeenCalledWith(
			expect.objectContaining({
				type: "queueMessage",
			}),
		)
	})

	it("preserves message order when messages sent during queue drain", async () => {
		const { getByTestId } = renderChatView()

		// Hydrate state with API request in progress and existing queue
		mockPostMessage({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
				{
					type: "say",
					say: "api_req_started",
					ts: Date.now(),
					text: JSON.stringify({ apiProtocol: "anthropic" }), // No cost = still streaming
				},
			],
			messageQueue: [
				{ id: "msg1", text: "queued message 1", images: [] },
				{ id: "msg2", text: "queued message 2", images: [] },
			],
		})

		// Wait for state to be updated
		await waitFor(() => {
			expect(getByTestId("chat-textarea")).toBeInTheDocument()
		})

		// Clear message calls before simulating user input
		vscodePostMessageMock.cleanup()

		// Simulate user sending a new message while queue has items
		const chatTextArea = getByTestId("chat-textarea")
		const input = chatTextArea.querySelector("input")! as HTMLInputElement

		await act(async () => {
			fireEvent.change(input, { target: { value: "message during queue drain" } })
			fireEvent.keyDown(input, { key: "Enter", code: "Enter" })
		})

		// Verify that the new message was queued (not sent directly) to preserve order
		await waitFor(() => {
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "queueMessage",
				text: "message during queue drain",
				images: [],
				segments: [{ text: "message during queue drain", source: "user" }],
			})
		})

		// Verify it was NOT sent as askResponse (which would break ordering)
		expect(vscode.postMessage).not.toHaveBeenCalledWith(
			expect.objectContaining({
				type: "askResponse",
				askResponse: "messageResponse",
			}),
		)
	})

	it("queues messages during command_output state instead of losing them", async () => {
		const { getByTestId } = renderChatView()

		// Hydrate state with command_output ask (Proceed While Running state)
		mockPostMessage({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
				{
					type: "ask",
					ask: "command_output",
					ts: Date.now(),
					text: "",
					partial: false, // Non-partial so buttons are enabled
				},
			],
		})

		// Wait for state to be updated - need to allow time for React effects to propagate
		// (clineAsk state update -> clineAskRef.current update)
		await waitFor(() => {
			expect(getByTestId("chat-textarea")).toBeInTheDocument()
		})

		// Allow React effects to complete (clineAsk -> clineAskRef sync)
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 50))
		})

		// Clear message calls before simulating user input
		vscodePostMessageMock.cleanup()

		// Simulate user typing and sending a message during command execution
		const chatTextArea = getByTestId("chat-textarea")
		const input = chatTextArea.querySelector("input")! as HTMLInputElement

		await act(async () => {
			fireEvent.change(input, { target: { value: "message during command execution" } })
			fireEvent.keyDown(input, { key: "Enter", code: "Enter" })
		})

		// Verify that the message was queued (not lost via terminalOperation)
		await waitFor(() => {
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "queueMessage",
				text: "message during command execution",
				images: [],
				segments: [{ text: "message during command execution", source: "user" }],
			})
		})

		// Verify it was NOT sent as terminalOperation (which would lose the message)
		expect(vscode.postMessage).not.toHaveBeenCalledWith(
			expect.objectContaining({
				type: "terminalOperation",
			}),
		)
	})

	it("clears the command_output controls when the final output arrives", async () => {
		const { getByTestId, getByRole, queryByRole } = renderChatView()

		// Hydrate state with a command_output ask (Proceed/Kill controls visible)
		mockPostMessage({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
				{
					type: "ask",
					ask: "command_output",
					ts: Date.now() - 1000,
					text: "",
					partial: false,
				},
			],
		})

		await waitFor(() => {
			expect(getByTestId("chat-textarea")).toBeInTheDocument()
		})

		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 50))
		})

		expect(getByRole("button", { name: "chat:proceedWhileRunning.title" })).toBeInTheDocument()

		// The command completes: the final non-partial command_output say arrives.
		mockPostMessage({
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
				{
					type: "ask",
					ask: "command_output",
					ts: Date.now() - 1000,
					text: "",
					partial: false,
				},
				{
					type: "say",
					say: "command_output",
					ts: Date.now(),
					text: "done\n",
					partial: false,
				},
			],
		})

		await waitFor(() => {
			expect(queryByRole("button", { name: "chat:proceedWhileRunning.title" })).not.toBeInTheDocument()
		})
	})
})

describe("ChatView - Follow-up Suggestions", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vscodePostMessageMock.cleanup()
	})

	it("switches to a known mode from a malformed object mode suggestion", async () => {
		const { getByRole } = renderChatView()

		mockPostMessage({
			mode: "ask",
			customModes: [],
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 1000,
					text: "Initial task",
				},
				{
					type: "ask",
					ask: "followup",
					ts: Date.now(),
					text: JSON.stringify({
						question: "Switch mode?",
						suggest: [{ answer: "Use code mode", mode: { mode_slug: "code" } }],
					}),
					partial: false,
				},
			],
		})

		const suggestion = await waitFor(() => getByRole("button", { name: "Use code mode" }))
		vscodePostMessageMock.cleanup()

		fireEvent.click(suggestion)

		await waitFor(() => {
			expect(vscode.postMessage).toHaveBeenCalledWith({ type: "mode", text: "code" })
		})
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "askResponse",
			askResponse: "messageResponse",
			text: "Use code mode",
			images: [],
			segments: [{ text: "Use code mode", source: "generated" }],
		})
	})

	it("keeps a shift-clicked suggestion generated and the typed draft user text", async () => {
		const { getByRole, getByTestId } = renderChatView()

		mockPostMessage({
			mode: "ask",
			customModes: [],
			clineMessages: [
				{ type: "say", say: "task", ts: Date.now() - 1000, text: "Initial task" },
				{
					type: "ask",
					ask: "followup",
					ts: Date.now(),
					text: JSON.stringify({ question: "Next?", suggest: [{ answer: "Use @/secret" }] }),
					partial: false,
				},
			],
		})

		const suggestion = await waitFor(() => getByRole("button", { name: "Use @/secret" }))
		const input = getByTestId("chat-textarea").querySelector("input")! as HTMLInputElement
		await act(async () => {
			fireEvent.change(input, { target: { value: "mine" } })
		})
		vscodePostMessageMock.cleanup()

		await act(async () => {
			fireEvent.click(suggestion, { shiftKey: true })
		})
		await act(async () => {
			fireEvent.keyDown(input, { key: "Enter", code: "Enter" })
		})

		await waitFor(() => {
			expect(vscode.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "askResponse",
					segments: [
						{ text: "mine", source: "user" },
						{ text: " \nUse @/secret", source: "generated" },
					],
				}),
			)
		})
	})

	it("does not switch modes for an unknown malformed object mode suggestion", async () => {
		const { getByRole } = renderChatView()

		mockPostMessage({
			mode: "ask",
			customModes: [],
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 1000,
					text: "Initial task",
				},
				{
					type: "ask",
					ask: "followup",
					ts: Date.now(),
					text: JSON.stringify({
						question: "Switch mode?",
						suggest: [{ answer: "Use invalid mode", mode: { mode_slug: "not-a-mode" } }],
					}),
					partial: false,
				},
			],
		})

		const suggestion = await waitFor(() => getByRole("button", { name: "Use invalid mode" }))
		vscodePostMessageMock.cleanup()

		fireEvent.click(suggestion)

		await waitFor(() => {
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "askResponse",
				askResponse: "messageResponse",
				text: "Use invalid mode",
				images: [],
				segments: [{ text: "Use invalid mode", source: "generated" }],
			})
		})
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "mode" }))
	})

	it("ignores a blank or missing suggestion answer instead of crashing (issue #1226)", async () => {
		const { getAllByTestId } = renderChatView()

		// JSON.stringify drops `answer: undefined`, mirroring how the extension
		// delivers a malformed follow-up suggestion (no `answer` property).
		mockPostMessage({
			mode: "ask",
			customModes: [],
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 1000,
					text: "Initial task",
				},
				{
					type: "ask",
					ask: "followup",
					ts: Date.now(),
					text: JSON.stringify({
						question: "Pick one?",
						suggest: [{ answer: undefined }, { answer: "Valid answer" }],
					}),
					partial: false,
				},
			],
		})

		const suggestionButtons = await waitFor(() => {
			const buttons = getAllByTestId("followup-suggestion")
			if (buttons.length !== 2) {
				throw new Error(`expected 2 suggestion buttons, got ${buttons.length}`)
			}
			return buttons
		})
		vscodePostMessageMock.cleanup()

		// Clicking the blank suggestion must be ignored: no response is sent and
		// no undefined value is pushed into the input state.
		fireEvent.click(suggestionButtons[0])

		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "askResponse" }))
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "mode" }))
		// The ignored click must not mark the follow-up as answered either.
		expect(suggestionButtons[0].closest('[data-testid="chat-row"]')?.getAttribute("data-answered")).toBe("false")

		// The valid suggestion still sends its answer.
		fireEvent.click(suggestionButtons[1])

		await waitFor(() => {
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "askResponse",
				askResponse: "messageResponse",
				text: "Valid answer",
				images: [],
				segments: [{ text: "Valid answer", source: "generated" }],
			})
		})
	})

	it("appends a valid suggestion to the input on shift-click without sending it (issue #1226)", async () => {
		const { getByTestId, getByRole } = renderChatView()

		mockPostMessage({
			mode: "ask",
			customModes: [],
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 1000,
					text: "Initial task",
				},
				{
					type: "ask",
					ask: "followup",
					ts: Date.now(),
					text: JSON.stringify({
						question: "Pick one?",
						suggest: [{ answer: undefined }, { answer: "Copy me" }],
					}),
					partial: false,
				},
			],
		})

		const suggestion = await waitFor(() => getByRole("button", { name: "Copy me" }))
		vscodePostMessageMock.cleanup()

		// Pre-fill the draft, then shift-click ("Copy to input") the valid suggestion.
		const input = getByTestId("chat-textarea").querySelector("input")
		if (!input) {
			throw new Error("expected the chat input to be rendered")
		}

		fireEvent.change(input, { target: { value: "Draft text" } })

		fireEvent.click(suggestion, { shiftKey: true })

		// The answer is appended to the existing draft instead of being sent.
		// JSDOM strips line breaks from <input> values (HTML spec "strip newlines"),
		// so the appended "\n" is absent from the DOM value.
		await waitFor(() => expect(input.value).toBe("Draft text Copy me"))
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "askResponse" }))
		// The draft changed programmatically, so the idle countdown must restart.
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "idleCondenseReset" })

		// With an empty draft the answer is set as-is (no dangling "\n" prefix).
		fireEvent.change(input, { target: { value: "" } })
		fireEvent.click(suggestion, { shiftKey: true })
		await waitFor(() => expect(input.value).toBe("Copy me"))
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "askResponse" }))
	})

	it("trims a padded suggestion answer before appending it on shift-click (issue #1226)", async () => {
		const { getByTestId, getByRole } = renderChatView()

		mockPostMessage({
			mode: "ask",
			customModes: [],
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 1000,
					text: "Initial task",
				},
				{
					type: "ask",
					ask: "followup",
					ts: Date.now(),
					text: JSON.stringify({
						question: "Pick one?",
						suggest: [{ answer: "  Padded  " }],
					}),
					partial: false,
				},
			],
		})

		const suggestion = await waitFor(() => getByRole("button", { name: "Padded" }))
		vscodePostMessageMock.cleanup()

		const input = getByTestId("chat-textarea").querySelector("input")
		if (!input) {
			throw new Error("expected the chat input to be rendered")
		}

		// The padded answer reaches the input trimmed (issue #1226).
		fireEvent.click(suggestion, { shiftKey: true })

		await waitFor(() => expect(input.value).toBe("Padded"))
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "askResponse" }))
	})

	it("posts idleCondenseReset when a setChatBoxMessage invoke rewrites the input", async () => {
		const { getByTestId } = renderChatView()

		mockPostMessage({ mode: "ask", customModes: [] })

		const input = getByTestId("chat-textarea").querySelector("input")
		if (!input) {
			throw new Error("expected the chat input to be rendered")
		}
		// Pre-fill a draft so the invoke appends to it, then clear the calls
		// made while setting up so only the invoke path is asserted on.
		fireEvent.change(input, { target: { value: "Draft" } })
		vscodePostMessageMock.cleanup()

		await dispatchExtensionMessage({
			type: "invoke",
			invoke: "setChatBoxMessage",
			text: "from invoke",
			images: [],
		})

		await waitFor(() => expect(input.value).toBe("Draft from invoke"))
		// The invoke path changes the prompt programmatically without a
		// textarea onChange, so the armed idle countdown must restart.
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "idleCondenseReset" })
	})
})

describe("ChatView - idle condense reset signal", () => {
	beforeEach(() => vi.clearAllMocks())

	const idleSignals = () =>
		vi.mocked(vscode.postMessage).mock.calls.filter(([message]) => message?.type === "idleCondenseReset")

	it("does not signal on mount", () => {
		renderChatView()

		// Mirroring pre-existing draft state is not an edit; the countdown is
		// armed by the idle transition, not by opening the chat view.
		expect(idleSignals()).toHaveLength(0)
	})

	it("signals once per draft value change", async () => {
		const { getByTestId } = renderChatView()
		const input = getByTestId("chat-textarea").querySelector("input")!

		fireEvent.change(input, { target: { value: "h" } })
		await waitFor(() => expect(idleSignals()).toHaveLength(1))

		// Every keystroke restarts the countdown; the host-side restart is
		// timer-only, so no throttling is needed here.
		fireEvent.change(input, { target: { value: "he" } })
		await waitFor(() => expect(idleSignals()).toHaveLength(2))
	})

	it("signals when only the selected images change", async () => {
		const { getByTestId } = renderChatView()
		// Prove the draft itself stays untouched while the images change.
		const input = getByTestId("chat-textarea").querySelector("input")!
		fireEvent.change(input, { target: { value: "keep" } })
		await waitFor(() => expect(idleSignals()).toHaveLength(1))

		await dispatchExtensionMessage({
			type: "selectedImages",
			images: ["data:image/png;base64,aGk="],
		})

		// Attaching images is a draft mutation: the armed countdown must
		// restart even though the text never changed.
		await waitFor(() => expect(idleSignals()).toHaveLength(2))
		expect(input.value).toBe("keep")
	})
})

describe("ChatView - Context Condensing Indicator Tests", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it.each([
		["test-task-id", true],
		["other-task-id", false],
	])("shows condensation progress only for the current task: %s", async (messageTaskId, expectedProgress) => {
		const { getByTestId, container } = renderChatView()

		// First hydrate state with an active task
		mockPostMessage({
			currentTaskId: "test-task-id",
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
				{
					type: "say",
					say: "api_req_started",
					ts: Date.now() - 1000,
					text: JSON.stringify({ apiProtocol: "anthropic" }),
				},
			],
		})

		// Wait for component to render
		await waitFor(() => {
			expect(getByTestId("chat-view")).toBeInTheDocument()
		})

		// Allow time for useEvent hook to register message listener
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10))
		})

		// Dispatch a MessageEvent directly to trigger the message handler
		// This simulates the VSCode extension sending a message to the webview
		await act(async () => {
			const event = new MessageEvent("message", {
				data: {
					type: "condenseTaskContextStarted",
					text: messageTaskId,
				},
			})
			window.dispatchEvent(event)
			// Wait for React state updates
			await new Promise((resolve) => setTimeout(resolve, 0))
		})

		// Check that groupedMessages now includes a condensing message
		// With Virtuoso mocked, items render directly and we can find the ChatRow with partial condense_context message
		await waitFor(
			() => {
				const rows = container.querySelectorAll('[data-testid="chat-row"]')
				// Check for the actual message structure: partial condense_context message
				const condensingRow = Array.from(rows).find((row) => {
					const text = row.textContent || ""
					return text.includes('"say":"condense_context"') && text.includes('"partial":true')
				})
				expect(Boolean(condensingRow)).toBe(expectedProgress)
			},
			{ timeout: 2000 },
		)
	})

	it("queues messages sent while a condense is in progress", async () => {
		// While isCondensing is true, handleSendMessage must queue the message
		// (queueMessage) instead of sending askResponse, so it drains via
		// processQueuedMessages once the condensation finishes.
		const { getByTestId } = renderChatView()

		// Hydrate with a completed API request so sending is enabled and not streaming
		mockPostMessage({
			currentTaskId: "test-task-id",
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
				{
					type: "say",
					say: "api_req_started",
					ts: Date.now() - 1000,
					text: JSON.stringify({ apiProtocol: "anthropic", cost: 0.05, tokensIn: 100, tokensOut: 50 }),
				},
				{
					type: "say",
					say: "api_req_finished",
					ts: Date.now() - 500,
					text: JSON.stringify({ cost: 0.05, tokensIn: 100, tokensOut: 50 }),
				},
			],
		})

		await waitFor(() => {
			expect(getByTestId("chat-textarea")).toBeInTheDocument()
		})

		// Pin the precondition: sending is enabled and not streaming, so the
		// only reason for queueing below is isCondensing.
		await waitFor(() => {
			const input = getByTestId("chat-textarea").querySelector("input")!
			expect(input.getAttribute("data-sending-disabled")).toBe("false")
		})

		// Put ChatView into the condensing state the way the extension does
		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: { type: "condenseTaskContextStarted", text: "test-task-id" },
				}),
			)
			await new Promise((resolve) => setTimeout(resolve, 0))
		})

		vscodePostMessageMock.cleanup()

		const chatTextArea = getByTestId("chat-textarea")
		const input = chatTextArea.querySelector("input")! as HTMLInputElement

		await act(async () => {
			fireEvent.change(input, { target: { value: "queued during condense" } })
			fireEvent.keyDown(input, { key: "Enter", code: "Enter" })
		})

		await waitFor(() => {
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "queueMessage",
				text: "queued during condense",
				images: [],
				segments: [{ text: "queued during condense", source: "user" }],
			})
		})

		expect(vscode.postMessage).not.toHaveBeenCalledWith(
			expect.objectContaining({
				type: "askResponse",
				askResponse: "messageResponse",
			}),
		)
	})

	it("shows the Stop button while a condense is in progress", async () => {
		// A condense (manual or idle) sends a real summarization request, so
		// ChatView must pass isStreaming to ChatTextArea to morph the Send
		// button into Stop — the user's escape hatch to abort the request.
		const { getByTestId } = renderChatView()

		// Hydrate with a completed API request so the view is not streaming.
		mockPostMessage({
			currentTaskId: "test-task-id",
			clineMessages: [
				{
					type: "say",
					say: "task",
					ts: Date.now() - 2000,
					text: "Initial task",
				},
				{
					type: "say",
					say: "api_req_started",
					ts: Date.now() - 1000,
					text: JSON.stringify({ apiProtocol: "anthropic", cost: 0.05, tokensIn: 100, tokensOut: 50 }),
				},
				{
					type: "say",
					say: "api_req_finished",
					ts: Date.now() - 500,
					text: JSON.stringify({ cost: 0.05, tokensIn: 100, tokensOut: 50 }),
				},
			],
		})

		await waitFor(() => {
			expect(getByTestId("chat-textarea")).toBeInTheDocument()
		})

		const streamingAttr = () =>
			getByTestId("chat-textarea").querySelector("input")!.getAttribute("data-is-streaming")

		// Not streaming while idle.
		await waitFor(() => {
			expect(streamingAttr()).toBe("false")
		})

		// The started cue arms the Stop button.
		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: { type: "condenseTaskContextStarted", text: "test-task-id" },
				}),
			)
			await new Promise((resolve) => setTimeout(resolve, 0))
		})
		expect(streamingAttr()).toBe("true")

		// The response cue clears it again.
		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: { type: "condenseTaskContextResponse", text: "test-task-id" },
				}),
			)
			await new Promise((resolve) => setTimeout(resolve, 0))
		})
		expect(streamingAttr()).toBe("false")
	})

	it("keeps the synthesized condensing row mounted while messages update", async () => {
		// The in-progress condense row is synthesized into groupedMessages. Its
		// list key must stay stable while the condense runs: a fresh ts per
		// recomputation remounts the row on every unrelated message update,
		// flickering the spinner and restarting its animation.
		const { getByTestId, container } = renderChatView()

		const taskTs = Date.now() - 2000
		mockPostMessage({
			currentTaskId: "test-task-id",
			clineMessages: [
				{ type: "say", say: "task", ts: taskTs, text: "Initial task" },
				{
					type: "say",
					say: "api_req_started",
					ts: Date.now() - 1000,
					text: JSON.stringify({ apiProtocol: "anthropic", cost: 0.05, tokensIn: 100, tokensOut: 50 }),
				},
				{
					type: "say",
					say: "api_req_finished",
					ts: Date.now() - 500,
					text: JSON.stringify({ cost: 0.05, tokensIn: 100, tokensOut: 50 }),
				},
			],
		})
		await waitFor(() => {
			expect(getByTestId("chat-textarea")).toBeInTheDocument()
		})
		// Allow time for useEvent hook to register the message listener.
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10))
		})

		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: { type: "condenseTaskContextStarted", text: "test-task-id" },
				}),
			)
			await new Promise((resolve) => setTimeout(resolve, 0))
		})

		const condensingInstance = () => {
			const row = Array.from(container.querySelectorAll('[data-testid="chat-row"]')).find((candidate) =>
				(candidate.textContent || "").includes('"say":"condense_context"'),
			)
			return row?.getAttribute("data-instance")
		}
		await waitFor(() => expect(condensingInstance()).toBeTruthy())
		const firstInstance = condensingInstance()

		// An unrelated message update recomputes groupedMessages while the
		// condense is still in flight. The message count is kept equal so the
		// synthesized row keeps its list index: only its own ts can explain a
		// key change, which is what the fix pins down.
		const update = (label: string) =>
			mockPostMessage({
				currentTaskId: "test-task-id",
				clineMessages: [
					{ type: "say", say: "task", ts: taskTs, text: "Initial task" },
					{ type: "say", say: "text", ts: Date.now(), text: label },
				],
			})
		update("still running")
		await waitFor(() => {
			const rows = Array.from(container.querySelectorAll('[data-testid="chat-row"]'))
			expect(rows.some((row) => (row.textContent || "").includes("still running"))).toBe(true)
		})
		// A second update, guaranteed to be a later clock tick than the first.
		update("still running too")
		await waitFor(() => {
			const rows = Array.from(container.querySelectorAll('[data-testid="chat-row"]'))
			expect(rows.some((row) => (row.textContent || "").includes("still running too"))).toBe(true)
		})

		// The condense row must keep its identity across the recomputation.
		expect(condensingInstance()).toBe(firstInstance)
	})

	it("posts cancelTask when Stop is clicked during a condense", async () => {
		// The Stop morph is the user's escape hatch during a condense: clicking
		// it must reach the extension host (cancelTask) so cancelCurrentRequest
		// aborts the in-flight summary through the task-owned controller.
		const { getByTestId } = renderChatView()

		mockPostMessage({
			currentTaskId: "test-task-id",
			clineMessages: [
				{ type: "say", say: "task", ts: Date.now() - 2000, text: "Initial task" },
				{
					type: "say",
					say: "api_req_started",
					ts: Date.now() - 1000,
					text: JSON.stringify({ apiProtocol: "anthropic", cost: 0.05, tokensIn: 100, tokensOut: 50 }),
				},
			],
		})

		await waitFor(() => {
			expect(getByTestId("chat-textarea")).toBeInTheDocument()
		})

		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: { type: "condenseTaskContextStarted", text: "test-task-id" },
				}),
			)
			await new Promise((resolve) => setTimeout(resolve, 0))
		})

		const input = getByTestId("chat-textarea").querySelector("input")!
		expect(input.getAttribute("data-is-streaming")).toBe("true")

		vscodePostMessageMock.cleanup()

		await act(async () => {
			fireEvent.click(getByTestId("mock-stop"))
		})

		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "cancelTask" })
	})

	it("ignores condense cues tagged with another task's id", async () => {
		// The started/response cues carry the task they belong to. A cue from
		// a different (e.g. previously condensing) task must not toggle the
		// current view's indicator; the current task's cue still must.
		const { container, getByTestId } = renderChatView()

		await dispatchTaskState("task-a", 5_000)
		await waitFor(() => {
			expect(getByTestId("task-header")).toHaveAttribute("data-task-id", "task-a")
		})

		const findCondensingRow = () =>
			Array.from(container.querySelectorAll('[data-testid="chat-row"]')).find((row) => {
				const text = row.textContent || ""
				return text.includes('"say":"condense_context"') && text.includes('"partial":true')
			})

		// Reject path: a stale started cue for another task stays ignored.
		await dispatchExtensionMessage({ type: "condenseTaskContextStarted", text: "task-b" })
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0))
		})
		expect(findCondensingRow()).toBeUndefined()

		// Accept path: the current task's cue shows the indicator.
		await dispatchExtensionMessage({ type: "condenseTaskContextStarted", text: "task-a" })
		await waitFor(() => {
			expect(findCondensingRow()).toBeTruthy()
		})

		// Reject path: a stale response for another task does not clear it.
		await dispatchExtensionMessage({ type: "condenseTaskContextResponse", text: "task-b" })
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0))
		})
		expect(findCondensingRow()).toBeTruthy()

		// Accept path: the current task's response clears it.
		await dispatchExtensionMessage({ type: "condenseTaskContextResponse", text: "task-a" })
		await waitFor(() => {
			expect(findCondensingRow()).toBeUndefined()
		})
	})

	it("keeps the manual wait until the matching response arrives", async () => {
		const { getByTestId } = renderChatView()
		mockPostMessage({
			currentTaskId: "test-task-id",
			clineMessages: [{ type: "say", say: "task", ts: Date.now() - 2000, text: "Initial task" }],
		})
		await waitFor(() => expect(getByTestId("task-header")).toBeInTheDocument())
		const input = () => getByTestId("chat-textarea").querySelector("input")!
		const respond = async (taskId: string) =>
			act(async () => {
				window.dispatchEvent(
					new MessageEvent("message", { data: { type: "condenseTaskContextResponse", text: taskId } }),
				)
				await new Promise((resolve) => setTimeout(resolve, 0))
			})

		await waitFor(() => expect(input().getAttribute("data-sending-disabled")).toBe("false"))
		fireEvent.click(getByTestId("mock-condense"))

		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "condenseTaskContextRequest", text: "test-task-id" })
		await waitFor(() => expect(input().getAttribute("data-sending-disabled")).toBe("true"))

		await respond("other-task-id")
		expect(input().getAttribute("data-sending-disabled")).toBe("true")

		await respond("test-task-id")
		await waitFor(() => expect(input().getAttribute("data-sending-disabled")).toBe("false"))
	})
})
