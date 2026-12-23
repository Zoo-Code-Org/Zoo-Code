import { replaceProviderSettings } from "../../../test-utils/providerSettings"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { providerIdentifiers } from "@roo-code/types"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import {
	ContextProxy,
	ProviderSettingsConflictError,
	ProviderSettingsUnavailableError,
	isProviderSettingsAccessError,
} from "../ContextProxy"
import { ProviderSettingsManager } from "../ProviderSettingsManager"
import { LOCK_STALE_MS } from "../../../utils/fileLock"
import {
	ACTIVE_PROVIDER_SECRET_KEY,
	LEGACY_PROVIDER_PROFILES_SECRET_KEY,
	getActiveProviderSecretKey,
} from "../activeProviderSettings"

import { ProviderRevisionReadError, getProviderRevisionPath, withProviderSettingsLock } from "../providerSettingsLock"
import { getErrorCode } from "../../../utils/errorCode"

vi.unmock("../activeProviderSettings")
vi.unmock("../providerSettingsLock")
vi.mock("vscode", () => ({
	env: {
		get machineId() {
			return "test-client"
		},
	},
	ExtensionMode: { Development: 1, Production: 2, Test: 3 },
}))

it.each([
	[new ProviderSettingsConflictError(), true],
	[new ProviderSettingsUnavailableError(), true],
	[new ProviderRevisionReadError("unreadable"), true],
	[new Error("private details"), false],
	[{ name: "ProviderSettingsConflictError", message: "private details" }, false],
	[undefined, false],
] as const)("only exposes typed provider access errors: %s", (error, expected) => {
	expect(isProviderSettingsAccessError(error)).toBe(expected)
})

async function sharedRevisionStore() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-owner-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	const secrets = new Map<string, string>()
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	const first = new ContextProxy(context)
	await first.initialize()
	await first.withProviderSettingsMutation((commit) =>
		commit({ apiProvider: providerIdentifiers.openai, openAiApiKey: "original-key" }),
	)
	const second = new ContextProxy(context)
	await second.initialize()
	return { root, context, secrets, first, second }
}

it("preflights stale windows without writes and accepts a reloaded window", async () => {
	const { root, context, first, second } = await sharedRevisionStore()
	try {
		await first.setValue("apiModelId", "peer-model")
		const store = vi.mocked(context.secrets.store)
		store.mockClear()
		await expect(second.checkProviderSettingsFreshness()).rejects.toBeInstanceOf(ProviderSettingsConflictError)
		const reloaded = new ContextProxy(context)
		await reloaded.initialize()
		await expect(reloaded.checkProviderSettingsFreshness()).resolves.toBeUndefined()
		expect(store).not.toHaveBeenCalled()
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("holds the real mutation lock while the callback outlives normal lock retries", async () => {
	const { root, context, first, second } = await sharedRevisionStore()
	let release = () => {}
	let entered = () => {}
	const blocked = new Promise<void>((resolve) => {
		release = resolve
	})
	const started = new Promise<void>((resolve) => {
		entered = resolve
	})
	const writing = first.withProviderSettingsMutation(async (commit) => {
		entered()
		await blocked
		await commit({ apiProvider: providerIdentifiers.openai, openAiApiKey: "new-key" })
	})
	try {
		await started
		const competing = vi.fn(async () => undefined)
		const error = await second.withProviderSettingsMutation(competing).catch((reason: unknown) => reason)
		expect(getErrorCode(error)).toBe("ELOCKED")
		expect(competing).not.toHaveBeenCalled()
		expect(second.getProviderSettings().openAiApiKey).toBe("original-key")
		release()
		await writing
		const reloaded = new ContextProxy(context)
		await reloaded.initialize()
		await expect(reloaded.withProviderSettingsMutation(competing)).resolves.toBeUndefined()
		expect(competing).toHaveBeenCalledOnce()
	} finally {
		release()
		await writing
		await fs.rm(root, { recursive: true, force: true })
	}
}, 15_000)

it.each(["peer-write", "lock-timeout"] as const)(
	"retains supporting data without overwriting active state after %s",
	async (kind) => {
		const { root, context, secrets, first, second } = await sharedRevisionStore()
		const manager = new ProviderSettingsManager(context)
		let release = () => {}
		let entered = () => {}
		const blocked = new Promise<void>((resolve) => {
			release = resolve
		})
		const started = new Promise<void>((resolve) => {
			entered = resolve
		})
		const writing = first
			.withProviderSettingsMutation(async (commit) => {
				await manager.saveConfig("supporting", {
					apiProvider: providerIdentifiers.openai,
					openAiApiKey: "supporting-key",
				})
				entered()
				await blocked
				await commit({ apiProvider: providerIdentifiers.openai, openAiApiKey: "supporting-key" }, "supporting")
			})
			.catch((error: unknown) => error)
		let holder: Promise<void> | undefined
		let unlock = () => {}
		try {
			await started
			if (kind === "peer-write") await second.setValue("apiModelId", "peer-model")
			else {
				const held = new Promise<void>((resolve) => {
					unlock = resolve
				})
				let locked = () => {}
				const acquired = new Promise<void>((resolve) => {
					locked = resolve
				})
				holder = withProviderSettingsLock(context, async () => {
					locked()
					await held
				})
				await acquired
			}
			release()
			const error = await writing
			if (kind === "peer-write") expect(error).toBeInstanceOf(ProviderSettingsConflictError)
			else expect(getErrorCode(error)).toBe("ELOCKED")
			expect(secrets.get(LEGACY_PROVIDER_PROFILES_SECRET_KEY)).toContain("supporting-key")
			unlock()
			await holder
			const reloaded = new ContextProxy(context)
			await reloaded.initialize()
			expect(reloaded.getProviderSettings().openAiApiKey).toBe("original-key")
			if (kind === "peer-write") expect(reloaded.getProviderSettings().apiModelId).toBe("peer-model")
		} finally {
			release()
			unlock()
			await Promise.allSettled([writing, holder])
			await fs.rm(root, { recursive: true, force: true })
		}
	},
	15_000,
)

it("makes named cleanup wait for a pending supporting store", async () => {
	const { root, context, secrets, first } = await sharedRevisionStore()
	const manager = new ProviderSettingsManager(context)
	const peerManager = new ProviderSettingsManager(context)
	await peerManager.listConfig()
	const events: string[] = []
	let release = () => {}
	let entered = () => {}
	const blocked = new Promise<void>((resolve) => {
		release = resolve
	})
	const started = new Promise<void>((resolve) => {
		entered = resolve
	})
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		if (key === LEGACY_PROVIDER_PROFILES_SECRET_KEY) {
			entered()
			await blocked
			events.push("write")
		}
		secrets.set(key, value)
	})
	vi.mocked(context.secrets.delete).mockImplementation(async (key) => {
		if (key === LEGACY_PROVIDER_PROFILES_SECRET_KEY) events.push("delete")
		secrets.delete(key)
	})
	const writing = first.withProviderSettingsMutation(async () => {
		await manager.saveConfig("pending", { apiProvider: providerIdentifiers.openai })
	})
	let clearing: Promise<void> | undefined
	try {
		await started
		clearing = peerManager.resetAllConfigs()
		// Let a removed operation fence reach the delete before releasing the store.
		await new Promise((resolve) => setTimeout(resolve, 100))
		expect(events).toEqual([])
		release()
		await Promise.all([writing, clearing])
		expect(events).toEqual(["write", "delete"])
	} finally {
		release()
		await Promise.allSettled([writing, clearing])
		await fs.rm(root, { recursive: true, force: true })
	}
})

it.each(["active", "supporting", "named"] as const)(
	"waits beyond ordinary retries for a crashed %s reset lock",
	async (kind) => {
		const { root, context, first } = await sharedRevisionStore()
		const manager = new ProviderSettingsManager(context)
		await manager.saveConfig("saved", { apiProvider: providerIdentifiers.openai, openAiApiKey: "saved-key" })
		const lock = path.join(root, kind === "active" ? "zoo-active-provider.lock" : "zoo-provider-operations.lock")
		try {
			await fs.mkdir(lock)
			const stamp = new Date(Date.now() - LOCK_STALE_MS + 4_000)
			await fs.utimes(lock, stamp, stamp)
			if (kind === "named") {
				await manager.resetAllConfigs()
				expect(context.secrets.delete).toHaveBeenCalledWith(LEGACY_PROVIDER_PROFILES_SECRET_KEY)
			} else {
				await first.resetAllState()
				expect(first.getProviderSettings()).toEqual({})
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	},
	15_000,
)

it("blocks ordinary saves when a reserved active record and saved profiles are absent", async () => {
	const { root, context, secrets, first } = await sharedRevisionStore()
	try {
		const key = getActiveProviderSecretKey(first["activeProviderNamespace"])
		if (key === null) throw new Error("Expected an active namespace")
		secrets.delete(key)
		const store = vi.mocked(context.secrets.store)
		store.mockClear()
		const reloaded = new ContextProxy(context)
		await reloaded.initialize()
		expect(reloaded.getProviderSettings()).toEqual({})
		await expect(reloaded.setValue("openAiApiKey", "replacement")).rejects.toBeInstanceOf(
			ProviderSettingsUnavailableError,
		)
		expect(store).not.toHaveBeenCalled()
		expect(secrets.has(key)).toBe(false)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("holds the real file lock across the active-record read, store, and stale-writer check", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-cas-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	const secrets = new Map<string, string>()
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	const store = vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	const original = {
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://original.example/v1",
		openAiApiKey: "original-key",
	}
	const replacement = {
		...original,
		openAiBaseUrl: "https://replacement.example/v1",
		openAiApiKey: "replacement-key",
	}
	const first = new ContextProxy(context)
	await first.initialize()
	await replaceProviderSettings(first, original, "original")
	const second = new ContextProxy(context)
	await second.initialize()
	let release = () => {}
	let entered = () => {}
	const pending = new Promise<void>((resolve) => {
		release = resolve
	})
	const reached = new Promise<void>((resolve) => {
		entered = resolve
	})
	store.mockImplementation(async (key, value) => {
		if (key.startsWith(ACTIVE_PROVIDER_SECRET_KEY)) {
			entered()
			await pending
		}
		secrets.set(key, value)
	})
	const writing = replaceProviderSettings(first, replacement, "replacement")
	let competing: Promise<unknown> | undefined
	try {
		await Promise.race([reached, writing])
		expect((await fs.stat(path.join(root, "zoo-active-provider.lock"))).isDirectory()).toBe(true)
		let settled = false
		competing = replaceProviderSettings(second, original, "competing").then(
			() => {
				settled = true
				return undefined
			},
			(error: unknown) => {
				settled = true
				return error
			},
		)
		// Let the competing call reach the lock while the first store is blocked.
		await new Promise<void>((resolve) => setTimeout(resolve, 25))
		expect(settled).toBe(false)
		release()
		await writing
		expect(await competing).toBeInstanceOf(ProviderSettingsConflictError)
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		expect(fresh.getProviderSettings()).toMatchObject(replacement)
		expect(fresh.getGlobalState("currentApiConfigName")).toBe("replacement")
		expect(store.mock.calls.filter(([key]) => key.startsWith(ACTIVE_PROVIDER_SECRET_KEY))).toHaveLength(2)
	} finally {
		release()
		await Promise.allSettled([writing, competing])
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("rejects a stale lock holder before SecretStorage change events arrive and accepts it after reload", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-lag-"))
	const backing = new Map<string, string>()
	function window() {
		const visible = new Map(backing)
		const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
		vi.mocked(context.secrets.get).mockImplementation(async (key) => visible.get(key))
		vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
			backing.set(key, value)
			visible.set(key, value)
		})
		return { context, proxy: new ContextProxy(context), visible }
	}
	try {
		const a = window()
		await a.proxy.initialize()
		await replaceProviderSettings(
			a.proxy,
			{ apiProvider: providerIdentifiers.openai, openAiApiKey: "fabricated-original" },
			"original",
		)
		const b = window()
		await b.proxy.initialize()
		const activeKey = getActiveProviderSecretKey(b.proxy["activeProviderNamespace"])
		if (activeKey === null) throw new Error("Expected a scoped active key")
		const before = b.visible.get(activeKey)
		await a.proxy.storeSecret("openAiApiKey", "fabricated-rotated")
		expect(await b.context.secrets.get(activeKey)).toBe(before)
		const namedWrite = vi.fn(async () => {})
		await expect(b.proxy.withProviderSettingsMutation(namedWrite)).rejects.toBeInstanceOf(
			ProviderSettingsConflictError,
		)
		expect(namedWrite).not.toHaveBeenCalled()
		await b.proxy.initialize()
		expect(b.proxy.getSecret("openAiApiKey")).toBeUndefined()
		await expect(b.proxy.updateGlobalState("modelTemperature", 0)).rejects.toThrow("could not be loaded")
		for (const [key, value] of backing) b.visible.set(key, value)
		await b.proxy.initialize()
		await expect(b.proxy.updateGlobalState("modelTemperature", 0)).resolves.toBeUndefined()
		expect(b.proxy.getSecret("openAiApiKey")).toBe("fabricated-rotated")
		const token = await fs.readFile(getProviderRevisionPath(b.context), "utf8")
		expect(token).not.toContain("fabricated")
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it.each([false, true])("checks authoritative revision before MiMo cleanup with stale cache=%s", async (stale) => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-recovery-revision-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	const state = new Map<string, unknown>()
	const secrets = new Map<string, string>([["mimoApiKey", "backup-B"]])
	vi.mocked(context.globalState.get).mockImplementation((key) => state.get(key))
	vi.mocked(context.globalState.update).mockImplementation(async (key, value) => {
		state.set(key, value)
	})
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	try {
		const writer = new ContextProxy(context)
		await writer.initialize()
		await replaceProviderSettings(
			writer,
			{ apiProvider: providerIdentifiers.mimo, mimoApiKey: "recovery-A" },
			"source",
		)
		const key = getActiveProviderSecretKey(writer["activeProviderNamespace"])
		if (key === null) throw new Error("Expected a scoped active key")
		const oldRecord = secrets.get(key)
		if (stale) {
			await replaceProviderSettings(
				writer,
				{ apiProvider: providerIdentifiers.mimo, mimoApiKey: "current-C" },
				"new",
			)
			vi.mocked(context.secrets.get).mockImplementation(async (requested) =>
				requested === key ? oldRecord : secrets.get(requested),
			)
		}
		state.set("mimoApiKey", "recovery-A")
		const reader = new ContextProxy(context)
		await reader.initialize()
		expect(state.get("mimoApiKey")).toBe(stale ? "recovery-A" : undefined)
		expect(secrets.get("mimoApiKey")).toBe("backup-B")
		if (stale) expect(reader.getProviderSettings().mimoApiKey).toBeUndefined()
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})
