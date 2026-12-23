import { replaceProviderSettings } from "../../../test-utils/providerSettings"
vi.mock("../providerSettingsLock", async () => {
	const { makeProviderStorageMock } = await import("../../../test-utils/providerStorage")
	return makeProviderStorageMock()
})
vi.mock("../activeProviderSettings", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../activeProviderSettings")>()
	return { ...actual, getActiveProviderSecretKey: () => actual.ACTIVE_PROVIDER_SECRET_KEY }
})
import { providerIdentifiers, type ProviderSettings } from "@roo-code/types"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { ContextProxy, type ProviderSettingsMutationIntent } from "../ContextProxy"
import { ACTIVE_PROVIDER_SECRET_KEY, loadActiveProviderSettings } from "../activeProviderSettings"

vi.mock("vscode", () => ({ ExtensionMode: { Development: 1, Production: 2, Test: 3 } }))

async function setup() {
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
	return { proxy, context, secrets }
}

const profiles: ProviderSettings[] = [
	{ apiProvider: providerIdentifiers.openai, openAiBaseUrl: "https://a.example/v1", openAiApiKey: "key-a" },
	{ apiProvider: providerIdentifiers.openai, openAiBaseUrl: "https://b.example/v1", openAiApiKey: "key-b" },
	{ apiProvider: providerIdentifiers.ollama, ollamaBaseUrl: "http://localhost:11434" },
]

describe("imported provider selection", () => {
	it.each([true, false].flatMap((available) => [true, false].map((bound) => ({ available, bound }))))(
		"returns the selection outcome without changing rejected data: available=$available, provider=$bound",
		async ({ available, bound }) => {
			const { proxy, context, secrets } = await setup()
			await replaceProviderSettings(proxy, profiles[0], "existing")
			if (!available) {
				secrets.set(ACTIVE_PROVIDER_SECRET_KEY, "raw-recovery-data")
				await proxy.initialize()
			}
			const profile = bound ? profiles[1] : {}
			// Import saves named profiles before it asks the owner to activate its selection.
			secrets.set(
				"roo_cline_config_api_config",
				JSON.stringify({
					currentApiConfigName: "imported",
					apiConfigs: { existing: profiles[0], imported: profile },
				}),
			)
			const beforeSecrets = new Map(secrets)
			const beforeValues = proxy.getValues()
			const mutation = vi.spyOn(proxy, "withProviderSettingsMutation")
			vi.mocked(context.globalState.update).mockClear()
			vi.mocked(context.secrets.store).mockClear()
			vi.mocked(context.secrets.delete).mockClear()
			await expect(proxy.selectImportedProviderSettings(profile, "imported")).resolves.toBe(available || bound)
			if (available || bound) {
				expect(mutation).toHaveBeenCalledOnce()
				expect(proxy.getGlobalState("currentApiConfigName")).toBe("imported")
				expect(proxy.getProviderSettings()).toEqual(profile)
				expect(
					await loadActiveProviderSettings(context.secrets, undefined, ACTIVE_PROVIDER_SECRET_KEY),
				).toMatchObject({
					status: "loaded",
					values: { ...profile, currentApiConfigName: "imported" },
				})
			} else {
				expect(mutation).not.toHaveBeenCalled()
				expect(context.globalState.update).not.toHaveBeenCalled()
				expect(context.secrets.store).not.toHaveBeenCalled()
				expect(context.secrets.delete).not.toHaveBeenCalled()
				expect(secrets).toEqual(beforeSecrets)
				expect(proxy.getValues()).toEqual(beforeValues)
			}
		},
	)
	it("propagates a stale import conflict without reporting an ineligible selection", async () => {
		const { proxy, secrets } = await setup()
		secrets.set(ACTIVE_PROVIDER_SECRET_KEY, "raw-recovery-data")
		await proxy.initialize()
		secrets.set(ACTIVE_PROVIDER_SECRET_KEY, "newer-recovery-data")
		const before = new Map(secrets)
		await expect(proxy.selectImportedProviderSettings(profiles[1], "imported")).rejects.toThrow("another window")
		expect(secrets).toEqual(before)
		expect(proxy.isProviderSettingsAvailable).toBe(false)
	})
})

const intentCases: { label: string; intent: ProviderSettingsMutationIntent; accepts: [boolean, boolean] }[] = [
	{ label: "edit", intent: { kind: "edit" }, accepts: [true, false] },
	{
		label: "select bound",
		intent: { kind: "select", name: "existing", profile: profiles[0] },
		accepts: [true, true],
	},
	{ label: "select empty", intent: { kind: "select", name: "existing", profile: {} }, accepts: [true, false] },
	{
		label: "select with changes",
		intent: { kind: "select", name: "existing", profile: profiles[0], changes: { openAiApiKey: "changed-key" } },
		accepts: [true, false],
	},
	{ label: "save new bound", intent: { kind: "save", name: "new", profile: profiles[0] }, accepts: [true, true] },
	{
		label: "save existing",
		intent: { kind: "save", name: "existing", profile: profiles[0] },
		accepts: [true, false],
	},
	{ label: "save empty", intent: { kind: "save", name: "new", profile: {} }, accepts: [true, false] },
	{ label: "create bound", intent: { kind: "create", name: "new", profile: profiles[0] }, accepts: [true, true] },
	{
		label: "create existing",
		intent: { kind: "create", name: "existing", profile: profiles[0] },
		accepts: [false, false],
	},
	{ label: "create empty", intent: { kind: "create", name: "new", profile: {} }, accepts: [false, false] },
]

it.each(intentCases.flatMap((testCase) => [true, false].map((available) => ({ ...testCase, available }))))(
	"checks $label intent before supporting writes, available=$available",
	async ({ intent, accepts, available }) => {
		const { proxy, context, secrets } = await setup()
		await replaceProviderSettings(proxy, profiles[0], "existing")
		const saved = JSON.stringify({ currentApiConfigName: "existing", apiConfigs: { existing: profiles[0] } })
		secrets.set("roo_cline_config_api_config", saved)
		if (!available) {
			secrets.set(ACTIVE_PROVIDER_SECRET_KEY, "raw-recovery-data")
			await proxy.initialize()
		}
		const before = secrets.get(ACTIVE_PROVIDER_SECRET_KEY)
		vi.mocked(context.globalState.update).mockClear()
		vi.mocked(context.secrets.store).mockClear()
		const name = intent.kind === "edit" ? "existing" : intent.name
		const operation = vi.fn(async (commit: (values: ProviderSettings, name?: string) => Promise<void>) => {
			await proxy.setValue("timeFormat", "24h")
			await commit(intent.kind === "edit" ? profiles[0] : intent.profile, name)
		})
		const write = proxy.withProviderSettingsMutation(operation, intent)
		if (accepts[available ? 0 : 1]) {
			await write
			expect(proxy.getValue("timeFormat")).toBe("24h")
			expect(proxy.getGlobalState("currentApiConfigName")).toBe(name)
		} else {
			await expect(write).rejects.toThrow("could not be loaded")
			expect(operation).not.toHaveBeenCalled()
			expect(context.globalState.update).not.toHaveBeenCalled()
			expect(context.secrets.store).not.toHaveBeenCalled()
			expect(secrets.get(ACTIVE_PROVIDER_SECRET_KEY)).toBe(before)
		}
		expect(secrets.get("roo_cline_config_api_config")).toBe(saved)
	},
)

describe("active provider snapshot contract", () => {
	it.each(
		(["fresh", "loaded", "invalid", "unreadable"] as const).flatMap((state) =>
			(state === "unreadable" ? [false] : [false, true]).flatMap((bound) =>
				[false, true].map((lease) => ({ state, bound, lease })),
			),
		),
	)(
		"allows empty replacement only with available storage: $state, provider=$bound, lease=$lease",
		async ({ state, bound, lease }) => {
			const { proxy, context, secrets } = await setup()
			if (state === "loaded") await replaceProviderSettings(proxy, profiles[0], "prior")
			if (state === "invalid" || state === "unreadable") {
				secrets.set(ACTIVE_PROVIDER_SECRET_KEY, "raw-recovery-data")
				if (state === "unreadable")
					vi.mocked(context.secrets.get).mockImplementation(async (key) => {
						if (key === ACTIVE_PROVIDER_SECRET_KEY) throw new Error("locked")
						return secrets.get(key)
					})
				await proxy.initialize()
				vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
			}
			vi.mocked(context.secrets.store).mockClear()
			const replacement = bound ? profiles[2] : {}
			const allowed = bound || state === "fresh" || state === "loaded"
			const write = lease
				? proxy.withProviderSettingsMutation((commit) => commit(replacement, "next"), {
						kind: "select",
						name: "next",
						profile: replacement,
					})
				: replaceProviderSettings(proxy, replacement, "next")
			if (allowed) {
				await write
				expect(proxy.getProviderSettings()).toEqual(replacement)
				expect(proxy.getGlobalState("currentApiConfigName")).toBe("next")
				const loaded = await loadActiveProviderSettings(context.secrets, undefined, ACTIVE_PROVIDER_SECRET_KEY)
				expect(loaded).toMatchObject({
					status: "loaded",
					values: { ...replacement, currentApiConfigName: "next" },
				})
			} else {
				// Revision fencing can reject an unreadable base before the lease reaches the replacement guard.
				if (state === "unreadable") await expect(write).rejects.toThrow()
				else await expect(write).rejects.toThrow("could not be loaded")
				expect(context.secrets.store).not.toHaveBeenCalled()
				expect(secrets.get(ACTIVE_PROVIDER_SECRET_KEY)).toBe("raw-recovery-data")
				expect(proxy.isProviderSettingsAvailable).toBe(false)
			}
		},
	)

	it.each(profiles.flatMap((source, i) => profiles.map((target, j) => ({ source, target, i, j }))))(
		"a complete replacement never inherits credentials ($i -> $j)",
		async ({ source, target, i, j }) => {
			const { proxy, context } = await setup()
			await proxy.setValues({ codeIndexOpenAiKey: "index-key", openRouterImageApiKey: "image-key" })
			await replaceProviderSettings(proxy, source, `source-${i}`)
			await replaceProviderSettings(proxy, target, `target-${j}`)
			const fresh = new ContextProxy(context)
			await fresh.initialize()
			for (const reader of [proxy, fresh]) {
				expect(reader.getProviderSettings().openAiApiKey).toBe(target.openAiApiKey)
				expect(reader.getProviderSettings().openAiBaseUrl).toBe(target.openAiBaseUrl)
				expect(reader.getGlobalState("currentApiConfigName")).toBe(`target-${j}`)
				expect(reader.getSecret("codeIndexOpenAiKey")).toBe("index-key")
				expect(reader.getSecret("openRouterImageApiKey")).toBe("image-key")
			}
			await replaceProviderSettings(fresh, source, `source-${i}`)
			expect(fresh.getProviderSettings().openAiApiKey).toBe(source.openAiApiKey)
			expect(fresh.getProviderSettings().openAiBaseUrl).toBe(source.openAiBaseUrl)
			expect(context.globalState.update).not.toHaveBeenCalledWith("openAiApiKey", expect.anything())
		},
	)

	it.each(["reject", "pending"])("publishes only an acknowledged record: %s", async (outcome) => {
		const { proxy, context } = await setup()
		await replaceProviderSettings(proxy, profiles[0], "original")
		let release = () => {}
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		vi.mocked(context.secrets.store).mockImplementationOnce(async () => {
			await gate
			if (outcome === "reject") throw new Error("storage unavailable")
		})
		const write = replaceProviderSettings(proxy, profiles[1], "replacement")
		const settled = write.then(
			() => "ok",
			() => "failed",
		)
		try {
			await vi.waitFor(() => expect(context.secrets.store).toHaveBeenCalledTimes(2))
			expect(proxy.getProviderSettings().openAiApiKey).toBe("key-a")
			expect(proxy.getGlobalState("currentApiConfigName")).toBe("original")
		} finally {
			release()
		}
		const result = await settled
		expect(result).toBe(outcome === "reject" ? "failed" : "ok")
		expect(proxy.getProviderSettings().openAiApiKey).toBe(outcome === "reject" ? "key-a" : "key-b")
	})

	it("rejects unbound credentials and accepts an explicit keyless provider", async () => {
		const { proxy, context } = await setup()
		vi.mocked(context.secrets.store).mockClear()
		await expect(replaceProviderSettings(proxy, { openAiApiKey: "orphan" })).rejects.toThrow("without a provider")
		expect(context.secrets.store).not.toHaveBeenCalled()
		await replaceProviderSettings(proxy, profiles[2], "keyless")
		expect(proxy.getProviderSettings().apiProvider).toBe(providerIdentifiers.ollama)
	})

	it.each(["broken", JSON.stringify({ version: 2, values: profiles[0] })])(
		"rejects invalid current records",
		async (raw) => {
			const { context, secrets } = await setup()
			secrets.set(ACTIVE_PROVIDER_SECRET_KEY, raw)
			expect(
				(await loadActiveProviderSettings(context.secrets, undefined, ACTIVE_PROVIDER_SECRET_KEY)).status,
			).toBe("invalid")
		},
	)
})

it.each(
	(["invalid", "unreadable"] as const).flatMap((kind) =>
		[{ modelTemperature: 0 }, { apiProvider: providerIdentifiers.openai }].map((patch) => ({ kind, patch })),
	),
)("blocks partial writes after an $kind load: $patch", async ({ kind, patch }) => {
	const { context, secrets } = await setup()
	const raw = "raw-recovery-data"
	secrets.set(ACTIVE_PROVIDER_SECRET_KEY, raw)
	if (kind === "unreadable") {
		vi.mocked(context.secrets.get).mockImplementation(async (key) => {
			if (key === ACTIVE_PROVIDER_SECRET_KEY) throw new Error("locked")
			return secrets.get(key)
		})
	}
	const fresh = new ContextProxy(context)
	await fresh.initialize()
	expect(fresh.isProviderSettingsAvailable).toBe(false)
	vi.mocked(context.secrets.store).mockClear()
	await expect(fresh.setValues(patch)).rejects.toThrow("could not be loaded")
	expect(context.secrets.store).not.toHaveBeenCalled()
	expect(secrets.get(ACTIVE_PROVIDER_SECRET_KEY)).toBe(raw)
})

it("commits an empty active snapshot on reset and on a fresh read", async () => {
	const { proxy, context, secrets } = await setup()
	await replaceProviderSettings(proxy, profiles[0], "work")
	await proxy.resetAllState()
	expect((await loadActiveProviderSettings(context.secrets, undefined, ACTIVE_PROVIDER_SECRET_KEY)).status).toBe(
		"loaded",
	)
	expect(secrets.get(ACTIVE_PROVIDER_SECRET_KEY)).toContain('"values":{}')
	const fresh = new ContextProxy(context)
	await fresh.initialize()
	expect(fresh.getProviderSettings().apiProvider).toBeUndefined()
	expect(fresh.getProviderSettings().openAiApiKey).toBeUndefined()
})

it("refreshes global secrets without importing a provider key alone", async () => {
	const { proxy, context, secrets } = await setup()
	await replaceProviderSettings(proxy, profiles[0], "work")
	secrets.set("openAiApiKey", "other-window-key")
	secrets.set("openRouterImageApiKey", "fresh-image-key")
	vi.mocked(context.secrets.get).mockClear()
	await proxy.refreshSecrets()
	expect(context.secrets.get).not.toHaveBeenCalledWith("openAiApiKey")
	expect(proxy.getProviderSettings()).toMatchObject(profiles[0])
	expect(proxy.getSecret("openRouterImageApiKey")).toBe("fresh-image-key")
})

it.each(["replace", "patch"].flatMap((entry) => ["endpoint", "provider"].map((fault) => ({ entry, fault }))))(
	"rejects a schema-invalid $fault through $entry before storage or publication",
	async ({ entry, fault }) => {
		const { proxy, context, secrets } = await setup()
		await replaceProviderSettings(proxy, profiles[0], "prior")
		const before = secrets.get(ACTIVE_PROVIDER_SECRET_KEY)
		const invalid: ProviderSettings = { ...profiles[1], openAiApiKey: "private-test-value" }
		// Model malformed runtime input without weakening the public TypeScript type.
		Reflect.set(
			invalid,
			fault === "endpoint" ? "openAiBaseUrl" : "apiProvider",
			fault === "endpoint" ? 42 : "bogus",
		)
		vi.mocked(context.secrets.store).mockClear()
		const result: unknown = await (
			entry === "replace" ? replaceProviderSettings(proxy, invalid, "bad") : proxy.setValues(invalid)
		).catch((error: unknown) => error)
		expect(result).toBeInstanceOf(Error)
		if (!(result instanceof Error)) throw new Error("Expected schema rejection")
		expect(result.message).toContain("Provider settings are invalid")
		expect(result.message).not.toContain("private-test-value")
		expect(context.secrets.store).not.toHaveBeenCalled()
		expect(secrets.get(ACTIVE_PROVIDER_SECRET_KEY)).toBe(before)
		expect(proxy.getProviderSettings()).toMatchObject(profiles[0])
		expect(proxy.getGlobalState("currentApiConfigName")).toBe("prior")
	},
)

it("rejects a stored credential without a provider on load", async () => {
	const { proxy, context } = await setup()
	const raw = JSON.stringify({ version: 1, values: { openAiApiKey: "unbound-key" } })
	await context.secrets.store(ACTIVE_PROVIDER_SECRET_KEY, raw)
	expect(await loadActiveProviderSettings(context.secrets, undefined, ACTIVE_PROVIDER_SECRET_KEY)).toEqual({
		status: "invalid",
		record: raw,
	})
	await proxy.initialize()
	expect(proxy.isProviderSettingsAvailable).toBe(false)
	expect(await context.secrets.get(ACTIVE_PROVIDER_SECRET_KEY)).toBe(raw)
})

it.each(["late", "repeat"] as const)("rejects a %s mutation commit without another write", async (kind) => {
	const { proxy, context, secrets } = await setup()
	await replaceProviderSettings(proxy, profiles[0], "original")
	let savedCommit: ((values: ProviderSettings, name?: string) => Promise<void>) | undefined
	await proxy.withProviderSettingsMutation(async (commit) => {
		savedCommit = commit
		if (kind === "repeat") {
			await commit(profiles[1], "first")
			vi.mocked(context.secrets.store).mockClear()
			expect(() => commit(profiles[2], "second")).toThrow("no longer available")
		}
	})
	const before = secrets.get(ACTIVE_PROVIDER_SECRET_KEY)
	vi.mocked(context.secrets.store).mockClear()
	if (kind === "late") expect(() => savedCommit?.(profiles[1], "late")).toThrow("no longer available")
	expect(context.secrets.store).not.toHaveBeenCalled()
	expect(secrets.get(ACTIVE_PROVIDER_SECRET_KEY)).toBe(before)
})

it.each(["invalid", "unreadable"])(
	"ordinary edits preserve an %s snapshot until explicit recovery",
	async (outcome) => {
		const { context, secrets } = await setup()
		secrets.set(ACTIVE_PROVIDER_SECRET_KEY, "raw-recovery-data")
		if (outcome === "unreadable") vi.mocked(context.secrets.get).mockRejectedValueOnce(new Error("locked"))
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		vi.mocked(context.secrets.store).mockClear()
		await expect(proxy.updateGlobalState("modelTemperature", 0)).rejects.toThrow("could not be loaded")
		const support = vi.fn(async () => {})
		await expect(proxy.withProviderSettingsMutation(async () => support())).rejects.toThrow("could not be loaded")
		expect(support).not.toHaveBeenCalled()
		expect(secrets.get(ACTIVE_PROVIDER_SECRET_KEY)).toBe("raw-recovery-data")
		expect(context.secrets.store).not.toHaveBeenCalled()
		await proxy.withProviderSettingsMutation(async (commit) => commit(profiles[0], "repaired"), {
			kind: "select",
			name: "repaired",
			profile: profiles[0],
		})
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		expect(fresh.getProviderSettings()).toMatchObject(profiles[0])
		expect(fresh.getGlobalState("currentApiConfigName")).toBe("repaired")
	},
)
