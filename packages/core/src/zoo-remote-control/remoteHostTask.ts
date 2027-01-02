import { isButtonOnlyAsk, isInteractiveAsk, type ClineAsk, type MentionSegment } from "@roo-code/types"

import type { ZooRemoteCommandHostTask } from "./executeRemoteCommand.js"

/** What remote commands need of a live task. */
export type RemoteControllableTask = {
	readonly taskId: string
	readonly instanceId: string
	abort: boolean
	abandoned: boolean
	lastMessageTs?: number
	clineMessages: ReadonlyArray<{ ts: number; ask?: ClineAsk }>
	terminalProcesses: { readonly size: number }
	messageQueueService: {
		addMessage: (
			text: string,
			images: undefined,
			segments: MentionSegment[],
			options: { remote: boolean },
		) => unknown
	}
	hasPendingAsk: () => boolean
	submitUserMessage: (
		text: string,
		images: undefined,
		mode: undefined,
		providerProfile: undefined,
		segments: MentionSegment[],
	) => Promise<void>
	handleWebviewAskResponse: (
		response: ButtonPress | "messageResponse",
		text: string,
		images: string[],
		segments: MentionSegment[],
	) => void
	handleTerminalOperation: (operation: "continue" | "abort") => Promise<void>
}

type ButtonPress = "yesButtonClicked" | "noButtonClicked"

/** Text from outside the IDE, whose mentions stay within the workspace. */
export const remoteSegments = (text: string): MentionSegment[] => (text ? [{ text, source: "remote" }] : [])

/** An earlier ask can share the waiting one's timestamp. */
function waitingAsk(task: RemoteControllableTask) {
	if (!task.hasPendingAsk()) return undefined
	return task.clineMessages.filter(({ ts, ask }) => ask && ts === task.lastMessageTs).at(-1)?.ask
}

/** The waiting ask, unless it reads only the button. */
function askTakingText(task: RemoteControllableTask) {
	const ask = waitingAsk(task)
	return ask && !isButtonOnlyAsk(ask) ? ask : undefined
}

/**
 * Mentions and slash commands work as in the chat box, with the provider in use. Mentions read only the workspace.
 * Slash commands are not limited to it, on purpose: the file of a command can be global, or a project's link to one that
 * projects share. The message can only name a command that is already set up, never a path.
 */
async function submitMessage(task: RemoteControllableTask, text: string) {
	// Stop keeps the task open until its restored copy replaces it, and the queue goes with it.
	if (task.abort || task.abandoned) throw new Error("The task is stopping")
	if (!askTakingText(task)) return queueMessage(task, text)
	const askTs = task.lastMessageTs
	await task.submitUserMessage(text, undefined, undefined, undefined, remoteSegments(text))
	// The task only logs why it did not take a message, and then the same ask still waits.
	if (task.hasPendingAsk() && task.lastMessageTs === askTs) throw new Error("The task did not take the message")
}

/**
 * Nothing is waiting for a text answer, so the text would be lost. Queue it the way the chat box does while the
 * agent is busy. Marked as remote, so that it does not approve a prompt the sender has not seen.
 */
function queueMessage(task: RemoteControllableTask, text: string) {
	task.messageQueueService.addMessage(text, undefined, remoteSegments(text), { remote: true })
}

function pressButton(task: RemoteControllableTask, response: ButtonPress, text = "") {
	const ask = askTakingText(task)
	const read = ask ? text : ""
	if (text && !read) queueMessage(task, text)
	// Some, such as a resume prompt, read text only from a typed reply. None of those can be denied.
	const needsReply = read && ask && !isInteractiveAsk(ask)
	task.handleWebviewAskResponse(needsReply ? "messageResponse" : response, read, [], remoteSegments(read))
}

/**
 * How remote commands see a live task: the same answers and messages the chat box gives it. A task runs one command
 * at a time, so its newest one is the running one when any runs.
 */
export function createRemoteHostTask(
	task: RemoteControllableTask,
	assertMayContinue: () => void,
): ZooRemoteCommandHostTask {
	return {
		taskId: task.taskId,
		instanceId: task.instanceId,
		hasPendingAsk: () => task.hasPendingAsk(),
		pendingAskTs: () => (task.hasPendingAsk() ? task.lastMessageTs : undefined),
		pendingAskType: () => waitingAsk(task),
		runningCommandTs: () =>
			task.terminalProcesses.size > 0
				? task.clineMessages.filter(({ ask }) => ask === "command").at(-1)?.ts
				: undefined,
		assertMayContinue,
		approveAsk: ({ text } = {}) => pressButton(task, "yesButtonClicked", text),
		denyAsk: ({ text } = {}) => pressButton(task, "noButtonClicked", text),
		handleTerminalOperation: (operation) => task.handleTerminalOperation(operation),
		submitMessage: (text) => submitMessage(task, text),
	}
}
