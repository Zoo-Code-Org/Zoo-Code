/**
 * useScrollLifecycle
 *
 * Kilo Code-style chat scroll lifecycle built for native overflow scrolling + Virtua `Virtualizer`.
 *
 * - Task switch enters `HYDRATING_PINNED_TO_BOTTOM` and pins to the bottom without smooth animation
 * - User escape intent (wheel-up / keyboard-nav-up / scrollbar drag / text selection / row expansion)
 *   moves to `USER_BROWSING_HISTORY` and never fights user input
 * - Auto-follow only resumes when the user explicitly clicks scroll-to-bottom or genuinely scrolls
 *   downward to the very bottom outside the short interaction grace window
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useEvent } from "react-use"

import { leadingEdgeDebounce } from "@src/utils/leadingEdgeDebounce"

const HYDRATION_WINDOW_MS = 600
const HYDRATION_RETRY_WINDOW_MS = 160
const USER_SCROLL_GRACE_MS = 300
const BOTTOM_THRESHOLD_PX = 10
const RESUME_AT_BOTTOM_THRESHOLD_PX = 4
const PROGRAMMATIC_SCROLL_WINDOW_MS = 80

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ScrollPhase = "HYDRATING_PINNED_TO_BOTTOM" | "ANCHORED_FOLLOWING" | "USER_BROWSING_HISTORY"

export type ScrollFollowDisengageSource = "wheel-up" | "row-expansion" | "keyboard-nav-up" | "pointer-scroll-up"

export interface ScrollListHandle {
	scrollToIndex: (index: number, opts?: { align?: "start" | "center" | "end" | "nearest"; smooth?: boolean }) => void
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const isEditableKeyboardTarget = (target: EventTarget | null): boolean => {
	if (!(target instanceof HTMLElement)) {
		return false
	}
	if (target.isContentEditable) {
		return true
	}
	const tagName = target.tagName
	return tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT"
}

const isScrollableElement = (el: HTMLElement | null): el is HTMLElement => {
	return !!el && el.scrollHeight > el.clientHeight + 1
}

const getDistanceFromBottom = (el: HTMLElement): number => {
	return Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop)
}

// ---------------------------------------------------------------------------
// Hook interface
// ---------------------------------------------------------------------------

export interface UseScrollLifecycleOptions {
	virtualizerRef: React.RefObject<ScrollListHandle | null>
	scrollContainerRef: React.RefObject<HTMLDivElement | null>
	scrollViewportRef: React.RefObject<HTMLDivElement | null>
	itemCount: number
	taskTs: number | undefined
	isStreaming: boolean
	isHidden: boolean
	hasTask: boolean
}

export interface UseScrollLifecycleReturn {
	showScrollToBottom: boolean
	handleRowHeightChange: (isTaller: boolean) => void
	handleContentResize: () => void
	handleViewportScroll: () => void
	handleScrollToBottomClick: () => void
	enterUserBrowsingHistory: (source: ScrollFollowDisengageSource) => void
	scrollToBottomAuto: () => void
	isAtBottomRef: React.MutableRefObject<boolean>
	scrollPhaseRef: React.MutableRefObject<ScrollPhase>
}

// ---------------------------------------------------------------------------
// Hook implementation
// ---------------------------------------------------------------------------

export function useScrollLifecycle({
	virtualizerRef,
	scrollContainerRef,
	scrollViewportRef,
	itemCount,
	taskTs,
	isStreaming,
	isHidden,
	hasTask,
}: UseScrollLifecycleOptions): UseScrollLifecycleReturn {
	// --- Mounted guard ---
	const isMountedRef = useRef(true)

	// --- Phase & counts ---
	const scrollPhaseRef = useRef<ScrollPhase>("USER_BROWSING_HISTORY")
	const itemCountRef = useRef(itemCount)
	itemCountRef.current = itemCount

	// --- Visibility state (only UI state that needs re-render) ---
	const [showScrollToBottom, setShowScrollToBottom] = useState(false)

	// --- Bottom & scroll tracking ---
	const isAtBottomRef = useRef(false)
	const lastScrollTopRef = useRef<number | null>(null)
	const lastProgrammaticScrollAtRef = useRef(0)

	// --- Hydration window ---
	const isHydratingRef = useRef(false)
	const hydrationTimeoutRef = useRef<number | null>(null)
	const hydrationRetryUsedRef = useRef(false)

	// --- Pointer & wheel tracking ---
	const pointerStartedInChatRef = useRef(false)
	const pointerScrollActiveRef = useRef(false)
	const pointerScrollElementRef = useRef<HTMLElement | null>(null)
	const pointerScrollLastTopRef = useRef<number | null>(null)
	const lastUserScrollUpAtRef = useRef(0)

	// --- Re-anchor frame ---
	const reanchorAnimationFrameRef = useRef<number | null>(null)

	// -----------------------------------------------------------------------
	// Overflow-anchor & phase transitions
	// -----------------------------------------------------------------------

	const syncOverflowAnchor = useCallback(() => {
		const el = scrollViewportRef.current
		if (!el) {
			return
		}
		el.style.overflowAnchor = "none"
	}, [scrollViewportRef])

	const enterAnchoredFollowing = useCallback(() => {
		scrollPhaseRef.current = "ANCHORED_FOLLOWING"
		syncOverflowAnchor()
		setShowScrollToBottom(false)
	}, [syncOverflowAnchor])

	const enterUserBrowsingHistory = useCallback(
		(_source: ScrollFollowDisengageSource) => {
			lastUserScrollUpAtRef.current = performance.now()
			scrollPhaseRef.current = "USER_BROWSING_HISTORY"
			syncOverflowAnchor()
			setShowScrollToBottom(true)
		},
		[syncOverflowAnchor],
	)

	const cancelReanchorFrame = useCallback(() => {
		if (reanchorAnimationFrameRef.current !== null) {
			cancelAnimationFrame(reanchorAnimationFrameRef.current)
			reanchorAnimationFrameRef.current = null
		}
	}, [])

	// -----------------------------------------------------------------------
	// Scroll commands (instant, never smooth animation that fights the wheel)
	// -----------------------------------------------------------------------

	const pinViewportToBottom = useCallback(() => {
		const el = scrollViewportRef.current
		if (!el) {
			return false
		}
		if (!isScrollableElement(el)) {
			isAtBottomRef.current = true
			return false
		}
		lastProgrammaticScrollAtRef.current = performance.now()
		el.scrollTop = el.scrollHeight
		lastScrollTopRef.current = el.scrollTop
		isAtBottomRef.current = true
		return true
	}, [scrollViewportRef])

	const scrollToBottomAuto = useCallback(() => {
		pinViewportToBottom()
		const targetIndex = itemCountRef.current - 1
		if (targetIndex >= 0) {
			lastProgrammaticScrollAtRef.current = performance.now()
			virtualizerRef.current?.scrollToIndex(targetIndex, { align: "end" })
		}
	}, [pinViewportToBottom, virtualizerRef])

	const scrollToBottomDebounced = useMemo(
		() => leadingEdgeDebounce(() => scrollToBottomAuto(), 10),
		[scrollToBottomAuto],
	)

	const clearHydrationWindow = useCallback(() => {
		isHydratingRef.current = false
		hydrationRetryUsedRef.current = false
		if (hydrationTimeoutRef.current !== null) {
			window.clearTimeout(hydrationTimeoutRef.current)
			hydrationTimeoutRef.current = null
		}
	}, [])

	const finishHydrationWindow = useCallback(() => {
		if (!isMountedRef.current || !isHydratingRef.current) {
			return
		}

		if (scrollPhaseRef.current === "HYDRATING_PINNED_TO_BOTTOM") {
			const el = scrollViewportRef.current
			const viewportAtBottom = el
				? !isScrollableElement(el) || getDistanceFromBottom(el) <= BOTTOM_THRESHOLD_PX
				: isAtBottomRef.current

			if (viewportAtBottom) {
				enterAnchoredFollowing()
			} else {
				if (!hydrationRetryUsedRef.current) {
					hydrationRetryUsedRef.current = true
					scrollToBottomAuto()
					hydrationTimeoutRef.current = window.setTimeout(() => {
						finishHydrationWindow()
					}, HYDRATION_RETRY_WINDOW_MS)
					return
				}

				enterAnchoredFollowing()
			}
		}

		clearHydrationWindow()
	}, [clearHydrationWindow, enterAnchoredFollowing, scrollToBottomAuto, scrollViewportRef])

	const startHydrationWindow = useCallback(() => {
		isHydratingRef.current = true
		hydrationRetryUsedRef.current = false
		if (hydrationTimeoutRef.current !== null) {
			window.clearTimeout(hydrationTimeoutRef.current)
		}
		hydrationTimeoutRef.current = window.setTimeout(() => {
			finishHydrationWindow()
		}, HYDRATION_WINDOW_MS)

		scrollToBottomAuto()
	}, [finishHydrationWindow, scrollToBottomAuto])

	// -----------------------------------------------------------------------
	// Lifecycle effects
	// -----------------------------------------------------------------------

	useEffect(() => {
		isMountedRef.current = true
		return () => {
			isMountedRef.current = false
			clearHydrationWindow()
			cancelReanchorFrame()
			scrollToBottomDebounced.clear()
		}
	}, [cancelReanchorFrame, clearHydrationWindow, scrollToBottomDebounced])

	// Task switch: reset and begin a short hydration window
	useEffect(() => {
		isAtBottomRef.current = false
		lastScrollTopRef.current = null
		lastUserScrollUpAtRef.current = 0
		clearHydrationWindow()
		cancelReanchorFrame()

		if (taskTs) {
			scrollPhaseRef.current = "HYDRATING_PINNED_TO_BOTTOM"
			syncOverflowAnchor()
			setShowScrollToBottom(false)
			startHydrationWindow()
		} else {
			scrollPhaseRef.current = "USER_BROWSING_HISTORY"
			syncOverflowAnchor()
			setShowScrollToBottom(false)
		}

		return () => {
			clearHydrationWindow()
			cancelReanchorFrame()
		}
	}, [cancelReanchorFrame, clearHydrationWindow, startHydrationWindow, syncOverflowAnchor, taskTs])

	// Follow newly appended items when anchored or hydrating
	useEffect(() => {
		if (!taskTs || itemCount <= 0) {
			return
		}
		if (scrollPhaseRef.current === "USER_BROWSING_HISTORY" || pointerScrollActiveRef.current) {
			return
		}
		if (performance.now() - lastUserScrollUpAtRef.current < USER_SCROLL_GRACE_MS) {
			return
		}

		scrollToBottomAuto()
	}, [itemCount, scrollToBottomAuto, taskTs])

	// -----------------------------------------------------------------------
	// Content & row height changes
	// -----------------------------------------------------------------------

	const handleRowHeightChange = useCallback(
		(isTaller: boolean) => {
			if (
				scrollPhaseRef.current === "USER_BROWSING_HISTORY" ||
				scrollPhaseRef.current === "HYDRATING_PINNED_TO_BOTTOM" ||
				pointerScrollActiveRef.current
			) {
				return
			}

			const shouldForcePinForAnchoredStreaming = scrollPhaseRef.current === "ANCHORED_FOLLOWING" && isStreaming
			if (isAtBottomRef.current || shouldForcePinForAnchoredStreaming) {
				if (isTaller) {
					scrollToBottomDebounced()
				} else {
					scrollToBottomAuto()
				}
			}
		},
		[isStreaming, scrollToBottomAuto, scrollToBottomDebounced],
	)

	const handleContentResize = useCallback(() => {
		if (scrollPhaseRef.current === "USER_BROWSING_HISTORY" || pointerScrollActiveRef.current) {
			return
		}

		if (scrollPhaseRef.current === "HYDRATING_PINNED_TO_BOTTOM") {
			pinViewportToBottom()
			return
		}

		if (isAtBottomRef.current || isStreaming) {
			pinViewportToBottom()
		}
	}, [isStreaming, pinViewportToBottom])

	// -----------------------------------------------------------------------
	// Native scroll listener (direction-aware, sticky browsing mode)
	// -----------------------------------------------------------------------

	const handleViewportScroll = useCallback(() => {
		const el = scrollViewportRef.current
		if (!el) {
			return
		}

		const currentTop = el.scrollTop
		const previousTop = lastScrollTopRef.current
		const isScrollingUp = previousTop !== null && currentTop < previousTop - 1
		const isScrollingDown = previousTop !== null && currentTop > previousTop + 0.5
		lastScrollTopRef.current = currentTop

		if (!isScrollableElement(el)) {
			isAtBottomRef.current = true
			if (scrollPhaseRef.current === "USER_BROWSING_HISTORY") {
				enterAnchoredFollowing()
			}
			return
		}

		const distanceFromBottom = getDistanceFromBottom(el)
		const isAtBottomNow = distanceFromBottom <= BOTTOM_THRESHOLD_PX
		isAtBottomRef.current = isAtBottomNow

		const currentPhase = scrollPhaseRef.current
		const now = performance.now()
		const isProgrammaticWindow = now - lastProgrammaticScrollAtRef.current < PROGRAMMATIC_SCROLL_WINDOW_MS

		if (
			currentPhase === "ANCHORED_FOLLOWING" &&
			isScrollingUp &&
			!isAtBottomNow &&
			!isProgrammaticWindow &&
			!isHydratingRef.current
		) {
			enterUserBrowsingHistory("pointer-scroll-up")
			return
		}

		if (currentPhase === "HYDRATING_PINNED_TO_BOTTOM") {
			setShowScrollToBottom(false)
			return
		}

		if (currentPhase === "USER_BROWSING_HISTORY") {
			const inRecentGrace = now - lastUserScrollUpAtRef.current < USER_SCROLL_GRACE_MS
			if (
				isScrollingDown &&
				distanceFromBottom <= RESUME_AT_BOTTOM_THRESHOLD_PX &&
				!inRecentGrace &&
				!isProgrammaticWindow
			) {
				enterAnchoredFollowing()
			} else {
				setShowScrollToBottom(true)
			}
			return
		}

		if (!isAtBottomNow && pointerScrollActiveRef.current) {
			enterUserBrowsingHistory("pointer-scroll-up")
			return
		}

		if (
			!isAtBottomNow &&
			isStreaming &&
			!isProgrammaticWindow &&
			now - lastUserScrollUpAtRef.current >= USER_SCROLL_GRACE_MS
		) {
			pinViewportToBottom()
			setShowScrollToBottom(false)
			return
		}

		setShowScrollToBottom(false)
	}, [enterAnchoredFollowing, enterUserBrowsingHistory, isStreaming, pinViewportToBottom, scrollViewportRef])

	// -----------------------------------------------------------------------
	// Scroll-to-bottom click handler
	// -----------------------------------------------------------------------

	const handleScrollToBottomClick = useCallback(() => {
		lastUserScrollUpAtRef.current = 0
		isAtBottomRef.current = true
		enterAnchoredFollowing()
		scrollToBottomAuto()
		cancelReanchorFrame()
		reanchorAnimationFrameRef.current = requestAnimationFrame(() => {
			reanchorAnimationFrameRef.current = null
			if (scrollPhaseRef.current === "ANCHORED_FOLLOWING") {
				scrollToBottomAuto()
			}
		})
	}, [cancelReanchorFrame, enterAnchoredFollowing, scrollToBottomAuto])

	// -----------------------------------------------------------------------
	// User intent: wheel
	// -----------------------------------------------------------------------

	const handleWheel = useCallback(
		(event: Event) => {
			const wheelEvent = event as WheelEvent
			if (wheelEvent.deltaY < 0 && scrollContainerRef.current?.contains(wheelEvent.target as Node)) {
				enterUserBrowsingHistory("wheel-up")
			}
		},
		[enterUserBrowsingHistory, scrollContainerRef],
	)
	useEvent("wheel", handleWheel, window, { passive: true })

	// -----------------------------------------------------------------------
	// User intent: pointer drag & text selection
	// -----------------------------------------------------------------------

	const hasActiveChatSelection = useCallback((): boolean => {
		const container = scrollContainerRef.current
		const selection = typeof document.getSelection === "function" ? document.getSelection() : null
		if (!container || !selection || selection.isCollapsed || selection.rangeCount === 0) {
			return false
		}
		const range = selection.getRangeAt(0)
		return container.contains(range.startContainer) || container.contains(range.endContainer)
	}, [scrollContainerRef])

	const handlePointerDown = useCallback(
		(event: Event) => {
			const pointerEvent = event as PointerEvent
			const pointerTarget = pointerEvent.target
			if (!(pointerTarget instanceof HTMLElement) || !scrollContainerRef.current?.contains(pointerTarget)) {
				pointerStartedInChatRef.current = false
				pointerScrollActiveRef.current = false
				pointerScrollElementRef.current = null
				pointerScrollLastTopRef.current = null
				return
			}

			pointerStartedInChatRef.current = true

			const scroller =
				(pointerTarget.closest(".scrollable") as HTMLElement | null) ??
				(pointerTarget.scrollHeight > pointerTarget.clientHeight ? pointerTarget : null)

			pointerScrollActiveRef.current = scroller !== null
			pointerScrollElementRef.current = scroller
			pointerScrollLastTopRef.current = scroller?.scrollTop ?? null
		},
		[scrollContainerRef],
	)

	const handlePointerEnd = useCallback(() => {
		const startedInChat = pointerStartedInChatRef.current
		pointerStartedInChatRef.current = false
		pointerScrollActiveRef.current = false
		pointerScrollElementRef.current = null
		pointerScrollLastTopRef.current = null

		if (startedInChat && hasActiveChatSelection()) {
			enterUserBrowsingHistory("pointer-scroll-up")
		}
	}, [enterUserBrowsingHistory, hasActiveChatSelection])

	const handlePointerActiveScroll = useCallback(
		(event: Event) => {
			if (!pointerScrollActiveRef.current) {
				return
			}

			const scrollTarget = event.target
			if (!(scrollTarget instanceof HTMLElement)) {
				return
			}

			if (!scrollContainerRef.current?.contains(scrollTarget)) {
				return
			}

			if (pointerScrollElementRef.current !== scrollTarget) {
				return
			}

			const previousTop = pointerScrollLastTopRef.current
			const currentTop = scrollTarget.scrollTop
			pointerScrollLastTopRef.current = currentTop

			if (previousTop !== null && currentTop < previousTop) {
				enterUserBrowsingHistory("pointer-scroll-up")
			}
		},
		[enterUserBrowsingHistory, scrollContainerRef],
	)

	useEvent("pointerdown", handlePointerDown, window, { passive: true })
	useEvent("pointerup", handlePointerEnd, window, { passive: true })
	useEvent("pointercancel", handlePointerEnd, window, { passive: true })
	useEvent("scroll", handlePointerActiveScroll, window, { passive: true, capture: true })

	// -----------------------------------------------------------------------
	// User intent: keyboard navigation
	// -----------------------------------------------------------------------

	const handleScrollKeyDown = useCallback(
		(event: Event) => {
			const keyEvent = event as KeyboardEvent

			if (!hasTask || isHidden) {
				return
			}

			if (keyEvent.metaKey || keyEvent.ctrlKey || keyEvent.altKey) {
				return
			}

			const isScrollUpKey =
				keyEvent.key === "PageUp" ||
				keyEvent.key === "Home" ||
				keyEvent.key === "ArrowUp" ||
				(keyEvent.key === " " && keyEvent.shiftKey)
			if (!isScrollUpKey) {
				return
			}

			if (isEditableKeyboardTarget(keyEvent.target)) {
				return
			}

			const activeElement = document.activeElement
			const focusInsideChat =
				activeElement instanceof HTMLElement && !!scrollContainerRef.current?.contains(activeElement)
			const eventTargetInsideChat =
				keyEvent.target instanceof Node && !!scrollContainerRef.current?.contains(keyEvent.target)

			if (focusInsideChat || eventTargetInsideChat || activeElement === document.body) {
				enterUserBrowsingHistory("keyboard-nav-up")
			}
		},
		[enterUserBrowsingHistory, hasTask, isHidden, scrollContainerRef],
	)
	useEvent("keydown", handleScrollKeyDown, window)

	// -----------------------------------------------------------------------
	// Return public API
	// -----------------------------------------------------------------------

	return {
		showScrollToBottom,
		handleRowHeightChange,
		handleContentResize,
		handleViewportScroll,
		handleScrollToBottomClick,
		enterUserBrowsingHistory,
		scrollToBottomAuto,
		isAtBottomRef,
		scrollPhaseRef,
	}
}
