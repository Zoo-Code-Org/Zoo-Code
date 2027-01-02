type TaskModeSwitch = { mode: string; undone?: boolean }
/** `good` is the last mode that is there to stay. The switches are in the order in which they began. */
type TaskModes = { good: string | undefined; switches: TaskModeSwitch[] }

type TaskModeStore<Item extends { mode?: string }> = {
	get(taskId: string): Item | undefined
	atomicReadAndUpdate(taskId: string, updater: (current: Item) => Item): Promise<unknown>
}

/**
 * Keeps a task in the mode of the newest switch that succeeded when others are refused or fail. Switches overlap only
 * when one timed out: it can still end after a later one began, or after that one was stored.
 */
export class TaskModeSwitches {
	/** Only tasks with a switch that runs, or whose refused mode could not be replaced yet. */
	private readonly tasks = new Map<string, TaskModes>()

	/** Call this right before the switch stores its mode. `current` is the mode that the task has until then. */
	begin(taskId: string, mode: string, current: string | undefined) {
		const modes = this.tasks.get(taskId) ?? { good: current, switches: [] }
		this.tasks.set(taskId, modes)
		const started: TaskModeSwitch = { mode }
		modes.switches.push(started)
		const forget = (ended: TaskModeSwitch[]) => {
			modes.switches = modes.switches.filter((other) => !ended.includes(other))
			if (modes.switches.length === 0 && this.tasks.get(taskId) === modes) this.tasks.delete(taskId)
		}
		return {
			/** The switch is stored for good, unless this returns false: then a later one was, and that one counts. */
			settle: (): boolean => {
				const at = modes.switches.indexOf(started)
				if (at < 0) return false
				modes.good = mode
				forget(modes.switches.slice(0, at + 1))
				return true
			},
			/** Replaces the mode of this switch in the store, if it is still there. */
			undo: async <Item extends { mode?: string }>(store: TaskModeStore<Item>) => {
				started.undone = true
				const { switches } = modes
				const running = switches.filter(({ undone }) => !undone)
				const newest = running.at(-1)
				// A later switch that still runs replaces this mode itself, or undoes both.
				if (!switches.includes(started) || (newest && switches.indexOf(newest) > switches.indexOf(started)))
					return
				const refused = switches.filter(({ undone }) => undone)
				const target = newest ? newest.mode : modes.good
				const isRefused = (item: Item) => refused.some((undone) => undone.mode === item.mode)
				const stored = store.get(taskId)
				// Never an upsert: that would bring back a task the user deleted meanwhile.
				if (stored && isRefused(stored)) {
					try {
						await store.atomicReadAndUpdate(taskId, (item) =>
							isRefused(item) ? { ...item, mode: target } : item,
						)
					} catch (error) {
						// They stay recorded, so the next switch that fails replaces the mode as well.
						throw new Error(`The refused task keeps '${stored.mode}': ${error}`)
					}
				}
				forget(refused)
			},
		}
	}
}
