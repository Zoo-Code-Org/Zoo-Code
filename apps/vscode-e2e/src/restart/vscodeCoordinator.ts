import { spawn } from "child_process"
import * as path from "path"
import * as fs from "fs/promises"
import { pathToFileURL } from "url"

import { readPhaseResult, type RestartPhase, type PhaseResult } from "./phaseProtocol"
import { trackOwnedProcess, stopOwnedProcesses } from "../multi-window/ownedProcesses"
import type { ScenarioWorkspace } from "./scenarioWorkspace"

export type RestartCoordinatorOptions = {
	vscodeExecutablePath: string
	extensionDevelopmentPath: string
	extensionTestsPath: string
	scenario: string
	workspace: ScenarioWorkspace
	environment: NodeJS.ProcessEnv
	expectedExitPolicies: readonly ExpectedExitPolicy[]
	phaseTimeoutMs?: number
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
		"--disable-updates",
		"--skip-welcome",
		"--skip-release-notes",
		"--disable-workspace-trust",
		// Headless replay has no OS keyring. This client stores mock credentials only.
		...(process.platform === "linux" &&
		options.environment.AIMOCK_URL &&
		options.environment.AIMOCK_RECORD !== "true"
			? ["--password-store=basic", "--disable-dev-shm-usage"]
			: []),
		`--extensionDevelopmentPath=${options.extensionDevelopmentPath}`,
	]
}

export async function runRestartPhase(options: RestartCoordinatorOptions, phase: RestartPhase): Promise<PhaseResult> {
	const args = phaseArguments(options)
	console.log(`[restart:${phase}] spawning VS Code: ${path.basename(options.vscodeExecutablePath)}`)

	const child = spawn(options.vscodeExecutablePath, args, {
		env: phaseEnvironment(options, phase),
		shell: process.platform === "win32",
		detached: process.platform !== "win32",
		stdio: ["ignore", "pipe", "pipe"],
	})

	child.stdout?.on("data", (chunk: Buffer) => process.stdout.write(`[restart:${phase}] ${chunk}`))
	child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(`[restart:${phase}] ${chunk}`))

	const owned = trackOwnedProcess(child)
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		const exit = await Promise.race([
			new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
				child.once("error", reject)
				child.once("close", (code, signal) => resolve({ code, signal }))
			}),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`[restart:${phase}] VS Code phase timed out`)),
					options.phaseTimeoutMs ?? 120_000,
				)
			}),
		])

		const result = await readPhaseResult(options.workspace.results, phase)
		if (result.status !== "passed") {
			throw new Error(
				`[restart:${phase}] phase result was not passed: ${result.error?.message ?? "unknown failure"}`,
			)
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

		return result
	} finally {
		clearTimeout(timer)
		await stopOwnedProcesses([owned], 0)
	}
}

export async function runRestartScenario(options: RestartCoordinatorOptions): Promise<void> {
	// extensionTestsPath forces VS Code to discard application storage on exit.
	// An installed driver uses the real stores, as the multi-window driver does.
	const driver = path.join(options.workspace.extensions, "zoo-code-test.restart-driver")
	await fs.mkdir(driver, { recursive: true })
	// These files are disposable fixtures inside the owned scenario directory.
	await fs.writeFile(
		path.join(driver, "package.json"),
		JSON.stringify({
			name: "restart-driver",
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
		`exports.activate = () => {
		void (async () => {
			try {
				await require(${JSON.stringify(options.extensionTestsPath)}).run();
			} catch (error) {
				console.error("Restart test driver failed", error);
				const protocol = require(${JSON.stringify(path.join(__dirname, "phaseProtocol.js"))});
				try {
					await protocol.readPhaseResult(process.env.E2E_RESULTS_DIR, process.env.E2E_PHASE);
				} catch {
					await protocol.writePhaseResult(process.env.E2E_RESULTS_DIR, { version: 1, phase: process.env.E2E_PHASE, status: "failed", error: protocol.serializePhaseError(error) });
				}
			} finally {
				await require("vscode").commands.executeCommand("workbench.action.quit");
			}
		})().catch(error => console.error("Restart driver shutdown failed", error));
	};`,
	)

	await fs.writeFile(
		path.join(options.workspace.extensions, "extensions.json"),
		JSON.stringify([
			{
				identifier: { id: "zoo-code-test.restart-driver" },
				version: "0.0.1",
				location: { $mid: 1, scheme: "file", path: decodeURIComponent(pathToFileURL(driver).pathname) },
				metadata: { isApplicationScoped: true },
			},
		]),
	)

	await runRestartPhase(options, "create")
	await runRestartPhase(options, "verify")
}
