import { render } from "ink-testing-library"
import type { ExtensionMessage } from "@roo-code/types"

import { useCLIStore } from "../../store.js"
import { useMessageHandlers } from "../useMessageHandlers.js"

// The hook is rendered once; the harness captures its dispatcher for the test.
let dispatch: ((msg: ExtensionMessage) => void) | undefined

function Harness() {
	const { handleExtensionMessage } = useMessageHandlers({ nonInteractive: false })
	dispatch = handleExtensionMessage
	return null
}

describe("useMessageHandlers reasoning finalization", () => {
	beforeEach(() => {
		useCLIStore.getState().reset()
		// The store debounces partial updates on a timer; freeze it so no
		// flush leaks across tests.
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("applies the completion event of a streamed reasoning row", () => {
		render(<Harness />)
		expect(dispatch).toBeDefined()

		dispatch!({
			type: "messageUpdated",
			clineMessage: { ts: 1000, type: "say", say: "reasoning", text: "streamed reasoning", partial: true },
		})

		const streamed = useCLIStore.getState().messages
		expect(streamed).toHaveLength(1)
		expect(streamed[0]).toMatchObject({ id: "1000", role: "thinking", partial: true })

		// The completion of the same row id must land, not be dropped by the
		// seen-id guard: the row flips to partial false with the full text.
		dispatch!({
			type: "messageUpdated",
			clineMessage: { ts: 1000, type: "say", say: "reasoning", text: "full reasoning text", partial: false },
		})

		const messages = useCLIStore.getState().messages
		expect(messages).toHaveLength(1)
		expect(messages[0]).toMatchObject({ id: "1000", role: "thinking", partial: false })
		expect(messages[0]?.content).toBe("full reasoning text")
	})

	it("adds a completed reasoning row of a fresh id as non-partial", () => {
		render(<Harness />)
		expect(dispatch).toBeDefined()

		// Resumed sessions replay history rows that were never streamed here.
		dispatch!({
			type: "messageUpdated",
			clineMessage: { ts: 2000, type: "say", say: "reasoning", text: "restored reasoning", partial: false },
		})

		const messages = useCLIStore.getState().messages
		expect(messages).toHaveLength(1)
		expect(messages[0]).toMatchObject({ id: "2000", role: "thinking", partial: false })
		expect(messages[0]?.content).toBe("restored reasoning")
	})

	it("drops a replayed command_output final and keeps the enriched tool row", () => {
		render(<Harness />)
		expect(dispatch).toBeDefined()

		// The command ask arms pendingCommandRef, so the command_output row
		// is stored with the enriched command field.
		dispatch!({
			type: "messageUpdated",
			clineMessage: { ts: 900, type: "ask", ask: "command", text: "npm test" },
		})
		dispatch!({
			type: "messageUpdated",
			clineMessage: { ts: 1000, type: "say", say: "command_output", text: "output v1", partial: false },
		})

		const stored = useCLIStore.getState().messages
		expect(stored).toHaveLength(1)
		expect(stored[0]?.toolData).toEqual({ tool: "execute_command", command: "npm test", output: "output v1" })

		// A replay echo of the same row id must not reach addMessage: the
		// upsert would replace the row and strip the enriched fields.
		dispatch!({
			type: "messageUpdated",
			clineMessage: { ts: 1000, type: "say", say: "command_output", text: "output v2", partial: false },
		})

		const after = useCLIStore.getState().messages
		expect(after).toHaveLength(1)
		expect(after[0]).toBe(stored[0])
		expect(after[0]?.toolData).toEqual({ tool: "execute_command", command: "npm test", output: "output v1" })
		expect(after[0]?.content).toBe("output v1")
	})

	it("drops a replayed non-reasoning text final", () => {
		render(<Harness />)
		expect(dispatch).toBeDefined()

		// Resume mode keeps the first text message out of the skip path.
		useCLIStore.getState().setIsResumingTask(true)
		dispatch!({
			type: "messageUpdated",
			clineMessage: { ts: 2000, type: "say", say: "text", text: "first text", partial: false },
		})

		const stored = useCLIStore.getState().messages
		expect(stored).toHaveLength(1)
		expect(stored[0]?.content).toBe("first text")

		// A second non-partial event with the same ts and different text is
		// a replay: the stored row must stay unchanged.
		dispatch!({
			type: "messageUpdated",
			clineMessage: { ts: 2000, type: "say", say: "text", text: "replayed text", partial: false },
		})

		const after = useCLIStore.getState().messages
		expect(after).toHaveLength(1)
		expect(after[0]).toBe(stored[0])
		expect(after[0]?.content).toBe("first text")
	})

	it("skips a replayed completed reasoning row without republishing state", () => {
		render(<Harness />)
		expect(dispatch).toBeDefined()

		dispatch!({
			type: "messageUpdated",
			clineMessage: { ts: 3000, type: "say", say: "reasoning", text: "streaming", partial: true },
		})
		// The first completion must land: the row leaves the stream view.
		dispatch!({
			type: "messageUpdated",
			clineMessage: { ts: 3000, type: "say", say: "reasoning", text: "done reasoning", partial: false },
		})

		const afterFinal = useCLIStore.getState().messages
		expect(afterFinal).toHaveLength(1)
		expect(afterFinal[0]).toMatchObject({ partial: false })
		expect(afterFinal[0]?.content).toBe("done reasoning")

		// Every state snapshot replays history, so the completed row passes
		// the seen-id guard again. A replay must not reach addMessage: each
		// call copies and republishes the whole message list for nothing.
		dispatch!({
			type: "messageUpdated",
			clineMessage: { ts: 3000, type: "say", say: "reasoning", text: "done reasoning", partial: false },
		})

		const afterReplay = useCLIStore.getState().messages
		expect(afterReplay).toBe(afterFinal)
		expect(afterReplay[0]).toBe(afterFinal[0])
	})
})
