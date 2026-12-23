import { providerIdentifiers, type ProviderSettings } from "@roo-code/types"
import { ContextProxy } from "../ContextProxy"
import { ProviderSettingsManager } from "../ProviderSettingsManager"
import { ACTIVE_PROVIDER_SECRET_KEY, LEGACY_PROVIDER_PROFILES_SECRET_KEY } from "../activeProviderSettings"
import { makeExtensionContext } from "../../../test-utils/vscode"

function deferred() {
	let release = () => {}
	let reject = (_error: unknown) => {}
	const promise = new Promise<void>((resolve, fail) => {
		release = resolve
		reject = fail
	})
	return { promise, release, reject }
}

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
	const profile = { apiProvider: providerIdentifiers.openai, openAiApiKey: "original-key" }
	await proxy.setProviderSettings(profile, "work")
	const peer = new ContextProxy(context)
	await peer.initialize()
	return { proxy, peer, context, secrets, profile }
}

it("keeps an unfinished active store fenced until it settles", async () => {
	const { proxy, peer, context, secrets, profile } = await setup()
	const writing = deferred()
	const stored = deferred()
	const original = secrets.get(ACTIVE_PROVIDER_SECRET_KEY)
	let first = true
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		if (key === ACTIVE_PROVIDER_SECRET_KEY && first) {
			first = false
			writing.release()
			await stored.promise
		}
		secrets.set(key, value)
	})
	vi.useFakeTimers()
	const operation = async (commit: (values: ProviderSettings, name?: string) => Promise<void>) => {
		await commit({ ...profile, apiModelId: "new-model" }, "work")
	}
	const pendingMutation = proxy.withProviderSettingsMutation(operation)
	const mutation = pendingMutation.then(
		() => undefined,
		(error: unknown) => error,
	)
	let resetFinished = false
	let reset: Promise<void> | undefined
	try {
		await writing.promise
		reset = peer.resetAllState().then(() => {
			resetFinished = true
		})
		await vi.advanceTimersByTimeAsync(10_000)
		expect(resetFinished).toBe(false)
		expect(secrets.get(ACTIVE_PROVIDER_SECRET_KEY)).toBe(original)
		stored.release()
		expect(await mutation).toBeUndefined()
		await reset
		expect(peer.getProviderSettings()).toEqual({})
	} finally {
		stored.release()
		await Promise.allSettled([mutation, reset])
		vi.useRealTimers()
	}
})

it("keeps a blocked local manager queue outside the shared cleanup fence", async () => {
	const { peer, context, secrets, profile } = await setup()
	const manager = new ProviderSettingsManager(context)
	await manager.initialize()
	await manager.saveConfig("work", profile)
	const reading = deferred()
	const blocked = deferred()
	let first = true
	vi.mocked(context.secrets.get).mockImplementation(async (key) => {
		if (key === LEGACY_PROVIDER_PROFILES_SECRET_KEY && first) {
			first = false
			reading.release()
			await blocked.promise
		}
		return secrets.get(key)
	})
	const read = manager.hasConfig("work")
	await reading.promise
	const resetting = manager.resetAllConfigs()
	let changed = false
	const writing = peer.withProviderSettingsMutation(async (commit) => {
		await commit({ ...profile, apiModelId: "peer-model" }, "work")
		changed = true
	})
	try {
		await vi.waitFor(
			() => {
				expect(changed).toBe(true)
			},
			{ timeout: 500 },
		)
		expect(peer.getProviderSettings().apiModelId).toBe("peer-model")
	} finally {
		blocked.release()
		await Promise.allSettled([read, resetting, writing])
	}
})
