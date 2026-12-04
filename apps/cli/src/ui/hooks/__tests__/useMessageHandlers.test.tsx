import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "ink-testing-library"
import type { ClineMessage, ExtensionMessage } from "@roo-code/types"

import { useCLIStore } from "../../store.js"
import { useMessageHandlers } from "../useMessageHandlers.js"

type Handler = (msg: ExtensionMessage) => void

let captured: Handler | null = null
const instances: Array<{ unmount: () => void }> = []

/**
 * Probe component that mounts the real hook and exposes its handler.
 * The hook reads and writes the global CLI store, so assertions run on
 * useCLIStore.getState().messages.
 */
function HookProbe(): null {
	const { handleExtensionMessage } = useMessageHandlers({ nonInteractive: false })
	captured = handleExtensionMessage
	return null
}

async function mountHandler(): Promise<Handler> {
	captured = null
	const instance = render(<HookProbe />)
	instances.push(instance)
	for (let waited = 0; captured === null && waited < 2000; waited += 5) {
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	if (captured === null) {
		throw new Error("hook handler was never captured")
	}
	return captured
}

const say = (ts: number, text: string, partial: boolean, executionId?: string): ClineMessage =>
	({
		ts,
		type: "say",
		say: "command_output",
		text,
		partial,
		progressStatus: executionId ? { executionId } : undefined,
	}) satisfies ClineMessage

const updated = (msg: ClineMessage): ExtensionMessage =>
	({
		type: "messageUpdated",
		clineMessage: msg,
	}) satisfies ExtensionMessage

const statePush = (msgs: ClineMessage[]): ExtensionMessage =>
	({
		type: "state",
		state: { clineMessages: msgs },
	}) satisfies ExtensionMessage

const commandOutputBoxes = (): ReturnType<typeof useCLIStore.getState>["messages"] =>
	useCLIStore.getState().messages.filter((m) => m.originalType === "command_output")

/** All 24 admissible frame histories: per command, optional partial + final ts (plus multi-partial identity frames). */
function buildHistories(): Array<{ name: string; frames: ClineMessage[] }> {
	const histories: Array<{ name: string; frames: ClineMessage[] }> = []
	// Sequential order: c1 partial, c1 final, c2 partial, c2 final.
	for (const withPartial1 of [true, false]) {
		for (const newTs1 of [true, false]) {
			for (const withPartial2 of [true, false]) {
				for (const newTs2 of [true, false]) {
					const frames: ClineMessage[] = []
					if (withPartial1) {
						frames.push(say(1000, "cmd1 out", true))
					}
					frames.push(say(newTs1 ? 1010 : 1000, "cmd1 out done", false))
					if (withPartial2) {
						frames.push(say(2000, "cmd2 out", true))
					}
					frames.push(say(newTs2 ? 2010 : 2000, "cmd2 out done", false))
					const name = `seq cmd1 ${withPartial1 ? "partial" : "no-partial"}/${newTs1 ? "new-ts" : "same-ts"}, cmd2 ${withPartial2 ? "partial" : "no-partial"}/${newTs2 ? "new-ts" : "same-ts"}`
					histories.push({ name, frames })
				}
			}
		}
	}
	// Background order: c1 partial, c2 partial (c1 keeps running in background),
	// then c1 final under a new ts, then c2 final.
	for (const newTs1 of [true, false]) {
		for (const newTs2 of [true, false]) {
			const frames: ClineMessage[] = [
				say(1000, "cmd1 out", true),
				say(2000, "cmd2 out", true),
				say(newTs1 ? 1010 : 1000, "cmd1 out done", false),
				say(newTs2 ? 2010 : 2000, "cmd2 out done", false),
			]
			histories.push({
				name: `bg cmd1 ${newTs1 ? "new-ts" : "same-ts"}, cmd2 ${newTs2 ? "new-ts" : "same-ts"}`,
				frames,
			})
		}
	}
	// Identity frames (progressStatus.executionId) with MULTIPLE partial
	// timestamps per execution: interleaved messages move the tail, so
	// Task#say creates a new partial id per stream chunk. Every partial of
	// an execution must retire with its final, on the new-ts path and on
	// the same-ts fold.
	const multiPartial = (base: number, exec: string, newTsFinal: boolean): ClineMessage[] => [
		say(base, "out a", true, exec),
		say(base + 2, "out ab", true, exec),
		say(newTsFinal ? base + 4 : base + 2, "out abc", false, exec),
	]
	histories.push({
		name: "seq multi-partial exec1 new-ts, exec2 new-ts",
		frames: [...multiPartial(1000, "exec-1", true), ...multiPartial(2000, "exec-2", true)],
	})
	histories.push({
		name: "interleaved multi-partial exec1/exec2 new-ts",
		frames: [
			say(1000, "out a", true, "exec-1"),
			say(2000, "out a", true, "exec-2"),
			say(1002, "out ab", true, "exec-1"),
			say(2002, "out ab", true, "exec-2"),
			say(1004, "out abc", false, "exec-1"),
			say(2004, "out abc", false, "exec-2"),
		],
	})
	histories.push({
		name: "seq multi-partial exec1 fold, exec2 fold",
		frames: [...multiPartial(1000, "exec-1", false), ...multiPartial(2000, "exec-2", false)],
	})
	histories.push({
		name: "bg multi-partial exec1 new-ts, exec2 new-ts",
		frames: [
			say(1000, "out a", true, "exec-1"),
			say(2000, "out a", true, "exec-2"),
			say(1002, "out ab", true, "exec-1"),
			say(1004, "out abc", false, "exec-1"),
			say(2004, "out abc", false, "exec-2"),
		],
	})
	return histories
}

describe("useMessageHandlers command_output rendering", () => {
	beforeEach(() => {
		useCLIStore.setState({ messages: [] })
	})

	afterEach(() => {
		vi.useRealTimers()
		for (const instance of instances) {
			instance.unmount()
		}
		instances.length = 0
		captured = null
	})

	it("replaces the live partial box when the final arrives under a new ts", async () => {
		const handler = await mountHandler()

		handler(updated(say(1000, "loading files...", true)))
		handler(updated(say(1000, "loading files... 80%", true)))
		expect(commandOutputBoxes()).toHaveLength(1)

		// The extension folds the final into the tail partial only. When another
		// message moved the tail, the final arrives under a NEW ts and must not
		// add a second box.
		handler(updated(say(1005, "loading files... done", false)))

		const boxes = commandOutputBoxes()
		expect(boxes).toHaveLength(1)
		expect(boxes[0]?.id).toBe("1005")
		expect(boxes[0]?.content).toBe("loading files... done")
		expect(boxes[0]?.partial).toBe(false)
	})

	it("does not resurrect a replaced partial box when a state push replays history", async () => {
		const handler = await mountHandler()

		handler(updated(say(1000, "streaming...", true)))
		handler(updated(say(1005, "streaming... done", false)))
		expect(commandOutputBoxes()).toHaveLength(1)

		// A full state snapshot re-delivers every historical frame, including the
		// replaced partial.
		handler(statePush([say(1000, "streaming...", true), say(1005, "streaming... done", false)]))

		const boxes = commandOutputBoxes()
		expect(boxes).toHaveLength(1)
		expect(boxes[0]?.id).toBe("1005")
		expect(boxes[0]?.partial).toBe(false)
	})

	it("replaces the folded box through addMessage so toolData carries the final output", async () => {
		const handler = await mountHandler()

		handler(updated(say(1000, "streaming...", true)))
		handler(updated(say(1000, "streaming... done", false)))

		const boxes = commandOutputBoxes()
		expect(boxes).toHaveLength(1)
		expect(boxes[0]?.partial).toBe(false)
		expect(boxes[0]?.content).toBe("streaming... done")
		// CommandTool renders toolData.output before content; the fold must
		// swap in the final output, not keep the last partial text.
		expect(boxes[0]?.toolData?.output).toBe("streaming... done")
	})

	it("renders the final once when it reuses the partial's ts", async () => {
		const handler = await mountHandler()

		handler(updated(say(1000, "streaming...", true)))
		handler(updated(say(1000, "final output", false)))

		const boxes = commandOutputBoxes()
		expect(boxes).toHaveLength(1)
		expect(boxes[0]?.partial).toBe(false)
		expect(boxes[0]?.content).toBe("final output")
	})

	it("does not drop a folded box when the next command's final arrives under a new ts", async () => {
		const handler = await mountHandler()

		// Command 1 completes through the same-ts fold; its box must survive
		// command 2's new-ts final.
		handler(updated(say(1000, "cmd1 out", true)))
		handler(updated(say(1000, "cmd1 out done", false)))
		handler(updated(say(2000, "cmd2 out", true)))
		handler(updated(say(2005, "cmd2 out done", false)))

		const boxes = commandOutputBoxes()
		expect(boxes.map((m) => m.id)).toStrictEqual(["1000", "2005"])
		expect(boxes.map((m) => m.partial)).toStrictEqual([false, false])
	})

	it("does not eat the next command's live box when a backgrounded command's final arrives", async () => {
		const handler = await mountHandler()

		// Background trace: command 1 times out to background, command 2 starts
		// streaming, then command 1's final lands under a new ts. The final must
		// retire its own partial (content prefix), not the newest box.
		handler(updated(say(1000, "cmd1 out", true)))
		handler(updated(say(2000, "cmd2 out", true)))
		handler(updated(say(1005, "cmd1 out done", false)))

		const boxes = commandOutputBoxes()
		// Arrival order puts the final after B's box; membership is the claim.
		expect(boxes.map((m) => m.id).sort()).toStrictEqual(["1005", "2000"])
		expect(boxes.find((m) => m.id === "2000")?.partial).toBe(true)
		expect(boxes.find((m) => m.id === "1000")).toBeUndefined()
	})

	it("prefers the longest content prefix when several partial boxes match the final", async () => {
		const handler = await mountHandler()

		// Both partials prefix-match command 2's final; the longest (and latest
		// command's) wins, and command 1's distinct box survives.
		handler(updated(say(1000, "shared", true)))
		handler(updated(say(2000, "shared plus", true)))
		handler(updated(say(2005, "shared plus done", false)))

		const boxes = commandOutputBoxes()
		expect(boxes.map((m) => m.id)).toStrictEqual(["1000", "2005"])
		expect(boxes.find((m) => m.id === "1000")?.partial).toBe(true)
	})

	it("drops nothing when no partial content prefixes the final", async () => {
		const handler = await mountHandler()

		// No correlation signal: the final must not eat a foreign live box.
		handler(updated(say(1000, "cmd1 out", true)))
		handler(updated(say(1005, "totally unrelated", false)))

		const boxes = commandOutputBoxes()
		expect(boxes.map((m) => m.id).sort()).toStrictEqual(["1000", "1005"])
		expect(boxes.find((m) => m.id === "1000")?.partial).toBe(true)
	})

	it("retires by executionId even when truncation breaks the text prefix", async () => {
		const handler = await mountHandler()

		// Large-output shape: the finalized text is head + omission marker +
		// tail, so it is neither a prefix-superset of the partial nor textually
		// comparable. The executionId still correlates the frames exactly.
		handler(updated(say(1000, "A output line 1\nA output line 2\n...long stream", true, "exec-1")))
		handler(updated(say(2000, "B output", true, "exec-2")))
		handler(updated(say(1005, "A output line 1\n...[output truncated]...last lines", false, "exec-1")))

		const boxes = commandOutputBoxes()
		expect(boxes.map((m) => m.id).sort()).toStrictEqual(["1005", "2000"])
		expect(boxes.find((m) => m.id === "2000")?.partial).toBe(true)
		expect(boxes.find((m) => m.id === "2000")?.toolData?.executionId).toBe("exec-2")
	})

	it("retires every partial box of an execution when the new-ts final arrives", async () => {
		const handler = await mountHandler()

		// Interleaved messages move the transcript tail, so Task#say creates a
		// new partial id for the same execution instead of updating the first
		// box. The final must retire BOTH partial ids, not only the newest.
		handler(updated(say(1000, "a", true, "exec-1")))
		handler(updated(say(2000, "B out", true, "exec-2")))
		handler(updated(say(1002, "ab", true, "exec-1")))
		handler(updated(say(1004, "abc", false, "exec-1")))

		const boxes = commandOutputBoxes()
		expect(boxes.map((m) => m.id).sort()).toStrictEqual(["1004", "2000"])
		expect(boxes.find((m) => m.id === "2000")?.partial).toBe(true)
		expect(boxes.find((m) => m.id === "1004")?.partial).toBe(false)
	})

	it("retires every older partial box of an execution on a same-ts fold", async () => {
		const handler = await mountHandler()

		handler(updated(say(1000, "a", true, "exec-1")))
		handler(updated(say(2000, "B out", true, "exec-2")))
		handler(updated(say(1002, "ab", true, "exec-1")))
		// The final folds into the tail partial's id (that box becomes the
		// final); the older partial of the same execution must go with it.
		handler(updated(say(1002, "abc", false, "exec-1")))

		const boxes = commandOutputBoxes()
		expect(boxes.map((m) => m.id).sort()).toStrictEqual(["1002", "2000"])
		const folded = boxes.find((m) => m.id === "1002")
		expect(folded?.partial).toBe(false)
		expect(folded?.content).toBe("abc")
	})

	it("drops nothing when the final carries an executionId that matches no partial box", async () => {
		const handler = await mountHandler()

		// No correlation signal: a final whose executionId belongs to no live
		// box must not eat a foreign partial.
		handler(updated(say(1000, "A out", true, "exec-1")))
		handler(updated(say(1005, "totally unrelated", false, "exec-9")))

		const boxes = commandOutputBoxes()
		expect(boxes.map((m) => m.id).sort()).toStrictEqual(["1000", "1005"])
		expect(boxes.find((m) => m.id === "1000")?.partial).toBe(true)
	})

	it("preserves command metadata when the new-ts final replaces the matched box", async () => {
		const handler = await mountHandler()

		// The ask consumes pendingCommandRef into the partial's toolData; the
		// final arrives after the ref was cleared and must still carry "pwd".
		handler({
			type: "messageUpdated",
			clineMessage: { ts: 900, type: "ask", ask: "command", text: "pwd", partial: false },
		} satisfies ExtensionMessage)
		handler(updated(say(1000, "pwd output start", true, "exec-pwd")))
		handler(updated(say(1005, "pwd output start\npwd output done", false, "exec-pwd")))

		const boxes = commandOutputBoxes()
		expect(boxes).toHaveLength(1)
		expect(boxes[0]?.id).toBe("1005")
		expect(boxes[0]?.toolData?.command).toBe("pwd")
		expect(boxes[0]?.toolData?.output).toContain("pwd output done")
	})

	it("flush cannot overwrite a same-ts fold with a debounced partial", async () => {
		const handler = await mountHandler()
		vi.useFakeTimers()

		handler(updated(say(1000, "x out", true)))
		// Second partial for the same id queues a debounced stream update.
		handler(updated(say(1000, "x out more", true)))
		// Final lands inside the 150ms debounce window.
		handler(updated(say(1000, "x out done", false)))
		expect(commandOutputBoxes()[0]?.content).toBe("x out done")

		// Advance past the debounce window: the stale queued partial must not
		// resurrect its content or flip the box back to streaming.
		await vi.advanceTimersByTimeAsync(1000)

		const boxes = commandOutputBoxes()
		expect(boxes).toHaveLength(1)
		expect(boxes[0]?.content).toBe("x out done")
		expect(boxes[0]?.partial).toBe(false)
		expect(boxes[0]?.toolData?.output).toBe("x out done")
	})

	it("renders exactly one final box per command across sequential commands", async () => {
		const handler = await mountHandler()

		handler(updated(say(1000, "cmd1 out", true)))
		handler(updated(say(1005, "cmd1 out done", false)))
		handler(updated(say(2000, "cmd2 out", true)))
		handler(updated(say(2005, "cmd2 out done", false)))

		const boxes = commandOutputBoxes()
		expect(boxes.map((m) => m.id)).toStrictEqual(["1005", "2005"])
		expect(boxes.every((m) => m.partial === false)).toBe(true)
	})

	it("keeps the live partial box when no final frame arrives", async () => {
		const handler = await mountHandler()

		handler(updated(say(1000, "still running...", true)))

		const boxes = commandOutputBoxes()
		expect(boxes).toHaveLength(1)
		expect(boxes[0]?.partial).toBe(true)
	})

	it("renders a final-only history once when the CLI attaches mid-run", async () => {
		const handler = await mountHandler()

		handler(statePush([say(1005, "complete output", false)]))

		expect(commandOutputBoxes()).toHaveLength(1)
	})

	describe("property: every admissible history renders one box per command", () => {
		it.each(buildHistories().map((h, i) => [i, h.name, h.frames] as const))(
			"history %i (%s) satisfies the render invariants",
			async (_index, _name, frames) => {
				const handler = await mountHandler()

				for (const frame of frames) {
					handler(updated(frame))
				}
				handler(statePush(frames))

				const boxes = commandOutputBoxes()

				// Invariant: no duplicate box ids.
				const ids = boxes.map((m) => m.id)
				expect(new Set(ids).size).toBe(ids.length)

				// Invariant: no command shows both a partial box and a final box.
				const commandTsGroups: number[][] = [
					frames.filter((f) => f.ts < 2000).map((f) => f.ts),
					frames.filter((f) => f.ts >= 2000).map((f) => f.ts),
				]
				for (const commandTs of commandTsGroups) {
					const commandBoxes = boxes.filter((m) => commandTs.includes(Number(m.id)))
					const hasPartial = commandBoxes.some((m) => m.partial === true)
					const hasFinal = commandBoxes.some((m) => m.partial === false)
					expect(hasPartial && hasFinal).toBe(false)
				}

				// Invariant: every delivered final frame leaves a box for its command.
				for (const finalFrame of frames.filter((f) => f.partial === false)) {
					const commandTs = frames
						.filter((f) => f.ts < 2000 === finalFrame.ts < 2000)
						.map((f) => f.ts.toString())
					expect(boxes.some((m) => commandTs.includes(m.id))).toBe(true)
				}
			},
		)
	})
})
