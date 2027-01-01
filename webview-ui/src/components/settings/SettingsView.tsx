import React, {
	forwardRef,
	useCallback,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react"
import {
	CheckCheck,
	GitBranch,
	Bell,
	Database,
	SquareTerminal,
	FlaskConical,
	TriangleAlert,
	Globe,
	Info,
	MessageSquare,
	LucideIcon,
	SquareSlash,
	Glasses,
	Plug,
	Server,
	UsersRound,
	ArrowLeft,
	GitCommitVertical,
	GraduationCap,
	ScrollText,
} from "lucide-react"

import {
	type ProviderSettings,
	type ExperimentId,
	type TelemetrySetting,
	DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES,
	DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES_AFTER_USER_EDITED,
	DEFAULT_AUTO_CLOSE_ZOO_OPENED_NEW_FILES,
	DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
	DEFAULT_TASK_TITLE_GENERATION_ENABLED,
	ImageGenerationProvider,
} from "@roo-code/types"

import { vscode } from "@src/utils/vscode"
import { cn } from "@src/lib/utils"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { ExtensionStateContextType, useExtensionState } from "@src/context/ExtensionStateContext"
import {
	AlertDialog,
	AlertDialogContent,
	AlertDialogTitle,
	AlertDialogDescription,
	AlertDialogCancel,
	AlertDialogAction,
	AlertDialogHeader,
	AlertDialogFooter,
	Button,
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
	StandardTooltip,
} from "@src/components/ui"

import { Tab, TabContent, TabHeader, TabList, TabTrigger } from "../common/Tab"
import { SetCachedStateField, SetExperimentEnabled } from "./types"
import { SectionHeader } from "./SectionHeader"
import ApiConfigManager from "./ApiConfigManager"
import ApiOptions from "./ApiOptions"
import { AutoApproveSettings } from "./AutoApproveSettings"
import { CheckpointSettings } from "./CheckpointSettings"
import { NotificationSettings } from "./NotificationSettings"
import { ContextManagementSettings } from "./ContextManagementSettings"
import { TerminalSettings } from "./TerminalSettings"
import { ExperimentalSettings } from "./ExperimentalSettings"
import { LanguageSettings } from "./LanguageSettings"
import { About } from "./About"
import { Section } from "./Section"
import PromptsSettings from "./PromptsSettings"
import { SlashCommandsSettings } from "./SlashCommandsSettings"
import { SkillsSettings } from "./SkillsSettings"
import { RulesSettings } from "./RulesSettings"
import { UISettings } from "./UISettings"
import ModesView from "../modes/ModesView"
import McpView from "../mcp/McpView"
import { WorktreesView } from "../worktrees/WorktreesView"
import { SettingsSearch } from "./SettingsSearch"
import { useSearchIndexRegistry, SearchIndexProvider } from "./useSettingsSearch"
import { nextSaveRequestId } from "./saveRequestId"

/**
 * How long the form waits for the host to answer a watched save. A write that
 * never settles would otherwise leave Save disabled until reload. After this,
 * treat the save as failed: edits stay unsaved, Save works again.
 */
export const SAVE_ANSWER_TIMEOUT_MS = 20_000

export const settingsTabsContainer = "flex flex-1 overflow-hidden [&.narrow_.tab-label]:hidden"
export const settingsTabList =
	"w-48 data-[compact=true]:w-12 flex-shrink-0 flex flex-col overflow-y-auto overflow-x-hidden border-r border-vscode-sideBar-background"
export const settingsTabTrigger =
	"whitespace-nowrap overflow-hidden min-w-0 h-12 px-4 py-3 box-border flex items-center border-l-2 border-transparent text-vscode-foreground opacity-70 hover:bg-vscode-list-hoverBackground data-[compact=true]:w-12 data-[compact=true]:p-4"
export const settingsTabTriggerActive = "opacity-100 border-vscode-focusBorder bg-vscode-list-activeSelectionBackground"

// Snapshot of the command lists in a state object. Compare entries by value:
// each state post delivers freshly deserialized arrays.
interface CommandListSnapshot {
	allowedCommands?: string[]
	deniedCommands?: string[]
	workspaceCommandListsEnabled?: boolean
}

// The same stamp, plus the global layer the host posted beside the merged lists.
// The merged pair cannot say which layer showed an entry, so the save needs the
// two layers as they stood when the dialog rendered them.
interface DisplayedCommandListStamp {
	allowedCommands?: string[]
	deniedCommands?: string[]
	workspaceCommandListsEnabled?: boolean
	globalAllowedCommands?: string[]
	globalDeniedCommands?: string[]
}

const commandListSnapshot = (state: CommandListSnapshot): string =>
	JSON.stringify([
		state.allowedCommands ?? [],
		state.deniedCommands ?? [],
		state.workspaceCommandListsEnabled ?? false,
	])

const displayedCommandListStamp = (state: DisplayedCommandListStamp): string =>
	JSON.stringify([
		state.allowedCommands ?? [],
		state.deniedCommands ?? [],
		state.workspaceCommandListsEnabled ?? false,
		// `null` keeps "the host posted no global layer" distinct from "it posted an
		// empty one": only the second makes the workspace share derivable.
		state.globalAllowedCommands ?? null,
		state.globalDeniedCommands ?? null,
	])

const readDisplayedCommandListStamp = (stamp: string): DisplayedCommandListStamp => {
	const [allowedCommands, deniedCommands, workspaceCommandListsEnabled, globalAllowed, globalDenied] = JSON.parse(
		stamp,
	) as [string[], string[], boolean, string[] | null, string[] | null]
	return {
		allowedCommands,
		deniedCommands,
		workspaceCommandListsEnabled,
		globalAllowedCommands: globalAllowed ?? undefined,
		globalDeniedCommands: globalDenied ?? undefined,
	}
}

// The workspace-layer entries the dialog showed: the displayed list less the
// global layer posted with it. A global entry appears in both, so this is the
// only value that can say the workspace layer showed an entry. Without that
// layer the dialog cannot answer, and the field stays absent so the save carries
// every workspace entry rather than guessing.
const workspaceDisplayedEntries = (displayed: string[], globalLayer: string[] | undefined): string[] | undefined =>
	globalLayer === undefined ? undefined : displayed.filter((entry) => !globalLayer.includes(entry))

const commandListsEquivalent = (left?: string[], right?: string[]) =>
	left === right ||
	(!!left && !!right && left.length === right.length && left.every((entry, index) => entry === right[index]))

// A list's write landed when the refreshed list holds every entry the dialog sent and
// none of the entries the dialog dropped. The host orders the list its own way and may
// add entries of its own, so this is containment plus absence rather than equality:
// equality answers whether the dialog's own baseline moved, which is a different
// question and stays on `commandListsEquivalent`.
const commandListWriteLanded = (baselined: string[], sent: string[], refreshed?: string[]) => {
	if (commandListsEquivalent(baselined, sent)) {
		return true
	}

	// Without a refreshed list there is no evidence either way, and a list the dialog
	// changed is the case that needs evidence. Treat it as not landed so the user's
	// edit stays on screen.
	if (!refreshed) {
		return false
	}

	return (
		sent.every((entry) => refreshed.includes(entry)) &&
		baselined.filter((entry) => !sent.includes(entry)).every((entry) => !refreshed.includes(entry))
	)
}

// A global write landed when the refreshed global layer holds every entry the dialog
// kept on screen there and none of the entries it dropped. The merged judgement above
// cannot answer this on its own: a workspace copy keeps a dropped entry in the merged
// list, so a global deletion that did land reads as failed. Without a posted global
// layer, or with nothing displayed in it, there is no evidence either way and the
// merged judgement stands alone.
const globalLayerWriteLanded = (
	displayedGlobal: string[] | undefined,
	sent: string[],
	refreshedGlobal: string[] | undefined,
): boolean => {
	if (displayedGlobal === undefined || refreshedGlobal === undefined || displayedGlobal.length === 0) {
		return false
	}

	const keptGlobally = displayedGlobal.filter((entry) => sent.includes(entry))
	const droppedGlobally = displayedGlobal.filter((entry) => !sent.includes(entry))

	return (
		keptGlobally.every((entry) => refreshedGlobal.includes(entry)) &&
		droppedGlobally.every((entry) => !refreshedGlobal.includes(entry))
	)
}

export interface SettingsViewRef {
	checkUnsaveChanges: (then: () => void) => void
}

export const sectionNames = [
	"providers",
	"autoApprove",
	"slashCommands",
	"skills",
	"rules",
	"checkpoints",
	"notifications",
	"contextManagement",
	"terminal",
	"modes",
	"mcp",
	"worktrees",
	"prompts",
	"ui",
	"experimental",
	"language",
	"about",
] as const

export type SectionName = (typeof sectionNames)[number]

type SettingsViewProps = {
	onDone: () => void
	targetSection?: string
	targetSettingId?: string
}

const SettingsView = forwardRef<SettingsViewRef, SettingsViewProps>((props, ref) => {
	const { onDone, targetSection, targetSettingId } = props
	const { t } = useAppTranslation()

	const liveState = useExtensionState()
	const extensionState = useMemo(() => {
		const profile = liveState.settingsProviderProfile
		return profile
			? { ...liveState, currentApiConfigName: profile.name, apiConfiguration: profile.settings }
			: liveState
	}, [liveState])
	const { currentApiConfigName, listApiConfigMeta, uriScheme, settingsImportedAt, mode } = extensionState

	const [isDiscardDialogShow, setDiscardDialogShow] = useState(false)
	const [isChangeDetected, setChangeDetected] = useState(false)
	const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined)
	const [activeTab, setActiveTab] = useState<SectionName>(
		targetSection && sectionNames.includes(targetSection as SectionName)
			? (targetSection as SectionName)
			: "providers",
	)

	const scrollPositions = useRef<Record<SectionName, number>>(
		Object.fromEntries(sectionNames.map((s) => [s, 0])) as Record<SectionName, number>,
	)
	const contentRef = useRef<HTMLDivElement | null>(null)

	const prevApiConfigName = useRef(currentApiConfigName)
	const pendingProfileRename = useRef<{ name: string; baseline: ProviderSettings }>()
	const providerFieldsEdited = useRef(false)
	const prevMode = useRef(mode)
	const handledSettingsImportedAt = useRef<number | undefined>(undefined)
	const confirmDialogHandler = useRef<() => void>()

	const [cachedState, setCachedState] = useState(() => extensionState)
	// The save waiting for the host's answer. The "unsaved changes" flag stays on until the
	// host says it was stored, and then goes off only if the user has not edited anything since.
	const [pendingSaveId, setPendingSaveId] = useState<string | undefined>(undefined)
	// Raised by every user edit to a cached field and lowered at each save dispatch. The
	// settle reads it instead of comparing the buffer's identity, because the host's own
	// refresh replaces the buffer as well, and an identity check cannot tell the two apart.
	// It is deliberately not cleared when a save settles or times out: the settle has
	// already read it, and the next dispatch resets it. `commandListsTouched` has the other
	// lifetime - it is cleared only on a clean settle - so the two flags reset at different
	// points by design.
	const userEditedDuringSave = useRef(false)
	const latestCachedState = useRef(cachedState)
	latestCachedState.current = cachedState
	// The live host state, read when a save settles.
	const latestExtensionState = useRef(extensionState)
	// The command lists the save was dispatched from. The host posts its state ahead of
	// its answer, so a save whose lists changed can tell whether the post it is owed has
	// landed by comparing that post's lists with these. A post carrying any other lists
	// is the save's own; a post repeating these leaves the answer waiting. A count of
	// posts cannot draw that line, because an unrelated post advances it too.
	const dispatchedCommandSnapshot = useRef<string | undefined>(undefined)
	// A save answer handled before the post carrying its own lists committed.
	const heldSaveResult = useRef<{ success: boolean } | undefined>(undefined)
	// The running save's settle, reachable from the commit effect and from the timer.
	const settleSave = useRef<((success: boolean) => void) | undefined>(undefined)
	// Counts the resets that take the edit buffer back. A save settled after one of them
	// must not write the baseline it captured before, nor adopt host lists into the
	// buffer the user discarded.
	const baselineGeneration = useRef(0)
	// Refresh synchronously at commit, then apply a held answer: the post carrying the
	// save's own lists is the state the answer follows, so this is the first moment the
	// settlement can judge the write against it.
	useLayoutEffect(() => {
		latestExtensionState.current = extensionState

		const held = heldSaveResult.current
		if (!held || commandListSnapshot(extensionState) === dispatchedCommandSnapshot.current) {
			return
		}

		heldSaveResult.current = undefined
		settleSave.current?.(held.success)
	}, [extensionState])
	// Records the baseline, the lists, the global layer they were displayed beside, and
	// the buffer generation of the save the host must answer. The save-result effect
	// reconciles each list against its own write outcome.
	const submittedListSave = useRef<
		| {
				baselined: [string[], string[]]
				sent: [string[], string[]]
				// The global layer each list was displayed against. A later post or a
				// discard rewrites the stamp, so the settle cannot read it from there.
				globalBaselined: [string[] | undefined, string[] | undefined]
				generation: number
		  }
		| undefined
	>(undefined)

	// What the dialog last displayed, so a later post counts as an external
	// change, not a repeat. The stamp also holds the global layer posted beside
	// those lists, which is what makes the workspace layer's share derivable.
	const lastDisplayedCommandSnapshot = useRef(displayedCommandListStamp(extensionState))
	// An in-flight list edit holds the lists until Save, discard, or reseed.
	// External updates must not overwrite it.
	const commandListsTouched = useRef(false)

	const {
		alwaysAllowReadOnly,
		alwaysAllowReadOnlyOutsideWorkspace,
		allowedReadFiles,
		allowedCommands,
		deniedCommands,
		allowedMaxRequests,
		allowedMaxCost,
		language,
		alwaysAllowExecute,
		destructiveCommandGuardEnabled,
		alwaysDenyUnapprovedCommands,
		alwaysAllowMcp,
		alwaysAllowModeSwitch,
		alwaysAllowSubtasks,
		alwaysAllowCrossModeSubtasks,
		alwaysAllowWrite,
		alwaysAllowWriteOutsideWorkspace,
		alwaysAllowWriteProtected,
		allowedWriteFiles,
		autoCondenseContext,
		autoCondenseContextPercent,
		enableCheckpoints,
		checkpointTimeout,
		experiments,
		maxOpenTabsContext,
		maxWorkspaceFiles,
		mcpEnabled,
		soundEnabled,
		ttsEnabled,
		ttsSpeed,
		soundVolume,
		telemetrySetting,
		terminalOutputPreviewSize,
		terminalShellIntegrationTimeout,
		terminalShellIntegrationDisabled, // Added from upstream
		collapseCommandOutputByDefault,
		terminalCommandDelay,
		terminalPowershellCounter,
		terminalZshClearEolMark,
		terminalZshOhMy,
		terminalZshP10k,
		terminalZdotdir,
		terminalProfile,
		execaShellPath,
		writeDelayMs,
		diffFuzzyThreshold,
		showRooIgnoredFiles,
		enableSubfolderRules,
		maxImageFileSize,
		maxTotalImageSize,
		customSupportPrompts,
		profileThresholds,
		alwaysAllowFollowupQuestions,
		followupAutoApproveTimeoutMs,
		includeDiagnosticMessages,
		maxDiagnosticMessages,
		includeTaskHistoryInEnhance,
		taskTitleGenerationEnabled,
		taskTitleApiConfigId,
		imageGenerationProvider,
		openRouterImageApiKey,
		openRouterImageGenerationSelectedModel,
		reasoningBlockCollapsed,
		chatFontSize,
		timeFormat,
		dateFormat,
		showRelativeTimes,
		enterBehavior,
		includeCurrentTime,
		includeCurrentCost,
		maxGitStatusFiles,
		autoCloseZooOpenedFiles,
		autoCloseZooOpenedFilesAfterUserEdited,
		autoCloseZooOpenedNewFiles,
	} = cachedState

	const apiConfiguration = cachedState.apiConfiguration
	const catalogRevision = cachedState.providerCatalogRevision ?? undefined

	useEffect(() => {
		// Update when currentApiConfigName or mode changes.
		// Expected to be triggered by loadApiConfiguration/upsertApiConfiguration or mode switch.
		if (prevApiConfigName.current === currentApiConfigName && prevMode.current === mode) {
			if (
				!isChangeDetected &&
				!pendingSaveId &&
				extensionState.providerCatalogRevision !== cachedState.providerCatalogRevision
			) {
				setCachedState((previous) => ({
					...previous,
					apiConfiguration: extensionState.apiConfiguration,
					providerCatalogRevision: extensionState.providerCatalogRevision,
				}))
			}
			return
		}

		const rename = pendingProfileRename.current
		pendingProfileRename.current = undefined
		if (rename && rename.name === currentApiConfigName && prevMode.current === mode) {
			prevApiConfigName.current = currentApiConfigName
			setCachedState((previous) => ({
				...previous,
				currentApiConfigName,
				// Keep the old fence if provider settings changed while the rename was in flight.
				providerCatalogRevision:
					JSON.stringify(rename.baseline) === JSON.stringify(extensionState.apiConfiguration)
						? extensionState.providerCatalogRevision
						: previous.providerCatalogRevision,
			}))
			return
		}
		providerFieldsEdited.current = false
		setCachedState((prevCachedState) => ({ ...prevCachedState, ...extensionState }))
		prevApiConfigName.current = currentApiConfigName
		prevMode.current = mode
		lastDisplayedCommandSnapshot.current = displayedCommandListStamp(extensionState)
		commandListsTouched.current = false
		// The buffer this save would have settled is gone, so a late answer must not
		// write the baseline it captured from it.
		baselineGeneration.current += 1
		setChangeDetected(false)
	}, [
		currentApiConfigName,
		mode,
		extensionState,
		isChangeDetected,
		pendingSaveId,
		cachedState.providerCatalogRevision,
	])

	// Bust the cache when settings are imported.
	useEffect(() => {
		if (!settingsImportedAt || handledSettingsImportedAt.current === settingsImportedAt) {
			return
		}

		handledSettingsImportedAt.current = settingsImportedAt
		providerFieldsEdited.current = false
		setCachedState((prevCachedState) => ({ ...prevCachedState, ...extensionState }))
		lastDisplayedCommandSnapshot.current = displayedCommandListStamp(extensionState)
		commandListsTouched.current = false
		// The import replaced the buffer the pending save submitted.
		baselineGeneration.current += 1
		setChangeDetected(false)
	}, [settingsImportedAt, extensionState])

	// The host can change the command lists while this dialog is open. Fold the
	// changed list fields into the edit buffer on every state post, so a later
	// Save cannot rewrite the file from a list that never showed the new entry.
	// An in-flight list edit holds the list fields back. Other fields are
	// untouched, and this effect never clears the dirty flag.
	useEffect(() => {
		const snapshot = commandListSnapshot(extensionState)
		// The stamp carries the global layer too, and that layer can move on its own.
		// Only the list fields decide whether the host posted a new display.
		if (snapshot === commandListSnapshot(readDisplayedCommandListStamp(lastDisplayedCommandSnapshot.current))) {
			return
		}

		// Compute the merge here, outside the state update, because a state update
		// must stay a pure function of the state it applies to.
		const prevState = latestCachedState.current
		const merged: CommandListSnapshot = {}

		if (!commandListsTouched.current) {
			if (!commandListsEquivalent(prevState.allowedCommands, extensionState.allowedCommands)) {
				merged.allowedCommands = extensionState.allowedCommands
			}
			if (!commandListsEquivalent(prevState.deniedCommands, extensionState.deniedCommands)) {
				merged.deniedCommands = extensionState.deniedCommands
			}
		}
		if (prevState.workspaceCommandListsEnabled !== extensionState.workspaceCommandListsEnabled) {
			merged.workspaceCommandListsEnabled = extensionState.workspaceCommandListsEnabled
		}

		// The stamp records what this merge leaves on screen, never the posted state.
		// A held-back entry was never displayed. Claiming it had been lets the save
		// erase it as a user deletion. While the lists are held back, keep the prior
		// lists. A deletion inside the buffered edit must stay in the baseline so the
		// save applies it. The gate holds back with the lists, so the stamp describes
		// one displayed state. The global layer moves with the lists: held back with
		// them, because the workspace share is derived from the pair.
		const priorStamp = readDisplayedCommandListStamp(lastDisplayedCommandSnapshot.current)
		const stamp = commandListsTouched.current
			? priorStamp
			: {
					allowedCommands: merged.allowedCommands ?? prevState.allowedCommands,
					deniedCommands: merged.deniedCommands ?? prevState.deniedCommands,
					workspaceCommandListsEnabled:
						merged.workspaceCommandListsEnabled ?? prevState.workspaceCommandListsEnabled,
					globalAllowedCommands: extensionState.globalAllowedCommands,
					globalDeniedCommands: extensionState.globalDeniedCommands,
				}
		lastDisplayedCommandSnapshot.current = displayedCommandListStamp(stamp)

		if (Object.keys(merged).length > 0) {
			setCachedState((prevCachedState) => ({ ...prevCachedState, ...merged }))
		}
	}, [extensionState])

	// One raising point for the form's dirty signal and the save settle's edit signal,
	// so no user-edit path can mark the form dirty without telling the settle that the
	// buffer holds work the host's own refresh did not produce.
	const markUserEdit = useCallback(() => {
		setChangeDetected(true)
		userEditedDuringSave.current = true
	}, [])

	const setCachedStateField: SetCachedStateField<keyof ExtensionStateContextType> = useCallback(
		(field, value) => {
			// A no-op set must own neither the lists nor the edit signal, so the guard runs
			// before the update and stays outside the pure updater.
			if (latestCachedState.current[field] === value) {
				return
			}

			// Only a changed command list is an edit the save has to claim ownership of.
			if (field === "allowedCommands" || field === "deniedCommands") {
				commandListsTouched.current = true
			}

			markUserEdit()
			setCachedState((prevState) => ({ ...prevState, [field]: value }))
		},
		[markUserEdit],
	)

	const setApiConfigurationField = useCallback(
		<K extends keyof ProviderSettings>(field: K, value: ProviderSettings[K], isUserAction: boolean = true) => {
			const previousValue = latestCachedState.current.apiConfiguration[field]

			if (previousValue === value) {
				return
			}

			// Helper to check if two values are semantically equal
			const areValuesEqual = (a: any, b: any): boolean => {
				if (a === b) return true
				if (a == null && b == null) return true
				if (typeof a !== typeof b) return false
				if (typeof a === "object" && typeof b === "object") {
					return JSON.stringify(a) === JSON.stringify(b)
				}
				return false
			}

			// Only skip change detection for automatic initialization (not user actions)
			// This prevents the dirty state when the component initializes and auto-syncs values
			const isInitialSync =
				!isUserAction &&
				(previousValue === undefined || previousValue === "" || previousValue === null) &&
				value !== undefined &&
				value !== "" &&
				value !== null

			// Also skip if it's an automatic sync with semantically equal values
			const isAutomaticNoOpSync = !isUserAction && areValuesEqual(previousValue, value)

			if (!isInitialSync && !isAutomaticNoOpSync) {
				if (isUserAction) providerFieldsEdited.current = true
				markUserEdit()
			}

			setCachedState((prevState) => ({
				...prevState,
				apiConfiguration: { ...prevState.apiConfiguration, [field]: value },
			}))
		},
		[markUserEdit],
	)

	const setExperimentEnabled: SetExperimentEnabled = useCallback(
		(id: ExperimentId, enabled: boolean) => {
			if (latestCachedState.current.experiments?.[id] === enabled) {
				return
			}

			markUserEdit()
			setCachedState((prevState) => ({ ...prevState, experiments: { ...prevState.experiments, [id]: enabled } }))
		},
		[markUserEdit],
	)

	const setTelemetrySetting = useCallback(
		(setting: TelemetrySetting) => {
			if (latestCachedState.current.telemetrySetting === setting) {
				return
			}

			markUserEdit()
			setCachedState((prevState) => ({ ...prevState, telemetrySetting: setting }))
		},
		[markUserEdit],
	)

	const setDebug = useCallback(
		(debug: boolean) => {
			if (latestCachedState.current.debug === debug) {
				return
			}

			markUserEdit()
			setCachedState((prevState) => ({ ...prevState, debug }))
		},
		[markUserEdit],
	)

	const setImageGenerationProvider = useCallback(
		(provider: ImageGenerationProvider) => {
			if (latestCachedState.current.imageGenerationProvider === provider) {
				return
			}

			markUserEdit()
			setCachedState((prevState) => ({ ...prevState, imageGenerationProvider: provider }))
		},
		[markUserEdit],
	)

	const setOpenRouterImageApiKey = useCallback(
		(apiKey: string) => {
			if (latestCachedState.current.openRouterImageApiKey === apiKey) {
				return
			}

			markUserEdit()
			setCachedState((prevState) => ({ ...prevState, openRouterImageApiKey: apiKey }))
		},
		[markUserEdit],
	)

	const setImageGenerationSelectedModel = useCallback(
		(model: string) => {
			if (latestCachedState.current.openRouterImageGenerationSelectedModel === model) {
				return
			}

			markUserEdit()
			setCachedState((prevState) => ({ ...prevState, openRouterImageGenerationSelectedModel: model }))
		},
		[markUserEdit],
	)

	const setCustomSupportPromptsField = useCallback(
		(prompts: Record<string, string | undefined>) => {
			if (JSON.stringify(latestCachedState.current.customSupportPrompts) === JSON.stringify(prompts)) {
				return
			}

			markUserEdit()
			setCachedState((prevState) => ({ ...prevState, customSupportPrompts: prompts }))
		},
		[markUserEdit],
	)

	const isSettingValid = !errorMessage

	// The host writes time and date settings one at a time, and a write can fail.
	// A save that changes one waits for the host's answer, like a list edit. A
	// save that changes neither asks for no answer.
	const displayChanged =
		(cachedState.timeFormat ?? "auto") !== (extensionState.timeFormat ?? "auto") ||
		(cachedState.dateFormat ?? "auto") !== (extensionState.dateFormat ?? "auto") ||
		(cachedState.showRelativeTimes ?? true) !== (extensionState.showRelativeTimes ?? true)

	const handleSubmit = () => {
		if (isSettingValid) {
			const {
				allowedCommands: lastDisplayedAllowed = [],
				deniedCommands: lastDisplayedDenied = [],
				workspaceCommandListsEnabled: gateAtSubmit,
				globalAllowedCommands: displayedGlobalAllowed,
				globalDeniedCommands: displayedGlobalDenied,
			} = readDisplayedCommandListStamp(lastDisplayedCommandSnapshot.current)

			// The host reports a rejected list write in the same answer as a failed
			// display write, so a save carrying either one waits for it. Without an id, a
			// rejected list edit would look saved.
			const saveId = displayChanged || commandListsTouched.current ? nextSaveRequestId() : undefined
			if (saveId) {
				submittedListSave.current = {
					baselined: [lastDisplayedAllowed, lastDisplayedDenied],
					sent: [allowedCommands ?? [], deniedCommands ?? []],
					globalBaselined: [displayedGlobalAllowed, displayedGlobalDenied],
					// The buffer this save owns. A reset after this line invalidates it, so
					// the settle writes no baseline for a buffer the user has discarded.
					generation: baselineGeneration.current,
				}
				dispatchedCommandSnapshot.current = commandListSnapshot({
					allowedCommands: lastDisplayedAllowed,
					deniedCommands: lastDisplayedDenied,
					workspaceCommandListsEnabled: gateAtSubmit,
				})
				setPendingSaveId(saveId)
			}

			// Lowered at dispatch, so an edit that lands before the post counts as one made
			// before the save. No suspension point sits between this line and the post.
			userEditedDuringSave.current = false
			vscode.postMessage({
				type: "updateSettings",
				requestId: saveId,
				commandListBaseline: {
					allowedCommands: lastDisplayedAllowed,
					deniedCommands: lastDisplayedDenied,
					// The stamp carries the gate its lists were displayed under, so a gate flip
					// cannot reclassify a shown entry as a new global promotion. If the host never
					// delivered the gate, post none. The save path then uses the older
					// classification.
					workspaceCommandListsEnabled:
						cachedState.workspaceCommandListsEnabled === undefined ? undefined : gateAtSubmit,
					// The merged lists above cannot say which layer showed an entry, so the
					// workspace layer's share is posted beside them. It is the displayed list
					// less the global layer posted with it: a global entry appears in both.
					workspaceAllowedCommands: workspaceDisplayedEntries(lastDisplayedAllowed, displayedGlobalAllowed),
					workspaceDeniedCommands: workspaceDisplayedEntries(lastDisplayedDenied, displayedGlobalDenied),
					// The global layer itself, so the save can tell a displayed global entry
					// from one another writer added after the dialog opened. An absent stamp
					// layer stays absent rather than becoming an empty one, which the save
					// reads as "the sender cannot say".
					globalAllowedCommands: displayedGlobalAllowed,
					globalDeniedCommands: displayedGlobalDenied,
				},
				updatedSettings: {
					language,
					alwaysAllowReadOnly: alwaysAllowReadOnly ?? undefined,
					alwaysAllowReadOnlyOutsideWorkspace: alwaysAllowReadOnlyOutsideWorkspace ?? undefined,
					allowedReadFiles: allowedReadFiles ?? [],
					alwaysAllowWrite: alwaysAllowWrite ?? undefined,
					alwaysAllowWriteOutsideWorkspace: alwaysAllowWriteOutsideWorkspace ?? undefined,
					alwaysAllowWriteProtected: alwaysAllowWriteProtected ?? undefined,
					allowedWriteFiles: allowedWriteFiles ?? [],
					alwaysAllowExecute: alwaysAllowExecute ?? undefined,
					destructiveCommandGuardEnabled: destructiveCommandGuardEnabled ?? false,
					alwaysDenyUnapprovedCommands: alwaysDenyUnapprovedCommands ?? false,
					alwaysAllowMcp,
					alwaysAllowModeSwitch,
					allowedCommands: allowedCommands ?? [],
					deniedCommands: deniedCommands ?? [],
					// Note that we use `null` instead of `undefined` since `JSON.stringify`
					// will omit `undefined` when serializing the object and passing it to the
					// extension host. We may need to do the same for other nullable fields.
					allowedMaxRequests: allowedMaxRequests ?? null,
					allowedMaxCost: allowedMaxCost ?? null,
					autoCondenseContext,
					autoCondenseContextPercent,
					soundEnabled: soundEnabled ?? true,
					soundVolume: soundVolume ?? 0.5,
					ttsEnabled,
					ttsSpeed,
					enableCheckpoints: enableCheckpoints ?? false,
					checkpointTimeout: checkpointTimeout ?? DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
					writeDelayMs,
					diffFuzzyThreshold,
					terminalShellIntegrationTimeout: terminalShellIntegrationTimeout ?? 30_000,
					terminalShellIntegrationDisabled,
					collapseCommandOutputByDefault,
					terminalCommandDelay,
					terminalPowershellCounter,
					terminalZshClearEolMark,
					terminalZshOhMy,
					terminalZshP10k,
					terminalZdotdir,
					terminalProfile: terminalProfile ?? "", // "" clears a saved profile; undefined is dropped by JSON.stringify
					execaShellPath: execaShellPath ?? "", // "" clears the saved Inline Terminal shell override
					terminalOutputPreviewSize: terminalOutputPreviewSize ?? "medium",
					mcpEnabled,
					"mcp.dynamicLoad.threshold": cachedState["mcp.dynamicLoad.threshold"],
					"mcp.dynamicLoad.initialK": cachedState["mcp.dynamicLoad.initialK"],
					"mcp.dynamicLoad.searchTurns": cachedState["mcp.dynamicLoad.searchTurns"],
					"mcp.dynamicLoad.searchK": cachedState["mcp.dynamicLoad.searchK"],
					maxOpenTabsContext: Math.min(Math.max(0, maxOpenTabsContext ?? 20), 500),
					maxWorkspaceFiles: Math.min(Math.max(0, maxWorkspaceFiles ?? 200), 500),
					showRooIgnoredFiles: showRooIgnoredFiles ?? true,
					enableSubfolderRules: enableSubfolderRules ?? false,
					maxImageFileSize: maxImageFileSize ?? 5,
					maxTotalImageSize: maxTotalImageSize ?? 20,
					includeDiagnosticMessages:
						includeDiagnosticMessages !== undefined ? includeDiagnosticMessages : true,
					maxDiagnosticMessages: maxDiagnosticMessages ?? 50,
					alwaysAllowSubtasks,
					alwaysAllowCrossModeSubtasks: alwaysAllowCrossModeSubtasks ?? false,
					alwaysAllowFollowupQuestions: alwaysAllowFollowupQuestions ?? false,
					followupAutoApproveTimeoutMs,
					includeTaskHistoryInEnhance: includeTaskHistoryInEnhance ?? true,
					taskTitleGenerationEnabled: taskTitleGenerationEnabled ?? DEFAULT_TASK_TITLE_GENERATION_ENABLED,
					taskTitleApiConfigId: taskTitleApiConfigId ?? "",
					reasoningBlockCollapsed: reasoningBlockCollapsed ?? true,
					chatFontSize: chatFontSize ?? null,
					timeFormat: timeFormat ?? "auto",
					dateFormat: dateFormat ?? "auto",
					showRelativeTimes: showRelativeTimes ?? true,
					enterBehavior: enterBehavior ?? "send",
					includeCurrentTime: includeCurrentTime ?? true,
					includeCurrentCost: includeCurrentCost ?? true,
					maxGitStatusFiles: maxGitStatusFiles ?? 0,
					autoCloseZooOpenedFiles: autoCloseZooOpenedFiles ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES,
					autoCloseZooOpenedFilesAfterUserEdited:
						autoCloseZooOpenedFilesAfterUserEdited ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES_AFTER_USER_EDITED,
					autoCloseZooOpenedNewFiles: autoCloseZooOpenedNewFiles ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_NEW_FILES,
					profileThresholds,
					imageGenerationProvider,
					openRouterImageApiKey,
					openRouterImageGenerationSelectedModel,
					experiments,
					customSupportPrompts,
				},
			})

			// These have more complex logic so they aren't (yet) handled
			// by the `updateSettings` message.
			if (
				cachedState.currentApiConfigName !== "" ||
				catalogRevision === undefined ||
				providerFieldsEdited.current
			) {
				vscode.postMessage({
					type: "upsertApiConfiguration",
					text: cachedState.currentApiConfigName,
					apiConfiguration,
					...(catalogRevision === undefined ? {} : { catalogRevision }),
				})
			}
			vscode.postMessage({ type: "telemetrySetting", text: telemetrySetting })
			vscode.postMessage({ type: "debugSetting", bool: cachedState.debug })

			lastDisplayedCommandSnapshot.current = displayedCommandListStamp({
				allowedCommands,
				deniedCommands,
				workspaceCommandListsEnabled: gateAtSubmit,
				globalAllowedCommands: displayedGlobalAllowed,
				globalDeniedCommands: displayedGlobalDenied,
			})
			// The stamp moves at submit, and the settle below re-derives each edited list
			// from its own write outcome. The lists' hold does not move at submit:
			// releasing early would let the refresh after a rejected write overwrite the
			// user's edit. An unwatched save needs no answer, so it clears the hold here.
			if (!saveId) {
				commandListsTouched.current = false
				setChangeDetected(false)
			}
		}
	}

	useEffect(() => {
		if (!pendingSaveId) return

		const settle = (success: boolean) => {
			settleSave.current = undefined
			heldSaveResult.current = undefined
			setPendingSaveId(undefined)

			// The answer's flag reports the whole payload. Each list's own write result
			// comes from the refresh the host posts before its answer. Reconcile each
			// edited list: one whose write landed keeps its advanced baseline, and every
			// other edited list rolls back to the pre-submit baseline, so an unwritten
			// deletion stays a user deletion on retry. Unedited lists keep the stamp's
			// baseline.
			const save = submittedListSave.current
			submittedListSave.current = undefined
			// A reset after submit took the buffer this save owned, so its baselines
			// describe lists the dialog no longer shows.
			if (!save || save.generation !== baselineGeneration.current) {
				return
			}

			const refreshedAllowed = latestExtensionState.current.allowedCommands
			const refreshedDenied = latestExtensionState.current.deniedCommands
			const {
				allowedCommands: stampAllowed = [],
				deniedCommands: stampDenied = [],
				workspaceCommandListsEnabled: stampGate,
				globalAllowedCommands: stampGlobalAllowed,
				globalDeniedCommands: stampGlobalDenied,
			} = readDisplayedCommandListStamp(lastDisplayedCommandSnapshot.current)
			const reconcileList = (
				baselined: string[],
				sent: string[],
				refreshed: string[] | undefined,
				stamped: string[],
			) =>
				commandListsEquivalent(baselined, sent)
					? stamped
					: commandListWriteLanded(baselined, sent, refreshed)
						? sent
						: baselined
			const allowedWriteLanded = commandListWriteLanded(save.baselined[0], save.sent[0], refreshedAllowed)
			const deniedWriteLanded = commandListWriteLanded(save.baselined[1], save.sent[1], refreshedDenied)
			// Each list's write landed if the merged list agrees or the global layer does.
			// The second reading is what lets a global deletion clear the hold while a
			// workspace copy keeps the dropped entry in the merged list.
			const allowedGlobalLanded = globalLayerWriteLanded(
				save.globalBaselined[0],
				save.sent[0],
				latestExtensionState.current.globalAllowedCommands,
			)
			const deniedGlobalLanded = globalLayerWriteLanded(
				save.globalBaselined[1],
				save.sent[1],
				latestExtensionState.current.globalDeniedCommands,
			)
			const everyEditedWriteLanded =
				(allowedWriteLanded || allowedGlobalLanded) && (deniedWriteLanded || deniedGlobalLanded)
			// A restored baseline keeps the global layer it was displayed beside. The
			// posted layer is that baseline's own only when the write landed, which is
			// the same condition that keeps the advanced baseline above. An absent
			// stamp layer stays absent rather than becoming an empty one.
			const refreshedGlobalAllowed = latestExtensionState.current.globalAllowedCommands
			const refreshedGlobalDenied = latestExtensionState.current.globalDeniedCommands
			lastDisplayedCommandSnapshot.current = displayedCommandListStamp({
				allowedCommands: reconcileList(save.baselined[0], save.sent[0], refreshedAllowed, stampAllowed),
				deniedCommands: reconcileList(save.baselined[1], save.sent[1], refreshedDenied, stampDenied),
				workspaceCommandListsEnabled: stampGate,
				globalAllowedCommands: allowedWriteLanded ? refreshedGlobalAllowed : stampGlobalAllowed,
				globalDeniedCommands: deniedWriteLanded ? refreshedGlobalDenied : stampGlobalDenied,
			})

			// Clear the flag only when nothing is left unsaved. An edit made during the
			// save, or a list whose write never landed, keeps the hold so a host refresh
			// cannot replace the user's edit.
			if (!success || !everyEditedWriteLanded || userEditedDuringSave.current) {
				return
			}

			commandListsTouched.current = false

			// The hold is gone, so the lists the host posted become what the dialog shows.
			// An entry posted during the hold would otherwise stay invisible until the
			// host's next post.
			const adoptedAllowed = latestExtensionState.current.allowedCommands
			const adoptedDenied = latestExtensionState.current.deniedCommands
			const adoptedGate = latestExtensionState.current.workspaceCommandListsEnabled
			lastDisplayedCommandSnapshot.current = displayedCommandListStamp({
				allowedCommands: adoptedAllowed,
				deniedCommands: adoptedDenied,
				workspaceCommandListsEnabled: adoptedGate ?? stampGate,
				globalAllowedCommands: latestExtensionState.current.globalAllowedCommands,
				globalDeniedCommands: latestExtensionState.current.globalDeniedCommands,
			})
			setCachedState((prevCachedState) => ({
				...prevCachedState,
				allowedCommands: adoptedAllowed ?? prevCachedState.allowedCommands,
				deniedCommands: adoptedDenied ?? prevCachedState.deniedCommands,
				// An absent gate field is not evidence that the gate changed.
				...(adoptedGate === undefined ? {} : { workspaceCommandListsEnabled: adoptedGate }),
			}))
			setChangeDetected(false)
		}

		// A list the dialog changed can only be judged against a state post that has
		// replaced the pre-save lists. Without one, the settle would read the lists from
		// before the save and report a landed write as failed. A failed answer needs no
		// such judgement, so it settles at once.
		const awaitingRefreshedLists = () => {
			const save = submittedListSave.current
			if (!save) {
				return false
			}

			const changed =
				!commandListsEquivalent(save.baselined[0], save.sent[0]) ||
				!commandListsEquivalent(save.baselined[1], save.sent[1])

			return changed && commandListSnapshot(latestExtensionState.current) === dispatchedCommandSnapshot.current
		}

		const onResult = (event: MessageEvent) => {
			const message = event.data
			if (message?.type !== "settingsSaveResult" || message.requestId !== pendingSaveId) return

			const success = message.success === true
			if (!success || !awaitingRefreshedLists()) {
				settle(success)
				return
			}

			// Hold the answer for the post carrying this save's lists. The layout effect
			// that writes `latestExtensionState` applies it against the lists that post
			// carries, and leaves it held while the lists are still the pre-save ones.
			heldSaveResult.current = { success }
		}

		settleSave.current = settle
		window.addEventListener("message", onResult)
		// Bounds the wait: a held answer is applied here against the lists the ref holds,
		// so no result is left unapplied, and a save with no answer is treated as failed.
		const timer = setTimeout(() => settle(heldSaveResult.current?.success ?? false), SAVE_ANSWER_TIMEOUT_MS)
		return () => {
			clearTimeout(timer)
			window.removeEventListener("message", onResult)
			settleSave.current = undefined
		}
	}, [pendingSaveId])

	const checkUnsaveChanges = useCallback(
		(then: () => void) => {
			if (isChangeDetected) {
				confirmDialogHandler.current = then
				setDiscardDialogShow(true)
			} else {
				then()
			}
		},
		[isChangeDetected],
	)

	useImperativeHandle(ref, () => ({ checkUnsaveChanges }), [checkUnsaveChanges])

	const onConfirmDialogResult = useCallback(
		(confirm: boolean) => {
			if (confirm) {
				// Discard changes: Reset state and flag
				providerFieldsEdited.current = false
				setCachedState(extensionState) // Revert to original state
				lastDisplayedCommandSnapshot.current = displayedCommandListStamp(extensionState)
				commandListsTouched.current = false // Buffered edits are gone, so live lists are not held off
				// A save still in flight owns the buffer this discard replaced, so its
				// answer must not write a baseline taken before the discard.
				baselineGeneration.current += 1
				setChangeDetected(false) // Reset change flag
				confirmDialogHandler.current?.() // Execute the pending action (e.g., tab switch)
			}
			// If confirm is false (Cancel), do nothing, dialog closes automatically
		},
		[extensionState], // Depend on extensionState to get the latest original state
	)

	// Handle tab changes with unsaved changes check
	const handleTabChange = useCallback(
		(newTab: SectionName) => {
			if (contentRef.current) {
				scrollPositions.current[activeTab] = contentRef.current.scrollTop
			}
			setActiveTab(newTab)
		},
		[activeTab],
	)

	useLayoutEffect(() => {
		if (contentRef.current) {
			contentRef.current.scrollTop = scrollPositions.current[activeTab] ?? 0
		}
	}, [activeTab])

	// Store direct DOM element refs for each tab
	const tabRefs = useRef<Record<SectionName, HTMLButtonElement | null>>(
		Object.fromEntries(sectionNames.map((name) => [name, null])) as Record<SectionName, HTMLButtonElement | null>,
	)

	// Track whether we're in compact mode
	const [isCompactMode, setIsCompactMode] = useState(false)
	const containerRef = useRef<HTMLDivElement>(null)

	// Setup resize observer to detect when we should switch to compact mode
	useEffect(() => {
		if (!containerRef.current) return

		const observer = new ResizeObserver((entries) => {
			for (const entry of entries) {
				// If container width is less than 500px, switch to compact mode
				setIsCompactMode(entry.contentRect.width < 500)
			}
		})

		observer.observe(containerRef.current)

		return () => {
			observer?.disconnect()
		}
	}, [])

	const sections: { id: SectionName; icon: LucideIcon }[] = useMemo(
		() => [
			{ id: "providers", icon: Plug },
			{ id: "modes", icon: UsersRound },
			{ id: "skills", icon: GraduationCap },
			{ id: "slashCommands", icon: SquareSlash },
			{ id: "rules", icon: ScrollText },
			{ id: "autoApprove", icon: CheckCheck },
			{ id: "mcp", icon: Server },
			{ id: "checkpoints", icon: GitCommitVertical },
			{ id: "notifications", icon: Bell },
			{ id: "contextManagement", icon: Database },
			{ id: "terminal", icon: SquareTerminal },
			{ id: "prompts", icon: MessageSquare },
			{ id: "worktrees", icon: GitBranch },
			{ id: "ui", icon: Glasses },
			{ id: "experimental", icon: FlaskConical },
			{ id: "language", icon: Globe },
			{ id: "about", icon: Info },
		],
		[], // No dependencies needed now
	)

	// Update target section logic to set active tab
	useEffect(() => {
		if (targetSection && sectionNames.includes(targetSection as SectionName)) {
			setActiveTab(targetSection as SectionName)
		}
	}, [targetSection])

	// Function to scroll the active tab into view for vertical layout
	const scrollToActiveTab = useCallback(() => {
		const activeTabElement = tabRefs.current[activeTab]

		if (activeTabElement) {
			activeTabElement.scrollIntoView({
				behavior: "auto",
				block: "nearest",
			})
		}
	}, [activeTab])

	// Effect to scroll when the active tab changes
	useEffect(() => {
		scrollToActiveTab()
	}, [activeTab, scrollToActiveTab])

	// Effect to scroll when the webview becomes visible
	useLayoutEffect(() => {
		const handleMessage = (event: MessageEvent) => {
			const message = event.data
			if (message.type === "action" && message.action === "didBecomeVisible") {
				scrollToActiveTab()
			}
		}

		window.addEventListener("message", handleMessage)

		return () => {
			window.removeEventListener("message", handleMessage)
		}
	}, [scrollToActiveTab])

	// Search index registry - settings register themselves on mount
	const getSectionLabel = useCallback((section: SectionName) => t(`settings:sections.${section}`), [t])
	const { contextValue: searchContextValue, index: searchIndex } = useSearchIndexRegistry(getSectionLabel)

	// Track which tabs have been indexed (visited at least once)
	const [indexingTabIndex, setIndexingTabIndex] = useState(0)
	const initialTab = useRef<SectionName>(activeTab)
	const isIndexing = indexingTabIndex < sectionNames.length
	const isIndexingComplete = !isIndexing
	const tabTitlesRegistered = useRef(false)

	// Index all tabs by cycling through them on mount
	useLayoutEffect(() => {
		if (indexingTabIndex >= sectionNames.length) {
			// All tabs indexed, now register tab titles as searchable items
			if (!tabTitlesRegistered.current && searchContextValue) {
				sections.forEach(({ id }) => {
					const tabTitle = t(`settings:sections.${id}`)
					// Register each tab title as a searchable item
					// Using a special naming convention for tab titles: "tab-{sectionName}"
					searchContextValue.registerSetting({
						settingId: `tab-${id}`,
						section: id,
						label: tabTitle,
					})
				})
				tabTitlesRegistered.current = true
				// Return to initial tab
				setActiveTab(initialTab.current)
			}
			return
		}

		// Move to the next tab on next render
		setIndexingTabIndex((prev) => prev + 1)
	}, [indexingTabIndex, searchContextValue, sections, t])

	// Determine which tab content to render (for indexing or active display)
	const renderTab = isIndexing ? sectionNames[indexingTabIndex] : activeTab

	const revealSetting = useCallback((settingId: string, behavior?: ScrollBehavior) => {
		const settings = contentRef.current?.querySelectorAll<HTMLElement>("[data-setting-id]")
		const setting = Array.from(settings ?? []).find(({ dataset }) => dataset.settingId === settingId)
		setting?.scrollIntoView({ block: "center", behavior })
		return setting
	}, [])

	const handledTargetSettingId = useRef<string | undefined>(undefined)
	// The destination is ready after the initial search indexing visits each tab.
	useEffect(() => {
		if (!targetSettingId) {
			handledTargetSettingId.current = undefined
			return
		}
		if (isIndexing || activeTab !== targetSection || handledTargetSettingId.current === targetSettingId) {
			return
		}
		const frame = requestAnimationFrame(() => {
			const setting = revealSetting(targetSettingId)
			if (setting) {
				handledTargetSettingId.current = targetSettingId
				setting.focus({ preventScroll: true })
			}
		})
		return () => cancelAnimationFrame(frame)
	}, [isIndexing, activeTab, targetSection, targetSettingId, revealSetting])

	// Handle search navigation - switch to the correct tab and scroll to the element.
	const handleSearchNavigate = useCallback(
		(section: SectionName, settingId: string) => {
			handleTabChange(section)

			// Wait for the tab to render before revealing and highlighting the result.
			requestAnimationFrame(() => {
				setTimeout(() => {
					const setting = revealSetting(settingId, "smooth")
					if (setting) {
						setting.classList.add("settings-highlight")
						setTimeout(() => setting.classList.remove("settings-highlight"), 1500)
					}
				}, 100)
			})
		},
		[handleTabChange, revealSetting],
	)

	return (
		<Tab>
			<TabHeader className="flex justify-between items-center gap-2">
				<div className="flex items-center gap-2 grow">
					<StandardTooltip content={t("settings:header.doneButtonTooltip")}>
						<Button variant="ghost" className="px-1.5 -ml-2" onClick={() => checkUnsaveChanges(onDone)}>
							<ArrowLeft />
							<span className="sr-only">{t("settings:common.done")}</span>
						</Button>
					</StandardTooltip>
					<h3 className="text-vscode-foreground m-0 flex-shrink-0">{t("settings:header.title")}</h3>
				</div>
				<div className="flex items-center gap-2 shrink-0">
					{isIndexingComplete && (
						<SettingsSearch index={searchIndex} onNavigate={handleSearchNavigate} sections={sections} />
					)}
					<StandardTooltip
						content={
							!isSettingValid
								? errorMessage
								: isChangeDetected
									? t("settings:header.saveButtonTooltip")
									: t("settings:header.nothingChangedTooltip")
						}>
						<Button
							variant={isSettingValid ? "primary" : "secondary"}
							className={!isSettingValid ? "!border-vscode-errorForeground" : ""}
							onClick={handleSubmit}
							disabled={!isChangeDetected || !isSettingValid || !!pendingSaveId}
							data-testid="save-button">
							{t("settings:common.save")}
						</Button>
					</StandardTooltip>
				</div>
			</TabHeader>

			{/* Vertical tabs layout */}
			<div ref={containerRef} className={cn(settingsTabsContainer, isCompactMode && "narrow")}>
				{/* Tab sidebar */}
				<TabList
					value={activeTab}
					onValueChange={(value) => handleTabChange(value as SectionName)}
					className={cn(settingsTabList)}
					data-compact={isCompactMode}
					data-testid="settings-tab-list">
					{sections.map(({ id, icon: Icon }) => {
						const isSelected = id === activeTab
						const onSelect = () => handleTabChange(id)

						// Base TabTrigger component definition
						// We pass isSelected manually for styling, but onSelect is handled conditionally
						const triggerComponent = (
							<TabTrigger
								ref={(element) => (tabRefs.current[id] = element)}
								value={id}
								isSelected={isSelected} // Pass manually for styling state
								className={cn(
									isSelected // Use manual isSelected for styling
										? `${settingsTabTrigger} ${settingsTabTriggerActive}`
										: settingsTabTrigger,
									"cursor-pointer focus:ring-0", // Remove the focus ring styling
								)}
								data-testid={`tab-${id}`}
								data-compact={isCompactMode}>
								<div className={cn("flex items-center gap-2", isCompactMode && "justify-center")}>
									<Icon className="w-4 h-4" />
									<span className="tab-label">{t(`settings:sections.${id}`)}</span>
								</div>
							</TabTrigger>
						)

						if (isCompactMode) {
							// Wrap in Tooltip and manually add onClick to the trigger
							return (
								<TooltipProvider key={id} delayDuration={300}>
									<Tooltip>
										<TooltipTrigger asChild onClick={onSelect}>
											{/* Clone to avoid ref issues if triggerComponent itself had a key */}
											{React.cloneElement(triggerComponent)}
										</TooltipTrigger>
										<TooltipContent side="right" className="text-base">
											<p className="m-0">{t(`settings:sections.${id}`)}</p>
										</TooltipContent>
									</Tooltip>
								</TooltipProvider>
							)
						} else {
							// Render trigger directly; TabList will inject onSelect via cloning
							// Ensure the element passed to TabList has the key
							return React.cloneElement(triggerComponent, { key: id })
						}
					})}
				</TabList>

				{/* Content area - renders only the active tab (or indexing tab during initial indexing) */}
				<TabContent
					ref={contentRef}
					className={cn("p-0 flex-1 overflow-auto", isIndexing && "opacity-0")}
					data-testid="settings-content">
					<SearchIndexProvider value={searchContextValue}>
						{/* Providers Section */}
						{renderTab === "providers" && (
							<div>
								<SectionHeader>{t("settings:sections.providers")}</SectionHeader>

								<Section>
									<ApiConfigManager
										currentApiConfigName={currentApiConfigName}
										listApiConfigMeta={listApiConfigMeta}
										onSelectConfig={(configName: string) =>
											checkUnsaveChanges(() =>
												vscode.postMessage({ type: "loadApiConfiguration", text: configName }),
											)
										}
										onDeleteConfig={(configName: string) =>
											vscode.postMessage({
												type: "deleteApiConfiguration",
												text: configName,
												values: {
													profileId: listApiConfigMeta?.find(
														({ name }) => name === configName,
													)?.id,
												},
											})
										}
										onRenameConfig={(oldName: string, newName: string) => {
											pendingProfileRename.current = {
												name: newName,
												baseline: extensionState.apiConfiguration,
											}
											vscode.postMessage({
												type: "renameApiConfiguration",
												values: {
													oldName,
													newName,
													profileId: listApiConfigMeta?.find(({ name }) => name === oldName)
														?.id,
												},
												apiConfiguration,
											})
										}}
										onUpsertConfig={(configName: string) =>
											vscode.postMessage({
												type: "upsertApiConfiguration",
												text: configName,
												apiConfiguration,
												...(catalogRevision === undefined ? {} : { catalogRevision }),
											})
										}
									/>
									<ApiOptions
										key={cachedState.currentApiConfigName}
										uriScheme={uriScheme}
										apiConfiguration={apiConfiguration}
										setApiConfigurationField={setApiConfigurationField}
										errorMessage={errorMessage}
										setErrorMessage={setErrorMessage}
									/>
								</Section>
							</div>
						)}

						{/* Auto-Approve Section */}
						{renderTab === "autoApprove" && (
							<AutoApproveSettings
								alwaysAllowReadOnly={alwaysAllowReadOnly}
								alwaysAllowReadOnlyOutsideWorkspace={alwaysAllowReadOnlyOutsideWorkspace}
								allowedReadFiles={allowedReadFiles}
								alwaysAllowWrite={alwaysAllowWrite}
								alwaysAllowWriteOutsideWorkspace={alwaysAllowWriteOutsideWorkspace}
								alwaysAllowWriteProtected={alwaysAllowWriteProtected}
								allowedWriteFiles={allowedWriteFiles}
								alwaysAllowMcp={alwaysAllowMcp}
								alwaysAllowModeSwitch={alwaysAllowModeSwitch}
								alwaysAllowSubtasks={alwaysAllowSubtasks}
								alwaysAllowCrossModeSubtasks={alwaysAllowCrossModeSubtasks}
								alwaysAllowExecute={alwaysAllowExecute}
								destructiveCommandGuardEnabled={destructiveCommandGuardEnabled}
								alwaysDenyUnapprovedCommands={alwaysDenyUnapprovedCommands}
								alwaysAllowFollowupQuestions={alwaysAllowFollowupQuestions}
								followupAutoApproveTimeoutMs={followupAutoApproveTimeoutMs}
								allowedCommands={allowedCommands}
								allowedMaxRequests={allowedMaxRequests ?? undefined}
								allowedMaxCost={allowedMaxCost ?? undefined}
								deniedCommands={deniedCommands}
								setCachedStateField={setCachedStateField}
							/>
						)}

						{/* Slash Commands Section */}
						{renderTab === "slashCommands" && <SlashCommandsSettings />}

						{/* Skills Section */}
						{renderTab === "skills" && <SkillsSettings />}

						{/* Rules Section */}
						{renderTab === "rules" && <RulesSettings />}

						{/* Checkpoints Section */}
						{renderTab === "checkpoints" && (
							<CheckpointSettings
								enableCheckpoints={enableCheckpoints}
								checkpointTimeout={checkpointTimeout}
								setCachedStateField={setCachedStateField}
							/>
						)}

						{/* Notifications Section */}
						{renderTab === "notifications" && (
							<NotificationSettings
								ttsEnabled={ttsEnabled}
								ttsSpeed={ttsSpeed}
								soundEnabled={soundEnabled}
								soundVolume={soundVolume}
								setCachedStateField={setCachedStateField}
							/>
						)}

						{/* Context Management Section */}
						{renderTab === "contextManagement" && (
							<ContextManagementSettings
								autoCondenseContext={autoCondenseContext}
								autoCondenseContextPercent={autoCondenseContextPercent}
								listApiConfigMeta={listApiConfigMeta ?? []}
								maxOpenTabsContext={maxOpenTabsContext}
								maxWorkspaceFiles={maxWorkspaceFiles ?? 200}
								showRooIgnoredFiles={showRooIgnoredFiles}
								enableSubfolderRules={enableSubfolderRules}
								maxImageFileSize={maxImageFileSize}
								maxTotalImageSize={maxTotalImageSize}
								profileThresholds={profileThresholds}
								includeDiagnosticMessages={includeDiagnosticMessages}
								maxDiagnosticMessages={maxDiagnosticMessages}
								writeDelayMs={writeDelayMs}
								diffFuzzyThreshold={diffFuzzyThreshold}
								includeCurrentTime={includeCurrentTime}
								includeCurrentCost={includeCurrentCost}
								maxGitStatusFiles={maxGitStatusFiles}
								customSupportPrompts={customSupportPrompts || {}}
								setCustomSupportPrompts={setCustomSupportPromptsField}
								setCachedStateField={setCachedStateField}
							/>
						)}

						{/* Terminal Section */}
						{renderTab === "terminal" && (
							<TerminalSettings
								terminalOutputPreviewSize={terminalOutputPreviewSize}
								terminalShellIntegrationTimeout={terminalShellIntegrationTimeout}
								terminalShellIntegrationDisabled={terminalShellIntegrationDisabled}
								collapseCommandOutputByDefault={collapseCommandOutputByDefault}
								terminalCommandDelay={terminalCommandDelay}
								terminalPowershellCounter={terminalPowershellCounter}
								terminalZshClearEolMark={terminalZshClearEolMark}
								terminalZshOhMy={terminalZshOhMy}
								terminalZshP10k={terminalZshP10k}
								terminalZdotdir={terminalZdotdir}
								terminalProfile={terminalProfile}
								execaShellPath={execaShellPath}
								onTerminalProfilePickerOpened={() => setChangeDetected(true)}
								setCachedStateField={setCachedStateField}
							/>
						)}

						{/* Modes Section */}
						{renderTab === "modes" && <ModesView />}

						{/* MCP Section */}
						{renderTab === "mcp" && (
							<McpView
								mcpEnabled={mcpEnabled}
								setMcpEnabled={(value) => setCachedStateField("mcpEnabled", value)}
								dynamicLoadValues={cachedState}
								setDynamicLoadValue={setCachedStateField}
							/>
						)}

						{/* Worktrees Section */}
						{renderTab === "worktrees" && <WorktreesView />}

						{/* Prompts Section */}
						{renderTab === "prompts" && (
							<PromptsSettings
								customSupportPrompts={customSupportPrompts || {}}
								setCustomSupportPrompts={setCustomSupportPromptsField}
								includeTaskHistoryInEnhance={includeTaskHistoryInEnhance}
								setIncludeTaskHistoryInEnhance={(value) =>
									setCachedStateField("includeTaskHistoryInEnhance", value)
								}
								taskTitleGenerationEnabled={
									taskTitleGenerationEnabled ?? DEFAULT_TASK_TITLE_GENERATION_ENABLED
								}
								setTaskTitleGenerationEnabled={(value) =>
									setCachedStateField("taskTitleGenerationEnabled", value)
								}
								taskTitleApiConfigId={taskTitleApiConfigId}
								setTaskTitleApiConfigId={(value) => setCachedStateField("taskTitleApiConfigId", value)}
							/>
						)}

						{/* UI Section */}
						{renderTab === "ui" && (
							<UISettings
								reasoningBlockCollapsed={reasoningBlockCollapsed ?? true}
								enterBehavior={enterBehavior ?? "send"}
								chatFontSize={chatFontSize ?? undefined}
								autoCloseZooOpenedFiles={autoCloseZooOpenedFiles}
								autoCloseZooOpenedFilesAfterUserEdited={autoCloseZooOpenedFilesAfterUserEdited}
								autoCloseZooOpenedNewFiles={autoCloseZooOpenedNewFiles}
								setCachedStateField={setCachedStateField}
							/>
						)}

						{/* Experimental Section */}
						{renderTab === "experimental" && (
							<ExperimentalSettings
								setExperimentEnabled={setExperimentEnabled}
								experiments={experiments}
								apiConfiguration={apiConfiguration}
								setApiConfigurationField={setApiConfigurationField}
								imageGenerationProvider={imageGenerationProvider}
								openRouterImageApiKey={openRouterImageApiKey as string | undefined}
								openRouterImageGenerationSelectedModel={
									openRouterImageGenerationSelectedModel as string | undefined
								}
								setImageGenerationProvider={setImageGenerationProvider}
								setOpenRouterImageApiKey={setOpenRouterImageApiKey}
								setImageGenerationSelectedModel={setImageGenerationSelectedModel}
							/>
						)}

						{/* Language Section */}
						{renderTab === "language" && (
							<LanguageSettings
								language={language || "en"}
								timeFormat={timeFormat}
								dateFormat={dateFormat}
								showRelativeTimes={showRelativeTimes}
								setCachedStateField={setCachedStateField}
							/>
						)}

						{/* About Section */}
						{renderTab === "about" && (
							<About
								telemetrySetting={telemetrySetting}
								setTelemetrySetting={setTelemetrySetting}
								debug={cachedState.debug}
								setDebug={setDebug}
							/>
						)}
					</SearchIndexProvider>
				</TabContent>
			</div>

			<AlertDialog open={isDiscardDialogShow} onOpenChange={setDiscardDialogShow}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							<TriangleAlert className="w-5 h-5 text-yellow-500" />
							{t("settings:unsavedChangesDialog.title")}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{t("settings:unsavedChangesDialog.description")}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel onClick={() => onConfirmDialogResult(false)}>
							{t("settings:unsavedChangesDialog.cancelButton")}
						</AlertDialogCancel>
						<AlertDialogAction onClick={() => onConfirmDialogResult(true)}>
							{t("settings:unsavedChangesDialog.discardButton")}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Tab>
	)
})

export default SettingsView
