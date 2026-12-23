import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { getProviderRevisionPath, readProviderRevision } from "../providerSettingsLock"

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>()
	return { ...actual, readFile: vi.fn(actual.readFile) }
})
vi.unmock("../providerSettingsLock")
vi.mock("vscode", () => ({ env: { machineId: "test-client" } }))

it("rereads a revision committed between ENOENT and an empty recovery scan", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-revision-reread-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	const file = getProviderRevisionPath(context)
	const revision = {
		version: 1,
		namespace: "11111111-1111-4111-8111-111111111111",
		revision: "22222222-2222-4222-8222-222222222222",
	}
	const reading = vi.mocked(fs.readFile).mockImplementationOnce(async () => {
		await fs.writeFile(file, JSON.stringify(revision))
		throw Object.assign(new Error("Initial read missed the file"), { code: "ENOENT" })
	})
	try {
		await expect(readProviderRevision(context)).resolves.toEqual(revision)
	} finally {
		reading.mockRestore()
		await fs.rm(root, { recursive: true, force: true })
	}
})
