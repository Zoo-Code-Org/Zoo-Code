import React from "react"
import { act } from "@testing-library/react"
import type { ExtensionMessage } from "@roo-code/types"

import { renderWithExtensionState, screen } from "@/utils/test-utils"

import { ChatRowContent } from "../ChatRow"
vi.mock("../BatchFilePermission", () => ({ BatchFilePermission: () => <div>Batch approval</div> }))
vi.mock("../FollowUpSuggest", () => ({
	FollowUpSuggest: ({ onCancelAutoApproval }: { onCancelAutoApproval?: () => void }) => (
		<button onClick={onCancelAutoApproval}>Cancel countdown</button>
	),
}))

function renderAsk(ask: "tool" | "followup", partial: boolean, syncing: boolean) {
	const onFollowUpUnmount = vi.fn()
	const text =
		ask === "tool"
			? JSON.stringify({ tool: "readFile", batchFiles: [{ path: "a.ts" }, { path: "b.ts" }] })
			: JSON.stringify({ question: "Continue?", suggest: [] })
	renderWithExtensionState(
		<ChatRowContent
			message={{ type: "ask", ask, ts: 1, text, partial }}
			isExpanded={false}
			isLast={true}
			isStreaming={false}
			onToggleExpand={vi.fn()}
			onSuggestionClick={vi.fn()}
			onBatchFileResponse={vi.fn()}
			onFollowUpUnmount={onFollowUpUnmount}
			isFollowUpAnswered={false}
		/>,
		{ state: { currentTaskId: "a", clineMessagesSeq: 1 } },
	)
	if (syncing) {
		const data: ExtensionMessage = {
			type: "state",
			state: { currentTaskId: "a", clineMessagesSeq: 4 },
			clineMessagesDelta: { taskId: "a", baseSeq: 3, baseLength: 1, length: 1, updates: [] },
		}
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { data }))
		})
	}
	return onFollowUpUnmount
}

it.each([true, false])("gates batch approval during transcript repair (syncing=%s)", (syncing) => {
	renderAsk("tool", false, syncing)
	expect(Boolean(screen.queryByText("Batch approval"))).toBe(!syncing)
})

it.each([true, false])("only wires cancellation for a finished follow-up (partial=%s)", (partial) => {
	const cancel = renderAsk("followup", partial, false)
	screen.getByText("Cancel countdown").click()
	expect(cancel).toHaveBeenCalledTimes(partial ? 0 : 1)
})
