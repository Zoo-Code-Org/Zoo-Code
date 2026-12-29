import type { ClineMessage } from "@roo-code/types"

/**
 * Knows which shared tasks the dashboard has an outdated copy of. A rewind, an edit and a reopened task all install a
 * new message list, which makes a snapshot due. It stays due when the user opens another task before it is sent,
 * because a deleted message can still be queued, or be on the dashboard already.
 */
export class ZooRemoteTranscripts<T extends { taskId: string; clineMessages: ClineMessage[] }> {
	/** `sent` is the list the dashboard's copy was built from. Unset when a snapshot is due for the same list. */
	private readonly copies = new Map<string, { task: T; sent?: ClineMessage[] }>()
	/** Tasks that have had messages. When such a task has none, the user deleted them. */
	private readonly loaded = new WeakSet<T>()

	/** Remembers the open task. */
	track(task: T | undefined): void {
		if (!task || !Array.isArray(task.clineMessages)) return
		// A reopened copy has no messages until its saved ones load. Until then the earlier copy counts.
		if (task.clineMessages.length === 0 && !this.loaded.has(task)) return
		this.loaded.add(task)
		const known = this.copies.get(task.taskId)
		if (known?.task !== task) this.copies.set(task.taskId, { task, sent: known?.sent })
	}

	/** A shared task that needs a snapshot. Forgets tasks no longer shared, and closed ones with nothing left to send. */
	outdated(open: T | undefined, isShared: (taskId: string) => boolean): T | undefined {
		this.track(open)
		for (const [taskId, { task, sent }] of this.copies) {
			const shared = isShared(taskId)
			if (shared && task.clineMessages !== sent) return task
			if (!shared || taskId !== open?.taskId) this.copies.delete(taskId)
		}
		return undefined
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
		for (const copy of this.copies.values()) copy.sent = undefined
	}
}
