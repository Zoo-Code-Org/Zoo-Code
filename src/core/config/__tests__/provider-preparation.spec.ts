import { providerIdentifiers, type ProviderSettings } from "@roo-code/types"
import { ContextProxy } from "../ContextProxy"
import { ProviderSettingsManager } from "../ProviderSettingsManager"
import { ACTIVE_PROVIDER_SECRET_KEY, LEGACY_PROVIDER_PROFILES_SECRET_KEY } from "../activeProviderSettings"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { replaceProviderSettings } from "../../../test-utils/providerSettings"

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
	await replaceProviderSettings(proxy, profile, "work")
	const peer = new ContextProxy(context)
	await peer.initialize()
	return { proxy, peer, context, secrets, profile }
}

it.each(["resolve", "reject", "late-resolve", "late-reject"] as const)(
	"settles prepared lookup %s without a late operation or timer",
	async (outcome) => {
		const { proxy, peer, context, profile } = await setup()
		const ready = deferred()
		const lookup = deferred()
		const operation = vi.fn(async (commit: (values: ProviderSettings, name?: string) => Promise<void>) => {
			await commit({ ...profile, apiModelId: "new-model" }, "work")
		})
		const prepare = vi.fn(async () => {
			ready.release()
			await lookup.promise
			return { intent: { kind: "edit" } as const, operation }
		})
		let settled = false
		vi.useFakeTimers()
		const attempt = proxy.withProviderSettingsMutation({ prepare }).then(
			() => {
				settled = true
				return undefined
			},
			(error: unknown) => {
				settled = true
				return error
			},
		)
		try {
			await ready.promise
			if (outcome.startsWith("late-")) {
				await vi.advanceTimersByTimeAsync(5_000)
				expect(settled).toBe(true)
				const error = await attempt
				expect(error).toBeInstanceOf(Error)
				expect(error instanceof Error && error.message).toContain("5 seconds")
				await peer.resetAllState()
				vi.mocked(context.secrets.store).mockClear()
			} else await vi.advanceTimersByTimeAsync(4_000)
			if (outcome.endsWith("reject")) lookup.reject(new Error("lookup failed"))
			else lookup.release()
			await Promise.allSettled([prepare.mock.results[0].value])
			await vi.advanceTimersByTimeAsync(0)
			const error = await attempt
			if (outcome === "resolve") {
				expect(error).toBeUndefined()
				expect(proxy.getProviderSettings().apiModelId).toBe("new-model")
				expect(operation).toHaveBeenCalledOnce()
			} else {
				expect(error).toBeInstanceOf(Error)
				expect(operation).not.toHaveBeenCalled()
				if (outcome === "reject") {
					expect(error instanceof Error && error.message).toBe("lookup failed")
					await replaceProviderSettings(proxy, profile, "work")
				} else {
					expect(context.secrets.store).not.toHaveBeenCalled()
					expect(peer.getProviderSettings()).toEqual({})
				}
			}
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			lookup.release()
			await attempt
			vi.useRealTimers()
		}
	},
)

it.each([false, true])("bounds a raw-name eligibility read before the operation, prepared=%s", async (prepared) => {
	const { proxy, peer, context, secrets, profile } = await setup()
	const ready = deferred()
	const lookup = deferred()
	const preparing = deferred()
	const prepareStarted = deferred()
	vi.mocked(context.secrets.get).mockImplementation(async (key) => {
		if (key === LEGACY_PROVIDER_PROFILES_SECRET_KEY) {
			ready.release()
			await lookup.promise
		}
		return secrets.get(key)
	})
	const operation = vi.fn(async () => {})
	const intent = { kind: "create", name: "new", profile } as const
	vi.useFakeTimers()
	let settled = false
	const pending = prepared
		? proxy.withProviderSettingsMutation({
				prepare: async () => {
					prepareStarted.release()
					await preparing.promise
					return { intent, operation }
				},
			})
		: proxy.withProviderSettingsMutation(operation, intent)
	const attempt = pending.then(
		() => {
			settled = true
			return undefined
		},
		(error: unknown) => {
			settled = true
			return error
		},
	)
	try {
		if (prepared) {
			await prepareStarted.promise
			await vi.advanceTimersByTimeAsync(4_000)
			preparing.release()
		}
		await ready.promise
		await vi.advanceTimersByTimeAsync(prepared ? 1_000 : 5_000)
		expect(settled).toBe(true)
		expect(await attempt).toBeInstanceOf(Error)
		await peer.resetAllState()
		lookup.release()
		await vi.advanceTimersByTimeAsync(0)
		expect(operation).not.toHaveBeenCalled()
		expect(peer.getProviderSettings()).toEqual({})
		expect(vi.getTimerCount()).toBe(0)
	} finally {
		preparing.release()
		lookup.release()
		await attempt
		vi.useRealTimers()
	}
})

it("uses one deadline across successive preparation reads", async () => {
	const { proxy } = await setup()
	const first = deferred()
	const second = deferred()
	const ready = deferred()
	const readingSecond = deferred()
	const operation = vi.fn(async () => {})
	vi.useFakeTimers()
	let settled = false
	const prepare = vi.fn(async () => {
		ready.release()
		await first.promise
		readingSecond.release()
		await second.promise
		return { intent: { kind: "edit" } as const, operation }
	})
	const attempt = proxy.withProviderSettingsMutation({ prepare }).then(
		() => {
			settled = true
			return undefined
		},
		(error: unknown) => {
			settled = true
			return error
		},
	)
	try {
		await ready.promise
		await vi.advanceTimersByTimeAsync(4_000)
		first.release()
		await readingSecond.promise
		await vi.advanceTimersByTimeAsync(1_000)
		expect(settled).toBe(true)
		expect(await attempt).toBeInstanceOf(Error)
		second.release()
		await prepare.mock.results[0].value
		await vi.advanceTimersByTimeAsync(0)
		expect(operation).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	} finally {
		first.release()
		second.release()
		await attempt
		vi.useRealTimers()
	}
})

it.each([false, true])("keeps a pending store fenced past the lookup deadline, prepared=%s", async (prepared) => {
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
	const pendingMutation = prepared
		? proxy.withProviderSettingsMutation({
				prepare: async () => ({ intent: { kind: "edit" } as const, operation }),
			})
		: proxy.withProviderSettingsMutation(operation)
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
