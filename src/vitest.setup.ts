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

// Focused record tests use a stable key. Real-file integration and E2E use the real domain key.
vi.mock("./core/config/activeProviderSettings", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./core/config/activeProviderSettings")>()
	return { ...actual, getActiveProviderSecretKey: () => actual.ACTIVE_PROVIDER_SECRET_KEY }
})
const providerRevisions = vi.hoisted(() => new Map<string, { version: 1; revision: string; namespace?: string }>())
beforeEach(() => providerRevisions.clear())

// Unit tests use an in-process storage lock. The lock integration suite and VS Code E2E use the real file lock.
vi.mock("./core/config/providerSettingsLock", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./core/config/providerSettingsLock")>()
	const { Mutex } = await import("async-mutex")
	const locks = new Map<string, InstanceType<typeof Mutex>>()
	const runLocked = <T>(context: import("vscode").ExtensionContext, operation: () => Promise<T>, scope: string) => {
		const key = (context.globalStorageUri?.fsPath ?? context.globalStoragePath) + scope
		let lock = locks.get(key)
		if (!lock) {
			lock = new Mutex()
			locks.set(key, lock)
		}
		return lock.runExclusive(operation)
	}
	const revisions = providerRevisions
	return {
		ProviderRevisionReadError: actual.ProviderRevisionReadError,
		readProviderRevision: async (context: import("vscode").ExtensionContext) =>
			revisions.get(context.globalStorageUri?.fsPath ?? context.globalStoragePath),
		reserveProviderRevision: async (
			context: import("vscode").ExtensionContext,
			revision: string,
			namespace: string,
		) => {
			revisions.set(context.globalStorageUri?.fsPath ?? context.globalStoragePath, {
				version: 1,
				revision,
				namespace,
			})
		},
		withProviderSettingsLock: <T>(context: import("vscode").ExtensionContext, operation: () => Promise<T>) =>
			runLocked(context, operation, "active"),
		withProviderOperationLock: <T>(context: import("vscode").ExtensionContext, operation: () => Promise<T>) =>
			runLocked(context, operation, "support"),
	}
})
