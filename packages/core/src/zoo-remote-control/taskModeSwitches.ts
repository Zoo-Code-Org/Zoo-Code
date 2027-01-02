/** `before` is the mode that the task had in its history when the switch began. */
type TaskModeSwitch = { mode: string; before: string | undefined; undone?: boolean }

type TaskModeStore<Item extends { mode?: string }> = {
	get(taskId: string): Item | undefined
	atomicReadAndUpdate(taskId: string, updater: (current: Item) => Item): Promise<unknown>
}

/**
 * Puts a task's earlier mode back when a switch of it is refused or fails. Switches overlap only when one timed out:
 * it is refused once it ends, and a later one can have been stored by then, or can still be.
 */
export class TaskModeSwitches {
	/** The switches of each task since the last one that was stored for good. */
	private readonly open = new Map<string, TaskModeSwitch[]>()

	/** Returns how to undo the switch. */
	begin(taskId: string, mode: string, before: string | undefined) {
		const started: TaskModeSwitch = { mode, before }
		this.open.set(taskId, [...(this.open.get(taskId) ?? []), started])
		return async <Item extends { mode?: string }>(store: TaskModeStore<Item>) => {
			started.undone = true
			const switches = this.open.get(taskId) ?? []
			// A later switch that is still open decides: once stored, its mode stays, and if it fails too, it undoes
			// this one as well.
			if (switches.some(({ undone }) => !undone)) return
			this.open.delete(taskId)
			const isUndone = (item: Item) => switches.some((undone) => undone.mode === item.mode)
			const stored = store.get(taskId)
			// Never an upsert: that would bring back a task the user deleted meanwhile.
			if (!stored || !isUndone(stored)) return
			try {
				await store.atomicReadAndUpdate(taskId, (item) =>
					isUndone(item) ? { ...item, mode: switches[0]?.before } : item,
				)
			} catch (error) {
				throw new Error(`The refused task keeps '${stored.mode}': ${error}`)
			}
		}
	}

	/** The newest switch was stored for good, so the ones before it have nothing left to undo. */
	settle(taskId: string): void {
		this.open.delete(taskId)
	}
}
