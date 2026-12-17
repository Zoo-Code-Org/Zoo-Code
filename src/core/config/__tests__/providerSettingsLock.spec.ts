import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { withProviderSettingsLock } from "../providerSettingsLock"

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
	try {
		await reached
		const second = withProviderSettingsLock(context, async () => {
			events.push("second")
		})
		expect(await fs.stat(path.join(directory, "zoo-active-provider.lock"))).toBeDefined()
		release()
		await Promise.all([first, second])
		expect(events).toEqual(["first:start", "first:end", "second"])
	} finally {
		release()
		await first
		await fs.rm(root, { recursive: true, force: true })
	}
})
