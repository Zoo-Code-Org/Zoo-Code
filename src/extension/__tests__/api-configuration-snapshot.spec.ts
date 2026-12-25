import { replaceProviderSettings } from "../../test-utils/providerSettings"
import type * as vscode from "vscode"
import { providerIdentifiers, type ProviderSettings, type RooCodeSettings } from "@roo-code/types"
import { API } from "../api"
import type { ClineProvider } from "../../core/webview/ClineProvider"
import { ContextProxy } from "../../core/config/ContextProxy"
import { ProviderSettingsManager } from "../../core/config/ProviderSettingsManager"
import { makeExtensionContext } from "../../test-utils/vscode"
import { makeClineProviderFactory } from "../../test-utils/provider"

vi.mock("@roo-code/ipc", () => ({ IpcServer: class {} }))

async function setup(initial: ProviderSettings | undefined, name: string) {
	const context = makeExtensionContext()
	const secrets = new Map<string, string>()
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	vi.mocked(context.secrets.delete).mockImplementation(async (key) => {
		secrets.delete(key)
	})
	const proxy = new ContextProxy(context)
	await proxy.initialize()
	if (initial !== undefined) await replaceProviderSettings(proxy, initial, name)
	const manager = new ProviderSettingsManager(context)
	if (initial !== undefined) await manager.saveConfig(name, initial)
	// This double supplies configuration storage, event ingress and state-post methods.
	const provider = {
		context,
		on: vi.fn(),
		log: vi.fn(),
		contextProxy: proxy,
		providerSettingsManager: manager,
		getValues: () => proxy.getValues(),
		setModeConfig: vi.fn(),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
	} as unknown as ClineProvider
	// API only writes to this output channel.
	const output = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
	return { api: new API(output, provider, makeClineProviderFactory()), proxy, manager, context }
}

it.each(["global", "provider", "readback"] as const)(
	"keeps complete saved credentials after a %s configuration update",
	async (kind) => {
		const original = {
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: "https://original.example/v1",
			openAiApiKey: "saved-key",
		}
		const { api, manager } = await setup(original, "saved")
		const patch: RooCodeSettings =
			kind === "global"
				? { timeFormat: "24h" }
				: kind === "provider"
					? { openAiBaseUrl: "https://changed.example/v1" }
					: api.getConfiguration()
		await api.setConfiguration(patch)
		expect(await manager.getProfile({ name: "saved" })).toMatchObject({
			...original,
			openAiBaseUrl: kind === "provider" ? "https://changed.example/v1" : original.openAiBaseUrl,
		})
	},
)

it.each(["name", "readback", "endpoint", "keyless"] as const)(
	"uses the target profile for a %s switch",
	async (kind) => {
		const work = {
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: "https://work.example/v1",
			openAiApiKey: "work-key",
		}
		const target = {
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: "https://target.example/v1",
			...(kind === "keyless" ? {} : { openAiApiKey: "target-key" }),
		}
		const { api, proxy, manager } = await setup(work, "work")
		await manager.saveConfig("target", target)
		const patch: RooCodeSettings =
			kind === "readback"
				? { ...target, currentApiConfigName: "target" }
				: {
						currentApiConfigName: "target",
						...(kind === "endpoint" ? { openAiBaseUrl: "https://changed.example/v1" } : {}),
					}
		// getConfiguration omits secrets rather than setting them to undefined.
		if (kind === "readback") delete patch.openAiApiKey
		await api.setConfiguration(patch)
		const destination = kind === "endpoint" ? "https://changed.example/v1" : target.openAiBaseUrl
		expect(proxy.getProviderSettings().openAiApiKey).toBe(target.openAiApiKey)
		expect(proxy.getProviderSettings().openAiBaseUrl).toBe(destination)
		const saved = await manager.getProfile({ name: "target" })
		expect(saved.openAiApiKey).toBe(target.openAiApiKey)
		expect(saved.openAiBaseUrl).toBe(destination)
		expect((await manager.getProfile({ name: "work" })).openAiApiKey).toBe("work-key")
	},
)

it.each(["newer", "unreadable"] as const)(
	"does not save a profile during a global-only update with %s state",
	async (kind) => {
		const { api, manager, proxy, context } = await setup(
			{ apiProvider: providerIdentifiers.openai, openAiApiKey: "old-key" },
			"work",
		)
		await manager.saveConfig("work", { apiProvider: providerIdentifiers.openai, openAiApiKey: "new-key" })
		if (kind === "unreadable") {
			await context.secrets.store("zoo_active_provider", "invalid")
			await proxy.initialize()
		}
		const saving = vi.spyOn(manager, "saveConfig")
		await api.setConfiguration({ timeFormat: "24h" })
		expect(saving).not.toHaveBeenCalled()
		expect((await manager.getProfile({ name: "work" })).openAiApiKey).toBe("new-key")
	},
)

it.each([false, true])("accepts a new name only with a provider: %s", async (hasProvider) => {
	const { api, proxy, manager } = await setup(
		{ apiProvider: providerIdentifiers.openai, openAiApiKey: "work-key" },
		"work",
	)
	const patch: RooCodeSettings = {
		currentApiConfigName: "new",
		...(hasProvider ? { apiProvider: providerIdentifiers.openrouter } : {}),
	}
	if (hasProvider) {
		await api.setConfiguration(patch)
		expect(proxy.getProviderSettings().apiProvider).toBe(providerIdentifiers.openrouter)
		expect(proxy.getProviderSettings().openAiApiKey).toBeUndefined()
		expect((await manager.getProfile({ name: "new" })).apiProvider).toBe(providerIdentifiers.openrouter)
	} else {
		await expect(api.setConfiguration(patch)).rejects.toThrow("could not be loaded")
		expect(proxy.getGlobalState("currentApiConfigName")).toBe("work")
		expect(await manager.hasConfig("new")).toBe(false)
	}
})

it.each([false, true])("rejects a stale API target switch before companion globals, existing=%s", async (exists) => {
	const { api, proxy, manager, context } = await setup(
		{ apiProvider: providerIdentifiers.openai, openAiApiKey: "original-key" },
		"work",
	)
	const target = { apiProvider: providerIdentifiers.ollama, ollamaBaseUrl: "http://localhost:11434" }
	if (exists) await manager.saveConfig("target", target)
	const other = new ContextProxy(context)
	await other.initialize()
	await other.setValue("openAiApiKey", "rotated-key")
	const before = await context.secrets.get("zoo_active_provider")
	const save = vi.spyOn(manager, "saveConfig")
	vi.mocked(context.globalState.update).mockClear()
	vi.mocked(context.secrets.store).mockClear()
	await expect(
		api.setConfiguration({ currentApiConfigName: "target", timeFormat: "24h", ...(exists ? {} : target) }),
	).rejects.toThrow("another window")
	expect(context.globalState.update).not.toHaveBeenCalled()
	expect(context.secrets.store).not.toHaveBeenCalled()
	expect(save).not.toHaveBeenCalled()
	expect(await context.secrets.get("zoo_active_provider")).toBe(before)
	expect(proxy.getGlobalState("timeFormat")).toBeUndefined()
})

it.each([false, true])(
	"keeps companion-only writes independent when the current name is repeated: %s",
	async (repeatName) => {
		const { api, proxy, context } = await setup(
			{ apiProvider: providerIdentifiers.openai, openAiApiKey: "original-key" },
			"work",
		)
		const other = new ContextProxy(context)
		await other.initialize()
		await other.setValue("openAiApiKey", "rotated-key")
		const before = await context.secrets.get("zoo_active_provider")
		const write = api.setConfiguration({
			timeFormat: "24h",
			...(repeatName ? { currentApiConfigName: "work" } : {}),
		})
		if (repeatName) await expect(write).rejects.toThrow("another window")
		else await expect(write).resolves.toBeUndefined()
		expect(proxy.getGlobalState("timeFormat")).toBe("24h")
		expect(context.globalState.update).toHaveBeenCalledWith("timeFormat", "24h")
		expect(await context.secrets.get("zoo_active_provider")).toBe(before)
	},
)

it("preserves a schema-hidden target during recovery", async () => {
	const { api, proxy, context } = await setup(
		{ apiProvider: providerIdentifiers.openai, openAiApiKey: "work-key" },
		"work",
	)
	const raw = JSON.stringify({
		currentApiConfigName: "old",
		apiConfigs: {
			old: { apiProvider: providerIdentifiers.openai, openAiBaseUrl: 42, openAiApiKey: "recovery-key" },
		},
	})
	await context.secrets.store("roo_cline_config_api_config", raw)
	await context.secrets.store("zoo_active_provider", "invalid")
	await proxy.initialize()
	await expect(
		api.setConfiguration({
			currentApiConfigName: "old",
			apiProvider: providerIdentifiers.openai,
			openAiApiKey: "new-key",
		}),
	).rejects.toThrow("could not be loaded")
	expect(await context.secrets.get("roo_cline_config_api_config")).toBe(raw)
	expect(await context.secrets.get("zoo_active_provider")).toBe("invalid")
})

it.each([false, true])("changes a cleared target only when the active state is loaded: %s", async (available) => {
	const { api, proxy, context } = await setup(
		{ apiProvider: providerIdentifiers.openai, openAiApiKey: "work-key" },
		"work",
	)
	const raw = JSON.stringify({
		currentApiConfigName: "old",
		apiConfigs: { old: { apiProvider: "unknown-provider", openAiApiKey: "recovery-key" } },
	})
	await context.secrets.store("roo_cline_config_api_config", raw)
	if (!available) {
		await context.secrets.store("zoo_active_provider", "invalid")
		await proxy.initialize()
	}
	const changing = api.setConfiguration({
		currentApiConfigName: "old",
		apiProvider: providerIdentifiers.openai,
		openAiApiKey: "new-key",
	})
	if (available) {
		await changing
		expect(proxy.getProviderSettings().openAiApiKey).toBe("new-key")
	} else {
		await expect(changing).rejects.toThrow("without changing recovery data")
		expect(await context.secrets.get("roo_cline_config_api_config")).toBe(raw)
		expect(await context.secrets.get("zoo_active_provider")).toBe("invalid")
	}
})

it.each(["invalid", "unreadable"] as const)("does not save a partial profile after an %s load", async (kind) => {
	const { api, manager, proxy, context } = await setup(
		{ apiProvider: providerIdentifiers.openai, openAiApiKey: "saved-key" },
		"work",
	)
	const get = vi.mocked(context.secrets.get).getMockImplementation()
	if (!get) throw new Error("Missing secret storage fixture")
	const raw = "raw-recovery-data"
	await context.secrets.store("zoo_active_provider", raw)
	if (kind === "unreadable")
		vi.mocked(context.secrets.get).mockImplementation(async (key) => {
			if (key === "zoo_active_provider") throw new Error("locked")
			return get(key)
		})
	await proxy.initialize()
	const save = vi.spyOn(manager, "saveConfig")
	vi.mocked(context.secrets.store).mockClear()
	const update = api.setConfiguration({ apiModelId: "changed" })
	if (kind === "unreadable") await expect(update).rejects.toThrow()
	else await expect(update).rejects.toThrow("could not be loaded")
	expect(save).not.toHaveBeenCalled()
	expect(context.secrets.store).not.toHaveBeenCalled()
	vi.mocked(context.secrets.get).mockImplementation(get)
	expect(await context.secrets.get("zoo_active_provider")).toBe(raw)
})

it.each(["invalid", "unreadable"] as const)(
	"preserves recovery data when selecting a providerless profile: %s",
	async (kind) => {
		const { api, manager, proxy, context } = await setup(
			{ apiProvider: providerIdentifiers.openai, openAiApiKey: "saved-key" },
			"work",
		)
		await manager.saveConfig("empty", {})
		const get = vi.mocked(context.secrets.get).getMockImplementation()
		if (!get) throw new Error("Missing secret storage fixture")
		const raw = "raw-recovery-data"
		await context.secrets.store("zoo_active_provider", raw)
		if (kind === "unreadable")
			vi.mocked(context.secrets.get).mockImplementation(async (key) => {
				if (key === "zoo_active_provider") throw new Error("locked")
				return get(key)
			})
		await proxy.initialize()
		vi.mocked(context.secrets.get).mockImplementation(get)
		const saved = await context.secrets.get("roo_cline_config_api_config")
		vi.mocked(context.secrets.store).mockClear()
		vi.mocked(context.globalState.update).mockClear()
		await expect(api.setConfiguration({ currentApiConfigName: "empty", timeFormat: "24h" })).rejects.toThrow(
			kind === "unreadable" ? "another window" : "could not be loaded",
		)
		expect(context.secrets.store).not.toHaveBeenCalled()
		expect(context.globalState.update).not.toHaveBeenCalled()
		expect(await context.secrets.get("zoo_active_provider")).toBe(raw)
		expect(await context.secrets.get("roo_cline_config_api_config")).toBe(saved)
		expect(proxy.isProviderSettingsAvailable).toBe(false)
	},
)

it.each([false, true])("allows explicit recovery to a keyless provider, existing=%s", async (exists) => {
	const { api, manager, proxy, context } = await setup(
		{ apiProvider: providerIdentifiers.openai, openAiApiKey: "saved-key" },
		"work",
	)
	const target = { apiProvider: providerIdentifiers.ollama, ollamaBaseUrl: "http://localhost:11434" }
	if (exists) await manager.saveConfig("recovery", target)
	await context.secrets.store("zoo_active_provider", "raw-recovery-data")
	await proxy.initialize()
	await api.setConfiguration({ currentApiConfigName: "recovery", ...(exists ? {} : target) })
	expect(proxy.getProviderSettings()).toMatchObject(target)
	expect(proxy.getProviderSettings().openAiApiKey).toBeUndefined()
	expect(proxy.getGlobalState("currentApiConfigName")).toBe("recovery")
	expect(await manager.getProfile({ name: "work" })).toMatchObject({ openAiApiKey: "saved-key" })
})

it.each(["endpoint", "provider"] as const)("rejects schema-invalid %s input through the public API", async (fault) => {
	const original = {
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://prior.example/v1",
		openAiApiKey: "prior-key",
	}
	const { api, proxy, manager, context } = await setup(original, "prior")
	const before = await context.secrets.get("zoo_active_provider")
	const input: RooCodeSettings = { apiProvider: providerIdentifiers.openai, openAiApiKey: "private-test-value" }
	Reflect.set(input, fault === "endpoint" ? "openAiBaseUrl" : "apiProvider", fault === "endpoint" ? 42 : "bogus")
	const save = vi.spyOn(manager, "saveConfig")
	vi.mocked(context.secrets.store).mockClear()
	await expect(api.setConfiguration(input)).rejects.toThrow("Provider settings are invalid")
	expect(context.secrets.store).not.toHaveBeenCalled()
	expect(save).not.toHaveBeenCalled()
	expect(await context.secrets.get("zoo_active_provider")).toBe(before)
	expect(proxy.getProviderSettings()).toMatchObject(original)
	expect(proxy.getGlobalState("currentApiConfigName")).toBe("prior")
})

it("keeps a legacy profile intact when the active snapshot is absent", async () => {
	const original = {
		apiProvider: providerIdentifiers.openai,
		openAiApiKey: "legacy-key",
		openAiBaseUrl: "https://legacy.example/v1",
	}
	const { api, proxy, manager, context } = await setup(original, "default")
	await context.secrets.delete("zoo_active_provider")
	await proxy.initialize()
	try {
		await api.setConfiguration({ apiModelId: "changed" })
	} catch (error) {
		expect(error).toBeInstanceOf(Error)
		expect(error instanceof Error && error.message).toContain("could not be loaded")
	}
	expect(await manager.getProfile({ name: "default" })).toMatchObject(original)
})

it("drops target-only fields when a name switch changes providers", async () => {
	const { api, proxy, manager } = await setup({ apiProvider: providerIdentifiers.ollama }, "work")
	await manager.saveConfig("target", {
		apiProvider: providerIdentifiers.openai,
		openAiApiKey: "target-key",
		openAiBaseUrl: "https://target.example/v1",
	})
	await api.setConfiguration({
		currentApiConfigName: "target",
		apiProvider: providerIdentifiers.openrouter,
		openRouterApiKey: "new-key",
	})
	for (const value of [proxy.getProviderSettings(), await manager.getProfile({ name: "target" })]) {
		expect(value.apiProvider).toBe(providerIdentifiers.openrouter)
		expect(value.openRouterApiKey).toBe("new-key")
		expect(value.openAiApiKey).toBeUndefined()
		expect(value.openAiBaseUrl).toBeUndefined()
	}
})

it("allows a first configuration when no saved profile exists", async () => {
	const { api, proxy, manager } = await setup(undefined, "default")
	await manager.initialize()
	await proxy.initialize()
	const profile = { apiProvider: providerIdentifiers.openai, openAiApiKey: "fresh-key" }
	await api.setConfiguration(profile)
	expect(proxy.getProviderSettings()).toMatchObject(profile)
	expect(await manager.getProfile({ name: "default" })).toMatchObject(profile)
})

it("checks a pending reload before saving a same-name patch", async () => {
	const original = { apiProvider: providerIdentifiers.openai, openAiApiKey: "legacy-key" }
	const { api, proxy, manager, context } = await setup(original, "default")
	await context.secrets.delete("zoo_active_provider")
	const get = vi.mocked(context.secrets.get).getMockImplementation()
	if (!get) throw new Error("Missing secret storage fixture")
	let release = () => {}
	const waiting = new Promise<void>((resolve) => {
		release = resolve
	})
	let signal = () => {}
	const entered = new Promise<void>((resolve) => {
		signal = resolve
	})
	vi.mocked(context.secrets.get).mockImplementation(async (key) => {
		if (key === "zoo_active_provider") {
			signal()
			await waiting
		}
		return get(key)
	})
	const reload = proxy.initialize()
	await entered
	const patch = api.setConfiguration({ apiModelId: "changed" })
	const result = patch.catch((error: unknown) => {
		expect(error).toBeInstanceOf(Error)
		expect(error instanceof Error && error.message).toContain("could not be loaded")
	})
	release()
	await reload
	await result
	expect(await manager.getProfile({ name: "default" })).toMatchObject(original)
})

it("keeps legacy credentials through a name-only update followed by a partial patch", async () => {
	const original = { apiProvider: providerIdentifiers.openai, openAiApiKey: "legacy-key" }
	const { api, proxy, manager, context } = await setup(original, "default")
	await context.secrets.delete("zoo_active_provider")
	await proxy.initialize()
	for (const patch of [{ currentApiConfigName: "default" }, { apiModelId: "changed" }]) {
		try {
			await api.setConfiguration(patch)
		} catch (error) {
			expect(error).toBeInstanceOf(Error)
			expect(error instanceof Error && error.message).toContain("could not be loaded")
		}
	}
	expect(await manager.getProfile({ name: "default" })).toMatchObject(original)
})

function holdMutation(
	proxy: ContextProxy,
	finish: (commit: (values: ProviderSettings, name?: string) => Promise<void>) => Promise<void>,
) {
	let release = () => {}
	let entered = () => {}
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const started = new Promise<void>((resolve) => {
		entered = resolve
	})
	const done = proxy.withProviderSettingsMutation(async (commit) => {
		entered()
		await gate
		await finish(commit)
	})
	return { started, release, done }
}

it.each(
	(["local", "shared"] as const).flatMap((fence) =>
		[
			{ change: "save", recreate: false },
			{ change: "delete", recreate: false },
			{ change: "delete", recreate: true },
		].map((scenario) => ({ ...scenario, fence })),
	),
)(
	"resolves a named target after the $fence fence: peer=$change, recreate=$recreate",
	async ({ change, recreate, fence }) => {
		const work = {
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: "https://work.example/v1",
			openAiApiKey: "work-key",
		}
		const target = {
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: "https://target.example/v1",
			openAiApiKey: "old-target-key",
		}
		const { api, proxy, manager, context } = await setup(work, "work")
		await manager.saveConfig("target", target)
		const owner = fence === "local" ? proxy : new ContextProxy(context)
		if (owner !== proxy) await owner.initialize()
		const holding = holdMutation(owner, async () => {
			if (change === "save") await manager.saveConfig("target", { ...target, openAiApiKey: "new-target-key" })
			else await manager.deleteConfig("target")
		})
		await holding.started
		const mutation = vi.spyOn(proxy, "withProviderSettingsMutation")
		const resolving = vi.spyOn(manager, "hasConfig")
		const attempt = api
			.setConfiguration({
				currentApiConfigName: "target",
				...(recreate ? { apiProvider: providerIdentifiers.openai, openAiApiKey: "explicit-new-key" } : {}),
				openAiBaseUrl: "https://edited.example/v1",
				timeFormat: "24h",
			})
			.then(
				() => undefined,
				(error: unknown) => error,
			)
		try {
			await vi.waitFor(() => expect(mutation).toHaveBeenCalledOnce())
			expect(resolving).not.toHaveBeenCalled()
			holding.release()
			await holding.done
			const error = await attempt
			if (change === "save" || recreate) {
				const expectedKey = recreate ? "explicit-new-key" : "new-target-key"
				expect(error).toBeUndefined()
				expect(proxy.getProviderSettings()).toMatchObject({
					openAiApiKey: expectedKey,
					openAiBaseUrl: "https://edited.example/v1",
				})
				expect((await manager.getProfile({ name: "target" })).openAiApiKey).toBe(expectedKey)
				expect(proxy.getGlobalState("timeFormat")).toBe("24h")
			} else {
				expect(error).toBeInstanceOf(Error)
				expect(proxy.getProviderSettings()).toMatchObject(work)
				expect(proxy.getGlobalState("currentApiConfigName")).toBe("work")
				expect(proxy.getGlobalState("timeFormat")).toBeUndefined()
				expect(await manager.hasConfig("target")).toBe(false)
			}
			expect((await manager.getProfile({ name: "work" })).openAiApiKey).toBe("work-key")
		} finally {
			holding.release()
			await Promise.allSettled([holding.done, attempt])
		}
	},
)

it.each([true, false])("resolves a waiting API patch after local activation, explicit name=%s", async (named) => {
	const work = {
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://work.example/v1",
		openAiApiKey: "work-key",
	}
	const target = {
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://target.example/v1",
		openAiApiKey: "target-key",
	}
	const { api, proxy, manager } = await setup(work, "work")
	await manager.saveConfig("target", target)
	const holding = holdMutation(proxy, async (commit) => {
		await manager.activateProfile({ name: "target" })
		await commit(target, "target")
	})
	await holding.started
	const mutation = vi.spyOn(proxy, "withProviderSettingsMutation")
	const attempt = api
		.setConfiguration({ ...(named ? { currentApiConfigName: "work" } : {}), openAiApiKey: "request-key" })
		.then(
			() => undefined,
			(error: unknown) => error,
		)
	try {
		await vi.waitFor(() => expect(mutation).toHaveBeenCalledOnce())
		holding.release()
		await holding.done
		expect(await attempt).toBeUndefined()
		const name = named ? "work" : "target"
		const untouchedName = named ? "target" : "work"
		expect(proxy.getGlobalState("currentApiConfigName")).toBe(name)
		expect(proxy.getProviderSettings()).toMatchObject({
			openAiBaseUrl: named ? work.openAiBaseUrl : target.openAiBaseUrl,
			openAiApiKey: "request-key",
		})
		expect((await manager.getProfile({ name })).openAiApiKey).toBe("request-key")
		expect((await manager.getProfile({ name: untouchedName })).openAiApiKey).toBe(
			named ? target.openAiApiKey : work.openAiApiKey,
		)
	} finally {
		holding.release()
		await Promise.allSettled([holding.done, attempt])
	}
})

it("does not relabel a newly activated profile during a queued companion-only request", async () => {
	const work = {
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://work.example/v1",
		openAiApiKey: "work-key",
	}
	const target = {
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://target.example/v1",
		openAiApiKey: "target-key",
	}
	const { api, proxy, manager } = await setup(work, "work")
	await manager.saveConfig("target", target)
	const holding = holdMutation(proxy, async (commit) => {
		await manager.activateProfile({ name: "target" })
		await commit(target, "target")
	})
	await holding.started
	const attempt = api.setConfiguration({ currentApiConfigName: "work", timeFormat: "24h" }).then(
		() => undefined,
		(error: unknown) => error,
	)
	try {
		holding.release()
		await holding.done
		const error = await attempt
		if (error === undefined) {
			expect(proxy.getGlobalState("currentApiConfigName")).toBe("work")
			expect(proxy.getProviderSettings()).toMatchObject(work)
		} else {
			expect(error).toBeInstanceOf(Error)
			expect(String(error)).toContain("another window")
			expect(proxy.getGlobalState("currentApiConfigName")).toBe("target")
			expect(proxy.getProviderSettings()).toMatchObject(target)
		}
		expect((await manager.getProfile({ name: "work" })).openAiApiKey).toBe("work-key")
		expect((await manager.getProfile({ name: "target" })).openAiApiKey).toBe("target-key")
	} finally {
		holding.release()
		await Promise.allSettled([holding.done, attempt])
	}
})

it.each([true, false])("keeps other provider fields during a same-profile provider change, named=%s", async (named) => {
	const original = {
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://original.example/v1",
		openAiApiKey: "retained-openai-key",
	}
	const { api, proxy, manager } = await setup(original, "work")
	await api.setConfiguration({
		...(named ? { currentApiConfigName: "work" } : {}),
		apiProvider: providerIdentifiers.openrouter,
		openRouterApiKey: "new-openrouter-key",
	})
	const expected = {
		...original,
		apiProvider: providerIdentifiers.openrouter,
		openRouterApiKey: "new-openrouter-key",
	}
	expect(proxy.getProviderSettings()).toMatchObject(expected)
	const saved = await manager.getProfile({ name: "work" })
	expect(saved).toMatchObject({ apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "new-openrouter-key" })
	// Saved profiles keep their existing provider-specific normalization.
	expect(saved).not.toHaveProperty("openAiApiKey")
	expect(saved).not.toHaveProperty("openAiBaseUrl")
})
