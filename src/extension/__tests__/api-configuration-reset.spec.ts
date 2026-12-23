import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import type * as vscode from "vscode"
import { providerIdentifiers } from "@roo-code/types"
import { API } from "../api"
import { ClineProvider } from "../../core/webview/ClineProvider"
import { ContextProxy, ProviderSettingsConflictError } from "../../core/config/ContextProxy"
import { ProviderSettingsManager } from "../../core/config/ProviderSettingsManager"
import {
	getActiveProviderSecretKey,
	LEGACY_PROVIDER_PROFILES_SECRET_KEY,
} from "../../core/config/activeProviderSettings"
import { readProviderRevision } from "../../core/config/providerSettingsLock"
import { makeExtensionContext, makeUri } from "../../test-utils/vscode"
import { makeClineProviderFactory } from "../../test-utils/provider"

vi.unmock("../../core/config/providerSettingsLock")
vi.unmock("../../core/config/activeProviderSettings")
vi.mock("@roo-code/ipc", () => ({ IpcServer: class {} }))
vi.mock("vscode", async (importOriginal) => {
	const actual = await importOriginal<typeof import("vscode")>()
	return { ...actual, env: { ...actual.env, machineId: "api-reset-client" } }
})

async function setup() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-api-reset-"))
	const secrets = new Map<string, string>()
	const contexts = [0, 1].map(() => {
		const context = makeExtensionContext({ globalStorageUri: makeUri(root) })
		vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
		vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
			secrets.set(key, value)
		})
		vi.mocked(context.secrets.delete).mockImplementation(async (key) => {
			secrets.delete(key)
		})
		return context
	})
	const [context, peerContext] = contexts
	const proxy = new ContextProxy(context)
	const peer = new ContextProxy(peerContext)
	const manager = new ProviderSettingsManager(context)
	const original = { apiProvider: providerIdentifiers.openai, openAiApiKey: "original-key" }
	const target = { apiProvider: providerIdentifiers.openai, openAiApiKey: "stale-target-key" }
	await proxy.initialize()
	await proxy.setProviderSettings(original, "work")
	await manager.saveConfig("work", original)
	await manager.saveConfig("target", target)
	await peer.initialize()
	// Configuration storage is real. Webview and task execution are outside this boundary.
	const provider = {
		context,
		on: vi.fn(),
		log: vi.fn(),
		contextProxy: proxy,
		providerSettingsManager: manager,
		setModeConfig: vi.fn(),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
	} as unknown as ClineProvider
	// API only writes to this output channel.
	const output = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
	const api = new API(output, provider, makeClineProviderFactory())
	return { root, secrets, context, peerContext, peer, manager, api, provider }
}

it.each(["global", "named"] as const)("clears active values while a supporting %s write is pending", async (kind) => {
	const { root, secrets, context, peerContext, peer, api } = await setup()
	let release = () => {}
	let entered = () => {}
	const blocked = new Promise<void>((resolve) => {
		release = resolve
	})
	const started = new Promise<void>((resolve) => {
		entered = resolve
	})
	const events: string[] = []
	const metadata = await readProviderRevision(context)
	const activeKey = getActiveProviderSecretKey(metadata?.namespace)
	if (activeKey === null) throw new Error("Missing active namespace")
	if (kind === "global") {
		vi.mocked(context.globalState.update).mockImplementation(async (key, value) => {
			if (key === "timeFormat" && value === "24h") {
				entered()
				await blocked
				events.push("write")
			}
		})
		vi.mocked(peerContext.globalState.update).mockImplementation(async (key, value) => {
			if (key === "timeFormat" && value === undefined) events.push("cleanup")
		})
	} else {
		vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
			if (key === LEGACY_PROVIDER_PROFILES_SECRET_KEY) {
				entered()
				await blocked
				events.push("write")
			}
			secrets.set(key, value)
		})
	}
	const attempt = api
		.setConfiguration({
			currentApiConfigName: "work",
			apiModelId: "new-model",
			...(kind === "global" ? { timeFormat: "24h" } : {}),
		})
		.then(
			() => undefined,
			(error: unknown) => error,
		)
	let resetting: Promise<unknown> | undefined
	let resetFinished = false
	try {
		await started
		resetting = peer.resetAllState().then(
			() => {
				resetFinished = true
			},
			(error: unknown) => error,
		)
		await vi.waitFor(
			() => {
				expect(JSON.parse(secrets.get(activeKey) ?? "null")?.values).toEqual({})
			},
			{ timeout: 1_000 },
		)
		expect(resetFinished).toBe(false)
		release()
		const failure = await attempt
		if (kind === "global") expect(failure).toBeInstanceOf(Error)
		else expect(failure).toBeUndefined()
		expect(await resetting).toBeUndefined()
		const peerManager = new ProviderSettingsManager(peerContext)
		await peerManager.resetAllConfigs()
		expect(secrets.has(LEGACY_PROVIDER_PROFILES_SECRET_KEY)).toBe(false)
		if (kind === "global") expect(events).toEqual(["write", "cleanup"])
		const restarted = new ContextProxy(peerContext)
		await restarted.initialize()
		expect(restarted.getProviderSettings()).toEqual({})
	} finally {
		release()
		await Promise.allSettled([attempt, resetting])
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("waits for activation metadata after a peer reset rejects the active commit", async () => {
	const { root, secrets, context, peerContext, peer, manager, provider } = await setup()
	let releaseLookup = () => {}
	let lookupEntered = () => {}
	let releaseMetadata = () => {}
	let metadataEntered = () => {}
	const lookup = new Promise<void>((resolve) => {
		releaseLookup = resolve
	})
	const lookupStarted = new Promise<void>((resolve) => {
		lookupEntered = resolve
	})
	const metadata = new Promise<void>((resolve) => {
		releaseMetadata = resolve
	})
	const metadataStarted = new Promise<void>((resolve) => {
		metadataEntered = resolve
	})
	let commitSettled = () => {}
	const committed = new Promise<void>((resolve) => {
		commitSettled = resolve
	})
	const commit = provider.contextProxy["commitProviderSettingsUnlocked"].bind(provider.contextProxy)
	provider.contextProxy["commitProviderSettingsUnlocked"] = async (...args) => {
		try {
			return await commit(...args)
		} finally {
			commitSettled()
		}
	}
	const globals = new Map<string, unknown>()
	const listConfig = manager.listConfig.bind(manager)
	vi.spyOn(manager, "listConfig").mockImplementationOnce(async () => {
		const result = await listConfig()
		lookupEntered()
		await lookup
		return result
	})
	vi.mocked(context.globalState.update).mockImplementation(async (key, value) => {
		if (key === "listApiConfigMeta" && value !== undefined) {
			metadataEntered()
			await metadata
		}
		globals.set(key, value)
	})
	vi.mocked(peerContext.globalState.update).mockImplementation(async (key, value) => {
		globals.set(key, value)
	})
	let finished = false
	const attempt = ClineProvider.prototype["activateProviderProfileUnlocked"].call(provider, { name: "target" }).then(
		() => {
			finished = true
		},
		(error: unknown) => {
			finished = true
			return error
		},
	)
	let resetting: Promise<void> | undefined
	try {
		await lookupStarted
		const reservation = await readProviderRevision(peerContext)
		const key = getActiveProviderSecretKey(reservation?.namespace)
		if (key === null) throw new Error("Missing active namespace")
		resetting = peer.resetAllState()
		await vi.waitFor(() => expect(JSON.parse(secrets.get(key) ?? "null")?.values).toEqual({}))
		releaseLookup()
		await metadataStarted
		await committed
		// File-lock release performs I/O after the active promise settles.
		await new Promise((resolve) => setTimeout(resolve, 200))
		expect(finished).toBe(false)
		releaseMetadata()
		expect(await attempt).toBeInstanceOf(ProviderSettingsConflictError)
		await resetting
		expect(globals.get("listApiConfigMeta")).toBeUndefined()
	} finally {
		releaseLookup()
		releaseMetadata()
		await Promise.allSettled([attempt, resetting])
		await fs.rm(root, { recursive: true, force: true })
	}
})
