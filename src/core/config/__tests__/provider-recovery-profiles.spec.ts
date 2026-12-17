import { z } from "zod"
import { providerIdentifiers } from "@roo-code/types"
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
	expect(envelope.parse(JSON.parse(raw)).apiConfigs.old).toEqual(recovery)
	await manager.saveConfig("new", { apiProvider: providerIdentifiers.openai, openAiApiKey: "new-key" })
	const saved = envelope.parse(JSON.parse(raw)).apiConfigs
	expect(saved.old).toEqual(recovery)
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
		const imported = { id: "new-work", apiProvider: providerIdentifiers.openai, openAiApiKey: "new-work-key" }
		await manager.import({ currentApiConfigName: "work", apiConfigs: { work: imported } }, replace ? ["work"] : [])
		const stored = envelope.parse(JSON.parse(raw)).apiConfigs
		expect(stored.work).toEqual(replace ? imported : work)
		expect(stored.other).toEqual(other)
	},
)
