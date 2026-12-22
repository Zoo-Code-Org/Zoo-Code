/**
 * Characterization suite for `useScrollLifecycle`'s debounced scroll command.
 *
 * `scrollToBottomDebounced` uses a leading-edge debounce (10 ms window) that
 * is `.clear()`ed on unmount and issues an instant `scrollToIndex` without
 * smooth animation so auto-follow never fights mouse-wheel scrolling.
 */
import { act, renderHook } from "@testing-library/react"
import type { ScrollListHandle } from "../useScrollLifecycle"
import { useScrollLifecycle } from "../useScrollLifecycle"

const DEBOUNCE_WINDOW_MS = 10

type ScrollCall = [number, { align?: "start" | "center" | "end" | "nearest"; smooth?: boolean }?]

function makeVirtualizerRef() {
	const scrollToIndex = vi.fn<(...args: ScrollCall) => void>()
	const ref = { current: { scrollToIndex } as unknown as ScrollListHandle }
	return { ref, scrollToIndex }
}

function makeContainerRef() {
	const element = document.createElement("div")
	document.body.appendChild(element)
	return { current: element }
}

function renderScrollLifecycle(
	overrides: Partial<Parameters<typeof useScrollLifecycle>[0]> = {},
	virtualizerRef = makeVirtualizerRef(),
) {
	const hook = renderHook(() =>
		useScrollLifecycle({
			virtualizerRef: virtualizerRef.ref,
			scrollContainerRef: makeContainerRef(),
			scrollViewportRef: makeContainerRef(),
			itemCount: 3,
			taskTs: undefined,
			isStreaming: false,
			isHidden: false,
			hasTask: true,
			...overrides,
		}),
	)
	return { ...hook, scrollToIndex: virtualizerRef.scrollToIndex }
}

/** Drives the hook into ANCHORED_FOLLOWING via an explicit scroll-to-bottom click. */
function enterAnchoredFollowing(
	result: { current: ReturnType<typeof useScrollLifecycle> },
	scrollToIndex: ReturnType<typeof makeVirtualizerRef>["scrollToIndex"],
) {
	act(() => {
		result.current.handleScrollToBottomClick()
		vi.advanceTimersByTime(50)
	})
	scrollToIndex.mockClear()
	expect(result.current.scrollPhaseRef.current).toBe("ANCHORED_FOLLOWING")
}

describe("useScrollLifecycle debounced scroll command", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
		document.body.innerHTML = ""
	})

	test("a taller row in anchored follow scrolls instantly on the leading edge", () => {
		const { result, scrollToIndex } = renderScrollLifecycle()
		enterAnchoredFollowing(result, scrollToIndex)

		act(() => {
			result.current.handleRowHeightChange(true)
		})

		expect(scrollToIndex).toHaveBeenCalledTimes(1)
		expect(scrollToIndex).toHaveBeenCalledWith(2, { align: "end" })
	})

	test("a burst of taller rows collapses into one scroll call", () => {
		const { result, scrollToIndex } = renderScrollLifecycle()
		enterAnchoredFollowing(result, scrollToIndex)

		act(() => {
			result.current.handleRowHeightChange(true)
			vi.advanceTimersByTime(3)
			result.current.handleRowHeightChange(true)
			vi.advanceTimersByTime(3)
			result.current.handleRowHeightChange(true)
		})

		expect(scrollToIndex).toHaveBeenCalledTimes(1)
	})

	test("the scroll command is never deferred to the trailing edge", () => {
		const { result, scrollToIndex } = renderScrollLifecycle()
		enterAnchoredFollowing(result, scrollToIndex)

		act(() => {
			result.current.handleRowHeightChange(true)
		})
		expect(scrollToIndex).toHaveBeenCalledTimes(1)

		act(() => {
			vi.advanceTimersByTime(DEBOUNCE_WINDOW_MS * 100)
		})

		expect(scrollToIndex).toHaveBeenCalledTimes(1)
	})

	test("the window reopens once 10 ms have elapsed since the last taller row", () => {
		const { result, scrollToIndex } = renderScrollLifecycle()
		enterAnchoredFollowing(result, scrollToIndex)

		act(() => {
			result.current.handleRowHeightChange(true)
		})
		act(() => {
			vi.advanceTimersByTime(DEBOUNCE_WINDOW_MS)
		})
		act(() => {
			result.current.handleRowHeightChange(true)
		})

		expect(scrollToIndex).toHaveBeenCalledTimes(2)
	})

	test("a shorter row scrolls immediately, not through the debounce", () => {
		const { result, scrollToIndex } = renderScrollLifecycle()
		enterAnchoredFollowing(result, scrollToIndex)

		act(() => {
			result.current.handleRowHeightChange(false)
		})

		expect(scrollToIndex).toHaveBeenCalledWith(2, { align: "end" })
	})

	test("unmount clears the pending window so a late timer cannot scroll", () => {
		const { result, scrollToIndex, unmount } = renderScrollLifecycle()
		enterAnchoredFollowing(result, scrollToIndex)

		act(() => {
			result.current.handleRowHeightChange(true)
		})
		expect(scrollToIndex).toHaveBeenCalledTimes(1)

		unmount()

		expect(vi.getTimerCount()).toBe(0)

		act(() => {
			vi.advanceTimersByTime(DEBOUNCE_WINDOW_MS * 100)
		})

		expect(scrollToIndex).toHaveBeenCalledTimes(1)
	})

	test("no scroll is issued while the user browses history", () => {
		const { result, scrollToIndex } = renderScrollLifecycle()

		act(() => {
			result.current.handleRowHeightChange(true)
		})

		expect(scrollToIndex).not.toHaveBeenCalled()
	})
})
