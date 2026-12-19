import type OpenAI from "openai"
import type * as vscode from "vscode"

import type { McpServer, ModelInfo } from "@roo-code/types"

import type { ClineProvider } from "../../webview/ClineProvider"
import type { McpHub } from "../../../services/mcp/McpHub"
import { DEFERRED_BUILTIN_TOOLS } from "../../../shared/tools"
import { McpToolStatusTracker } from "../mcpToolStatus"

vi.mock("../../../services/code-index/code-index-manager-registry", () => ({
	CodeIndexManagerRegistry: {
		getOrCreate: () => ({ isFeatureEnabled: false, isFeatureConfigured: false, isInitialized: false }),
	},
}))

import { buildNativeToolsArrayWithRestrictions } from "../build-tools"

type ProviderDouble = {
	context: Pick<vscode.ExtensionContext, "extensionPath" | "globalStoragePath" | "storagePath" | "logPath">
	getMcpHub: () => Pick<McpHub, "getServers"> | undefined
}

function makeProvider(servers: McpServer[] = []): ClineProvider {
	const provider: ProviderDouble = {
		context: { extensionPath: "/mock", globalStoragePath: "/mock", storagePath: "/mock", logPath: "/mock" },
		getMcpHub: () => ({ getServers: () => servers }),
	}
	return provider as ClineProvider
}

function toolNames(tools: OpenAI.Chat.ChatCompletionTool[]): string[] {
	return tools
		.filter((t): t is OpenAI.Chat.ChatCompletionFunctionTool => "function" in t && Boolean(t.function))
		.map((t) => t.function.name)
}

function makeTaskDouble(attachedBuiltinToolNames = new Set<string>()) {
	return {
		attachedMcpToolNames: new Set<string>(),
		initializeAttachedMcpTools: vi.fn().mockResolvedValue(undefined),
		mcpToolStatus: new McpToolStatusTracker(() => {}),
		attachedBuiltinToolNames,
		syncAttachedBuiltinToolsFromHistory: vi.fn(),
	}
}

describe("buildNativeToolsArrayWithRestrictions deferred built-in tools", () => {
	it("keeps subagent delegation eager and defers only rare built-in schemas behind load_tools", async () => {
		const attached = new Set<string>()
		const task = makeTaskDouble(attached)

		const initial = await buildNativeToolsArrayWithRestrictions({
			task,
			provider: makeProvider(),
			cwd: "/workspace",
			mode: "code",
			customModes: [],
			experiments: {},
			apiConfiguration: undefined,
		})
		const initialNames = toolNames(initial.tools)
		expect(initialNames).toContain("read_file")
		expect(initialNames).toContain("attempt_completion")
		expect(initialNames).toContain("run_subagents")
		expect(initialNames).toContain("new_task")
		expect(initialNames).toContain("load_tools")
		for (const deferred of DEFERRED_BUILTIN_TOOLS) {
			expect(initialNames).not.toContain(deferred)
		}

		attached.add("render_widget")
		attached.add("schedule")
		attached.add("fetch_url")
		attached.add("web_search")

		const afterAttach = await buildNativeToolsArrayWithRestrictions({
			task,
			provider: makeProvider(),
			cwd: "/workspace",
			mode: "code",
			customModes: [],
			experiments: {},
			apiConfiguration: undefined,
		})
		const afterNames = toolNames(afterAttach.tools)
		expect(afterNames).toContain("render_widget")
		expect(afterNames).toContain("schedule")
		expect(afterNames).toContain("fetch_url")
		expect(afterNames).toContain("web_search")
		expect(afterNames).toContain("load_tools")
	})

	it("defers duplicate edit tools even when model includes them, and attaches them on demand", async () => {
		const attached = new Set<string>()
		const task = makeTaskDouble(attached)
		const modelInfo: ModelInfo = {
			contextWindow: 128000,
			supportsPromptCache: false,
			includedTools: ["apply_diff", "write_to_file", "apply_patch", "edit", "edit_file", "search_replace"],
		}
		const build = () =>
			buildNativeToolsArrayWithRestrictions({
				task,
				provider: makeProvider(),
				cwd: "/workspace",
				mode: "code",
				customModes: [],
				experiments: {},
				apiConfiguration: undefined,
				modelInfo,
			})

		const beforeNames = toolNames((await build()).tools)
		expect(beforeNames).toContain("apply_diff")
		expect(beforeNames).toContain("write_to_file")
		expect(beforeNames).toContain("apply_patch")
		expect(beforeNames).not.toContain("edit")
		expect(beforeNames).not.toContain("edit_file")
		expect(beforeNames).not.toContain("search_replace")
		expect(beforeNames).toContain("load_tools")

		attached.add("edit")
		const attachedNames = toolNames((await build()).tools)
		expect(attachedNames).toContain("edit")
		expect(attachedNames).not.toContain("edit_file")
		expect(attachedNames).not.toContain("search_replace")
	})

	it("keeps eager delegation tools available and respects modelInfo.includedTools and disabledTools", async () => {
		const task = makeTaskDouble()
		const modelInfo: ModelInfo = {
			contextWindow: 128000,
			supportsPromptCache: false,
			includedTools: ["render_widget"],
		}

		const result = await buildNativeToolsArrayWithRestrictions({
			task,
			provider: makeProvider(),
			cwd: "/workspace",
			mode: "orchestrator",
			customModes: [],
			experiments: {},
			apiConfiguration: undefined,
			modelInfo,
			disabledTools: ["load_tools"],
		})
		const names = toolNames(result.tools)
		expect(names).toContain("new_task")
		expect(names).toContain("run_subagents")
		expect(names).toContain("render_widget")
		expect(names).not.toContain("load_tools")
		expect(names).not.toContain("schedule")
	})

	it("keeps Gemini allowedFunctionNames aligned when built-in tools are deferred and attached", async () => {
		const attached = new Set<string>(["render_widget"])
		const task = makeTaskDouble(attached)

		const result = await buildNativeToolsArrayWithRestrictions({
			task,
			provider: makeProvider(),
			cwd: "/workspace",
			mode: "code",
			customModes: [],
			experiments: {},
			apiConfiguration: undefined,
			includeAllToolsWithRestrictions: true,
		})
		const declaredNames = toolNames(result.tools)
		expect(declaredNames).toContain("load_tools")
		expect(declaredNames).toContain("render_widget")
		expect(declaredNames).toContain("run_subagents")
		expect(declaredNames).toContain("new_task")
		expect(declaredNames).not.toContain("schedule")
		expect(result.allowedFunctionNames).toContain("load_tools")
		expect(result.allowedFunctionNames).toContain("render_widget")
		expect(result.allowedFunctionNames).toContain("run_subagents")
		expect(result.allowedFunctionNames).toContain("new_task")
		expect(result.allowedFunctionNames).not.toContain("schedule")
	})

	it("keeps the fresh code-mode tool payload within the measured budget", async () => {
		const result = await buildNativeToolsArrayWithRestrictions({
			task: makeTaskDouble(),
			provider: makeProvider(),
			cwd: "/workspace",
			mode: "code",
			customModes: [],
			experiments: {},
			apiConfiguration: undefined,
			hasActiveSubagents: false,
			hasBackgroundCommands: false,
			hasTruncatedCommandOutput: false,
		})
		const bytes = Buffer.byteLength(JSON.stringify(result.tools))
		// Measured baseline via this builder (includes load_tools, fresh task:
		// no subagents/background/truncated output). Failing here means schemas
		// grew again — defer or trim before raising the budget.
		expect(bytes).toBeLessThanOrEqual(22000)
	})

	it("advertises read_command_output only after a truncated command output exists", async () => {
		const task = makeTaskDouble()
		const build = (hasTruncatedCommandOutput: boolean) =>
			buildNativeToolsArrayWithRestrictions({
				task,
				provider: makeProvider(),
				cwd: "/workspace",
				mode: "code",
				customModes: [],
				experiments: {},
				apiConfiguration: undefined,
				hasTruncatedCommandOutput,
			})

		expect(toolNames((await build(false)).tools)).not.toContain("read_command_output")
		expect(toolNames((await build(true)).tools)).toContain("read_command_output")
	})
})
