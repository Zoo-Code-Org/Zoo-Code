import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { providerIdentifiers } from "@roo-code/types"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { ContextProxy, ProviderSettingsConflictError } from "../ContextProxy"
import { ACTIVE_PROVIDER_SECRET_KEY } from "../activeProviderSettings"

vi.unmock("../providerSettingsLock")
vi.mock("vscode", () => ({ ExtensionMode: { Development: 1, Production: 2, Test: 3 } }))

it("holds the real file lock across the active-record read, store, and stale-writer check", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-cas-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	const secrets = new Map<string, string>()
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	const store = vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	const original = {
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://original.example/v1",
		openAiApiKey: "original-key",
	}
	const replacement = {
		...original,
		openAiBaseUrl: "https://replacement.example/v1",
		openAiApiKey: "replacement-key",
	}
	const first = new ContextProxy(context)
	await first.initialize()
	await first.setProviderSettings(original, "original")
	const second = new ContextProxy(context)
	await second.initialize()
	let release = () => {}
	let entered = () => {}
	const pending = new Promise<void>((resolve) => {
		release = resolve
	})
	const reached = new Promise<void>((resolve) => {
		entered = resolve
	})
	store.mockImplementation(async (key, value) => {
		if (key === ACTIVE_PROVIDER_SECRET_KEY) {
			entered()
			await pending
		}
		secrets.set(key, value)
	})
	const writing = first.setProviderSettings(replacement, "replacement")
	let competing: Promise<unknown> | undefined
	try {
		await reached
		expect((await fs.stat(path.join(root, "zoo-active-provider.lock"))).isDirectory()).toBe(true)
		let settled = false
		competing = second.setProviderSettings(original, "competing").then(
			() => {
				settled = true
				return undefined
			},
			(error: unknown) => {
				settled = true
				return error
			},
		)
		// Let the competing call reach the lock while the first store is blocked.
		await new Promise<void>((resolve) => setTimeout(resolve, 25))
		expect(settled).toBe(false)
		release()
		await writing
		expect(await competing).toBeInstanceOf(ProviderSettingsConflictError)
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		expect(fresh.getProviderSettings()).toMatchObject(replacement)
		expect(fresh.getGlobalState("currentApiConfigName")).toBe("replacement")
		expect(store.mock.calls.filter(([key]) => key === ACTIVE_PROVIDER_SECRET_KEY)).toHaveLength(2)
	} finally {
		release()
		await Promise.allSettled([writing, competing])
		await fs.rm(root, { recursive: true, force: true })
	}
})
