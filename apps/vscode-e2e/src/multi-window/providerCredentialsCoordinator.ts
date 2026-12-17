import * as assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { spawn } from "node:child_process"
import { trackOwnedProcess, stopOwnedProcesses, type OwnedProcess } from "./ownedProcesses"
import { pathToFileURL } from "node:url"
import {
	createScenarioWorkspace,
	removeScenarioWorkspace,
	preserveScenarioWorkspace,
} from "../restart/scenarioWorkspace"
import { readPhaseResult } from "../restart/phaseProtocol"

/** Launch installed extensions: VS Code rejects concurrent extensionTestsPath launches. */
export async function runProviderCredentialWindows(
	executable: string,
	extensionPath: string,
	extensionVersion: string,
) {
	const scenario = await createScenarioWorkspace()
	const driver = path.join(scenario.extensions, "zoo-code-test.provider-window-driver")
	const ownerLog = path.join(scenario.results, "application.log")
	const roles = ["a", "b", "c"] as const
	const environment = { ...process.env }
	for (const key of [
		"VSCODE_IPC_HOOK_CLI",
		"VSCODE_CWD",
		"VSCODE_PID",
		"VSCODE_AMD_ENTRYPOINT",
		"ELECTRON_RUN_AS_NODE",
	])
		delete environment[key]
	const deadline = Date.now() + 90_000
	const children: OwnedProcess[] = []
	let failed = false
	let failure: unknown
	const cleanupErrors: unknown[] = []
	const exists = async (file: string) =>
		fs.access(file).then(
			() => true,
			() => false,
		)
	async function readResult(role: string) {
		const result = await readPhaseResult(path.join(scenario.results, role), "verify")
		if (result.status === "failed") throw new Error(`Window ${role}: ${result.error?.message}`)
		return result
	}

	async function waitForFile(file: string) {
		while (Date.now() < deadline) {
			for (const role of roles) {
				if (await exists(path.join(scenario.results, role, "02-verify.json"))) {
					await readResult(role)
				}
			}
			if (await exists(file)) return
			await new Promise((resolve) => setTimeout(resolve, 100))
		}
		throw new Error(`Timed out waiting for ${path.basename(file)}`)
	}
	const location = (directory: string) => ({
		$mid: 1,
		scheme: "file",
		path: decodeURIComponent(pathToFileURL(directory).pathname),
	})
	try {
		await fs.mkdir(driver, { recursive: true })
		for (const role of roles) await fs.mkdir(path.join(scenario.root, role))
		// These JSON files are disposable test fixtures in the owned scenario directory.
		await fs.writeFile(
			path.join(driver, "package.json"),
			JSON.stringify({
				name: "provider-window-driver",
				publisher: "zoo-code-test",
				version: "0.0.1",
				engines: { vscode: "^1.100.0" },
				main: "./extension.cjs",
				activationEvents: ["onStartupFinished"],
				extensionDependencies: ["ZooCodeOrganization.zoo-code"],
			}),
		)
		await fs.writeFile(
			path.join(driver, "extension.cjs"),
			`module.exports=require(${JSON.stringify(path.join(__dirname, "providerCredentialsDriver.js"))});`,
		)
		await fs.writeFile(
			path.join(scenario.extensions, "extensions.json"),
			JSON.stringify([
				{
					identifier: { id: "zoo-code-test.provider-window-driver" },
					version: "0.0.1",
					location: location(driver),
					metadata: { isApplicationScoped: true },
				},
				{
					identifier: { id: "ZooCodeOrganization.zoo-code" },
					version: extensionVersion,
					location: location(extensionPath),
					metadata: { isApplicationScoped: true },
				},
			]),
		)
		function launch(role: string) {
			const child = spawn(
				executable,
				[
					path.join(scenario.root, role),
					"--new-window",
					`--user-data-dir=${scenario.userData}`,
					`--extensions-dir=${scenario.extensions}`,
					"--no-sandbox",
					"--disable-gpu",
					// Small container shared-memory mounts can crash Chromium before a host starts.
					...(process.platform === "linux" ? ["--disable-dev-shm-usage"] : []),
					"--disable-gpu-sandbox",
					"--password-store=basic",
					"--disable-updates",
					"--skip-welcome",
					"--skip-release-notes",
					"--disable-workspace-trust",
				],
				{ env: environment, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" },
			)
			children.push(trackOwnedProcess(child))
			child.stdout?.on("data", (data: Buffer) => {
				void fs.appendFile(ownerLog, data).catch(() => {})
			})
			child.stderr?.on("data", (data: Buffer) => {
				void fs.appendFile(ownerLog, data).catch(() => {})
			})
			child.on("error", (error) => {
				void fs.appendFile(ownerLog, String(error)).catch(() => {})
			})
		}
		launch("a")
		await waitForFile(path.join(scenario.results, "a-ready"))
		launch("b")
		await waitForFile(path.join(scenario.results, "b", "02-verify.json"))
		await waitForFile(path.join(scenario.results, "a", "02-verify.json"))
		launch("c")
		await waitForFile(path.join(scenario.results, "c", "02-verify.json"))
		// Read the completed files again: the last role can finish after the wait loop scans it.
		const finalResults = await Promise.all(roles.map(readResult))
		const results = finalResults.map((result) => result.values)
		assert.equal(
			new Set(results.map((result) => result?.hostPid)).size,
			3,
			"The probes must run in separate extension hosts",
		)
		assert.equal(
			new Set(results.map((result) => result?.globalStorage)).size,
			1,
			"The windows must share the same VS Code profile",
		)
	} catch (error) {
		failed = true
		failure = error
	} finally {
		try {
			await fs.writeFile(path.join(scenario.results, "shutdown"), "shutdown")
		} catch (error) {
			cleanupErrors.push(error)
		}
		try {
			await stopOwnedProcesses(children)
		} catch (error) {
			cleanupErrors.push(error)
		}
		if (failed || cleanupErrors.length)
			console.error(`Multi-window artifacts: ${await preserveScenarioWorkspace(scenario)}`)
		else await removeScenarioWorkspace(scenario)
	}
	if (failed) {
		if (cleanupErrors.length) console.error("Multi-window cleanup failed:", ...cleanupErrors)
		throw failure
	}
	if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Could not stop all owned test processes")
}
