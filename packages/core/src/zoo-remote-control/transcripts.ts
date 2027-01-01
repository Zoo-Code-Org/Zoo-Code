import type { ClineMessage } from "@roo-code/types"

/**
 * Knows which shared tasks the dashboard has an outdated copy of. A rewind, an edit and a reopened task all install a
 * new message list, which makes a snapshot due. It stays due when the user opens another task before it is sent,
 * because a deleted message can still be queued, or be on the dashboard already.
 */
export class ZooRemoteTranscripts<T extends { taskId: string; clineMessages: ClineMessage[] }> {
	/**
	 * `sent` is the list the dashboard's copy was built from. Unset when a snapshot is due for the same list.
	 * `reopenedAt` is the last event number of the copy before this one.
	 * `kept` is unset for a closed task with nothing left to send. Its messages can still be replaced, by a
	 * checkpoint restore that waits on Git, and then that restore holds the task.
	 */
	private readonly copies = new Map<
		string,
		{ task: WeakRef<T>; kept?: T; sent?: ClineMessage[]; reopenedAt?: number }
	>()
	/** Tasks that have had messages. When such a task has none, the user deleted them. */
	private readonly loaded = new WeakSet<T>()

	constructor(private readonly lastSeq: () => number) {}

	/** Remembers the open task. */
	track(task: T | undefined): void {
		if (!task || !Array.isArray(task.clineMessages)) return
		const known = this.copies.get(task.taskId)
		const isLoaded = this.hasLoaded(task)
		// A reopened copy has no messages until its saved ones load. Until then the earlier copy counts.
		if (known && !isLoaded) return
		if (known?.task.deref() === task) {
			known.kept = task
			return
		}
		this.copies.set(task.taskId, {
			task: new WeakRef(task),
			kept: task,
			sent: known?.sent,
			reopenedAt: known && this.lastSeq(),
		})
	}

	/** A shared task that needs a snapshot. Forgets tasks that are no longer shared. */
	outdated(open: T | undefined, isShared: (taskId: string) => boolean): T | undefined {
		this.track(open)
		for (const [taskId, copy] of this.copies) {
			const task = copy.task.deref()
			if (!task || !isShared(taskId)) this.copies.delete(taskId)
			else if (this.isDue(task, copy.sent)) return (copy.kept = task)
		}
		return undefined
	}

	/**
	 * Lets go of closed tasks with nothing left to send. One with queued events stays, because the server can still
	 * reject them, and only a snapshot brings their messages back.
	 */
	releaseClosed(open: T | undefined, hasQueued: (taskId: string) => boolean): void {
		for (const [taskId, copy] of this.copies) {
			const task = copy.task.deref()
			if (task && (taskId === open?.taskId || this.isDue(task, copy.sent) || hasQueued(taskId))) continue
			if (task && copy.sent) copy.kept = undefined
			else this.copies.delete(taskId)
		}
	}

	private isDue(task: T, sent: ClineMessage[] | undefined): boolean {
		return this.hasLoaded(task) && task.clineMessages !== sent
	}

	private hasLoaded(task: T): boolean {
		if (task.clineMessages.length > 0) this.loaded.add(task)
		return this.loaded.has(task)
	}

	/** False once a reopened copy of the task has taken its place. */
	isTracked(task: T): boolean {
		return this.copies.get(task.taskId)?.task.deref() === task
	}

	/** Events of the task up to this number came from an earlier copy of it. */
	reopenedAt(taskId: string): number {
		return this.copies.get(taskId)?.reopenedAt ?? 0
	}

	setSent(taskId: string, messages: ClineMessage[] | undefined): void {
		const copy = this.copies.get(taskId)
		if (copy) copy.sent = messages
	}

	/** A session shares nothing that only an earlier one shared. */
	clear(): void {
		this.copies.clear()
	}

	/** Uploads failed or events were dropped, so the dashboard's copies can miss messages. */
	invalidate(): void {
		for (const copy of this.copies.values()) if (copy.kept) copy.sent = undefined
	}
}
