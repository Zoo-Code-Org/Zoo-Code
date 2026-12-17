import { providerIdentifiers, type ProviderSettings } from "@roo-code/types"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { ContextProxy } from "../ContextProxy"
import { ACTIVE_PROVIDER_SECRET_KEY, loadActiveProviderSettings } from "../activeProviderSettings"

vi.mock("vscode", () => ({ ExtensionMode: { Development: 1, Production: 2, Test: 3 } }))

async function setup() {
	const context = makeExtensionContext()
	const secrets = new Map<string, string>()
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	const proxy = new ContextProxy(context)
	await proxy.initialize()
	return { proxy, context, secrets }
}

const profiles: ProviderSettings[] = [
	{ apiProvider: providerIdentifiers.openai, openAiBaseUrl: "https://a.example/v1", openAiApiKey: "key-a" },
	{ apiProvider: providerIdentifiers.openai, openAiBaseUrl: "https://b.example/v1", openAiApiKey: "key-b" },
	{ apiProvider: providerIdentifiers.ollama, ollamaBaseUrl: "http://localhost:11434" },
]

describe("active provider snapshot contract", () => {
	it.each(profiles.flatMap((source, i) => profiles.map((target, j) => ({ source, target, i, j }))))(
		"a complete replacement never inherits credentials ($i -> $j)",
		async ({ source, target, i, j }) => {
			const { proxy, context } = await setup()
			await proxy.setValues({ codeIndexOpenAiKey: "index-key", openRouterImageApiKey: "image-key" })
			await proxy.setProviderSettings(source, `source-${i}`)
			await proxy.setProviderSettings(target, `target-${j}`)
			const fresh = new ContextProxy(context)
			await fresh.initialize()
			for (const reader of [proxy, fresh]) {
				expect(reader.getProviderSettings().openAiApiKey).toBe(target.openAiApiKey)
				expect(reader.getProviderSettings().openAiBaseUrl).toBe(target.openAiBaseUrl)
				expect(reader.getGlobalState("currentApiConfigName")).toBe(`target-${j}`)
				expect(reader.getSecret("codeIndexOpenAiKey")).toBe("index-key")
				expect(reader.getSecret("openRouterImageApiKey")).toBe("image-key")
			}
			await fresh.setProviderSettings(source, `source-${i}`)
			expect(fresh.getProviderSettings().openAiApiKey).toBe(source.openAiApiKey)
			expect(fresh.getProviderSettings().openAiBaseUrl).toBe(source.openAiBaseUrl)
			expect(context.globalState.update).not.toHaveBeenCalledWith("openAiApiKey", expect.anything())
		},
	)

	it.each(["reject", "pending"])("publishes only an acknowledged record: %s", async (outcome) => {
		const { proxy, context } = await setup()
		await proxy.setProviderSettings(profiles[0], "original")
		let release = () => {}
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		vi.mocked(context.secrets.store).mockImplementationOnce(async () => {
			await gate
			if (outcome === "reject") throw new Error("storage unavailable")
		})
		const write = proxy.setProviderSettings(profiles[1], "replacement")
		const settled = write.then(
			() => "ok",
			() => "failed",
		)
		try {
			await vi.waitFor(() => expect(context.secrets.store).toHaveBeenCalledTimes(2))
			expect(proxy.getProviderSettings().openAiApiKey).toBe("key-a")
			expect(proxy.getGlobalState("currentApiConfigName")).toBe("original")
		} finally {
			release()
		}
		const result = await settled
		expect(result).toBe(outcome === "reject" ? "failed" : "ok")
		expect(proxy.getProviderSettings().openAiApiKey).toBe(outcome === "reject" ? "key-a" : "key-b")
	})

	it("rejects unbound credentials and accepts an explicit keyless provider", async () => {
		const { proxy, context } = await setup()
		vi.mocked(context.secrets.store).mockClear()
		await expect(proxy.setProviderSettings({ openAiApiKey: "orphan" })).rejects.toThrow("without a provider")
		expect(context.secrets.store).not.toHaveBeenCalled()
		await proxy.setProviderSettings(profiles[2], "keyless")
		expect(proxy.getProviderSettings().apiProvider).toBe(providerIdentifiers.ollama)
	})

	it.each(["broken", JSON.stringify({ version: 2, values: profiles[0] })])(
		"rejects invalid current records",
		async (raw) => {
			const { context, secrets } = await setup()
			secrets.set(ACTIVE_PROVIDER_SECRET_KEY, raw)
			expect((await loadActiveProviderSettings(context.secrets)).status).toBe("invalid")
		},
	)
})
