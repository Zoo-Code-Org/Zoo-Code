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
})
