import { providerIdentifiers } from "@roo-code/types"
import React, { createContext, useCallback, useEffect, useRef, useState } from "react"

import {
	type ProviderSettings,
	type ProviderSettingsEntry,
	type CustomModePrompts,
	type ModeConfig,
	type ExperimentId,
	type TodoItem,
	type TelemetrySetting,
	type OrganizationAllowList,
	type CloudOrganizationMembership,
	type ExtensionMessage,
	type WebviewMessage,
	type ClineMessage,
	type ExtensionState,
	type MarketplaceInstalledMetadata,
	type SkillMetadata,
	type RuleMetadata,
	type Command,
	type McpServer,
	RouterModels,
	RouterModelsMessageType,
	ORGANIZATION_ALLOW_ALL,
	DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
	DEFAULT_DIFF_FUZZY_THRESHOLD,
	DEFAULT_WRITE_DELAY_MS,
} from "@roo-code/types"

import { findLastIndex } from "@roo/array"

import { checkExistKey } from "@roo/checkExistApiConfig"
import { Mode, defaultModeSlug, defaultPrompts } from "@roo/modes"
import { CustomSupportPrompts } from "@roo/support-prompt"
import { experimentDefault } from "@roo/experiments"

import { vscode } from "@src/utils/vscode"
import { convertTextMateToHljs } from "@src/utils/textMateToHljs"
import { StringCache } from "@src/utils/stringCache"
import {
	recordDiagnosticsHydration,
	recordDiagnosticsExtensionState,
	recordDiagnosticsStateSequence,
	recordDiagnosticsUnknownMessageUpdate,
} from "@src/utils/diagnostics"

export interface ExtensionStateContextType extends ExtensionState {
	historyPreviewCollapsed?: boolean // Add the new state property
	didHydrateState: boolean
	showWelcome: boolean
	theme: any
	mcpServers: McpServer[]
	currentCheckpoint?: string
	currentTaskTodos?: TodoItem[] // Initial todos for the current task
	filePaths: string[]
	openedTabs: Array<{ label: string; isActive: boolean; path?: string }>
	commands: Command[]
	organizationAllowList: OrganizationAllowList
	organizationSettingsVersion: number
	cloudIsAuthenticated: boolean
	cloudOrganizations?: CloudOrganizationMembership[]
	sharingEnabled: boolean
	publicSharingEnabled: boolean
	mdmCompliant?: boolean
	hasOpenedModeSelector: boolean // New property to track if user has opened mode selector
	setHasOpenedModeSelector: (value: boolean) => void // Setter for the new property
	alwaysAllowFollowupQuestions: boolean // New property for follow-up questions auto-approve
	setAlwaysAllowFollowupQuestions: (value: boolean) => void // Setter for the new property
	followupAutoApproveTimeoutMs: number | undefined // Timeout in ms for auto-approving follow-up questions
	setFollowupAutoApproveTimeoutMs: (value: number) => void // Setter for the timeout
	marketplaceItems?: any[]
	marketplaceInstalledMetadata?: MarketplaceInstalledMetadata
	profileThresholds: Record<string, number>
	setProfileThresholds: (value: Record<string, number>) => void
	setApiConfiguration: (config: ProviderSettings) => void
	setCustomInstructions: (value?: string) => void
	setAlwaysAllowReadOnly: (value: boolean) => void
	setAlwaysAllowReadOnlyOutsideWorkspace: (value: boolean) => void
	setAlwaysAllowWrite: (value: boolean) => void
	setAlwaysAllowWriteOutsideWorkspace: (value: boolean) => void
	setAlwaysAllowExecute: (value: boolean) => void
	setAlwaysAllowMcp: (value: boolean) => void
	setAlwaysAllowModeSwitch: (value: boolean) => void
	setAlwaysAllowSubtasks: (value: boolean) => void
	setShowRooIgnoredFiles: (value: boolean) => void
	setEnableSubfolderRules: (value: boolean) => void
	setShowAnnouncement: (value: boolean) => void
	setAllowedCommands: (value: string[]) => void
	setDeniedCommands: (value: string[]) => void
	setAllowedMaxRequests: (value: number | undefined) => void
	setAllowedMaxCost: (value: number | undefined) => void
	setSoundEnabled: (value: boolean) => void
	setSoundVolume: (value: number) => void
	terminalShellIntegrationTimeout?: number
	setTerminalShellIntegrationTimeout: (value: number) => void
	terminalShellIntegrationDisabled?: boolean
	setTerminalShellIntegrationDisabled: (value: boolean) => void
	terminalZdotdir?: boolean
	setTerminalZdotdir: (value: boolean) => void
	terminalProfile?: string
	setTtsEnabled: (value: boolean) => void
	setTtsSpeed: (value: number) => void
	setEnableCheckpoints: (value: boolean) => void
	checkpointTimeout: number
	setCheckpointTimeout: (value: number) => void
	setWriteDelayMs: (value: number) => void
	terminalOutputPreviewSize?: "small" | "medium" | "large"
	setTerminalOutputPreviewSize: (value: "small" | "medium" | "large") => void
	mcpEnabled: boolean
	setMcpEnabled: (value: boolean) => void
	taskSyncEnabled: boolean
	setTaskSyncEnabled: (value: boolean) => void
	setCurrentApiConfigName: (value: string) => void
	setListApiConfigMeta: (value: ProviderSettingsEntry[]) => void
	mode: Mode
	setMode: (value: Mode) => void
	setCustomModePrompts: (value: CustomModePrompts) => void
	setCustomSupportPrompts: (value: CustomSupportPrompts) => void
	enhancementApiConfigId?: string
	setEnhancementApiConfigId: (value: string) => void
	setExperimentEnabled: (id: ExperimentId, enabled: boolean) => void
	setAutoApprovalEnabled: (value: boolean) => void
	customModes: ModeConfig[]
	setCustomModes: (value: ModeConfig[]) => void
	setMaxOpenTabsContext: (value: number) => void
	maxWorkspaceFiles: number
	setMaxWorkspaceFiles: (value: number) => void
	setTelemetrySetting: (value: TelemetrySetting) => void
	awsUsePromptCache?: boolean
	setAwsUsePromptCache: (value: boolean) => void
	maxImageFileSize: number
	setMaxImageFileSize: (value: number) => void
	maxTotalImageSize: number
	setMaxTotalImageSize: (value: number) => void
	machineId?: string
	pinnedApiConfigs?: Record<string, boolean>
	setPinnedApiConfigs: (value: Record<string, boolean>) => void
	togglePinnedApiConfig: (configName: string) => void
	setHistoryPreviewCollapsed: (value: boolean) => void
	setReasoningBlockCollapsed: (value: boolean) => void
	chatFontSize?: number
	timeFormat?: "auto" | "12h" | "24h"
	dateFormat?: "auto" | "mdy" | "dmy" | "ymd"
	showRelativeTimes?: boolean
	setChatFontSize: (value: number | undefined) => void
	enterBehavior?: "send" | "newline"
	setEnterBehavior: (value: "send" | "newline") => void
	autoCondenseContext: boolean
	setAutoCondenseContext: (value: boolean) => void
	autoCondenseContextPercent: number
	setAutoCondenseContextPercent: (value: number) => void
	routerModels?: RouterModels
	includeDiagnosticMessages?: boolean
	setIncludeDiagnosticMessages: (value: boolean) => void
	maxDiagnosticMessages?: number
	setMaxDiagnosticMessages: (value: number) => void
	includeTaskHistoryInEnhance?: boolean
	setIncludeTaskHistoryInEnhance: (value: boolean) => void
	includeCurrentTime?: boolean
	setIncludeCurrentTime: (value: boolean) => void
	includeCurrentCost?: boolean
	setIncludeCurrentCost: (value: boolean) => void
	showWorktreesInHomeScreen: boolean
	setShowWorktreesInHomeScreen: (value: boolean) => void
	skills?: SkillMetadata[]
	rules: RuleMetadata[]
}

export const ExtensionStateContext = createContext<ExtensionStateContextType | undefined>(undefined)

const messagesAreStale = (incoming: Partial<ExtensionState>, currentSequence: number | undefined): boolean =>
	incoming.clineMessages !== undefined &&
	incoming.clineMessagesSeq !== undefined &&
	currentSequence !== undefined &&
	incoming.clineMessagesSeq <= currentSequence

function internMessages(messages: ClineMessage[], previousMessages: ClineMessage[], cache: StringCache): void {
	const previousByTimestamp = new Map(previousMessages.map((item) => [item.ts, item]))
	for (const message of messages) {
		const previous = previousByTimestamp.get(message.ts)
		if (
			previous &&
			Object.keys(message).length === Object.keys(previous).length &&
			Object.entries(message).every(([key, value]) => previous[key as keyof ClineMessage] === value)
		) {
			// Keep the incoming object, but rebind equal strings to the previous snapshot's
			// instances, including strings that have already left the bounded FIFO cache.
			Object.assign(message, previous)
		} else {
			cache.intern(message)
		}
	}
}

/**
 * The (viewStateId, viewStateClaim) pair the host delivered to this webview. It is kept in the
 * VS Code webview state so it outlives a reload: `setViewStateId` only adopts a persisted view
 * selection when the launching webview presents the claim that was minted with it, so a pair held
 * only in memory would leave a reloaded view on the default selection. The id is minted here
 * because a webview reload recreates the host provider too, which restarts its own view ids.
 */
interface ViewStateEcho {
	viewStateId: string
	viewStateClaim?: string
}

/** The webview-state key that holds the pair. */
const VIEW_STATE_KEY = "viewStateEcho"

/**
 * The rest of the persisted webview state, or an empty object when it cannot be read: webview
 * doubles substitute only `postMessage`, and outside VS Code the wrapper falls back to
 * localStorage, which is not available in every context that loads this module. Unreadable state
 * means "nothing stored yet", the same as a first launch.
 */
const readWebviewState = (): Record<string, unknown> => {
	try {
		return (vscode.getState() as Record<string, unknown> | undefined) ?? {}
	} catch {
		return {}
	}
}

const writeViewStateEcho = (echo: ViewStateEcho): void => {
	try {
		vscode.setState({ ...readWebviewState(), [VIEW_STATE_KEY]: echo })
	} catch {
		// Nothing to persist into; this document still launches with its own id.
	}
}

/** Remember the pair the host just delivered so the next launch can present it back. */
export function rememberViewStateClaim(viewStateId: string, viewStateClaim: string): void {
	writeViewStateEcho({ viewStateId, viewStateClaim })
}

/** The stored pair, once this webview has been delivered one. */
const readViewStateEcho = (): ViewStateEcho | undefined => {
	const stored = readWebviewState()[VIEW_STATE_KEY] as ViewStateEcho | undefined

	return stored?.viewStateId ? stored : undefined
}

/** The launch message: the stored pair, or a fresh id for the host to bind on this launch. */
export function viewStateLaunchMessage(): WebviewMessage {
	const echo = readViewStateEcho()

	if (echo) {
		return { type: "webviewDidLaunch", viewStateId: echo.viewStateId, viewStateClaim: echo.viewStateClaim }
	}

	const viewStateId = crypto.randomUUID()
	writeViewStateEcho({ viewStateId })

	return { type: "webviewDidLaunch", viewStateId }
}
export const mergeExtensionState = (prevState: ExtensionState, newState: Partial<ExtensionState>) => {
	const { customModePrompts: prevCustomModePrompts, experiments: prevExperiments, ...prevRest } = prevState

	const {
		apiConfiguration,
		customModePrompts: newCustomModePrompts,
		customSupportPrompts,
		experiments: newExperiments,
		...newRest
	} = newState

	const customModePrompts = { ...prevCustomModePrompts, ...(newCustomModePrompts ?? {}) }
	const experiments = { ...prevExperiments, ...(newExperiments ?? {}) }
	const rest = { ...prevRest, ...newRest }

	// Protect clineMessages from stale state pushes using sequence numbering.
	// Multiple async event sources (cloud auth, settings, task streaming) can trigger
	// concurrent state pushes. If a stale push arrives after a newer one, its clineMessages
	// would overwrite the newer messages. The sequence number prevents this by only applying
	// clineMessages when the incoming seq is strictly greater than the last applied seq.
	const keepTaskIdentity =
		messagesAreStale(newState, prevState.clineMessagesSeq) || newState.clineMessages === undefined
	if (messagesAreStale(newState, prevState.clineMessagesSeq)) {
		rest.clineMessages = prevState.clineMessages
		rest.clineMessagesSeq = prevState.clineMessagesSeq
	}
	if (keepTaskIdentity) {
		// Pushes without fresh messages cannot establish task identity. Keep the task item with
		// the pinned ID when it describes another task; same-task item updates still apply.
		if (newState.currentTaskId !== prevState.currentTaskId) {
			rest.currentTaskItem = prevState.currentTaskItem
		}
		rest.currentTaskId = prevState.currentTaskId
	} else {
		rest.currentTaskId = newState.currentTaskId
	}

	// Note that we completely replace the previous apiConfiguration and customSupportPrompts objects
	// with new ones since the state that is broadcast is the entire objects so merging is not necessary.
	return {
		...rest,
		apiConfiguration: apiConfiguration ?? prevState.apiConfiguration,
		customModePrompts,
		customSupportPrompts: customSupportPrompts ?? prevState.customSupportPrompts,
		experiments,
	}
}

export const createInitialExtensionState = (): ExtensionState => ({
	apiConfiguration: {},
	version: "",
	clineMessages: [],
	taskHistory: [],
	shouldShowAnnouncement: false,
	allowedCommands: [],
	deniedCommands: [],
	allowedReadFiles: [],
	allowedWriteFiles: [],
	soundEnabled: false,
	soundVolume: 0.5,
	ttsEnabled: false,
	ttsSpeed: 1.0,
	enableCheckpoints: true,
	checkpointTimeout: DEFAULT_CHECKPOINT_TIMEOUT_SECONDS, // Default to 15 seconds
	language: "en", // Default language code
	// Placeholder before the extension state hydrates: use the shared default
	// (the pre-hydration value must not disagree with the extension's own
	// DEFAULT_WRITE_DELAY_MS fallback).
	writeDelayMs: DEFAULT_WRITE_DELAY_MS,
	diffFuzzyThreshold: DEFAULT_DIFF_FUZZY_THRESHOLD,
	terminalShellIntegrationTimeout: 4000,
	mcpEnabled: true,
	taskSyncEnabled: false,
	currentApiConfigName: "default",
	listApiConfigMeta: [],
	mode: defaultModeSlug,
	customModePrompts: defaultPrompts,
	customSupportPrompts: {},
	experiments: experimentDefault,
	enhancementApiConfigId: "",
	hasOpenedModeSelector: false, // Default to false (not opened yet)
	autoApprovalEnabled: false,
	customModes: [],
	maxOpenTabsContext: 20,
	maxWorkspaceFiles: 200,
	cwd: "",
	telemetrySetting: "unset",
	showRooIgnoredFiles: true, // Default to showing .rooignore'd files with lock symbol (current behavior).
	enableSubfolderRules: false, // Default to disabled - must be enabled to load rules from subdirectories
	renderContext: "sidebar",
	maxReadFileLine: -1, // Default max line limit for read_file tool (-1 for default)
	maxImageFileSize: 5, // Default max image file size in MB
	maxTotalImageSize: 20, // Default max total image size in MB
	pinnedApiConfigs: {}, // Empty object for pinned API configs
	terminalZshOhMy: false, // Default Oh My Zsh integration setting
	terminalZshP10k: false, // Default Powerlevel10k integration setting
	terminalZdotdir: false, // Default ZDOTDIR handling setting
	terminalProfile: undefined, // Default VS Code terminal profile (use VS Code default)
	historyPreviewCollapsed: false, // Initialize the new state (default to expanded)
	reasoningBlockCollapsed: true, // Default to collapsed
	enterBehavior: "send", // Default: Enter sends, Shift+Enter creates newline
	cloudUserInfo: null,
	cloudIsAuthenticated: false,
	cloudOrganizations: [],
	sharingEnabled: false,
	publicSharingEnabled: false,
	organizationAllowList: ORGANIZATION_ALLOW_ALL,
	organizationSettingsVersion: -1,
	autoCondenseContext: true,
	autoCondenseContextPercent: 100,
	profileThresholds: {},
	codebaseIndexConfig: {
		codebaseIndexEnabled: true,
		codebaseIndexQdrantUrl: "http://localhost:6333",
		codebaseIndexEmbedderProvider: providerIdentifiers.openai,
		codebaseIndexEmbedderBaseUrl: "",
		codebaseIndexEmbedderModelId: "",
		codebaseIndexSearchMaxResults: undefined,
		codebaseIndexSearchMinScore: undefined,
	},
	codebaseIndexModels: { ollama: {}, openai: {} },
	includeDiagnosticMessages: true,
	maxDiagnosticMessages: 50,
	openRouterImageApiKey: "",
	openRouterImageGenerationSelectedModel: "",
	includeCurrentTime: true,
	includeCurrentCost: true,
	lockApiConfigAcrossModes: false,
})

type ExtensionStateProviderInitialState = Partial<ExtensionState> & {
	routerModels?: RouterModels
}

export const ExtensionStateContextProvider: React.FC<{
	children: React.ReactNode
	initialState?: ExtensionStateProviderInitialState
}> = ({ children, initialState }) => {
	const [historyCache] = useState(() => new StringCache())
	const [messageCache] = useState(() => new StringCache((value) => !("partial" in value) || value.partial !== true))
	const messagesRef = useRef(initialState?.clineMessages ?? [])
	const currentTaskIdRef = useRef(initialState?.currentTaskId)
	const clineMessagesSeqRef = useRef(initialState?.clineMessagesSeq)

	const [state, setState] = useState<ExtensionState>(() => {
		const mergedState = mergeExtensionState(createInitialExtensionState(), initialState ?? {})
		for (const clineMessage of mergedState.clineMessages) {
			messageCache.intern(clineMessage)
		}
		historyCache.intern(mergedState.taskHistory)
		if (mergedState.currentTaskItem) {
			historyCache.intern(mergedState.currentTaskItem)
		}
		return mergedState
	})

	useEffect(() => {
		recordDiagnosticsExtensionState({
			currentTaskId: state.currentTaskId,
			chatMessageCount: state.clineMessages.length,
			historyItemCount: state.taskHistory.length,
			todoCount: state.currentTaskTodos?.length ?? 0,
		})
	}, [state.currentTaskId, state.clineMessages.length, state.taskHistory.length, state.currentTaskTodos?.length])

	const [didHydrateState, setDidHydrateState] = useState(false)
	const [showWelcome, setShowWelcome] = useState(false)
	const [theme, setTheme] = useState<any>(undefined)
	const [filePaths, setFilePaths] = useState<string[]>([])
	const [openedTabs, setOpenedTabs] = useState<Array<{ label: string; isActive: boolean; path?: string }>>([])
	const [commands, setCommands] = useState<Command[]>([])
	const [mcpServers, setMcpServers] = useState<McpServer[]>([])
	const [currentCheckpoint, setCurrentCheckpoint] = useState<string>()
	const [extensionRouterModels, setExtensionRouterModels] = useState<RouterModels | undefined>(
		() => initialState?.routerModels,
	)
	const [marketplaceItems, setMarketplaceItems] = useState<any[]>(() => initialState?.marketplaceItems ?? [])
	const [alwaysAllowFollowupQuestions, setAlwaysAllowFollowupQuestions] = useState(
		() => initialState?.alwaysAllowFollowupQuestions ?? false,
	) // Add state for follow-up questions auto-approve
	const [followupAutoApproveTimeoutMs, setFollowupAutoApproveTimeoutMs] = useState<number | undefined>(
		() => initialState?.followupAutoApproveTimeoutMs,
	) // Will be set from global settings
	const [marketplaceInstalledMetadata, setMarketplaceInstalledMetadata] = useState<MarketplaceInstalledMetadata>(
		() =>
			initialState?.marketplaceInstalledMetadata ?? {
				project: {},
				global: {},
			},
	)
	const [skills, setSkills] = useState<SkillMetadata[]>([])
	const [rules, setRules] = useState<RuleMetadata[]>([])
	const [includeTaskHistoryInEnhance, setIncludeTaskHistoryInEnhance] = useState(
		() => initialState?.includeTaskHistoryInEnhance ?? true,
	)
	const [includeCurrentTime, setIncludeCurrentTime] = useState(() => initialState?.includeCurrentTime ?? true)
	const [includeCurrentCost, setIncludeCurrentCost] = useState(() => initialState?.includeCurrentCost ?? true)

	const setListApiConfigMeta = useCallback(
		(value: ProviderSettingsEntry[]) => setState((prevState) => ({ ...prevState, listApiConfigMeta: value })),
		[],
	)

	const setApiConfiguration = useCallback((value: ProviderSettings) => {
		setState((prevState) => ({
			...prevState,
			apiConfiguration: {
				...prevState.apiConfiguration,
				...value,
			},
		}))
	}, [])

	const handleMessage = useCallback(
		(event: MessageEvent) => {
			const message: ExtensionMessage = event.data
			switch (message.type) {
				// The host delivers this view's (viewStateId, viewStateClaim) pair here; storing it before
				// anything else on this launch reads it is what lets a later reload present it back.
				case "viewStateClaim":
					if (message.viewStateId && message.viewStateClaim) {
						rememberViewStateClaim(message.viewStateId, message.viewStateClaim)
					}
					break
				case "state": {
					const newState = message.state ?? {}

					const staleMessages = messagesAreStale(newState, clineMessagesSeqRef.current)
					recordDiagnosticsStateSequence(
						newState.clineMessagesSeq,
						newState.clineMessages !== undefined,
						staleMessages,
					)

					if (!staleMessages && newState.clineMessages !== undefined) {
						if (newState.currentTaskId !== currentTaskIdRef.current) {
							messageCache.clear()
							messagesRef.current = []
							currentTaskIdRef.current = newState.currentTaskId
						}
					}

					if (newState.clineMessages && !staleMessages) {
						internMessages(newState.clineMessages, messagesRef.current, messageCache)
						messagesRef.current = newState.clineMessages
					}
					if (
						newState.clineMessagesSeq !== undefined &&
						(clineMessagesSeqRef.current === undefined ||
							newState.clineMessagesSeq > clineMessagesSeqRef.current)
					) {
						clineMessagesSeqRef.current = newState.clineMessagesSeq
					}
					if (newState.taskHistory) {
						historyCache.clear()
						historyCache.intern(newState.taskHistory)
					}
					if (newState.currentTaskItem) {
						historyCache.intern(newState.currentTaskItem)
					}
					setState((prevState) => mergeExtensionState(prevState, newState))
					setShowWelcome(!checkExistKey(newState.apiConfiguration, newState.zooCodeIsAuthenticated))
					setDidHydrateState(true)
					recordDiagnosticsHydration(true)
					// Update alwaysAllowFollowupQuestions if present in state message
					if ((newState as any).alwaysAllowFollowupQuestions !== undefined) {
						setAlwaysAllowFollowupQuestions((newState as any).alwaysAllowFollowupQuestions)
					}
					// Update followupAutoApproveTimeoutMs if present in state message
					if ((newState as any).followupAutoApproveTimeoutMs !== undefined) {
						setFollowupAutoApproveTimeoutMs((newState as any).followupAutoApproveTimeoutMs)
					}
					// Update includeTaskHistoryInEnhance if present in state message
					if ((newState as any).includeTaskHistoryInEnhance !== undefined) {
						setIncludeTaskHistoryInEnhance((newState as any).includeTaskHistoryInEnhance)
					}
					// Update includeCurrentTime if present in state message
					if ((newState as any).includeCurrentTime !== undefined) {
						setIncludeCurrentTime((newState as any).includeCurrentTime)
					}
					// Update includeCurrentCost if present in state message
					if ((newState as any).includeCurrentCost !== undefined) {
						setIncludeCurrentCost((newState as any).includeCurrentCost)
					}
					// Handle marketplace data if present in state message
					if (newState.marketplaceItems !== undefined) {
						setMarketplaceItems(newState.marketplaceItems)
					}
					if (newState.marketplaceInstalledMetadata !== undefined) {
						setMarketplaceInstalledMetadata(newState.marketplaceInstalledMetadata)
					}
					break
				}
				case "action": {
					if (message.action === "toggleAutoApprove") {
						// Toggle the auto-approval state
						setState((prevState) => {
							const newValue = !(prevState.autoApprovalEnabled ?? false)
							// Also send the update to the extension
							vscode.postMessage({ type: "autoApprovalEnabled", bool: newValue })
							return { ...prevState, autoApprovalEnabled: newValue }
						})
					}
					break
				}
				case "theme": {
					if (message.text) {
						setTheme(convertTextMateToHljs(JSON.parse(message.text)))
					}
					break
				}
				case "workspaceUpdated": {
					const paths = message.filePaths ?? []
					const tabs = message.openedTabs ?? []

					setFilePaths(paths)
					setOpenedTabs(tabs)
					break
				}
				case "commands": {
					setCommands(message.commands ?? [])
					break
				}
				case "messageUpdated": {
					const clineMessage = message.clineMessage!
					const messageIndex = findLastIndex(messagesRef.current, (item) => item.ts === clineMessage.ts)
					if (messageIndex === -1) {
						recordDiagnosticsUnknownMessageUpdate()
					}
					if (messageIndex !== -1) {
						messageCache.intern(clineMessage)
						messagesRef.current = messagesRef.current.map((item, index) =>
							index === messageIndex ? clineMessage : item,
						)
					}
					setState((prevState) => {
						// worth noting it will never be possible for a more up-to-date message to be sent here or in normal messages post since the presentAssistantContent function uses lock
						const lastIndex = findLastIndex(prevState.clineMessages, (msg) => msg.ts === clineMessage.ts)
						if (lastIndex !== -1) {
							const newClineMessages = [...prevState.clineMessages]
							newClineMessages[lastIndex] = clineMessage
							return { ...prevState, clineMessages: newClineMessages }
						}
						// Log a warning if messageUpdated arrives for a timestamp not in the
						// frontend's clineMessages. With the seq guard and cloud event isolation
						// (layers 1+2), this should not happen under normal conditions. If it
						// does, it signals a state synchronization issue worth investigating.
						console.warn(
							`[messageUpdated] Received update for unknown message ts=${clineMessage.ts}, dropping. ` +
								`Frontend has ${prevState.clineMessages.length} messages.`,
						)
						return prevState
					})
					break
				}
				case "skills": {
					if (message.skills) {
						setSkills(message.skills)
					}
					break
				}
				case "rules": {
					setRules(message.rules ?? [])
					break
				}
				case "mcpServers": {
					setMcpServers(message.mcpServers ?? [])
					break
				}
				case "currentCheckpointUpdated": {
					setCurrentCheckpoint(message.text)
					break
				}
				case "listApiConfig": {
					setListApiConfigMeta(message.listApiConfig ?? [])
					break
				}
				case RouterModelsMessageType.routerModels: {
					const provider = message.values?.provider as string | undefined
					const incoming = message.routerModels
					if (provider && incoming) {
						setExtensionRouterModels((current) => (current ? { ...current, ...incoming } : incoming))
					} else {
						setExtensionRouterModels(incoming)
					}
					break
				}
				case "marketplaceData": {
					if (message.marketplaceItems !== undefined) {
						setMarketplaceItems(message.marketplaceItems)
					}
					if (message.marketplaceInstalledMetadata !== undefined) {
						setMarketplaceInstalledMetadata(message.marketplaceInstalledMetadata)
					}
					break
				}
				case "taskHistoryUpdated": {
					// Efficiently update just the task history without replacing entire state
					if (message.taskHistory !== undefined) {
						historyCache.clear()
						historyCache.intern(message.taskHistory)
						setState((prevState) => ({
							...prevState,
							taskHistory: message.taskHistory!,
						}))
					}
					break
				}
				case "taskHistoryItemUpdated": {
					const item = message.taskHistoryItem
					if (!item) {
						break
					}
					historyCache.intern(item)
					setState((prevState) => {
						const existingIndex = prevState.taskHistory.findIndex((h) => h.id === item.id)
						let nextHistory: typeof prevState.taskHistory
						if (existingIndex === -1) {
							nextHistory = [item, ...prevState.taskHistory]
						} else {
							nextHistory = [...prevState.taskHistory]
							nextHistory[existingIndex] = item
						}
						// Keep UI semantics consistent with extension: newest-first ordering.
						nextHistory.sort((a, b) => b.ts - a.ts)
						return {
							...prevState,
							taskHistory: nextHistory,
							currentTaskItem:
								prevState.currentTaskItem?.id === item.id ||
								(!prevState.currentTaskItem && prevState.currentTaskId === item.id)
									? item
									: prevState.currentTaskItem,
						}
					})
					break
				}
			}
		},
		[historyCache, messageCache, setListApiConfigMeta],
	)

	useEffect(() => {
		window.addEventListener("message", handleMessage)
		return () => {
			window.removeEventListener("message", handleMessage)
		}
	}, [handleMessage])

	useEffect(() => {
		vscode.postMessage(viewStateLaunchMessage())
	}, [])

	// Apply the configurable chat font size as a CSS variable. When unset, the
	// override is removed so the UI falls back to VS Code's `--vscode-font-size`.
	useEffect(() => {
		const root = document.documentElement
		if (typeof state.chatFontSize === "number") {
			root.style.setProperty("--zoo-chat-font-size", `${state.chatFontSize}px`)
		} else {
			root.style.removeProperty("--zoo-chat-font-size")
		}
	}, [state.chatFontSize])

	const contextValue: ExtensionStateContextType = {
		...state,
		// `chatFontSize` is persisted as nullish (null on reset); normalize null to
		// undefined so it matches the context type and means "use VS Code default".
		chatFontSize: state.chatFontSize ?? undefined,
		timeFormat: state.timeFormat ?? "auto",
		dateFormat: state.dateFormat ?? "auto",
		showRelativeTimes: state.showRelativeTimes ?? true,
		reasoningBlockCollapsed: state.reasoningBlockCollapsed ?? true,
		didHydrateState,
		showWelcome,
		theme,
		mcpServers,
		currentCheckpoint,
		filePaths,
		openedTabs,
		commands,
		soundVolume: state.soundVolume,
		ttsSpeed: state.ttsSpeed,
		writeDelayMs: state.writeDelayMs,
		routerModels: extensionRouterModels,
		cloudIsAuthenticated: state.cloudIsAuthenticated ?? false,
		cloudOrganizations: state.cloudOrganizations ?? [],
		organizationSettingsVersion: state.organizationSettingsVersion ?? -1,
		marketplaceItems,
		marketplaceInstalledMetadata,
		profileThresholds: state.profileThresholds ?? {},
		alwaysAllowFollowupQuestions,
		followupAutoApproveTimeoutMs,
		taskSyncEnabled: state.taskSyncEnabled,
		setExperimentEnabled: (id, enabled) =>
			setState((prevState) => ({ ...prevState, experiments: { ...prevState.experiments, [id]: enabled } })),
		setApiConfiguration,
		setCustomInstructions: (value) => setState((prevState) => ({ ...prevState, customInstructions: value })),
		setAlwaysAllowReadOnly: (value) => setState((prevState) => ({ ...prevState, alwaysAllowReadOnly: value })),
		setAlwaysAllowReadOnlyOutsideWorkspace: (value) =>
			setState((prevState) => ({ ...prevState, alwaysAllowReadOnlyOutsideWorkspace: value })),
		setAlwaysAllowWrite: (value) => setState((prevState) => ({ ...prevState, alwaysAllowWrite: value })),
		setAlwaysAllowWriteOutsideWorkspace: (value) =>
			setState((prevState) => ({ ...prevState, alwaysAllowWriteOutsideWorkspace: value })),
		setAlwaysAllowExecute: (value) => setState((prevState) => ({ ...prevState, alwaysAllowExecute: value })),
		setAlwaysAllowMcp: (value) => setState((prevState) => ({ ...prevState, alwaysAllowMcp: value })),
		setAlwaysAllowModeSwitch: (value) => setState((prevState) => ({ ...prevState, alwaysAllowModeSwitch: value })),
		setAlwaysAllowSubtasks: (value) => setState((prevState) => ({ ...prevState, alwaysAllowSubtasks: value })),
		setAlwaysAllowFollowupQuestions,
		setFollowupAutoApproveTimeoutMs: (value) =>
			setState((prevState) => ({ ...prevState, followupAutoApproveTimeoutMs: value })),
		setShowAnnouncement: (value) => setState((prevState) => ({ ...prevState, shouldShowAnnouncement: value })),
		setAllowedCommands: (value) => setState((prevState) => ({ ...prevState, allowedCommands: value })),
		setDeniedCommands: (value) => setState((prevState) => ({ ...prevState, deniedCommands: value })),
		setAllowedMaxRequests: (value) => setState((prevState) => ({ ...prevState, allowedMaxRequests: value })),
		setAllowedMaxCost: (value) => setState((prevState) => ({ ...prevState, allowedMaxCost: value })),
		setSoundEnabled: (value) => setState((prevState) => ({ ...prevState, soundEnabled: value })),
		setSoundVolume: (value) => setState((prevState) => ({ ...prevState, soundVolume: value })),
		setTtsEnabled: (value) => setState((prevState) => ({ ...prevState, ttsEnabled: value })),
		setTtsSpeed: (value) => setState((prevState) => ({ ...prevState, ttsSpeed: value })),
		setEnableCheckpoints: (value) => setState((prevState) => ({ ...prevState, enableCheckpoints: value })),
		setCheckpointTimeout: (value) => setState((prevState) => ({ ...prevState, checkpointTimeout: value })),
		setWriteDelayMs: (value) => setState((prevState) => ({ ...prevState, writeDelayMs: value })),
		setTerminalOutputPreviewSize: (value) =>
			setState((prevState) => ({ ...prevState, terminalOutputPreviewSize: value })),
		setTerminalShellIntegrationTimeout: (value) =>
			setState((prevState) => ({ ...prevState, terminalShellIntegrationTimeout: value })),
		setTerminalShellIntegrationDisabled: (value) =>
			setState((prevState) => ({ ...prevState, terminalShellIntegrationDisabled: value })),
		setTerminalZdotdir: (value) => setState((prevState) => ({ ...prevState, terminalZdotdir: value })),
		setMcpEnabled: (value) => setState((prevState) => ({ ...prevState, mcpEnabled: value })),
		setTaskSyncEnabled: (value) => setState((prevState) => ({ ...prevState, taskSyncEnabled: value }) as any),
		setCurrentApiConfigName: (value) => setState((prevState) => ({ ...prevState, currentApiConfigName: value })),
		setListApiConfigMeta,
		setMode: (value: Mode) => setState((prevState) => ({ ...prevState, mode: value })),
		setCustomModePrompts: (value) => setState((prevState) => ({ ...prevState, customModePrompts: value })),
		setCustomSupportPrompts: (value) => setState((prevState) => ({ ...prevState, customSupportPrompts: value })),
		setEnhancementApiConfigId: (value) =>
			setState((prevState) => ({ ...prevState, enhancementApiConfigId: value })),
		setAutoApprovalEnabled: (value) => setState((prevState) => ({ ...prevState, autoApprovalEnabled: value })),
		setCustomModes: (value) => setState((prevState) => ({ ...prevState, customModes: value })),
		setMaxOpenTabsContext: (value) => setState((prevState) => ({ ...prevState, maxOpenTabsContext: value })),
		setMaxWorkspaceFiles: (value) => setState((prevState) => ({ ...prevState, maxWorkspaceFiles: value })),
		setTelemetrySetting: (value) => setState((prevState) => ({ ...prevState, telemetrySetting: value })),
		setShowRooIgnoredFiles: (value) => setState((prevState) => ({ ...prevState, showRooIgnoredFiles: value })),
		setEnableSubfolderRules: (value) => setState((prevState) => ({ ...prevState, enableSubfolderRules: value })),
		setAwsUsePromptCache: (value) => setState((prevState) => ({ ...prevState, awsUsePromptCache: value })),
		setMaxImageFileSize: (value) => setState((prevState) => ({ ...prevState, maxImageFileSize: value })),
		setMaxTotalImageSize: (value) => setState((prevState) => ({ ...prevState, maxTotalImageSize: value })),
		setPinnedApiConfigs: (value) => setState((prevState) => ({ ...prevState, pinnedApiConfigs: value })),
		togglePinnedApiConfig: (configId) =>
			setState((prevState) => {
				const currentPinned = prevState.pinnedApiConfigs || {}
				const newPinned = {
					...currentPinned,
					[configId]: !currentPinned[configId],
				}

				// If the config is now unpinned, remove it from the object
				if (!newPinned[configId]) {
					delete newPinned[configId]
				}

				return { ...prevState, pinnedApiConfigs: newPinned }
			}),
		setHistoryPreviewCollapsed: (value) =>
			setState((prevState) => ({ ...prevState, historyPreviewCollapsed: value })),
		setReasoningBlockCollapsed: (value) =>
			setState((prevState) => ({ ...prevState, reasoningBlockCollapsed: value })),
		setChatFontSize: (value) => setState((prevState) => ({ ...prevState, chatFontSize: value })),
		enterBehavior: state.enterBehavior ?? "send",
		setEnterBehavior: (value) => setState((prevState) => ({ ...prevState, enterBehavior: value })),
		setHasOpenedModeSelector: (value) => setState((prevState) => ({ ...prevState, hasOpenedModeSelector: value })),
		setAutoCondenseContext: (value) => setState((prevState) => ({ ...prevState, autoCondenseContext: value })),
		setAutoCondenseContextPercent: (value) =>
			setState((prevState) => ({ ...prevState, autoCondenseContextPercent: value })),
		setProfileThresholds: (value) => setState((prevState) => ({ ...prevState, profileThresholds: value })),
		includeDiagnosticMessages: state.includeDiagnosticMessages,
		setIncludeDiagnosticMessages: (value) => {
			setState((prevState) => ({ ...prevState, includeDiagnosticMessages: value }))
		},
		maxDiagnosticMessages: state.maxDiagnosticMessages,
		setMaxDiagnosticMessages: (value) => {
			setState((prevState) => ({ ...prevState, maxDiagnosticMessages: value }))
		},
		includeTaskHistoryInEnhance,
		setIncludeTaskHistoryInEnhance,
		includeCurrentTime,
		setIncludeCurrentTime,
		includeCurrentCost,
		setIncludeCurrentCost,
		skills,
		rules,
		showWorktreesInHomeScreen: state.showWorktreesInHomeScreen ?? true,
		setShowWorktreesInHomeScreen: (value) =>
			setState((prevState) => ({ ...prevState, showWorktreesInHomeScreen: value })),
	}

	return <ExtensionStateContext.Provider value={contextValue}>{children}</ExtensionStateContext.Provider>
}

export const useExtensionState = () => {
	const context = React.useContext(ExtensionStateContext)

	if (context === undefined) {
		throw new Error("useExtensionState must be used within an ExtensionStateContextProvider")
	}

	return context
}
