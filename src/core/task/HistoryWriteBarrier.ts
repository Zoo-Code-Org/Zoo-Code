/** Orders authoritative replacements after earlier saves and before later snapshots. */
export class HistoryWriteBarrier {
	private readonly saves = new Set<Promise<unknown>>()
	private replacement?: Promise<void>

	async save<T>(write: () => Promise<T>): Promise<T> {
		// Take the snapshot inside write, after settling every replacement that was queued.
		while (this.replacement) await this.replacement
		const saving = write()
		this.saves.add(saving)
		try {
			return await saving
		} finally {
			this.saves.delete(saving)
		}
	}

	replace<T>(write: () => T | Promise<T>): Promise<T> {
		const previous = this.replacement ?? Promise.allSettled(this.saves)
		const result = previous.then(write)
		const pending: Promise<void> = result.then(
			() => this.finishReplacement(pending),
			() => this.finishReplacement(pending),
		)
		this.replacement = pending
		return result
	}

	private finishReplacement(pending: Promise<void>): void {
		if (this.replacement === pending) this.replacement = undefined
	}
}
