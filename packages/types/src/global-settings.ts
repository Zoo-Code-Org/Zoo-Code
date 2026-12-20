import { z } from "zod"

import { codebaseIndexConfigSchema, codebaseIndexModelsSchema } from "./codebase-index.js"
import { experimentsSchema } from "./experiment.js"
import { historyItemSchema } from "./history.js"
import { customModePromptsSchema, customSupportPromptsSchema, modeConfigSchema } from "./mode.js"
import {
	type ProviderSettings,
	PROVIDER_SETTINGS_KEYS,
	providerSettingsEntrySchema,
	providerSettingsSchema,
} from "./provider-settings.js"
import { telemetrySettingsSchema } from "./telemetry.js"
import { toolNamesSchema } from "./tool.js"
import { type Keys } from "./type-fu.js"
import { languagesSchema } from "./vscode.js"
import { providerIdentifiers } from "./provider-identifiers.js"
import {
	mcpDynamicLoadThresholdSchema,
	mcpDynamicLoadInitialKSchema,
	mcpDynamicLoadSearchTurnsSchema,
	mcpDynamicLoadSearchKSchema,
} from "./mcp.js"

/**
 * Default delay in milliseconds after writes to allow diagnostics to detect potential problems.
 * Defaults to 0: the write path adds no artificial pacing by default, and post-save
 * diagnostics are reported after the (zero) delay. Users who rely on auto-formatters that
 * settle asynchronously (e.g. goimports for Go) can raise this setting to give formatters
 * time to settle before diagnostics are captured.
 */
export const DEFAULT_WRITE_DELAY_MS = 0

/**
 * Default values for the "auto-close files Zoo opened" settings.
 *
 * These are defined once here and consumed by every site that reads the setting
 * (DiffViewProvider save/revert, ClineProvider state serialization, and the
 * UISettings checkboxes) so there is a single source of truth for the default
 * behavior. Auto-closing edited tabs is opt-in: by default, files Zoo edits stay
 * open in the editor (the long-standing behavior). Users who want to save
 * context tokens by closing the edited tab after each edit can enable it.
 */
export const DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES = false
export const DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES_AFTER_USER_EDITED = false

export const BROWSER_VIEWPORT_SIZES = ["1280x800", "1440x900", "1024x768", "900x600"] as const
export type BrowserViewportSize = (typeof BROWSER_VIEWPORT_SIZES)[number]
export const browserViewportSizeSchema = z.enum(BROWSER_VIEWPORT_SIZES)

export const DEFAULT_BROWSER_SETTINGS = {
	alwaysAllowBrowser: false,
	browserToolEnabled: true,
	browserHeadless: false,
	browserUseSystemChrome: true,
	browserViewportSize: "1280x800" as BrowserViewportSize,
} as const
export const DEFAULT_AUTO_CLOSE_ZOO_OPENED_NEW_FILES = false

/**
 * Default fuzzy matching threshold for the multi-search-replace diff strategy.
 * A value of 1.0 (exact match) is used by default for safety, especially when
 * auto-approval for writes is enabled. This prevents unintended changes from
 * being applied due to minor mismatches. Users can lower this threshold manually
 * in settings to reduce "Edit Unsuccessful" errors caused by minor whitespace
 * or formatting differences, accepting a higher risk of unintended edits.
 */
export const DEFAULT_DIFF_FUZZY_THRESHOLD = 1.0

// Preserve the existing terminal-dependent output display until users opt in.
export const DEFAULT_COLLAPSE_COMMAND_OUTPUT_BY_DEFAULT = false

export const DEFAULT_TERMINAL_SANDBOX_ENABLED = false
export const DEFAULT_TERMINAL_SANDBOX_ALLOW_NETWORK = true
export const DEFAULT_TERMINAL_SANDBOX_WRITABLE_PATHS: string[] = []
export const DEFAULT_TERMINAL_SANDBOX_ALLOWED_HOSTS: string[] = []

export const DEFAULT_DESTRUCTIVE_COMMAND_GUARD_ENABLED = false

/** Whether new root tasks get a short generated title in the background. */
export const DEFAULT_TASK_TITLE_GENERATION_ENABLED = true

/**
 * Opt-in gate for workspace-scoped command lists. While off, those lists are
 * inert. The manifest scope is "application", so only user settings change
 * it. Every consumer shares this default.
 */
export const DEFAULT_WORKSPACE_COMMAND_LISTS_ENABLED = false

/**
 * Whether commands that are not explicitly auto-approved are automatically
 * denied (with a structured reason sent to the model) instead of prompting the
 * user. Opt-in: by default, unapproved commands still ask for confirmation.
 * Only engages when command auto-approval (`autoApprovalEnabled` +
 * `alwaysAllowExecute`) is on.
 */
export const DEFAULT_ALWAYS_DENY_UNAPPROVED_COMMANDS = false

/**
 * Terminal output preview size options for persisted command output.
 *
 * Controls how much command output is kept in memory as a "preview" before
 * the LLM decides to retrieve more via `read_command_output`. Larger previews
 * mean more immediate context but consume more of the context window.
 *
 * - `small`: 5KB preview - Best for long-running commands with verbose output
 * - `medium`: 10KB preview - Balanced default for most use cases
 * - `large`: 20KB preview - Best when commands produce critical info early
 *
 * @see OutputInterceptor - Uses this setting to determine when to spill to disk
 * @see PersistedCommandOutput - Contains the resulting preview and artifact reference
 */
export type TerminalOutputPreviewSize = "small" | "medium" | "large"

/**
 * Byte limits for each terminal output preview size.
 *
 * Maps preview size names to their corresponding byte thresholds.
 * When command output exceeds these thresholds, the excess is persisted
 * to disk and made available via the `read_command_output` tool.
 */
export const TERMINAL_PREVIEW_BYTES: Record<TerminalOutputPreviewSize, number> = {
	small: 5 * 1024, // 5KB
	medium: 10 * 1024, // 10KB
	large: 20 * 1024, // 20KB
}

/**
 * Default terminal output preview size.
 * The "medium" (10KB) setting provides a good balance between immediate
 * visibility and context window conservation for most use cases.
 */
export const DEFAULT_TERMINAL_OUTPUT_PREVIEW_SIZE: TerminalOutputPreviewSize = "medium"
/**
 * Default percentage of the context window at which automatic condensation runs.
 * 40% keeps long sessions compact on large-window models while leaving room for the current task.
 */
export const DEFAULT_AUTO_CONDENSE_CONTEXT_PERCENT = 40

/**
 * Default maximum number of workspace files listed in environment details.
 * Pass 0 to disable automatic file listing.
 */
export const DEFAULT_MAX_WORKSPACE_FILES = 100

/**
 * Minimum checkpoint timeout in seconds.
 */
export const MIN_CHECKPOINT_TIMEOUT_SECONDS = 10

/**
 * Maximum checkpoint timeout in seconds.
 */
export const MAX_CHECKPOINT_TIMEOUT_SECONDS = 60

/**
 * Default checkpoint timeout in seconds.
 */
export const DEFAULT_CHECKPOINT_TIMEOUT_SECONDS = 15

/**
 * GlobalSettings
 */

export const globalSettingsSchema = z.object({
	currentApiConfigName: z.string().optional(),
	listApiConfigMeta: z.array(providerSettingsEntrySchema).optional(),
	pinnedApiConfigs: z.record(z.string(), z.boolean()).optional(),
	pinnedModels: z.record(z.string(), z.boolean()).optional(),

	lastShownAnnouncementId: z.string().optional(),
	customInstructions: z.string().optional(),
	taskHistory: z.array(historyItemSchema).optional(),
	dismissedUpsells: z.array(z.string()).optional(),

	// Image generation settings (experimental) - flattened for simplicity
	imageGenerationProvider: z.enum([providerIdentifiers.openrouter]).optional(),
	openRouterImageApiKey: z.string().optional(),
	openRouterImageGenerationSelectedModel: z.string().optional(),

	customCondensingPrompt: z.string().optional(),

	autoApprovalEnabled: z.boolean().optional(),
	alwaysAllowReadOnly: z.boolean().optional(),
	alwaysAllowReadOnlyOutsideWorkspace: z.boolean().optional(),
	/**
	 * Gitignore-style patterns naming the files that may be read without
	 * approval, even when `alwaysAllowReadOnly` is off. Resolved relative to the
	 * workspace root; absolute patterns are also accepted.
	 */
	allowedReadFiles: z.array(z.string()).optional(),
	alwaysAllowWrite: z.boolean().optional(),
	alwaysAllowWriteOutsideWorkspace: z.boolean().optional(),
	alwaysAllowWriteProtected: z.boolean().optional(),
	/**
	 * Gitignore-style path patterns, relative to the workspace root, whose files
	 * may be created/edited without approval even when `alwaysAllowWrite` is off.
	 *
	 * Lets a user grant a narrow, path-scoped write permission (for example a
	 * scratchpad file) without auto-approving writes to the whole workspace.
	 */
	allowedWriteFiles: z.array(z.string()).optional(),
	writeDelayMs: z.number().min(0).optional(),
	/**
	 * Fuzzy matching threshold for the multi-search-replace diff strategy.
	 * Range: 0.5 (50% minimum similarity) to 1.0 (exact match only).
	 * `@default` 1.0
	 */
	diffFuzzyThreshold: z.number().min(0.5).max(1).optional(),
	requestDelaySeconds: z.number().optional(),
	alwaysAllowMcp: z.boolean().optional(),
	alwaysAllowModeSwitch: z.boolean().optional(),
	alwaysAllowSubtasks: z.boolean().optional(),
	alwaysAllowExecute: z.boolean().optional(),
	alwaysAllowExecuteOutsideWorkspace: z.boolean().optional(),
	alwaysAllowBrowser: z.boolean().optional(),
	alwaysAllowBrowserOutsideWorkspace: z.boolean().optional(),
	browserToolEnabled: z.boolean().optional(),
	browserHeadless: z.boolean().optional(),
	browserUseSystemChrome: z.boolean().optional(),
	browserViewportSize: browserViewportSizeSchema.optional(),
	destructiveCommandGuardEnabled: z.boolean().optional(),
	/**
	 * Blanket auto-deny for unapproved commands. When true (and command
	 * auto-approval is engaged), every command that is not explicitly
	 * auto-approved is automatically denied with a structured reason delivered
	 * to the model, instead of prompting the user.
	 * @default false
	 */
	alwaysDenyUnapprovedCommands: z.boolean().optional(),
	alwaysAllowFollowupQuestions: z.boolean().optional(),
	followupAutoApproveTimeoutMs: z.number().optional(),
	allowedCommands: z.array(z.string()).optional(),
	deniedCommands: z.array(z.string()).optional(),
	/**
	 * Gate for the workspace command lists. While false, they are inert. When
	 * true, they apply only where no global entry matches a command.
	 * @default false
	 */
	workspaceCommandListsEnabled: z.boolean().optional(),
	commandExecutionTimeout: z.number().optional(),
	commandTimeoutAllowlist: z.array(z.string()).optional(),
	terminalSandboxEnabled: z.boolean().optional(),
	terminalSandboxAllowNetwork: z.boolean().optional(),
	/** Extra absolute paths the terminal sandbox may write to beyond the workspace. */
	terminalSandboxWritablePaths: z.array(z.string()).optional(),
	/** Hosts the sandboxed command may reach when an allowlist is configured. */
	terminalSandboxAllowedHosts: z.array(z.string()).optional(),
	preventCompletionWithOpenTodos: z.boolean().optional(),
	allowedMaxRequests: z.number().nullish(),
	allowedMaxCost: z.number().nullish(),
	autoCondenseContext: z.boolean().optional(),
	autoCondenseContextPercent: z.number().optional(),

	/**
	 * Whether to include current time in the environment details
	 * @default true
	 */
	includeCurrentTime: z.boolean().optional(),
	/**
	 * Whether to include current cost in the environment details
	 * @default true
	 */
	includeCurrentCost: z.boolean().optional(),
	/**
	 * Maximum number of git status file entries to include in the environment details.
	 * Set to 0 to disable git status. The header (branch, commits) is always included when > 0.
	 * @default 0
	 */
	maxGitStatusFiles: z.number().optional(),

	/**
	 * Whether to include diagnostic messages (errors, warnings) in tool outputs
	 * @default true
	 */
	includeDiagnosticMessages: z.boolean().optional(),
	/**
	 * Maximum number of diagnostic messages to include in tool outputs
	 * @default 50
	 */
	maxDiagnosticMessages: z.number().optional(),

	enableCheckpoints: z.boolean().optional(),
	checkpointTimeout: z
		.number()
		.int()
		.min(MIN_CHECKPOINT_TIMEOUT_SECONDS)
		.max(MAX_CHECKPOINT_TIMEOUT_SECONDS)
		.optional(),

	ttsEnabled: z.boolean().optional(),
	ttsSpeed: z.number().optional(),
	soundEnabled: z.boolean().optional(),
	soundVolume: z.number().optional(),

	maxOpenTabsContext: z.number().optional(),
	maxWorkspaceFiles: z.number().optional(),
	showRooIgnoredFiles: z.boolean().optional(),
	enableSubfolderRules: z.boolean().optional(),
	maxImageFileSize: z.number().optional(),
	maxTotalImageSize: z.number().optional(),

	terminalOutputPreviewSize: z.enum(["small", "medium", "large"]).optional(),
	terminalShellIntegrationTimeout: z.number().optional(),
	terminalShellIntegrationDisabled: z.boolean().optional(),
	collapseCommandOutputByDefault: z.boolean().optional(),
	terminalCommandDelay: z.number().optional(),
	terminalPowershellCounter: z.boolean().optional(),
	terminalZshClearEolMark: z.boolean().optional(),
	terminalZshOhMy: z.boolean().optional(),
	terminalZshP10k: z.boolean().optional(),
	terminalZdotdir: z.boolean().optional(),
	terminalProfile: z.string().optional(),
	execaShellPath: z.string().optional(),

	diagnosticsEnabled: z.boolean().optional(),
	webSearchProvider: z.enum(["duckduckgo", "tavily", "brave"]).optional(),
	webSearchApiKey: z.string().optional(),
	subagentApiConfigName: z.string().optional(),
	autoMemoryEnabled: z.boolean().optional(),
	lifecycleHooksJson: z.string().optional(),
	autoCloseZooOpenedFiles: z.boolean().optional(),
	autoCloseZooOpenedFilesAfterUserEdited: z.boolean().optional(),
	autoCloseZooOpenedNewFiles: z.boolean().optional(),

	rateLimitSeconds: z.number().optional(),
	experiments: experimentsSchema.optional(),

	codebaseIndexModels: codebaseIndexModelsSchema.optional(),
	codebaseIndexConfig: codebaseIndexConfigSchema.optional(),

	language: languagesSchema.optional(),

	telemetrySetting: telemetrySettingsSchema.optional(),

	mcpEnabled: z.boolean().optional(),
	"mcp.dynamicLoad.threshold": mcpDynamicLoadThresholdSchema.optional(),
	"mcp.dynamicLoad.initialK": mcpDynamicLoadInitialKSchema.optional(),
	"mcp.dynamicLoad.searchTurns": mcpDynamicLoadSearchTurnsSchema.optional(),
	"mcp.dynamicLoad.searchK": mcpDynamicLoadSearchKSchema.optional(),

	mode: z.string().optional(),
	modeApiConfigs: z.record(z.string(), z.string()).optional(),
	customModes: z.array(modeConfigSchema).optional(),
	customModePrompts: customModePromptsSchema.optional(),
	customSupportPrompts: customSupportPromptsSchema.optional(),
	enhancementApiConfigId: z.string().optional(),
	includeTaskHistoryInEnhance: z.boolean().optional(),
	taskTitleGenerationEnabled: z.boolean().optional(),
	taskTitleApiConfigId: z.string().optional(),
	historyPreviewCollapsed: z.boolean().optional(),
	reasoningBlockCollapsed: z.boolean().optional(),
	/**
	 * Font size (in pixels) for the Zoo Code chat/webview UI.
	 * When unset (or `null`), the webview inherits VS Code's `--vscode-font-size`.
	 */
	chatFontSize: z.number().int().min(8).max(32).nullish(),
	/**
	 * Clock format used when rendering timestamps. "auto" follows the display language's locale.
	 * @default "auto"
	 */
	timeFormat: z.enum(["auto", "12h", "24h"]).optional(),
	/**
	 * How dates are written. "auto" follows the display language's locale.
	 * @default "auto"
	 */
	dateFormat: z.enum(["auto", "mdy", "dmy", "ymd"]).optional(),
	/**
	 * Show relative times ("5 min ago") in task history; when off, show the absolute date/time.
	 * @default true
	 */
	showRelativeTimes: z.boolean().optional(),
	/**
	 * Controls the keyboard behavior for sending messages in the chat input.
	 * - "send": Enter sends message, Shift+Enter creates newline (default)
	 * - "newline": Enter creates newline, Shift+Enter/Ctrl+Enter sends message
	 * @default "send"
	 */
	enterBehavior: z.enum(["send", "newline"]).optional(),
	profileThresholds: z.record(z.string(), z.number()).optional(),
	hasOpenedModeSelector: z.boolean().optional(),
	lastModeExportPath: z.string().optional(),
	lastModeImportPath: z.string().optional(),
	lastSettingsExportPath: z.string().optional(),
	lastTaskExportPath: z.string().optional(),
	lastImageSavePath: z.string().optional(),

	/**
	 * Path to worktree to auto-open after switching workspaces.
	 * Used by the worktree feature to open the Roo Code sidebar in a new window.
	 */
	worktreeAutoOpenPath: z.string().optional(),
	/**
	 * Whether to show the worktree selector in the home screen.
	 * @default true
	 */
	showWorktreesInHomeScreen: z.boolean().optional(),

	/**
	 * List of native tool names to globally disable.
	 * Tools in this list are excluded from prompt generation and rejected at
	 * execution time. The tool the task loop completes through
	 * (attempt_completion) cannot be disabled this way: an entry naming it is
	 * ignored at policy resolution.
	 */
	disabledTools: z.array(toolNamesSchema).optional(),
})

export type GlobalSettings = z.infer<typeof globalSettingsSchema>

export const GLOBAL_SETTINGS_KEYS = globalSettingsSchema.keyof().options

/**
 * RooCodeSettings
 */

export const rooCodeSettingsSchema = providerSettingsSchema.merge(globalSettingsSchema)

export type RooCodeSettings = GlobalSettings & ProviderSettings

/**
 * SecretState
 */
export const SECRET_STATE_KEYS = [
	"apiKey",
	"openRouterApiKey",
	"awsAccessKey",
	"awsApiKey",
	"awsSecretKey",
	"awsSessionToken",
	"openAiApiKey",
	"ollamaApiKey",
	"geminiApiKey",
	"openAiNativeApiKey",
	"deepSeekApiKey",
	"moonshotApiKey",
	"kimiCodeApiKey",
	"mistralApiKey",
	"minimaxApiKey",
	"requestyApiKey",
	"unboundApiKey",
	"xaiApiKey",
	"litellmApiKey",
	"codeIndexOpenAiKey",
	"codeIndexQdrantApiKey",
	"codebaseIndexOpenAiCompatibleApiKey",
	"codebaseIndexGeminiApiKey",
	"codebaseIndexMistralApiKey",
	"codebaseIndexVercelAiGatewayApiKey",
	"codebaseIndexOpenRouterApiKey",
	"sambaNovaApiKey",
	"zaiApiKey",
	"fireworksApiKey",
	"friendliApiKey",
	"vercelAiGatewayApiKey",
	"opencodeGoApiKey",
	"commandCodeApiKey",
	"kenariApiKey",
	"nanoGptApiKey",
	"basetenApiKey",
	"mimoApiKey",
] as const

// Global secrets that are part of GlobalSettings (not ProviderSettings)
export const GLOBAL_SECRET_KEYS = [
	"openRouterImageApiKey", // For image generation
	"webSearchApiKey", // For web_search provider API keys (Tavily/Brave)
] as const

// Type for the actual secret storage keys
type ProviderSecretKey = (typeof SECRET_STATE_KEYS)[number]
type GlobalSecretKey = (typeof GLOBAL_SECRET_KEYS)[number]

// Type representing all secrets that can be stored
export type SecretState = Pick<ProviderSettings, Extract<ProviderSecretKey, keyof ProviderSettings>> & {
	[K in GlobalSecretKey]?: string
}

export const isSecretStateKey = (key: string): key is Keys<SecretState> =>
	SECRET_STATE_KEYS.includes(key as ProviderSecretKey) || GLOBAL_SECRET_KEYS.includes(key as GlobalSecretKey)

/**
 * GlobalState
 */

export type GlobalState = Omit<RooCodeSettings, Keys<SecretState>>

export const GLOBAL_STATE_KEYS = [...GLOBAL_SETTINGS_KEYS, ...PROVIDER_SETTINGS_KEYS].filter(
	(key: Keys<RooCodeSettings>) => !isSecretStateKey(key),
) as Keys<GlobalState>[]

export const isGlobalStateKey = (key: string): key is Keys<GlobalState> =>
	GLOBAL_STATE_KEYS.includes(key as Keys<GlobalState>)
