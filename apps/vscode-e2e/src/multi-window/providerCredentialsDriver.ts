import * as assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import * as vscode from "vscode"
import { providerIdentifiers, type RooCodeAPI, type ProviderSettings } from "@roo-code/types"
import { waitFor } from "../suite/utils"
import { writePhaseResult, serializePhaseError } from "../restart/phaseProtocol"

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null
}

/** Read the real proxy used by code indexing and settings writes, without replacing its storage. */
function getContextProxy(api: RooCodeAPI) {
	const owner: unknown = Reflect.get(api, "sidebarProvider")
	assert.ok(isRecord(owner))
	const proxy = owner["contextProxy"]
	assert.ok(isRecord(proxy))
	return proxy
}

async function refreshGlobalSecrets(api: RooCodeAPI) {
	const proxy = getContextProxy(api)
	const refresh = proxy["refreshSecrets"]
	assert.equal(typeof refresh, "function")
	if (typeof refresh === "function") await Reflect.apply(refresh, proxy, [])
}

async function rejectStaleModelEdit(api: RooCodeAPI) {
	const proxy = getContextProxy(api)
	const update = proxy["updateGlobalState"]
	assert.equal(typeof update, "function")
	if (typeof update === "function") {
		await assert.rejects(async () => Reflect.apply(update, proxy, ["modelTemperature", 0]), /another window/)
	}
}

export async function activate(context: vscode.ExtensionContext) {
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
	if (!folder) return
	const role = path.basename(folder)
	if (!["a", "b", "c", "d"].includes(role)) return
	const results = path.join(path.dirname(folder), "results")
	const roleResults = path.join(results, role)
	const ready = (name: string) => path.join(results, name)
	const exists = async (file: string) =>
		fs.access(file).then(
			() => true,
			() => false,
		)
	const wait = async (name: string, interval = 100) =>
		waitFor(() => exists(ready(name)), { timeout: 80_000, interval })
	let quitting = false
	const timer = setInterval(() => {
		void exists(ready("shutdown"))
			.then(async (shutdown) => {
				if (shutdown && !quitting) {
					quitting = true
					await vscode.commands.executeCommand("workbench.action.quit")
				}
			})
			.catch((error) => console.error("Multi-window shutdown failed", error))
	}, 200)
	context.subscriptions.push({ dispose: () => clearInterval(timer) })
	const originalFetch = globalThis.fetch
	try {
		const extension = vscode.extensions.getExtension<RooCodeAPI>("ZooCodeOrganization.zoo-code")
		assert.ok(extension)
		const api = await extension.activate()
		const requests: { url: string; body: string; authorization: string | null }[] = []
		const origins = new Set(["https://window-a.example.invalid", "https://window-b.example.invalid"])
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
			if (!origins.has(new URL(url).origin)) return originalFetch(input, init)
			if (!new URL(url).pathname.endsWith("/chat/completions")) return Response.json({ data: [] })
			const request = new Request(input, init)
			requests.push({ url, body: await request.text(), authorization: request.headers.get("authorization") })
			const chunk = {
				choices: [{ index: 0, delta: { content: "Window credential probe received." }, finish_reason: null }],
			}
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			})
		}
		await vscode.commands.executeCommand("zoo-code.SidebarProvider.focus")
		await waitFor(() => api.isReady())
		const profile = (window: string): ProviderSettings => ({
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: `https://window-${window}.example.invalid/v1`,
			openAiApiKey: `window-${window}-key`,
			openAiModelId: "test-model",
		})
		async function probe(window: string, label: string) {
			const expected = profile(window)
			const tag = `WINDOW_CREDENTIAL_PROBE_${role}_${label}`
			assert.equal(api.getConfiguration().openAiBaseUrl, expected.openAiBaseUrl)
			try {
				await api.startNewTask({ text: tag })
				await waitFor(() => requests.some((request) => request.body.includes(tag)))
				const request = requests.find((candidate) => candidate.body.includes(tag))
				assert.ok(request)
				assert.equal(request.url, expected.openAiBaseUrl + "/chat/completions")
				assert.equal(request.authorization, `Bearer ${expected.openAiApiKey}`)
			} finally {
				await api.clearCurrentTask()
			}
		}
		if (role === "a") {
			await api.setConfiguration({ taskTitleGenerationEnabled: false, enableCheckpoints: false })
			await api.createProfile("window-a-profile", profile("a"), true)
			await context.secrets.store("shared-sentinel", "fabricated-window-sentinel")
			await context.globalState.update("shared-sentinel", "fabricated-window-sentinel")
			await probe("a", "before")
			await fs.writeFile(ready("a-ready"), "ready")
			// Check the fence immediately after the other window acknowledges its write.
			await wait("b-stored", 1)
			await rejectStaleModelEdit(api)
			await fs.writeFile(ready("a-fence-verified"), "ready")
			await wait("b-ready")
			await refreshGlobalSecrets(api)
			await rejectStaleModelEdit(api)
			assert.equal(api.getActiveProfile(), "window-a-profile")
			await probe("a", "after-b-switch")
			await fs.writeFile(ready("a-verified"), "ready")
		} else if (role === "b") {
			assert.ok(api.getProfiles().includes("window-a-profile"), "Both hosts must share Zoo Code profile storage")
			assert.equal(await context.secrets.get("shared-sentinel"), "fabricated-window-sentinel")
			assert.equal(context.globalState.get("shared-sentinel"), "fabricated-window-sentinel")
			const proxy = getContextProxy(api)
			const store = proxy["storeSecret"]
			assert.equal(typeof store, "function")
			if (typeof store === "function") await Reflect.apply(store, proxy, ["openAiApiKey", "window-a-rotated-key"])
			await fs.writeFile(ready("b-stored"), "ready")
			await wait("a-fence-verified")
			await api.createProfile("window-b-profile", profile("b"), true)
			await probe("b", "before")
			await fs.writeFile(ready("b-ready"), "ready")
			await wait("a-verified")
			await refreshGlobalSecrets(api)
			assert.equal(api.getActiveProfile(), "window-b-profile")
			await probe("b", "after-a-refresh")
		} else if (role === "c") {
			assert.equal(api.getActiveProfile(), "window-b-profile")
			await probe("b", "fresh-host")
			const proxy = getContextProxy(api)
			const reset = proxy["resetAllState"]
			assert.equal(typeof reset, "function")
			if (typeof reset === "function") await Reflect.apply(reset, proxy, [])
			assert.equal(api.getConfiguration().openAiApiKey, undefined)
			assert.equal(api.getActiveProfile(), undefined)
		} else {
			assert.equal(api.getConfiguration().apiProvider, undefined)
			assert.equal(api.getConfiguration().openAiApiKey, undefined)
			assert.equal(api.getConfiguration().openAiBaseUrl, undefined)
			assert.equal(api.getActiveProfile(), undefined)
		}
		await writePhaseResult(roleResults, {
			version: 1,
			phase: "verify",
			status: "passed",
			values: { role, hostPid: String(process.pid), globalStorage: context.globalStorageUri.fsPath },
		})
	} catch (error) {
		await writePhaseResult(roleResults, {
			version: 1,
			phase: "verify",
			status: "failed",
			error: serializePhaseError(error),
		})
	} finally {
		globalThis.fetch = originalFetch
	}
}
