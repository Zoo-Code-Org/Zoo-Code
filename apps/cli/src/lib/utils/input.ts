/**
 * Global Input Sequences Registry
 *
 * This module centralizes the definition of input sequences that should be
 * handled at the App level (or other top-level components) and ignored by
 * child components like MultilineTextInput.
 *
 * When adding new global shortcuts:
 * 1. Add the sequence definition to GLOBAL_INPUT_SEQUENCES
 * 2. The App.tsx useInput handler should check for and handle the sequence
 * 3. Child components automatically ignore these via isGlobalInputSequence()
 */

import { PassThrough } from "node:stream"

import type { Key } from "ink"

/**
 * Definition of a global input sequence
 */
export interface GlobalInputSequence {
	/** Unique identifier for the sequence */
	id: string
	/** Human-readable description */
	description: string
	/**
	 * Matcher function - returns true if the input matches this sequence.
	 * @param input - The raw input string from useInput
	 * @param key - The parsed key object from useInput
	 */
	matches: (input: string, key: Key) => boolean
}

/**
 * Registry of all global input sequences that should be handled at the App level
 * and ignored by child components (like MultilineTextInput).
 *
 * Add new global shortcuts here to ensure they're properly handled throughout
 * the application.
 */
export const GLOBAL_INPUT_SEQUENCES: GlobalInputSequence[] = [
	{
		id: "ctrl-c",
		description: "Exit application (with confirmation)",
		matches: (input, key) => key.ctrl && input === "c",
	},
	{
		id: "ctrl-m",
		description: "Cycle through modes",
		matches: (input, key) => {
			// Standard Ctrl+M detection
			if (key.ctrl && input === "m") return true
			// CSI u encoding: ESC [ 109 ; 5 u (kitty keyboard protocol)
			// 109 = 'm' ASCII code, 5 = Ctrl modifier
			if (input === "\x1b[109;5u") return true
			if (input.endsWith("[109;5u")) return true
			return false
		},
	},
	{
		id: "ctrl-t",
		description: "Toggle TODO list viewer",
		matches: (input, key) => {
			// Standard Ctrl+T detection
			if (key.ctrl && input === "t") return true
			// CSI u encoding: ESC [ 116 ; 5 u (kitty keyboard protocol)
			// 116 = 't' ASCII code, 5 = Ctrl modifier
			if (input === "\x1b[116;5u") return true
			if (input.endsWith("[116;5u")) return true
			return false
		},
	},
	// Add more global sequences here as needed:
	// {
	//   id: "ctrl-n",
	//   description: "New task",
	//   matches: (input, key) => key.ctrl && input === "n",
	// },
]

/**
 * Only the CSI Delete-key family is a true forward delete. Bare/meta \x7f is
 * the Backspace key (Ink 6.8 maps it to key.delete) and must delete backward.
 */
export function isForwardDeleteSequence(input: string): boolean {
	return input.startsWith("\x1b[3") || input.startsWith("\x1bO5")
}

/**
 * Raw stdin chunk registry.
 *
 * Ink 6.8 blanks `input` in useInput for every non-alphanumeric key
 * (delete and backspace included), so a component cannot tell the
 * Backspace byte from the Delete-key CSI family (issue #2840). The CLI
 * entry forwards stdin through a tee that records each raw chunk here
 * BEFORE Ink receives it, so every dispatched keypress can read the
 * chunk it was sent with. A missed or empty record degrades to backward
 * delete, which is the pre-fix behavior.
 */
let lastRawSequence = ""

export function recordRawSequence(chunk: string): void {
	lastRawSequence = chunk
}

export function consumeRawSequence(): string {
	const raw = lastRawSequence
	lastRawSequence = ""
	return raw
}

/**
 * Minimal shape of a stdin-like stream the forwarder needs.
 */
export interface RawStdinSource {
	on(event: string, listener: (...args: unknown[]) => void): unknown
	once(event: string, listener: (...args: unknown[]) => void): unknown
	setRawMode?: (mode: boolean) => unknown
	ref?: () => unknown
	unref?: () => unknown
	isTTY?: boolean
}

export type ForwardedStdin = PassThrough & {
	isTTY?: boolean
	setRawMode: (mode: boolean) => void
	ref: () => void
	unref: () => void
}

/**
 * Build the Ink stdin: a PassThrough that mirrors `source` (usually
 * process.stdin) while recording each raw chunk BEFORE the mirror
 * receives it. Chunks are forwarded ONE AT A TIME: the next queued
 * chunk is recorded and written only after Ink's pump has drained the
 * tee (readableLength 0), so a record can never be overwritten before
 * its dispatch consumes it. A multi-keypress chunk still splits inside
 * Ink; its later dispatches read an empty record and fall back to
 * backward delete, the safe direction. Raw mode, ref and unref are
 * delegated to the real stdin.
 */
export function createForwardingStdin(source: RawStdinSource): ForwardedStdin {
	const tee: ForwardedStdin = Object.assign(new PassThrough(), {
		isTTY: source.isTTY,
		setRawMode: (mode: boolean): void => {
			source.setRawMode?.(mode)
		},
		ref: (): void => {
			source.ref?.()
		},
		unref: (): void => {
			source.unref?.()
		},
	})
	// A destroyed tee must fail loud, not throw an unhandled 'error' event:
	// log it, then let Ink's pump see end-of-stream.
	tee.on("error", (err: Error) => {
		console.error("[CLI] stdin stream error:", err)
	})
	const queue: string[] = []
	let sourceEnded = false
	let pumping = false
	let busySpins = 0
	// Single pump loop: write one queued chunk (recording it first), then
	// wait until Ink's pump has drained the tee before releasing the next.
	// One chunk in flight at a time keeps each record aligned with its own
	// dispatch; a multi-keypress chunk still splits inside Ink and its
	// later dispatches read an empty record (backward, the safe direction).
	const pump = (): void => {
		setImmediate(() => {
			if (tee.destroyed) return
			if (tee.readableLength > 0) {
				// The current chunk is not drained yet. Bounded spin, then
				// resume on the next readable if a reader is slow.
				busySpins += 1
				if (busySpins > 1000) {
					busySpins = 0
					tee.once("readable", () => pump())
					return
				}
				pump()
				return
			}
			busySpins = 0
			if (queue.length > 0) {
				const next = queue.shift() as string
				recordRawSequence(next)
				tee.write(next)
				pump()
				return
			}
			pumping = false
			if (sourceEnded && !tee.writableEnded) {
				// Grace turn: the source may still deliver pending data
				// events after its end event. Close only once they landed.
				setImmediate(() => {
					if (tee.destroyed || tee.writableEnded) return
					if (queue.length > 0 || tee.readableLength > 0) {
						if (!pumping) {
							pumping = true
							pump()
						}
						return
					}
					tee.end()
				})
			}
		})
	}
	source.on("data", (...args: unknown[]) => {
		const chunk = args[0]
		const text = typeof chunk === "string" ? chunk : (chunk as Buffer).toString("latin1")
		queue.push(text)
		if (!pumping) {
			pumping = true
			pump()
		}
	})
	source.once("end", () => {
		// Let any queued chunks flush first; the pump ends the tee when the
		// queue is empty and the tee is drained. A pending data event lands
		// before the pump's first tick, so starting a chain here is safe.
		sourceEnded = true
		if (!pumping && !tee.destroyed && !tee.writableEnded) {
			pumping = true
			pump()
		}
	})
	// Forward stream death (tty loss, EIO) and mirror close so Ink's pump
	// never waits on a source that is already gone.
	source.on("error", (...args: unknown[]) => {
		const err = args[0]
		tee.destroy(err instanceof Error ? err : undefined)
	})
	source.once("close", () => {
		// The source closes as soon as its own data is consumed, which can
		// happen before the pump has written anything. The pump's terminal
		// branch owns tee termination; just mark and let it finish.
		sourceEnded = true
		if (!pumping && !tee.destroyed && !tee.writableEnded) {
			pumping = true
			pump()
		}
	})
	return tee
}

/**
 * Check if an input matches any global input sequence.
 *
 * Use this in child components (like MultilineTextInput) to determine
 * if input should be ignored because it will be handled by a parent component.
 *
 * @param input - The raw input string from useInput
 * @param key - The parsed key object from useInput
 * @returns The matching GlobalInputSequence, or undefined if no match
 *
 * @example
 * ```tsx
 * useInput((input, key) => {
 *   // Ignore inputs handled at App level
 *   if (isGlobalInputSequence(input, key)) {
 *     return
 *   }
 *   // Handle component-specific input...
 * })
 * ```
 */
export function isGlobalInputSequence(input: string, key: Key): GlobalInputSequence | undefined {
	return GLOBAL_INPUT_SEQUENCES.find((seq) => seq.matches(input, key))
}

/**
 * Check if an input matches a specific global input sequence by ID.
 *
 * @param input - The raw input string from useInput
 * @param key - The parsed key object from useInput
 * @param id - The sequence ID to check for
 * @returns true if the input matches the specified sequence
 *
 * @example
 * ```tsx
 * if (matchesGlobalSequence(input, key, "ctrl-m")) {
 *   // Handle mode cycling
 * }
 * ```
 */
export function matchesGlobalSequence(input: string, key: Key, id: string): boolean {
	const seq = GLOBAL_INPUT_SEQUENCES.find((s) => s.id === id)
	return seq ? seq.matches(input, key) : false
}
