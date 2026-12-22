import type { ZooRemoteCommandHostTask } from "@roo-code/core"

import type { Task } from "../../core/task/Task"

/** How remote commands see a live task: the same answers and messages the chat box gives it. */
export function toRemoteHostTask(task: Task): ZooRemoteCommandHostTask {
	return {
		taskId: task.taskId,
		hasPendingAsk: () => task.hasPendingAsk(),
		pendingAskTs: () =>
			task.hasPendingAsk() && typeof task.lastMessageTs === "number" ? task.lastMessageTs : undefined,
		hasRunningCommand: () => task.terminalProcesses.size > 0,
		approveAsk: (payload) => task.approveAsk(payload),
		denyAsk: (payload) => task.denyAsk(payload),
		handleTerminalOperation: (operation) => task.handleTerminalOperation(operation),
		submitMessage: async (text, images) => {
			if (task.hasPendingAsk()) {
				await task.submitUserMessage(text, images)
				return
			}
			// Nothing is waiting for an answer, so the text would be lost. Queue it
			// the way the chat box does while the agent is busy.
			task.messageQueueService.addMessage(text, images)
		},
	}
}
