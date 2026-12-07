import { PassThrough } from "node:stream"

import { describe, it, expect, vi } from "vitest"
import type { Key } from "ink"

import {
	GLOBAL_INPUT_SEQUENCES,
	consumeRawSequence,
	createForwardingStdin,
	isForwardDeleteSequence,
	isGlobalInputSequence,
	matchesGlobalSequence,
	recordRawSequence,
} from "../input.js"

function createKey(overrides: Partial<Key> = {}): Key {
	return {
		upArrow: false,
		downArrow: false,
		leftArrow: false,
		rightArrow: false,
		pageDown: false,
		pageUp: false,
		home: false,
		end: false,
		return: false,
		escape: false,
		ctrl: false,
		shift: false,
		tab: false,
		backspace: false,
		delete: false,
		meta: false,
		super: false,
		...overrides,
	} as Key
}

describe("globalInputSequences", () => {
	describe("GLOBAL_INPUT_SEQUENCES registry", () => {
		it("should have ctrl-c registered", () => {
			const seq = GLOBAL_INPUT_SEQUENCES.find((s) => s.id === "ctrl-c")
			expect(seq).toBeDefined()
			expect(seq?.description).toContain("Exit")
		})

		it("should have ctrl-m registered", () => {
			const seq = GLOBAL_INPUT_SEQUENCES.find((s) => s.id === "ctrl-m")
			expect(seq).toBeDefined()
			expect(seq?.description).toContain("mode")
		})
	})

	describe("isGlobalInputSequence", () => {
		describe("Ctrl+C detection", () => {
			it("should match standard Ctrl+C", () => {
				const result = isGlobalInputSequence("c", createKey({ ctrl: true }))
				expect(result).toBeDefined()
				expect(result?.id).toBe("ctrl-c")
			})

			it("should not match plain 'c' key", () => {
				const result = isGlobalInputSequence("c", createKey())
				expect(result).toBeUndefined()
			})
		})

		describe("Ctrl+M detection", () => {
			it("should match standard Ctrl+M", () => {
				const result = isGlobalInputSequence("m", createKey({ ctrl: true }))
				expect(result).toBeDefined()
				expect(result?.id).toBe("ctrl-m")
			})

			it("should match CSI u encoding for Ctrl+M", () => {
				const result = isGlobalInputSequence("\x1b[109;5u", createKey())
				expect(result).toBeDefined()
				expect(result?.id).toBe("ctrl-m")
			})

			it("should match input ending with CSI u sequence", () => {
				const result = isGlobalInputSequence("[109;5u", createKey())
				expect(result).toBeDefined()
				expect(result?.id).toBe("ctrl-m")
			})

			it("should not match plain 'm' key", () => {
				const result = isGlobalInputSequence("m", createKey())
				expect(result).toBeUndefined()
			})
		})

		it("should return undefined for non-global sequences", () => {
			const result = isGlobalInputSequence("a", createKey())
			expect(result).toBeUndefined()
		})

		it("should return undefined for regular text input", () => {
			const result = isGlobalInputSequence("hello", createKey())
			expect(result).toBeUndefined()
		})
	})

	describe("matchesGlobalSequence", () => {
		it("should return true for matching sequence ID", () => {
			const result = matchesGlobalSequence("c", createKey({ ctrl: true }), "ctrl-c")
			expect(result).toBe(true)
		})

		it("should return false for non-matching sequence ID", () => {
			const result = matchesGlobalSequence("c", createKey({ ctrl: true }), "ctrl-m")
			expect(result).toBe(false)
		})

		it("should return false for non-existent sequence ID", () => {
			const result = matchesGlobalSequence("c", createKey({ ctrl: true }), "non-existent")
			expect(result).toBe(false)
		})

		it("should match ctrl-m with CSI u encoding", () => {
			const result = matchesGlobalSequence("\x1b[109;5u", createKey(), "ctrl-m")
			expect(result).toBe(true)
		})
	})

	describe("extensibility", () => {
		it("should have unique IDs for all sequences", () => {
			const ids = GLOBAL_INPUT_SEQUENCES.map((s) => s.id)
			const uniqueIds = new Set(ids)
			expect(uniqueIds.size).toBe(ids.length)
		})

		it("should have descriptions for all sequences", () => {
			for (const seq of GLOBAL_INPUT_SEQUENCES) {
				expect(seq.description).toBeTruthy()
				expect(seq.description.length).toBeGreaterThan(0)
			}
		})
	})

	// Issue #2840: Ink 6.8 maps the Backspace bytes \x7f and \x1b\x7f to
	// key.delete, so the flags alone cannot tell Backspace from the forward
	// Delete key. The classifier decides by the raw sequence family.
	describe("isForwardDeleteSequence", () => {
		it.each([
			["xterm CSI Delete ESC[3~", "\x1b[3~"],
			["modified CSI Delete ESC[3;5~", "\x1b[3;5~"],
			["rxvt Delete ESC[3$", "\x1b[3$"],
			["rxvt ctrl Delete ESC[3^", "\x1b[3^"],
			["application-mode Delete ESC O 5~", "\x1bO5~"],
		])("classifies %s as forward delete", (_label, seq) => {
			expect(isForwardDeleteSequence(seq)).toBe(true)
		})

		it.each([
			["bare DEL (Backspace key)", "\x7f"],
			["meta DEL (Option+Backspace)", "\x1b\x7f"],
			["^H (Backspace/Ctrl+H)", "\b"],
			["meta ^H", "\x1b\b"],
			["printable character", "a"],
			["empty input", ""],
		])("classifies %s as NOT forward delete", (_label, seq) => {
			expect(isForwardDeleteSequence(seq)).toBe(false)
		})
	})

	describe("raw sequence registry and forwarder", () => {
		it("consume clears the recorded chunk", () => {
			recordRawSequence("\x1b[3~")
			expect(consumeRawSequence()).toBe("\x1b[3~")
			expect(consumeRawSequence()).toBe("")
		})

		it("records each chunk before the forwarded stream sees it", async () => {
			const source = new PassThrough()
			const tee = createForwardingStdin(source)
			const seen: string[] = []
			// The dispatch-side consumer reads the registry the moment Ink
			// would observe the forwarded data. It must already hold THIS
			// chunk, never a stale one.
			tee.on("data", (chunk: Buffer) => {
				seen.push(consumeRawSequence())
				expect(chunk.toString("latin1")).toBe(seen[seen.length - 1])
			})
			source.write("\x1b[D")
			source.write("\x1b[3~")
			source.end()
			// Chunks flush one at a time (after the tee drains), so wait.
			await vi.waitFor(() => expect(seen).toHaveLength(2))
			expect(seen).toStrictEqual(["\x1b[D", "\x1b[3~"])
		})

		it("keeps each record aligned with its own chunk", async () => {
			// Regression for the record/dispatch race: whatever granularity
			// the source delivers (separate events or a coalesced burst),
			// every chunk the tee hands to Ink must carry its OWN record -
			// never a later overwrite and never an empty slot.
			const source = new PassThrough()
			const tee = createForwardingStdin(source)
			const seen: Array<{ chunk: string; record: string }> = []
			tee.on("readable", () => {
				let chunk: string | Buffer | null = tee.read()
				while (chunk !== null) {
					const text = typeof chunk === "string" ? chunk : chunk.toString("latin1")
					seen.push({ chunk: text, record: consumeRawSequence() })
					chunk = tee.read()
				}
			})
			// Sequential chunks: each drains before the next is written.
			source.write("\x1b[D")
			await vi.waitFor(() => expect(seen).toHaveLength(1))
			expect(seen[0]).toStrictEqual({ chunk: "\x1b[D", record: "\x1b[D" })
			// Burst: forward Delete then Backspace written back to back. The
			// source may coalesce them into one data event; whichever way it
			// splits, chunk and record must stay identical per delivery.
			source.write("\x1b[3~")
			source.write("\x7f")
			await vi.waitFor(() => {
				expect(
					seen
						.slice(1)
						.map((s) => s.chunk)
						.join(""),
				).toBe("\x1b[3~\x7f")
			})
			for (const entry of seen) {
				expect(entry.record).toBe(entry.chunk)
			}
			source.end()
			await vi.waitFor(() => expect(tee.writableEnded).toBe(true))
		})

		it("destroys the tee on a source error without an unhandled error", async () => {
			const source = new PassThrough()
			const tee = createForwardingStdin(source)
			source.emit("error", new Error("tty lost"))
			await vi.waitFor(() => expect(tee.destroyed).toBe(true))
		})

		it("finishes the tee when the source closes without end", async () => {
			const source = new PassThrough()
			const tee = createForwardingStdin(source)
			source.emit("close")
			await vi.waitFor(() => expect(tee.writableEnded).toBe(true))
		})

		it("mirrors bytes unchanged and delegates raw mode to the source", async () => {
			const source = new PassThrough()
			const setRawMode = vi.fn()
			const sourceWithRawMode = Object.assign(source, { setRawMode, isTTY: true })
			const tee = createForwardingStdin(sourceWithRawMode)
			expect(tee.isTTY).toBe(true)
			const mirrored: string[] = []
			tee.on("data", (chunk: Buffer) => {
				mirrored.push(chunk.toString("latin1"))
			})
			source.write("ab\x7f")
			source.end()
			await vi.waitFor(() => expect(mirrored).toHaveLength(1))
			expect(mirrored.join("")).toBe("ab\x7f")
			tee.setRawMode(true)
			expect(setRawMode).toHaveBeenCalledWith(true)
		})
	})
})
