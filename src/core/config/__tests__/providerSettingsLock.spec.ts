import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { withProviderSettingsLock, readProviderRevision, getProviderRevisionPath } from "../providerSettingsLock"

vi.mock("vscode", () => ({ env: { machineId: "test-client" } }))
vi.unmock("../providerSettingsLock")

it("uses the real shared file lock and creates its storage directory", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-lock-"))
	const directory = path.join(root, "storage")
	const context = makeExtensionContext({ globalStorageUri: makeUri(directory) })
	let release = () => {}
	let entered = () => {}
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const reached = new Promise<void>((resolve) => {
		entered = resolve
	})
	const events: string[] = []
	const first = withProviderSettingsLock(context, async () => {
		events.push("first:start")
		entered()
		await gate
		events.push("first:end")
	})
	let second: Promise<void> | undefined
	try {
		await Promise.race([reached, first])
		second = withProviderSettingsLock(context, async () => {
			events.push("second")
		})
		expect(await fs.stat(path.join(directory, "zoo-active-provider.lock"))).toBeDefined()
		release()
		await Promise.all([first, second])
		expect(events).toEqual(["first:start", "first:end", "second"])
	} finally {
		release()
		await Promise.allSettled([first, ...(second ? [second] : [])])
		await fs.rm(root, { recursive: true, force: true })
	}
})

it.each([false, true])("reads a missing revision safely with backup=%s", async (backup) => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-revision-recovery-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	const revision = "11111111-1111-4111-8111-111111111111"
	try {
		if (backup)
			await fs.writeFile(
				path.join(root, `.${path.basename(getProviderRevisionPath(context))}.bak_1_1.tmp`),
				JSON.stringify({ version: 1, revision }),
			)
		expect(await readProviderRevision(context)).toEqual(backup ? { version: 1, revision } : undefined)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})
