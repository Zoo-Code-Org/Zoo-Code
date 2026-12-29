import type { ClineMessage } from "@roo-code/types"
import type { HostPerformance } from "./performance.ts"
export interface HostCollectionState {
	taskId?: string
	stopped: boolean
}
export type HostCollectionEvent =
	| { kind: "started" | "completed" | "aborted"; taskId: string }
	| { kind: "message"; taskId: string; message: ClineMessage }
export function nextHostCollection(
	state: HostCollectionState,
	event: HostCollectionEvent,
): { state: HostCollectionState; action?: "start" | HostPerformance["terminal"] } {
	if (event.kind === "started")
		return state.taskId ? { state } : { state: { taskId: event.taskId, stopped: false }, action: "start" }
	if (!state.taskId || event.taskId !== state.taskId || state.stopped) return { state }
	let terminal: HostPerformance["terminal"]
	if (event.kind === "message") {
		const message = event.message
		if (
			message.type !== "say" ||
			message.say !== "completion_result" ||
			message.partial === true ||
			!message.text?.trim()
		)
			return { state }
		terminal = "completionMessage"
	} else terminal = event.kind === "completed" ? "taskCompleted" : "aborted"
	return { state: { ...state, stopped: true }, action: terminal }
}
