import { render } from "ink-testing-library"

import type { ExtensionMessage, ClineMessage } from "@roo-code/types"

import { useMessageHandlers } from "../useMessageHandlers.js"
import { useCLIStore } from "../../store.js"

// The hook's handler is created inside a React component, so a probe component
// captures it for the test while ink-testing-library renders the tree.
type Handler = (msg: ExtensionMessage) => void

let capturedHandler: Handler | null = null

function HandlerProbe(): null {
	const { handleExtensionMessage } = useMessageHandlers({ nonInteractive: false })
	capturedHandler = handleExtensionMessage
	return null
}

function sayMessage(say: ClineMessage["say"], ts: number, text: string, partial: boolean): ExtensionMessage {
	const clineMessage = {
		ts,
		type: "say",
		say,
		text,
		partial,
	} satisfies ClineMessage
	return { type: "messageUpdated", clineMessage } satisfies ExtensionMessage
}

function stateMessage(clineMessages: ClineMessage[]): ExtensionMessage {
	return { type: "state", state: { clineMessages } } satisfies ExtensionMessage
}

describe("useMessageHandlers chat ingest", () => {
	beforeEach(() => {
		useCLIStore.setState({
			messages: [],
			pendingAsk: null,
			isComplete: false,
			isLoading: false,
			isResumingTask: false,
		})
	})

	it.each([
		{
			name: "completion_result streamed as an empty partial first",
			isResuming: false,
			say: "completion_result" as const,
			partialText: "",
			finalText: "the final response body",
		},
		{
			name: "assistant text under a resumed task",
			isResuming: true,
			say: "text" as const,
			partialText: "",
			finalText: "resumed answer text",
		},
	])(
		"keeps the final version of a message seen as a partial ($name)",
		({ isResuming, say, partialText, finalText }) => {
			useCLIStore.setState({ isResumingTask: isResuming })
			render(<HandlerProbe />)
			const handler = capturedHandler as Handler
			const ts = 1000

			handler(sayMessage(say, ts, partialText, true))
			handler(sayMessage(say, ts, finalText, false))

			const { messages } = useCLIStore.getState()
			expect(messages).toHaveLength(1)
			expect(messages[0]).toMatchObject({
				id: ts.toString(),
				content: finalText,
				partial: false,
			})
		},
	)

	it("arrives complete without a prior partial", () => {
		render(<HandlerProbe />)
		const handler = capturedHandler as Handler
		const ts = 2000

		handler(sayMessage("completion_result", ts, "complete in one block", false))

		const { messages } = useCLIStore.getState()
		expect(messages).toHaveLength(1)
		expect(messages[0]).toMatchObject({ id: ts.toString(), content: "complete in one block", partial: false })
	})

	it("does not duplicate a row when a state snapshot resends the final", () => {
		render(<HandlerProbe />)
		const handler = capturedHandler as Handler
		const ts = 3000
		const final = {
			ts,
			type: "say",
			say: "completion_result",
			text: "snapshot body",
			partial: false,
		} satisfies ClineMessage

		handler(sayMessage("completion_result", ts, "", true))
		handler(sayMessage("completion_result", ts, "snapshot body", false))
		handler(stateMessage([final]))

		const { messages } = useCLIStore.getState()
		expect(messages).toHaveLength(1)
		expect(messages[0]).toMatchObject({ id: ts.toString(), content: "snapshot body", partial: false })
	})

	it("still applies partial updates while streaming", () => {
		vi.useFakeTimers()
		render(<HandlerProbe />)
		const handler = capturedHandler as Handler
		const ts = 4000

		handler(sayMessage("completion_result", ts, "", true))

		// First partial of a new row appends immediately
		expect(useCLIStore.getState().messages[0]).toMatchObject({ id: ts.toString(), content: "", partial: true })

		// A second partial of the same row is debounced: nothing visible until flush
		handler(sayMessage("completion_result", ts, "answer", true))
		expect(useCLIStore.getState().messages[0]).toMatchObject({ id: ts.toString(), content: "", partial: true })

		vi.advanceTimersByTime(151)
		expect(useCLIStore.getState().messages[0]).toMatchObject({
			id: ts.toString(),
			content: "answer",
			partial: true,
		})
	})

	it("keeps the final content when a queued partial would flush after it", () => {
		vi.useFakeTimers()
		render(<HandlerProbe />)
		const handler = capturedHandler as Handler
		const ts = 5000

		handler(sayMessage("completion_result", ts, "", true))
		handler(sayMessage("completion_result", ts, "answer", true))
		handler(sayMessage("completion_result", ts, "answer complete", false))

		// The queued partial must not resurrect over the applied final at flush time
		vi.advanceTimersByTime(151)

		const { messages } = useCLIStore.getState()
		expect(messages).toHaveLength(1)
		expect(messages[0]).toMatchObject({ id: ts.toString(), content: "answer complete", partial: false })
	})
})
