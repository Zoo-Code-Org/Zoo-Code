import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { providerIdentifiers } from "@roo-code/types"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { ContextProxy, ProviderSettingsConflictError } from "../ContextProxy"
import { ACTIVE_PROVIDER_SECRET_KEY, getActiveProviderSecretKey } from "../activeProviderSettings"

import { getProviderRevisionPath } from "../providerSettingsLock"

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
	await first.setProviderSettings(original, "original")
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
	const writing = first.setProviderSettings(replacement, "replacement")
	let competing: Promise<unknown> | undefined
	try {
		await Promise.race([reached, writing])
		expect((await fs.stat(path.join(root, "zoo-active-provider.lock"))).isDirectory()).toBe(true)
		let settled = false
		competing = second.setProviderSettings(original, "competing").then(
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
		await a.proxy.setProviderSettings(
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
		await writer.setProviderSettings({ apiProvider: providerIdentifiers.mimo, mimoApiKey: "recovery-A" }, "source")
		const key = getActiveProviderSecretKey(writer["activeProviderNamespace"])
		if (key === null) throw new Error("Expected a scoped active key")
		const oldRecord = secrets.get(key)
		if (stale) {
			await writer.setProviderSettings({ apiProvider: providerIdentifiers.mimo, mimoApiKey: "current-C" }, "new")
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
