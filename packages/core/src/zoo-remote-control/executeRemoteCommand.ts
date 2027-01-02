import type { ClineAsk } from "@roo-code/types"

import type { ZooRemoteCommand, ZooRemoteCommandAck } from "./types.js"
import type { ZooRemoteControlClient } from "./ZooRemoteControlClient.js"

export type ZooRemoteCommandHostTask = {
	taskId: string
	/** Changes when the task is closed and reopened, which keeps its taskId. */
	instanceId: string
	hasPendingAsk: () => boolean
	/** Timestamp of the ask currently blocking the task, when one is pending. */
	pendingAskTs: () => number | undefined
	/** What that ask is about. */
	pendingAskType: () => ClineAsk | undefined
	/** Timestamp of the ask that started the newest running terminal command, or undefined when none runs. */
	runningCommandTs: () => number | undefined
	/** Throws when the task may not make another request, for example on a profile the organization blocks. */
	assertMayContinue: () => void
	approveAsk: (payload?: { text?: string }) => void
	denyAsk: (payload?: { text?: string }) => void
	handleTerminalOperation: (operation: "continue" | "abort") => Promise<void>
	/**
	 * Deliver text on this task. Call it on the object returned by the same getCurrentTask read. It must reject when
	 * the task did not accept the text, and resolve once the task accepted or queued it: the sender is told so.
	 */
	submitMessage: (text: string) => Promise<void>
}

export type ZooRemoteCommandHost = {
	isLifecycleCurrent: (epoch: number) => boolean
	isEligible: () => boolean
	/** Whether the user opted this task in to remote control. */
	isTaskConsented: (taskId: string) => boolean
	/**
	 * Switch the mode. `openTaskId` is the task that was open when the command was checked, or undefined
	 * for none; the change may not reach any other task. The host must call `beforeApply` right before its
	 * first write, and let its error through: it throws when the session ended or another task opened meanwhile.
	 */
	handleModeSwitch: (mode: string, openTaskId: string | undefined, beforeApply: () => void) => Promise<void>
	/** Pick a model as the IDE's model picker does. The other arguments work as in handleModeSwitch. */
	switchModel: (modelId: string, openTaskId: string | undefined, beforeApply: () => void) => Promise<void>
	getCurrentTask: () => ZooRemoteCommandHostTask | undefined
	/** The host must call `beforeStop` right before it begins to stop the task. Until then a failure may be retried. */
	cancelCurrentTask: (beforeStop: () => void) => Promise<void>
	/**
	 * Resuming and starting close the open task. The host must call `beforeReplace` right before each change it makes
	 * for that, and let its error through: it throws when the session ended meanwhile, or when the open task or the one
	 * to resume is not shared. Until the first call a failure may be retried. Once the open task is closed the host must
	 * finish, or no task would be left open.
	 */
	resumeTask: (taskId: string, beforeReplace: () => void) => Promise<void>
	/** Resolves with the ID of the new task. */
	startNewTask: (text: string, beforeReplace: () => void) => Promise<string>
	/** Leave remote session without cancelling the task. */
	endRemoteSession: () => Promise<void>
}

/** Tells the server which commands of a poll it cannot use. */
export function refuseInvalidCommands(client: Pick<ZooRemoteControlClient, "ackCommand">, commandIds: string[] = []) {
	for (const commandId of commandIds) {
		// Not awaited: a slow answer here must not hold back a Stop that came with it.
		void client.ackCommand({ commandId, status: "failed", errorCode: "invalid_command" }).catch(() => {})
	}
}

async function failCommand(
	client: Pick<ZooRemoteControlClient, "ackCommand">,
	host: ZooRemoteCommandHost,
	epoch: number,
	commandId: string,
	errorCode: string,
	message?: string,
): Promise<void> {
	if (!host.isLifecycleCurrent(epoch)) {
		return
	}
	await client.ackCommand({
		commandId,
		status: "failed",
		errorCode,
		...(message ? { message } : {}),
	})
}

type TaskBind = { task: ZooRemoteCommandHostTask } | { errorCode: string }

/** `task` is the open one, just read. Callers mutate it before their next await. */
function bindTask(
	host: ZooRemoteCommandHost,
	command: ZooRemoteCommand,
	task: ZooRemoteCommandHostTask | undefined,
): TaskBind {
	if (!command.taskId) {
		return { errorCode: "missing_task_id" }
	}
	if (!host.isTaskConsented(command.taskId)) {
		return { errorCode: "task_not_consented" }
	}
	if (task?.taskId !== command.taskId) {
		return { errorCode: "task_mismatch" }
	}
	return { task }
}

/** The task that may get a message, which must not answer another ask than the one it names. */
function bindMessageTask(
	host: ZooRemoteCommandHost,
	command: ZooRemoteCommand,
	task: ZooRemoteCommandHostTask | undefined,
): TaskBind {
	const bound = bindTask(host, command, task)
	const errorCode = "task" in bound && messageAskError(bound.task, command)
	return errorCode ? { errorCode } : bound
}

/** Mode and model commands are for the task they name, or else for the one that was open when they arrived. */
function openTaskError(
	host: ZooRemoteCommandHost,
	command: ZooRemoteCommand,
	arrival: UnfinishedTry["arrival"],
): string | undefined {
	if (currentTaskIsPrivate(host)) return "task_not_consented"
	const openTaskId = host.getCurrentTask()?.taskId
	const meantTaskId = command.taskId || arrival.openTaskId
	return meantTaskId === openTaskId ? undefined : "task_mismatch"
}

/** Mode and model changes apply to the open task, and a start or resume closes it, so none may reach a private one. */
function currentTaskIsPrivate(host: ZooRemoteCommandHost): boolean {
	const task = host.getCurrentTask()
	return task !== undefined && !host.isTaskConsented(task.taskId)
}

/**
 * A start or resume rejects with this when it had opened its task and then failed. Without a cause, the user stopped or
 * closed that task before it ran.
 */
export class OpenedTaskFailedError extends Error {
	constructor(
		readonly openedTaskId: string,
		cause?: Error,
	) {
		super(cause?.message ?? "The task was stopped before it ran", { cause })
	}
}

/** The task was not opened, or a change for it was not made, because the user opened another one meanwhile. */
export class TaskSupersededError extends Error {
	constructor() {
		super("Another task was opened")
	}
}

/** The switch to a mode may not use the profile of that mode. */
export class ModeProfileRefusedError extends Error {}

/** `expectedTaskId` undefined accepts any task; null accepts none. */
export function isExpectedTask(task: { taskId: string } | undefined, expectedTaskId: string | null | undefined) {
	return expectedTaskId === undefined || (task?.taskId ?? null) === expectedTaskId
}

class CommandRefusedError extends Error {
	constructor(
		readonly errorCode: string,
		message: string,
	) {
		super(message)
	}
}

/** A message that can answer an ask must name that ask, so a late delivery cannot hit a newer one. */
function messageAskError(task: ZooRemoteCommandHostTask, command: ZooRemoteCommand): string | undefined {
	const pending = task.hasPendingAsk()
	const askTs = command.payload?.askTs
	if (!pending) {
		// A reply to an ask that has since closed must not land as new input.
		return command.type === "answer_followup" || typeof askTs === "number" ? "no_pending_ask" : undefined
	}
	if (typeof askTs !== "number") {
		return "missing_ask_id"
	}
	if (task.pendingAskTs() !== askTs) {
		return "ask_mismatch"
	}
	return undefined
}

function approvalAskError(task: ZooRemoteCommandHostTask, command: ZooRemoteCommand): string | undefined {
	if (!task.hasPendingAsk()) {
		return "no_pending_ask"
	}
	const askTs = command.payload?.askTs
	if (askTs === undefined) {
		return "missing_ask_id"
	}
	if (task.pendingAskTs() !== askTs) {
		return "ask_mismatch"
	}
	return undefined
}

/**
 * The asks that a denial refuses. Every other one lets the agent go on whichever button it gets, so a denial of it
 * would do the opposite of what the user wants. That includes a failed request and the request limit: the task takes
 * their denial for a failed stream or an empty turn, and tries again.
 */
const DENIABLE_ASKS: ReadonlySet<ClineAsk | undefined> = new Set<ClineAsk>(["command", "tool", "use_mcp_server"])

/** These are not for the open task. Every other command is, also when it does not name one. */
const NOT_FOR_OPEN_TASK: ReadonlySet<ZooRemoteCommand["type"]> = new Set<ZooRemoteCommand["type"]>([
	"start_task",
	"resume_task",
	"end_remote_session",
])

type CommandPayload = NonNullable<ZooRemoteCommand["payload"]>

/**
 * What each command reads of its payload. One with any other field is refused, because it would be carried out without
 * something the sender asked for. A stop and the end of the session are not listed: they must always work.
 */
const PAYLOAD_FIELDS: Partial<Record<ZooRemoteCommand["type"], ReadonlyArray<string>>> = {
	message: ["text", "askTs", "mode"],
	answer_followup: ["text", "askTs", "mode"],
	approve_ask: ["text", "askTs"],
	deny_ask: ["text", "askTs"],
	terminal_operation: ["terminalOperation", "askTs"],
	switch_mode: ["mode"],
	switch_model: ["modelId"],
	start_task: ["text"],
	resume_task: [],
}

function hasUnusedField({ type, payload = {} }: ZooRemoteCommand): boolean {
	const used = PAYLOAD_FIELDS[type]
	return (
		used !== undefined && Object.entries(payload).some(([key, value]) => value !== undefined && !used.includes(key))
	)
}

function hasText(payload: CommandPayload | undefined): payload is CommandPayload & { text: string } {
	return Boolean(payload?.text?.trim())
}

/**
 * At-most-once record, kept across sessions because the server can deliver a command again in the
 * next one. An entry resolves to the ack once the host action landed, or to undefined when it did
 * not, so the server may deliver the command again. One that failed before it changed anything
 * resolves to what was open then: the user may have opened another task since.
 */
export type ZooRemoteHandledCommands = Map<string, Promise<ZooRemoteCommandAck | UnfinishedTry | undefined>>

/** What was open at the first try, which every later one must go by. Both are undefined when no task was open. */
type UnfinishedTry = { instanceId: string | undefined; arrival: Pick<ZooRemoteCommandArrival, "openTaskId"> }

/**
 * The task that was open when a batch of commands arrived. A command can wait behind a slow one, and a task the
 * user opens meanwhile may not be closed for it.
 */
export type ZooRemoteCommandArrival = {
	readonly openTaskId: string | undefined
	/**
	 * What the later tries of a command go by: this record as it is now, which only a start or resume that already
	 * closed a task still changes. A later command of the same batch does not.
	 */
	keep: () => { readonly openTaskId: string | undefined }
	/**
	 * A start or resume calls this just before it closes the open task, and the result with the task it opened, so
	 * that a later command can replace that one, or with nothing when it opened none.
	 */
	replacing: () => (openedTaskId: string | undefined) => void
}

export type ZooRemoteCommandDelivery = {
	command: ZooRemoteCommand
	epoch: number
	/** Share one between the commands of a batch. Without it the command counts as arriving when it runs. */
	arrival?: ZooRemoteCommandArrival
}

/**
 * Apply one remote command through host callbacks, respecting lifecycle epoch checks.
 *
 * Run commands one at a time, in the order they arrived, as `RemoteCommandQueue` does: a mode, a start or a message is
 * meant for what the one before it left behind. Only a command that stops something may overtake a slow one.
 */
export async function executeRemoteCommand(
	options: ZooRemoteCommandDelivery & {
		client: Pick<ZooRemoteControlClient, "ackCommand">
		host: ZooRemoteCommandHost
		/** Share one map between all deliveries. Without it a redelivery would run the command again. */
		handledCommands: ZooRemoteHandledCommands
	},
): Promise<void> {
	const { command, epoch, host, handledCommands } = options

	if (!host.isLifecycleCurrent(epoch)) {
		return
	}

	let unfinishedTry: UnfinishedTry | undefined
	while (!unfinishedTry) {
		const earlier = handledCommands.get(command.commandId)
		if (!earlier) break
		// A duplicate waits for the first delivery and repeats its result, without applying it again.
		const result = await earlier
		if (!result || !host.isLifecycleCurrent(epoch)) return
		if ("commandId" in result) {
			await options.client.ackCommand(result)
			return
		}
		// Of several duplicates that waited, only the first tries again. The others wait for that one.
		if (handledCommands.get(command.commandId) === earlier) unfinishedTry = result
	}

	let lastAck: ZooRemoteCommandAck | undefined
	const client: Pick<ZooRemoteControlClient, "ackCommand"> = {
		ackCommand: (ack) => {
			lastAck = ack
			return options.client.ackCommand(ack)
		},
	}
	let settle!: (result: ZooRemoteCommandAck | UnfinishedTry | undefined) => void
	handledCommands.set(
		command.commandId,
		new Promise((resolve) => {
			settle = resolve
		}),
	)
	let applied = false
	/** Set once the host begins to change or close the open task: a second try could reach another one. */
	let claimed = false
	/** What a redelivery repeats when the action landed but no ack was sent, because the session had ended. */
	let unsentAck: ZooRemoteCommandAck = { commandId: command.commandId, status: "acked" }
	// The user can end the session or open another task while the host prepares an action.
	const assertSessionOn = () => {
		if (!host.isLifecycleCurrent(epoch) || !host.isEligible()) {
			throw new CommandRefusedError("not_eligible", "The remote session ended")
		}
	}
	/** Ties every try of this command to what was open at the first one. */
	const keepToFirstTry = (open: ZooRemoteCommandHostTask | undefined) => {
		unfinishedTry ??= {
			instanceId: open?.instanceId,
			arrival: options.arrival?.keep() ?? { openTaskId: open?.taskId },
		}
		// A start or resume may go on when that task was reopened or closed: it only must not close another one.
		if (!NOT_FOR_OPEN_TASK.has(command.type) && unfinishedTry.instanceId !== open?.instanceId) {
			throw new CommandRefusedError("task_mismatch", "Another task was open at the first try")
		}
		return unfinishedTry.arrival
	}
	const claim = () => {
		claimed = true
		unsentAck = { commandId: command.commandId, status: "failed", errorCode: "execution_failed" }
	}
	const beforeApplyTo = (openTaskId: string | undefined, instanceId?: string) => () => {
		assertSessionOn()
		const task = host.getCurrentTask()
		if (task?.taskId !== openTaskId || (instanceId !== undefined && task?.instanceId !== instanceId)) {
			throw new CommandRefusedError("task_mismatch", "Another task was opened")
		}
		if (currentTaskIsPrivate(host)) {
			throw new CommandRefusedError("task_not_consented", "The open task is no longer shared")
		}
		claim()
	}
	const beforeReplacing = (arrival: UnfinishedTry["arrival"]) => () => {
		assertSessionOn()
		if (currentTaskIsPrivate(host)) {
			throw new CommandRefusedError("task_not_consented", "A task that is not shared is open")
		}
		// Only the task that was open when the command arrived may be closed for it.
		const open = host.getCurrentTask()?.taskId
		if (!claimed && open && open !== arrival.openTaskId) {
			throw new CommandRefusedError("task_mismatch", "Another task was opened")
		}
		if (command.type === "resume_task" && command.taskId && !host.isTaskConsented(command.taskId)) {
			throw new CommandRefusedError("task_not_consented", "The task to resume is no longer shared")
		}
		claim()
	}

	/** `replace` resolves with the task it opened. The user can have opened yet another one by then. */
	const replaceOpenTask = async (
		arrival: UnfinishedTry["arrival"],
		replace: (beforeReplace: () => void) => Promise<string>,
	) => {
		const assertMayReplace = beforeReplacing(arrival)
		let replacedBy: ((taskId: string | undefined) => void) | undefined
		const openedTaskId = await replace(() => {
			assertMayReplace()
			replacedBy ??= options.arrival?.replacing()
		}).catch((error) => {
			// When it did replace the open task, a later command must not look for that one.
			replacedBy?.(error instanceof OpenedTaskFailedError ? error.openedTaskId : undefined)
			throw error
		})
		replacedBy?.(openedTaskId)
		applied = true
		unsentAck = { commandId: command.commandId, status: "acked" }
	}

	const switchModeFirst = async (mode: string, { taskId, instanceId }: ZooRemoteCommandHostTask) => {
		await host.handleModeSwitch(mode, taskId, beforeApplyTo(taskId, instanceId)).catch((error) => {
			if (error instanceof CommandRefusedError) throw error
			throw new CommandRefusedError("mode_switch_failed", error instanceof Error ? error.message : String(error))
		})
	}
	/**
	 * The task that may still get the message: everything can have changed during the switch. Call this and send
	 * without an `await` between them.
	 */
	const receiverAfterSwitch = ({ instanceId }: ZooRemoteCommandHostTask) => {
		assertSessionOn()
		const bound = bindMessageTask(host, command, host.getCurrentTask())
		const isSameTask = "task" in bound && bound.task.instanceId === instanceId
		if (isSameTask) return bound.task
		const errorCode = "errorCode" in bound ? bound.errorCode : "task_mismatch"
		throw new CommandRefusedError(errorCode, "The mode was switched, but the message was not sent")
	}

	try {
		try {
			const open = host.getCurrentTask()
			// Also before a refusal: a redelivery after a lost one must not reach a task opened since.
			const arrival = keepToFirstTry(open)
			if (!host.isEligible()) {
				await failCommand(client, host, epoch, command.commandId, "not_eligible")
				return
			}
			if (hasUnusedField(command)) {
				await failCommand(client, host, epoch, command.commandId, "unsupported_field")
				return
			}

			switch (command.type) {
				case "message":
				case "answer_followup": {
					if (!hasText(command.payload)) {
						await failCommand(client, host, epoch, command.commandId, "empty_message")
						return
					}
					if (command.payload.mode === "") {
						await failCommand(client, host, epoch, command.commandId, "missing_mode")
						return
					}
					const bound = bindMessageTask(host, command, open)
					if ("errorCode" in bound) {
						await failCommand(client, host, epoch, command.commandId, bound.errorCode)
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					bound.task.assertMayContinue()
					const { text, mode } = command.payload
					// First the mode: the message can let the task go on, and its next turn must run in the new one.
					if (mode) await switchModeFirst(mode, bound.task)
					const receiver = mode ? receiverAfterSwitch(bound.task) : bound.task
					// The mode can have brought another profile.
					if (mode) receiver.assertMayContinue()
					await receiver.submitMessage(text)
					applied = true
					unsentAck = { commandId: command.commandId, status: "acked" }
					break
				}
				case "approve_ask":
				case "deny_ask": {
					const bound = bindTask(host, command, open)
					if ("errorCode" in bound) {
						await failCommand(client, host, epoch, command.commandId, bound.errorCode)
						return
					}
					const askError = approvalAskError(bound.task, command)
					if (askError) {
						await failCommand(client, host, epoch, command.commandId, askError)
						return
					}
					if (command.type === "deny_ask" && !DENIABLE_ASKS.has(bound.task.pendingAskType())) {
						await failCommand(client, host, epoch, command.commandId, "ask_not_deniable")
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					bound.task.assertMayContinue()
					const answer = { text: command.payload?.text }
					if (command.type === "approve_ask") {
						bound.task.approveAsk(answer)
					} else {
						bound.task.denyAsk(answer)
					}
					applied = true
					break
				}
				case "terminal_operation": {
					const operation = command.payload?.terminalOperation
					if (!operation) {
						await failCommand(client, host, epoch, command.commandId, "missing_terminal_operation")
						return
					}
					const bound = bindTask(host, command, open)
					if ("errorCode" in bound) {
						await failCommand(client, host, epoch, command.commandId, bound.errorCode)
						return
					}
					// A running command is not an ask in the extension: its row carries the Abort button.
					const runningTs = bound.task.runningCommandTs()
					if (runningTs === undefined) {
						await failCommand(client, host, epoch, command.commandId, "no_running_command")
						return
					}
					// The command the user saw can have ended, and the next one started, before this arrives.
					const askTs = command.payload?.askTs
					if (askTs !== runningTs) {
						const errorCode = askTs === undefined ? "missing_ask_id" : "ask_mismatch"
						await failCommand(client, host, epoch, command.commandId, errorCode)
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					// Abort only stops something, so it also works on a blocked profile.
					if (operation === "continue") bound.task.assertMayContinue()
					await bound.task.handleTerminalOperation(operation)
					applied = true
					break
				}
				case "switch_model": {
					const modelId = command.payload?.modelId
					if (!modelId) {
						await failCommand(client, host, epoch, command.commandId, "missing_model")
						return
					}
					const taskError = openTaskError(host, command, arrival)
					if (taskError) {
						await failCommand(client, host, epoch, command.commandId, taskError)
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await host.switchModel(modelId, open?.taskId, beforeApplyTo(open?.taskId, open?.instanceId))
					applied = true
					unsentAck = { commandId: command.commandId, status: "acked" }
					break
				}
				case "cancel_task": {
					const bound = bindTask(host, command, open)
					if ("errorCode" in bound) {
						await failCommand(client, host, epoch, command.commandId, bound.errorCode)
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await host.cancelCurrentTask(beforeApplyTo(bound.task.taskId, bound.task.instanceId))
					applied = true
					unsentAck = { commandId: command.commandId, status: "acked" }
					break
				}
				case "resume_task": {
					const { taskId } = command
					if (!taskId) {
						await failCommand(client, host, epoch, command.commandId, "missing_task_id")
						return
					}
					if (!host.isTaskConsented(taskId) || currentTaskIsPrivate(host)) {
						await failCommand(client, host, epoch, command.commandId, "task_not_consented")
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await replaceOpenTask(arrival, (beforeReplace) =>
						host.resumeTask(taskId, beforeReplace).then(() => taskId),
					)
					break
				}
				case "start_task": {
					const { payload } = command
					// Starting a task replaces the current one, so an empty start would lose it for nothing.
					if (!hasText(payload)) {
						await failCommand(client, host, epoch, command.commandId, "empty_task")
						return
					}
					if (currentTaskIsPrivate(host)) {
						await failCommand(client, host, epoch, command.commandId, "task_not_consented")
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await replaceOpenTask(arrival, (beforeReplace) => host.startNewTask(payload.text, beforeReplace))
					break
				}
				case "switch_mode": {
					const mode = command.payload?.mode
					if (!mode) {
						await failCommand(client, host, epoch, command.commandId, "missing_mode")
						return
					}
					const taskError = openTaskError(host, command, arrival)
					if (taskError) {
						await failCommand(client, host, epoch, command.commandId, taskError)
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await host.handleModeSwitch(mode, open?.taskId, beforeApplyTo(open?.taskId, open?.instanceId))
					applied = true
					unsentAck = { commandId: command.commandId, status: "acked" }
					break
				}
				case "end_remote_session":
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await host.endRemoteSession().catch((error) => {
						// Once the session has ended it did what was asked. A second try would end the next session.
						if (host.isLifecycleCurrent(epoch)) throw error
					})
					applied = true
					// Ending the session invalidates this epoch, so the shared ack below would be skipped.
					await client.ackCommand({ commandId: command.commandId, status: "acked" })
					return
				default: {
					const _exhaustive: never = command.type
					await failCommand(client, host, epoch, command.commandId, "unknown_command", String(_exhaustive))
					return
				}
			}

			if (!host.isLifecycleCurrent(epoch)) {
				return
			}
			// Ack 404 (command_not_found) must not mark the bridge unavailable.
			await client.ackCommand({ commandId: command.commandId, status: "acked" })
		} catch (error) {
			// The result of an action that landed was already sent. So was a refusal that could not be delivered.
			if (!applied && !lastAck) {
				await failCommand(
					client,
					host,
					epoch,
					command.commandId,
					error instanceof CommandRefusedError ? error.errorCode : "execution_failed",
					error instanceof Error ? error.message : String(error),
				)
			}
		}
	} finally {
		const keep = applied || claimed
		if (!keep && !unfinishedTry) {
			handledCommands.delete(command.commandId)
		}
		// A session that ended meanwhile sent no ack, but the action landed: a redelivery must not repeat it.
		settle(keep ? (lastAck ?? unsentAck) : unfinishedTry)
	}
}
