import { render } from "ink-testing-library"
import { afterEach } from "vitest"
import { vi } from "vitest"

import { MultilineTextInput } from "../MultilineTextInput.js"

// A two-line draft: the cursor starts at the end (second line).
// The first line is the Up edge, the second line is the Down edge.
const DRAFT = "first line\nsecond line"

// Raw terminal byte sequences for the arrow keys.
const PLAIN_UP = "\x1b[A"
const PLAIN_DOWN = "\x1b[B"
const META_UP_XTERM = "\x1b[1;3A" // xterm-style Alt+Up
const META_UP_ESCESC = "\x1b\x1b[A" // macOS Terminal-style Option+Up
const META_DOWN_XTERM = "\x1b[1;3B" // xterm-style Alt+Down
const META_DOWN_ESCESC = "\x1b\x1b[B" // macOS Terminal-style Option+Down

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

interface InputHarness {
	unmount: () => void
	stdin: { write: (data: string) => void }
	upSpy: ReturnType<typeof vi.fn>
	downSpy: ReturnType<typeof vi.fn>
	changeSpy: ReturnType<typeof vi.fn>
}

const mounted: InputHarness[] = []

async function renderInput(value: string): Promise<InputHarness> {
	const upSpy = vi.fn()
	const downSpy = vi.fn()
	const changeSpy = vi.fn()
	const instance = render(
		<MultilineTextInput
			value={value}
			onChange={changeSpy}
			onUpAtFirstLine={upSpy}
			onDownAtLastLine={downSpy}
			columns={40}
		/>,
	)
	await tick()
	const harness: InputHarness = {
		unmount: instance.unmount,
		stdin: instance.stdin,
		upSpy,
		downSpy,
		changeSpy,
	}
	mounted.push(harness)
	return harness
}

afterEach(() => {
	while (mounted.length > 0) {
		mounted.pop()?.unmount()
	}
})

/** Move the cursor from the last line to the first line (an interior move). */
async function placeCursorOnFirstLine(harness: InputHarness) {
	harness.stdin.write(PLAIN_UP)
	await tick()
	vi.clearAllMocks()
}

describe("MultilineTextInput arrow dispatch", () => {
	describe("plain edge arrows never recall history", () => {
		it.each([
			["Up on the first line", PLAIN_UP, "up"],
			["Down on the last line", PLAIN_DOWN, "down"],
		])("plain %s stays in the draft", async (_label, bytes, edge) => {
			const harness = await renderInput(DRAFT)
			if (edge === "up") {
				// The cursor starts on the last line; move it to the Up edge first.
				await placeCursorOnFirstLine(harness)
				harness.stdin.write(bytes)
				await tick()
				expect(harness.upSpy).not.toHaveBeenCalled()
			} else {
				// The cursor already starts on the Down edge.
				harness.stdin.write(bytes)
				await tick()
				expect(harness.downSpy).not.toHaveBeenCalled()
			}
			// The in-progress edit stays untouched: no value change is emitted.
			expect(harness.changeSpy).not.toHaveBeenCalled()
		})
	})

	describe("modified edge arrows recall history", () => {
		it.each([
			["Alt+Up (xterm encoding)", META_UP_XTERM, "up"],
			["Alt+Up (macOS encoding)", META_UP_ESCESC, "up"],
			["Alt+Down (xterm encoding)", META_DOWN_XTERM, "down"],
			["Alt+Down (macOS encoding)", META_DOWN_ESCESC, "down"],
		])("%s at the edge triggers the history callback", async (_label, bytes, edge) => {
			const harness = await renderInput(DRAFT)
			if (edge === "up") {
				await placeCursorOnFirstLine(harness)
				harness.stdin.write(bytes)
				await tick()
				expect(harness.upSpy).toHaveBeenCalledTimes(1)
			} else {
				harness.stdin.write(bytes)
				await tick()
				expect(harness.downSpy).toHaveBeenCalledTimes(1)
			}
		})
	})

	describe("arrows inside the text move the cursor", () => {
		it("moves the cursor up a line and never recalls history", async () => {
			const harness = await renderInput(DRAFT)
			harness.stdin.write(PLAIN_UP)
			await tick()
			// The cursor should sit at the end of the first line now.
			harness.stdin.write("X")
			await tick()
			expect(harness.changeSpy).toHaveBeenCalledWith("first lineX\nsecond line")
			expect(harness.upSpy).not.toHaveBeenCalled()
		})

		it("moves the cursor down a line from the first line and never recalls history", async () => {
			const harness = await renderInput(DRAFT)
			await placeCursorOnFirstLine(harness)
			harness.stdin.write(PLAIN_DOWN)
			await tick()
			// The cursor should keep its column on the second line now.
			harness.stdin.write("X")
			await tick()
			expect(harness.changeSpy).toHaveBeenCalledWith("first line\nsecond linXe")
			expect(harness.downSpy).not.toHaveBeenCalled()
		})

		it("does not recall history on a modified arrow inside the text", async () => {
			const harness = await renderInput(DRAFT)
			// The cursor starts on the last line: an Alt+Up is an interior move.
			harness.stdin.write(META_UP_XTERM)
			await tick()
			expect(harness.upSpy).not.toHaveBeenCalled()
			expect(harness.changeSpy).not.toHaveBeenCalled()
		})
	})
})
