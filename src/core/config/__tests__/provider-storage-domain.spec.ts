import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { providerIdentifiers } from "@roo-code/types"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { ContextProxy } from "../ContextProxy"
import * as revisionStorage from "../providerSettingsLock"
import * as jsonWriter from "../../../utils/safeWriteJson"
import { getProviderRevisionPath, readProviderRevision } from "../providerSettingsLock"
import { ACTIVE_PROVIDER_SECRET_KEY, getActiveProviderSecretKey } from "../activeProviderSettings"

vi.mock("node:fs/promises", { spy: true })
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
		const freshA = new ContextProxy(a.context)
		await freshA.initialize()
		expect(freshA.getSecret("openAiApiKey")).toBe("local-key")
		const freshB = new ContextProxy(b.context)
		await freshB.initialize()
		expect(freshB.getSecret("openAiApiKey")).toBe("remote-key")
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
		return { context, proxy: new ContextProxy(context) }
	}
	try {
		identity.mockReturnValue("client-a")
		const a = client()
		await a.proxy.initialize()
		await a.proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "client-a-key" })
		identity.mockReturnValue("client-b")
		const b = client()
		await b.proxy.initialize()
		await b.proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "client-b-key" })
		identity.mockReturnValue("client-a")
		const freshA = new ContextProxy(a.context)
		await freshA.initialize()
		expect(freshA.getSecret("openAiApiKey")).toBe("client-a-key")
		identity.mockReturnValue("client-b")
		const freshB = new ContextProxy(b.context)
		await freshB.initialize()
		expect(freshB.getSecret("openAiApiKey")).toBe("client-b-key")
	} finally {
		identity.mockRestore()
		await fs.rm(root, { recursive: true, force: true })
	}
})

it.each(["saved", "missing", "damaged"] as const)("resets the real storage domain with %s metadata", async (kind) => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-reset-"))
	const secrets = new Map<string, string>([
		["unrelated-secret", "keep"],
		[ACTIVE_PROVIDER_SECRET_KEY, "old-global-key"],
	])
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	vi.mocked(context.secrets.delete).mockImplementation(async (key) => {
		secrets.delete(key)
	})
	try {
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		let key: string | null = null
		if (kind !== "missing") {
			await proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "old-key" })
			const metadata: unknown = JSON.parse(await fs.readFile(getProviderRevisionPath(context), "utf8"))
			if (
				typeof metadata !== "object" ||
				metadata === null ||
				!("namespace" in metadata) ||
				typeof metadata.namespace !== "string"
			)
				throw new Error("Missing namespace fixture")
			key = getActiveProviderSecretKey(metadata.namespace)
			if (kind === "damaged") await fs.writeFile(getProviderRevisionPath(context), "damaged-json")
		}
		await proxy.resetAllState()
		if (key !== null) {
			expect(context.secrets.delete).toHaveBeenCalledWith(key)
			expect(secrets.has(key)).toBe(false)
		} else expect(getActiveProviderSecretKey(undefined)).toBeNull()
		expect(context.secrets.delete).not.toHaveBeenCalledWith("unrelated-secret")
		expect(secrets.get("unrelated-secret")).toBe("keep")
		expect(secrets.has(ACTIVE_PROVIDER_SECRET_KEY)).toBe(false)
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		expect(fresh.getProviderSettings().openAiApiKey).toBeUndefined()
		expect(fresh.getProviderSettings().apiProvider).toBeUndefined()
		expect(fresh.isProviderSettingsAvailable).toBe(true)
		await fresh.setValue("modelTemperature", 0)
		expect(fresh.getProviderSettings().openAiApiKey).toBeUndefined()
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("keeps activation available but rejects partial saves with damaged revision metadata", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-damaged-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	try {
		await fs.writeFile(getProviderRevisionPath(context), "damaged-json")
		const proxy = new ContextProxy(context)
		await expect(proxy.initialize()).resolves.toBeUndefined()
		expect(proxy.isProviderSettingsAvailable).toBe(false)
		vi.mocked(context.secrets.store).mockClear()
		await expect(proxy.setValue("modelTemperature", 0)).rejects.toThrow("could not be loaded")
		expect(context.secrets.store).not.toHaveBeenCalled()
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it.each(["delete-retry", "read-reset", "read-replacement"] as const)(
	"retains the credential domain through %s",
	async (kind) => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-retry-"))
		const secrets = new Map<string, string>()
		const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
		vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
		vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
			secrets.set(key, value)
		})
		vi.mocked(context.secrets.delete).mockImplementation(async (key) => {
			secrets.delete(key)
		})
		try {
			let proxy = new ContextProxy(context)
			await proxy.initialize()
			await proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "old-key" })
			const key = [...secrets.keys()].find((name) => name.startsWith("zoo_active_provider_"))
			if (!key) throw new Error("Missing saved domain")
			if (kind === "delete-retry") {
				vi.mocked(context.secrets.delete).mockRejectedValueOnce(new Error("locked"))
				await expect(proxy.resetAllState()).rejects.toThrow()
				if (proxy.isProviderSettingsAvailable) expect(proxy.getProviderSettings().openAiApiKey).toBeUndefined()
				else await expect(proxy.setValue("modelTemperature", 0)).rejects.toThrow("could not be loaded")
			} else {
				proxy = new ContextProxy(context)
				const read = vi
					.spyOn(fs, "readFile")
					.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }))
				try {
					await proxy.initialize()
				} finally {
					read.mockRestore()
				}
				expect(proxy.isProviderSettingsAvailable).toBe(false)
			}
			if (kind === "read-replacement") {
				const replacement = { apiProvider: providerIdentifiers.openai, openAiApiKey: "new-key" }
				const [result] = await Promise.allSettled([proxy.setProviderSettings(replacement)])
				if (result.status === "rejected") {
					expect(result.reason).toBeInstanceOf(Error)
					expect(secrets.get(key)).toContain("old-key")
					await proxy.initialize()
					await proxy.setProviderSettings(replacement)
				}
				expect([...secrets.keys()].filter((name) => name.startsWith("zoo_active_provider_"))).toEqual([key])
				expect(secrets.get(key)).toContain("new-key")
			} else {
				await proxy.resetAllState()
				for (const [storedKey, raw] of secrets)
					if (storedKey.startsWith("zoo_active_provider_")) expect(raw).not.toContain("old-key")
				const fresh = new ContextProxy(context)
				await fresh.initialize()
				expect(fresh.getProviderSettings().openAiApiKey).toBeUndefined()
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	},
)

it("does not replace a valid unknown domain when metadata I/O remains unavailable", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-busy-"))
	const secrets = new Map<string, string>()
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	vi.mocked(context.secrets.delete).mockImplementation(async (key) => {
		secrets.delete(key)
	})
	try {
		const original = new ContextProxy(context)
		await original.initialize()
		await original.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "old-key" })
		const file = getProviderRevisionPath(context)
		const before = await fs.readFile(file, "utf8")
		const keys = [...secrets.keys()]
		const fresh = new ContextProxy(context)
		const read = vi.spyOn(fs, "readFile").mockRejectedValue(Object.assign(new Error("busy"), { code: "EBUSY" }))
		try {
			await fresh.initialize()
			vi.mocked(context.secrets.store).mockClear()
			vi.mocked(context.secrets.delete).mockClear()
			await expect(fresh.resetAllState()).rejects.toThrow("revision could not be read")
			expect(context.secrets.store).not.toHaveBeenCalled()
			expect(context.secrets.delete).not.toHaveBeenCalled()
		} finally {
			read.mockRestore()
		}
		expect(await fs.readFile(file, "utf8")).toBe(before)
		expect([...secrets.keys()]).toEqual(keys)
		await fresh.resetAllState()
		expect([...secrets.values()].some((raw) => raw.includes("old-key"))).toBe(false)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it.each(["store", "reserve", "unreadable-reset"] as const)(
	"preserves the active snapshot after a %s failure",
	async (failure) => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-domain-write-failure-"))
		const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
		const secrets = new Map<string, string>()
		vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
		vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
			secrets.set(key, value)
		})
		const writer = vi.spyOn(jsonWriter, "safeWriteJson")
		let restoreRead: (() => void) | undefined
		try {
			const proxy = new ContextProxy(context)
			await proxy.initialize()
			await proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "old-key" })
			const before = await readProviderRevision(context)
			const oldSecrets = [...secrets.entries()]
			vi.mocked(context.secrets.store).mockClear()
			if (failure === "store") vi.mocked(context.secrets.store).mockRejectedValueOnce(new Error("failed store"))
			else if (failure === "reserve") writer.mockRejectedValueOnce(new Error("failed reservation"))
			else {
				const read = vi
					.spyOn(revisionStorage, "readProviderRevision")
					.mockRejectedValue(new revisionStorage.ProviderRevisionReadError("unreadable"))
				restoreRead = () => read.mockRestore()
				writer.mockClear()
			}
			if (failure === "unreadable-reset") {
				await expect(proxy.resetAllState()).rejects.toMatchObject({
					name: "ProviderRevisionReadError",
					reason: "unreadable",
				})
				expect(context.secrets.store).not.toHaveBeenCalled()
				expect(writer).not.toHaveBeenCalled()
				expect(proxy["activeProviderNamespace"]).toBe(before?.namespace)
				restoreRead?.()
			} else
				await expect(
					proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "new-key" }),
				).rejects.toThrow("failed")
			expect(proxy.getSecret("openAiApiKey")).toBe("old-key")
			expect([...secrets.entries()]).toEqual(oldSecrets)
			const after = await readProviderRevision(context)
			if (failure !== "store") {
				expect(context.secrets.store).not.toHaveBeenCalled()
				expect(after).toEqual(before)
			} else {
				expect(after?.namespace).toBe(before?.namespace)
				expect(after?.revision).not.toBe(before?.revision)
			}
		} finally {
			restoreRead?.()
			writer.mockRestore()
			await fs.rm(root, { recursive: true, force: true })
		}
	},
)
