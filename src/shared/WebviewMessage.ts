import type { ClineMessage } from "@roo-code/types"

export type { WebviewMessage, WebViewMessagePayload } from "@roo-code/types"

export type ClineAskResponse = "yesButtonClicked" | "noButtonClicked" | "messageResponse" | "objectResponse"

// A streaming output row can replace the interactive prompt while Kill is still visible.
export function isLiveCommandRow(row?: ClineMessage) {
	return (
		!!row &&
		!row.isAnswered &&
		(row.type === "ask" ? row.ask === "command_output" : row.say === "command_output" && row.partial === true)
	)
}
