import path from "path"

import type OpenAI from "openai"

import type { ProviderSettings, ModeConfig, ModelInfo } from "@roo-code/types"
import { DEFAULT_BROWSER_SETTINGS, resolveMcpDynamicLoadSettings, type McpDynamicLoadSettings } from "@roo-code/types"
import { customToolRegistry, formatNative } from "@roo-code/core"

import type { ClineProvider } from "../webview/ClineProvider"
import type { Task } from "./Task"
import { getMcpToolCatalog } from "../prompts/tools/native-tools/mcp_server"
import { getRooDirectoriesForCwd } from "../../services/roo-config/index.js"
import { DEFERRED_BUILTIN_TOOLS } from "../../shared/tools"
import { getModeBySlug, defaultModeSlug } from "../../shared/modes"

import { getNativeTools, getMcpServerTools } from "../prompts/tools/native-tools"
import loadToolsTool from "../prompts/tools/native-tools/load_tools"
import {
	filterNativeToolsForMode,
	filterMcpToolsForMode,
	resolveToolAlias,
} from "../prompts/tools/filter-tools-for-mode"

interface BuildToolsOptions {
	task?: Pick<Task, "attachedMcpToolNames" | "initializeAttachedMcpTools" | "mcpToolStatus"> & {
		attachedBuiltinToolNames?: Set<string>
		syncAttachedBuiltinToolsFromHistory?: () => void
	}
	/** The resolved values from ClineProvider.getState. Absent values use the defaults. */
	mcpDynamicLoad?: McpDynamicLoadSettings
	provider: ClineProvider
	cwd: string
	mode: string | undefined
	customModes: ModeConfig[] | undefined
	experiments: Record<string, boolean> | undefined
	apiConfiguration: ProviderSettings | undefined
	disabledTools?: string[]
	modelInfo?: ModelInfo
	browserToolEnabled?: boolean
	hasActiveSubagents?: boolean
	hasBackgroundCommands?: boolean
	/**
	 * If true, returns all tools without mode filtering, but also includes
	 * the list of allowed tool names for use with allowedFunctionNames.
	 * This enables providers that support function call restrictions (e.g., Gemini)
	 * to pass all tool definitions while restricting callable tools.
	 */
	includeAllToolsWithRestrictions?: boolean
}

interface BuildToolsResult {
	/**
	 * The tools to pass to the model.
	 * If includeAllToolsWithRestrictions is true, this includes ALL tools.
	 * Otherwise, it includes only mode-filtered tools.
	 */
	tools: OpenAI.Chat.ChatCompletionTool[]
	/**
	 * The names of tools that are allowed to be called based on mode restrictions.
	 * Only populated when includeAllToolsWithRestrictions is true.
	 * Use this with allowedFunctionNames in providers that support it.
	 */
	allowedFunctionNames?: string[]
}

/**
 * Extracts the function name from a tool definition.
 *
 * @param tool A chat-completion tool definition (function tool in practice).
 * @returns The tool's function name.
 */
function getToolName(tool: OpenAI.Chat.ChatCompletionTool): string {
	return (tool as OpenAI.Chat.ChatCompletionFunctionTool).function.name
}

/** Spec: McpToolOrder.tla. A catalog reorder keeps the order, and an append keeps the sent prefix. */
function inAttachOrder(tools: OpenAI.Chat.ChatCompletionTool[], attached: Iterable<string>) {
	const byName = new Map(tools.map((tool) => [getToolName(tool), tool]))
	return [...attached].flatMap((name) => byName.get(name) ?? [])
}

/**
 * Builds the complete tools array for native protocol requests.
 * Combines native tools and MCP tools, filtered by mode restrictions.
 *
 * @param options - Configuration options for building the tools
 * @returns Array of filtered native and MCP tools
 */
/**
 * Builds the complete tools array for native protocol requests with optional mode restrictions.
 * When includeAllToolsWithRestrictions is true, returns ALL tools but also provides
 * the list of allowed tool names for use with allowedFunctionNames.
 *
 * This enables providers like Gemini to pass all tool definitions to the model
 * (so it can reference historical tool calls) while restricting which tools
 * can actually be invoked via allowedFunctionNames in toolConfig.
 *
 * @param options - Configuration options for building the tools
 * @returns BuildToolsResult with tools array and optional allowedFunctionNames
 */
export async function buildNativeToolsArrayWithRestrictions(options: BuildToolsOptions): Promise<BuildToolsResult> {
	const {
		provider,
		cwd,
		mode,
		customModes,
		experiments,
		apiConfiguration,
		disabledTools,
		modelInfo,
		includeAllToolsWithRestrictions,
	} = options

	// Take the build order before the first await.
	const reportMcpToolStatus = options.task?.mcpToolStatus.begin()

	const mcpHub = provider.getMcpHub()

	// Get CodeIndexManager for feature checking.
	const { CodeIndexManagerRegistry } = await import("../../services/code-index/code-index-manager-registry")
	const codeIndexManager = CodeIndexManagerRegistry.getOrCreate(provider.context, cwd)

	// Build settings object for tool filtering.
	const browserToolEnabled =
		options.browserToolEnabled ?? provider.getBrowserToolEnabled?.() ?? DEFAULT_BROWSER_SETTINGS.browserToolEnabled

	const filterSettings = {
		todoListEnabled: apiConfiguration?.todoListEnabled ?? true,
		browserToolEnabled,
		hasActiveSubagents: options.hasActiveSubagents,
		hasBackgroundCommands: options.hasBackgroundCommands,
		disabledTools,
		modelInfo,
	}

	// Resolve mode config to get allowedMcpServers for MCP server filtering.
	const modeConfig = getModeBySlug(mode ?? defaultModeSlug, customModes)
	const allowedMcpServers = modeConfig?.allowedMcpServers

	// Filter MCP tools based on mode restrictions and the effective tool policy:
	// the same disabledTools/modelInfo the native filter consumes also gate the
	// dynamic mcp--* declarations, which all represent use_mcp_tool.
	const mcpTools = getMcpServerTools(mcpHub, allowedMcpServers)
	let filteredMcpTools = filterMcpToolsForMode(mcpTools, mode, customModes, experiments, {
		disabledTools,
		modelInfo,
	})
	const mcpDynamicLoad = options.mcpDynamicLoad ?? resolveMcpDynamicLoadSettings({})
	const searchTurns = mcpDynamicLoad["mcp.dynamicLoad.searchTurns"]
	const totalScoped = filteredMcpTools.length
	const gated =
		options.task !== undefined && searchTurns > 0 && totalScoped > mcpDynamicLoad["mcp.dynamicLoad.threshold"]

	// Check if the model supports images for read_file tool description.
	const supportsImages = modelInfo?.supportsImages ?? false

	// Build native tools with dynamic read_file tool based on settings.
	const nativeTools = getNativeTools({
		supportsImages,
		mcpLoad: gated,
	})

	// Filter native tools based on mode restrictions. The allowlist is forwarded so the
	// access_mcp_resource availability check only considers resources from allowed servers;
	// otherwise a restricted mode could still read resources from disallowed servers.
	let filteredNativeTools = filterNativeToolsForMode(
		nativeTools,
		mode,
		customModes,
		experiments,
		codeIndexManager,
		filterSettings,
		mcpHub,
		allowedMcpServers,
	)

	let advertisedNativeTools = nativeTools
	if (options.task?.attachedBuiltinToolNames) {
		options.task.syncAttachedBuiltinToolsFromHistory?.()
		const attachedBuiltins = options.task.attachedBuiltinToolNames
		const explicitlyIncluded = new Set(
			modelInfo?.includedTools?.map((toolName) => resolveToolAlias(toolName)) ?? [],
		)
		const effectiveMode = mode ?? defaultModeSlug
		let deferredAny = false

		const shouldDeferTool = (tool: OpenAI.Chat.ChatCompletionTool): boolean => {
			const canonical = resolveToolAlias(getToolName(tool))
			if (!DEFERRED_BUILTIN_TOOLS.has(canonical)) {
				return false
			}
			if (effectiveMode === "orchestrator" && canonical === "new_task") {
				return false
			}
			if (explicitlyIncluded.has(canonical) || attachedBuiltins.has(canonical)) {
				return false
			}
			return true
		}

		filteredNativeTools = filteredNativeTools.filter((tool) => {
			if (shouldDeferTool(tool)) {
				deferredAny = true
				return false
			}
			return true
		})

		if (deferredAny) {
			const disabledSet = new Set(disabledTools?.map((t) => resolveToolAlias(t)) ?? [])
			const excludedSet = new Set(modelInfo?.excludedTools?.map((t) => resolveToolAlias(t)) ?? [])
			if (!disabledSet.has("load_tools") && !excludedSet.has("load_tools")) {
				const insertBeforeMcpLoad = (toolsList: OpenAI.Chat.ChatCompletionTool[]) => {
					const mcpLoadIdx = toolsList.findIndex((tool) => getToolName(tool) === "mcp_load")
					if (mcpLoadIdx >= 0) {
						return [...toolsList.slice(0, mcpLoadIdx), loadToolsTool, ...toolsList.slice(mcpLoadIdx)]
					}
					return [...toolsList, loadToolsTool]
				}
				filteredNativeTools = insertBeforeMcpLoad(filteredNativeTools)
				advertisedNativeTools = insertBeforeMcpLoad(nativeTools)
			}
		}

		if (includeAllToolsWithRestrictions) {
			advertisedNativeTools = advertisedNativeTools.filter((tool) => !shouldDeferTool(tool))
		}
	}

	let advertisedMcpTools = mcpTools
	if (options.task && gated) {
		const scopedNames = new Set(filteredMcpTools.map(getToolName))
		const scopedTools = getMcpToolCatalog(mcpHub, allowedMcpServers)
			.filter(({ name }) => scopedNames.has(name))
			.map(({ serverName, tool }) => ({ serverName, toolName: tool.name, description: tool.description ?? "" }))
		await options.task.initializeAttachedMcpTools(scopedTools, {
			initialK: mcpDynamicLoad["mcp.dynamicLoad.initialK"],
			searchTurns,
		})
		// This gate limits advertised definitions. Existing execution authorization
		// still decides whether a requested tool call is permitted.
		const attached = options.task.attachedMcpToolNames
		filteredMcpTools = inAttachOrder(filteredMcpTools, attached)
		// Gemini also receives only attached MCP definitions, not the full catalog.
		advertisedMcpTools = inAttachOrder(mcpTools, attached)
	}
	const partial = gated && filteredMcpTools.length < totalScoped
	reportMcpToolStatus?.(partial ? { attachedToolNames: filteredMcpTools.map(getToolName), totalScoped } : null, gated)

	// Add custom tools if they are available and the experiment is enabled.
	let nativeCustomTools: OpenAI.Chat.ChatCompletionFunctionTool[] = []

	if (experiments?.customTools) {
		const toolDirs = getRooDirectoriesForCwd(cwd).map((dir) => path.join(dir, "tools"))
		await customToolRegistry.loadFromDirectoriesIfStale(toolDirs)
		const customTools = customToolRegistry.getAllSerialized()

		if (customTools.length > 0) {
			nativeCustomTools = customTools.map(formatNative)
		}
	}

	// Combine filtered tools (for backward compatibility and for allowedFunctionNames)
	const filteredTools = [...filteredNativeTools, ...filteredMcpTools, ...nativeCustomTools]

	// If includeAllToolsWithRestrictions is true, return ALL tools but provide
	// allowed names based on mode filtering
	if (includeAllToolsWithRestrictions) {
		// Combine ALL tools (unfiltered native + all MCP + custom)
		const allTools = [...advertisedNativeTools, ...advertisedMcpTools, ...nativeCustomTools]

		// Extract names of tools that are allowed based on mode filtering.
		// Resolve any alias names to canonical names to ensure consistency with allTools
		// (which uses canonical names). This prevents Gemini errors when tools are renamed
		// to aliases in filteredTools but allTools contains the original canonical names.
		const allowedFunctionNames = filteredTools.map((tool) => resolveToolAlias(getToolName(tool)))

		return {
			tools: allTools,
			allowedFunctionNames,
		}
	}

	// Default behavior: return only filtered tools
	return {
		tools: filteredTools,
	}
}
