import nock from "nock"

import "./utils/path" // Import to enable String.prototype.toPosix().

// Disable network requests by default for all tests.
nock.disableNetConnect()

export function allowNetConnect(host?: string | RegExp) {
	if (host) {
		nock.enableNetConnect(host)
	} else {
		nock.enableNetConnect()
	}
}

// Global mocks that many tests expect.
global.structuredClone = global.structuredClone || (<T>(obj: T): T => JSON.parse(JSON.stringify(obj)) as T)

// Unit tests use an in-process storage lock. The lock integration suite and VS Code E2E use the real file lock.
vi.mock("./core/config/providerSettingsLock", async () => {
	const { Mutex } = await import("async-mutex")
	const locks = new Map<string, InstanceType<typeof Mutex>>()
	return {
		withProviderSettingsLock: async <T>(
			context: import("vscode").ExtensionContext,
			operation: () => Promise<T>,
		) => {
			const key = context.globalStorageUri?.fsPath ?? context.globalStoragePath
			let lock = locks.get(key)
			if (!lock) {
				lock = new Mutex()
				locks.set(key, lock)
			}
			return lock.runExclusive(operation)
		},
	}
})
