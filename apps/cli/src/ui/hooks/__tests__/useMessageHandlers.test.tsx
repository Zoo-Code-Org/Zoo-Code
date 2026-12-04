import { afterEach, beforeEach, describe, expect, it } from "vitest"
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

const say = (ts: number, text: string, partial: boolean): ClineMessage =>
	({
		ts,
		type: "say",
		say: "command_output",
		text,
		partial,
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

/** All 16 admissible frame histories: per command, optional partial + final ts. */
function buildHistories(): Array<{ name: string; frames: ClineMessage[] }> {
	const histories: Array<{ name: string; frames: ClineMessage[] }> = []
	for (const withPartial1 of [true, false]) {
		for (const newTs1 of [true, false]) {
			for (const withPartial2 of [true, false]) {
				for (const newTs2 of [true, false]) {
					const frames: ClineMessage[] = []
					if (withPartial1) {
						frames.push(say(1000, "cmd1 stream", true))
					}
					frames.push(say(newTs1 ? 1010 : 1000, "cmd1 done", false))
					if (withPartial2) {
						frames.push(say(2000, "cmd2 stream", true))
					}
					frames.push(say(newTs2 ? 2010 : 2000, "cmd2 done", false))
					const name = `cmd1 ${withPartial1 ? "partial" : "no-partial"}/${newTs1 ? "new-ts" : "same-ts"}, cmd2 ${withPartial2 ? "partial" : "no-partial"}/${newTs2 ? "new-ts" : "same-ts"}`
					histories.push({ name, frames })
				}
			}
		}
	}
	return histories
}

describe("useMessageHandlers command_output rendering", () => {
	beforeEach(() => {
		useCLIStore.setState({ messages: [] })
	})

	afterEach(() => {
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
		handler(updated(say(1005, "complete output", false)))
		expect(commandOutputBoxes()).toHaveLength(1)

		// A full state snapshot re-delivers every historical frame, including the
		// replaced partial.
		handler(statePush([say(1000, "streaming...", true), say(1005, "complete output", false)]))

		const boxes = commandOutputBoxes()
		expect(boxes).toHaveLength(1)
		expect(boxes[0]?.id).toBe("1005")
		expect(boxes[0]?.partial).toBe(false)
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
		handler(updated(say(1000, "cmd1 stream", true)))
		handler(updated(say(1000, "cmd1 done", false)))
		handler(updated(say(2000, "cmd2 stream", true)))
		handler(updated(say(2005, "cmd2 done", false)))

		const boxes = commandOutputBoxes()
		expect(boxes.map((m) => m.id)).toStrictEqual(["1000", "2005"])
		expect(boxes.map((m) => m.partial)).toStrictEqual([false, false])
	})

	it("renders exactly one final box per command across sequential commands", async () => {
		const handler = await mountHandler()

		handler(updated(say(1000, "cmd1 stream", true)))
		handler(updated(say(1005, "cmd1 done", false)))
		handler(updated(say(2000, "cmd2 stream", true)))
		handler(updated(say(2005, "cmd2 done", false)))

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
