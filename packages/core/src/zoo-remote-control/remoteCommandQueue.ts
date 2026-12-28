import type { ZooRemoteCommand } from "./types.js"

/** Commands that stop something wait for the ones before them only this long, so a slow one cannot hold them up. */
const STOP_COMMANDS: ReadonlySet<string> = new Set(["terminal_operation", "cancel_task", "end_remote_session"])
export const STOP_COMMAND_MAX_WAIT_MS = 1_000

/** Runs commands in the order they arrive. The server can deliver one again while it waits or runs. */
export class RemoteCommandQueue {
	/** Settles once every command received so far has run; the next one waits for it. */
	private done: Promise<unknown> = Promise.resolve()
	private waitingIds = new Set<string>()
	private readonly runningIds = new Set<string>()

	constructor(private readonly log: (message: string) => void) {}

	/** Nothing an ended session left unfinished may refuse or hold up a command of the next one. */
	reset(): void {
		this.done = Promise.resolve()
		this.waitingIds = new Set()
	}

	enqueue(command: ZooRemoteCommand, isCurrent: () => boolean, execute: () => Promise<void>): void {
		const { commandId, type } = command
		const waiting = this.waitingIds
		if (waiting.has(commandId) || this.runningIds.has(commandId)) return
		waiting.add(commandId)
		const earlier = this.done
		const run = async () => {
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				await (STOP_COMMANDS.has(type)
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
