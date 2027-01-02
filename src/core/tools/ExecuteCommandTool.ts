import { markToolRejected } from "../task/toolExecutionContext"
import fs from "fs/promises"
import { constants as fsConstants } from "fs"
import * as path from "path"
import * as vscode from "vscode"

import delay from "delay"

import {
	CommandExecutionStatus,
	DEFAULT_TERMINAL_OUTPUT_PREVIEW_SIZE,
	PersistedCommandOutput,
	TERMINAL_PREVIEW_BYTES,
} from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"
import { registerCommandOutput, releaseClosedCapture } from "../task-persistence/commandOutputArtifacts"

import { buildAutoDenyReason, checkAutoApproval } from "../auto-approval"
import { BLANKET_DENY_AUTO_DENY_KINDS, isBlanketDenyEngaged, Task } from "../task/Task"
import type { ClineProvider } from "../webview/ClineProvider"

import type { DcgDecision } from "../../services/destructive-command-guard"
import { ToolUse, ToolResponse } from "../../shared/tools"
import { formatResponse } from "../prompts/responses"
import { unescapeHtmlEntities } from "../../utils/text-normalization"
import { parseCommand } from "../../shared/parse-command"
import {
	ExitCodeDetails,
	RooTerminalCallbacks,
	RooTerminalProvider,
	ShellIntegrationError,
	ShellIntegrationErrorDetails,
} from "../../integrations/terminal/types"
import { TerminalRegistry } from "../../integrations/terminal/TerminalRegistry"
import { Terminal } from "../../integrations/terminal/Terminal"
import { truncateOutput } from "../../integrations/misc/extract-text"
import { OutputInterceptor } from "../../integrations/terminal/OutputInterceptor"
import { Package } from "../../shared/package"
import { t } from "../../i18n"
import { getTaskDirectoryPath } from "../../utils/storage"
import { BaseTool, ToolCallbacks } from "./BaseTool"

export { ShellIntegrationError } from "../../integrations/terminal/types"

export function canRetryShellIntegrationError(error: unknown): error is ShellIntegrationError {
	return error instanceof ShellIntegrationError && !error.commandSubmitted
}

export function getTerminalProviderForExecution(terminalShellIntegrationDisabled: boolean): {
	terminalProvider: RooTerminalProvider
	isCmdExeFallback: boolean
} {
	const isCmdExeFallback = !terminalShellIntegrationDisabled && Terminal.isActiveShellCmdExe()
	const terminalProvider = terminalShellIntegrationDisabled || isCmdExeFallback ? "execa" : "vscode"

	return { terminalProvider, isCmdExeFallback }
}

interface ExecuteCommandParams {
	command: string
	cwd?: string
	timeout?: number | null
}

export function formatDcgBlockedMessage(reason?: string, ruleId?: string): string {
	if (reason && ruleId) {
		return t("tools:executeCommand.destructiveCommandGuard.blockedWithReasonAndRule", { reason, ruleId })
	}

	if (reason) {
		return t("tools:executeCommand.destructiveCommandGuard.blockedWithReason", { reason })
	}

	if (ruleId) {
		return t("tools:executeCommand.destructiveCommandGuard.blockedWithRule", { ruleId })
	}

	return t("tools:executeCommand.destructiveCommandGuard.blocked")
}

export function resolveAgentTimeoutMs(timeoutSeconds: number | null | undefined): number {
	return typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? timeoutSeconds * 1000 : 0
}

async function commandWorkingDirectoryError(workingDirectory: string): Promise<string | undefined> {
	try {
		const stats = await fs.stat(workingDirectory)
		if (!stats.isDirectory()) {
			return `Working directory '${workingDirectory}' is not a directory.`
		}
		// X_OK on a directory checks search permission, which spawning with it as cwd requires.
		await fs.access(workingDirectory, fsConstants.X_OK)
		return undefined
	} catch (error) {
		const code = error && typeof error === "object" && "code" in error ? error.code : undefined
		if (code === "EACCES" || code === "EPERM") {
			return `Working directory '${workingDirectory}' is not accessible (permission denied).`
		}
		if (code === "ENOENT") {
			return `Working directory '${workingDirectory}' does not exist.`
		}
		if (code === "ENOTDIR") {
			return `Working directory '${workingDirectory}' is not a directory.`
		}
		return `Unable to access working directory '${workingDirectory}': ${error instanceof Error ? error.message : String(error)}`
	}
}

// Fire-and-forget: some call sites are synchronous terminal callbacks that cannot await,
// and postMessageToWebview swallows its own errors, so void is enough.
function postCommandExecutionStatus(provider: ClineProvider | undefined, status: CommandExecutionStatus): void {
	void provider?.postMessageToWebview({ type: "commandExecutionStatus", text: JSON.stringify(status) })
}

export class ExecuteCommandTool extends BaseTool<"execute_command"> {
	readonly name = "execute_command" as const

	async execute(params: ExecuteCommandParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { command, cwd: customCwd, timeout: timeoutSeconds } = params
		const { handleError, pushToolResult, askApproval, toolCallId } = callbacks

		try {
			if (!command) {
				task.consecutiveMistakeCount++
				task.recordToolError("execute_command")
				pushToolResult(await task.sayAndCreateMissingParamError("execute_command", "command"))
				return
			}

			const canonicalCommand = unescapeHtmlEntities(command)

			const ignoredFileAttemptedToAccess = task.rooIgnoreController?.validateCommand(canonicalCommand)

			if (ignoredFileAttemptedToAccess) {
				await task.say("rooignore_error", ignoredFileAttemptedToAccess)
				pushToolResult(formatResponse.rooIgnoreError(ignoredFileAttemptedToAccess))
				return
			}

			task.consecutiveMistakeCount = 0

			// Detect shell syntax errors (unterminated quotes, unclosed heredocs) before
			// presenting the command for approval. Surfacing this as a tool error gives
			// the agent a precise, actionable message so it can retry with a corrected
			// command, rather than receiving a generic denial from the approval dialog.
			const { parseError } = parseCommand(canonicalCommand)
			if (parseError !== null) {
				const executionId = task.lastMessageTs?.toString() ?? Date.now().toString()
				const provider = await task.providerRef.deref()
				const errorStatus: CommandExecutionStatus = {
					executionId,
					status: "error",
					message: parseError.message,
				}
				postCommandExecutionStatus(provider, errorStatus)
				task.didToolFailInCurrentTurn = true
				pushToolResult(formatResponse.toolError(parseError.message))
				return
			}
			const provider = await task.providerRef.deref()
			// Resolve one working directory before any approval decision. Policy, DCG, and
			// spawn then see the same directory, so a custom `cwd` cannot be approved
			// against one folder and run in another.
			const lexicalWorkingDirectory = customCwd
				? path.isAbsolute(customCwd)
					? customCwd
					: path.resolve(task.cwd, customCwd)
				: task.cwd
			// Folder command lists apply by containment. Canonicalizing here keeps both
			// sides of that match physical, so policy judges a symlinked directory where
			// the process starts. `RooIgnoreController.validateAccess` sets the
			// realpath-before-policy precedent. An unresolvable link names no directory to
			// judge: fail closed through the working-directory error, with no lexical
			// fallback. A link re-pointed before the spawn is an accepted race, like a
			// settings change during a pending prompt.
			let workingDirectory: string
			try {
				workingDirectory = await fs.realpath(lexicalWorkingDirectory)
			} catch (error) {
				const resolutionError =
					(await commandWorkingDirectoryError(lexicalWorkingDirectory)) ??
					`Unable to resolve working directory '${lexicalWorkingDirectory}': ${error instanceof Error ? error.message : String(error)}`
				task.didToolFailInCurrentTurn = true
				pushToolResult(formatResponse.toolError(resolutionError))
				return
			}
			let dcgDecision: DcgDecision | undefined
			if (provider?.contextProxy.getValue("destructiveCommandGuardEnabled") === true) {
				const workingDirectoryError = await commandWorkingDirectoryError(workingDirectory)
				if (workingDirectoryError) {
					task.didToolFailInCurrentTurn = true
					pushToolResult(formatResponse.toolError(workingDirectoryError))
					return
				}
				const { ensureDcgInstalled, runDcg } = await import("../../services/destructive-command-guard")
				// Resolve through the managed installer on use so an extension update
				// automatically installs the newly pinned and verified DCG version.
				const binaryPath = await ensureDcgInstalled(provider.context.globalStorageUri.fsPath)
				if (!binaryPath) {
					throw new Error(t("common:errors.destructiveCommandGuard.unavailable"))
				}
				// Use the same validated directory as terminal execution. A missing cwd
				// also surfaces as spawn ENOENT and can be mistaken for a missing binary.
				// Infra failures (spawn/parse/timeout) reject here and surface as a
				// retryable tool_error via the outer catch — never as a policy denial.
				dcgDecision = await runDcg(binaryPath, canonicalCommand, workingDirectory)
				if (dcgDecision.decision === "deny") {
					await task.say("error", formatDcgBlockedMessage(dcgDecision.reason, dcgDecision.ruleId))
				}
			}

			// The blanket auto-deny setting only engages while command auto-approval
			// is on. A DCG block keeps its protected user prompt unless the blanket
			// setting is fully engaged, in which case it is auto-denied. This
			// snapshot governs only how the ask is presented; after approval, the
			// engagement, the command policy, and terminal behavior are re-derived
			// from a fresh read (below), so a settings flip during a pending prompt
			// takes effect — engaging blanket deny denies the command instead of
			// executing it. A blanket off-flip landing between this snapshot and
			// Task.ask's own re-read routes a DCG block to the normal prompt instead
			// of the protected one; a user still decides either way, so the snapshot
			// stays.
			const providerState = await provider?.getState()
			const blanketAutoDeny = isBlanketDenyEngaged(providerState)

			// Outside blanket mode a DCG block is presented as the protected
			// prompt. This flag governs prompt presentation only: protection is a
			// property of the policy that produced the prompt, so the execute-time
			// re-check re-derives it from the fresh state rather than reusing this
			// value (below).
			const isProtectedAsk = dcgDecision !== undefined && dcgDecision.decision === "deny" && !blanketAutoDeny

			// DCG-approved commands are auto-approved by checkAutoApproval (from the
			// passed verdict). A DCG block is either auto-denied with the guard's
			// reason delivered to the model (blanket mode), or presented as Zoo's
			// normal command prompt, with isProtected forcing the user to explicitly
			// choose whether to execute it.
			let didApprove: boolean
			if (dcgDecision === undefined) {
				didApprove = await askApproval("command", canonicalCommand, undefined, false, {
					commandCwd: workingDirectory,
				})
			} else if (dcgDecision.decision === "allow") {
				didApprove = await askApproval("command", canonicalCommand, undefined, false, {
					dcgDecision,
					commandCwd: workingDirectory,
				})
			} else if (blanketAutoDeny) {
				didApprove = await askApproval("command", canonicalCommand, undefined, false, {
					dcgDecision,
					commandCwd: workingDirectory,
				})
			} else {
				didApprove = await askApproval("command", canonicalCommand, undefined, isProtectedAsk, {
					commandCwd: workingDirectory,
				})
			}

			if (!didApprove) {
				return
			}

			const executionId = task.lastMessageTs?.toString() ?? Date.now().toString()
			// Re-read after approval so a settings flip while the approval prompt
			// was pending is honored for terminal behavior and policy.
			const freshState = await provider?.getState()
			const { terminalShellIntegrationDisabled = true } = freshState ?? {}

			if (isBlanketDenyEngaged(freshState)) {
				// Execute-time re-validate: the approval rode on the pre-ask
				// snapshot, so a blanket-deny engagement that landed between the
				// approval and this point would otherwise execute a command the
				// fresh policy denies. Parity call with the drain-site re-check,
				// forwarding the verdict already computed above — re-running the
				// guard would respawn the process for no new information. A fresh
				// policy that still approves executes normally. Protection is
				// re-derived from the fresh state, not latched from the prompt:
				// `isProtected` short-circuits the command policy to an ask before
				// any denial is evaluated, so forwarding the ask-time flag would
				// let a DCG block approved during the dwell execute even though
				// the blanket setting is now on. Inside this branch blanket deny
				// is engaged, so the protection rule (`DCG block && blanket off`)
				// cannot hold under the current policy — the fresh derivation is
				// `false`, and the blanket denial is evaluated. Routing keeps the
				// ask-path distinction: `guard_unavailable` marks a guard-state
				// inconsistency (retryable error, not a policy denial, and no
				// latch); blanket kinds latch the turn so a queue message left by
				// this denial cannot be consumed as approval by a later ask.
				// Consulting the latch instead of the policy would deny commands
				// whose own approval was legal, inverting approval semantics.
				const recheck = await checkAutoApproval({
					state: freshState,
					cwd: workingDirectory,
					ask: "command",
					text: canonicalCommand,
					isProtected: false,
					dcgDecision,
				})
				if (recheck.decision === "deny") {
					const detail = recheck.autoDeny
					// Fail closed: a deny without structured detail (permitted by the
					// result type, produced by no command-policy branch today) must
					// still block execution — it rides the retryable-error channel
					// like `guard_unavailable` instead of falling through to the terminal.
					if (!detail || detail.kind === "guard_unavailable") {
						pushToolResult(
							formatResponse.toolError(
								detail
									? buildAutoDenyReason(detail)
									: `Command \`${canonicalCommand}\` was not executed: the command policy denied it without a reason. You may retry the same command.`,
							),
						)
						return
					}
					if (BLANKET_DENY_AUTO_DENY_KINDS.has(detail.kind)) {
						task.recordBlanketCommandDenial()
					}
					pushToolResult(
						formatResponse.toolAutoDenied({
							reason: buildAutoDenyReason(detail),
							offendingCommand: detail.command,
							ruleId: detail.dcgRuleId,
						}),
					)
					return
				} else if (recheck.decision !== "approve") {
					// Fail closed on every non-approval, not just `deny`: with
					// blanket engaged the command policy should never answer
					// `ask`/`timeout` here, but the result union allows it, and an
					// unexpected non-approval must not reach the terminal. Retry
					// is safe — nothing ran and nothing latched.
					pushToolResult(
						formatResponse.toolError(
							`Command \`${canonicalCommand}\` was not executed: the fresh command policy re-check returned "${recheck.decision}" instead of an approval. You may retry the same command.`,
						),
					)
					return
				}
			}

			// Get command execution timeout from VSCode configuration (in seconds)
			const commandExecutionTimeoutSeconds = vscode.workspace
				.getConfiguration(Package.name)
				.get<number>("commandExecutionTimeout", 0)

			// Get command timeout allowlist from VSCode configuration
			const commandTimeoutAllowlist = vscode.workspace
				.getConfiguration(Package.name)
				.get<string[]>("commandTimeoutAllowlist", [])

			// Check if command matches any prefix in the allowlist
			const isCommandAllowlisted = commandTimeoutAllowlist.some((prefix) =>
				canonicalCommand.startsWith(prefix.trim()),
			)

			// Convert seconds to milliseconds for internal use, but skip timeout if command is allowlisted
			const commandExecutionTimeout = isCommandAllowlisted ? 0 : commandExecutionTimeoutSeconds * 1000

			// Convert agent-specified timeout from seconds to milliseconds
			const agentTimeout = resolveAgentTimeoutMs(timeoutSeconds)

			const options: ExecuteCommandOptions = {
				executionId,
				command: canonicalCommand,
				customCwd,
				workingDirectory,
				terminalShellIntegrationDisabled,
				commandExecutionTimeout,
				agentTimeout,
				toolCallId,
			}

			try {
				const [rejected, result] = await executeCommandInTerminal(task, options)

				if (rejected) {
					markToolRejected(task, toolCallId)
				}

				pushToolResult(result)
			} catch (error: unknown) {
				// Invalidate pending ask from first execution to prevent race condition
				task.supersedePendingAsk()

				if (canRetryShellIntegrationError(error)) {
					// Silent retry via execa — shell startup race, command was not submitted.
					const status: CommandExecutionStatus = { executionId, status: "fallback" }
					postCommandExecutionStatus(provider, status)

					const [rejected, result] = await executeCommandInTerminal(task, {
						...options,
						terminalShellIntegrationDisabled: true,
					})

					if (rejected) {
						markToolRejected(task, toolCallId)
					}

					pushToolResult(result)
				} else {
					// Command was submitted but shell integration lost track of it — show warning.
					await task.say("shell_integration_warning")

					if (error instanceof ShellIntegrationError) {
						pushToolResult(
							"Command was submitted in the VS Code terminal, but shell integration did not report its output or completion status. Do not run the command again automatically.",
						)
					} else {
						pushToolResult(`Command failed to execute in terminal due to a shell integration error.`)
					}
				}
			}

			return
		} catch (error) {
			await handleError("executing command", error as Error)
			return
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"execute_command">): Promise<void> {
		const command = block.params.command
		await task.ask("command", command ?? "", block.partial).catch(() => {})
	}
}

export type ExecuteCommandOptions = {
	executionId: string
	command: string
	customCwd?: string
	/**
	 * The directory that the approval was judged against, resolved once by the
	 * tool. The command spawns there directly, so execution cannot drift from the
	 * approved directory. Without it, callers resolve `customCwd` against the task
	 * `cwd` here.
	 */
	workingDirectory?: string
	terminalShellIntegrationDisabled?: boolean
	commandExecutionTimeout?: number
	agentTimeout?: number
	toolCallId: string
}

export async function executeCommandInTerminal(
	task: Task,
	{
		executionId,
		command,
		customCwd,
		workingDirectory,
		terminalShellIntegrationDisabled = true,
		commandExecutionTimeout = 0,
		agentTimeout = 0,
		toolCallId,
	}: ExecuteCommandOptions,
): Promise<[boolean, ToolResponse]> {
	// Convert milliseconds back to seconds for display purposes.
	const commandExecutionTimeoutSeconds = commandExecutionTimeout / 1000
	let workingDir: string
	if (workingDirectory !== undefined) {
		workingDir = workingDirectory
	} else if (!customCwd) {
		workingDir = task.cwd
	} else if (path.isAbsolute(customCwd)) {
		workingDir = customCwd
	} else {
		workingDir = path.resolve(task.cwd, customCwd)
	}

	const workingDirectoryError = await commandWorkingDirectoryError(workingDir)
	if (workingDirectoryError) {
		return [false, workingDirectoryError]
	}

	let runInBackground = false
	let detached = false
	let completed = false
	let completionStarted = false
	let receivedSnapshot = false
	let result: string = ""
	let persistedResult: PersistedCommandOutput | undefined
	let exitDetails: ExitCodeDetails | undefined
	let shellIntegrationError: ShellIntegrationError | undefined

	const { terminalProvider, isCmdExeFallback } = getTerminalProviderForExecution(terminalShellIntegrationDisabled)
	const provider = await task.providerRef.deref()

	// cmd.exe can't use shell integration — tell the webview to expand the output
	// panel immediately (same effect as the retry-fallback path).
	if (isCmdExeFallback) {
		const status: CommandExecutionStatus = { executionId, status: "fallback" }
		postCommandExecutionStatus(provider, status)
	}

	// Get global storage path for persisted output artifacts
	const globalStoragePath = provider?.context?.globalStorageUri?.fsPath
	let interceptor: OutputInterceptor | undefined
	let ownsCapture: () => Promise<boolean | undefined> = async () => undefined
	// The configured preview limit also bounds a completed snapshot handed back while
	// publication is still pending, so it is tracked independently of the interceptor.
	let previewBytes = TERMINAL_PREVIEW_BYTES[DEFAULT_TERMINAL_OUTPUT_PREVIEW_SIZE]

	// Create OutputInterceptor if we have storage available
	if (globalStoragePath) {
		const taskDir = await getTaskDirectoryPath(globalStoragePath, task.taskId)
		// Task IDs survive export/import. A different extension host can remove the
		// original directory without setting this Task's abort flag.
		const identity = async () => {
			const stat = await fs.stat(taskDir, { bigint: true })
			// Linux may substitute ctime for an unavailable birth time. The first
			// spill changes ctime when it creates the output subdirectory.
			return [stat.dev, stat.ino, globalThis.process.platform === "linux" ? undefined : stat.birthtimeNs].join(
				":",
			)
		}
		const initial = await identity().catch(() => undefined)
		ownsCapture = async () => {
			if (initial === undefined) return undefined
			try {
				return (await identity()) === initial
			} catch (error) {
				return error instanceof Error && "code" in error && error.code === "ENOENT" ? false : undefined
			}
		}
		const storageDir = path.join(taskDir, "command-output")
		const providerState = await provider?.getState()
		const terminalOutputPreviewSize =
			providerState?.terminalOutputPreviewSize ?? DEFAULT_TERMINAL_OUTPUT_PREVIEW_SIZE
		previewBytes = TERMINAL_PREVIEW_BYTES[terminalOutputPreviewSize]

		interceptor = new OutputInterceptor({
			executionId,
			taskId: task.taskId,
			command,
			storageDir,
			stageOutput: true,
			previewSize: terminalOutputPreviewSize,
		})
	}

	let accumulatedOutput = ""
	let interceptedChars = 0
	let skippedOutput = false
	// Bound accumulated output buffer size to prevent unbounded memory growth for long-running commands.
	// The interceptor preserves full output; this buffer is only for UI display (100KB limit).
	const maxAccumulatedOutputSize = 100_000
	const commandOutputStreamThrottleMs = 150
	let latestCompressedOutput = ""
	let lastQueuedCommandOutput = ""
	let lastCommandOutputEmitAt = 0
	let pendingCommandOutputEmitTimer: NodeJS.Timeout | undefined
	let commandOutputSayChain: Promise<void> = Promise.resolve()

	const queueCommandOutputMessage = (text: string, partial: boolean, force = false): Promise<void> => {
		if (!force && text === lastQueuedCommandOutput) {
			return commandOutputSayChain
		}

		lastQueuedCommandOutput = text
		commandOutputSayChain = commandOutputSayChain
			.then(async () => {
				await task.say("command_output", text, undefined, partial, undefined, undefined, {
					isNonInteractive: true,
				})
			})
			.catch((error) => {
				console.error("[ExecuteCommandTool] Failed to publish command output:", error)
			})

		return commandOutputSayChain
	}

	const schedulePartialCommandOutputUpdate = () => {
		if (!latestCompressedOutput || completed) {
			return
		}

		const emitUpdate = () => {
			pendingCommandOutputEmitTimer = undefined
			lastCommandOutputEmitAt = Date.now()
			void queueCommandOutputMessage(latestCompressedOutput, true)
		}

		const elapsed = Date.now() - lastCommandOutputEmitAt
		if (elapsed >= commandOutputStreamThrottleMs) {
			emitUpdate()
			return
		}

		if (!pendingCommandOutputEmitTimer) {
			pendingCommandOutputEmitTimer = setTimeout(emitUpdate, commandOutputStreamThrottleMs - elapsed)
		}
	}

	// Track when onCompleted callback finishes to avoid race condition.
	// The callback is async but Terminal/ExecaTerminal don't await it, so we track completion
	// explicitly to ensure persistedResult is set before we use it.
	let resolveOnCompleted: (() => void) | undefined
	const onCompletedPromise = new Promise<void>((resolve) => {
		resolveOnCompleted = resolve
	})

	const callbacks: RooTerminalCallbacks = {
		onLine: async (lines: string) => {
			if (task.abort) {
				if (lines.length > 0) skippedOutput = true
				return
			}
			accumulatedOutput += lines

			// Trim accumulated output to prevent unbounded memory growth
			if (accumulatedOutput.length > maxAccumulatedOutputSize) {
				accumulatedOutput = accumulatedOutput.slice(-maxAccumulatedOutputSize)
			}

			// Write to interceptor for persisted output
			interceptor?.write(lines)
			interceptedChars += lines.length

			// Continue sending compressed output to webview for UI display (unchanged behavior)
			const compressedOutput = Terminal.compressTerminalOutput(accumulatedOutput)
			latestCompressedOutput = compressedOutput
			const status: CommandExecutionStatus = { executionId, status: "output", output: compressedOutput }
			postCommandExecutionStatus(provider, status)
			schedulePartialCommandOutputUpdate()
		},
		onCompleted: async (output: string | undefined) => {
			completionStarted = true
			const detachedBeforeCompletion = detached || runInBackground
			clearTimeout(pendingCommandOutputEmitTimer)
			pendingCommandOutputEmitTimer = undefined

			receivedSnapshot = output !== undefined
			result = Terminal.compressTerminalOutput(output ?? "")
			if (result !== latestCompressedOutput) {
				latestCompressedOutput = result
				postCommandExecutionStatus(provider, { executionId, status: "output", output: result })
			}

			let replaced = false
			try {
				// Finalize interceptor and get persisted result.
				// We await finalize() to ensure the artifact file is fully flushed
				// before we advertise the artifact_id to the LLM.
				if (interceptor) {
					// Disposal alone keeps the history. Only discard when the owner disappeared.
					// Never wait for filesystem recovery before handing off the terminal snapshot.
					const verifyClosed = async () => {
						const owned = await ownsCapture()
						if (owned !== undefined) return owned
						await new Promise<void>((resolve) => setTimeout(resolve, 100))
						return ownsCapture()
					}
					const owned = (await ownsCapture()) ?? (await ownsCapture())
					if (owned === false) {
						replaced = true
						await interceptor.finalize(true)
						return
					}
					// Both terminals detach line listeners at the background transition. Append
					// a missing suffix if the terminal's final snapshot agrees with the captured tail.
					const hasSuffix = output !== undefined && output.length > interceptedChars
					const agrees =
						output === undefined ||
						output.startsWith(accumulatedOutput, interceptedChars - accumulatedOutput.length)
					// Foreground snapshots can normalize escape sequences. Only demand a matching
					// prefix if the listener actually missed output or detached.
					const mismatch = skippedOutput ? !hasSuffix || !agrees : detachedBeforeCompletion && !agrees
					if (hasSuffix && agrees) interceptor.write(output.slice(interceptedChars))
					persistedResult = await interceptor.finalize(mismatch, verifyClosed)
					if (mismatch) persistedResult.artifactPath = null
					if (persistedResult.artifactPath) {
						const file = persistedResult.artifactPath
						// A short delayed retry handles transient errors, but never retries a known replacement.
						const verified = (await ownsCapture()) ?? (await verifyClosed())
						if (verified === false) {
							replaced = true
							persistedResult.artifactPath = null
							return
						}
						if (verified !== true) {
							// Unknown ownership is retryable, not a confirmed replacement.
							// Release the closed capture so a later list can recover it.
							if (!releaseClosedCapture(file)) persistedResult.artifactPath = null
							return
						}
						const directory = path.dirname(file)
						try {
							persistedResult.artifactId = await registerCommandOutput(directory, { file, move: true })
							persistedResult.artifactPath = path.join(directory, persistedResult.artifactId + ".txt")
						} catch (error) {
							// The closed .ready file is itself a durable fallback. Never copy into
							// a visible legacy path: interrupted copies must not masquerade as complete.
							console.warn("[ExecuteCommandTool] Could not assign a short output ID:", error)
							// A failed registration is terminal. Make its fallback discoverable even
							// while this host is still active.
							const fallback = file.replace(/\.ready$/, ".fallback")
							if (fallback !== file) {
								try {
									await fs.rename(file, fallback).catch(async () => {
										// Windows may allow linking a file held open without delete sharing.
										await fs.link(file, fallback)
										await fs
											.unlink(file)
											.catch((error) => console.warn("Could not remove staged output", error))
									})
									persistedResult.artifactPath = fallback
								} catch (renameError) {
									// The closed staging name is already a supported ID. Release it for
									// discovery only after publication has irreversibly failed.
									if (!releaseClosedCapture(file)) persistedResult.artifactPath = null
									console.warn("Capture could not be published", renameError)
								}
							}
						}
					}
				}
			} catch (error) {
				console.error("[ExecuteCommandTool] interceptor.finalize() failed:", error)
			} finally {
				// A deleted owner can return early. Unblock the tool even when no result is published.
				completed = true
				resolveOnCompleted?.()
				// The chat row does not require a file. The queue preserves partial/final order.
				if (!replaced && !task.abort) void queueCommandOutputMessage(result, false, true)
			}
		},
		onShellExecutionStarted: (pid: number | undefined) => {
			const status: CommandExecutionStatus = { executionId, status: "started", pid, command }
			postCommandExecutionStatus(provider, status)
		},
		onShellExecutionComplete: (details: ExitCodeDetails) => {
			const status: CommandExecutionStatus = { executionId, status: "exited", exitCode: details.exitCode }
			postCommandExecutionStatus(provider, status)
			exitDetails = details
		},
	}

	if (terminalProvider === "vscode") {
		callbacks.onNoShellIntegration = async (details: ShellIntegrationErrorDetails) => {
			TelemetryService.instance.captureShellIntegrationError(task.taskId)
			shellIntegrationError = new ShellIntegrationError(details.message, details.commandSubmitted)
		}
	}

	const terminal = await TerminalRegistry.getOrCreateTerminal(workingDir, task.taskId, terminalProvider)

	if (terminal instanceof Terminal) {
		terminal.terminal.show(true)

		// Update the working directory in case the terminal we asked for has
		// a different working directory so that the model will know where the
		// command actually executed.
		workingDir = terminal.getCurrentWorkingDirectory()
	}

	const process = terminal.runCommand(command, callbacks)
	// A manual Continue detaches the line listener too, without firing the agent timeout.
	void process.once?.("continue", () => {
		detached = true
	})
	task.terminalProcesses.set(toolCallId, process)

	// Dual-timeout logic:
	// - Agent timeout: transitions the command to background (continues running)
	// - User timeout: aborts the command (kills it)
	// Both timers run independently — the user timeout remains active as a safety net
	// even after the agent timeout moves the command to the background.
	let agentTimeoutId: NodeJS.Timeout | undefined
	let userTimeoutId: NodeJS.Timeout | undefined
	let isUserTimedOut = false
	// Publishing the optional short name must not hold the task past the agent deadline.
	// With no agent timeout, the default budget starts only after the process settles.
	const agentDeadline = agentTimeout > 0 ? Date.now() + agentTimeout : undefined

	try {
		const racers: Promise<void>[] = [process]

		// Agent timeout: transition to background (command keeps running)
		if (agentTimeout > 0) {
			racers.push(
				new Promise<void>((resolve) => {
					agentTimeoutId = setTimeout(() => {
						runInBackground = true
						process.continue()
						task.supersedePendingAsk()
						resolve()
					}, agentTimeout)
				}),
			)
		}

		// User timeout: abort the command (existing behavior)
		if (commandExecutionTimeout > 0) {
			racers.push(
				new Promise<void>((_, reject) => {
					userTimeoutId = setTimeout(() => {
						isUserTimedOut = true
						process.abort()
						reject(new Error(`Command execution timed out after ${commandExecutionTimeout}ms`))
					}, commandExecutionTimeout)
				}),
			)
		}

		await Promise.race(racers)
	} catch (error) {
		if (isUserTimedOut) {
			const status: CommandExecutionStatus = { executionId, status: "timeout" }
			postCommandExecutionStatus(provider, status)
			await task.say("error", t("common:errors:command_timeout", { seconds: commandExecutionTimeoutSeconds }))
			task.didToolFailInCurrentTurn = true
			return [
				false,
				`The command was terminated after exceeding a user-configured ${commandExecutionTimeoutSeconds}s timeout. Do not try to re-run the command.`,
			]
		}
		throw error
	} finally {
		clearTimeout(agentTimeoutId)
		clearTimeout(userTimeoutId)
		clearTimeout(pendingCommandOutputEmitTimer)
		task.terminalProcesses.delete(toolCallId)
	}

	if (shellIntegrationError) {
		throw shellIntegrationError
	}

	// Wait for a short delay to ensure all messages are sent to the webview.
	// This delay allows time for non-awaited promises to be created and
	// for their associated messages to be sent to the webview, maintaining
	// the correct order of messages (although the webview is smart about
	// grouping command_output messages despite any gaps anyways).
	await delay(50)

	// A manual Continue returns without waiting. Normal completion also emits
	// "continue", so the completion flag separates the two cases.
	// The agent deadline also releases a command whose storage is still pending.
	if (!runInBackground && !completed && !(detached && !completionStarted)) {
		let timeout: NodeJS.Timeout | undefined
		try {
			await Promise.race([
				onCompletedPromise,
				new Promise<void>((resolve) => {
					timeout = setTimeout(
						resolve,
						Math.max(0, Math.min(10000, (agentDeadline ?? Date.now() + 10000) - Date.now())),
					)
				}),
			])
		} finally {
			clearTimeout(timeout)
		}
	}

	if (completed) {
		const currentWorkingDir = terminal.getCurrentWorkingDirectory().toPosix()

		// Use persisted output format when output was truncated and spilled to disk
		if (persistedResult?.truncated) {
			return [false, formatPersistedOutput(persistedResult, exitDetails, currentWorkingDir)]
		}

		// Use inline format for small outputs (original behavior with exit status).
		if (exitDetails === undefined) {
			result += "<VSCE exitDetails == undefined: terminal output and command execution status is unknown.>"
		} else if (!exitDetails.signalName && exitDetails.exitCode === undefined) {
			result += "<VSCE exit code is undefined: terminal output and command execution status is unknown.>"
		}

		const exitStatus = formatExitStatus(exitDetails)

		return [
			false,
			`Command executed in terminal within working directory '${currentWorkingDir}'. ${exitStatus}\nOutput:\n${result}`,
		]
	} else {
		// A completed snapshot is still bounded by the configured preview size.
		// The compressor applies chat display limits, not terminalOutputPreviewSize.
		// A completed snapshot is still bounded by the configured preview size.
		// The compressor applies chat display limits, not terminalOutputPreviewSize.
		const preview = receivedSnapshot
			? truncateOutput(result, undefined, previewBytes)
			: interceptor?.getPreview() || latestCompressedOutput
		return [
			false,
			[
				receivedSnapshot || exitDetails
					? (exitDetails ? formatExitStatus(exitDetails) : "Command finished.") + " Output is being saved."
					: `Command is still running in terminal ${workingDir ? ` from '${workingDir.toPosix()}'` : ""}.`,
				preview.length > 0 ? `Here's the output so far:\n${preview}\n` : "\n",
				receivedSnapshot || exitDetails
					? "Use read_command_output to list saved output once available."
					: "You will be updated on the terminal status and new output in the future.",
			].join("\n"),
		]
	}
}

/**
 * Format exit status from ExitCodeDetails
 */
function formatExitStatus(exitDetails: ExitCodeDetails | undefined): string {
	if (exitDetails === undefined) {
		return "Exit code: <undefined, notify user>"
	}

	if (exitDetails.signalName) {
		let status = `Process terminated by signal ${exitDetails.signalName}`
		if (exitDetails.coreDumpPossible) {
			status += " - core dump possible"
		}
		return status
	}

	if (exitDetails.exitCode === undefined) {
		return "Exit code: <undefined, notify user>"
	}

	let status = ""
	if (exitDetails.exitCode !== 0) {
		status += "Command execution was not successful, inspect the cause and adjust as needed.\n"
	}
	status += `Exit code: ${exitDetails.exitCode}`
	return status
}

/**
 * Format persisted output result for tool response when output was truncated
 */
function formatPersistedOutput(
	result: PersistedCommandOutput,
	exitDetails: ExitCodeDetails | undefined,
	workingDir: string,
): string {
	const exitStatus = formatExitStatus(exitDetails)
	const sizeStr = formatBytes(result.totalBytes)
	const artifactId = result.artifactId ?? (result.artifactPath ? path.basename(result.artifactPath) : "")

	return [
		`Command executed in '${workingDir}'. ${exitStatus}`,
		"",
		artifactId
			? `Output (${sizeStr}) persisted. Artifact ID: ${artifactId}`
			: `Output (${sizeStr}) could not be published as a readable artifact.`,
		"",
		"Preview:",
		result.preview,
		...(artifactId ? ["", "Use read_command_output tool to view full output if needed."] : []),
	].join("\n")
}

/**
 * Format bytes to human-readable string
 */
function formatBytes(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes}B`
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)}KB`
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

export const executeCommandTool = new ExecuteCommandTool()
