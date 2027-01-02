import type { ZooRemoteCommandArrival } from "./executeRemoteCommand.js"
import type { ZooRemoteCommand } from "./types.js"

const STOP_COMMANDS: ReadonlySet<string> = new Set(["cancel_task", "end_remote_session"])
/** Commands that stop something wait for the ones before them only this long, so a slow one cannot hold them up. */
export const STOP_COMMAND_MAX_WAIT_MS = 1_000

/** The task that was open when a batch arrived, or the one that replaced it since. */
type OpenTask = {
	openTaskId: string | undefined
	/** What its commands that failed at their first try go by. Only replacements up to number `until` change one. */
	readonly kept: Array<{ openTaskId: string | undefined; readonly until: number }>
}
/** A start or resume that closed the open task and has not ended yet. */
type Replacement = {
	readonly number: number
	readonly replacedId: string | undefined
	/**
	 * Every batch it can change. Once its own task opens this is a copy: the user can close that task, or go back to the
	 * replaced one, before the start or resume ends. A batch that arrives after that was meant for what is open then.
	 */
	arrivals: readonly OpenTask[]
	openedId?: string
}
type Arrival = ZooRemoteCommandArrival & { readonly open: OpenTask }

/** Runs commands in the order they arrive. The server can deliver one again while it waits or runs. */
export class RemoteCommandQueue {
	/** Settles once every command received so far has run; the next one waits for it. */
	private done: Promise<unknown> = Promise.resolve()
	private waitingIds = new Set<string>()
	private readonly runningIds = new Set<string>()
	/** The open task of every batch with a command that can still wait. */
	private arrivals: OpenTask[] = []
	/** One of an ended session can still run when the next session's starts. */
	private readonly unfinished = new Set<Replacement>()
	/** How many starts and resumes have closed the open task so far. */
	private replacements = 0

	/** What was open when each start or resume first arrived. Kept across sessions, like the handled commands. */
	private readonly firstArrivals = new Map<string, OpenTask>()

	constructor(private readonly log: (message: string) => void) {}

	/** Nothing an ended session left unfinished may refuse or hold up a command of the next one. */
	reset(): void {
		this.done = Promise.resolve()
		this.waitingIds = new Set()
		this.arrivals = []
	}

	/** Records which task is open for the batch of commands that arrives now. An empty batch needs no record. */
	arrive(openTask: { taskId: string } | undefined, commandCount = 1): Arrival {
		if (this.waitingIds.size === 0 && this.runningIds.size === 0) this.arrivals = []
		return this.track({ openTaskId: openTask?.taskId, kept: [] }, commandCount)
	}

	/**
	 * The arrival that a command goes by. A start or resume closes a task, and the server can deliver it again in a later
	 * session when its own one ended before its turn. It may then still only close what was open when it first arrived.
	 */
	arrivalOf({ commandId, type }: ZooRemoteCommand, batch: Arrival): Arrival {
		if (type !== "start_task" && type !== "resume_task") return batch
		const first = this.firstArrivals.get(commandId)
		// The same record, not a copy: a start of the earlier session can still run, and tells it what it opened.
		if (first) return this.track(first, 1)
		this.firstArrivals.set(commandId, batch.open)
		return batch
	}

	private track(open: OpenTask, commandCount: number): Arrival {
		const { arrivals } = this
		const arrival = {
			open,
			get openTaskId() {
				return open.openTaskId
			},
			keep: () => {
				const kept = { openTaskId: open.openTaskId, until: this.replacements }
				open.kept.push(kept)
				return kept
			},
			replacing: () => {
				const replacement: Replacement = { number: ++this.replacements, replacedId: open.openTaskId, arrivals }
				this.unfinished.add(replacement)
				return (taskId: string | undefined) => {
					this.unfinished.delete(replacement)
					if (taskId) this.follow(replacement, taskId)
				}
			},
		}
		if (commandCount > 0) arrivals.push(open)
		return arrival
	}

	private follow({ number, replacedId, arrivals }: Replacement, taskId: string): void {
		const older = [...this.unfinished].filter((other) => other.number < number).reverse()
		for (const arrival of arrivals) {
			const replaced = new Set([undefined, replacedId])
			// Older ones that have yet to end can have led here, each from the task that the next one replaced.
			for (const { openedId, replacedId: before, arrivals: changes } of older) {
				if (openedId && replaced.has(openedId) && changes.includes(arrival)) replaced.add(before)
			}
			for (const target of [arrival, ...arrival.kept.filter(({ until }) => number <= until)]) {
				if (replaced.has(target.openTaskId)) target.openTaskId = taskId
			}
		}
	}

	/** Call this whenever a task opens. The first one after a start or resume closed the open task is the new task. */
	readonly onTaskOpened = (taskId: string): void => {
		for (const replacement of this.unfinished) {
			if (replacement.openedId) continue
			replacement.openedId = taskId
			replacement.arrivals = [...replacement.arrivals]
		}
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
