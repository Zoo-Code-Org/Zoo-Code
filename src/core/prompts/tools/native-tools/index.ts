import type OpenAI from "openai"
import accessMcpResource from "./access_mcp_resource"
import { apply_diff } from "./apply_diff"
import applyPatch from "./apply_patch"
import askFollowupQuestion from "./ask_followup_question"
import attemptCompletion from "./attempt_completion"
import browserAction from "./browser_action"
import codebaseSearch from "./codebase_search"
import codeNavigation from "./code_navigation"
import editTool from "./edit"
import executeCommand from "./execute_command"
import fetchUrl from "./fetch_url"
import generateImage from "./generate_image"
import getDiagnostics from "./get_diagnostics"
import listFiles from "./list_files"
import loadToolsTool from "./load_tools"
import manageSubagentWorktree from "./manage_subagent_worktree"
import mcpLoadTool from "./mcp_load"
import memorySave from "./memory_save"
import messageSubagent from "./message_subagent"
import newTask from "./new_task"
import presentPlan from "./present_plan"
import readBackgroundOutput from "./read_background_output"
import readCommandOutput from "./read_command_output"
import renderWidget from "./render_widget"
import runSubagents from "./run_subagents"
import schedule from "./schedule"
import debugSession from "./debug_session"
import { createReadFileTool, type ReadFileToolOptions } from "./read_file"
import runSlashCommand from "./run_slash_command"
import skill from "./skill"
import searchReplace from "./search_replace"
import edit_file from "./edit_file"
import searchFiles from "./search_files"
import startBackgroundCommand from "./start_background_command"
import stopBackgroundCommand from "./stop_background_command"
import switchMode from "./switch_mode"
import updateTodoList from "./update_todo_list"
import webSearch from "./web_search"
import writeToFile from "./write_to_file"

export { getMcpServerTools } from "./mcp_server"
export { convertOpenAIToolToAnthropic, convertOpenAIToolsToAnthropic } from "./converters"
export type { ReadFileToolOptions } from "./read_file"

/**
 * Options for customizing the native tools array.
 */
export interface NativeToolsOptions {
	/** Whether the model supports image processing (default: false) */
	supportsImages?: boolean
	/** Whether dynamic MCP tool loading limits the attached MCP tools (default: false) */
	mcpLoad?: boolean
	/** Whether deferred built-in tools are gated behind load_tools (default: false) */
	loadTools?: boolean
}

/**
 * Get native tools array, optionally customizing based on settings.
 *
 * @param options - Configuration options for the tools
 * @returns Array of native tool definitions
 */
export function getNativeTools(options: NativeToolsOptions = {}): OpenAI.Chat.ChatCompletionTool[] {
	const { supportsImages = false, mcpLoad = false, loadTools = false } = options

	const readFileOptions: ReadFileToolOptions = {
		supportsImages,
	}

	return [
		accessMcpResource,
		apply_diff,
		applyPatch,
		askFollowupQuestion,
		attemptCompletion,
		browserAction,
		codebaseSearch,
		codeNavigation,
		executeCommand,
		fetchUrl,
		generateImage,
		getDiagnostics,
		listFiles,
		manageSubagentWorktree,
		memorySave,
		messageSubagent,
		newTask,
		presentPlan,
		readBackgroundOutput,
		renderWidget,
		runSubagents,
		readCommandOutput,
		schedule,
		debugSession,
		createReadFileTool(readFileOptions),
		runSlashCommand,
		skill,
		searchReplace,
		edit_file,
		editTool,
		searchFiles,
		startBackgroundCommand,
		stopBackgroundCommand,
		switchMode,
		updateTodoList,
		webSearch,
		writeToFile,
		...(loadTools ? [loadToolsTool] : []),
		...(mcpLoad ? [mcpLoadTool] : []),
	] satisfies OpenAI.Chat.ChatCompletionTool[]
}
