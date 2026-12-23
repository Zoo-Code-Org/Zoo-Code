import { Mutex } from "async-mutex"
import type { ExtensionContext } from "vscode"

/** Fresh mechanical lock and revision doubles for one isolated unit suite. */
export function makeProviderStorageMock() {
	const revisions = new WeakMap<ExtensionContext, { version: 1; revision: string; namespace: string }>()
	const makeLock = () => {
		const locks = new WeakMap<ExtensionContext, Mutex>()
		return async <T>(context: ExtensionContext, operation: () => Promise<T>) => {
			let lock = locks.get(context)
			if (!lock) {
				lock = new Mutex()
				locks.set(context, lock)
			}
			return lock.runExclusive(operation)
		}
	}
	return {
		readProviderRevision: async (context: ExtensionContext) => revisions.get(context),
		reserveProviderRevision: async (context: ExtensionContext, revision: string, namespace: string) => {
			revisions.set(context, { version: 1, revision, namespace })
		},
		withProviderSettingsLock: makeLock(),
		withProviderOperationLock: makeLock(),
	}
}
