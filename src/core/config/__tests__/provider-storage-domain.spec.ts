import { replaceProviderSettings } from "../../../test-utils/providerSettings"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { providerIdentifiers } from "@roo-code/types"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { flushMacrotasks } from "../../../test-utils/timers"
import { ContextProxy, ProviderSettingsUnavailableError } from "../ContextProxy"
import * as revisionStorage from "../providerSettingsLock"
import * as jsonWriter from "../../../utils/safeWriteJson"
import {
	getProviderNamespacePath,
	getProviderRevisionPath,
	readProviderRevision,
	reserveProviderRevision,
} from "../providerSettingsLock"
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

it.each(["missing-revision", "changed-client"] as const)(
	"does not silently activate legacy credentials after %s",
	async (failure) => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-domain-loss-"))
		const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
		const secrets = new Map<string, string>()
		vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
		vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
			secrets.set(key, value)
		})
		const vscode = await import("vscode")
		const identity = vi.spyOn(vscode.env, "machineId", "get")
		try {
			const original = new ContextProxy(context)
			await original.initialize()
			await replaceProviderSettings(
				original,
				{ apiProvider: providerIdentifiers.openai, openAiApiKey: "latest-active-key" },
				"active",
			)
			secrets.set(
				"roo_cline_config_api_config",
				JSON.stringify({
					currentApiConfigName: "saved",
					apiConfigs: { saved: { apiProvider: providerIdentifiers.openai, openAiApiKey: "older-saved-key" } },
				}),
			)
			if (failure === "missing-revision") await fs.unlink(getProviderRevisionPath(context))
			else identity.mockReturnValue("changed-client")
			const before = new Map(secrets)
			const operation = vi.fn(async () => {})
			await expect(original.withProviderSettingsMutation(operation)).rejects.toThrow()
			expect(operation).not.toHaveBeenCalled()
			await expect(original.setValue("modelTemperature", 0)).rejects.toThrow()
			const fresh = new ContextProxy(context)
			await fresh.initialize()
			expect(fresh.getSecret("openAiApiKey")).toBeUndefined()
			expect(fresh.isProviderSettingsAvailable).toBe(false)
			await expect(fresh.setValue("modelTemperature", 0)).rejects.toThrow()
			expect(secrets).toEqual(before)
		} finally {
			identity.mockRestore()
			await fs.rm(root, { recursive: true, force: true })
		}
	},
)

async function domainFixture() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-binding-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	const secrets = new Map<string, string>()
	const state = new Map<string, unknown>()
	vi.mocked(context.globalState.get).mockImplementation((key) => state.get(key))
	vi.mocked(context.globalState.update).mockImplementation(async (key, value) => {
		state.set(key, value)
	})
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	vi.mocked(context.secrets.delete).mockImplementation(async (key) => {
		secrets.delete(key)
	})
	return { root, context, secrets, state, proxy: new ContextProxy(context) }
}

it.each([
	{ operation: "selection", damage: "missing" },
	{ operation: "reset", damage: "missing" },
	{ operation: "reset", damage: "invalid" },
] as const)(
	"uses the retained namespace for explicit $operation after $damage revision metadata",
	async ({ operation, damage }) => {
		const { root, context, secrets, proxy } = await domainFixture()
		try {
			await proxy.initialize()
			await replaceProviderSettings(
				proxy,
				{ apiProvider: providerIdentifiers.openai, openAiApiKey: "old-key" },
				"old",
			)
			const before = await readProviderRevision(context)
			if (!before?.namespace) throw new Error("Missing saved namespace")
			const key = getActiveProviderSecretKey(before.namespace)
			if (!key) throw new Error("Missing scoped key")
			if (damage === "missing") await fs.unlink(getProviderRevisionPath(context))
			else await fs.writeFile(getProviderRevisionPath(context), "broken-json")
			const fresh = new ContextProxy(context)
			await fresh.initialize()
			expect(fresh.isProviderSettingsAvailable).toBe(false)
			if (operation === "selection")
				await replaceProviderSettings(
					fresh,
					{ apiProvider: providerIdentifiers.openai, openAiApiKey: "selected-key" },
					"selected",
				)
			else await fresh.resetAllState()
			expect((await readProviderRevision(context))?.namespace).toBe(before.namespace)
			expect(secrets.get(key)).not.toEqual(expect.stringContaining("old-key"))
			const restarted = new ContextProxy(context)
			await restarted.initialize()
			expect(restarted.getSecret("openAiApiKey")).toBe(operation === "selection" ? "selected-key" : undefined)
			expect(restarted.isProviderSettingsAvailable).toBe(true)
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	},
)

it("does not clear MiMo plaintext recovery when its revision is missing", async () => {
	const { root, context, state, proxy } = await domainFixture()
	try {
		await proxy.initialize()
		await replaceProviderSettings(
			proxy,
			{ apiProvider: providerIdentifiers.mimo, mimoApiKey: "recovery-key" },
			"mimo-profile",
		)
		state.set("mimoApiKey", "recovery-key")
		await fs.unlink(getProviderRevisionPath(context))
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		expect(state.get("mimoApiKey")).toBe("recovery-key")
		expect(fresh.isProviderSettingsAvailable).toBe(false)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("restores a missing binding from the reservation before the next active write", async () => {
	const { root, context, proxy } = await domainFixture()
	try {
		await proxy.initialize()
		await replaceProviderSettings(proxy, { apiProvider: providerIdentifiers.openai, openAiApiKey: "saved-key" })
		const before = await readProviderRevision(context)
		await fs.unlink(getProviderNamespacePath(context))
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		expect(fresh.getSecret("openAiApiKey")).toBe("saved-key")
		await fresh.setValue("modelTemperature", 0)
		expect((await readProviderRevision(context))?.namespace).toBe(before?.namespace)
		expect(await fs.readFile(getProviderNamespacePath(context), "utf8")).toContain(before?.namespace)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it.each(["invalid", "invalid-schema", "duplicate", "unreadable"] as const)(
	"does not reset through %s namespace bindings",
	async (failure) => {
		const { root, context, secrets, state, proxy } = await domainFixture()
		let restoreRead = () => {}
		try {
			await proxy.initialize()
			await replaceProviderSettings(proxy, { apiProvider: providerIdentifiers.openai, openAiApiKey: "saved-key" })
			secrets.set(
				"roo_cline_config_api_config",
				JSON.stringify({
					currentApiConfigName: "saved",
					apiConfigs: { saved: { apiProvider: providerIdentifiers.openai, openAiApiKey: "saved-copy-key" } },
				}),
			)
			state.set("timeFormat", "12h")
			if (failure !== "unreadable") {
				const namespace = "11111111-1111-4111-8111-111111111111"
				const raw =
					failure === "invalid"
						? "broken-json"
						: JSON.stringify(
								failure === "invalid-schema"
									? { version: 2 }
									: {
											version: 1,
											namespaces: { ["a".repeat(32)]: namespace, ["b".repeat(32)]: namespace },
										},
							)
				await fs.writeFile(getProviderNamespacePath(context), raw)
			} else {
				const read = vi
					.spyOn(fs, "readFile")
					.mockRejectedValue(Object.assign(new Error("busy"), { code: "EBUSY" }))
				restoreRead = () => read.mockRestore()
			}
			const before = new Map(secrets)
			const beforeState = new Map(state)
			const fresh = new ContextProxy(context)
			await fresh.initialize()
			await expect(
				replaceProviderSettings(fresh, { apiProvider: providerIdentifiers.openai, openAiApiKey: "new-key" }),
			).rejects.toMatchObject({ source: "namespace" })
			await expect(
				reserveProviderRevision(
					context,
					"22222222-2222-4222-8222-222222222222",
					"33333333-3333-4333-8333-333333333333",
				),
			).rejects.toMatchObject({ source: "namespace" })
			await expect(fresh.resetAllState()).rejects.toMatchObject({
				name: "ProviderRevisionReadError",
				source: "namespace",
			})
			expect(secrets).toEqual(before)
			expect(state).toEqual(beforeState)
		} finally {
			restoreRead()
			await fs.rm(root, { recursive: true, force: true })
		}
	},
)

it("keeps a single immutable binding when first reservations race", async () => {
	const { root, context } = await domainFixture()
	const attempts = [
		{ revision: "11111111-1111-4111-8111-111111111111", namespace: "22222222-2222-4222-8222-222222222222" },
		{ revision: "33333333-3333-4333-8333-333333333333", namespace: "44444444-4444-4444-8444-444444444444" },
	]
	try {
		const results = await Promise.allSettled(
			attempts.map(({ revision, namespace }) => reserveProviderRevision(context, revision, namespace)),
		)
		expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1)
		const winner = results.findIndex(({ status }) => status === "fulfilled")
		expect(await readProviderRevision(context)).toEqual({ version: 1, ...attempts[winner] })
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("rejects a namespace already bound to another client before changing metadata", async () => {
	const { root, context } = await domainFixture()
	const vscode = await import("vscode")
	const identity = vi.spyOn(vscode.env, "machineId", "get")
	const revision = "11111111-1111-4111-8111-111111111111"
	const namespace = "22222222-2222-4222-8222-222222222222"
	try {
		identity.mockReturnValue("client-a")
		await reserveProviderRevision(context, revision, namespace)
		const before = await fs.readFile(getProviderNamespacePath(context), "utf8")
		identity.mockReturnValue("client-b")
		await expect(reserveProviderRevision(context, revision, namespace)).rejects.toMatchObject({
			source: "namespace",
		})
		expect(await fs.readFile(getProviderNamespacePath(context), "utf8")).toBe(before)
		await expect(fs.readFile(getProviderRevisionPath(context), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
		await fs.writeFile(getProviderRevisionPath(context), JSON.stringify({ version: 1, revision, namespace }))
		await expect(readProviderRevision(context)).rejects.toMatchObject({ name: "ProviderRevisionReadError" })
	} finally {
		identity.mockRestore()
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("does not acknowledge active settings before the namespace binding", async () => {
	const { root, context, proxy } = await domainFixture()
	let release = () => {}
	let signal = () => {}
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const entered = new Promise<void>((resolve) => {
		signal = resolve
	})
	const actual = jsonWriter.safeWriteJson
	let binding: Promise<void> | undefined
	await proxy.initialize()
	const writer = vi.spyOn(jsonWriter, "safeWriteJson").mockImplementation(async (file, data, options) => {
		if (file === getProviderNamespacePath(context)) {
			binding = gate.then(() => actual(file, data, options))
			signal()
			return binding
		}
		// Acknowledge the reservation without I/O so the ordering check has no filesystem scheduling race.
		if (file === getProviderRevisionPath(context)) return
		return actual(file, data, options)
	})
	let completed = false
	const write = replaceProviderSettings(proxy, {
		apiProvider: providerIdentifiers.openai,
		openAiApiKey: "new-key",
	}).then(() => {
		completed = true
	})
	try {
		await entered
		await flushMacrotasks()
		expect(completed).toBe(false)
		expect(context.secrets.store).not.toHaveBeenCalled()
		release()
		await write
		expect(proxy.getSecret("openAiApiKey")).toBe("new-key")
		expect(await fs.readFile(getProviderNamespacePath(context), "utf8")).toContain("namespace")
	} finally {
		release()
		await Promise.allSettled([write, binding])
		writer.mockRestore()
		await fs.rm(root, { recursive: true, force: true })
	}
})

it.each(["binding", "reservation"] as const)(
	"does not reset another host after a conflicting %s identity",
	async (copy) => {
		const { root, context, secrets, proxy } = await domainFixture()
		try {
			await proxy.initialize()
			await replaceProviderSettings(proxy, { apiProvider: providerIdentifiers.openai, openAiApiKey: "local-key" })
			const local = await readProviderRevision(context)
			const remoteContext = makeExtensionContext({ globalStorageUri: makeUri(path.join(root, "remote")) })
			vi.mocked(remoteContext.secrets.get).mockImplementation(async (key) => secrets.get(key))
			vi.mocked(remoteContext.secrets.store).mockImplementation(async (key, value) => {
				secrets.set(key, value)
			})
			const remote = new ContextProxy(remoteContext)
			await remote.initialize()
			await replaceProviderSettings(remote, {
				apiProvider: providerIdentifiers.openai,
				openAiApiKey: "remote-key",
			})
			const other = await readProviderRevision(remoteContext)
			if (!local?.namespace || !other?.namespace) throw new Error("Missing host namespace")
			const file = copy === "binding" ? getProviderNamespacePath(context) : getProviderRevisionPath(context)
			const raw = await fs.readFile(file, "utf8")
			await fs.writeFile(file, raw.replace(local.namespace, other.namespace))
			const before = new Map(secrets)
			const fresh = new ContextProxy(context)
			await fresh.initialize()
			expect(fresh.getSecret("openAiApiKey")).toBeUndefined()
			await expect(fresh.resetAllState()).rejects.toMatchObject({ source: "namespace" })
			expect(secrets).toEqual(before)
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	},
)

it("does not replace a binding file damaged after the preflight read", async () => {
	const { root, context, secrets, proxy } = await domainFixture()
	const actual = jsonWriter.safeWriteJson
	const writer = vi.spyOn(jsonWriter, "safeWriteJson").mockImplementation(async (file, data, options) => {
		if (file === getProviderNamespacePath(context)) await fs.writeFile(file, "broken-json")
		return actual(file, data, options)
	})
	try {
		await proxy.initialize()
		await expect(
			replaceProviderSettings(proxy, { apiProvider: providerIdentifiers.openai, openAiApiKey: "new-key" }),
		).rejects.toMatchObject({ source: "namespace" })
		expect(secrets.size).toBe(0)
		expect(await fs.readFile(getProviderNamespacePath(context), "utf8")).toBe("broken-json")
	} finally {
		writer.mockRestore()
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
		await replaceProviderSettings(a.proxy, { apiProvider: providerIdentifiers.openai, openAiApiKey: "local-key" })
		await b.proxy.initialize()
		await replaceProviderSettings(b.proxy, { apiProvider: providerIdentifiers.openai, openAiApiKey: "remote-key" })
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
		await replaceProviderSettings(a.proxy, {
			apiProvider: providerIdentifiers.openai,
			openAiApiKey: "client-a-key",
		})
		identity.mockReturnValue("client-b")
		const b = client()
		await b.proxy.initialize()
		await replaceProviderSettings(b.proxy, {
			apiProvider: providerIdentifiers.openai,
			openAiApiKey: "client-b-key",
		})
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

it.each(["callback", "direct"] as const)(
	"blocks a legacy-only owner through %s after another client establishes the host domain",
	async (entry) => {
		const { root, context, secrets, proxy } = await domainFixture()
		const vscode = await import("vscode")
		const identity = vi.spyOn(vscode.env, "machineId", "get")
		try {
			identity.mockReturnValue("client-a")
			const profile = { apiProvider: providerIdentifiers.openai, openAiApiKey: "legacy-key" }
			const saved = JSON.stringify({ currentApiConfigName: "saved", apiConfigs: { saved: profile } })
			secrets.set("roo_cline_config_api_config", saved)
			await proxy.initialize()
			expect(proxy.isProviderSettingsAvailable).toBe(true)
			identity.mockReturnValue("client-b")
			const otherContext = makeExtensionContext({ globalStorageUri: makeUri(root) })
			const otherSecrets = new Map<string, string>()
			vi.mocked(otherContext.secrets.get).mockImplementation(async (key) => otherSecrets.get(key))
			vi.mocked(otherContext.secrets.store).mockImplementation(async (key, value) => {
				otherSecrets.set(key, value)
			})
			const other = new ContextProxy(otherContext)
			await other.initialize()
			await replaceProviderSettings(other, { apiProvider: providerIdentifiers.openai, openAiApiKey: "other-key" })
			const otherNamespace = (await readProviderRevision(otherContext))?.namespace
			identity.mockReturnValue("client-a")
			const operation = vi.fn(async () => {
				await proxy.setValue("timeFormat", "24h")
			})
			const before = new Map(secrets)
			const otherBefore = new Map(otherSecrets)
			if (entry === "callback") {
				await expect(proxy.withProviderSettingsMutation(operation)).rejects.toThrow(
					ProviderSettingsUnavailableError,
				)
			} else {
				await expect(proxy.setValue("modelTemperature", 0)).rejects.toThrow(ProviderSettingsUnavailableError)
			}
			expect(operation).not.toHaveBeenCalled()
			expect(proxy.getGlobalState("timeFormat")).toBeUndefined()
			expect(proxy.isProviderSettingsAvailable).toBe(false)
			expect((await readProviderRevision(context))?.namespace).toBeUndefined()
			expect(secrets).toEqual(before)
			expect(otherSecrets).toEqual(otherBefore)
			expect(secrets.get("roo_cline_config_api_config")).toBe(saved)
			const fresh = new ContextProxy(context)
			await fresh.initialize()
			await replaceProviderSettings(fresh, profile, "saved")
			expect(fresh.getSecret("openAiApiKey")).toBe("legacy-key")
			expect((await readProviderRevision(context))?.namespace).not.toBe(otherNamespace)
		} finally {
			identity.mockRestore()
			await fs.rm(root, { recursive: true, force: true })
		}
	},
)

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
			await replaceProviderSettings(proxy, { apiProvider: providerIdentifiers.openai, openAiApiKey: "old-key" })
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
			expect(secrets.get(key)).toContain('"values":{}')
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
			await replaceProviderSettings(proxy, { apiProvider: providerIdentifiers.openai, openAiApiKey: "old-key" })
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
				const [result] = await Promise.allSettled([replaceProviderSettings(proxy, replacement)])
				if (result.status === "rejected") {
					expect(result.reason).toBeInstanceOf(Error)
					expect(secrets.get(key)).toContain("old-key")
					await proxy.initialize()
					await replaceProviderSettings(proxy, replacement)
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
		await replaceProviderSettings(original, { apiProvider: providerIdentifiers.openai, openAiApiKey: "old-key" })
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
			await replaceProviderSettings(proxy, { apiProvider: providerIdentifiers.openai, openAiApiKey: "old-key" })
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
					replaceProviderSettings(proxy, {
						apiProvider: providerIdentifiers.openai,
						openAiApiKey: "new-key",
					}),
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
