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
 *    is still on disk (src/core/tools/guardedWrite.ts:496) — additionally requires `complete`.
 * A targeted edit (kind "edit") is not gated on completeness, and no other production code reads
 * the flag: it exists for that one decision.
 *
 * A publish re-observes the path it wrote, and it records the completeness its own kind earns: a
 * full-file replacement produced the whole file, so it records true, while a targeted edit only
 * published lines, so it carries the previous value forward (src/core/tools/guardedWrite.ts:521)
 * rather than claiming a whole-file read the model never had.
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
	 *
	 * A publish records the flag too, and only ever from its own kind: a full-file replacement holds
	 * the whole file it just wrote, a targeted edit carries forward whatever the observation it was
	 * issued with said.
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
	 * `complete` defaults to true because the callers that lean on the default either read the whole
	 * file or published it: guardedWrite records true after a full-file replacement, because the file
	 * on disk is then exactly the content that write carried (src/core/tools/guardedWrite.ts:521).
	 * Neither claim says anything about how much of an earlier read the model was shown. On a
	 * targeted edit guardedWrite passes the flag explicitly instead: the edit published lines
	 * computed against the current file rather than replacing a view, so it carries forward the
	 * completeness it was issued with, and a partial read followed by an edit still refuses a later
	 * full-file replacement. read_file is the caller that passes false, on both of its paths,
	 * whenever it handed over only a view.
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
