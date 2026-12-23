import * as assert from "node:assert/strict"
import { providerIdentifiers } from "@roo-code/types"
import * as path from "path"
import Mocha from "mocha"
import { glob } from "glob"
import * as vscode from "vscode"

import { RooCodeEventName, type RooCodeAPI } from "@roo-code/types"

import { isCompletedAsk, waitFor } from "./utils"
import { authenticatedMockFetch } from "../mock-auth"

export async function run() {
	// Install before extension activation so SDK clients capture the authenticated fetch.
	if (process.env.AIMOCK_URL && process.env.E2E_AIMOCK_API_KEY) {
		globalThis.fetch = authenticatedMockFetch(
			globalThis.fetch,
			process.env.AIMOCK_URL,
			process.env.E2E_AIMOCK_API_KEY,
		)
	}

	const extension = vscode.extensions.getExtension<RooCodeAPI>("ZooCodeOrganization.zoo-code")

	if (!extension) {
		throw new Error("Extension not found")
	}

	const api = extension.isActive ? extension.exports : await extension.activate()

	const aimockUrl = process.env.AIMOCK_URL
	const isRecord = process.env.AIMOCK_RECORD === "true"

	const configuration = {
		apiProvider: providerIdentifiers.openrouter,
		// The fetch wrapper supplies mock authentication; the parent owns recording keys.
		// In replay mode, "mock-key" is sufficient — aimock never contacts the real API.
		openRouterApiKey: aimockUrl && !isRecord ? "mock-key" : process.env.OPENROUTER_API_KEY!,
		openRouterModelId: "openai/gpt-4.1",
		...(aimockUrl && { openRouterBaseUrl: `${aimockUrl}/v1` }),
		// Title requests embed the task prompt, so they match prompt-substring fixtures and
		// consume their sequenceIndex slots ahead of the task's own requests.
		taskTitleGenerationEnabled: false,
	}
	if (process.env.E2E_SCENARIO === "restart-persistence" && process.env.E2E_PHASE === "verify") {
		// Verify before any setup can recreate the profile or mask a missing encrypted record.
		const restored = api.getConfiguration()
		assert.equal(restored.apiProvider, configuration.apiProvider, "Provider must survive restart")
		assert.equal(restored.openRouterModelId, configuration.openRouterModelId, "Model must survive restart")
		assert.equal(restored.openRouterBaseUrl, configuration.openRouterBaseUrl, "Endpoint must survive restart")
		assert.equal(api.getActiveProfile(), "default", "Selected name must survive restart")
	} else {
		await api.setConfiguration(configuration)
		await api.upsertProfile("default", configuration, true)
	}

	await vscode.commands.executeCommand("zoo-code.SidebarProvider.focus")
	await waitFor(() => api.isReady())

	// Automatically approve completion_result asks so tests don't stall waiting
	// for a button that the webview routes to "start new task" rather than "yes".
	api.on(RooCodeEventName.Message, ({ message }) => {
		if (isCompletedAsk(message) && message.ask === "completion_result") {
			void api.approveCurrentAsk().catch((error) => {
				console.error("Failed to approve completion result", error)
			})
		}
	})

	if (!aimockUrl) {
		api.on(RooCodeEventName.Message, ({ message }) => {
			if (message.type === "say" && !message.partial) {
				console.log(`[say:${message.say}]`, message.text?.slice(0, 300))
			}
		})
	}

	globalThis.api = api

	const mochaOptions: Mocha.MochaOptions = {
		ui: "tdd",
		timeout: 20 * 60 * 1_000, // 20m
	}

	if (process.env.TEST_GREP) {
		mochaOptions.grep = process.env.TEST_GREP
		console.log(`Running tests matching pattern: ${process.env.TEST_GREP}`)
	}

	const mocha = new Mocha(mochaOptions)
	const cwd = path.resolve(__dirname, "..")

	let testFiles: string[]

	if (process.env.TEST_FILE) {
		const specificFile = process.env.TEST_FILE.endsWith(".js")
			? process.env.TEST_FILE
			: `${process.env.TEST_FILE}.js`

		testFiles = await glob(`**/${specificFile}`, { cwd })
		console.log(`Running specific test file: ${specificFile}`)
	} else {
		testFiles = await glob("**/**.test.js", { cwd, ignore: "**/suite/restart-persistence.test.js" })
	}

	if (testFiles.length === 0) {
		throw new Error(`No test files found matching criteria: ${process.env.TEST_FILE || "all tests"}`)
	}

	// Run provider suites last so their teardown (which may leave per-mode profile
	// pins pointing at non-default providers) doesn't affect tool suites that start
	// tasks in specific modes and expect the default openrouter config.
	testFiles.sort((a, b) => {
		const aIsProvider = a.includes("/providers/")
		const bIsProvider = b.includes("/providers/")
		if (aIsProvider === bIsProvider) return a.localeCompare(b)
		return aIsProvider ? 1 : -1
	})

	testFiles.forEach((testFile) => mocha.addFile(path.resolve(cwd, testFile)))

	return new Promise<void>((resolve, reject) =>
		mocha.run((failures) => (failures === 0 ? resolve() : reject(new Error(`${failures} tests failed.`)))),
	)
}
