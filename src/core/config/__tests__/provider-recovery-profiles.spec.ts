import { z } from "zod"
import { providerIdentifiers, providerSettingsWithIdSchema } from "@roo-code/types"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { ProviderSettingsManager } from "../ProviderSettingsManager"
import { LEGACY_PROVIDER_PROFILES_SECRET_KEY } from "../activeProviderSettings"

vi.mock("vscode", () => ({ ExtensionMode: { Development: 1, Production: 2, Test: 3 } }))
const envelope = z.object({ apiConfigs: z.record(z.string(), z.unknown()) })

it.each([
	{ apiProvider: "unknown", apiKey: "raw-key", id: "old-id" },
	{ apiProvider: providerIdentifiers.openai, modelTemperature: "invalid", id: "old-id" },
])("preserves a schema-hidden profile when a new recovery profile is saved", async (recovery) => {
	const context = makeExtensionContext()
	let raw = JSON.stringify({ currentApiConfigName: "old", apiConfigs: { old: recovery } })
	vi.mocked(context.secrets.get).mockImplementation(async (key) =>
		key === LEGACY_PROVIDER_PROFILES_SECRET_KEY ? raw : undefined,
	)
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		if (key === LEGACY_PROVIDER_PROFILES_SECRET_KEY) raw = value
	})
	const manager = new ProviderSettingsManager(context)
	await manager.initialize()
	expect(envelope.parse(JSON.parse(raw)).apiConfigs.old).toMatchObject(recovery)
	const before = envelope.parse(JSON.parse(raw)).apiConfigs.old
	await manager.saveConfig("new", { apiProvider: providerIdentifiers.openai, openAiApiKey: "new-key" })
	const saved = envelope.parse(JSON.parse(raw)).apiConfigs
	expect(saved.old).toEqual(before)
	expect(saved.new).toMatchObject({ apiProvider: providerIdentifiers.openai, openAiApiKey: "new-key" })
})

it.each([false, true])(
	"keeps explicit import replacement separate from unrelated recovery data: %s",
	async (replace) => {
		const context = makeExtensionContext()
		const work = { id: "old-work", apiProvider: "unknown", apiKey: "old-work-key" }
		const other = { id: "other", apiProvider: "unknown", apiKey: "other-recovery-key" }
		let raw = JSON.stringify({ currentApiConfigName: "work", apiConfigs: { work, other } })
		vi.mocked(context.secrets.get).mockImplementation(async () => raw)
		vi.mocked(context.secrets.store).mockImplementation(async (_key, value) => {
			raw = value
		})
		const manager = new ProviderSettingsManager(context)
		await manager.initialize()
		const before = envelope.parse(JSON.parse(raw)).apiConfigs
		const imported = { id: "new-work", apiProvider: providerIdentifiers.openai, openAiApiKey: "new-work-key" }
		await manager.import({ currentApiConfigName: "work", apiConfigs: { work: imported } }, replace ? ["work"] : [])
		const stored = envelope.parse(JSON.parse(raw)).apiConfigs
		expect(stored.work).toEqual(replace ? imported : before.work)
		expect(stored.other).toEqual(before.other)
	},
)

async function recoveryStore() {
	const context = makeExtensionContext()
	const recovery = { id: "old-id", apiProvider: "removed-provider", apiKey: "recovery-key" }
	let raw = JSON.stringify({
		currentApiConfigName: "old",
		apiConfigs: { old: recovery },
		cloudProfileIds: ["old-id"],
	})
	vi.mocked(context.secrets.get).mockImplementation(async () => raw)
	vi.mocked(context.secrets.store).mockImplementation(async (_key, value) => {
		raw = value
	})
	return { context, manager: new ProviderSettingsManager(context), read: () => raw }
}

it("deletes a visible sanitized profile without restoring its invalid raw entry", async () => {
	const { context, manager, read } = await recoveryStore()
	await manager.initialize()
	await manager.saveConfig("keep", { apiProvider: providerIdentifiers.openai, openAiApiKey: "keep-key" })
	const before = envelope.parse(JSON.parse(read())).apiConfigs
	expect(providerSettingsWithIdSchema.safeParse(before.old).success).toBe(false)
	expect(await manager.listConfig()).toContainEqual(expect.objectContaining({ name: "old", id: "old-id" }))

	await manager.deleteConfig("old")

	const stored = envelope.parse(JSON.parse(read())).apiConfigs
	expect(stored).not.toHaveProperty("old")
	expect(stored.keep).toEqual(before.keep)
	const restarted = new ProviderSettingsManager(context)
	await restarted.initialize()
	expect(await restarted.listConfig()).not.toContainEqual(expect.objectContaining({ name: "old" }))
})

it("keeps migrated fields and the removed provider recovery identifier", async () => {
	const { context, manager, read } = await recoveryStore()
	vi.mocked(context.globalState.get).mockImplementation((key) => (key === "rateLimitSeconds" ? 7 : undefined))
	await manager.initialize()
	expect(envelope.parse(JSON.parse(read())).apiConfigs.old).toMatchObject({
		apiProvider: "removed-provider",
		apiKey: "recovery-key",
		rateLimitSeconds: 7,
	})
})

it.each(["update", "delete", "rename"] as const)(
	"persists a cloud %s of a removed-provider entry",
	async (operation) => {
		const { manager, read } = await recoveryStore()
		await manager.initialize()
		const cloud = { id: "old-id", apiProvider: providerIdentifiers.openai, apiModelId: "cloud-model" }
		await manager.syncCloudProfiles(
			operation === "delete" ? {} : { [operation === "rename" ? "renamed" : "old"]: cloud },
		)
		const saved = envelope.parse(JSON.parse(read())).apiConfigs
		if (operation !== "update") expect(saved.old).toBeUndefined()
		if (operation !== "delete") expect(saved[operation === "rename" ? "renamed" : "old"]).toMatchObject(cloud)
	},
)

it.each(["unreadable", "json", "envelope"] as const)(
	"rejects saves and imports with %s recovery storage",
	async (kind) => {
		const { context, manager, read } = await recoveryStore()
		await manager.initialize()
		const raw = kind === "json" ? "broken-json" : kind === "envelope" ? "{}" : read()
		vi.mocked(context.secrets.get).mockImplementation(async () => {
			if (kind === "unreadable") throw new Error("locked")
			return raw
		})
		vi.mocked(context.secrets.store).mockClear()
		await expect(manager.saveConfig("new", { apiProvider: providerIdentifiers.openai })).rejects.toThrow()
		await expect(
			manager.import({
				currentApiConfigName: "new",
				apiConfigs: { new: { id: "new", apiProvider: providerIdentifiers.openai } },
			}),
		).rejects.toThrow()
		expect(context.secrets.store).not.toHaveBeenCalled()
	},
)

it.each(["save", "cloud-create", "cloud-rename", "cloud-relocate"] as const)(
	"rejects a hidden-name collision during %s",
	async (operation) => {
		const context = makeExtensionContext()
		let raw = JSON.stringify({
			currentApiConfigName: "source",
			cloudProfileIds: ["cloud-id"],
			apiConfigs: {
				source: { id: "source-id", apiProvider: providerIdentifiers.openai, openAiApiKey: "source-key" },
				cloud: { id: "cloud-id", apiProvider: providerIdentifiers.openai },
				...(operation === "cloud-relocate"
					? { work: { id: "local-id", apiProvider: providerIdentifiers.openai, openAiApiKey: "local-key" } }
					: {}),
				[operation === "cloud-relocate" ? "work_local" : "work"]: {
					id: "hidden-id",
					apiProvider: providerIdentifiers.openai,
					openAiBaseUrl: 42,
					openAiApiKey: "recovery-key",
				},
			},
		})
		vi.mocked(context.secrets.get).mockImplementation(async () => raw)
		vi.mocked(context.secrets.store).mockImplementation(async (_key, value) => {
			raw = value
		})
		const manager = new ProviderSettingsManager(context)
		await manager.initialize()
		const before = raw
		vi.mocked(context.secrets.store).mockClear()
		const next = {
			id: operation === "cloud-create" ? "new-cloud-id" : "cloud-id",
			apiProvider: providerIdentifiers.openai,
		}
		const writing =
			operation === "save" ? manager.saveConfig("work", next) : manager.syncCloudProfiles({ work: next })
		await expect(writing).rejects.toThrow("A profile with this name exists but did not load")
		expect(context.secrets.store).not.toHaveBeenCalled()
		expect(raw).toBe(before)
	},
)
