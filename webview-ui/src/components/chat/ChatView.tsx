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
import { useDeepCompareEffect, useEvent } from "react-use"
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso"
import removeMd from "remove-markdown"
import useSound from "use-sound"
import { LRUCache } from "lru-cache"

import { useDebounceEffect } from "@src/utils/useDebounceEffect"
import { appendImages } from "@src/utils/imageUtils"
import { getCostBreakdownIfNeeded } from "@src/utils/costFormatting"
import { batchNearby } from "@src/utils/batchNearby"
import { isBoundary, isIgnorableBetweenTargets } from "@src/utils/chatBatchingPredicates"

import type {
	ClineAsk,
	ClineSayTool,
	ClineMessage,
	ExtensionMessage,
	AudioType,
	SuggestionItem,
	MentionSegment,
	ClineAskResponse,
} from "@roo-code/types"
import { getCompletionCheckpoint, getSuggestionMode, hasUsableAnswer, isRetiredProvider } from "@roo-code/types"

import { findLast } from "@roo/array"
import {
	applyEdit,
	generatedSegments,
	joinSegments,
	normalizeSegments,
	trimSegments,
	userSegments,
} from "@roo/mentionSegments"
import { combineApiRequests } from "@roo/combineApiRequests"
import { combineCommandSequences } from "@roo/combineCommandSequences"
import { getApiMetrics } from "@roo/getApiMetrics"
import { getAllModes } from "@roo/modes"
import { ProfileValidator } from "@roo/ProfileValidator"
import { getLatestTodo } from "@roo/todo"

import { vscode } from "@src/utils/vscode"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { useExtensionState } from "@src/context/ExtensionStateContext"
import { useSelectedModel } from "@src/components/ui/hooks/useSelectedModel"
import RooHero from "@src/components/welcome/RooHero"
import RooTips from "@src/components/welcome/RooTips"
import { StandardTooltip, Button } from "@src/components/ui"

import TelemetryBanner from "../common/TelemetryBanner"
import VersionIndicator from "../common/VersionIndicator"
import HistoryPreview from "../history/HistoryPreview"
import Announcement from "./Announcement"
import ChatRow from "./ChatRow"
import WarningRow from "./WarningRow"
import { ChatTextArea } from "./ChatTextArea"
import TaskHeader from "./TaskHeader"
import ProfileViolationWarning from "./ProfileViolationWarning"
import { CheckpointWarning } from "./CheckpointWarning"
import { DynamicToolsStatus } from "./DynamicToolsStatus"
import { QueuedMessages } from "./QueuedMessages"
import { WorktreeSelector } from "./WorktreeSelector"
import FileChangesPanel from "./FileChangesPanel"
import { useScrollLifecycle } from "@src/hooks/useScrollLifecycle"
import { isMessageForCurrentTask, useManualCondenseWait } from "./hooks/useManualCondenseWait"

export interface ChatViewProps {
	isHidden: boolean
	showAnnouncement: boolean
	hideAnnouncement: () => void
}

export interface ChatViewRef {
	acceptInput: () => void
}

import { MAX_IMAGES_PER_MESSAGE } from "./constants"
const CHAT_DEFAULT_ITEM_HEIGHT = 180
const CHAT_VIEWPORT_BUFFER = {
	top: 600,
	bottom: 800,
} as const

const isMac = navigator.platform.toUpperCase().indexOf("MAC") >= 0

// A command ask that still waits for a Run or Deny answer (#998). A partial
// ask, a host-stamped ask, and the ts that the user answered locally do not
// count. A say never carries an ask, but a legacy record can. Only type
// "ask" counts.
const isPendingCommandAsk = (message: ClineMessage, answeredTs: number | null): boolean =>
	message.type === "ask" &&
	message.ask === "command" &&
	message.isAnswered !== true &&
	message.partial !== true &&
	message.ts !== answeredTs

// The newest ask row of one kind that still waits (#998). A partial row, a
// host-stamped row, and the ts the user answered locally do not count.
const findPendingAskRow = (
	messages: ClineMessage[],
	ask: ClineAsk,
	answeredTs: number | null,
): ClineMessage | undefined =>
	messages.findLast(
		(message: ClineMessage) =>
			message.type === "ask" &&
			message.ask === ask &&
			message.isAnswered !== true &&
			message.partial !== true &&
			message.ts !== answeredTs,
	)

// The pending command ask the webview may answer (#998): the newest ask or
// api_req_started row, when that row is a live command ask. The shared lookup
// serves the presentation scan and the send and Deny routes alike, so an
// older cancelled ask never matches past a newer partial ask or a streaming
// api_req_started row.
const findPendingCommandAsk = (messages: ClineMessage[], answeredTs: number | null): ClineMessage | undefined => {
	const newestRow = messages.findLast(
		(message: ClineMessage) => message.type === "ask" || message.say === "api_req_started",
	)
	return newestRow !== undefined && isPendingCommandAsk(newestRow, answeredTs) ? newestRow : undefined
}

const ChatViewComponent: React.ForwardRefRenderFunction<ChatViewRef, ChatViewProps> = (
	{ isHidden, showAnnouncement, hideAnnouncement },
	ref,
) => {
	const [audioBaseUri] = useState(() => {
		return (window as unknown as { AUDIO_BASE_URI?: string }).AUDIO_BASE_URI || ""
	})

	const { t } = useAppTranslation()
	const modeShortcutText = `${isMac ? "⌘" : "Ctrl"} + . ${t("chat:forNextMode")}, ${isMac ? "⌘" : "Ctrl"} + Shift + . ${t("chat:forPreviousMode")}`

	const {
		clineMessages: messages,
		currentTaskId,
		currentTaskItem,
		currentTaskTodos,
		taskHistory,
		apiConfiguration,
		organizationAllowList,
		mode,
		setMode,
		alwaysAllowModeSwitch,
		customModes,
		soundEnabled,
		soundVolume,
		messageQueue = [],
		showWorktreesInHomeScreen,
		telemetrySetting,
	} = useExtensionState()

	// Show a WarningRow when the user sends a message with a retired provider.
	const [showRetiredProviderWarning, setShowRetiredProviderWarning] = useState(false)

	// When the provider changes, clear the retired-provider warning.
	const providerName = apiConfiguration.apiProvider
	useEffect(() => {
		setShowRetiredProviderWarning(false)
	}, [providerName])

	const messagesRef = useRef(messages)
	const currentTaskIdRef = useRef(currentTaskId)

	useLayoutEffect(() => {
		currentTaskIdRef.current = currentTaskId
	}, [currentTaskId])

	// Mirror the committed render into the refs inside the layout phase: a
	// click that lands between the DOM commit and the passive-effect flush
	// must read the ask and message state of the render it clicked (#998
	// review, human round 1 — a stale ref here sent the response without
	// its named row).
	useLayoutEffect(() => {
		messagesRef.current = messages
	}, [messages])

	// Leaving this less safe version here since if the first message is not a
	// task, then the extension is in a bad state and needs to be debugged (see
	// Cline.abort).
	const task = useMemo(() => messages.at(0), [messages])

	const latestTodos = useMemo(() => {
		// First check if we have initial todos from the state (for new subtasks)
		if (currentTaskTodos && currentTaskTodos.length > 0) {
			// Check if there are any todo updates in messages
			const messageBasedTodos = getLatestTodo(messages)
			// If there are message-based todos, they take precedence (user has updated them)
			if (messageBasedTodos && messageBasedTodos.length > 0) {
				return messageBasedTodos
			}
			// Otherwise use the initial todos from state
			return currentTaskTodos
		}
		// Fall back to extracting from messages
		return getLatestTodo(messages)
	}, [messages, currentTaskTodos])

	const modifiedMessages = useMemo(() => combineApiRequests(combineCommandSequences(messages.slice(1))), [messages])
	const completionCheckpoint = useMemo(() => getCompletionCheckpoint(messages), [messages])
	const completionResultTs = useMemo(() => {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i]

			if (message?.type === "say" && message.say === "completion_result") {
				return message.ts
			}

			// Zero-text ask completion rows are hidden by visibleMessages below, so attach
			// actions to the latest renderable completion row while the extension host
			// still derives the checkpoint target from authoritative task state.
			if (message?.type === "ask" && message.ask === "completion_result" && (message.text ?? "") !== "") {
				return message.ts
			}
		}

		return undefined
	}, [messages])

	// Has to be after api_req_finished are all reduced into api_req_started messages.
	const apiMetrics = useMemo(() => getApiMetrics(modifiedMessages), [modifiedMessages])

	const [inputValue, setInputValue] = useState("")
	const inputValueRef = useRef(inputValue)
	const textAreaRef = useRef<HTMLTextAreaElement>(null)
	const [baseSendingDisabled, setSendingDisabled] = useState(false)
	// The manual-condense wait is kept apart so ending it never lifts another operation's restriction.
	const {
		waitingTaskId: manualCondenseTaskId,
		startWait: startManualCondenseWait,
		finishWait: finishManualCondenseWait,
	} = useManualCondenseWait(currentTaskId)
	const sendingDisabled = baseSendingDisabled || manualCondenseTaskId !== undefined
	const [selectedImages, setSelectedImages] = useState<string[]>([])

	// We need to hold on to the ask because useEffect > lastMessage will always
	// let us know when an ask comes in and handle it, but by the time
	// handleMessage is called, the last message might not be the ask anymore
	// (it could be a say that followed).
	const [clineAsk, setClineAsk] = useState<ClineAsk | undefined>(undefined)
	const [enableButtons, setEnableButtons] = useState<boolean>(false)
	// Translation keys rather than labels, so an open prompt follows a UI language change.
	const [primaryButtonKey, setPrimaryButtonKey] = useState<string | undefined>(undefined)
	const [secondaryButtonKey, setSecondaryButtonKey] = useState<string | undefined>(undefined)
	// The Run/Deny presentation for a pending command ask, shared by the ask
	// branch, the masked reconciliation, and the messages scan (#998).
	const presentCommandControls = useCallback(() => {
		setSendingDisabled(false)
		setClineAsk("command")
		setEnableButtons(true)
		setPrimaryButtonKey("chat:runCommand.title")
		setSecondaryButtonKey("chat:reject.title")
	}, [])
	// Resets the approval button UI to its hidden/disabled state. Shared by the
	// manual click handlers, by the backend-driven clearApprovalButtons
	// message, and by the reconcile effects, so auto-approved/denied asks hide
	// the buttons through the same pathway a manual click uses.
	const clearApprovalButtons = useCallback(() => {
		setSendingDisabled(true)
		setClineAsk(undefined)
		setEnableButtons(false)
		setPrimaryButtonKey(undefined)
		setSecondaryButtonKey(undefined)
	}, [])
	// The ts of the ask row the user is answering, sent with the response so
	// the host can reject an answer aimed at a row that no longer waits
	// (#998 review, human round 1). Commands use the newest-row lookup; every
	// other kind uses its newest live row.
	const pendingAskResponseTs = useCallback(
		(ask: ClineAsk): number | undefined =>
			ask === "command"
				? findPendingCommandAsk(messagesRef.current, answeredCommandAskTsRef.current)?.ts
				: findPendingAskRow(messagesRef.current, ask, answeredCommandAskTsRef.current)?.ts,
		[],
	)
	const primaryButtonText = primaryButtonKey ? t(primaryButtonKey) : undefined
	const secondaryButtonText = secondaryButtonKey ? t(secondaryButtonKey) : undefined
	const [_didClickCancel, setDidClickCancel] = useState(false)
	const virtuosoRef = useRef<VirtuosoHandle>(null)
	const [expandedRows, setExpandedRows] = useState<Record<number, boolean>>({})
	const prevExpandedRowsRef = useRef<Record<number, boolean>>()
	const scrollContainerRef = useRef<HTMLDivElement>(null)
	const lastTtsRef = useRef<string>("")
	const [wasStreaming, setWasStreaming] = useState<boolean>(false)
	const [checkpointWarning, setCheckpointWarning] = useState<
		{ type: "WAIT_TIMEOUT" | "INIT_TIMEOUT"; timeout: number } | undefined
	>(undefined)
	const [isCondensing, setIsCondensing] = useState<boolean>(false)
	const [showAnnouncementModal, setShowAnnouncementModal] = useState(false)
	const everVisibleMessagesTsRef = useRef<LRUCache<number, boolean>>(
		new LRUCache({
			max: 100,
			ttl: 1000 * 60 * 5,
		}),
	)
	const autoApproveTimeoutRef = useRef<NodeJS.Timeout | null>(null)
	const userRespondedRef = useRef<boolean>(false)
	// ts of the command ask the user answered locally (#998). A say can arrive
	// before the host stamps isAnswered on the ask, so the webview remembers it.
	const answeredCommandAskTsRef = useRef<number | null>(null)
	// Origin of each part of the chat box value. Null means all of it is user text.
	const segmentsRef = useRef<MentionSegment[] | null>(null)
	// Trimmed chat box segments for the text. A value that does not match the text is all generated.
	const segmentsFor = useCallback((text: string) => {
		const trimmed = segmentsRef.current ? trimSegments(segmentsRef.current) : userSegments(text)
		return joinSegments(trimmed) === text ? trimmed : generatedSegments(text)
	}, [])
	const [currentFollowUpTs, setCurrentFollowUpTs] = useState<number | null>(null)
	const [aggregatedCostsMap, setAggregatedCostsMap] = useState<
		Map<
			string,
			{
				totalCost: number
				ownCost: number
				childrenCost: number
			}
		>
	>(new Map())

	const clineAskRef = useRef(clineAsk)
	useLayoutEffect(() => {
		clineAskRef.current = clineAsk
	}, [clineAsk])

	// Keep inputValueRef in sync with inputValue state
	useEffect(() => {
		inputValueRef.current = inputValue
	}, [inputValue])

	// Compute whether auto-approval is paused (user is typing in a followup)
	const isFollowUpAutoApprovalPaused = useMemo(() => {
		return !!(inputValue && inputValue.trim().length > 0 && clineAsk === "followup")
	}, [inputValue, clineAsk])

	// Cancel auto-approval timeout when user starts typing
	useEffect(() => {
		// Only send cancel if there's actual input (user is typing)
		// and we have a pending follow-up question
		if (isFollowUpAutoApprovalPaused) {
			vscode.postMessage({ type: "cancelAutoApproval" })
		}
	}, [isFollowUpAutoApprovalPaused])

	const isProfileDisabled = useMemo(
		() => !!apiConfiguration && !ProfileValidator.isProfileAllowed(apiConfiguration, organizationAllowList),
		[apiConfiguration, organizationAllowList],
	)

	// UI layout depends on the last 2 messages (since it relies on the content
	// of these messages, we are deep comparing) i.e. the button state after
	// hitting button sets enableButtons to false,  and this effect otherwise
	// would have to true again even if messages didn't change.
	const lastMessage = useMemo(() => messages.at(-1), [messages])
	const secondLastMessage = useMemo(() => messages.at(-2), [messages])

	const volume = typeof soundVolume === "number" ? soundVolume : 0.5
	const [playNotification] = useSound(`${audioBaseUri}/notification.wav`, { volume, soundEnabled, interrupt: true })
	const [playCelebration] = useSound(`${audioBaseUri}/celebration.wav`, { volume, soundEnabled, interrupt: true })
	const [playProgressLoop] = useSound(`${audioBaseUri}/progress_loop.wav`, { volume, soundEnabled, interrupt: true })

	const lastPlayedRef = useRef<Record<string, number>>({})

	const playSound = useCallback(
		(audioType: AudioType) => {
			if (!soundEnabled) {
				return
			}

			const now = Date.now()
			const lastPlayed = lastPlayedRef.current[audioType] ?? 0
			if (now - lastPlayed < 100) {
				return
			} // debounce: skip if played within 100ms
			lastPlayedRef.current[audioType] = now

			switch (audioType) {
				case "notification":
					playNotification()
					break
				case "celebration":
					playCelebration()
					break
				case "progress_loop":
					playProgressLoop()
					break
				default:
					console.warn(`Unknown audio type: ${audioType}`)
			}
		},
		[soundEnabled, playNotification, playCelebration, playProgressLoop],
	)

	function playTts(text: string) {
		vscode.postMessage({ type: "playTts", text })
	}

	useDeepCompareEffect(() => {
		// if last message is an ask, show user ask UI
		// if user finished a task, then start a new task with a new conversation history since in this moment that the extension is waiting for user response, the user could close the extension and the conversation history would be lost.
		// basically as long as a task is active, the conversation history will be persisted
		if (lastMessage) {
			switch (lastMessage.type) {
				case "ask":
					// Skip button setup when the ask was already resolved by the backend
					// before the state snapshot reached the webview. isAnswered:true is
					// stamped on the message atomically with addToClineMessages, so the
					// webview never needs to show -- and then clear -- approval buttons.
					if (lastMessage.isAnswered) {
						break
					}
					// Reset user response flag when a new ask arrives to allow auto-approval
					userRespondedRef.current = false
					const isPartial = lastMessage.partial === true
					switch (lastMessage.ask) {
						case "api_req_failed":
							playSound("progress_loop")
							setSendingDisabled(true)
							setClineAsk("api_req_failed")
							setEnableButtons(true)
							setPrimaryButtonKey("chat:retry.title")
							setSecondaryButtonKey("chat:startNewTask.title")
							break
						case "mistake_limit_reached":
							playSound("progress_loop")
							setSendingDisabled(false)
							setClineAsk("mistake_limit_reached")
							setEnableButtons(true)
							setPrimaryButtonKey("chat:proceedAnyways.title")
							setSecondaryButtonKey("chat:startNewTask.title")
							break
						case "followup":
							setSendingDisabled(isPartial)
							setClineAsk("followup")
							// setting enable buttons to `false` would trigger a focus grab when
							// the text area is enabled which is undesirable.
							// We have no buttons for this tool, so no problem having them "enabled"
							// to workaround this issue.  See #1358.
							setEnableButtons(true)
							setPrimaryButtonKey(undefined)
							setSecondaryButtonKey(undefined)
							break
						case "tool":
							setSendingDisabled(isPartial)
							setClineAsk("tool")
							setEnableButtons(!isPartial)
							const tool = JSON.parse(lastMessage.text || "{}") as ClineSayTool
							switch (tool.tool) {
								case "editedExistingFile":
								case "appliedDiff":
								case "newFileCreated":
									if (tool.batchDiffs && Array.isArray(tool.batchDiffs)) {
										setPrimaryButtonKey("chat:edit-batch.approve.title")
										setSecondaryButtonKey("chat:edit-batch.deny.title")
									} else {
										setPrimaryButtonKey("chat:save.title")
										setSecondaryButtonKey("chat:reject.title")
									}
									break
								case "generateImage":
									setPrimaryButtonKey("chat:save.title")
									setSecondaryButtonKey("chat:reject.title")
									break
								case "finishTask":
									setPrimaryButtonKey("chat:completeSubtaskAndReturn")
									setSecondaryButtonKey(undefined)
									break
								case "readFile":
									if (tool.batchFiles && Array.isArray(tool.batchFiles)) {
										setPrimaryButtonKey("chat:read-batch.approve.title")
										setSecondaryButtonKey("chat:read-batch.deny.title")
									} else {
										setPrimaryButtonKey("chat:approve.title")
										setSecondaryButtonKey("chat:reject.title")
									}
									break
								case "listFilesTopLevel":
								case "listFilesRecursive":
									if (tool.batchDirs && Array.isArray(tool.batchDirs)) {
										setPrimaryButtonKey("chat:list-batch.approve.title")
										setSecondaryButtonKey("chat:list-batch.deny.title")
									} else {
										setPrimaryButtonKey("chat:approve.title")
										setSecondaryButtonKey("chat:reject.title")
									}
									break
								default:
									setPrimaryButtonKey("chat:approve.title")
									setSecondaryButtonKey("chat:reject.title")
									break
							}
							break
						case "command":
							// (#998 review r9) A cost update on a preceding row
							// re-runs this effect while the locally answered command
							// ask still waits for the host stamp. The recorded local
							// answer, not the host stamp alone, decides liveness;
							// a different unanswered command stays eligible.
							if (lastMessage.ts === answeredCommandAskTsRef.current) {
								break
							}
							setSendingDisabled(isPartial)
							setClineAsk("command")
							setEnableButtons(!isPartial)
							setPrimaryButtonKey("chat:runCommand.title")
							setSecondaryButtonKey("chat:reject.title")
							break
						case "command_output":
							setSendingDisabled(false)
							setClineAsk("command_output")
							setEnableButtons(true)
							setPrimaryButtonKey("chat:proceedWhileRunning.title")
							setSecondaryButtonKey("chat:killCommand.title")
							break
						case "use_mcp_server":
							setSendingDisabled(isPartial)
							setClineAsk("use_mcp_server")
							setEnableButtons(!isPartial)
							setPrimaryButtonKey("chat:approve.title")
							setSecondaryButtonKey("chat:reject.title")
							break
						case "completion_result":
							// Extension waiting for feedback, but we can just present a new task button.
							// Kilo-style change inspection/restoration buttons are rendered inline on the completion row.
							// Only play celebration sound if there are no queued messages.
							if (!isPartial && messageQueue.length === 0) {
								playSound("celebration")
							}
							setSendingDisabled(isPartial)
							setClineAsk("completion_result")
							setEnableButtons(!isPartial)
							setPrimaryButtonKey("chat:startNewTask.title")
							setSecondaryButtonKey(undefined)
							break
						case "resume_task":
							setSendingDisabled(false)
							setClineAsk("resume_task")
							setEnableButtons(true)
							// For completed subtasks, show "Start New Task" instead of "Resume"
							// A subtask is considered completed if:
							// - It has a parentTaskId AND
							// - Its messages contain a completion_result (either ask or say)
							const isCompletedSubtask =
								currentTaskItem?.parentTaskId &&
								messages.some(
									(msg) => msg.ask === "completion_result" || msg.say === "completion_result",
								)
							if (isCompletedSubtask) {
								setPrimaryButtonKey("chat:startNewTask.title")
								setSecondaryButtonKey(undefined)
							} else {
								setPrimaryButtonKey("chat:resumeTask.title")
								setSecondaryButtonKey("chat:terminate.title")
							}
							setDidClickCancel(false) // special case where we reset the cancel button state
							break
						case "resume_completed_task":
							setSendingDisabled(false)
							setClineAsk("resume_completed_task")
							setEnableButtons(true)
							setPrimaryButtonKey("chat:startNewTask.title")
							setSecondaryButtonKey(undefined)
							setDidClickCancel(false)
							break
					}
					break
				case "say":
					// Don't want to reset since there could be a "say" after
					// an "ask" while ask is waiting for response.
					switch (lastMessage.say) {
						case "api_req_retry_delayed":
						case "api_req_rate_limit_wait":
							setSendingDisabled(true)
							break
						case "api_req_started":
							// Clear button state when a new API request starts
							// This fixes buttons persisting when the task continues
							setSendingDisabled(true)
							// Note: Do NOT clear selectedImages here. This handler fires
							// every time the backend starts an API call, which would wipe
							// images the user has pasted while the chat is in progress.
							// Images are already cleared in the appropriate user-action
							// handlers (handleSendMessage, handlePrimaryButtonClick, etc.).
							setClineAsk(undefined)
							setEnableButtons(false)
							setPrimaryButtonKey(undefined)
							setSecondaryButtonKey(undefined)
							break
						case "api_req_finished":
						case "error":
						case "text":
						case "command_output":
							// A non-partial command_output say means the command
							// finished; clear any lingering Proceed/Kill controls
							// from the interactive ask so they don't stay up after
							// completion.
							if (lastMessage.partial !== true && clineAskRef.current === "command_output") {
								setClineAsk(undefined)
								setEnableButtons(false)
								setPrimaryButtonKey(undefined)
								setSecondaryButtonKey(undefined)
							}
							break
						case "mcp_server_request_started":
						case "mcp_server_response":
						case "completion_result":
							break
					}
					{
						// A full-state snapshot can end in a say while a command ask
						// still waits for an answer (#998). The say must not mask
						// the ask's Run/Deny buttons. Scan back to the newest ask.
						// An api_req_started say supersedes it; so does any newer ask.
						const maskedCommandAsk = findPendingCommandAsk(messages, answeredCommandAskTsRef.current)
						if (maskedCommandAsk !== undefined) {
							// This also re-enables the controls when a partial
							// command ask completes (#998 review): the partial ask
							// disabled Run/Deny, and the completed ask must
							// restore them even though clineAskRef.current is
							// already "command".
							presentCommandControls()
						} else if (clineAskRef.current === "command") {
							// Reconcile a recovered command ask with the host state:
							// the controls stay up only while that ask stays live.
							// A newer ask must clear them, not leave them lingering (#998).
							clearApprovalButtons()
						}
						break
					}
					break
			}
		}
	}, [lastMessage, secondLastMessage])

	// Reset UI states when task changes. The reset must run BEFORE the
	// reconcile effect below in the same commit: the local-answer memory
	// feeds the pending-ask lookup, so clearing it first lets the new task's
	// ask present its controls in the switching commit instead of one render
	// later (#998 review, human round 1). Scroll lifecycle is handled by
	// useScrollLifecycle which has its own effect keyed on taskTs.
	useEffect(() => {
		setExpandedRows({})
		everVisibleMessagesTsRef.current.clear()
		setCurrentFollowUpTs(null)
		setIsCondensing(false)
		setAggregatedCostsMap(new Map())

		if (autoApproveTimeoutRef.current) {
			clearTimeout(autoApproveTimeoutRef.current)
			autoApproveTimeoutRef.current = null
		}
		userRespondedRef.current = false
		answeredCommandAskTsRef.current = null
	}, [currentTaskId])

	// (#998) A host answer can settle the ask without a click: the
	// dwell-timeout approval and a queued reply stamp isAnswered through
	// messageUpdated. The trailing say stays the last message, so the effect
	// above cannot see the stamp. Reconcile from the messages array: present
	// the controls for a pending command ask, and clear them once the
	// newest command ask is settled.
	useEffect(() => {
		// (#998 review r8) The lastMessage effect above is a
		// useDeepCompareEffect on the last two rows, so a command ask that
		// completes behind two unchanged say rows never re-runs it and the
		// completed ask keeps no usable Run/Deny controls. Present the newest
		// ask-or-api_req_started row when it is a pending command ask; the
		// guards live in the shared lookup.
		if (findPendingCommandAsk(messagesRef.current, answeredCommandAskTsRef.current) !== undefined) {
			// The setters are idempotent, so re-presenting live controls is a no-op.
			presentCommandControls()
			return
		}
		if (clineAskRef.current !== "command") {
			return
		}
		// Guard by the newest ask overall (#998 review): when a newer ask
		// (for example a tool ask) is already scheduled, React has not yet
		// flushed its setClineAsk, so clineAskRef still reads "command".
		// The older answered command must not clear the newer ask's controls.
		const newestAsk = findLast(messagesRef.current, (message: ClineMessage) => message.type === "ask")
		const newestCommandAsk = findLast(
			messagesRef.current,
			(message: ClineMessage) => message.type === "ask" && message.ask === "command",
		)
		if (newestCommandAsk && newestCommandAsk.isAnswered) {
			// (#998 review r9) A newer PENDING ask owns the presentation and
			// installs its own controls, so leave them alone. Any other newer
			// ask (an auto-answered tool ask, for one) installs nothing and
			// must not leave the answered command's controls lingering.
			const newerAskIsPending = newestAsk !== undefined && newestAsk !== newestCommandAsk && !newestAsk.isAnswered
			if (!newerAskIsPending) {
				clearApprovalButtons()
			}
		}
	}, [messages, presentCommandControls, clearApprovalButtons])

	// Update button text when messages change (e.g., completion_result is added) for subtasks in resume_task state
	useEffect(() => {
		if (clineAsk === "resume_task" && currentTaskItem?.parentTaskId) {
			const hasCompletionResult = messages.some(
				(msg) => msg.ask === "completion_result" || msg.say === "completion_result",
			)
			if (hasCompletionResult) {
				setPrimaryButtonKey("chat:startNewTask.title")
				setSecondaryButtonKey(undefined)
			}
		}
	}, [clineAsk, currentTaskItem?.parentTaskId, messages])

	useEffect(() => {
		if (messages.length === 0) {
			setSendingDisabled(false)
			setClineAsk(undefined)
			setEnableButtons(false)
			setPrimaryButtonKey(undefined)
			setSecondaryButtonKey(undefined)
		}
	}, [messages.length])

	const taskTs = task?.ts

	// Request aggregated costs when task changes and has childIds
	useEffect(() => {
		if (taskTs && currentTaskItem?.childIds && currentTaskItem.childIds.length > 0) {
			vscode.postMessage({
				type: "getTaskWithAggregatedCosts",
				text: currentTaskItem.id,
			})
		}
	}, [taskTs, currentTaskItem?.id, currentTaskItem?.childIds])

	useEffect(() => {
		if (isHidden) {
			everVisibleMessagesTsRef.current.clear()
		}
	}, [isHidden])

	useEffect(() => {
		const cache = everVisibleMessagesTsRef.current
		return () => {
			cache.clear()
		}
	}, [])

	const isStreaming = useMemo(() => {
		// Checking clineAsk isn't enough since messages effect may be called
		// again for a tool for example, set clineAsk to its value, and if the
		// next message is not an ask then it doesn't reset. This is likely due
		// to how much more often we're updating messages as compared to before,
		// and should be resolved with optimizations as it's likely a rendering
		// bug. But as a final guard for now, the cancel button will show if the
		// last message is not an ask.
		const isLastAsk = !!modifiedMessages.at(-1)?.ask

		const isToolCurrentlyAsking =
			isLastAsk && clineAsk !== undefined && enableButtons && primaryButtonText !== undefined

		if (isToolCurrentlyAsking) {
			return false
		}

		const isLastMessagePartial = modifiedMessages.at(-1)?.partial === true

		if (isLastMessagePartial) {
			return true
		} else {
			const lastApiReqStarted = findLast(
				modifiedMessages,
				(message: ClineMessage) => message.say === "api_req_started",
			)

			if (
				lastApiReqStarted &&
				lastApiReqStarted.text !== null &&
				lastApiReqStarted.text !== undefined &&
				lastApiReqStarted.say === "api_req_started"
			) {
				const cost = JSON.parse(lastApiReqStarted.text).cost

				if (cost === undefined) {
					return true // API request has not finished yet.
				}
			}
		}

		return false
	}, [modifiedMessages, clineAsk, enableButtons, primaryButtonText])

	const markFollowUpAsAnswered = useCallback(() => {
		const lastFollowUpMessage = messagesRef.current.findLast((msg: ClineMessage) => msg.ask === "followup")
		if (lastFollowUpMessage) {
			setCurrentFollowUpTs(lastFollowUpMessage.ts)
		}
	}, [])

	const handleChatReset = useCallback(() => {
		// Clear any pending auto-approval timeout
		if (autoApproveTimeoutRef.current) {
			clearTimeout(autoApproveTimeoutRef.current)
			autoApproveTimeoutRef.current = null
		}
		// Reset user response flag for new message
		userRespondedRef.current = false

		// Only reset message-specific state, preserving mode.
		setInputValue("")
		setSendingDisabled(true)
		setSelectedImages([])
		setClineAsk(undefined)
		setEnableButtons(false)
		segmentsRef.current = null
		// Do not reset mode here as it should persist.
		// setPrimaryButtonKey(undefined)
		// setSecondaryButtonKey(undefined)
	}, [])

	/**
	 * Sends the chat box as one message and clears it. The only place that reads the segments for a send,
	 * so a send site cannot pass its own source. A caller passes `segments` only for text it generated.
	 */
	const postDraft = useCallback(
		(
			message: { type: "queueMessage" } | { type: "askResponse"; askResponse: ClineAskResponse; askTs?: number },
			text: string,
			images: string[] | undefined,
			segments: MentionSegment[] = segmentsFor(text),
		) => {
			vscode.postMessage({ ...message, text, images: images ?? [], segments })
			segmentsRef.current = null
			setInputValue("")
			setSelectedImages([])
		},
		[segmentsFor],
	)

	/**
	 * Handles sending messages to the extension
	 * @param text - The message text to send
	 * @param images - Array of image data URLs to send with the message
	 */
	const handleSendMessage = useCallback(
		(text: string, images: string[], segmentsOverride?: MentionSegment[]) => {
			text = text.trim()
			const segments = segmentsOverride ? trimSegments(segmentsOverride) : segmentsFor(text)

			if (text || images.length > 0) {
				// Intercept when the active provider is retired — show a
				// WarningRow instead of sending anything to the backend.
				if (apiConfiguration.apiProvider && isRetiredProvider(apiConfiguration.apiProvider)) {
					setShowRetiredProviderWarning(true)
					return
				}

				// (#998 review 6087624965) A recovered command ask can sit
				// behind a partial text say: isStreaming is true while the
				// ask still waits. Its text feedback must fall through to the
				// messageResponse branch, not the queue — the host can claim
				// a queued message for an unprotected command ask as
				// yesButtonClicked, so text like "do not run this" would
				// approve the command. Queueing stays when no command ask
				// waits. This mirrors the Deny handler's pending-command
				// exception.
				// (review 6088358220) The lookup is the shared newest-row rule of
				// findPendingCommandAsk, like the presentation scan: an older
				// cancelled ask must not match past a newer partial ask. A
				// text say is not api_req_started, so the recovered ask keeps
				// matching. The queue-button path below (the explicit enqueue
				// while a command ask waits) can still feed the host drain an
				// unprotected approval — that hazard is #2692's drain-policy
				// path, not #998's presentation contract; the base behaves the
				// same way.
				const pendingCommandAsk =
					clineAskRef.current === "command"
						? findPendingCommandAsk(messagesRef.current, answeredCommandAskTsRef.current)
						: undefined

				// (review 6088302272 follow-up 4719513680) The queue-drain
				// clause bows to the same exception: a queued message cannot
				// stand in for this ask's answer. For a protected ask the
				// queue never drains into it, and for an unprotected one the
				// host may claim the queued text as yesButtonClicked — either
				// way the feedback would never resolve the ask it answers.
				// The earlier queued items stay queued for their own turn.
				// Queue message if:
				// - Task is busy (sendingDisabled) or streaming (isStreaming),
				//   unless a pending command ask waits for the reply
				// - Queue has items (preserve message order during drain),
				//   unless a pending command ask waits for the reply
				// - Command is running (command_output) - user's message should be queued for AI, not sent to terminal
				if (
					((sendingDisabled || isStreaming) && !pendingCommandAsk) ||
					(messageQueue.length > 0 && !pendingCommandAsk) ||
					clineAskRef.current === "command_output"
				) {
					try {
						console.log("queueMessage", text, images)
						postDraft({ type: "queueMessage" }, text, images, segments)
					} catch (error) {
						console.error(
							`Failed to queue message: ${error instanceof Error ? error.message : String(error)}`,
						)
					}

					return
				}

				// Mark that user has responded - this prevents any pending auto-approvals.
				userRespondedRef.current = true

				if (messagesRef.current.length === 0) {
					vscode.postMessage({
						type: "newTask",
						text,
						images,
						segments,
					})
					segmentsRef.current = null
				} else if (clineAskRef.current) {
					if (clineAskRef.current === "followup") {
						markFollowUpAsAnswered()
					}

					// Use clineAskRef.current
					switch (
						clineAskRef.current // Use clineAskRef.current
					) {
						case "followup":
						case "tool":
						case "command": // User can provide feedback to a tool or command use.
						case "use_mcp_server":
						case "completion_result": // If this happens then the user has feedback for the completion result.
						case "resume_task":
						case "resume_completed_task":
						case "mistake_limit_reached":
							// (#998 review, thread 4680322926) A direct text reply
							// answers a pending command ask. Record its ts before the
							// dispatch so a say that arrives before the host stamps
							// isAnswered cannot restore the Run/Deny buttons. This
							// mirrors the Run and Deny handlers. The reply carries
							// the row's ts so the host can reject an answer aimed
							// at a row that no longer waits (#998 review, human
							// round 1). A block scopes the declaration for the
							// shared switch clause.
							{
								const answeredTs = pendingAskResponseTs(clineAskRef.current!)
								if (clineAskRef.current === "command" && answeredTs !== undefined) {
									answeredCommandAskTsRef.current = answeredTs
								}
								vscode.postMessage({
									type: "askResponse",
									askResponse: "messageResponse",
									text,
									images,
									segments,
									askTs: answeredTs,
								})
							}
							break
						// There is no other case that a textfield should be enabled.
					}
				} else {
					// This is a new message in an ongoing task.
					vscode.postMessage({
						type: "askResponse",
						askResponse: "messageResponse",
						text,
						images,
						segments,
					})
				}

				handleChatReset()
			}
		},
		[
			handleChatReset,
			markFollowUpAsAnswered,
			sendingDisabled,
			isStreaming,
			messageQueue.length,
			apiConfiguration.apiProvider,
			segmentsFor,
			postDraft,
			pendingAskResponseTs,
		], // messagesRef and clineAskRef are stable
	)

	const handleSetChatBoxMessage = useCallback(
		(text: string, images: string[], inserted?: MentionSegment[]) => {
			// Segments that are missing or do not match the text are all generated.
			const insertedSegments = normalizeSegments(text, inserted)
			if (inputValue === "") {
				segmentsRef.current = insertedSegments
				setInputValue(text)
			} else {
				segmentsRef.current = [
					...(segmentsRef.current ?? userSegments(inputValue)),
					...generatedSegments(" "),
					...insertedSegments,
				]
				setInputValue(inputValue + " " + text)
			}
			setSelectedImages([...selectedImages, ...images])
		},
		[inputValue, selectedImages],
	)

	const startNewTask = useCallback(() => {
		setShowRetiredProviderWarning(false)
		vscode.postMessage({ type: "clearTask" })
	}, [])

	// A manual edit marks only the changed text as user text.
	const setInputValueFromUser = useCallback(
		(value: string | ((prev: string) => string)) => {
			const previous = inputValueRef.current
			const next = typeof value === "function" ? value(previous) : value
			if (segmentsRef.current) {
				segmentsRef.current = applyEdit(segmentsRef.current, previous, next)
			}
			inputValueRef.current = next
			setInputValue(next)
		},
		[setInputValue],
	)

	// Generated text replaces the whole value and authorizes nothing.
	const setInputValueGenerated = useCallback((value: string) => {
		segmentsRef.current = generatedSegments(value)
		inputValueRef.current = value
		setInputValue(value)
	}, [])

	// Prompt history restores a draft together with its segments.
	const getInputSegments = useCallback(() => segmentsRef.current, [])
	const setInputValueWithSegments = useCallback((value: string, segments: MentionSegment[] | null) => {
		segmentsRef.current = segments
		inputValueRef.current = value
		setInputValue(value)
	}, [])

	// Handle stop button click from textarea
	const handleStopTask = useCallback(() => {
		vscode.postMessage({ type: "cancelTask" })
		setDidClickCancel(true)
	}, [setDidClickCancel])

	// Handle enqueue button click from textarea
	const handleEnqueueCurrentMessage = useCallback(() => {
		const text = inputValue.trim()
		if (text || selectedImages.length > 0) {
			postDraft({ type: "queueMessage" }, text, selectedImages)
		}
	}, [inputValue, selectedImages, postDraft])

	// This logic depends on the useEffect[messages] above to set clineAsk,
	// after which buttons are shown and we then send an askResponse to the
	// extension.
	const handlePrimaryButtonClick = useCallback(
		(text?: string, images?: string[]) => {
			// Mark that user has responded
			userRespondedRef.current = true

			const trimmedInput = text?.trim()

			// (#998) The user answered the pending command ask: remember its ts
			// so a say that arrives before the host stamps isAnswered cannot
			// re-show the Run/Deny buttons. The response carries the row's ts
			// so the host can reject an answer aimed at a row that no longer
			// waits (#998 review, human round 1).
			const answeredCommandAsk =
				// Stryker disable next-line ConditionalExpression: only a command Run click can make the recorded ts observable, and the memory resets on task change.
				clineAsk === "command"
					? findPendingCommandAsk(messagesRef.current, answeredCommandAskTsRef.current)
					: undefined
			// The response's target ts must be read before the local-answer
			// memory records the row: the lookup excludes the recorded ts, so
			// reading after the record would send no ts at all (#998 review,
			// human round 1).
			const responseTs = clineAsk !== undefined ? pendingAskResponseTs(clineAsk) : undefined
			if (answeredCommandAsk) {
				answeredCommandAskTsRef.current = answeredCommandAsk.ts
			}

			switch (clineAsk) {
				case "api_req_failed":
				case "command":
				case "tool":
				case "use_mcp_server":
				case "mistake_limit_reached":
					// Only send text/images if they exist
					if (trimmedInput || (images && images.length > 0)) {
						postDraft(
							{ type: "askResponse", askResponse: "yesButtonClicked", askTs: responseTs },
							trimmedInput ?? "",
							images,
						)
					} else {
						vscode.postMessage({ type: "askResponse", askResponse: "yesButtonClicked", askTs: responseTs })
					}
					break
				case "resume_task":
					// For completed subtasks (tasks with a parentTaskId and a completion_result),
					// start a new task instead of resuming since the subtask is done
					const isCompletedSubtaskForClick =
						currentTaskItem?.parentTaskId &&
						messagesRef.current.some(
							(msg) => msg.ask === "completion_result" || msg.say === "completion_result",
						)
					if (isCompletedSubtaskForClick) {
						startNewTask()
					} else {
						// Only send text/images if they exist
						if (trimmedInput || (images && images.length > 0)) {
							postDraft(
								{ type: "askResponse", askResponse: "yesButtonClicked", askTs: responseTs },
								trimmedInput ?? "",
								images,
							)
						} else {
							vscode.postMessage({
								type: "askResponse",
								askResponse: "yesButtonClicked",
								askTs: responseTs,
							})
						}
					}
					break
				case "completion_result":
					startNewTask()
					break
				case "resume_completed_task":
					// Waiting for feedback, but we can just present a new task button
					startNewTask()
					break
				case "command_output":
					vscode.postMessage({ type: "terminalOperation", terminalOperation: "continue" })
					break
			}

			clearApprovalButtons()
		},
		[clineAsk, startNewTask, currentTaskItem?.parentTaskId, clearApprovalButtons, postDraft, pendingAskResponseTs],
	)

	const handleSecondaryButtonClick = useCallback(
		(text?: string, images?: string[]) => {
			// Mark that user has responded
			userRespondedRef.current = true

			const trimmedInput = text?.trim()

			// (#998) The user answered the pending command ask: remember its ts
			// so a say that arrives before the host stamps isAnswered cannot
			// re-show the Run/Deny buttons. A recovered command ask can also
			// sit behind a partial text say, so isStreaming is true while the
			// ask still waits: the buttons must answer the command, and Deny
			// must not take the streaming-cancel branch. The response carries
			// the row's ts so the host can reject an answer aimed at a row
			// that no longer waits (#998 review, human round 1).
			const pendingCommandAsk =
				clineAsk === "command"
					? findPendingCommandAsk(messagesRef.current, answeredCommandAskTsRef.current)
					: undefined

			if (isStreaming && !pendingCommandAsk) {
				vscode.postMessage({ type: "cancelTask" })
				setDidClickCancel(true)
				return
			}

			// The response's target ts must be read before the local-answer
			// memory records the row: the lookup excludes the recorded ts, so
			// reading after the record would send no ts at all (#998 review,
			// human round 1).
			const responseTs = clineAsk !== undefined ? pendingAskResponseTs(clineAsk) : undefined
			if (pendingCommandAsk) {
				answeredCommandAskTsRef.current = pendingCommandAsk.ts
			}

			switch (clineAsk) {
				case "api_req_failed":
				case "mistake_limit_reached":
				case "resume_task":
					startNewTask()
					break
				case "command":
				case "tool":
				case "use_mcp_server":
					// Only send text/images if they exist
					if (trimmedInput || (images && images.length > 0)) {
						postDraft(
							{ type: "askResponse", askResponse: "noButtonClicked", askTs: responseTs },
							trimmedInput ?? "",
							images,
						)
					} else {
						// Responds to the API with a "This operation failed" and lets it try again
						vscode.postMessage({ type: "askResponse", askResponse: "noButtonClicked", askTs: responseTs })
					}
					break
				case "command_output":
					vscode.postMessage({ type: "terminalOperation", terminalOperation: "abort" })
					break
			}
			clearApprovalButtons()
		},
		[clineAsk, startNewTask, isStreaming, setDidClickCancel, clearApprovalButtons, postDraft, pendingAskResponseTs],
	)

	const { info: model } = useSelectedModel(apiConfiguration)

	const selectImages = useCallback(() => vscode.postMessage({ type: "selectImages" }), [])

	const shouldDisableImages = !model?.supportsImages || selectedImages.length >= MAX_IMAGES_PER_MESSAGE

	const handleMessage = useCallback(
		(e: MessageEvent) => {
			const message: ExtensionMessage = e.data

			switch (message.type) {
				case "action":
					switch (message.action!) {
						case "didBecomeVisible":
							if (document.hasFocus() && !isHidden && !sendingDisabled && !enableButtons) {
								textAreaRef.current?.focus()
							}
							break
						case "focusInput":
							textAreaRef.current?.focus()
							break
					}
					break
				case "selectedImages":
					// Only handle selectedImages if it's not for editing context
					// When context is "edit", ChatRow will handle the images
					if (message.context !== "edit") {
						setSelectedImages((prevImages: string[]) =>
							appendImages(prevImages, message.images, MAX_IMAGES_PER_MESSAGE),
						)
					}
					break
				case "invoke":
					switch (message.invoke!) {
						case "newChat":
							handleChatReset()
							break
						case "sendMessage":
							handleSendMessage(
								message.text ?? "",
								message.images ?? [],
								normalizeSegments(message.text ?? "", message.segments),
							)
							break
						case "setChatBoxMessage":
							handleSetChatBoxMessage(message.text ?? "", message.images ?? [], message.segments)
							break
						case "primaryButtonClick":
							handlePrimaryButtonClick(message.text ?? "", message.images ?? [])
							break
						case "secondaryButtonClick":
							handleSecondaryButtonClick(message.text ?? "", message.images ?? [])
							break
					}
					break
				case "condenseTaskContextStarted":
					// Automatic condensation shows progress but never sets the manual wait.
					if (isMessageForCurrentTask(message.text, currentTaskIdRef.current)) {
						setIsCondensing(true)
					}
					break
				case "condenseTaskContextResponse":
					if (message.text && isMessageForCurrentTask(message.text, currentTaskIdRef.current)) {
						finishManualCondenseWait(message.text)
						setIsCondensing(false)
					}
					break
				case "checkpointInitWarning":
					setCheckpointWarning(message.checkpointWarning)
					break
				case "interactionRequired":
					playSound("notification")
					break
				case "taskWithAggregatedCosts":
					if (message.text && message.text === currentTaskIdRef.current && message.aggregatedCosts) {
						setAggregatedCostsMap(new Map([[message.text, message.aggregatedCosts]]))
					}
					break
			}
			// textAreaRef.current is not explicitly required here since React
			// guarantees that ref will be stable across re-renders, and we're
			// not using its value but its reference.
		},
		[
			finishManualCondenseWait,
			isHidden,
			sendingDisabled,
			enableButtons,
			handleChatReset,
			handleSendMessage,
			handleSetChatBoxMessage,
			handlePrimaryButtonClick,
			handleSecondaryButtonClick,
			setCheckpointWarning,
			playSound,
		],
	)

	useEvent("message", handleMessage)

	const visibleMessages = useMemo(() => {
		// Pre-compute checkpoint hashes that have associated user messages for O(1) lookup
		const userMessageCheckpointHashes = new Set<string>()
		modifiedMessages.forEach((msg) => {
			if (
				msg.say === "user_feedback" &&
				msg.checkpoint &&
				msg.checkpoint["type"] === "user_message" &&
				msg.checkpoint["hash"]
			) {
				userMessageCheckpointHashes.add(msg.checkpoint["hash"] as string)
			}
		})

		// Remove the 500-message limit to prevent array index shifting
		// Virtuoso is designed to efficiently handle large lists through virtualization
		const newVisibleMessages = modifiedMessages.filter((message) => {
			// Old task histories can contain this warning. Zoo Code does not show it now.
			if (message.say === "too_many_tools_warning") {
				return false
			}

			// Filter out checkpoint_saved messages that should be suppressed
			if (message.say === "checkpoint_saved") {
				// Check if this checkpoint has the suppressMessage flag set
				if (
					message.checkpoint &&
					typeof message.checkpoint === "object" &&
					"suppressMessage" in message.checkpoint &&
					message.checkpoint.suppressMessage
				) {
					return false
				}
				// Also filter out checkpoint messages associated with user messages (legacy behavior)
				if (message.text && userMessageCheckpointHashes.has(message.text)) {
					return false
				}
			}

			if (everVisibleMessagesTsRef.current.has(message.ts)) {
				const alwaysHiddenOnceProcessedAsk: ClineAsk[] = [
					"api_req_failed",
					"resume_task",
					"resume_completed_task",
				]
				const alwaysHiddenOnceProcessedSay = [
					"api_req_finished",
					"api_req_retried",
					"api_req_deleted",
					"mcp_server_request_started",
				]
				if (message.ask && alwaysHiddenOnceProcessedAsk.includes(message.ask)) return false
				if (message.say && alwaysHiddenOnceProcessedSay.includes(message.say)) return false
				if (message.say === "text" && (message.text ?? "") === "" && (message.images?.length ?? 0) === 0) {
					return false
				}
				return true
			}

			switch (message.ask) {
				case "completion_result":
					if (message.text === "") return false
					break
				case "api_req_failed":
				case "resume_task":
				case "resume_completed_task":
					return false
			}
			switch (message.say) {
				case "api_req_finished":
				case "api_req_retried":
				case "api_req_deleted":
					return false
				case "api_req_retry_delayed":
				case "api_req_rate_limit_wait":
					const last1 = modifiedMessages.at(-1)
					const last2 = modifiedMessages.at(-2)
					if (last1?.ask === "resume_task" && last2 === message) {
						return true
					} else if (message !== last1) {
						return false
					}
					break
				case "text":
					if ((message.text ?? "") === "" && (message.images?.length ?? 0) === 0) return false
					break
				case "mcp_server_request_started":
					return false
			}
			return true
		})

		const viewportStart = Math.max(0, newVisibleMessages.length - 100)
		newVisibleMessages
			.slice(viewportStart)
			.forEach((msg: ClineMessage) => everVisibleMessagesTsRef.current.set(msg.ts, true))

		return newVisibleMessages
	}, [modifiedMessages])

	useEffect(() => {
		const cleanupInterval = setInterval(() => {
			const cache = everVisibleMessagesTsRef.current
			const currentMessageIds = new Set(modifiedMessages.map((m: ClineMessage) => m.ts))
			const viewportMessages = visibleMessages.slice(Math.max(0, visibleMessages.length - 100))
			const viewportMessageIds = new Set(viewportMessages.map((m: ClineMessage) => m.ts))

			cache.forEach((_value: boolean, key: number) => {
				if (!currentMessageIds.has(key) && !viewportMessageIds.has(key)) {
					cache.delete(key)
				}
			})
		}, 60000)

		return () => clearInterval(cleanupInterval)
	}, [modifiedMessages, visibleMessages])

	useDebounceEffect(
		() => {
			if (document.hasFocus() && !isHidden && !sendingDisabled && !enableButtons) {
				textAreaRef.current?.focus()
			}
		},
		50,
		[isHidden, sendingDisabled, enableButtons],
	)

	useEffect(() => {
		// This ensures the first message is not read, future user messages are
		// labeled as `user_feedback`.
		if (lastMessage && messages.length > 1) {
			if (
				typeof lastMessage.text === "string" && // has text (must be string for startsWith)
				(lastMessage.say === "text" || lastMessage.say === "completion_result") && // is a text message
				!lastMessage.partial && // not a partial message
				!lastMessage.text.startsWith("{") // not a json object
			) {
				let text = lastMessage?.text || ""
				const mermaidRegex = /```mermaid[\s\S]*?```/g
				// remove mermaid diagrams from text
				text = text.replace(mermaidRegex, "")
				// remove markdown from text
				text = removeMd(text)

				// ensure message is not a duplicate of last read message
				if (text !== lastTtsRef.current) {
					try {
						playTts(text)
						lastTtsRef.current = text
					} catch (error) {
						console.error("Failed to execute text-to-speech:", error)
					}
				}
			}
		}

		// Update previous value.
		setWasStreaming(isStreaming)
	}, [isStreaming, lastMessage, wasStreaming, messages.length])

	const groupedMessages = useMemo(() => {
		const filtered: ClineMessage[] = visibleMessages

		// Helper to check if a message is a read_file ask that should be batched
		const isReadFileAsk = (msg: ClineMessage): boolean => {
			if (msg.type !== "ask" || msg.ask !== "tool") return false
			try {
				const tool = JSON.parse(msg.text || "{}")
				return tool.tool === "readFile" && !tool.batchFiles // Don't re-batch already batched
			} catch {
				return false
			}
		}

		// Helper to check if a message is a list_files ask that should be batched
		const isListFilesAsk = (msg: ClineMessage): boolean => {
			if (msg.type !== "ask" || msg.ask !== "tool") return false
			try {
				const tool = JSON.parse(msg.text || "{}")
				return (
					(tool.tool === "listFilesTopLevel" || tool.tool === "listFilesRecursive") && !tool.batchDirs // Don't re-batch already batched
				)
			} catch {
				return false
			}
		}

		// Set of tool names that represent file-editing operations
		const editFileTools = new Set([
			"editedExistingFile",
			"appliedDiff",
			"newFileCreated",
			"insertContent",
			"searchAndReplace",
		])

		// Helper to check if a message is a file-edit ask that should be batched
		const isEditFileAsk = (msg: ClineMessage): boolean => {
			if (msg.type !== "ask" || msg.ask !== "tool") return false
			try {
				const tool = JSON.parse(msg.text || "{}")
				return editFileTools.has(tool.tool) && !tool.batchDiffs // Don't re-batch already batched
			} catch {
				return false
			}
		}

		// Synthesize a batch of consecutive read_file asks into a single message
		const synthesizeReadFileBatch = (batch: ClineMessage[]): ClineMessage => {
			const batchFiles = batch.map((batchMsg) => {
				try {
					const tool = JSON.parse(batchMsg.text || "{}")
					return {
						path: tool.path || "",
						lineSnippet: tool.reason || "",
						isOutsideWorkspace: tool.isOutsideWorkspace || false,
						key: `${tool.path}${tool.reason ? ` (${tool.reason})` : ""}`,
						content: tool.content || "",
					}
				} catch {
					return { path: "", lineSnippet: "", key: "", content: "" }
				}
			})

			let firstTool
			try {
				firstTool = JSON.parse(batch[0].text || "{}")
			} catch {
				return batch[0]
			}
			return {
				...batch[0],
				text: JSON.stringify({ ...firstTool, batchFiles }),
			}
		}

		// Synthesize a batch of consecutive list_files asks into a single message
		const synthesizeListFilesBatch = (batch: ClineMessage[]): ClineMessage => {
			const batchDirs = batch.map((batchMsg) => {
				try {
					const tool = JSON.parse(batchMsg.text || "{}")
					return {
						path: tool.path || "",
						recursive: tool.tool === "listFilesRecursive",
						isOutsideWorkspace: tool.isOutsideWorkspace || false,
						key: tool.path || "",
					}
				} catch {
					return { path: "", recursive: false, key: "" }
				}
			})

			let firstTool
			try {
				firstTool = JSON.parse(batch[0].text || "{}")
			} catch {
				return batch[0]
			}
			return {
				...batch[0],
				text: JSON.stringify({ ...firstTool, batchDirs }),
			}
		}

		// Synthesize a batch of consecutive file-edit asks into a single message
		const synthesizeEditFileBatch = (batch: ClineMessage[]): ClineMessage => {
			const batchDiffs = batch.map((batchMsg) => {
				try {
					const tool = JSON.parse(batchMsg.text || "{}")
					return {
						path: tool.path || "",
						changeCount: 1,
						key: tool.path || "",
						content: tool.content || tool.diff || "",
						diffStats: tool.diffStats,
					}
				} catch {
					return { path: "", changeCount: 0, key: "", content: "" }
				}
			})

			let firstTool
			try {
				firstTool = JSON.parse(batch[0].text || "{}")
			} catch {
				return batch[0]
			}
			return {
				...batch[0],
				text: JSON.stringify({ ...firstTool, batchDiffs }),
			}
		}

		// Consolidate tool asks into batches, allowing ignorable messages between targets.
		// batchNearby skips over api_req_started, empty text rows, and reasoning rows that
		// models like qwen insert between tool calls during streaming.
		const readFileBatched = batchNearby(filtered, {
			isTarget: isReadFileAsk,
			isIgnorableBetweenTargets,
			isBoundary,
			synthesize: synthesizeReadFileBatch,
		})
		const listFilesBatched = batchNearby(readFileBatched, {
			isTarget: isListFilesAsk,
			isIgnorableBetweenTargets,
			isBoundary,
			synthesize: synthesizeListFilesBatch,
		})
		const result = batchNearby(listFilesBatched, {
			isTarget: isEditFileAsk,
			isIgnorableBetweenTargets,
			isBoundary,
			synthesize: synthesizeEditFileBatch,
		})

		if (isCondensing) {
			result.push({
				type: "say",
				say: "condense_context",
				ts: Date.now(),
				partial: true,
			} as ClineMessage)
		}
		return result
	}, [isCondensing, visibleMessages])

	const checkpointIndices = useMemo(() => {
		const indices: number[] = []
		for (let i = 0; i < groupedMessages.length; i++) {
			if (groupedMessages[i]?.say === "checkpoint_saved") {
				indices.push(i)
			}
		}
		return indices
	}, [groupedMessages])

	const hasLatestCheckpoint = checkpointIndices.length > 0
	const checkpointJumpCursorRef = useRef<number | null>(null)

	useEffect(() => {
		checkpointJumpCursorRef.current = null
	}, [task?.ts, checkpointIndices.length])

	// Scroll lifecycle is managed by a dedicated hook to keep ChatView focused
	// on message handling and UI orchestration.
	const {
		showScrollToBottom,
		handleRowHeightChange,
		handleScrollToBottomClick,
		enterUserBrowsingHistory,
		followOutputCallback,
		atBottomStateChangeCallback,
		scrollToBottomAuto,
		isAtBottomRef,
		scrollPhaseRef,
	} = useScrollLifecycle({
		virtuosoRef,
		scrollContainerRef,
		taskTs: task?.ts,
		isStreaming,
		isHidden,
		hasTask: !!task,
	})

	// Expanding a row indicates the user is browsing; disable sticky follow.
	// Placed after the hook call so enterUserBrowsingHistory is defined.
	useEffect(() => {
		const prev = prevExpandedRowsRef.current
		let wasAnyRowExpandedByUser = false
		if (prev) {
			for (const [tsKey, isExpanded] of Object.entries(expandedRows)) {
				const ts = Number(tsKey)
				if (isExpanded && !(prev[ts] ?? false)) {
					wasAnyRowExpandedByUser = true
					break
				}
			}
		}

		if (wasAnyRowExpandedByUser) {
			enterUserBrowsingHistory("row-expansion")
		}

		prevExpandedRowsRef.current = expandedRows
	}, [enterUserBrowsingHistory, expandedRows])

	const handleSetExpandedRow = useCallback(
		(ts: number, expand?: boolean) => {
			setExpandedRows((prev: Record<number, boolean>) => ({
				...prev,
				[ts]: expand === undefined ? !prev[ts] : expand,
			}))
		},
		[setExpandedRows], // setExpandedRows is stable
	)

	// Scroll when user toggles certain rows.
	const toggleRowExpansion = useCallback(
		(ts: number) => {
			handleSetExpandedRow(ts)
			// The logic to set disableAutoScrollRef.current = true on expansion
			// is now handled by the useEffect hook that observes expandedRows.
		},
		[handleSetExpandedRow],
	)

	// Effect to clear checkpoint warning when messages appear or task changes
	useEffect(() => {
		if (isHidden || !task) {
			setCheckpointWarning(undefined)
		}
	}, [modifiedMessages.length, isStreaming, isHidden, task])

	const placeholderText = task ? t("chat:typeMessage") : t("chat:typeTask")

	const switchToMode = useCallback(
		(modeSlug: string): void => {
			if (!getAllModes(customModes).some((modeConfig) => modeConfig.slug === modeSlug)) {
				return
			}

			// Update local state and notify extension to sync mode change.
			setMode(modeSlug)

			// Send the mode switch message.
			vscode.postMessage({ type: "mode", text: modeSlug })
		},
		[customModes, setMode],
	)

	const handleSuggestionClickInRow = useCallback(
		(suggestion: SuggestionItem, event?: React.MouseEvent) => {
			// The model may emit suggestions with missing or blank answers (issue #1226).
			// Ignore them instead of pushing an undefined value into the input, which
			// would crash the text area (inputValue.trim on undefined).
			const answer = hasUsableAnswer(suggestion) ? suggestion.answer.trim() : ""
			if (!answer) {
				return
			}

			// Mark that user has responded if this is a manual click (not auto-approval)
			if (event) {
				userRespondedRef.current = true
			}

			// Mark the current follow-up question as answered when a suggestion is clicked
			if (clineAsk === "followup" && !event?.shiftKey) {
				markFollowUpAsAnswered()
			}

			// Check if we need to switch modes
			const suggestionMode = getSuggestionMode(suggestion.mode)
			if (suggestionMode) {
				// Only switch modes if it's a manual click (event exists) or auto-approval is allowed
				const isManualClick = !!event
				if (isManualClick || alwaysAllowModeSwitch) {
					// Switch mode without waiting
					switchToMode(suggestionMode)
				}
			}

			if (event?.shiftKey) {
				// Always append to existing text, don't overwrite.
				// The suggestion is model text, so it stays generated.
				const currentValue = inputValueRef.current
				const separator = currentValue !== "" ? " \n" : ""
				segmentsRef.current = [
					...(segmentsRef.current ?? userSegments(currentValue)),
					...generatedSegments(separator + answer),
				]
				inputValueRef.current = currentValue + separator + answer
				setInputValue(inputValueRef.current)
			} else {
				// Don't clear the input value when sending a follow-up choice
				// The message should be sent but the text area should preserve what the user typed
				const preservedInput = inputValueRef.current
				const preservedSegments = segmentsRef.current
				// A suggestion is model text, so it is generated.
				handleSendMessage(answer, [], generatedSegments(answer))
				// Restore the input value and its segments after sending
				setInputValue(preservedInput)
				segmentsRef.current = preservedSegments
			}
		},
		[handleSendMessage, setInputValue, switchToMode, alwaysAllowModeSwitch, clineAsk, markFollowUpAsAnswered],
	)

	const handleBatchFileResponse = useCallback((response: { [key: string]: boolean }) => {
		// Handle batch file response, e.g., for file uploads
		vscode.postMessage({ type: "askResponse", askResponse: "objectResponse", text: JSON.stringify(response) })
	}, [])

	// Cancel backend auto-approval timeout when FollowUpSuggest's countdown effect cleans up.
	// This is called when auto-approve is toggled off, a suggestion is clicked, or the component unmounts.
	const handleFollowUpUnmount = useCallback(() => {
		vscode.postMessage({ type: "cancelAutoApproval" })
	}, [])

	const handleScrollToBottomAndResetCheckpointCursor = useCallback(() => {
		checkpointJumpCursorRef.current = null
		handleScrollToBottomClick()
	}, [handleScrollToBottomClick])

	const handleScrollToLatestCheckpoint = useCallback(() => {
		if (checkpointIndices.length === 0) {
			return
		}

		const previousCursor = checkpointJumpCursorRef.current
		const nextCursor = previousCursor === null ? checkpointIndices.length - 1 : Math.max(0, previousCursor - 1)
		const nextCheckpointIndex = checkpointIndices[nextCursor]
		checkpointJumpCursorRef.current = nextCursor

		enterUserBrowsingHistory("keyboard-nav-up")
		virtuosoRef.current?.scrollToIndex({
			index: nextCheckpointIndex,
			align: "center",
			behavior: "smooth",
		})
	}, [checkpointIndices, enterUserBrowsingHistory])

	const itemContent = useCallback(
		(index: number, messageOrGroup: ClineMessage) => {
			const hasCheckpoint = modifiedMessages.some((message) => message.say === "checkpoint_saved")

			// regular message
			return (
				<ChatRow
					key={messageOrGroup.ts}
					message={messageOrGroup}
					isExpanded={expandedRows[messageOrGroup.ts] || false}
					onToggleExpand={toggleRowExpansion} // This was already stabilized
					lastModifiedMessage={modifiedMessages.at(-1)} // Original direct access
					isLast={index === groupedMessages.length - 1} // Original direct access
					onHeightChange={handleRowHeightChange}
					isStreaming={isStreaming}
					onSuggestionClick={handleSuggestionClickInRow} // This was already stabilized
					onBatchFileResponse={handleBatchFileResponse}
					onFollowUpUnmount={handleFollowUpUnmount}
					isFollowUpAnswered={messageOrGroup.isAnswered === true || messageOrGroup.ts === currentFollowUpTs}
					isFollowUpAutoApprovalPaused={isFollowUpAutoApprovalPaused}
					editable={
						messageOrGroup.type === "ask" &&
						messageOrGroup.ask === "tool" &&
						(() => {
							let tool: any = {}
							try {
								tool = JSON.parse(messageOrGroup.text || "{}")
							} catch (_) {
								if (messageOrGroup.text?.includes("updateTodoList")) {
									tool = { tool: "updateTodoList" }
								}
							}
							return tool.tool === "updateTodoList" && enableButtons && !!primaryButtonText
						})()
					}
					hasCheckpoint={hasCheckpoint}
					completionCheckpoint={messageOrGroup.ts === completionResultTs ? completionCheckpoint : undefined}
					onJumpToPreviousCheckpoint={handleScrollToLatestCheckpoint}
				/>
			)
		},
		[
			expandedRows,
			toggleRowExpansion,
			modifiedMessages,
			groupedMessages.length,
			completionCheckpoint,
			completionResultTs,
			handleRowHeightChange,
			isStreaming,
			handleSuggestionClickInRow,
			handleBatchFileResponse,
			handleFollowUpUnmount,
			currentFollowUpTs,
			isFollowUpAutoApprovalPaused,
			enableButtons,
			primaryButtonText,
			handleScrollToLatestCheckpoint,
		],
	)

	const computeMessageKey = useCallback(
		(index: number, messageOrGroup: ClineMessage) => `${messageOrGroup.ts}-${index}`,
		[],
	)

	// Function to handle mode switching
	const switchToNextMode = useCallback(() => {
		const allModes = getAllModes(customModes)
		const currentModeIndex = allModes.findIndex((m) => m.slug === mode)
		const nextModeIndex = (currentModeIndex + 1) % allModes.length
		// Update local state and notify extension to sync mode change
		switchToMode(allModes[nextModeIndex].slug)
	}, [mode, customModes, switchToMode])

	// Function to handle switching to previous mode
	const switchToPreviousMode = useCallback(() => {
		const allModes = getAllModes(customModes)
		const currentModeIndex = allModes.findIndex((m) => m.slug === mode)
		const previousModeIndex = (currentModeIndex - 1 + allModes.length) % allModes.length
		// Update local state and notify extension to sync mode change
		switchToMode(allModes[previousModeIndex].slug)
	}, [mode, customModes, switchToMode])

	// Mode switching keyboard handler. Scroll-intent keyboard detection
	// (PageUp, Home, ArrowUp) is handled by useScrollLifecycle.
	const handleKeyDown = useCallback(
		(event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key === ".") {
				event.preventDefault()
				if (event.shiftKey) {
					switchToPreviousMode()
				} else {
					switchToNextMode()
				}
			}
		},
		[switchToNextMode, switchToPreviousMode],
	)

	useEffect(() => {
		window.addEventListener("keydown", handleKeyDown)

		return () => {
			window.removeEventListener("keydown", handleKeyDown)
		}
	}, [handleKeyDown])

	useImperativeHandle(ref, () => ({
		acceptInput: () => {
			const hasInput = inputValue.trim() || selectedImages.length > 0

			// Special case: during command_output, queue the message instead of
			// triggering the primary button action (which would lose the message)
			if (clineAskRef.current === "command_output" && hasInput) {
				const text = inputValue.trim()
				postDraft({ type: "queueMessage" }, text, selectedImages)
				return
			}

			if (enableButtons && primaryButtonText) {
				handlePrimaryButtonClick(inputValue, selectedImages)
			} else if (!sendingDisabled && !isProfileDisabled && hasInput) {
				handleSendMessage(inputValue, selectedImages)
			}
		},
	}))

	const handleCondenseContext = (taskId: string) => {
		if (isCondensing || sendingDisabled) {
			return
		}
		setIsCondensing(true)
		startManualCondenseWait(taskId)
		vscode.postMessage({ type: "condenseTaskContextRequest", text: taskId })
	}

	const hasApprovalButtons = Boolean(primaryButtonText || secondaryButtonText)
	const areButtonsVisible = showScrollToBottom || hasApprovalButtons
	const currentTaskAggregatedCosts = currentTaskId ? aggregatedCostsMap.get(currentTaskId) : undefined

	return (
		<div
			data-testid="chat-view"
			className={isHidden ? "hidden" : "fixed top-0 left-0 right-0 bottom-0 flex flex-col overflow-hidden"}>
			{telemetrySetting === "unset" && <TelemetryBanner />}
			{(showAnnouncement || showAnnouncementModal) && (
				<Announcement
					hideAnnouncement={() => {
						if (showAnnouncementModal) {
							setShowAnnouncementModal(false)
						}
						if (showAnnouncement) {
							hideAnnouncement()
						}
					}}
				/>
			)}
			{task ? (
				<>
					<TaskHeader
						task={task}
						tokensIn={apiMetrics.totalTokensIn}
						tokensOut={apiMetrics.totalTokensOut}
						cacheWrites={apiMetrics.totalCacheWrites}
						cacheReads={apiMetrics.totalCacheReads}
						totalCost={apiMetrics.totalCost}
						aggregatedCost={currentTaskAggregatedCosts?.totalCost}
						hasSubtasks={(currentTaskAggregatedCosts?.childrenCost ?? 0) > 0}
						parentTaskId={currentTaskItem?.parentTaskId}
						costBreakdown={
							currentTaskAggregatedCosts
								? getCostBreakdownIfNeeded(currentTaskAggregatedCosts, {
										own: t("common:costs.own"),
										subtasks: t("common:costs.subtasks"),
									})
								: undefined
						}
						contextTokens={apiMetrics.contextTokens}
						buttonsDisabled={sendingDisabled}
						handleCondenseContext={handleCondenseContext}
						todos={latestTodos}
					/>

					<DynamicToolsStatus />

					{checkpointWarning && (
						<div className="px-3">
							<CheckpointWarning warning={checkpointWarning} />
						</div>
					)}
				</>
			) : (
				<div className="flex flex-col h-full p-6 min-h-0 overflow-y-auto gap-4 relative">
					<div className="flex flex-col items-start gap-2 my-auto min-[400px]:px-6">
						<VersionIndicator
							onClick={() => setShowAnnouncementModal(true)}
							className="absolute top-2 right-3 z-10"
						/>
						<div className="flex flex-col gap-4 w-full">
							<RooHero />
							<RooTips />
							{/* Everyone should see their task history if any */}
							{taskHistory.length > 0 && <HistoryPreview />}
						</div>
					</div>
				</div>
			)}

			{!task && showWorktreesInHomeScreen && <WorktreeSelector />}

			{task && (
				<>
					<div className="grow flex" ref={scrollContainerRef}>
						<Virtuoso
							ref={virtuosoRef}
							key={task.ts}
							className="scrollable grow overflow-y-scroll mb-1"
							computeItemKey={computeMessageKey}
							defaultItemHeight={CHAT_DEFAULT_ITEM_HEIGHT}
							increaseViewportBy={CHAT_VIEWPORT_BUFFER}
							data={groupedMessages}
							itemContent={itemContent}
							followOutput={followOutputCallback}
							atBottomStateChange={atBottomStateChangeCallback}
							atBottomThreshold={10}
						/>
					</div>
					<FileChangesPanel clineMessages={messages} taskId={currentTaskId} />
					{areButtonsVisible && (
						<div
							className={`flex h-9 items-center mb-1 px-[15px] ${
								showScrollToBottom ? "opacity-100" : enableButtons ? "opacity-100" : "opacity-50"
							}`}>
							{showScrollToBottom && !hasApprovalButtons ? (
								<>
									<StandardTooltip content={t("chat:scrollToBottom")}>
										<Button
											variant="secondary"
											className={hasLatestCheckpoint ? "flex-1 mr-[6px]" : "flex-[2]"}
											onClick={handleScrollToBottomAndResetCheckpointCursor}>
											<span className="codicon codicon-chevron-down"></span>
										</Button>
									</StandardTooltip>
									{hasLatestCheckpoint && (
										<StandardTooltip content={t("chat:scrollToLatestCheckpoint")}>
											<Button
												variant="secondary"
												className="flex-1 ml-[6px]"
												onClick={handleScrollToLatestCheckpoint}
												aria-label={t("chat:scrollToLatestCheckpoint")}>
												<span className="codicon codicon-history"></span>
											</Button>
										</StandardTooltip>
									)}
								</>
							) : (
								<>
									{showScrollToBottom && (
										<StandardTooltip content={t("chat:scrollToBottom")}>
											<Button
												variant="secondary"
												className="w-9 shrink-0 mr-[6px]"
												onClick={handleScrollToBottomAndResetCheckpointCursor}>
												<span className="codicon codicon-chevron-down"></span>
											</Button>
										</StandardTooltip>
									)}
									{primaryButtonText && (
										<StandardTooltip
											content={
												primaryButtonKey === "chat:retry.title"
													? t("chat:retry.tooltip")
													: primaryButtonKey === "chat:save.title"
														? t("chat:save.tooltip")
														: primaryButtonKey === "chat:approve.title"
															? t("chat:approve.tooltip")
															: primaryButtonKey === "chat:runCommand.title"
																? t("chat:runCommand.tooltip")
																: primaryButtonKey === "chat:startNewTask.title"
																	? t("chat:startNewTask.tooltip")
																	: primaryButtonKey === "chat:resumeTask.title"
																		? t("chat:resumeTask.tooltip")
																		: primaryButtonKey ===
																			  "chat:proceedAnyways.title"
																			? t("chat:proceedAnyways.tooltip")
																			: primaryButtonKey ===
																				  "chat:proceedWhileRunning.title"
																				? t("chat:proceedWhileRunning.tooltip")
																				: primaryButtonText
											}>
											<Button
												variant="primary"
												disabled={!enableButtons}
												className={
													secondaryButtonText
														? "min-w-0 flex-1 mr-[6px]"
														: "min-w-0 flex-[2] mr-0"
												}
												onClick={() => handlePrimaryButtonClick(inputValue, selectedImages)}>
												<span className="min-w-0 truncate">{primaryButtonText}</span>
											</Button>
										</StandardTooltip>
									)}
									{secondaryButtonText && (
										<StandardTooltip
											content={
												secondaryButtonKey === "chat:startNewTask.title"
													? t("chat:startNewTask.tooltip")
													: secondaryButtonKey === "chat:reject.title"
														? t("chat:reject.tooltip")
														: secondaryButtonKey === "chat:terminate.title"
															? t("chat:terminate.tooltip")
															: secondaryButtonKey === "chat:killCommand.title"
																? t("chat:killCommand.tooltip")
																: secondaryButtonText
											}>
											<Button
												variant="secondary"
												disabled={!enableButtons}
												className="min-w-0 flex-1 ml-[6px]"
												onClick={() => handleSecondaryButtonClick(inputValue, selectedImages)}>
												<span className="min-w-0 truncate">{secondaryButtonText}</span>
											</Button>
										</StandardTooltip>
									)}
								</>
							)}
						</div>
					)}
				</>
			)}

			<QueuedMessages
				queue={messageQueue}
				onRemove={(index) => {
					if (messageQueue[index]) {
						vscode.postMessage({ type: "removeQueuedMessage", text: messageQueue[index].id })
					}
				}}
				onUpdate={(index, newText, segments) => {
					if (messageQueue[index]) {
						vscode.postMessage({
							type: "editQueuedMessage",
							payload: {
								id: messageQueue[index].id,
								text: newText,
								images: messageQueue[index].images,
								segments,
							},
						})
					}
				}}
			/>
			{showRetiredProviderWarning && (
				<div className="px-[15px] py-1">
					<WarningRow
						title={t("chat:retiredProvider.title")}
						message={t("chat:retiredProvider.message")}
						actionText={t("chat:retiredProvider.openSettings")}
						onAction={() => vscode.postMessage({ type: "switchTab", tab: "settings" })}
					/>
				</div>
			)}
			<ChatTextArea
				ref={textAreaRef}
				inputValue={inputValue}
				setInputValue={setInputValueFromUser}
				// Generated text replaces the value and authorizes nothing.
				setInputValueGenerated={setInputValueGenerated}
				getInputSegments={getInputSegments}
				setInputValueWithSegments={setInputValueWithSegments}
				sendingDisabled={sendingDisabled || isProfileDisabled}
				selectApiConfigDisabled={sendingDisabled && clineAsk !== "api_req_failed"}
				placeholderText={placeholderText}
				selectedImages={selectedImages}
				setSelectedImages={setSelectedImages}
				onSend={() => handleSendMessage(inputValue, selectedImages)}
				onSelectImages={selectImages}
				shouldDisableImages={shouldDisableImages}
				onHeightChange={() => {
					if (isAtBottomRef.current && scrollPhaseRef.current !== "USER_BROWSING_HISTORY") {
						scrollToBottomAuto()
					}
				}}
				mode={mode}
				setMode={setMode}
				modeShortcutText={modeShortcutText}
				isStreaming={isStreaming}
				onStop={handleStopTask}
				onEnqueueMessage={handleEnqueueCurrentMessage}
			/>

			{isProfileDisabled && (
				<div className="px-3">
					<ProfileViolationWarning />
				</div>
			)}

			<div id="roo-portal" />
		</div>
	)
}

const ChatView = forwardRef(ChatViewComponent)

export default ChatView
