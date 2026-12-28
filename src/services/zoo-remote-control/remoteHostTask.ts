import type { ZooRemoteCommandHostTask } from "@roo-code/core"
import { CloudService } from "@roo-code/cloud"
import { isButtonOnlyAsk, isInteractiveAsk, providerIdentifiers } from "@roo-code/types"

import { assertProfileAllowed } from "../../core/config/assertProfileAllowed"
import type { Task } from "../../core/task/Task"
import { findLast } from "../../shared/array"
import type { ClineAskResponse } from "../../shared/WebviewMessage"
import { userSegments } from "../../shared/mentionSegments"

/** The chat box is disabled on a profile the organization blocks, so nothing remote may make the task go on either. */
function assertMayContinue({ apiConfiguration }: Task) {
	// The extension API can select another profile without changing the one the open task runs on.
	if (apiConfiguration.apiProvider !== providerIdentifiers.zooGateway) throw new Error("Not a Zoo Gateway task")
	if (CloudService.hasInstance()) assertProfileAllowed(apiConfiguration, CloudService.instance.getAllowList())
}

/** The waiting ask, unless it reads only the button. */
function askTakingText(task: Task) {
	const ask = findLast(task.clineMessages, ({ ts, ask }) => !!ask && ts === task.lastMessageTs)?.ask
	return task.hasPendingAsk() && ask && !isButtonOnlyAsk(ask) ? ask : undefined
}

/** The newest command. A task runs one at a time, so this is the running one when any runs. */
function newestCommandTs({ clineMessages }: Task) {
	return findLast(clineMessages, ({ ask }) => ask === "command")?.ts
}

/** Marked as typed by the user, so file mentions and slash commands work as in the chat box. */
async function submitMessage(task: Task, text: string) {
	// Stop keeps the task open until its restored copy replaces it, and the queue goes with it.
	if (task.abort || task.abandoned) throw new Error("The task is stopping")
	if (askTakingText(task)) return task.submitUserMessage(text, undefined, undefined, undefined, userSegments(text))
	queueMessage(task, text)
}

/**
 * Nothing is waiting for a text answer, so the text would be lost. Queue it the way the chat box does while the
 * agent is busy. Marked as remote, so that it does not approve a prompt the sender has not seen.
 */
function queueMessage(task: Task, text: string) {
	task.messageQueueService.addMessage(text, undefined, userSegments(text), { remote: true })
}

function pressButton(task: Task, response: ClineAskResponse, text = "") {
	const ask = askTakingText(task)
	// Some, such as a resume prompt, read text only from a typed reply. That makes the task go on, so never for a denial.
	const needsReply = ask && !isInteractiveAsk(ask)
	const read = ask && !(needsReply && response === "noButtonClicked") ? text : ""
	if (text && !read) queueMessage(task, text)
	task.handleWebviewAskResponse(read && needsReply ? "messageResponse" : response, read, [], userSegments(read))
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
		approveAsk: ({ text } = {}) => pressButton(task, "yesButtonClicked", text),
		denyAsk: ({ text } = {}) => pressButton(task, "noButtonClicked", text),
		handleTerminalOperation: (operation) => task.handleTerminalOperation(operation),
		submitMessage: (text) => submitMessage(task, text),
	}
}
