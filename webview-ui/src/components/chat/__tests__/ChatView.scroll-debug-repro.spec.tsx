import React, { useEffect, useImperativeHandle, useRef } from "react"
import { act, fireEvent, renderWithExtensionState } from "@/utils/test-utils"

import type { ClineMessage } from "@roo-code/types"

import { vscode } from "@src/utils/vscode"

import ChatView, { type ChatViewProps } from "../ChatView"

interface ExtensionStateMessage {
	type: "state"
	state: {
		version: string
		clineMessages: ClineMessage[]
		taskHistory: unknown[]
		shouldShowAnnouncement: boolean
		allowedCommands: string[]
		alwaysAllowExecute: boolean
		cloudIsAuthenticated: boolean
		telemetrySetting: "enabled" | "disabled" | "unset"
	}
}

interface MockVirtualizerHandle {
	scrollToIndex: (
		index: number,
		opts?: {
			align?: "end" | "start" | "center" | "nearest"
			smooth?: boolean
		},
	) => void
}

interface MockVirtualizerProps {
	data?: ClineMessage[]
	children: (item: ClineMessage, index: number) => React.ReactNode
	onResize?: () => void
}

interface VirtualizerHarnessState {
	scrollCalls: number
	scrollToIndexArgs: Array<{
		index: number
		align?: "end" | "start" | "center" | "nearest"
		smooth?: boolean
	}>
	atBottomAfterCalls: number
	signalDelayMs: number
	delayedGrowthMs: number | null
	emitResize: () => void
}

const harness = vi.hoisted<VirtualizerHarnessState>(() => ({
	scrollCalls: 0,
	scrollToIndexArgs: [],
	atBottomAfterCalls: Number.POSITIVE_INFINITY,
	signalDelayMs: 20,
	delayedGrowthMs: null,
	emitResize: () => {},
}))

function nullDefaultModule() {
	return { default: () => null }
}

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("use-sound", () => ({ default: vi.fn().mockImplementation(() => [vi.fn()]) }))

vi.mock("../common/TelemetryBanner", nullDefaultModule)
vi.mock("../common/VersionIndicator", nullDefaultModule)
vi.mock("../history/HistoryPreview", nullDefaultModule)
vi.mock("@src/components/welcome/RooHero", nullDefaultModule)
vi.mock("@src/components/welcome/RooTips", nullDefaultModule)
vi.mock("../Announcement", nullDefaultModule)
vi.mock("./TaskHeader", () => ({ default: () => <div data-testid="task-header" /> }))
vi.mock("./ProfileViolationWarning", nullDefaultModule)
vi.mock("./CheckpointWarning", () => ({ CheckpointWarning: () => null }))
vi.mock("./QueuedMessages", () => ({ QueuedMessages: () => null }))
vi.mock("./WorktreeSelector", () => ({ WorktreeSelector: () => null }))

vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeLink: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	VSCodeButton: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
		<button onClick={onClick}>{children}</button>
	),
}))

vi.mock("@/components/ui", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/components/ui")>()
	return {
		...actual,
		StandardTooltip: ({ children, content }: { children: React.ReactNode; content?: string }) => (
			<div data-tooltip={content}>{children}</div>
		),
	}
})

vi.mock("../ChatTextArea", () => {
	const MockTextArea = React.forwardRef(function MockTextArea(
		props: {
			inputValue?: string
			setInputValue?: (value: string) => void
			onSend: () => void
			sendingDisabled?: boolean
		},
		ref: React.ForwardedRef<{ focus: () => void }>,
	) {
		useImperativeHandle(ref, () => ({ focus: () => {} }))

		return (
			<input
				value={props.inputValue ?? ""}
				onChange={(event) => props.setInputValue?.(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !props.sendingDisabled) {
						props.onSend()
					}
				}}
			/>
		)
	})

	return { default: MockTextArea, ChatTextArea: MockTextArea }
})

vi.mock("../ChatRow", () => ({
	default: ({ message }: { message: ClineMessage }) => <div data-testid="chat-row">{message.ts}</div>,
}))

vi.mock("virtua", () => {
	const MockVirtualizer = React.forwardRef<MockVirtualizerHandle, MockVirtualizerProps>(function MockVirtualizer(
		{ data = [], children, onResize },
		ref,
	) {
		const onResizeRef = useRef(onResize)
		const timeoutIdsRef = useRef<number[]>([])

		harness.emitResize = () => {
			onResizeRef.current?.()
		}

		useImperativeHandle(ref, () => ({
			scrollToIndex: (index, opts) => {
				harness.scrollCalls += 1
				harness.scrollToIndexArgs.push({ index, ...opts })
				const reachedBottom = harness.scrollCalls >= harness.atBottomAfterCalls
				const scrollable = document.querySelector(".scrollable")
				if (
					reachedBottom &&
					scrollable instanceof HTMLElement &&
					scrollable.scrollHeight > scrollable.clientHeight
				) {
					scrollable.scrollTop = scrollable.scrollHeight
				}
			},
		}))

		useEffect(() => {
			onResizeRef.current = onResize
		}, [onResize])

		useEffect(() => {
			if (harness.delayedGrowthMs !== null) {
				const timeoutId = window.setTimeout(() => {
					onResizeRef.current?.()
				}, harness.delayedGrowthMs)
				timeoutIdsRef.current.push(timeoutId)
			}
		}, [data.length])

		useEffect(
			() => () => {
				timeoutIdsRef.current.forEach((id) => window.clearTimeout(id))
				timeoutIdsRef.current = []
			},
			[],
		)

		return <>{data.map((item, index) => children(item, index))}</>
	})

	return { Virtualizer: MockVirtualizer }
})

const props: ChatViewProps = {
	isHidden: false,
	showAnnouncement: false,
	hideAnnouncement: () => {},
}

const buildMessages = (baseTs: number): ClineMessage[] => [
	{ type: "say", say: "text", ts: baseTs, text: "task" },
	{ type: "say", say: "text", ts: baseTs + 1, text: "row-1" },
	{ type: "say", say: "text", ts: baseTs + 2, text: "row-2" },
]

const buildMessagesWithCheckpoint = (baseTs: number): ClineMessage[] => [
	{ type: "say", say: "text", ts: baseTs, text: "task" },
	{ type: "say", say: "text", ts: baseTs + 1, text: "row-1" },
	{ type: "say", say: "checkpoint_saved", ts: baseTs + 2, text: "checkpoint-1" },
	{ type: "say", say: "text", ts: baseTs + 3, text: "row-2" },
]

const buildMessagesWithMultipleCheckpoints = (baseTs: number): ClineMessage[] => [
	{ type: "say", say: "text", ts: baseTs, text: "task" },
	{ type: "say", say: "checkpoint_saved", ts: baseTs + 1, text: "checkpoint-1" },
	{ type: "say", say: "text", ts: baseTs + 2, text: "row-2" },
	{ type: "say", say: "checkpoint_saved", ts: baseTs + 3, text: "checkpoint-2" },
	{ type: "say", say: "text", ts: baseTs + 4, text: "row-4" },
	{ type: "say", say: "checkpoint_saved", ts: baseTs + 5, text: "checkpoint-3" },
	{ type: "say", say: "text", ts: baseTs + 6, text: "row-6" },
]

const setupScrollableMetrics = (scrollable: HTMLElement, scrollHeight = 1200, clientHeight = 400, scrollTop = 800) => {
	Object.defineProperties(scrollable, {
		scrollHeight: { configurable: true, writable: true, value: scrollHeight },
		clientHeight: { configurable: true, writable: true, value: clientHeight },
	})
	scrollable.scrollTop = scrollTop
}

const postState = (clineMessages: ClineMessage[]) => {
	const message: ExtensionStateMessage = {
		type: "state",
		state: {
			version: "1.0.0",
			clineMessages,
			taskHistory: [],
			shouldShowAnnouncement: false,
			allowedCommands: [],
			alwaysAllowExecute: false,
			cloudIsAuthenticated: false,
			telemetrySetting: "enabled",
		},
	}

	window.dispatchEvent(
		new MessageEvent("message", {
			data: message,
		}),
	)
}

const renderView = () => renderWithExtensionState(<ChatView {...props} />)

const flushEffects = async () => {
	await act(async () => {
		await Promise.resolve()
		await Promise.resolve()
	})
}

const hydrate = async (atBottomAfterCalls: number, clineMessages = buildMessages(Date.now() - 3_000)) => {
	harness.atBottomAfterCalls = atBottomAfterCalls
	renderView()
	await flushEffects()

	await act(async () => {
		postState(clineMessages)
	})
	await flushEffects()

	const list = document.querySelector("[data-testid='virtuoso-item-list']")
	expect(list).toBeTruthy()
	expect(list?.getAttribute("data-count")).toBe(String(Math.max(0, clineMessages.length - 1)))

	if (list instanceof HTMLElement && atBottomAfterCalls > 1) {
		Object.defineProperties(list, {
			scrollHeight: { configurable: true, writable: true, value: 1200 },
			clientHeight: { configurable: true, writable: true, value: 400 },
		})
		list.scrollTop = 0
	}
}

const advanceTimers = async (ms: number) => {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms)
	})
}

const expectChevronVisible = async () => {
	await flushEffects()
	expect(document.querySelector(".codicon-chevron-down")).toBeTruthy()
}

const expectChevronHidden = async () => {
	await flushEffects()
	expect(document.querySelector(".codicon-chevron-down")).toBeNull()
}

const waitForCalls = async (min: number, stepMs = 100, maxSteps = 20) => {
	for (let i = 0; i < maxSteps; i += 1) {
		if (harness.scrollCalls >= min) {
			return
		}

		await advanceTimers(stepMs)
	}

	throw new Error(`Expected at least ${min} scroll calls, last count: ${harness.scrollCalls}`)
}

const waitForCallsSettled = async () => {
	let lastSeen = harness.scrollCalls

	for (let i = 0; i < 20; i += 1) {
		await advanceTimers(100)
		const current = harness.scrollCalls

		if (current === lastSeen) {
			return
		}

		lastSeen = current
	}

	throw new Error(`Expected scroll calls to settle, last count: ${harness.scrollCalls}`)
}

const getScrollable = (): HTMLElement => {
	const scrollable = document.querySelector(".scrollable")
	if (!(scrollable instanceof HTMLElement)) {
		throw new Error("Expected ChatView scrollable container")
	}
	return scrollable
}

const getScrollToBottomButton = (): HTMLButtonElement => {
	const icon = document.querySelector(".codicon-chevron-down")
	if (!(icon instanceof HTMLElement)) {
		throw new Error("Expected scroll-to-bottom icon")
	}

	const button = icon.closest("button")
	if (!(button instanceof HTMLButtonElement)) {
		throw new Error("Expected scroll-to-bottom button")
	}

	return button
}

const getScrollToCheckpointButton = (): HTMLButtonElement => {
	const button = document.querySelector("button[aria-label='chat:scrollToLatestCheckpoint']")
	if (!(button instanceof HTMLButtonElement)) {
		throw new Error("Expected scroll-to-checkpoint button")
	}

	return button
}

const getButtonByText = (text: string): HTMLButtonElement => {
	const button = Array.from(document.querySelectorAll("button")).find((candidate) => candidate.textContent === text)
	if (!(button instanceof HTMLButtonElement)) {
		throw new Error(`Expected button with text: ${text}`)
	}
	return button
}

describe("ChatView scroll behavior regression coverage", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.mocked(vscode.postMessage).mockClear()
		harness.scrollCalls = 0
		harness.scrollToIndexArgs = []
		harness.atBottomAfterCalls = Number.POSITIVE_INFINITY
		harness.signalDelayMs = 20
		harness.delayedGrowthMs = null
		harness.emitResize = () => {}
	})

	afterEach(() => {
		vi.clearAllTimers()
		vi.useRealTimers()
	})

	it("rehydration uses bounded bottom pinning without smooth animation", async () => {
		await hydrate(2)
		await waitForCalls(2)
		await waitForCallsSettled()
		expect(harness.scrollCalls).toBe(2)
		expect(harness.scrollToIndexArgs[0]).toEqual({ index: 1, align: "end" })
		expect(document.querySelector(".codicon-chevron-down")).toBeNull()
	})

	it("transient hydration-time resize signals do not disable sticky follow", async () => {
		await hydrate(2)
		await waitForCalls(1)
		expect(document.querySelector(".codicon-chevron-down")).toBeNull()

		await act(async () => {
			harness.emitResize()
		})

		expect(getScrollable().scrollTop).toBe(1200)
		expect(document.querySelector(".codicon-chevron-down")).toBeNull()

		await waitForCallsSettled()
		expect(harness.scrollCalls).toBe(1)
		expect(document.querySelector(".codicon-chevron-down")).toBeNull()
	})

	it("delayed last-row growth during hydration keeps anchored follow without user disengage", async () => {
		const initialMessages = buildMessages(Date.now() - 3_000)
		harness.delayedGrowthMs = 320
		await hydrate(2, initialMessages)
		await waitForCalls(1)

		await advanceTimers(950)

		const callsAfterHydration = harness.scrollCalls
		expect(callsAfterHydration).toBe(1)
		expect(getScrollable().scrollTop).toBe(1200)
		expect(document.querySelector(".codicon-chevron-down")).toBeNull()

		await act(async () => {
			postState([...initialMessages, { type: "say", say: "text", ts: initialMessages[0].ts + 10, text: "next" }])
		})
		await flushEffects()
		expect(harness.scrollCalls).toBe(callsAfterHydration + 1)
	})

	it("user escape hatch during hydration prevents repinning", async () => {
		const initialMessages = buildMessages(Date.now() - 3_000)
		await hydrate(Number.POSITIVE_INFINITY, initialMessages)
		await waitForCalls(1)

		await act(async () => {
			fireEvent.keyDown(window, { key: "PageUp" })
		})

		await advanceTimers(100)
		const callsAfterEscape = harness.scrollCalls

		await act(async () => {
			postState([...initialMessages, { type: "say", say: "text", ts: initialMessages[0].ts + 10, text: "next" }])
		})
		await flushEffects()

		expect(harness.scrollCalls).toBe(callsAfterEscape)
		await expectChevronVisible()
	})

	it("non-wheel upward intent disengages sticky follow", async () => {
		const initialMessages = buildMessages(Date.now() - 3_000)
		await hydrate(2, initialMessages)
		await waitForCalls(2)
		await waitForCallsSettled()

		const scrollable = getScrollable()
		setupScrollableMetrics(scrollable, 1200, 400, 800)

		await act(async () => {
			fireEvent.pointerDown(scrollable)
			scrollable.scrollTop = 120
			fireEvent.scroll(scrollable)
			fireEvent.pointerUp(window)
		})

		const callsAfterEscape = harness.scrollCalls
		await act(async () => {
			postState([...initialMessages, { type: "say", say: "text", ts: initialMessages[0].ts + 10, text: "next" }])
		})
		await flushEffects()
		expect(harness.scrollCalls).toBe(callsAfterEscape)
		await expectChevronVisible()
	})

	it("nested scroller scroll events do not falsely disengage sticky follow", async () => {
		const initialMessages = buildMessages(Date.now() - 3_000)
		await hydrate(2, initialMessages)
		await waitForCalls(2)
		await waitForCallsSettled()

		const scrollable = getScrollable()
		const nestedScrollable = document.createElement("div")
		nestedScrollable.style.overflowY = "auto"
		nestedScrollable.scrollTop = 0
		scrollable.appendChild(nestedScrollable)

		scrollable.scrollTop = 240

		await act(async () => {
			fireEvent.pointerDown(nestedScrollable)
			nestedScrollable.scrollTop = 120
			fireEvent.scroll(nestedScrollable)
			fireEvent.pointerUp(window)
		})

		const callsBeforeMessage = harness.scrollCalls
		await act(async () => {
			postState([...initialMessages, { type: "say", say: "text", ts: initialMessages[0].ts + 10, text: "next" }])
		})
		await flushEffects()
		expect(harness.scrollCalls).toBe(callsBeforeMessage + 1)
		expect(document.querySelector(".codicon-chevron-down")).toBeNull()
	})

	it("wheel-up intent disengages sticky follow and content shrink does not pull back down", async () => {
		const initialMessages = buildMessages(Date.now() - 3_000)
		await hydrate(2, initialMessages)
		await waitForCalls(2)
		await waitForCallsSettled()

		const scrollable = getScrollable()
		setupScrollableMetrics(scrollable, 1200, 400, 800)

		await act(async () => {
			fireEvent.wheel(scrollable, { deltaY: -120 })
			scrollable.scrollTop = 780
			fireEvent.scroll(scrollable)
		})

		await expectChevronVisible()

		// Even after the grace window elapses, a passive scroll event without downward movement must NOT re-anchor.
		await advanceTimers(500)
		await act(async () => {
			fireEvent.scroll(scrollable)
		})
		await expectChevronVisible()

		// Genuinely scrolling downward to the bottom outside the grace window DOES re-anchor.
		await act(async () => {
			scrollable.scrollTop = 800
			fireEvent.scroll(scrollable)
		})
		await expectChevronHidden()
	})

	it("keeps pending approval controls visible while browsing history", async () => {
		const baseTs = Date.now() - 3_000
		const initialMessages = buildMessagesWithCheckpoint(baseTs)
		await hydrate(2, initialMessages)
		await waitForCalls(2)
		await waitForCallsSettled()

		const scrollable = getScrollable()
		await act(async () => {
			fireEvent.wheel(scrollable, { deltaY: -120 })
		})
		await expectChevronVisible()

		await act(async () => {
			postState([
				...initialMessages,
				{
					type: "ask",
					ask: "tool",
					ts: baseTs + 4,
					text: JSON.stringify({ tool: "finishTask" }),
				},
			])
		})
		await flushEffects()

		expect(document.querySelector(".codicon-chevron-down")).toBeTruthy()
		expect(document.querySelector("button[aria-label='chat:scrollToLatestCheckpoint']")).toBeNull()
		const completeButton = getButtonByText("chat:completeSubtaskAndReturn")
		expect(completeButton.disabled).toBe(false)
		expect(completeButton.closest("[data-tooltip]")?.getAttribute("data-tooltip")).toBe(
			"chat:completeSubtaskAndReturn",
		)

		fireEvent.click(completeButton)
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "askResponse", askResponse: "yesButtonClicked" })
	})

	it("keeps two-button approvals actionable while browsing history", async () => {
		const baseTs = Date.now() - 3_000
		await hydrate(2, buildMessages(baseTs))
		await waitForCalls(2)
		await waitForCallsSettled()

		await act(async () => {
			fireEvent.wheel(getScrollable(), { deltaY: -120 })
			postState([
				...buildMessages(baseTs),
				{
					type: "ask",
					ask: "tool",
					ts: baseTs + 3,
					text: JSON.stringify({ tool: "editedExistingFile", batchDiffs: [] }),
				},
			])
		})
		await flushEffects()

		expect(document.querySelector(".codicon-chevron-down")).toBeTruthy()
		const approveButton = getButtonByText("chat:edit-batch.approve.title")
		const denyButton = getButtonByText("chat:edit-batch.deny.title")
		expect(approveButton.disabled).toBe(false)
		expect(denyButton.disabled).toBe(false)
		expect(approveButton.closest("[data-tooltip]")?.getAttribute("data-tooltip")).toBe(
			"chat:edit-batch.approve.title",
		)
		expect(denyButton.closest("[data-tooltip]")?.getAttribute("data-tooltip")).toBe("chat:edit-batch.deny.title")

		fireEvent.click(denyButton)
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "askResponse", askResponse: "noButtonClicked" })
	})

	it("hydration completion cannot override user escape hatch", async () => {
		const initialMessages = buildMessages(Date.now() - 3_000)
		await hydrate(Number.POSITIVE_INFINITY, initialMessages)
		await waitForCalls(1)

		await act(async () => {
			fireEvent.keyDown(window, { key: "PageUp" })
		})

		const callsAfterEscape = harness.scrollCalls
		await advanceTimers(700)

		expect(harness.scrollCalls).toBe(callsAfterEscape)
		await expectChevronVisible()
	})

	it("scroll-to-bottom CTA re-anchors with one interaction", async () => {
		const initialMessages = buildMessages(Date.now() - 3_000)
		await hydrate(2, initialMessages)
		await waitForCalls(2)
		await waitForCallsSettled()

		await act(async () => {
			fireEvent.keyDown(window, { key: "PageUp" })
		})

		await advanceTimers(100)
		await expectChevronVisible()

		const callsBeforeClick = harness.scrollCalls
		harness.atBottomAfterCalls = callsBeforeClick + 1

		await act(async () => {
			getScrollToBottomButton().click()
		})

		await waitForCalls(callsBeforeClick + 1)
		await advanceTimers(50)
		await waitForCallsSettled()
		await expectChevronHidden()

		const callsAfterAnchor = harness.scrollCalls
		await act(async () => {
			postState([...initialMessages, { type: "say", say: "text", ts: initialMessages[0].ts + 10, text: "next" }])
		})
		await flushEffects()
		expect(harness.scrollCalls).toBe(callsAfterAnchor + 1)
	})

	it("shows jump-to-checkpoint button and scrolls to latest checkpoint", async () => {
		await hydrate(2, buildMessagesWithCheckpoint(Date.now() - 3_000))
		await waitForCalls(2)
		await waitForCallsSettled()

		await act(async () => {
			fireEvent.keyDown(window, { key: "PageUp" })
		})

		await advanceTimers(100)
		await expectChevronVisible()

		const checkpointButton = document.querySelector("button[aria-label='chat:scrollToLatestCheckpoint']")
		expect(checkpointButton).toBeInstanceOf(HTMLButtonElement)

		const callsBeforeClick = harness.scrollCalls

		await act(async () => {
			;(checkpointButton as HTMLButtonElement).click()
		})

		expect(harness.scrollCalls).toBe(callsBeforeClick + 1)
		expect(harness.scrollToIndexArgs.at(-1)).toMatchObject({
			index: 1,
			align: "center",
			smooth: true,
		})
	})

	it("repeated checkpoint clicks step backward through previous checkpoints", async () => {
		await hydrate(2, buildMessagesWithMultipleCheckpoints(Date.now() - 3_000))
		await waitForCalls(2)
		await waitForCallsSettled()

		await act(async () => {
			fireEvent.keyDown(window, { key: "PageUp" })
		})

		await advanceTimers(100)
		await expectChevronVisible()

		const checkpointButton = getScrollToCheckpointButton()

		await act(async () => {
			;(checkpointButton as HTMLButtonElement).click()
		})
		expect(harness.scrollToIndexArgs.at(-1)).toMatchObject({ index: 4, align: "center", smooth: true })

		await act(async () => {
			;(checkpointButton as HTMLButtonElement).click()
		})
		expect(harness.scrollToIndexArgs.at(-1)).toMatchObject({ index: 2, align: "center", smooth: true })

		await act(async () => {
			;(checkpointButton as HTMLButtonElement).click()
		})
		expect(harness.scrollToIndexArgs.at(-1)).toMatchObject({ index: 0, align: "center", smooth: true })

		// Once at the oldest checkpoint, additional clicks keep targeting it.
		await act(async () => {
			;(checkpointButton as HTMLButtonElement).click()
		})
		expect(harness.scrollToIndexArgs.at(-1)).toMatchObject({ index: 0, align: "center", smooth: true })
	})
})
