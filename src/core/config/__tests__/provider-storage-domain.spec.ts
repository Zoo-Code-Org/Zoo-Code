import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { providerIdentifiers } from "@roo-code/types"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { ContextProxy } from "../ContextProxy"

vi.unmock("../activeProviderSettings")
vi.unmock("../providerSettingsLock")
vi.mock("vscode", () => ({
	env: {
		get machineId() {
			return "test-client"
		},
	},
	ExtensionMode: { Development: 1, Production: 2, Test: 3 },
}))

it("keeps separate host roots independent when the client SecretStorage is shared", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-hosts-"))
	const secrets = new Map<string, string>()
	function host(name: string) {
		const context = makeExtensionContext({ globalStorageUri: makeUri(path.join(root, name)) })
		vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
		vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
			secrets.set(key, value)
		})
		return { context, proxy: new ContextProxy(context) }
	}
	try {
		const a = host("local")
		const b = host("remote")
		await a.proxy.initialize()
		await a.proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "local-key" })
		await b.proxy.initialize()
		await b.proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "remote-key" })
		const freshA = new ContextProxy(a.context)
		await freshA.initialize()
		expect(freshA.getSecret("openAiApiKey")).toBe("local-key")
		const freshB = new ContextProxy(b.context)
		await freshB.initialize()
		expect(freshB.getSecret("openAiApiKey")).toBe("remote-key")
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("keeps clients on one host root independent when their SecretStorage differs", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-clients-"))
	const vscode = await import("vscode")
	const identity = vi.spyOn(vscode.env, "machineId", "get")
	function client() {
		const secrets = new Map<string, string>()
		const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
		vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
		vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
			secrets.set(key, value)
		})
		return { context, proxy: new ContextProxy(context) }
	}
	try {
		identity.mockReturnValue("client-a")
		const a = client()
		await a.proxy.initialize()
		await a.proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "client-a-key" })
		identity.mockReturnValue("client-b")
		const b = client()
		await b.proxy.initialize()
		await b.proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "client-b-key" })
		identity.mockReturnValue("client-a")
		const freshA = new ContextProxy(a.context)
		await freshA.initialize()
		expect(freshA.getSecret("openAiApiKey")).toBe("client-a-key")
		identity.mockReturnValue("client-b")
		const freshB = new ContextProxy(b.context)
		await freshB.initialize()
		expect(freshB.getSecret("openAiApiKey")).toBe("client-b-key")
	} finally {
		identity.mockRestore()
		await fs.rm(root, { recursive: true, force: true })
	}
})
