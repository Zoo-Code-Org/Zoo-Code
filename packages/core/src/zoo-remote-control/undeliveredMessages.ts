/**
 * The queues of tasks that closed, by the ID of the task that takes over from them. Their remote messages count as
 * delivered once queued, so they wait here until that task opens, also when the first try to open it fails. A Stop or
 * a deletion of the task deletes its entry.
 */
export class UndeliveredMessages<Message extends { remote?: boolean }> extends Map<string, Set<Message[]>> {
	/**
	 * Pass the queue's own list, not a copy: a task that failed to load stays open, so its queue can change until the
	 * next try, which can keep the same list again.
	 */
	keep(taskId: string, queued: Message[] = []): void {
		this.set(taskId, new Set(this.get(taskId)).add(queued))
	}

	/**
	 * Gives what is still kept for one task to another that takes over from it. Keep the messages of a task that closes
	 * under its own ID until it has closed: a Stop or a deletion meanwhile then drops them.
	 */
	passOn(fromTaskId: string, toTaskId: string): void {
		for (const queued of this.get(fromTaskId) ?? []) this.keep(toTaskId, queued)
		this.delete(fromTaskId)
	}

	/**
	 * Hands out what was kept for a task, once. One from the IDE is left out, because it could approve something there,
	 * and so is one that is being edited, because its old text must not be sent. Every message leaves its old queue,
	 * which can still be closing: an edit saved there would be lost, and now its editor gets the new text back.
	 */
	take(taskId: string, beingEdited: { has(message: Message): boolean }): Message[] {
		const lists = [...(this.get(taskId) ?? [])]
		this.delete(taskId)
		return lists.flatMap((queued) => queued.splice(0)).filter((m) => m.remote && !beingEdited.has(m))
	}
}
