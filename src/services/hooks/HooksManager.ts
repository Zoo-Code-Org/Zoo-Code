import * as fs from "fs/promises"
import * as path from "path"
import { execFile } from "child_process"
import { promisify } from "util"

import { checkAutoApproval, type AutoApprovalState, type AutoApprovalStateOptions } from "../../core/auto-approval"
import type { ExtensionState } from "@roo-code/types"

const execFileAsync = promisify(execFile)
const HOOK_TIMEOUT_MS = 15_000
const MAX_HOOK_OUTPUT_BYTES = 32 * 1024

export type LifecycleHookEvent = "afterFileEdit" | "beforeCommand" | "afterTaskComplete"

export interface LifecycleHooksConfig {
	afterFileEdit?: string[]
	beforeCommand?: string[]
	afterTaskComplete?: string[]
}

export interface HookExecutionResult {
	event: LifecycleHookEvent
	command: string
	ran: boolean
	ok: boolean
	output: string
}

function getShellSpec(command: string): { file: string; args: string[] } {
	if (process.platform === "win32") {
		return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] }
	}
	return { file: process.env.SHELL || "/bin/bash", args: ["-c", command] }
}

export function parseLifecycleHooksConfig(rawJson?: string | null): LifecycleHooksConfig {
	if (!rawJson || !rawJson.trim()) {
		return {}
	}
	try {
		const parsed = JSON.parse(rawJson) as Record<string, unknown>
		const normalizeList = (val: unknown): string[] | undefined => {
			if (!Array.isArray(val)) return undefined
			return val
				.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
				.map((s) => s.trim())
		}
		return {
			afterFileEdit: normalizeList(parsed.afterFileEdit),
			beforeCommand: normalizeList(parsed.beforeCommand),
			afterTaskComplete: normalizeList(parsed.afterTaskComplete),
		}
	} catch {
		return {}
	}
}

export async function loadHooksForWorkspace(
	cwd: string,
	settingsHooksJson?: string | null,
): Promise<LifecycleHooksConfig> {
	const fromSettings = parseLifecycleHooksConfig(settingsHooksJson)
	let fromFile: LifecycleHooksConfig = {}
	if (cwd) {
		try {
			const fileRaw = await fs.readFile(path.join(cwd, ".roo", "hooks.json"), "utf8")
			fromFile = parseLifecycleHooksConfig(fileRaw)
		} catch {
			// Optional file; missing is expected
		}
	}

	const mergeLists = (a?: string[], b?: string[]): string[] => {
		const merged = [...(a ?? []), ...(b ?? [])]
		return Array.from(new Set(merged))
	}

	return {
		afterFileEdit: mergeLists(fromSettings.afterFileEdit, fromFile.afterFileEdit),
		beforeCommand: mergeLists(fromSettings.beforeCommand, fromFile.beforeCommand),
		afterTaskComplete: mergeLists(fromSettings.afterTaskComplete, fromFile.afterTaskComplete),
	}
}

export async function runLifecycleHooks(params: {
	event: LifecycleHookEvent
	cwd: string
	globalStoragePath?: string
	state?: Pick<ExtensionState, AutoApprovalState | AutoApprovalStateOptions> & { lifecycleHooksJson?: string }
	envVars?: Record<string, string>
}): Promise<HookExecutionResult[]> {
	const config = await loadHooksForWorkspace(params.cwd, params.state?.lifecycleHooksJson)
	const commands = config[params.event] ?? []
	if (commands.length === 0) {
		return []
	}

	const results: HookExecutionResult[] = []

	for (const cmd of commands) {
		let dcgDecision: { decision: "allow" } | { decision: "deny"; reason?: string; ruleId?: string } | undefined
		if (params.state?.destructiveCommandGuardEnabled && params.globalStoragePath) {
			try {
				const { ensureDcgInstalled, runDcg } = await import("../destructive-command-guard")
				const binaryPath = await ensureDcgInstalled(params.globalStoragePath)
				if (!binaryPath) {
					results.push({
						event: params.event,
						command: cmd,
						ran: false,
						ok: false,
						output: "Skipped: destructive command guard unavailable.",
					})
					continue
				}
				dcgDecision = await runDcg(binaryPath, cmd, params.cwd)
				if (dcgDecision.decision === "deny") {
					results.push({
						event: params.event,
						command: cmd,
						ran: false,
						ok: false,
						output: `Blocked by DCG: ${dcgDecision.reason ?? dcgDecision.ruleId ?? "denied"}`,
					})
					continue
				}
			} catch (err) {
				results.push({
					event: params.event,
					command: cmd,
					ran: false,
					ok: false,
					output: `Skipped: DCG error (${err instanceof Error ? err.message : String(err)})`,
				})
				continue
			}
		}

		const approval = await checkAutoApproval({
			state: params.state,
			cwd: params.cwd,
			ask: "command",
			text: cmd,
			dcgDecision,
		})
		if (approval.decision !== "approve") {
			results.push({
				event: params.event,
				command: cmd,
				ran: false,
				ok: false,
				output: `Skipped (${approval.decision}): hook command is not in auto-approved allowlist.`,
			})
			continue
		}

		const { file, args } = getShellSpec(cmd)
		try {
			const { stdout, stderr } = await execFileAsync(file, args, {
				cwd: params.cwd,
				timeout: HOOK_TIMEOUT_MS,
				maxBuffer: MAX_HOOK_OUTPUT_BYTES,
				env: {
					...process.env,
					...params.envVars,
					ZOO_HOOK_EVENT: params.event,
				},
			})
			const combined = [stdout?.trim(), stderr?.trim()].filter(Boolean).join("\n")
			results.push({
				event: params.event,
				command: cmd,
				ran: true,
				ok: true,
				output: combined,
			})
		} catch (error: unknown) {
			const err = error as { message?: string; stdout?: string; stderr?: string }
			results.push({
				event: params.event,
				command: cmd,
				ran: true,
				ok: false,
				output: [err.stdout?.trim(), err.stderr?.trim(), err.message].filter(Boolean).join("\n"),
			})
		}
	}

	return results
}
