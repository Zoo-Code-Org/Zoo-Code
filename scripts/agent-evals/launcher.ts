import { performance } from "node:perf_hooks"
import { buildDownloaderEnvironment, buildWorktreeEnvironment } from "./coding-trust.ts"
import { execFile, spawn } from "node:child_process"
import fs from "node:fs/promises"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { IpcClient } from "@roo-code/ipc"
import { IpcMessageType } from "@roo-code/types"
import { buildChildEnvironment, buildLaunchArgs } from "./isolation.ts"
import type { AgentClient, AgentHost, AgentRuntime, FinalWorkspaceSnapshot } from "./runner.ts"
import type { AgentFixtureWorkspaceFile } from "./contract.ts"
import { identityUnavailable, measured, type MeasuredString, type TraceRunIdentity } from "./trace.ts"

import { collectorReadiness, readHostPerformanceFile } from "./performance-handoff.ts"

const execFileAsync = promisify(execFile)

export const downloadVSCodeIsolated = async (
	options: { version?: string; cachePath?: string },
	downloader = new URL("./download-vscode.mjs", import.meta.url),
): Promise<string> => {
	if (typeof options !== "object" || options === null) throw new Error("download options required")
	const { stdout } = await execFileAsync(
		process.execPath,
		[fileURLToPath(downloader), options.version ?? "stable", options.cachePath ?? ""],
		{ env: buildDownloaderEnvironment(process.env), timeout: 300_000 },
	).catch(() => {
		// Download errors can include authenticated proxy URLs in stderr.
		// Do not propagate subprocess output into repetition diagnostics.
		throw new Error("VS Code download failed")
	})
	const executable: unknown = JSON.parse(stdout)
	if (typeof executable !== "string" || !path.isAbsolute(executable)) throw new Error("invalid VS Code executable")
	return executable
}

export interface HostRuntimeOptions {
	// Repository root of the evaluated extension. Reads of package metadata,
	// commit identity, and the extension source all stay inside it.
	root: string
	artifactsDir: string
	// Test seam for the download boundary; caches always live in private scratch.
	downloadVSCode?: (options: { version: string; cachePath: string }) => Promise<string>
	now?: () => number
	pause?: (ms: number) => Promise<void>
	// Optional --extensionTestsPath module. The module's run() must never
	// settle, because VS Code exits when it does. Off by default.
	testsPath?: string
	performanceCollector?: string
	// Optional bounded status artifact written by the extension test module.
	testsDiagnosticsPath?: string
}

const readCommit = async (root: string): Promise<MeasuredString> => {
	try {
		const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			timeout: 5_000,
			env: buildWorktreeEnvironment(process.env),
		})
		const sha = stdout.trim()
		return /^[0-9a-f]{40}$/i.test(sha)
			? { available: true, value: sha }
			: { available: false, reason: "commitUnreadable" }
	} catch {
		return { available: false, reason: "gitUnavailable" }
	}
}

const readJsonField = async (
	file: string,
	read: (parsed: Record<string, unknown>) => unknown,
): Promise<MeasuredString> => {
	try {
		const parsed = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>
		const value = read(parsed)
		return measured(typeof value === "string" ? value : undefined, "fieldMissing")
	} catch {
		return { available: false, reason: "fileUnreadable" }
	}
}

const FINAL_WORKSPACE_MAX_FILES = 4_096
const FINAL_WORKSPACE_MAX_FILE_BYTES = 1_048_576
const FINAL_WORKSPACE_MAX_TOTAL_BYTES = 8_388_608
const FINAL_WORKSPACE_SKIPPED_DIRS = new Set(["node_modules", ".git"])

// Bounded final-workspace capture. The walker skips dependency and VCS
// directories, caps file count and size, and reports truncation instead of
// reading unbounded agent-written trees. Paths stay relative and forward
// slashed, matching the fixture workspace file shape.
export async function readWorkspaceFiles(workspaceRoot: string): Promise<FinalWorkspaceSnapshot> {
	const files: AgentFixtureWorkspaceFile[] = []
	let truncated = false
	let totalBytes = 0
	const visit = async (dir: string, prefix: string): Promise<void> => {
		const entries = await fs.readdir(dir, { withFileTypes: true })
		for (const entry of entries) {
			if (files.length >= FINAL_WORKSPACE_MAX_FILES || totalBytes > FINAL_WORKSPACE_MAX_TOTAL_BYTES) {
				truncated = true
				return
			}
			const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
			const full = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				if (FINAL_WORKSPACE_SKIPPED_DIRS.has(entry.name)) continue
				await visit(full, relativePath)
				continue
			}
			if (!entry.isFile()) continue
			const stat = await fs.stat(full)
			if (
				stat.size > FINAL_WORKSPACE_MAX_FILE_BYTES ||
				totalBytes + stat.size > FINAL_WORKSPACE_MAX_TOTAL_BYTES
			) {
				truncated = true
				continue
			}
			const bytes = await fs.readFile(full)
			if (
				bytes.byteLength > FINAL_WORKSPACE_MAX_FILE_BYTES ||
				totalBytes + bytes.byteLength > FINAL_WORKSPACE_MAX_TOTAL_BYTES
			) {
				truncated = true
				continue
			}
			totalBytes += bytes.byteLength
			files.push({ path: relativePath, content: bytes.toString("utf8") })
		}
	}
	await visit(workspaceRoot, "")
	return { files, truncated }
}

// The only place where VS Code is downloaded, spawned, isolated and torn
// down. Both the smoke driver and future adapters get the same launcher, so
// process and credential isolation cannot drift between entry points.
export function createHostRuntime(options: HostRuntimeOptions): AgentRuntime {
	const { root, artifactsDir } = options
	let temp: string | undefined

	return {
		async launch(workspaceFiles) {
			const extension = path.join(root, "src")
			await fs.access(path.join(extension, "package.json"))
			temp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-evals-"))
			const workspace = path.join(temp, "workspace")
			const isolatedHome = path.join(temp, "home")
			await Promise.all([workspace, isolatedHome].map((folder) => fs.mkdir(folder)))
			const workspaceRoot = await fs.realpath(workspace)
			for (const file of workspaceFiles) {
				const target = path.resolve(workspaceRoot, file.path)
				if (target !== workspaceRoot && !target.startsWith(workspaceRoot + path.sep))
					throw new Error("workspace file path escapes the workspace")
				await fs.mkdir(path.dirname(target), { recursive: true })
				await fs.writeFile(target, file.content)
				if (!(await fs.realpath(target)).startsWith(workspaceRoot + path.sep))
					throw new Error("workspace file escapes the workspace")
			}
			const socket = path.join(temp, "ipc.sock")
			const pkg = JSON.parse(await fs.readFile(path.join(root, "apps/vscode-e2e/package.json"), "utf8")) as {
				devDependencies: Record<string, string>
			}
			const executable = await (options.downloadVSCode ?? downloadVSCodeIsolated)({
				version: pkg.devDependencies["@types/vscode"] ?? "1.100.0",
				cachePath: path.join(temp, "vscode-cache"),
			})
			const args = buildLaunchArgs(
				workspace,
				path.join(temp, "userdata"),
				path.join(temp, "extensions"),
				extension,
				options.testsPath ?? options.performanceCollector,
			)
			const child = spawn(
				process.env.DISPLAY ? executable : "xvfb-run",
				process.env.DISPLAY ? args : ["-a", executable, ...args],
				{
					detached: true,
					env: {
						...buildChildEnvironment(process.env, isolatedHome, socket),
						...(options.performanceCollector
							? { AGENT_EVALS_PERFORMANCE_PATH: path.join(temp, "performance.json") }
							: {}),
						...(options.testsDiagnosticsPath
							? { AGENT_EVALS_TESTS_DIAGNOSTICS_PATH: options.testsDiagnosticsPath }
							: {}),
					},
					stdio: "ignore",
				},
			)
			let exited = false
			let onExit = () => {}
			const closed = () => {
				exited = true
				onExit()
			}
			child.once("error", () => {
				// Spawn failure has no live PID; a failed kill must not claim exit.
				if (!child.pid) closed()
				else onExit()
			})
			child.once("close", closed)
			const host: AgentHost = {
				get exited() {
					return exited
				},
				onExit(listener) {
					onExit = listener
					if (exited) listener()
				},
				signal(signal) {
					if (!child.pid || exited) return
					try {
						process.kill(-child.pid, signal)
					} catch {
						child.kill(signal)
					}
				},
			}
			return host
		},
		connect(): AgentClient {
			const socket = path.join(temp ?? "", "ipc.sock")
			const client = new IpcClient(socket, () => {})
			const ready = collectorReadiness(options.now ?? Date.now)
			return {
				get isReady() {
					return ready(
						client.isReady,
						!options.performanceCollector || existsSync(path.join(temp ?? "", "performance.json.ready")),
					)
				},
				onTaskEvent(listener) {
					client.on(IpcMessageType.TaskEvent, listener)
				},
				onDisconnect(listener) {
					client.on(IpcMessageType.Disconnect, listener)
				},
				sendCommand(command) {
					client.sendCommand(command)
				},
				disconnect() {
					client.disconnect()
				},
			}
		},
		async readHostPerformance() {
			if (!temp || !options.performanceCollector) return undefined
			if (!existsSync(path.join(temp, "performance.json.ready"))) return undefined
			return readHostPerformanceFile(path.join(temp, "performance.json"))
		},
		async cleanup() {
			if (temp) await fs.rm(temp, { recursive: true, force: true })
		},
		async writeArtifact(fileName, value) {
			// Atomic, whitelisted metadata only; no provider text or host logs.
			const safeName = path.basename(fileName)
			const pending = path.join(artifactsDir, `${safeName}.${process.pid}.tmp`)
			await fs.writeFile(pending, JSON.stringify(value, null, 2))
			await fs.rename(pending, path.join(artifactsDir, safeName))
		},
		onInterrupt(listener) {
			process.once("SIGINT", listener)
			process.once("SIGTERM", listener)
			return () => {
				process.removeListener("SIGINT", listener)
				process.removeListener("SIGTERM", listener)
			}
		},
		monotonicNow: options.now ?? (() => performance.now()),
		now: options.now ?? Date.now,
		pause: options.pause ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
		async readIdentity(): Promise<TraceRunIdentity> {
			const fallback = identityUnavailable()
			return {
				commit: await readCommit(root),
				extensionVersion: await readJsonField(
					path.join(root, "src", "package.json"),
					(parsed) => parsed["version"],
				),
				vscodeTarget: await readJsonField(path.join(root, "apps", "vscode-e2e", "package.json"), (parsed) => {
					const devDependencies = parsed["devDependencies"]
					return typeof devDependencies === "object" && devDependencies !== null
						? (devDependencies as Record<string, unknown>)["@types/vscode"]
						: undefined
				}),
				nodeVersion: fallback.nodeVersion,
				platform: fallback.platform,
				arch: fallback.arch,
			}
		},
		async readFinalWorkspace(): Promise<FinalWorkspaceSnapshot> {
			if (!temp) throw new Error("workspace not created")
			return readWorkspaceFiles(path.join(temp, "workspace"))
		},
	}
}
