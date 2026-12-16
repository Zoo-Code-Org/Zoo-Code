import { Mutex } from "async-mutex"

import type { CacheManager } from "./cache-manager"

const workspaceWriters = new WeakMap<CacheManager, Mutex>()

/** A replacement watcher and a scan share a cache, and must update it and the index in order. */
export function runIndexWrite<T>(cache: CacheManager, operation: () => Promise<T>): Promise<T> {
	let writer = workspaceWriters.get(cache)
	if (!writer) {
		writer = new Mutex()
		workspaceWriters.set(cache, writer)
	}
	return writer.runExclusive(operation)
}
