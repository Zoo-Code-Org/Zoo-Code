/**
 * Component-level traces for issue #2840.
 *
 * Ink 6.8 maps the terminal Backspace byte (\x7f, \x1b\x7f) to key.delete,
 * not key.backspace, so the parsed flags cannot tell Backspace from the
 * forward Delete key (ESC[3~ family). These tests replay the two failure
 * traces from docs/architecture/tla/CliKeyDelete.tla on the real component:
 * - Backspace (bare \x7f) must always delete backward (issue symptom pin).
 * - The CSI Delete-key family must delete forward; on the unfixed code it
 *   deletes backward (FlagBackward trace).
 * Bytes are fed through ink-testing-library stdin, which runs Ink's real
 * parse-keypress pipeline.
 */
import React, { useState } from "react"
import { describe, it, expect } from "vitest"
import { render } from "ink-testing-library"

import { recordRawSequence } from "@/lib/utils/input.js"

import { MultilineTextInput } from "../MultilineTextInput.js"

const LEFT = "\x1b[D"
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Feed raw bytes to a mounted MultilineTextInput and return the final value. */
async function typeSequence(initial: string, steps: string[]): Promise<string> {
	let latest = initial
	function Harness() {
		const [val, setVal] = useState(initial)
		return (
			<MultilineTextInput
				value={val}
				onChange={(v) => {
					latest = v
					setVal(v)
				}}
			/>
		)
	}
	const { stdin, unmount } = render(<Harness />)
	try {
		await sleep(30)
		for (const step of steps) {
			// Production wires stdin through createForwardingStdin, which records
			// each chunk before Ink receives it. Mirror that order here.
			recordRawSequence(step)
			stdin.write(step)
			await sleep(60)
		}
	} finally {
		unmount()
	}
	return latest
}

describe("MultilineTextInput delete routing (issue #2840)", () => {
	describe("Backspace key bytes delete backward", () => {
		it.each([
			["bare DEL (Backspace key on macOS terminals)", "\x7f"],
			["meta DEL (Option+Backspace)", "\x1b\x7f"],
			["^H (Backspace/Ctrl+H form)", "\b"],
		])("deletes the char before the cursor at end of line: %s", async (_label, seq) => {
			expect(await typeSequence("abc", [seq])).toBe("ab")
		})

		it("bare DEL is a no-op at index 0", async () => {
			expect(await typeSequence("abc", [LEFT, LEFT, LEFT, "\x7f"])).toBe("abc")
		})
	})

	describe("CSI Delete-key family deletes forward", () => {
		it.each([
			["xterm CSI Delete ESC[3~", "\x1b[3~"],
			["modified CSI Delete ESC[3;5~", "\x1b[3;5~"],
			["rxvt Delete ESC[3$", "\x1b[3$"],
			["rxvt ctrl Delete ESC[3^", "\x1b[3^"],
		])("deletes the char AFTER the cursor, not before: %s", async (_label, seq) => {
			// Cursor sits between b and c: forward delete removes c ("ab"),
			// the buggy backward route removes b ("ac").
			expect(await typeSequence("abc", [LEFT, seq])).toBe("ab")
		})

		it("ESC[3~ is a no-op at end of line", async () => {
			expect(await typeSequence("abc", ["\x1b[3~"])).toBe("abc")
		})

		it("ESC[3~ removes a full surrogate pair (emoji), not half of it", async () => {
			// Move the cursor onto the emoji, then forward delete must
			// remove both code units of the pair and leave "x".
			expect(await typeSequence("😀x", [LEFT, LEFT, LEFT, "\x1b[3~"])).toBe("x")
		})
	})

	it("still inserts printable characters", async () => {
		expect(await typeSequence("abc", ["z"])).toBe("abcz")
	})

	it("a multi-keypress chunk degrades its second delete press to backward (safe direction)", async () => {
		// One stdin chunk "\x1b[3~\x7f" parses into a Delete press and a
		// Backspace press. The single-slot registry holds one chunk, so
		// the second dispatch reads an empty record and must fall back
		// to backward delete - never route a Backspace forward.
		expect(await typeSequence("abc", [LEFT, "\x1b[3~\x7f"])).toBe("a")
	})
})
