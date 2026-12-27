import type { ZooRemoteCommandHostTask } from "@roo-code/core"
import { CloudService } from "@roo-code/cloud"
import { isButtonOnlyAsk, RooCodeEventName } from "@roo-code/types"

import { assertProfileAllowed } from "../../core/config/assertProfileAllowed"
import type { Task } from "../../core/task/Task"
import { findLast } from "../../shared/array"
import type { ClineAskResponse } from "../../shared/WebviewMessage"
import {
	generatedSegments,
	joinSegments,
	normalizeSegments,
	trimSegments,
	userSegments,
} from "../../shared/mentionSegments"

/** The chat box is disabled on a profile the organization blocks, so nothing remote may make the task go on either. */
function assertMayContinue({ apiConfiguration }: Task) {
	if (CloudService.hasInstance()) assertProfileAllowed(apiConfiguration, CloudService.instance.getAllowList())
}

/** Answers the waiting ask. The user sent the waiting messages first, so they go before the text of the answer. */
function answerAsk(task: Task, response: ClineAskResponse, text?: string) {
	// ask() itself sends a waiting message along with a button press that has no text.
	if (!text) return task.handleWebviewAskResponse(response)
	// Marked as typed by the user, so file mentions and slash commands work as in the chat box.
	const all = [...task.messageQueueService.takeRemote(), { text, images: undefined, segments: userSegments(text) }]
	const parts = all.flatMap((m) => [...generatedSegments("\n\n"), ...normalizeSegments(m.text, m.segments)])
	const segments = trimSegments(parts)
	const images = all.flatMap((m) => m.images ?? [])
	task.handleWebviewAskResponse(response, joinSegments(segments), images, segments)
}

/** The newest command. A task runs one at a time, so this is the running one when any runs. */
function newestCommandTs({ clineMessages }: Task) {
	return findLast(clineMessages, ({ ask }) => ask === "command")?.ts
}

async function submitMessage(task: Task, text: string) {
	// Stop keeps the task open until its restored copy replaces it, and the queue goes with it.
	if (task.abort || task.abandoned) throw new Error("The task is stopping")
	const ask = findLast(task.clineMessages, ({ ts, ask }) => !!ask && ts === task.lastMessageTs)?.ask
	if (task.hasPendingAsk() && ask && !isButtonOnlyAsk(ask)) {
		task.emit(RooCodeEventName.TaskUserMessage, task.taskId)
		return answerAsk(task, "messageResponse", text)
	}
	// Nothing is waiting for a text answer, so the text would be lost. Queue it
	// the way the chat box does while the agent is busy. Marked as remote, so
	// that it does not approve a prompt the sender has not seen.
	task.messageQueueService.addMessage(text, undefined, userSegments(text), { remote: true })
}

/** How remote commands see a live task: the same answers and messages the chat box gives it. */
export function toRemoteHostTask(task: Task): ZooRemoteCommandHostTask {
	return {
		taskId: task.taskId,
		instanceId: task.instanceId,
		hasPendingAsk: () => task.hasPendingAsk(),
		pendingAskTs: () => (task.hasPendingAsk() ? task.lastMessageTs : undefined),
		runningCommandTs: () => (task.terminalProcesses.size > 0 ? newestCommandTs(task) : undefined),
		assertMayContinue: () => assertMayContinue(task),
		approveAsk: ({ text } = {}) => answerAsk(task, "yesButtonClicked", text),
		denyAsk: ({ text } = {}) => answerAsk(task, "noButtonClicked", text),
		handleTerminalOperation: (operation) => task.handleTerminalOperation(operation),
		submitMessage: (text) => submitMessage(task, text),
	}
}
