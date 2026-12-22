import * as path from "path"
import * as fs from "fs/promises"
import * as vscode from "vscode"
import type { ClineSayTool } from "@roo-code/types"

import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { getReadablePath } from "../../utils/path"
import { isPathOutsideWorkspace } from "../../utils/pathUtils"
import type { ToolUse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"

export type DebugSessionAction =
	| "status"
	| "stack_trace"
	| "variables"
	| "evaluate"
	| "add_breakpoint"
	| "remove_breakpoint"
	| "clear_breakpoints"
	| "start"
	| "stop"

export interface DebugSessionParams {
	action: DebugSessionAction
	path?: string | null
	line?: number | null
	condition?: string | null
	expression?: string | null
	thread_id?: number | null
	frame_id?: number | null
	configuration?: string | null
}

const MAX_VARIABLES_PER_SCOPE = 40
const MAX_STACK_FRAMES = 25

interface DapThread {
	id: number
	name?: string
}

interface DapStackFrame {
	id: number
	name?: string
	line?: number
	column?: number
	source?: { path?: string; name?: string }
}

interface DapScope {
	name?: string
	variablesReference: number
	expensive?: boolean
}

interface DapVariable {
	name: string
	value?: string
	type?: string
}

function formatDebugError(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function formatBreakpointLine(bp: vscode.Breakpoint, cwd: string): string {
	const srcBp = bp as Partial<vscode.SourceBreakpoint>
	if (srcBp.location?.uri) {
		const fsPath = srcBp.location.uri.fsPath
		const displayPath = getReadablePath(cwd, fsPath)
		const lineNum = (srcBp.location.range?.start?.line ?? 0) + 1
		const cond = bp.condition ? ` [if: ${bp.condition}]` : ""
		const state = bp.enabled ? "" : " (disabled)"
		return `- ${displayPath}:${lineNum}${cond}${state}`
	}
	if ("functionName" in bp) {
		const fnBp = bp as vscode.FunctionBreakpoint
		const state = fnBp.enabled ? "" : " (disabled)"
		return `- fn ${fnBp.functionName}${state}`
	}
	return `- breakpoint (${bp.enabled ? "enabled" : "disabled"})`
}

async function listLaunchConfigurations(cwd: string): Promise<string[]> {
	if (!cwd) {
		return []
	}
	try {
		const launchPath = path.join(cwd, ".vscode", "launch.json")
		const raw = await fs.readFile(launchPath, "utf8")
		// Strip line/block comments lightly so JSONC launch.json parses cleanly.
		const cleaned = raw
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/^\s*\/\/.*$/gm, "")
			.replace(/,\s*([}\]])/g, "$1")
		const parsed = JSON.parse(cleaned) as { configurations?: Array<{ name?: unknown; type?: unknown }> }
		if (!Array.isArray(parsed.configurations)) {
			return []
		}
		return parsed.configurations
			.filter((c) => typeof c?.name === "string" && c.name.trim().length > 0)
			.map((c) => `${String(c.name)}${typeof c.type === "string" ? ` (${c.type})` : ""}`)
	} catch {
		return []
	}
}

async function getThreadsAndFrames(
	session: vscode.DebugSession,
	requestedThreadId?: number | null,
): Promise<{ threadId: number | undefined; threads: DapThread[]; frames: DapStackFrame[] }> {
	if (typeof session.customRequest !== "function") {
		throw new Error("Active debug session does not support DAP customRequest in this IDE.")
	}
	const threadsResp = (await session.customRequest("threads")) as { threads?: DapThread[] } | undefined
	const threads = Array.isArray(threadsResp?.threads) ? threadsResp.threads : []
	const threadId = requestedThreadId ?? threads[0]?.id
	if (threadId === undefined) {
		return { threadId: undefined, threads, frames: [] }
	}
	const stackResp = (await session.customRequest("stackTrace", {
		threadId,
		startFrame: 0,
		levels: MAX_STACK_FRAMES,
	})) as { stackFrames?: DapStackFrame[] } | undefined
	const frames = Array.isArray(stackResp?.stackFrames) ? stackResp.stackFrames : []
	return { threadId, threads, frames }
}

export class DebugSessionTool extends BaseTool<"debug_session"> {
	readonly name = "debug_session" as const

	async execute(params: DebugSessionParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { askApproval, handleError, pushToolResult } = callbacks
		const debugApi = vscode.debug as typeof vscode.debug | undefined

		if (!debugApi) {
			task.didToolFailInCurrentTurn = true
			pushToolResult(formatResponse.toolError("VS Code Debug API is unavailable in this IDE host."))
			return
		}

		try {
			const cleanPath = params.path?.trim() || undefined
			if (cleanPath && task.rooIgnoreController && !task.rooIgnoreController.validateAccess(cleanPath)) {
				await task.say("rooignore_error", cleanPath)
				pushToolResult(formatResponse.rooIgnoreError(cleanPath))
				return
			}

			const targetAbs = cleanPath
				? path.isAbsolute(cleanPath)
					? path.normalize(cleanPath)
					: path.resolve(task.cwd, cleanPath)
				: undefined
			const isOutsideWorkspace = targetAbs ? isPathOutsideWorkspace(targetAbs) : false

			const sayPayload: ClineSayTool = {
				tool: "debugSession",
				action: params.action,
				path: cleanPath ? getReadablePath(task.cwd, cleanPath) : undefined,
				lineNumber: params.line ?? undefined,
				query: params.expression?.trim() || params.configuration?.trim() || undefined,
				isOutsideWorkspace,
			}

			const requiresExplicitApproval = params.action === "evaluate" || params.action === "start"
			const approved = await askApproval("tool", JSON.stringify(sayPayload), undefined, requiresExplicitApproval)
			if (!approved) {
				return
			}

			switch (params.action) {
				case "status": {
					const active = debugApi.activeDebugSession
					const breakpoints = Array.isArray(debugApi.breakpoints) ? debugApi.breakpoints : []
					const launchConfigs = await listLaunchConfigurations(task.cwd)
					const lines: string[] = []
					if (active) {
						lines.push(`Active session: ${active.name} (type: ${active.type}, id: ${active.id})`)
					} else {
						lines.push("Active session: none")
					}
					if (breakpoints.length > 0) {
						lines.push(`Breakpoints (${breakpoints.length}):`)
						lines.push(...breakpoints.map((bp) => formatBreakpointLine(bp, task.cwd)))
					} else {
						lines.push("Breakpoints: none")
					}
					if (launchConfigs.length > 0) {
						lines.push(`launch.json configurations: ${launchConfigs.join(", ")}`)
					}
					pushToolResult(lines.join("\n"))
					return
				}

				case "stack_trace": {
					const active = debugApi.activeDebugSession
					if (!active) {
						pushToolResult(
							"No active debug session. Start debugging first or inspect breakpoints with action='status'.",
						)
						return
					}
					try {
						const { threadId, threads, frames } = await getThreadsAndFrames(active, params.thread_id)
						if (frames.length === 0) {
							pushToolResult(
								`Session '${active.name}' has ${threads.length} thread(s) and no active stack frames (the target may not be paused at a breakpoint).`,
							)
							return
						}
						const frameLines = frames.map((f) => {
							const srcPath = f.source?.path
								? getReadablePath(task.cwd, f.source.path)
								: f.source?.name || "<unknown>"
							return `- frame #${f.id} ${f.name || "<anonymous>"} — ${srcPath}:${f.line ?? 0}:${f.column ?? 0}`
						})
						pushToolResult(
							`Session '${active.name}' (thread ${threadId}, ${threads.length} thread(s)):\n${frameLines.join("\n")}`,
						)
					} catch (err) {
						pushToolResult(
							`Unable to read stack trace from debug adapter '${active.type}': ${formatDebugError(err)}`,
						)
					}
					return
				}

				case "variables": {
					const active = debugApi.activeDebugSession
					if (!active) {
						pushToolResult("No active debug session.")
						return
					}
					try {
						let frameId = params.frame_id ?? undefined
						if (frameId === undefined) {
							const { frames } = await getThreadsAndFrames(active, params.thread_id)
							frameId = frames[0]?.id
						}
						if (frameId === undefined) {
							pushToolResult("No paused stack frame available to inspect variables.")
							return
						}
						const scopesResp = (await active.customRequest("scopes", { frameId })) as
							{ scopes?: DapScope[] } | undefined
						const scopes = Array.isArray(scopesResp?.scopes) ? scopesResp.scopes : []
						if (scopes.length === 0) {
							pushToolResult(`No variable scopes returned for frame #${frameId}.`)
							return
						}
						const out: string[] = [`Variables for frame #${frameId} (${active.name}):`]
						for (const scope of scopes) {
							if (scope.expensive || !scope.variablesReference) {
								out.push(`\n[${scope.name || "Scope"}] (skipped or empty)`)
								continue
							}
							const varsResp = (await active.customRequest("variables", {
								variablesReference: scope.variablesReference,
							})) as { variables?: DapVariable[] } | undefined
							const vars = Array.isArray(varsResp?.variables)
								? varsResp.variables.slice(0, MAX_VARIABLES_PER_SCOPE)
								: []
							out.push(`\n[${scope.name || "Scope"}] (${vars.length})`)
							for (const v of vars) {
								const typePart = v.type ? `: ${v.type}` : ""
								const val = (v.value ?? "").replace(/\s+/g, " ").slice(0, 200)
								out.push(`- ${v.name}${typePart} = ${val}`)
							}
						}
						pushToolResult(out.join("\n"))
					} catch (err) {
						pushToolResult(
							`Unable to inspect variables from debug adapter '${active.type}': ${formatDebugError(err)}`,
						)
					}
					return
				}

				case "evaluate": {
					const active = debugApi.activeDebugSession
					if (!active) {
						pushToolResult("No active debug session.")
						return
					}
					const expr = params.expression?.trim()
					if (!expr) {
						task.didToolFailInCurrentTurn = true
						pushToolResult(await task.sayAndCreateMissingParamError("debug_session", "expression"))
						return
					}
					try {
						let frameId = params.frame_id ?? undefined
						if (frameId === undefined) {
							const { frames } = await getThreadsAndFrames(active, params.thread_id)
							frameId = frames[0]?.id
						}
						const evalResp = (await active.customRequest("evaluate", {
							expression: expr,
							frameId,
							context: "repl",
						})) as { result?: string; type?: string } | undefined
						const typeInfo = evalResp?.type ? ` (${evalResp.type})` : ""
						pushToolResult(`Evaluated \`${expr}\`${typeInfo}: ${evalResp?.result ?? ""}`)
					} catch (err) {
						pushToolResult(`Evaluate failed on debug adapter '${active.type}': ${formatDebugError(err)}`)
					}
					return
				}

				case "add_breakpoint": {
					if (!targetAbs) {
						task.didToolFailInCurrentTurn = true
						pushToolResult(await task.sayAndCreateMissingParamError("debug_session", "path"))
						return
					}
					const lineNum = typeof params.line === "number" && params.line >= 1 ? Math.floor(params.line) : null
					if (lineNum === null) {
						task.didToolFailInCurrentTurn = true
						pushToolResult(await task.sayAndCreateMissingParamError("debug_session", "line"))
						return
					}
					if (
						typeof debugApi.addBreakpoints !== "function" ||
						typeof vscode.SourceBreakpoint !== "function" ||
						typeof vscode.Location !== "function"
					) {
						pushToolResult("Adding source breakpoints is not supported by this IDE host.")
						return
					}
					const pos = new vscode.Position(lineNum - 1, 0)
					const loc = new vscode.Location(vscode.Uri.file(targetAbs), new vscode.Range(pos, pos))
					const bp = new vscode.SourceBreakpoint(loc, true, params.condition?.trim() || undefined)
					debugApi.addBreakpoints([bp])
					const condNote = bp.condition ? ` (condition: ${bp.condition})` : ""
					pushToolResult(`Added breakpoint at ${getReadablePath(task.cwd, targetAbs)}:${lineNum}${condNote}.`)
					return
				}

				case "remove_breakpoint": {
					if (!targetAbs) {
						task.didToolFailInCurrentTurn = true
						pushToolResult(await task.sayAndCreateMissingParamError("debug_session", "path"))
						return
					}
					if (typeof debugApi.removeBreakpoints !== "function") {
						pushToolResult("Removing breakpoints is not supported by this IDE host.")
						return
					}
					const existing = Array.isArray(debugApi.breakpoints) ? debugApi.breakpoints : []
					const targetLine = typeof params.line === "number" ? Math.floor(params.line) : undefined
					const matching = existing.filter((bp) => {
						const srcBp = bp as Partial<vscode.SourceBreakpoint>
						if (!srcBp.location?.uri) return false
						const bpPath = path.normalize(srcBp.location.uri.fsPath)
						if (bpPath !== path.normalize(targetAbs)) return false
						if (targetLine === undefined) return true
						return (srcBp.location.range?.start?.line ?? -1) + 1 === targetLine
					})
					if (matching.length === 0) {
						pushToolResult(`No matching breakpoints found for ${getReadablePath(task.cwd, targetAbs)}.`)
						return
					}
					debugApi.removeBreakpoints(matching)
					pushToolResult(
						`Removed ${matching.length} breakpoint(s) in ${getReadablePath(task.cwd, targetAbs)}.`,
					)
					return
				}

				case "clear_breakpoints": {
					if (typeof debugApi.removeBreakpoints !== "function") {
						pushToolResult("Clearing breakpoints is not supported by this IDE host.")
						return
					}
					const existing = Array.isArray(debugApi.breakpoints) ? debugApi.breakpoints : []
					if (existing.length === 0) {
						pushToolResult("No breakpoints to clear.")
						return
					}
					debugApi.removeBreakpoints(existing)
					pushToolResult(`Cleared ${existing.length} breakpoint(s).`)
					return
				}

				case "start": {
					if (typeof debugApi.startDebugging !== "function") {
						pushToolResult("Starting debug sessions is not supported by this IDE host.")
						return
					}
					const folder =
						vscode.workspace.workspaceFolders?.[0] ??
						(task.cwd ? vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(task.cwd)) : undefined)
					let configName = params.configuration?.trim() || undefined
					if (!configName) {
						const configs = await listLaunchConfigurations(task.cwd)
						configName = configs[0]?.replace(/\s+\([^)]+\)$/, "")
					}
					if (!configName) {
						pushToolResult(
							"No debug configuration specified and no configurations found in .vscode/launch.json.",
						)
						return
					}
					const started = await debugApi.startDebugging(folder, configName)
					pushToolResult(
						started
							? `Started debug session '${configName}'.`
							: `IDE did not start debug configuration '${configName}'. Check .vscode/launch.json and debug adapter logs.`,
					)
					return
				}

				case "stop": {
					const active = debugApi.activeDebugSession
					if (!active) {
						pushToolResult("No active debug session to stop.")
						return
					}
					if (typeof debugApi.stopDebugging === "function") {
						await debugApi.stopDebugging(active)
					} else if (typeof active.customRequest === "function") {
						await active.customRequest("terminate")
					}
					pushToolResult(`Stopped debug session '${active.name}'.`)
					return
				}

				default:
					task.didToolFailInCurrentTurn = true
					pushToolResult(
						formatResponse.toolError(`Unsupported debug_session action '${String(params.action)}'.`),
					)
			}
		} catch (error) {
			task.recordToolError("debug_session")
			task.didToolFailInCurrentTurn = true
			await handleError("managing debug session", error as Error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"debug_session">): Promise<void> {
		const args = block.nativeArgs
		await task
			.ask(
				"tool",
				JSON.stringify({
					tool: "debugSession",
					action: args?.action ?? block.params.action ?? "status",
					path: args?.path ?? block.params.path ?? undefined,
					lineNumber: args?.line ?? undefined,
				}),
				block.partial,
			)
			.catch(() => {})
	}
}

export const debugSessionTool = new DebugSessionTool()
