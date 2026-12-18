import { spawn } from "child_process"
import * as path from "path"
import * as fs from "node:fs/promises"
import { installTestDriver } from "../installedTestDriver"
import { trackOwnedProcess, stopOwnedProcesses, bindOwnedProcessesToRunner } from "../multi-window/ownedProcesses"

import { readPhaseResult, type RestartPhase, type PhaseResult } from "./phaseProtocol"
import type { ScenarioWorkspace } from "./scenarioWorkspace"

export type RestartCoordinatorOptions = {
	vscodeExecutablePath: string
	extensionDevelopmentPath: string
	scenario: string
	workspace: ScenarioWorkspace
	environment: NodeJS.ProcessEnv
	expectedExitPolicies: readonly ExpectedExitPolicy[]
}

export type ExpectedExitPolicy = {
	phase: RestartPhase
	termination: "graceful-quit"
	code: number
	signal: NodeJS.Signals | null
}

function phaseEnvironment(options: RestartCoordinatorOptions, phase: RestartPhase): NodeJS.ProcessEnv {
	return {
		...options.environment,
		E2E_PHASE: phase,
		E2E_SCENARIO: options.scenario,
		E2E_RESULTS_DIR: options.workspace.results,
	}
}

function phaseArguments(options: RestartCoordinatorOptions): string[] {
	return [
		options.workspace.workspace,
		`--user-data-dir=${options.workspace.userData}`,
		`--extensions-dir=${options.workspace.extensions}`,
		"--no-sandbox",
		"--disable-gpu-sandbox",
		...(process.platform === "linux" ? ["--disable-dev-shm-usage"] : []),
		...(process.platform === "linux" &&
		options.environment.E2E_AIMOCK_API_KEY &&
		options.environment.AIMOCK_RECORD !== "true"
			? ["--password-store=basic"]
			: []),
		"--disable-updates",
		"--skip-welcome",
		"--skip-release-notes",
		"--disable-workspace-trust",
	]
}

async function runPhase(options: RestartCoordinatorOptions, phase: RestartPhase): Promise<PhaseResult> {
	const args = phaseArguments(options)
	console.log(`[restart:${phase}] spawning VS Code: ${path.basename(options.vscodeExecutablePath)}`)

	const child = spawn(options.vscodeExecutablePath, args, {
		env: phaseEnvironment(options, phase),
		shell: process.platform === "win32",
		stdio: ["ignore", "pipe", "pipe"],
		detached: process.platform !== "win32",
	})

	const owned = trackOwnedProcess(child)
	const unbind = bindOwnedProcessesToRunner([owned])
	child.stdout?.on("data", (chunk: Buffer) => process.stdout.write(`[restart:${phase}] ${chunk}`))
	child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(`[restart:${phase}] ${chunk}`))

	let timer: ReturnType<typeof setTimeout> | undefined
	const exit = await Promise.race([
		new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
			child.once("error", reject)
			child.once("close", (code, signal) => resolve({ code, signal }))
		}),
		new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`[restart:${phase}] host timed out`)), 90_000)
		}),
	]).finally(async () => {
		if (timer) clearTimeout(timer)
		try {
			await stopOwnedProcesses([owned])
		} finally {
			unbind()
		}
	})

	const result = await readPhaseResult(options.workspace.results, phase)
	if (result.status !== "passed") {
		throw new Error(`[restart:${phase}] phase result was not passed: ${result.error?.message ?? "unknown failure"}`)
	}

	const expectedExit = options.expectedExitPolicies.find((policy) => policy.phase === phase)
	const isExpectedNonzeroExit =
		exit.code !== 0 &&
		expectedExit !== undefined &&
		expectedExit.termination === "graceful-quit" &&
		exit.code === expectedExit.code &&
		exit.signal === expectedExit.signal
	const isSuccessfulExit = exit.code === 0 && exit.signal === null
	if (!isSuccessfulExit && !isExpectedNonzeroExit) {
		throw new Error(`[restart:${phase}] VS Code exited with ${exit.code ?? exit.signal}`)
	}

	console.log(`[restart:${phase}] passed with persistent application storage`)
	return result
}

export async function runRestartScenario(options: RestartCoordinatorOptions): Promise<void> {
	const manifest: unknown = JSON.parse(
		await fs.readFile(path.join(options.extensionDevelopmentPath, "package.json"), "utf8"),
	)
	if (!manifest || typeof manifest !== "object" || !("version" in manifest) || typeof manifest.version !== "string")
		throw new Error("Extension version is required")
	await installTestDriver({
		extensions: options.workspace.extensions,
		name: "restart-driver",
		module: path.join(__dirname, "suiteDriver.js"),
		extensionPath: options.extensionDevelopmentPath,
		extensionVersion: manifest.version,
	})
	await runPhase(options, "create")
	await runPhase(options, "verify")
}
