import { providerIdentifiers } from "@roo-code/types/provider-identifiers"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { ContextProxy } from "../ContextProxy"

vi.mock("vscode", () => ({ ExtensionMode: { Development: 1, Production: 2, Test: 3 } }))

async function setup() {
	const context = makeExtensionContext()
	const storedSecrets = new Map<string, string>()
	const storedState = new Map<string, unknown>()
	vi.mocked(context.globalState.get).mockImplementation((key) => storedState.get(key))
	const store = vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		storedSecrets.set(key, value)
	})
	const remove = vi.mocked(context.secrets.delete).mockImplementation(async (key) => {
		storedSecrets.delete(key)
	})
	vi.mocked(context.secrets.get).mockImplementation(async (key) => storedSecrets.get(key))
	const update = vi.mocked(context.globalState.update).mockImplementation(async (key, value) => {
		if (value === undefined) storedState.delete(key)
		else storedState.set(key, value)
	})
	const proxy = new ContextProxy(context)
	await proxy.initialize()
	await proxy.setValues({
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://old.example/v1",
		openAiApiKey: "old-key",
		openRouterImageApiKey: "global-key",
	})
	const replacement = {
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://new.example/v1",
		openAiApiKey: "new-key",
	}
	return { proxy, context, storedSecrets, storedState, store, remove, update, replacement }
}

describe("provider credential switch ordering", () => {
	it.each([undefined, "new-key"])(
		"never carries the old key into the replacement profile: %s",
		async (openAiApiKey) => {
			const { proxy, replacement, storedSecrets } = await setup()
			await proxy.setProviderSettings({ ...replacement, openAiApiKey })
			expect(proxy.getProviderSettings()).toMatchObject({
				openAiBaseUrl: replacement.openAiBaseUrl,
				openAiApiKey,
			})
			expect(storedSecrets.get("openAiApiKey")).toBe(openAiApiKey)
			expect(proxy.getSecret("openRouterImageApiKey")).toBe("global-key")
		},
	)
	it("does not restore the old key after a replacement store fails", async () => {
		const { proxy, context, replacement, storedSecrets, store } = await setup()
		store.mockImplementation(async (key, value) => {
			if (key === "openAiApiKey") throw new Error("store unavailable")
			storedSecrets.set(key, value)
		})
		await expect(proxy.setProviderSettings(replacement)).rejects.toThrow()
		expect(proxy.getProviderSettings().openAiApiKey).toBeUndefined()
		expect(storedSecrets.has("openAiApiKey")).toBe(false)
		expect(proxy.getSecret("openRouterImageApiKey")).toBe("global-key")
		const restarted = new ContextProxy(context)
		await restarted.initialize()
		expect(restarted.getProviderSettings().openAiApiKey).toBeUndefined()
	})
	it("keeps the old destination if deleting a replaced key fails", async () => {
		const { proxy, replacement, remove, store } = await setup()
		store.mockClear()
		remove.mockImplementation(async (key) => {
			if (key === "openAiApiKey") throw new Error("delete unavailable")
		})
		await expect(proxy.setProviderSettings(replacement)).rejects.toThrow()
		expect(proxy.getProviderSettings()).toMatchObject({
			openAiBaseUrl: "https://old.example/v1",
			openAiApiKey: "old-key",
		})
		expect(store).not.toHaveBeenCalled()
	})
	it("does not install replacement keys when a destination write fails", async () => {
		const { proxy, replacement, update, store } = await setup()
		store.mockClear()
		update.mockImplementation(async (key) => {
			if (key === "openAiBaseUrl") throw new Error("state unavailable")
		})
		await expect(proxy.setProviderSettings(replacement)).rejects.toThrow()
		expect(store).not.toHaveBeenCalled()
		expect(proxy.getSecret("openAiApiKey")).toBeUndefined()
	})
	it("waits for the destination write before publishing a replacement key", async () => {
		const { proxy, replacement, update, storedSecrets } = await setup()
		let release: (() => void) | undefined
		let reached: (() => void) | undefined
		const entered = new Promise<void>((resolve) => {
			reached = resolve
		})
		const blocked = new Promise<void>((resolve) => {
			release = resolve
		})
		update.mockImplementation(async (key) => {
			if (key === "openAiBaseUrl") {
				reached?.()
				await blocked
			}
		})
		const switching = proxy.setProviderSettings(replacement)
		await entered
		try {
			expect(proxy.getSecret("openAiApiKey")).toBeUndefined()
			expect(storedSecrets.has("openAiApiKey")).toBe(false)
		} finally {
			release?.()
		}
		await switching
		expect(proxy.getProviderSettings()).toMatchObject(replacement)
	})
	it("serializes two profile switches while a key store is delayed", async () => {
		const { proxy, replacement, store, storedSecrets } = await setup()
		let release: (() => void) | undefined
		let reached: (() => void) | undefined
		const entered = new Promise<void>((resolve) => {
			reached = resolve
		})
		const blocked = new Promise<void>((resolve) => {
			release = resolve
		})
		store.mockImplementation(async (key, value) => {
			if (key === "openAiApiKey" && value === "new-key") {
				reached?.()
				await blocked
			}
			storedSecrets.set(key, value)
		})
		const first = proxy.setProviderSettings(replacement)
		await entered
		const second = proxy.setProviderSettings({
			...replacement,
			openAiBaseUrl: "https://third.example/v1",
			openAiApiKey: "third-key",
		})
		try {
			expect(proxy.getProviderSettings()).toMatchObject(replacement)
		} finally {
			release?.()
		}
		await Promise.all([first, second])
		expect(proxy.getProviderSettings()).toMatchObject({
			openAiBaseUrl: "https://third.example/v1",
			openAiApiKey: "third-key",
		})
		expect(storedSecrets.get("openAiApiKey")).toBe("third-key")
	})
})
