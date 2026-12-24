import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { getCommand, getCommandNames, isCommandName } from "../../services/command/commands"
import { EXPERIMENT_IDS, experiments } from "../../shared/experiments"
import { BaseTool, ToolCallbacks } from "./BaseTool"
import type { ToolUse } from "../../shared/tools"
import { isRealPathOutsideWorkspace } from "../../utils/pathUtils"
import { getModeBySlug } from "../../shared/modes"
import {
	buildSkillApprovalMessage,
	buildSkillResult,
	resolveSkillContentForMode,
} from "../../services/skills/skillInvocation"

interface RunSlashCommandParams {
	command: string
	args?: string
}

export class RunSlashCommandTool extends BaseTool<"run_slash_command"> {
	readonly name = "run_slash_command" as const

	async execute(params: RunSlashCommandParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { command: commandName, args } = params
		const { askApproval, handleError, pushToolResult } = callbacks

		// Check if run slash command experiment is enabled
		const provider = task.providerRef.deref()
		const state = await provider?.getState()
		const isRunSlashCommandEnabled = experiments.isEnabled(
			state?.experiments ?? {},
			EXPERIMENT_IDS.RUN_SLASH_COMMAND,
		)

		if (!isRunSlashCommandEnabled) {
			pushToolResult(
				formatResponse.toolError(
					"Run slash command is an experimental feature that must be enabled in settings. Please enable 'Run Slash Command' in the Experimental Settings section.",
				),
			)
			return
		}

		try {
			if (!commandName) {
				task.consecutiveMistakeCount++
				task.recordToolError("run_slash_command")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("run_slash_command", "command"))
				return
			}

			task.consecutiveMistakeCount = 0

			if (!isCommandName(commandName)) {
				task.recordToolError("run_slash_command")
				task.didToolFailInCurrentTurn = true
				pushToolResult(formatResponse.toolError("Expected a slash command name without a file path."))
				return
			}

			let denied = false
			const canRead = async (filePath: string) => {
				if (task.rooIgnoreController?.validateAccess(filePath) !== false) {
					return true
				}
				denied = true
				task.recordToolError("run_slash_command")
				task.didToolFailInCurrentTurn = true
				await task.say("rooignore_error", filePath)
				pushToolResult(formatResponse.toolError(formatResponse.rooIgnoreError(filePath)))
				return false
			}

			const command = await getCommand(task.cwd, commandName, async ({ filePath, entryPath, source }) => {
				if (!(await canRead(entryPath)) || !(await canRead(filePath))) {
					return false
				}
				const isOutsideWorkspace = await isRealPathOutsideWorkspace(filePath)
				denied = !(await askApproval(
					"tool",
					JSON.stringify({
						tool: "runSlashCommand",
						command: commandName,
						args,
						source,
						path: filePath,
						isOutsideWorkspace,
					}),
					undefined,
					true,
				))
				return !denied && (await canRead(entryPath)) && (await canRead(filePath))
			})
			if (denied) {
				return
			}

			if (!command) {
				const currentMode = await task.getTaskMode()
				const skillsManager = provider?.getSkillsManager()
				const skillContent = await resolveSkillContentForMode(skillsManager, commandName, currentMode)

				if (skillContent) {
					const skillMessage = buildSkillApprovalMessage(commandName, args, skillContent)
					const didApprove = await askApproval("tool", skillMessage)

					if (!didApprove) {
						return
					}

					pushToolResult(buildSkillResult(commandName, args, skillContent))
					return
				}

				// Get available commands for error message
				const availableCommands = await getCommandNames(task.cwd)
				task.recordToolError("run_slash_command")
				task.didToolFailInCurrentTurn = true
				pushToolResult(
					formatResponse.toolError(
						`Command '${commandName}' not found. Available commands: ${availableCommands.join(", ") || "(none)"}`,
					),
				)
				return
			}

			if (command.source === "built-in") {
				const toolMessage = JSON.stringify({
					tool: "runSlashCommand",
					command: commandName,
					args,
					source: command.source,
					description: command.description,
					mode: command.mode,
				})
				if (!(await askApproval("tool", toolMessage))) {
					return
				}
			}

			// Switch mode if specified in the command frontmatter
			if (command.mode) {
				const provider = task.providerRef.deref()
				const targetMode = getModeBySlug(command.mode, (await provider?.getState())?.customModes)
				if (targetMode) {
					await provider?.handleModeSwitch(command.mode)
				}
			}

			// Build the result message
			let result = `Command: /${commandName}`

			if (command.description) {
				result += `\nDescription: ${command.description}`
			}

			if (command.argumentHint) {
				result += `\nArgument hint: ${command.argumentHint}`
			}

			if (command.mode) {
				result += `\nMode: ${command.mode}`
			}

			if (args) {
				result += `\nProvided arguments: ${args}`
			}

			result += `\nSource: ${command.source}`
			result += `\n\n--- Command Content ---\n\n${command.content}`

			// Return the command content as the tool result
			pushToolResult(result)
		} catch (error) {
			await handleError("running slash command", error as Error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"run_slash_command">): Promise<void> {
		const commandName: string | undefined = block.params.command
		const args: string | undefined = block.params.args

		const partialMessage = JSON.stringify({
			tool: "runSlashCommand",
			command: commandName,
			args: args,
		})

		await task.ask("tool", partialMessage, block.partial).catch(() => {})
	}
}

export const runSlashCommandTool = new RunSlashCommandTool()
