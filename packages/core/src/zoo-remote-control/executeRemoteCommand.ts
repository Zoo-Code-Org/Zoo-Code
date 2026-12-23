import type { ZooRemoteCommand, ZooRemoteCommandAck } from "./types.js"
import type { ZooRemoteControlClient } from "./ZooRemoteControlClient.js"

export type ZooRemoteCommandHostTask = {
	taskId: string
	hasPendingAsk: () => boolean
	/** Timestamp of the ask currently blocking the task, when one is pending. */
	pendingAskTs: () => number | undefined
	/** Whether a terminal command is running in the task, so a terminal operation can continue or abort it. */
	hasRunningCommand: () => boolean
	approveAsk: (payload?: { text?: string }) => void
	denyAsk: (payload?: { text?: string }) => void
	handleTerminalOperation: (operation: "continue" | "abort") => Promise<void>
	/** Deliver text on this task. Call it on the object returned by the same getCurrentTask read. */
	submitMessage: (text: string) => Promise<void>
}

export type ZooRemoteCommandHost = {
	isLifecycleCurrent: (epoch: number) => boolean
	isEligible: () => boolean
	/** Whether the user opted this task in to remote control. */
	isTaskConsented: (taskId: string) => boolean
	handleModeSwitch: (mode: string) => Promise<void>
	/** Pick a model on the IDE's current profile, as its model picker does. */
	switchModel: (modelId: string) => Promise<void>
	getCurrentTask: () => ZooRemoteCommandHostTask | undefined
	cancelCurrentTask: () => Promise<void>
	resumeTask: (taskId: string) => Promise<void>
	startNewTask: (text: string) => Promise<void>
	/** Leave remote session without cancelling the task. */
	endRemoteSession: () => Promise<void>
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

/** One synchronous read. Callers mutate `task` before their next await. */
function bindTask(host: ZooRemoteCommandHost, command: ZooRemoteCommand): TaskBind {
	if (!command.taskId) {
		return { errorCode: "missing_task_id" }
	}
	if (!host.isTaskConsented(command.taskId)) {
		return { errorCode: "task_not_consented" }
	}
	const task = host.getCurrentTask()
	if (task?.taskId !== command.taskId) {
		return { errorCode: "task_mismatch" }
	}
	return { task }
}

/** The mode and model apply to whatever task is open, so they may not change under one the user did not share. */
function currentTaskIsPrivate(host: ZooRemoteCommandHost): boolean {
	const task = host.getCurrentTask()
	return task !== undefined && !host.isTaskConsented(task.taskId)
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

type CommandPayload = NonNullable<ZooRemoteCommand["payload"]>

function hasText(payload: CommandPayload | undefined): payload is CommandPayload & { text: string } {
	return Boolean(payload?.text?.trim())
}

/**
 * At-most-once record, kept across sessions because the server can deliver a command again in the
 * next one. An entry resolves to the ack once the host action landed, or to undefined when it did
 * not, so the server may deliver the command again.
 */
export type ZooRemoteHandledCommands = Map<string, Promise<ZooRemoteCommandAck | undefined>>

/** Apply one remote command through host callbacks, respecting lifecycle epoch checks. */
export async function executeRemoteCommand(options: {
	command: ZooRemoteCommand
	epoch: number
	client: Pick<ZooRemoteControlClient, "ackCommand">
	host: ZooRemoteCommandHost
	handledCommands?: ZooRemoteHandledCommands
}): Promise<void> {
	const { command, epoch, host, handledCommands } = options

	if (!host.isLifecycleCurrent(epoch)) {
		return
	}

	const earlier = handledCommands?.get(command.commandId)
	if (earlier) {
		// A duplicate waits for the first delivery and repeats its result, without applying it again.
		const ack = await earlier
		if (ack && host.isLifecycleCurrent(epoch)) {
			await options.client.ackCommand(ack)
		}
		return
	}

	let lastAck: ZooRemoteCommandAck | undefined
	const client: Pick<ZooRemoteControlClient, "ackCommand"> = {
		ackCommand: (ack) => {
			lastAck = ack
			return options.client.ackCommand(ack)
		},
	}
	let settle!: (ack: ZooRemoteCommandAck | undefined) => void
	handledCommands?.set(
		command.commandId,
		new Promise((resolve) => {
			settle = resolve
		}),
	)
	let applied = false

	try {
		if (!host.isEligible()) {
			await failCommand(client, host, epoch, command.commandId, "not_eligible")
			return
		}

		try {
			switch (command.type) {
				case "message":
				case "answer_followup": {
					const bound = bindTask(host, command)
					if ("errorCode" in bound) {
						await failCommand(client, host, epoch, command.commandId, bound.errorCode)
						return
					}
					if (!hasText(command.payload)) {
						await failCommand(client, host, epoch, command.commandId, "empty_message")
						return
					}
					const askError = messageAskError(bound.task, command)
					if (askError) {
						await failCommand(client, host, epoch, command.commandId, askError)
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await bound.task.submitMessage(command.payload.text)
					// The message has landed. Keep the claim if the follow-up mode switch fails.
					applied = true
					if (command.payload.mode) {
						if (!host.isLifecycleCurrent(epoch)) {
							return
						}
						try {
							await host.handleModeSwitch(command.payload.mode)
						} catch (error) {
							await failCommand(
								client,
								host,
								epoch,
								command.commandId,
								"mode_switch_failed",
								error instanceof Error ? error.message : String(error),
							)
							return
						}
					}
					break
				}
				case "approve_ask":
				case "deny_ask": {
					const bound = bindTask(host, command)
					if ("errorCode" in bound) {
						await failCommand(client, host, epoch, command.commandId, bound.errorCode)
						return
					}
					const askError = approvalAskError(bound.task, command)
					if (askError) {
						await failCommand(client, host, epoch, command.commandId, askError)
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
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
					const bound = bindTask(host, command)
					if ("errorCode" in bound) {
						await failCommand(client, host, epoch, command.commandId, bound.errorCode)
						return
					}
					// A running command is not an ask in the extension: its row carries the Abort button.
					if (!bound.task.hasRunningCommand()) {
						await failCommand(client, host, epoch, command.commandId, "no_running_command")
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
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
					if (currentTaskIsPrivate(host)) {
						await failCommand(client, host, epoch, command.commandId, "task_not_consented")
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await host.switchModel(modelId)
					applied = true
					break
				}
				case "cancel_task": {
					const bound = bindTask(host, command)
					if ("errorCode" in bound) {
						await failCommand(client, host, epoch, command.commandId, bound.errorCode)
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await host.cancelCurrentTask()
					applied = true
					break
				}
				case "resume_task":
					if (!command.taskId) {
						await failCommand(client, host, epoch, command.commandId, "missing_task_id")
						return
					}
					if (!host.isTaskConsented(command.taskId)) {
						await failCommand(client, host, epoch, command.commandId, "task_not_consented")
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await host.resumeTask(command.taskId)
					applied = true
					break
				case "start_task":
					// Starting a task replaces the current one, so an empty start would lose it for nothing.
					if (!hasText(command.payload)) {
						await failCommand(client, host, epoch, command.commandId, "empty_task")
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await host.startNewTask(command.payload.text)
					applied = true
					break
				case "switch_mode": {
					const mode = command.payload?.mode
					if (!mode) {
						await failCommand(client, host, epoch, command.commandId, "missing_mode")
						return
					}
					if (currentTaskIsPrivate(host)) {
						await failCommand(client, host, epoch, command.commandId, "task_not_consented")
						return
					}
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await host.handleModeSwitch(mode)
					applied = true
					break
				}
				case "end_remote_session":
					if (!host.isLifecycleCurrent(epoch)) {
						return
					}
					await host.endRemoteSession()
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
			// Keep the claim if the host action already landed; only failed attempts are retriable.
			if (!applied) {
				await failCommand(
					client,
					host,
					epoch,
					command.commandId,
					"execution_failed",
					error instanceof Error ? error.message : String(error),
				)
			}
		}
	} finally {
		if (!applied) {
			handledCommands?.delete(command.commandId)
		}
		// A session that ended meanwhile sent no ack, but the action landed: a redelivery must not repeat it.
		settle?.(applied ? (lastAck ?? { commandId: command.commandId, status: "acked" }) : undefined)
	}
}
