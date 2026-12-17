import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { getProviderRevisionPath, readProviderRevision, reserveProviderRevision } from "../providerSettingsLock"

vi.unmock("../providerSettingsLock")
vi.mock("vscode", () => ({ env: { machineId: "revision-storage-client" } }))

it.each(["missing", "valid", "invalid-json", "invalid-schema"] as const)(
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
			if (kind === "invalid-json" || kind === "invalid-schema") {
				await fs.writeFile(getProviderRevisionPath(context), kind === "invalid-json" ? "{" : '{"version":2}')
				await expect(readProviderRevision(context)).rejects.toThrow("revision could not be read")
			} else {
				await expect(readProviderRevision(context)).resolves.toEqual(kind === "missing" ? undefined : metadata)
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	},
)
