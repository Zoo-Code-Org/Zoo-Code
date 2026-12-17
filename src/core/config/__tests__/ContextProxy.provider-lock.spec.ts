import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { providerIdentifiers } from "@roo-code/types"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { ContextProxy, ProviderSettingsConflictError } from "../ContextProxy"
import { ACTIVE_PROVIDER_SECRET_KEY, getActiveProviderSecretKey } from "../activeProviderSettings"

import { getProviderRevisionPath } from "../providerSettingsLock"
import * as jsonWriter from "../../../utils/safeWriteJson"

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

it("fails closed on a corrupt revision and repairs it through explicit reset", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-repair-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	const secrets = new Map<string, string>()
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	try {
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		await proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "fabricated-secret" })
		await fs.writeFile(getProviderRevisionPath(context), "corrupt fabricated-secret")
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		expect(fresh.getSecret("openAiApiKey")).toBeUndefined()
		await expect(fresh.setProviderSettings({ apiProvider: providerIdentifiers.openai })).rejects.toThrow(
			"revision could not be read",
		)
		await expect(fresh.resetAllState()).resolves.toBeUndefined()
		expect(fresh.getSecret("openAiApiKey")).toBeUndefined()
		await expect(fresh.setProviderSettings({ apiProvider: providerIdentifiers.openai })).resolves.toBeUndefined()
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("does not store a reset record when reserving its revision fails", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-reservation-failure-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	vi.mocked(context.secrets.get).mockResolvedValue(undefined)
	let reservation: ReturnType<typeof vi.spyOn> | undefined
	try {
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		reservation = vi.spyOn(jsonWriter, "safeWriteJson").mockRejectedValueOnce(new Error("revision write failed"))
		await expect(proxy.resetAllState()).rejects.toThrow()
		expect(context.secrets.store).not.toHaveBeenCalled()
		expect(reservation).toHaveBeenCalledWith(
			getProviderRevisionPath(context),
			expect.objectContaining({ version: 1 }),
		)
	} finally {
		reservation?.mockRestore()
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("keeps separate host roots independent when the client SecretStorage is shared", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-hosts-"))
	const secrets = new Map<string, string>()
	function host(name: string) {
		const context = makeExtensionContext({ globalStorageUri: makeUri(path.join(root, name)) })
		vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
		vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
			secrets.set(key, value)
		})
		return { context, proxy: new ContextProxy(context) }
	}
	try {
		const a = host("local")
		const b = host("remote")
		await a.proxy.initialize()
		await a.proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "local-key" })
		await b.proxy.initialize()
		await b.proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "remote-key" })
		await a.proxy.initialize()
		expect(a.proxy.getSecret("openAiApiKey")).toBe("local-key")
		await b.proxy.initialize()
		expect(b.proxy.getSecret("openAiApiKey")).toBe("remote-key")
		await b.proxy.resetAllState()
		await a.proxy.initialize()
		expect(a.proxy.getSecret("openAiApiKey")).toBe("local-key")
		expect(b.proxy.getSecret("openAiApiKey")).toBeUndefined()
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("keeps clients on one host root independent when their SecretStorage differs", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-clients-"))
	const vscode = await import("vscode")
	const identity = vi.spyOn(vscode.env, "machineId", "get")
	function client() {
		const secrets = new Map<string, string>()
		const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
		vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
		vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
			secrets.set(key, value)
		})
		return new ContextProxy(context)
	}
	try {
		identity.mockReturnValue("client-a")
		const a = client()
		await a.initialize()
		await a.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "client-a-key" })
		identity.mockReturnValue("client-b")
		const b = client()
		await b.initialize()
		await b.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "client-b-key" })
		identity.mockReturnValue("client-a")
		await a.initialize()
		expect(a.getSecret("openAiApiKey")).toBe("client-a-key")
		identity.mockReturnValue("client-b")
		await b.initialize()
		expect(b.getSecret("openAiApiKey")).toBe("client-b-key")
	} finally {
		identity.mockRestore()
		await fs.rm(root, { recursive: true, force: true })
	}
})
