import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { providerIdentifiers } from "@roo-code/types"
import { ContextProxy } from "../ContextProxy"
import { ACTIVE_PROVIDER_SECRET_KEY, getActiveProviderSecretKey } from "../activeProviderSettings"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { getProviderRevisionPath, readProviderRevision, reserveProviderRevision } from "../providerSettingsLock"

vi.unmock("../providerSettingsLock")
vi.unmock("../activeProviderSettings")
vi.mock("vscode", () => ({
	env: { machineId: "revision-storage-client" },
	ExtensionMode: { Development: 1, Production: 2, Test: 3 },
}))

it.each(["missing", "valid", "unset-namespace", "invalid-json", "invalid-schema"] as const)(
	"reads a %s reservation from real storage",
	async (kind) => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-revision-storage-"))
		const context = makeExtensionContext({ globalStorageUri: makeUri(path.join(root, "new-storage")) })
		const metadata = {
			version: 1,
			namespace: "11111111-1111-4111-8111-111111111111",
			revision: "22222222-2222-4222-8222-222222222222",
		}
		try {
			if (kind !== "missing") {
				await reserveProviderRevision(context, metadata.revision, metadata.namespace)
			}
			if (kind === "unset-namespace")
				await fs.writeFile(
					getProviderRevisionPath(context),
					JSON.stringify({ version: 1, revision: metadata.revision }),
				)
			if (kind === "invalid-json" || kind === "invalid-schema") {
				await fs.writeFile(getProviderRevisionPath(context), kind === "invalid-json" ? "{" : '{"version":2}')
				await expect(readProviderRevision(context)).rejects.toThrow("revision could not be read")
			} else {
				await expect(readProviderRevision(context)).resolves.toEqual(
					kind === "missing"
						? undefined
						: kind === "unset-namespace"
							? { version: 1, revision: metadata.revision }
							: metadata,
				)
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	},
)

it("allocates a fresh namespace without reading an unscoped active record", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-unset-namespace-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	const old = JSON.stringify({
		version: 1,
		values: { apiProvider: providerIdentifiers.openai, openAiApiKey: "old-unscoped-key" },
	})
	const secrets = new Map<string, string>([[ACTIVE_PROVIDER_SECRET_KEY, old]])
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	try {
		await fs.writeFile(
			getProviderRevisionPath(context),
			JSON.stringify({ version: 1, revision: "22222222-2222-4222-8222-222222222222" }),
		)
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		expect(proxy.getSecret("openAiApiKey")).toBeUndefined()
		await proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "new-key" })
		const metadata = await readProviderRevision(context)
		const key = getActiveProviderSecretKey(metadata?.namespace)
		if (key === null) throw new Error("Missing reserved namespace")
		expect(secrets.get(key)).toContain("new-key")
		expect(secrets.get(ACTIVE_PROVIDER_SECRET_KEY)).toBe(old)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})
