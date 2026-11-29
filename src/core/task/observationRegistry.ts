/**
 * Per-task file observation registry (upstream epic #1375, phase A2).
 *
 * Each Task owns its own instance so parent and subtask observations are independent.
 *
 * Pure in-memory — zero I/O, no dependencies. The guarded write (src/core/tools/guardedWrite.ts)
 * consults these observations twice:
 *  - every write compares `version` against the token it recomputes under its own lock, which is
 *    how a stale read or a file replacement is detected;
 *  - a full-file replacement — kind "create" or "update" landing on a path that was observed and
 *    is still on disk (src/core/tools/guardedWrite.ts:456) — additionally requires `complete`.
 * A targeted edit (kind "edit") is not gated on completeness, and no other production code reads
 * the flag: it exists for that one decision.
 */

export interface FileObservation {
	/** Version token derived from on-disk fs.stat (bigint mode). */
	version: string
	/** Millisecond timestamp when the observation was recorded. */
	observedAt: number
	/**
	 * Whether what this observation was recorded for covers every line of the file.
	 *
	 * A slice, line-range, truncated or indentation-block read hands over a view rather than the
	 * file and records false. The flag describes the coverage of that delivery and nothing more: it
	 * is not a claim that the model has seen, or still remembers, every line of the file. Only the
	 * full-file replacement consults it — that write replaces lines the model cannot see from a
	 * partial view, so it needs an observation of the whole file to be allowed at all.
	 */
	complete: boolean
}

export class ObservationRegistry {
	private readonly entries = new Map<string, FileObservation>()
	// Set once the owning Task starts disposal. Reads that were already awaiting I/O when
	// disposal began resume afterwards, and without this flag they would repopulate a
	// registry that disposeOnce() has just retired.
	private retired = false

	/**
	 * Record an observation for a file at its absolute path.
	 *
	 * Re-observing replaces the entry with a fresh observedAt timestamp, the new version token,
	 * and this delivery's completeness.
	 *
	 * `complete` defaults to true because the callers that lean on the default read or publish the
	 * whole file. After a guarded publish the file on disk is exactly the content that write carried,
	 * so recording true there describes the file the write produced (src/core/tools/guardedWrite.ts:471)
	 * - it says nothing about how much of an earlier read the model was shown. read_file is the
	 * caller that passes false, on both of its paths, whenever it handed over only a view.
	 */
	observe(absolutePath: string, version: string, complete: boolean = true): void {
		if (this.retired) {
			return
		}
		this.entries.set(absolutePath, { version, observedAt: Date.now(), complete })
	}

	get(absolutePath: string): FileObservation | undefined {
		return this.entries.get(absolutePath)
	}

	has(absolutePath: string): boolean {
		return this.entries.has(absolutePath)
	}

	/**
	 * Drop the observation for one path, leaving every other path observed.
	 *
	 * A tool that abandons its own read - a stale diff it will not save - must not leave
	 * that read's version token behind as authority for some later write. Retiring the
	 * whole registry would strip observations that belong to other files and to other
	 * tasks' work, so the removal is per path. Reports whether an entry was removed.
	 */
	forget(absolutePath: string): boolean {
		return this.entries.delete(absolutePath)
	}

	clear(): void {
		this.entries.clear()
	}

	/**
	 * Retire the registry: drop every entry and refuse later observations.
	 *
	 * Task.disposeOnce() calls this so a task that is being torn down cannot end up holding
	 * observations again - an awaited read that resumes after disposal would otherwise
	 * re-record the file it had already read, leaving a disposed Task (still reachable
	 * through a parent/subtask reference) with authority it no longer deserves.
	 */
	close(): void {
		this.retired = true
		this.entries.clear()
	}

	/** Whether close() has already run; observations are ignored once this is true. */
	get closed(): boolean {
		return this.retired
	}

	get size(): number {
		return this.entries.size
	}
}
