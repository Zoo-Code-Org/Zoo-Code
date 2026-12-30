import type { ZooRemoteCommandArrival } from "./executeRemoteCommand.js"
import type { ZooRemoteCommand } from "./types.js"

const STOP_COMMANDS: ReadonlySet<string> = new Set(["cancel_task", "end_remote_session"])
/** Commands that stop something wait for the ones before them only this long, so a slow one cannot hold them up. */
export const STOP_COMMAND_MAX_WAIT_MS = 1_000

/** Runs commands in the order they arrive. The server can deliver one again while it waits or runs. */
export class RemoteCommandQueue {
	/** Settles once every command received so far has run; the next one waits for it. */
	private done: Promise<unknown> = Promise.resolve()
	private waitingIds = new Set<string>()
	private readonly runningIds = new Set<string>()
	/** The open task of every batch with a command that can still wait. */
	private arrivals: Array<{ openTaskId: string | undefined; instanceId: string | undefined }> = []

	constructor(private readonly log: (message: string) => void) {}

	/** Nothing an ended session left unfinished may refuse or hold up a command of the next one. */
	reset(): void {
		this.done = Promise.resolve()
		this.waitingIds = new Set()
		this.arrivals = []
	}

	/** Records which task is open for the batch of commands that arrives now. */
	arrive(openTask: { taskId: string; instanceId: string } | undefined): ZooRemoteCommandArrival {
		if (this.waitingIds.size === 0 && this.runningIds.size === 0) this.arrivals = []
		const { arrivals } = this
		const arrival = {
			openTaskId: openTask?.taskId,
			instanceId: openTask?.instanceId,
			replacing: (replacedInstanceId: string | undefined) => {
				const replacedId = arrival.openTaskId
				const earlier = new Set(arrivals)
				return (taskId: string) => {
					for (const other of arrivals) {
						// A later batch can have arrived before the new task opened. If the user has gone back to the
						// replaced task since, that is another instance of it, which the batch was meant for.
						const isReplaced = earlier.has(other)
							? other.openTaskId === replacedId
							: other.instanceId === replacedInstanceId
						if (isReplaced || other.openTaskId === undefined) other.openTaskId = taskId
					}
				}
			},
		}
		arrivals.push(arrival)
		return arrival
	}

	enqueue(command: ZooRemoteCommand, isCurrent: () => boolean, execute: () => Promise<void>): void {
		const { commandId, type, payload } = command
		const aborts = type === "terminal_operation" && payload?.terminalOperation === "abort"
		const stops = STOP_COMMANDS.has(type) || aborts
		const waiting = this.waitingIds
		if (waiting.has(commandId) || this.runningIds.has(commandId)) return
		waiting.add(commandId)
		const earlier = this.done
		const run = async () => {
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				await (stops
					? Promise.race([
							earlier,
							new Promise((resolve) => (timer = setTimeout(resolve, STOP_COMMAND_MAX_WAIT_MS))),
						])
					: earlier)
				waiting.delete(commandId)
				if (!isCurrent()) return
				this.runningIds.add(commandId)
				try {
					await execute()
				} finally {
					this.runningIds.delete(commandId)
				}
			} catch (error) {
				this.log(`[ZooRemoteControl] command ${type} failed: ${error}`)
			} finally {
				clearTimeout(timer)
			}
		}
		// Without the results: each would hold the one before it for as long as the session runs.
		this.done = Promise.all([earlier, run()]).then(() => undefined)
	}
}
