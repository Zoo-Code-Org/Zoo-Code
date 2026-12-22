import { useCallback, useState, memo, useMemo } from "react"
import { useEvent } from "react-use"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { ChevronDown, ChevronRight, OctagonX, Terminal } from "lucide-react"

import {
	type ExtensionMessage,
	type CommandExecutionStatus,
	commandExecutionStatusSchema,
	DEFAULT_COLLAPSE_COMMAND_OUTPUT_BY_DEFAULT,
} from "@roo-code/types"

import { safeJsonParse } from "@roo/core"
import { COMMAND_OUTPUT_STRING } from "@roo/combineCommandSequences"
import { parseCommand } from "@roo/parse-command"

import { vscode } from "@src/utils/vscode"
import { extractPatternsFromCommand } from "@src/utils/command-parser"
import { useExtensionState } from "@src/context/ExtensionStateContext"
import { cn } from "@src/lib/utils"

import { Button, StandardTooltip } from "@src/components/ui"
import CodeBlock from "@src/components/common/CodeBlock"

import { CommandPatternSelector } from "./CommandPatternSelector"
import { TerminalOutput } from "./TerminalOutput"

// Module-level cache of the most recent status for each executionId. Populated
// by every onMessage handler so that a CommandExecution component that mounts
// after the "started" event was already delivered can recover the status from
// the cache rather than staying stuck at null.
const statusCache = new Map<string, CommandExecutionStatus>()

interface CommandPattern {
	pattern: string
	description?: string
}

interface CommandExecutionProps {
	executionId: string
	text?: string
	icon?: JSX.Element | null
	title?: JSX.Element | null
	isDenied?: boolean
	/** Render completed commands as a single expandable summary row */
	compact?: boolean
	/**
	 * True while this command is the newest row in the feed. Auto-approval sets
	 * isAnswered before the "started" status arrives, which would otherwise let
	 * the row flash into compact form and back, jumping the chat layout.
	 */
	isLive?: boolean
}

export const CommandExecution = ({
	executionId,
	text,
	icon,
	title,
	isDenied = false,
	compact = false,
	isLive = false,
}: CommandExecutionProps) => {
	const { t } = useAppTranslation()
	const {
		terminalShellIntegrationDisabled = false,
		collapseCommandOutputByDefault = DEFAULT_COLLAPSE_COMMAND_OUTPUT_BY_DEFAULT,
		destructiveCommandGuardEnabled = false,
		allowedCommands = [],
		deniedCommands = [],
		setAllowedCommands,
		setDeniedCommands,
	} = useExtensionState()

	const { command, output: parsedOutput } = useMemo(() => parseCommandAndOutput(text), [text])

	// Apply the preference on mount. Manual toggles remain in control afterwards.
	const [isExpanded, setIsExpanded] = useState(!collapseCommandOutputByDefault && terminalShellIntegrationDisabled)
	const [isCompactExpanded, setIsCompactExpanded] = useState(false)
	const [streamingOutput, setStreamingOutput] = useState("")
	// Initialize from the module-level cache so that components mounting after
	// the "started" event was delivered still show the running indicator.
	const [status, setStatus] = useState<CommandExecutionStatus | null>(() => statusCache.get(executionId) ?? null)

	// The command's output can either come from the text associated with the
	// task message (this is the case for completed commands) or from the
	// streaming output (this is the case for running commands).
	const output = streamingOutput || parsedOutput

	// Extract command patterns from the actual command that was executed
	const commandPatterns = useMemo<CommandPattern[]>(() => {
		// First get all individual commands (including subshell commands) using parseCommand
		const { commands: allCommands } = parseCommand(command)

		// Then extract patterns from each command using the existing pattern extraction logic
		const allPatterns = new Set<string>()

		// Add all individual commands first. Multi-line patterns (e.g. heredocs,
		// unterminated quotes) are opaque tokens and must not be added verbatim --
		// their body lines would surface as approvable patterns. Only add
		// single-line commands; multi-line tokens are covered by pattern extraction.
		allCommands.forEach((cmd) => {
			if (cmd.trim() && !cmd.includes("\n")) {
				allPatterns.add(cmd.trim())
			}
		})

		// Then add extracted patterns for each command
		allCommands.forEach((cmd) => {
			const patterns = extractPatternsFromCommand(cmd)
			patterns.forEach((pattern) => allPatterns.add(pattern))
		})

		return Array.from(allPatterns).map((pattern) => ({
			pattern,
		}))
	}, [command])

	// Handle pattern changes
	const handleAllowPatternChange = (pattern: string) => {
		const isAllowed = allowedCommands.includes(pattern)
		const newAllowed = isAllowed ? allowedCommands.filter((p) => p !== pattern) : [...allowedCommands, pattern]
		const newDenied = deniedCommands.filter((p) => p !== pattern)

		setAllowedCommands(newAllowed)
		setDeniedCommands(newDenied)

		vscode.postMessage({
			type: "updateSettings",
			updatedSettings: { allowedCommands: newAllowed, deniedCommands: newDenied },
		})
	}

	const handleDenyPatternChange = (pattern: string) => {
		const isPatternDenied = deniedCommands.includes(pattern)
		const newDenied = isPatternDenied ? deniedCommands.filter((p) => p !== pattern) : [...deniedCommands, pattern]
		const newAllowed = allowedCommands.filter((p) => p !== pattern)

		setAllowedCommands(newAllowed)
		setDeniedCommands(newDenied)

		vscode.postMessage({
			type: "updateSettings",
			updatedSettings: { allowedCommands: newAllowed, deniedCommands: newDenied },
		})
	}

	const onMessage = useCallback(
		(event: MessageEvent) => {
			const message: ExtensionMessage = event.data

			if (message.type === "commandExecutionStatus") {
				const result = commandExecutionStatusSchema.safeParse(safeJsonParse(message.text, {}))

				if (result.success) {
					const data = result.data

					if (data.executionId !== executionId) {
						return
					}

					switch (data.status) {
						case "started":
							// Cache the started status so a component that mounts
							// after this event (e.g. after auto-approval causes a
							// fast remount) can recover the running indicator.
							statusCache.set(executionId, data)
							setStatus(data)
							break
						case "exited":
						case "error":
						case "timeout":
							// Terminal states clear the cache so a fresh component
							// mounting after execution ends does not inherit a stale
							// "started" entry and incorrectly show the pulse dot.
							// Map.delete on a missing key is a no-op, so duplicate
							// deletes (e.g. error followed by exited) are safe.
							statusCache.delete(executionId)
							setStatus(data)
							break
						case "fallback":
							// Not a terminal state -- signals a mid-execution retry
							// via execa after a shell integration failure. A new
							// "started" event will follow, so leave the cache intact.
							if (!collapseCommandOutputByDefault) {
								setIsExpanded(true)
							}
							break
						case "output":
							setStreamingOutput(data.output)
							break
						default:
							setStatus(data)
							break
					}
				}
			}
		},
		[executionId, collapseCommandOutputByDefault],
	)

	useEvent("message", onMessage)

	const singleLineCommand = useMemo(() => command.replace(/\s+/g, " ").trim(), [command])
	const isTerminalStatus = status?.status === "exited" || status?.status === "error" || status?.status === "timeout"
	const isRunningCompact = status?.status === "started" || (isLive && !isTerminalStatus)
	// Keep auto-approved/answered commands compact from the first frame so they never
	// flash open as a large terminal box and slam shut on completion.
	const showCompactSummary = compact && !isCompactExpanded && !isDenied

	if (showCompactSummary) {
		return (
			<div
				onClick={() => setIsCompactExpanded(true)}
				title={command}
				className="group flex items-center gap-2 rounded-lg px-2 py-0.5 text-[13px] text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground cursor-pointer select-none transition-colors">
				<span className="w-[88px] shrink-0 truncate text-[12px] text-vscode-descriptionForeground/80">
					{isRunningCompact
						? t("chat:commandExecution.runningVerb", { defaultValue: "Running" })
						: t("chat:stepGroup.actions.ranCommand", { defaultValue: "Ran" })}
				</span>
				<Terminal className="size-3.5 shrink-0 opacity-70" />
				<span className="min-w-0 flex-1 truncate font-mono text-xs text-vscode-foreground/90">
					{singleLineCommand || "..."}
				</span>
				{isRunningCompact && <span className="rounded-full size-1.5 shrink-0 bg-yellow-500 animate-pulse" />}
				{status?.status === "started" && (
					<button
						type="button"
						onClick={(e) => {
							e.stopPropagation()
							vscode.postMessage({
								type: "terminalOperation",
								terminalOperation: "abort",
							})
						}}
						title={t("chat:commandExecution.abort")}
						aria-label={t("chat:commandExecution.abort")}
						className="inline-flex size-5 shrink-0 items-center justify-center rounded border-0 bg-transparent text-vscode-descriptionForeground hover:bg-vscode-foreground/10 hover:text-vscode-errorForeground cursor-pointer">
						<OctagonX className="size-3.5" aria-hidden />
					</button>
				)}
				{status?.status === "exited" && (
					<span
						className={cn(
							"rounded-full size-1.5 shrink-0",
							status.exitCode === 0 ? "bg-green-500/80" : "bg-red-500/80",
						)}
					/>
				)}
				{(status?.status === "error" || status?.status === "timeout") && (
					<span className="rounded-full size-1.5 shrink-0 bg-red-500/80" />
				)}
				<ChevronRight className="size-3.5 shrink-0 opacity-45 group-hover:opacity-100 transition-opacity" />
			</div>
		)
	}

	return (
		<>
			<div className="flex flex-row items-center justify-between gap-2 mb-1">
				<div className="flex flex-row items-center gap-2">
					{icon}
					{title}
					{status?.status === "started" && (
						<StandardTooltip content={t("chat:commandExecution.running")}>
							<div className="rounded-full size-2 bg-yellow-500 animate-pulse" />
						</StandardTooltip>
					)}
					{status?.status === "exited" && (
						<div className="flex flex-row items-center gap-2 font-mono text-xs">
							<StandardTooltip
								content={t("chat:commandExecution.exitStatus", { exitCode: status.exitCode })}>
								<div
									className={cn(
										"rounded-full size-2",
										status.exitCode === 0 ? "bg-green-600" : "bg-red-600",
									)}
								/>
							</StandardTooltip>
						</div>
					)}
					{status?.status === "error" && (
						<div className="flex flex-row items-center gap-2 font-mono text-xs text-vscode-errorForeground">
							<StandardTooltip content={status.message ?? t("chat:commandExecution.malformedCommand")}>
								<div className="rounded-full size-2 bg-red-600" />
							</StandardTooltip>
						</div>
					)}
				</div>
				<div className=" flex flex-row items-center justify-between gap-2 px-1">
					<div className="flex flex-row items-center gap-1">
						{status?.status === "started" && (
							<div className="flex flex-row items-center gap-2 font-mono text-xs">
								{status.pid && (
									<div className="whitespace-nowrap">
										{t("chat:commandExecution.pid", { pid: status.pid })}
									</div>
								)}
								<StandardTooltip content={t("chat:commandExecution.abort")}>
									<Button
										variant="ghost"
										size="icon"
										onClick={() =>
											vscode.postMessage({
												type: "terminalOperation",
												terminalOperation: "abort",
											})
										}>
										<OctagonX className="size-4" />
									</Button>
								</StandardTooltip>
							</div>
						)}
						{output.length > 0 && (
							<Button variant="ghost" size="icon" onClick={() => setIsExpanded(!isExpanded)}>
								<ChevronDown
									className={cn(
										"size-4 transition-transform duration-300",
										isExpanded && "rotate-180",
									)}
								/>
							</Button>
						)}
						{compact && isCompactExpanded && (
							<Button variant="ghost" size="icon" onClick={() => setIsCompactExpanded(false)}>
								<ChevronDown className="size-4 rotate-180" />
							</Button>
						)}
					</div>
				</div>
			</div>

			<div className="bg-vscode-editor-background border border-vscode-panel-border rounded-[10px] overflow-hidden ml-6 mt-2">
				<div className="p-2">
					<CodeBlock source={command} language="shell" />
					<OutputContainer isExpanded={isExpanded} output={output} />
				</div>
				{command && command.trim() && !destructiveCommandGuardEnabled && !isDenied && (
					<CommandPatternSelector
						patterns={commandPatterns}
						allowedCommands={allowedCommands}
						deniedCommands={deniedCommands}
						onAllowPatternChange={handleAllowPatternChange}
						onDenyPatternChange={handleDenyPatternChange}
					/>
				)}
			</div>
		</>
	)
}

CommandExecution.displayName = "CommandExecution"

const OutputContainerInternal = ({ isExpanded, output }: { isExpanded: boolean; output: string }) => (
	<div
		className={cn("overflow-hidden", {
			"max-h-0": !isExpanded,
			"max-h-[100%] mt-1 pt-1 border-t border-border/25": isExpanded,
		})}>
		{output.length > 0 && <TerminalOutput content={output} />}
	</div>
)

const OutputContainer = memo(OutputContainerInternal)

const parseCommandAndOutput = (text: string | undefined) => {
	if (!text) {
		return { command: "", output: "" }
	}

	const index = text.indexOf(COMMAND_OUTPUT_STRING)

	if (index === -1) {
		return { command: text, output: "" }
	}

	return {
		command: text.slice(0, index),
		output: text.slice(index + COMMAND_OUTPUT_STRING.length),
	}
}
