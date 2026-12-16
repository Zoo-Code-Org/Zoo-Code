import React from "react"

import { act, fireEvent, render, screen } from "@/utils/test-utils"

import {
	getReasoningEffortDisplayLabel,
	reasoningEffortArtwork,
	ReasoningEffortIcon,
	type ReasoningEffortIconValue,
} from "../ReasoningEffortIcon"

class MockImage {
	static instances: MockImage[] = []

	onload: (() => void) | null = null
	onerror: (() => void) | null = null
	src = ""

	constructor() {
		MockImage.instances.push(this)
	}
}

function createMediaQueryList(initialMatches = false) {
	const mediaQuery = new EventTarget()
	Object.defineProperties(mediaQuery, {
		matches: { value: initialMatches, writable: true },
		media: { value: "(prefers-reduced-motion: reduce)" },
		onchange: { value: null, writable: true },
	})
	Object.assign(mediaQuery, {
		addListener: () => undefined,
		removeListener: () => undefined,
		dispatchEvent: EventTarget.prototype.dispatchEvent,
	})
	return mediaQuery as MediaQueryList & { matches: boolean }
}

function IconHarness({
	value,
	label = "Effort",
	secondValue,
}: {
	value: ReasoningEffortIconValue
	label?: string
	secondValue?: ReasoningEffortIconValue
}) {
	const firstRef = React.useRef<HTMLButtonElement>(null)
	const secondRef = React.useRef<HTMLButtonElement>(null)

	return (
		<>
			<button ref={firstRef} data-testid="first-row">
				<span>First label</span>
				<ReasoningEffortIcon value={value} label={label} size={24} hoverTargetRef={firstRef} />
			</button>
			{secondValue && (
				<button ref={secondRef} data-testid="second-row">
					<span>Second label</span>
					<ReasoningEffortIcon value={secondValue} label="Second" size={24} hoverTargetRef={secondRef} />
				</button>
			)}
		</>
	)
}

describe("ReasoningEffortIcon", () => {
	let mediaQuery: MediaQueryList & { matches: boolean }

	beforeEach(() => {
		MockImage.instances = []
		mediaQuery = createMediaQueryList()
		vi.stubGlobal("Image", MockImage)
		vi.stubGlobal(
			"matchMedia",
			vi.fn(() => mediaQuery),
		)
	})

	afterEach(() => vi.unstubAllGlobals())

	it.each([
		["default", "Brain", "Default"],
		["low", "Lemming", "Lemming (Low)"],
		["medium", "Meerkat", "Meerkat (Medium)"],
		["high", "Hawk", "Hawk (High)"],
		["xhigh", "Elephant", "Elephant (Extra High)"],
		["max", "Mandrill", "Mandrill (Max)"],
	] satisfies Array<[ReasoningEffortIconValue, string, string]>)("maps %s to %s", (value, animal, expectedLabel) => {
		expect(reasoningEffortArtwork[value]?.animal).toBe(animal)
		expect(getReasoningEffortDisplayLabel(value, expectedLabel.replace(/^.+ \(|\)$/g, ""))).toBe(expectedLabel)
	})

	test("keeps the default brain static on hover", () => {
		render(<IconHarness value="default" label="Default" />)
		const icon = screen.getByTestId("reasoning-effort-icon-default")

		fireEvent.mouseEnter(screen.getByTestId("first-row"))

		expect(icon).toHaveAttribute("src", reasoningEffortArtwork.default.staticSrc)
		expect(icon).toHaveAttribute("data-animated", "false")
		expect(MockImage.instances).toHaveLength(0)
	})

	test("keeps the static image visible until preload completes, then restores it immediately on leave", () => {
		render(<IconHarness value="low" />)
		const row = screen.getByTestId("first-row")
		const icon = screen.getByTestId("reasoning-effort-icon-low")

		fireEvent.mouseEnter(row)
		expect(icon).toHaveAttribute("src", reasoningEffortArtwork.low.staticSrc)

		act(() => MockImage.instances[0].onload?.())
		expect(icon).toHaveAttribute("src", reasoningEffortArtwork.low.animatedSrc)

		fireEvent.mouseLeave(row)
		expect(icon).toHaveAttribute("src", reasoningEffortArtwork.low.staticSrc)
		expect(icon).toHaveAttribute("data-animated", "false")
	})

	test("animates only the hovered row", () => {
		render(<IconHarness value="medium" secondValue="high" />)
		act(() => MockImage.instances.forEach((image) => image.onload?.()))

		fireEvent.mouseEnter(screen.getByTestId("first-row"))

		expect(screen.getByTestId("reasoning-effort-icon-medium")).toHaveAttribute("data-animated", "true")
		expect(screen.getByTestId("reasoning-effort-icon-high")).toHaveAttribute("data-animated", "false")
	})

	test("does not reuse readiness from the previous animal while hovered", () => {
		const { rerender } = render(<IconHarness value="low" />)
		act(() => MockImage.instances[0]?.onload?.())
		fireEvent.mouseEnter(screen.getByTestId("first-row"))
		expect(screen.getByTestId("reasoning-effort-icon-low")).toHaveAttribute("data-animated", "true")

		rerender(<IconHarness value="xhigh" />)

		expect(screen.getByTestId("reasoning-effort-icon-xhigh")).toHaveAttribute(
			"src",
			reasoningEffortArtwork.xhigh.staticSrc,
		)
		expect(screen.getByTestId("reasoning-effort-icon-xhigh")).toHaveAttribute("data-animated", "false")
	})

	test("uses only static art and reacts to reduced-motion preference changes", () => {
		render(<IconHarness value="max" />)
		act(() => MockImage.instances[0].onload?.())
		const row = screen.getByTestId("first-row")
		const icon = screen.getByTestId("reasoning-effort-icon-max")
		fireEvent.mouseEnter(row)
		expect(icon).toHaveAttribute("data-animated", "true")

		mediaQuery.matches = true
		const changeEvent = new Event("change")
		Object.defineProperty(changeEvent, "matches", { value: true })
		act(() => mediaQuery.dispatchEvent(changeEvent))

		expect(icon).toHaveAttribute("src", reasoningEffortArtwork.max.staticSrc)
		expect(icon).toHaveAttribute("data-animated", "false")
	})
})
