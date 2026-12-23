import { replaceProviderSettings } from "../../../test-utils/providerSettings"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { providerIdentifiers } from "@roo-code/types"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { ContextProxy } from "../ContextProxy"

import { getProviderRevisionPath } from "../providerSettingsLock"
import * as jsonWriter from "../../../utils/safeWriteJson"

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

it("fails closed on a corrupt revision and repairs it through explicit reset", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-provider-repair-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	const secrets = new Map<string, string>()
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	try {
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		await replaceProviderSettings(proxy, {
			apiProvider: providerIdentifiers.openai,
			openAiApiKey: "fabricated-secret",
		})
		await fs.writeFile(getProviderRevisionPath(context), "corrupt fabricated-secret")
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		expect(fresh.getSecret("openAiApiKey")).toBeUndefined()
		await expect(replaceProviderSettings(fresh, { apiProvider: providerIdentifiers.openai })).rejects.toThrow(
			"revision could not be read",
		)
		await expect(fresh.resetAllState()).resolves.toBeUndefined()
		expect(fresh.getSecret("openAiApiKey")).toBeUndefined()
		await expect(
			replaceProviderSettings(fresh, { apiProvider: providerIdentifiers.openai }),
		).resolves.toBeUndefined()
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("does not store a reset record when reserving its revision fails", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-reservation-failure-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	vi.mocked(context.secrets.get).mockResolvedValue(undefined)
	let restoreReservation = () => {}
	try {
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		const actual = jsonWriter.safeWriteJson
		const reservation = vi.spyOn(jsonWriter, "safeWriteJson").mockImplementation(async (file, data, options) => {
			if (file === getProviderRevisionPath(context)) throw new Error("revision write failed")
			return actual(file, data, options)
		})
		restoreReservation = () => reservation.mockRestore()
		await expect(proxy.resetAllState()).rejects.toThrow()
		expect(context.secrets.store).not.toHaveBeenCalled()
		expect(reservation).toHaveBeenCalledWith(
			getProviderRevisionPath(context),
			expect.objectContaining({ version: 1 }),
		)
	} finally {
		restoreReservation()
		await fs.rm(root, { recursive: true, force: true })
	}
})

it.each(["missing", "corrupt"])("keeps the known namespace during reset when metadata is %s", async (damage) => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-reset-known-domain-"))
	const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
	const secrets = new Map<string, string>()
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	try {
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		await replaceProviderSettings(proxy, { apiProvider: providerIdentifiers.openai, openAiApiKey: "erasure-key" })
		const namespace = proxy["activeProviderNamespace"]
		const file = getProviderRevisionPath(context)
		if (damage === "missing") await fs.unlink(file)
		else await fs.writeFile(file, "corrupt")
		await proxy.resetAllState()
		expect(proxy["activeProviderNamespace"]).toBe(namespace)
		expect([...secrets.values()].some((record) => record.includes("erasure-key"))).toBe(false)
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		expect(fresh.getProviderSettings().openAiApiKey).toBeUndefined()
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})
