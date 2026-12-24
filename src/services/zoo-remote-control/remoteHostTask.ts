import type { ZooRemoteCommandHostTask } from "@roo-code/core"

import type { Task } from "../../core/task/Task"
import { findLast } from "../../shared/array"
import { userSegments } from "../../shared/mentionSegments"

/** How remote commands see a live task: the same answers and messages the chat box gives it. */
export function toRemoteHostTask(task: Task): ZooRemoteCommandHostTask {
	return {
		taskId: task.taskId,
		instanceId: task.instanceId,
		hasPendingAsk: () => task.hasPendingAsk(),
		pendingAskTs: () =>
			task.hasPendingAsk() && typeof task.lastMessageTs === "number" ? task.lastMessageTs : undefined,
		// A task runs one command at a time, so the running one is the last that was asked for.
		runningCommandTs: () =>
			task.terminalProcesses.size > 0
				? findLast(task.clineMessages, ({ ask }) => ask === "command")?.ts
				: undefined,
		approveAsk: (payload) => task.approveAsk(payload),
		denyAsk: (payload) => task.denyAsk(payload),
		handleTerminalOperation: (operation) => task.handleTerminalOperation(operation),
		submitMessage: async (text) => {
			// Marked as typed by the user, so file mentions and slash commands work as in the chat box.
			const segments = userSegments(text)
			if (task.hasPendingAsk()) {
				await task.submitUserMessage(text, undefined, undefined, undefined, segments)
				return
			}
			// Nothing is waiting for an answer, so the text would be lost. Queue it
			// the way the chat box does while the agent is busy. Marked as remote, so
			// that it does not approve a prompt the sender has not seen.
			task.messageQueueService.addMessage(text, undefined, segments, { remote: true })
		},
	}
}
