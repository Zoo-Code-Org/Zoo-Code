/**
 * Per-task file observation registry (upstream epic #1375, phase A2).
 *
 * Each Task owns its own instance so parent and subtask observations are
 * independent. The S4 guarded-write will compare these versions against the
 * token recomputed pre-write to detect stale reads or file replacement.
 *
 * Pure in-memory — zero I/O, no dependencies. The S4 guarded-write consults
 * these observations for the version check and for the completeness check that
 * gates a full-file replacement.
 */
export class ObservationRegistry {
    entries = new Map();
    // Set once the owning Task starts disposal. Reads that were already awaiting I/O when
    // disposal began resume afterwards, and without this flag they would repopulate a
    // registry that disposeOnce() has just retired.
    retired = false;
    /**
     * Record an observation for a file at its absolute path.
     *
     * Re-observing replaces the entry with a fresh observedAt timestamp, the
     * new version token, and the read's completeness. `complete` defaults to
     * true for callers that read the whole file themselves (spec doubles,
     * WriteToFileTool). A caller whose read is internal to a targeted edit must
     * carry the model's prior completeness instead, so the tool's own read cannot
     * upgrade a partial read into authority for a full-file replacement.
     */
    observe(absolutePath, version, complete = true) {
        if (this.retired) {
            return;
        }
        this.entries.set(absolutePath, { version, observedAt: Date.now(), complete });
    }
    get(absolutePath) {
        return this.entries.get(absolutePath);
    }
    has(absolutePath) {
        return this.entries.has(absolutePath);
    }
    clear() {
        this.entries.clear();
    }
    /**
     * Retire the registry: drop every entry and refuse later observations.
     *
     * Task.disposeOnce() calls this so a task that is being torn down cannot end up holding
     * observations again - an awaited read that resumes after disposal would otherwise
     * re-record the file it had already read, leaving a disposed Task (still reachable
     * through a parent/subtask reference) with authority it no longer deserves.
     */
    close() {
        this.retired = true;
        this.entries.clear();
    }
    /** Whether close() has already run; observations are ignored once this is true. */
    get closed() {
        return this.retired;
    }
    get size() {
        return this.entries.size;
    }
}
//# sourceMappingURL=observationRegistry.js.map