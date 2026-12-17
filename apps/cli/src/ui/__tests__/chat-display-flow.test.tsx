import { render } from "ink-testing-library"
import { Text } from "ink"
import { useEffect } from "react"

import type { ExtensionMessage } from "@roo-code/types"

import { useMessageHandlers } from "../hooks/useMessageHandlers.js"
import { useCLIStore } from "../store.js"
import { isRenderableChatMessage } from "../utils/chat-display.js"
import type { TUIMessage } from "../types.js"

function Harness({ messages }: { messages: ExtensionMessage[] }) {
	// Invoking the hook wires the store side effects, the same way App does.
	const { handleExtensionMessage } = useMessageHandlers({ nonInteractive: true })
	useEffect(() => {
		for (const m of messages) {
			handleExtensionMessage(m)
		}
	}, [])
	return <Text />
}

function completionState(clineMessages: unknown[]): ExtensionMessage[] {
	return [{ type: "state", state: { mode: "code", clineMessages } } as unknown as ExtensionMessage]
}

describe("YOLO completion twins leave no ghost bubbles in the display list", () => {
	beforeEach(() => {
		useCLIStore.getState().reset()
	})

	function displayed(): TUIMessage[] {
		return useCLIStore.getState().messages.filter(isRenderableChatMessage)
	}

	it("keeps the real answer and drops the auto-answered empty ask twin", () => {
		// Task.ts emits ask|completion_result with an empty payload; the mapper
		// stores it as a fabricated "Task Complete" placeholder.
		render(
			<Harness
				messages={completionState([
					{ type: "say", say: "text", ts: 1000, text: "Let me fix that for you." },
					{ type: "say", say: "completion_result", ts: 2000, text: "Done: fixed the bug." },
					{ type: "ask", ask: "completion_result", ts: 3000, text: "" },
				])}
			/>,
		)

		const visible = displayed()
		expect(visible.map((m) => m.id)).toStrictEqual(["2000"])
		expect(visible[0]?.content).toBe("Done: fixed the bug.")
	})

	it("drops the empty completion say twin that would render as 'Roo said: ...'", () => {
		render(
			<Harness
				messages={completionState([
					{ type: "say", say: "completion_result", ts: 2000, text: "Done: fixed the bug." },
					// AttemptCompletionTool emits say|completion_result with result ?? "".
					{ type: "say", say: "completion_result", ts: 2500, text: "" },
				])}
			/>,
		)

		expect(displayed().map((m) => m.id)).toStrictEqual(["2000"])
	})

	it("keeps streaming completion messages so live text still fills in", () => {
		render(
			<Harness
				messages={completionState([
					{ type: "say", say: "completion_result", ts: 2000, text: "Done: fixed the bug." },
					{ type: "say", say: "completion_result", ts: 2500, text: "", partial: true },
				])}
			/>,
		)

		expect(displayed().map((m) => m.id)).toStrictEqual(["2000", "2500"])
	})
})
