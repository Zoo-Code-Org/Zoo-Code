import { z } from "zod"

import type { GlobalSettings, RooCodeSettings } from "./global-settings.js"
import type { ProviderSettings, ProviderSettingsEntry } from "./provider-settings.js"
import type { HistoryItem } from "./history.js"
import type { ModeConfig, PromptComponent } from "./mode.js"
import type { Experiments } from "./experiment.js"
import type { ClineMessage, MentionSegment, QueuedMessage } from "./message.js"
import type { MarketplaceItem, MarketplaceInstalledMetadata, InstallMarketplaceItemOptions } from "./marketplace.js"
import type { TodoItem } from "./todo.js"
import type { CloudUserInfo, CloudOrganizationMembership, OrganizationAllowList, ShareVisibility } from "./cloud.js"
import type { GitCommit } from "./git.js"
import type { McpServer, McpToolStatus } from "./mcp.js"
import { RouterModelsMessageType, type ModelInfo, type ModelRecord, type RouterModels } from "./model.js"
import { LmStudioModelsMessageType } from "./providers/lm-studio.js"
import { OllamaModelsMessageType } from "./providers/ollama.js"
import { OpenAiModelsMessageType } from "./providers/openai.js"
import { BedrockModelsMessageType, type BedrockCatalogEntry } from "./providers/bedrock.js"
import { VsCodeLmModelsMessageType } from "./providers/vscode-llm.js"
import type { OpenAiCodexRateLimitInfo } from "./providers/openai-codex-rate-limits.js"
import type { SkillMetadata } from "./skills.js"
import type { RuleMetadata } from "./rules.js"
import type { TelemetrySetting } from "./telemetry.js"
import type { WorktreeIncludeStatus } from "./worktree.js"

export interface PendingFileChangeSummary {
	path: string
	absolutePath: string
	added: number
	removed: number
	isNewFile: boolean
	hunkCount: number
	/**
	 * Task that owns the unreviewed edit. Pending changes are tracked globally by absolute
	 * path, so the webview filters by this to show a task only its own files.
	 */
	taskId?: string
}

/**
 * What the user decided about a pending file shown in the task view.
 * - `keep`   accepts the edit: the baseline moves forward, the file stays tracked until clean.
 * - `revert` restores the baseline content, leaving the file on disk.
 * - `delete` removes the file from disk and stops tracking it.
 */
export type PendingFileAction = "keep" | "revert" | "delete"

/** Provider lookups the extension host runs for the webview, keeping provider origins out of the CSP. */
export type ProviderInfoKind = keyof ProviderInfoResultMap

export interface ProviderInfoParams {
	provider?: string
	apiKey?: string
	baseUrl?: string
	modelId?: string
}

export interface ProviderUsageLimitItem {
	id: string
	label: string
	remainingPercent?: number
	valueText: string
	resetAtMs?: number
	resetText?: string
}

export interface ProviderUsageSummary {
	provider: string
	title?: string
	limits: ProviderUsageLimitItem[]
	updatedAt: number
}

/** Result of each lookup. The host and the webview share it, so the kind fixes the result type. */
export interface ProviderInfoResultMap {
	openRouterKeyInfo: {
		label: string
		usage: number
		is_free_tier: boolean
		is_provisioning_key: boolean
		rate_limit: { requests: number; interval: string }
		limit: number | null
	} | null
	openRouterModelProviders: Record<string, ModelInfo & { label: string }>
	requestyKeyInfo: {
		name: string
		monthly_limit: string
		monthly_spend: string
		org_balance: string
		config: { aliases?: Record<string, unknown> }
	} | null
	providerUsage: ProviderUsageSummary | null
}

/**
 * ExtensionMessage
 * Extension -> Webview | CLI
 */
export interface ExtensionMessage {
	type:
		| "action"
		| "state"
		| "taskHistoryUpdated"
		| "taskHistoryItemUpdated"
		| "selectedImages"
		| "selectedFiles"
		| "theme"
		| "workspaceUpdated"
		| "invoke"
		| "messageUpdated"
		| "mcpServers"
		| "enhancedPrompt"
		| "commitSearchResults"
		| "listApiConfig"
		| typeof RouterModelsMessageType.routerModels
		| "zooGatewayCredentialsReady"
		| typeof OpenAiModelsMessageType.openAiModels
		| typeof BedrockModelsMessageType.bedrockModels
		| typeof OllamaModelsMessageType.ollamaModels
		| typeof LmStudioModelsMessageType.lmStudioModels
		| typeof VsCodeLmModelsMessageType.vsCodeLmModels
		| typeof VsCodeLmModelsMessageType.githubCopilotModels
		| typeof VsCodeLmModelsMessageType.githubCopilotSignInResult
		| "settingsSaveResult"
		| "vsCodeLmApiAvailable"
		| "updatePrompt"
		| "systemPrompt"
		| "autoApprovalEnabled"
		| "updateCustomMode"
		| "deleteCustomMode"
		| "exportModeResult"
		| "importModeResult"
		| "checkRulesDirectoryResult"
		| "deleteCustomModeCheck"
		| "currentCheckpointUpdated"
		| "checkpointInitWarning"
		| "ttsStart"
		| "ttsStop"
		| "fileSearchResults"
		| "providerInfo"
		| "toggleApiConfigPin"
		| "toggleModelPin"
		| "acceptInput"
		| "setHistoryPreviewCollapsed"
		| "commandExecutionStatus"
		| "mcpExecutionStatus"
		| "vsCodeSetting"
		| "terminalProfiles"
		| "authenticatedUser"
		| "condenseTaskContextStarted"
		| "condenseTaskContextResponse"
		| typeof RouterModelsMessageType.singleRouterModelFetchResponse
		| "indexingStatusUpdate"
		| "indexCleared"
		| "codebaseIndexConfig"
		| "marketplaceInstallResult"
		| "marketplaceRemoveResult"
		| "marketplaceData"
		| "shareTaskSuccess"
		| "codeIndexSettingsSaved"
		| "codeIndexSecretStatus"
		| "showDeleteMessageDialog"
		| "showEditMessageDialog"
		| "commands"
		| "insertTextIntoTextarea"
		| "dismissedUpsells"
		| "organizationSwitchResult"
		| "interactionRequired"
		| "modes"
		| "taskWithAggregatedCosts"
		| "openAiCodexRateLimits"
		// Worktree response types
		| "worktreeList"
		| "worktreeResult"
		| "worktreeCopyProgress"
		| "branchList"
		| "worktreeDefaults"
		| "worktreeIncludeStatus"
		| "branchWorktreeIncludeResult"
		| "folderSelected"
		| "skills"
		| "rules"
		| "fileContent"
		| "originalContent"
		| "pendingChanges"
		| "rooHistoryImportProgress"
		| "themeFixtureProbeRequest"
		| "diagnosticsRequest"
	text?: string
	/** For fileContent: { path, content, error? } */
	fileContent?: { path: string; content: string | null; error?: string }
	/** For originalContent: the pre-edit file content of the requested tool message (null when unavailable) */
	originalContentInfo?: { ts: number; messageId?: string; taskId?: string; content: string | null }
	payload?: any // eslint-disable-line @typescript-eslint/no-explicit-any
	checkpointWarning?: {
		type: "WAIT_TIMEOUT" | "INIT_TIMEOUT"
		timeout: number
	}
	action?:
		| "chatButtonClicked"
		| "settingsButtonClicked"
		| "historyButtonClicked"
		| "marketplaceButtonClicked"
		| "didBecomeVisible"
		| "focusInput"
		| "switchTab"
		| "toggleAutoApprove"
	invoke?: "newChat" | "sendMessage" | "primaryButtonClick" | "secondaryButtonClick" | "setChatBoxMessage"
	/** With `invoke: "setChatBoxMessage"`: origin of each part of `text`. Absent means all generated. */
	segments?: MentionSegment[]
	/**
	 * Partial state updates are allowed to reduce message size (e.g. omit large fields like taskHistory).
	 * The webview is responsible for merging.
	 */
	state?: Partial<ExtensionState>
	images?: string[]
	filePaths?: string[]
	openedTabs?: Array<{
		label: string
		isActive: boolean
		path?: string
	}>
	clineMessage?: ClineMessage
	routerModels?: RouterModels
	openAiModels?: string[]
	bedrockModels?: BedrockCatalogEntry[]
	ollamaModels?: ModelRecord
	lmStudioModels?: ModelRecord
	vsCodeLmModels?: {
		vendor?: string
		family?: string
		version?: string
		id?: string
		name?: string
		maxInputTokens?: number
		modelInfo?: ModelInfo
	}[]
	githubCopilotAccount?: string | null
	mcpServers?: McpServer[]
	commits?: GitCommit[]
	listApiConfig?: ProviderSettingsEntry[]
	mode?: string
	customMode?: ModeConfig
	slug?: string
	success?: boolean
	/** Generic payload for extension messages that use `values` */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	values?: Record<string, any>
	requestId?: string
	themeFixture?: WebviewThemeFixture
	diagnostics?: WebviewDiagnosticsSnapshot
	promptText?: string
	results?:
		| { path: string; type: "file" | "folder"; label?: string }[]
		| { name: string; description?: string; argumentHint?: string; source: "global" | "project" | "built-in" }[]
	error?: string
	setting?: string
	value?: any // eslint-disable-line @typescript-eslint/no-explicit-any
	/** Sanitized VS Code terminal profile names for the `terminalProfiles` message. */
	profiles?: string[]
	hasContent?: boolean
	items?: MarketplaceItem[]
	userInfo?: CloudUserInfo
	organizationAllowList?: OrganizationAllowList
	organizationId?: string | null // For organizationSwitchResult
	marketplaceItems?: MarketplaceItem[]
	organizationMcps?: MarketplaceItem[]
	marketplaceInstalledMetadata?: MarketplaceInstalledMetadata
	visibility?: ShareVisibility
	tab?: string
	errors?: string[]
	rulesFolderPath?: string
	settings?: any // eslint-disable-line @typescript-eslint/no-explicit-any
	messageTs?: number
	hasCheckpoint?: boolean
	context?: string
	commands?: Command[]
	queuedMessages?: QueuedMessage[]
	list?: string[] // For dismissedUpsells
	skills?: SkillMetadata[] // For skills response
	rules?: RuleMetadata[] // For rules response
	pendingChanges?: PendingFileChangeSummary[] // Pending unreviewed AI edits per file
	modes?: { slug: string; name: string }[] // For modes response
	rooHistoryImportProgress?: {
		status: "starting" | "copying" | "finished" | "failed"
		copiedFileCount: number
		totalFileCount: number
		importedTaskCount: number
		totalTaskCount: number
		currentTaskId?: string
		currentFileName?: string
	}
	aggregatedCosts?: {
		// For taskWithAggregatedCosts response
		totalCost: number
		ownCost: number
		childrenCost: number
	}
	historyItem?: HistoryItem
	taskHistory?: HistoryItem[] // For taskHistoryUpdated: full sorted task history
	/** For taskHistoryItemUpdated: single updated/added history item */
	taskHistoryItem?: HistoryItem
	// Worktree response properties
	worktrees?: Array<{
		path: string
		branch: string
		commitHash: string
		isCurrent: boolean
		isBare: boolean
		isDetached: boolean
		isLocked: boolean
		lockReason?: string
	}>
	isGitRepo?: boolean
	isMultiRoot?: boolean
	isSubfolder?: boolean
	gitRootPath?: string
	worktreeResult?: {
		success: boolean
		message: string
		worktree?: {
			path: string
			branch: string
			commitHash: string
			isCurrent: boolean
			isBare: boolean
			isDetached: boolean
			isLocked: boolean
			lockReason?: string
		}
	}
	localBranches?: string[]
	remoteBranches?: string[]
	currentBranch?: string
	suggestedBranch?: string
	suggestedPath?: string
	worktreeIncludeExists?: boolean
	worktreeIncludeStatus?: WorktreeIncludeStatus
	hasGitignore?: boolean
	gitignoreContent?: string
	// branchWorktreeIncludeResult
	branch?: string
	hasWorktreeInclude?: boolean
	// worktreeCopyProgress (size-based)
	copyProgressBytesCopied?: number
	copyProgressTotalBytes?: number
	copyProgressItemName?: string
	// folderSelected
	path?: string
}

export interface OpenAiCodexRateLimitsMessage {
	type: "openAiCodexRateLimits"
	values?: OpenAiCodexRateLimitInfo
	error?: string
}

export type ExtensionState = Pick<
	GlobalSettings,
	| "currentApiConfigName"
	| "listApiConfigMeta"
	| "pinnedApiConfigs"
	| "pinnedModels"
	| "customInstructions"
	| "dismissedUpsells"
	| "autoApprovalEnabled"
	| "alwaysAllowReadOnly"
	| "alwaysAllowReadOnlyOutsideWorkspace"
	| "allowedReadFiles"
	| "alwaysAllowWrite"
	| "alwaysAllowWriteOutsideWorkspace"
	| "alwaysAllowWriteProtected"
	| "allowedWriteFiles"
	| "alwaysAllowMcp"
	| "alwaysAllowModeSwitch"
	| "alwaysAllowSubtasks"
	| "alwaysAllowFollowupQuestions"
	| "alwaysAllowExecute"
	| "alwaysAllowExecuteOutsideWorkspace"
	| "alwaysAllowBrowser"
	| "alwaysAllowBrowserOutsideWorkspace"
	| "browserToolEnabled"
	| "browserHeadless"
	| "browserUseSystemChrome"
	| "browserViewportSize"
	| "destructiveCommandGuardEnabled"
	| "alwaysDenyUnapprovedCommands"
	| "followupAutoApproveTimeoutMs"
	| "allowedCommands"
	| "deniedCommands"
	| "workspaceCommandListsEnabled"
	| "allowedMaxRequests"
	| "allowedMaxCost"
	| "ttsEnabled"
	| "ttsSpeed"
	| "soundEnabled"
	| "soundVolume"
	| "terminalOutputPreviewSize"
	| "terminalShellIntegrationTimeout"
	| "terminalShellIntegrationDisabled"
	| "collapseCommandOutputByDefault"
	| "terminalCommandDelay"
	| "terminalPowershellCounter"
	| "terminalZshClearEolMark"
	| "terminalZshOhMy"
	| "terminalZshP10k"
	| "terminalZdotdir"
	| "terminalProfile"
	| "execaShellPath"
	| "terminalSandboxEnabled"
	| "terminalSandboxAllowNetwork"
	| "terminalSandboxWritablePaths"
	| "terminalSandboxAllowedHosts"
	| "diagnosticsEnabled"
	| "autoCloseZooOpenedFiles"
	| "autoCloseZooOpenedFilesAfterUserEdited"
	| "autoCloseZooOpenedNewFiles"
	| "language"
	| "modeApiConfigs"
	| "customModePrompts"
	| "customSupportPrompts"
	| "enhancementApiConfigId"
	| "customCondensingPrompt"
	| "codebaseIndexConfig"
	| "codebaseIndexModels"
	| "profileThresholds"
	| "includeDiagnosticMessages"
	| "maxDiagnosticMessages"
	| "imageGenerationProvider"
	| "openRouterImageGenerationSelectedModel"
	| "includeTaskHistoryInEnhance"
	| "taskTitleGenerationEnabled"
	| "taskTitleApiConfigId"
	| "reasoningBlockCollapsed"
	| "chatFontSize"
	| "timeFormat"
	| "dateFormat"
	| "showRelativeTimes"
	| "enterBehavior"
	| "includeCurrentTime"
	| "includeCurrentCost"
	| "maxGitStatusFiles"
	| "requestDelaySeconds"
	| "showWorktreesInHomeScreen"
	| "disabledTools"
> & {
	lockApiConfigAcrossModes?: boolean
	version: string
	clineMessages: ClineMessage[]
	currentTaskId?: string
	currentTaskItem?: HistoryItem
	currentTaskTodos?: TodoItem[] // Initial todos for the current task
	apiConfiguration: ProviderSettings
	uriScheme?: string
	shouldShowAnnouncement: boolean

	taskHistory: HistoryItem[]

	writeDelayMs: number
	diffFuzzyThreshold: number

	enableCheckpoints: boolean
	checkpointTimeout: number // Timeout for checkpoint initialization in seconds (default: 15)
	maxOpenTabsContext: number // Maximum number of VSCode open tabs to include in context (0-500)
	maxWorkspaceFiles: number // Maximum number of files to include in current working directory details (0-500)
	showRooIgnoredFiles: boolean // Whether to show .rooignore'd files in listings
	enableSubfolderRules: boolean // Whether to load rules from subdirectories
	maxReadFileLine?: number // Maximum line limit for read_file tool (-1 for default)
	maxImageFileSize: number // Maximum size of image files to process in MB
	maxTotalImageSize: number // Maximum total size for all images in a single read operation in MB

	experiments: Experiments // Map of experiment IDs to their enabled state

	mcpEnabled: boolean
	"mcp.dynamicLoad.threshold"?: number
	"mcp.dynamicLoad.initialK"?: number
	"mcp.dynamicLoad.searchTurns"?: number
	"mcp.dynamicLoad.searchK"?: number
	/** `null` clears the webview value. An absent key keeps it. */
	mcpToolStatus?: McpToolStatus | null

	mode: string
	customModes: ModeConfig[]
	toolRequirements?: Record<string, boolean> // Map of tool names to their requirements (e.g. {"apply_diff": true})

	cwd?: string // Current working directory

	/**
	 * User-scope command lists from extension global state, before the workspace
	 * layers compose. Auto-approval enforces these raw layers plus the task's
	 * folder. The merged pair follows only the window's first folder. This is
	 * runtime state, not a user setting: the provider writes it, never the dialog.
	 */
	globalAllowedCommands?: string[]
	globalDeniedCommands?: string[]
	telemetrySetting: TelemetrySetting
	telemetryKey?: string
	// Salted SHA-256 hash of vscode.env.machineId (see hashDistinctId in
	// @roo-code/telemetry), not the raw machine ID: the webview uses this value as
	// its PostHog distinct ID, so the raw identifier never crosses the webview
	// boundary (issue #830).
	machineId?: string
	// Live vscode.env.isTelemetryEnabled, so the webview's own PostHog client can respect
	// the VS Code global telemetry toggle the same way the extension-side gate does --
	// without this, an explicit user Accept can still send events while VS Code's global
	// telemetry is disabled.
	vscodeTelemetryEnabled?: boolean

	renderContext: "sidebar" | "editor"
	settingsImportedAt?: number
	historyPreviewCollapsed?: boolean

	cloudUserInfo: CloudUserInfo | null
	cloudIsAuthenticated: boolean
	cloudAuthSkipModel?: boolean // Flag indicating auth completed without model selection (user should pick 3rd-party provider)
	cloudApiUrl?: string
	cloudOrganizations?: CloudOrganizationMembership[]
	sharingEnabled: boolean
	publicSharingEnabled: boolean
	organizationAllowList: OrganizationAllowList
	organizationSettingsVersion?: number

	autoCondenseContext: boolean
	autoCondenseContextPercent: number
	marketplaceItems?: MarketplaceItem[]
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	marketplaceInstalledMetadata?: { project: Record<string, any>; global: Record<string, any> }
	profileThresholds: Record<string, number>
	hasOpenedModeSelector: boolean
	openRouterImageApiKey?: string
	webSearchProvider?: "duckduckgo" | "tavily" | "brave"
	webSearchApiKey?: string
	subagentApiConfigName?: string
	autoMemoryEnabled?: boolean
	lifecycleHooksJson?: string
	messageQueue?: QueuedMessage[]
	lastShownAnnouncementId?: string
	apiModelId?: string
	mcpServers?: McpServer[]
	mdmCompliant?: boolean
	taskSyncEnabled: boolean
	openAiCodexIsAuthenticated?: boolean
	kimiCodeIsAuthenticated?: boolean
	kimiCodeOAuthState?: {
		status: "idle" | "authorizing" | "polling" | "authenticated" | "error"
		userCode?: string
		verificationUri?: string
		expiresAt?: number
		error?: string
	}
	zooCodeIsAuthenticated?: boolean
	zooCodeUserName?: string
	zooCodeUserEmail?: string
	zooCodeUserImage?: string
	zooCodeBaseUrl?: string
	deviceName?: string
	debug?: boolean

	/**
	 * Platform info for conditional feature support (e.g. semble binary availability).
	 */
	platform?: string
	arch?: string

	/**
	 * Monotonically increasing sequence number for clineMessages state pushes.
	 * When present, the frontend should only apply clineMessages from a state push
	 * if its seq is greater than the last applied seq. This prevents stale state
	 * (captured during async getStateToPostToWebview) from overwriting newer messages.
	 */
	clineMessagesSeq?: number
}

export interface Command {
	name: string
	source: "global" | "project" | "built-in"
	filePath?: string
	description?: string
	argumentHint?: string
}

/**
 * WebviewMessage
 * Webview | CLI -> Extension
 */

export type ClineAskResponse = "yesButtonClicked" | "noButtonClicked" | "messageResponse" | "objectResponse"

export type AudioType = "notification" | "celebration" | "progress_loop"

export interface WebviewDiagnosticsSnapshot {
	capturedAt: string
	didHydrateState?: boolean
	documentReadyState?: "loading" | "interactive" | "complete"
	documentVisibilityState?: "hidden" | "visible" | "prerender"
	activeView?: string
	rootMounted?: boolean
	rootChildCount?: number
	lastReceivedStateSequence?: number
	lastAppliedStateSequence?: number
	staleStateRejectionCount?: number
	unknownMessageUpdateCount?: number
	currentTaskId?: string
	chatMessageCount?: number
	historyItemCount?: number
	todoCount?: number
	viewport?: { width: number; height: number; devicePixelRatio: number }
	theme?: {
		kind?: number
		identifier?: string
		bodyForeground?: string
		bodyBackground?: string
		rootForeground?: string
		rootBackground?: string
		variables?: Record<string, string>
	}
	error?: {
		name?: string
		message?: string
		fingerprint?: string
		stackLocations?: string[]
	}
}

export interface UpdateTodoListPayload {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	todos: any[]
}

// Segments stay unknown. normalizeSegments fails closed on a bad list.
export const editQueuedMessagePayloadSchema = z.object({
	id: z.string(),
	text: z.string(),
	images: z.array(z.string()).optional(),
	segments: z.unknown().optional(),
})

export type EditQueuedMessagePayload = z.infer<typeof editQueuedMessagePayloadSchema>

export interface WebviewMessage {
	type:
		| "updateTodoList"
		| "deleteMultipleTasksWithIds"
		| "currentApiConfigName"
		| "saveApiConfiguration"
		| "upsertApiConfiguration"
		| "updateProfileModel"
		| "deleteApiConfiguration"
		| "loadApiConfiguration"
		| "loadApiConfigurationById"
		| "renameApiConfiguration"
		| "getListApiConfiguration"
		| "customInstructions"
		| "webviewDidLaunch"
		| "webviewHeartbeat"
		| "webviewDidFocus"
		| "newTask"
		| "openProjectFolder"
		| "askResponse"
		| "terminalOperation"
		| "clearTask"
		| "didShowAnnouncement"
		| "selectImages"
		| "selectFiles"
		| "exportCurrentTask"
		| "shareCurrentTask"
		| "showTaskWithId"
		| "deleteTaskWithId"
		| "abandonSubtaskWithId"
		| "exportTaskWithId"
		| "renameTaskWithId"
		| "importSettings"
		| "exportSettings"
		| "resetState"
		| typeof RouterModelsMessageType.flushRouterModels
		| typeof RouterModelsMessageType.requestRouterModels
		| "requestProviderInfo"
		| typeof OpenAiModelsMessageType.requestOpenAiModels
		| typeof BedrockModelsMessageType.requestBedrockModels
		| typeof OllamaModelsMessageType.requestOllamaModels
		| typeof LmStudioModelsMessageType.requestLmStudioModels
		| "requestRooModels"
		| typeof VsCodeLmModelsMessageType.requestVsCodeLmModels
		| typeof VsCodeLmModelsMessageType.githubCopilotSignIn
		| typeof VsCodeLmModelsMessageType.githubCopilotReconnect
		| typeof VsCodeLmModelsMessageType.githubCopilotManageAccount
		| "openImage"
		| "saveImage"
		| "openFile"
		| "openFileDiff"
		| "readFileContent"
		| "readOriginalContent"
		| "openMention"
		| "cancelTask"
		| "cancelAutoApproval"
		| "updateVSCodeSetting"
		| "getVSCodeSetting"
		| "vsCodeSetting"
		| "requestTerminalProfiles"
		| "openTerminalProfilePicker"
		| "updateCondensingPrompt"
		| "playSound"
		| "playTts"
		| "stopTts"
		| "ttsEnabled"
		| "ttsSpeed"
		| "openKeyboardShortcuts"
		| "openMcpSettings"
		| "openProjectMcpSettings"
		| "restartMcpServer"
		| "refreshAllMcpServers"
		| "toggleToolAlwaysAllow"
		| "toggleToolEnabledForPrompt"
		| "toggleMcpServer"
		| "updateMcpTimeout"
		| "enhancePrompt"
		| "enhancedPrompt"
		| "draggedImages"
		| "deleteMessage"
		| "deleteMessageConfirm"
		| "submitEditedMessage"
		| "editMessageConfirm"
		| "taskSyncEnabled"
		| "searchCommits"
		| "setApiConfigPassword"
		| "mode"
		| "updatePrompt"
		| "getSystemPrompt"
		| "copySystemPrompt"
		| "systemPrompt"
		| "enhancementApiConfigId"
		| "autoApprovalEnabled"
		| "updateCustomMode"
		| "deleteCustomMode"
		| "setopenAiCustomModelInfo"
		| "openCustomModesSettings"
		| "checkpointDiff"
		| "checkpointRestore"
		| "completionCheckpointDiff"
		| "completionCheckpointRestore"
		| "deleteMcpServer"
		| "codebaseIndexEnabled"
		| "telemetrySetting"
		| "searchFiles"
		| "toggleApiConfigPin"
		| "toggleModelPin"
		| "hasOpenedModeSelector"
		| "lockApiConfigAcrossModes"
		| "clearCloudAuthSkipModel"
		| "rooCloudSignIn"
		| "cloudLandingPageSignIn"
		| "rooCloudSignOut"
		| "rooCloudManualUrl"
		| "openAiCodexSignIn"
		| "openAiCodexSignOut"
		| "kimiCodeSignIn"
		| "kimiCodeSignOut"
		| "zooCodeSignOut"
		| "switchOrganization"
		| "condenseTaskContextRequest"
		| "requestIndexingStatus"
		| "startIndexing"
		| "stopIndexing"
		| "clearIndexData"
		| "indexingStatusUpdate"
		| "indexCleared"
		| "toggleWorkspaceIndexing"
		| "setAutoEnableDefault"
		| "focusPanelRequest"
		| "openExternal"
		| "filterMarketplaceItems"
		| "marketplaceButtonClicked"
		| "installMarketplaceItem"
		| "installMarketplaceItemWithParameters"
		| "cancelMarketplaceInstall"
		| "switchTab"
		| "exportMode"
		| "exportModeResult"
		| "importMode"
		| "importModeResult"
		| "checkRulesDirectory"
		| "checkRulesDirectoryResult"
		| "saveCodeIndexSettingsAtomic"
		| "requestCodeIndexSecretStatus"
		| "requestCommands"
		| "openCommandFile"
		| "deleteCommand"
		| "createCommand"
		| "insertTextIntoTextarea"
		| "imageGenerationSettings"
		| "queueMessage"
		| "removeQueuedMessage"
		| "editQueuedMessage"
		| "sendQueuedMessageNow"
		| "dismissUpsell"
		| "getDismissedUpsells"
		| "openMarkdownPreview"
		| "copyMarkdownPreview"
		| "openMarkdownSource"
		| "updateSettings"
		| "getTaskWithAggregatedCosts"
		| "openDebugApiHistory"
		| "openDebugUiHistory"
		| "downloadErrorDiagnostics"
		| "requestOpenAiCodexRateLimits"
		| "requestModes"
		| "switchMode"
		| "debugSetting"
		// Worktree messages
		| "listWorktrees"
		| "createWorktree"
		| "deleteWorktree"
		| "switchWorktree"
		| "getAvailableBranches"
		| "getWorktreeDefaults"
		| "getWorktreeIncludeStatus"
		| "checkBranchWorktreeInclude"
		| "createWorktreeInclude"
		| "checkoutBranch"
		| "browseForWorktreePath"
		// Marketplace messages
		| "showMdmAuthRequiredNotification"
		| "fetchMarketplaceData"
		| "removeInstalledMarketplaceItem"
		| "marketplaceInstallResult"
		| "shareTaskSuccess"
		| "importRooHistory"
		// Skills messages
		| "requestSkills"
		| "createSkill"
		| "deleteSkill"
		| "moveSkill"
		| "updateSkillModes"
		| "openSkillFile"
		// Rules messages
		| "requestRules"
		| "createRule"
		| "deleteRule"
		| "openRuleFile"
		| "openRulesDirectory"
		| "themeFixtureProbeResponse"
		| "diagnosticsResponse"
		| "acceptPendingChange"
		| "rejectPendingChange"
		| "deletePendingChange"
		| "acceptAllPendingChanges"
		| "rejectAllPendingChanges"
		| "requestPendingChanges"
		| "revertToMessage"
		| "subagentWorktreeAction"
	text?: string
	taskId?: string
	editedMessageContent?: string
	tab?: "settings" | "history" | "mcp" | "modes" | "chat" | "marketplace" | "cloud"
	disabled?: boolean
	context?: string
	dataUri?: string
	askResponse?: ClineAskResponse
	apiConfiguration?: ProviderSettings
	images?: string[]
	bool?: boolean
	value?: number
	stepIndex?: number
	isLaunchAction?: boolean
	forceShow?: boolean
	audioType?: AudioType
	serverName?: string
	toolName?: string
	alwaysAllow?: boolean
	isEnabled?: boolean
	mode?: string
	promptMode?: string | "enhance"
	customPrompt?: PromptComponent
	dataUrls?: string[]
	/** Generic payload for webview messages that use `values` */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	values?: Record<string, any>
	query?: string
	setting?: string
	slug?: string
	modeConfig?: ModeConfig
	timeout?: number
	payload?: WebViewMessagePayload
	source?: "global" | "project"
	skillName?: string // For skill operations (createSkill, deleteSkill, moveSkill, openSkillFile)
	/** @deprecated Use skillModeSlugs instead */
	skillMode?: string // For skill operations (current mode restriction)
	/** @deprecated Use newSkillModeSlugs instead */
	newSkillMode?: string // For moveSkill (target mode)
	skillDescription?: string // For createSkill (skill description)
	/** Mode slugs for skill operations. undefined/empty = any mode */
	skillModeSlugs?: string[] // For skill operations (mode restrictions)
	/** Target mode slugs for updateSkillModes */
	newSkillModeSlugs?: string[] // For updateSkillModes (new mode restrictions)
	requestId?: string
	themeFixture?: WebviewThemeFixture
	diagnostics?: WebviewDiagnosticsSnapshot
	ids?: string[]
	terminalOperation?: "continue" | "abort"
	messageTs?: number
	timestamp?: number // For webviewHeartbeat
	messageId?: string
	restoreCheckpoint?: boolean
	historyPreviewCollapsed?: boolean
	filters?: { type?: string; search?: string; tags?: string[] }
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	settings?: any
	url?: string // For openExternal
	mpItem?: MarketplaceItem
	mpInstallOptions?: InstallMarketplaceItemOptions
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	config?: Record<string, any> // Add config to the payload
	visibility?: ShareVisibility // For share visibility
	hasContent?: boolean // For checkRulesDirectoryResult
	checkOnly?: boolean // For deleteCustomMode check
	upsellId?: string // For dismissUpsell
	list?: string[] // For dismissedUpsells response
	organizationId?: string | null // For organization switching
	useProviderSignup?: boolean // For rooCloudSignIn to use provider signup flow
	codeIndexSettings?: {
		// Global state settings
		codebaseIndexEnabled: boolean
		codebaseIndexQdrantUrl: string
		codebaseIndexEmbedderProvider:
			| "openai"
			| "ollama"
			| "openai-compatible"
			| "gemini"
			| "mistral"
			| "vercel-ai-gateway"
			| "bedrock"
			| "openrouter"
			| "semble"
		codebaseIndexEmbedderBaseUrl?: string
		codebaseIndexEmbedderModelId: string
		codebaseIndexEmbedderModelDimension?: number // Generic dimension for all providers
		codebaseIndexOpenAiCompatibleBaseUrl?: string
		codebaseIndexBedrockRegion?: string
		codebaseIndexBedrockProfile?: string
		codebaseIndexSearchMaxResults?: number
		codebaseIndexSearchMinScore?: number
		codebaseIndexOpenRouterSpecificProvider?: string // OpenRouter provider routing

		// Secret settings
		codeIndexOpenAiKey?: string
		codeIndexQdrantApiKey?: string
		codebaseIndexOpenAiCompatibleApiKey?: string
		codebaseIndexGeminiApiKey?: string
		codebaseIndexMistralApiKey?: string
		codebaseIndexVercelAiGatewayApiKey?: string
		codebaseIndexOpenRouterApiKey?: string
	}
	updatedSettings?: RooCodeSettings
	/**
	 * The lists as the dialog last showed them, sent with the save that rewrites
	 * them. A save deletes an entry from a layer only when this baseline showed
	 * that entry for that layer and the submission omits it. A sender that omits
	 * it gets the compatibility rule: every entry the layers hold counts as
	 * displayed, so an omission is a deletion. The settings dialog always sends
	 * one.
	 */
	commandListBaseline?: {
		allowedCommands?: string[]
		deniedCommands?: string[]
		/**
		 * The gate as the dialog last showed it. With the gate off at display the
		 * workspace layer was not on screen, so no workspace entry counts as
		 * displayed and none is deleted by omission.
		 */
		workspaceCommandListsEnabled?: boolean
		/**
		 * The workspace-layer entries the dialog showed, per key: the displayed list
		 * minus the global layer the host posted at the same moment. The flat
		 * `allowedCommands`/`deniedCommands` above are the merged pair, so a global
		 * entry appears there too and cannot say which layer showed it. Absent means
		 * the sender cannot say, and the save then carries every workspace entry
		 * rather than deleting one it has no evidence about.
		 */
		workspaceAllowedCommands?: string[]
		workspaceDeniedCommands?: string[]
		/**
		 * The global-layer entries the dialog showed, per key: the global counterpart
		 * of the workspace pair above. Without them the save reads the merged list as
		 * the global layer too, so a global entry another writer added after the
		 * dialog opened counts as displayed and its omission deletes it. Absent means
		 * the sender cannot say, and the save falls back to the merged list.
		 */
		globalAllowedCommands?: string[]
		globalDeniedCommands?: string[]
	}
	/** Task configuration applied via `createTask()`. */
	taskConfiguration?: RooCodeSettings
	/** Origin of each part of `text`. Absent or not matching `text` means all generated. */
	segments?: MentionSegment[]
	// Worktree properties
	worktreePath?: string
	worktreeBranch?: string
	worktreeBaseBranch?: string
	worktreeCreateNewBranch?: boolean
	worktreeForce?: boolean
	worktreeNewWindow?: boolean
	worktreeIncludeContent?: string
	// Subagent worktree resolution properties
	subagentId?: string
	subagentWorktreeAction?: "merge" | "discard"
}

export interface WebviewThemeFixture {
	themeId: string
	bodyClass: string
	variables: Record<string, string>
}

export interface RequestOpenAiCodexRateLimitsMessage {
	type: "requestOpenAiCodexRateLimits"
}

export const checkoutDiffPayloadSchema = z.object({
	ts: z.number().optional(),
	previousCommitHash: z.string().optional(),
	commitHash: z.string(),
	mode: z.enum(["full", "checkpoint", "from-init", "to-current"]),
})

export type CheckpointDiffPayload = z.infer<typeof checkoutDiffPayloadSchema>

export const checkoutRestorePayloadSchema = z.object({
	ts: z.number(),
	commitHash: z.string(),
	mode: z.enum(["preview", "restore"]),
})

export type CheckpointRestorePayload = z.infer<typeof checkoutRestorePayloadSchema>

export interface IndexingStatusPayload {
	state: "Standby" | "Indexing" | "Indexed" | "Error" | "Stopping"
	message: string
}

export interface IndexClearedPayload {
	success: boolean
	error?: string
}

export type WebViewMessagePayload =
	| CheckpointDiffPayload
	| CheckpointRestorePayload
	| IndexingStatusPayload
	| IndexClearedPayload
	| UpdateTodoListPayload
	| EditQueuedMessagePayload
	| { item: MarketplaceItem; parameters?: Record<string, string> }

export interface IndexingStatus {
	systemStatus: string
	message?: string
	processedItems: number
	totalItems: number
	currentItemUnit?: string
	workspacePath?: string
	workspaceEnabled?: boolean
	autoEnableDefault?: boolean
}

export interface IndexingStatusUpdateMessage {
	type: "indexingStatusUpdate"
	values: IndexingStatus
}

export interface LanguageModelChatSelector {
	vendor?: string
	family?: string
	version?: string
	id?: string
}

export type SubagentAccessMode = "read_only" | "write"
export type SubagentWorkspaceMode = "worktree" | "inherit"
export type SubagentRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled"

export interface SubagentItemState {
	id: string
	role: string
	access: SubagentAccessMode
	workspace: SubagentWorkspaceMode
	status: SubagentRunStatus
	turns: number
	maxTurns: number
	currentTool?: string
	worktreePath?: string
	branch?: string
	worktreeResolution?: "merged" | "discarded"
	changedFiles?: string[]
	summary?: string
	error?: string
}

export interface ClineSayTool {
	tool:
		| "editedExistingFile"
		| "appliedDiff"
		| "newFileCreated"
		| "codebaseSearch"
		| "readFile"
		| "readCommandOutput"
		| "listFilesTopLevel"
		| "listFilesRecursive"
		| "searchFiles"
		| "switchMode"
		| "newTask"
		| "finishTask"
		| "runSubagents"
		| "messageSubagent"
		| "manageSubagentWorktree"
		| "fetchUrl"
		| "webSearch"
		| "getDiagnostics"
		| "codeNavigation"
		| "presentPlan"
		| "renderWidget"
		| "memorySave"
		| "schedule"
		| "debugSession"
		| "startBackgroundCommand"
		| "readBackgroundOutput"
		| "stopBackgroundCommand"
		| "generateImage"
		| "imageGenerated"
		| "runSlashCommand"
		| "updateTodoList"
		| "skill"
		| "browserAction"
	path?: string
	// For readCommandOutput
	readStart?: number
	readEnd?: number
	totalBytes?: number
	searchPattern?: string
	matchCount?: number
	diff?: string
	content?: string
	// Original file content before first edit (for merged diff display in FileChangesPanel)
	originalContent?: string
	// Length of the originalContent the extension left out of the webview state (request it with readOriginalContent)
	originalContentLength?: number
	// Unified diff statistics computed by the extension
	diffStats?: { added: number; removed: number }
	regex?: string
	filePattern?: string
	// For switchMode / newTask: the mode the UI shows.
	mode?: string
	// For newTask: the target mode's slug, so the approval check can tell a
	// same-mode delegation from a cross-mode one without parsing the name.
	modeSlug?: string
	reason?: string
	isOutsideWorkspace?: boolean
	isProtected?: boolean
	additionalFileCount?: number // Number of additional files in the same read_file request
	lineNumber?: number
	startLine?: number // Starting line for read_file operations (for navigation on click)
	query?: string
	batchFiles?: Array<{
		path: string
		lineSnippet: string
		isOutsideWorkspace?: boolean
		key: string
		content?: string
	}>
	batchDiffs?: Array<{
		path: string
		changeCount: number
		key: string
		content: string
		// Per-file unified diff statistics computed by the extension
		diffStats?: { added: number; removed: number }
		diffs?: Array<{
			content: string
			startLine?: number
		}>
	}>
	batchDirs?: Array<{
		path: string
		recursive: boolean
		isOutsideWorkspace?: boolean
		key: string
	}>
	/** Status entries for parallel background subagents (`run_subagents`). */
	subagents?: SubagentItemState[]
	question?: string
	imageData?: string // Base64 encoded image data for generated images
	// Properties for runSlashCommand tool
	command?: string
	args?: string
	source?: string
	description?: string
	// Properties for skill tool
	skill?: string
	// Properties for browserAction tool
	action?: string
	url?: string
	coordinate?: string
	text?: string
	logs?: string
	subagentId?: string
	severity?: string
	symbol?: string
	planTitle?: string
	targetMode?: string
	memoryCategory?: string
	processId?: string
	widgetHeight?: number
	prompt?: string
	delaySeconds?: number
	cronExpression?: string
	maxIterations?: number
}

export interface ClineAskUseMcpServer {
	serverName: string
	type: "use_mcp_tool" | "access_mcp_resource"
	toolName?: string
	arguments?: string
	uri?: string
	response?: string
}

export interface ClineApiReqInfo {
	request?: string
	tokensIn?: number
	tokensOut?: number
	cacheWrites?: number
	cacheReads?: number
	cost?: number
	cancelReason?: ClineApiReqCancelReason
	streamingFailedMessage?: string
	apiProtocol?: "anthropic" | "openai"
}

export type ClineApiReqCancelReason = "streaming_failed" | "user_cancelled"
