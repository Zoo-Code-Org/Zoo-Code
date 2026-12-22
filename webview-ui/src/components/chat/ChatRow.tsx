import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Trans } from "react-i18next"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import deepEqual from "fast-deep-equal"
import { VSCodeBadge } from "@vscode/webview-ui-toolkit/react"

import type {
	ClineMessage,
	FollowUpData,
	SuggestionItem,
	ClineApiReqInfo,
	ClineAskUseMcpServer,
	ClineSayTool,
	CompletionCheckpoint,
} from "@roo-code/types"

import { COMMAND_OUTPUT_STRING } from "@roo/combineCommandSequences"
import { safeJsonParse } from "@roo/core"

import { useExtensionState } from "@src/context/ExtensionStateContext"
import { ChatRowStaticContext } from "@src/context/ChatRowStaticContext"

function useChatRowStaticState() {
	const staticContext = React.useContext(ChatRowStaticContext)
	if (staticContext !== undefined) {
		return staticContext
	}
	// Fallback for unit tests that mock useExtensionState without mounting ExtensionStateContextProvider.
	// eslint-disable-next-line react-hooks/rules-of-hooks
	return useExtensionState()
}
import { findMatchingResourceOrTemplate } from "@src/utils/mcp"
import { vscode } from "@src/utils/vscode"
import { formatPathTooltip } from "@src/utils/formatPathTooltip"

import { ToolUseBlock, ToolUseBlockHeader } from "../common/ToolUseBlock"
import UpdateTodoListToolBlock from "./UpdateTodoListToolBlock"
import { TodoChangeDisplay } from "./TodoChangeDisplay"
import CodeAccordion, { getFileDisplayInfo } from "../common/CodeAccordion"
import MarkdownBlock from "../common/MarkdownBlock"
import { ReasoningBlock } from "./ReasoningBlock"
import Thumbnails from "../common/Thumbnails"
import ImageBlock from "../common/ImageBlock"
import ErrorRow from "./ErrorRow"
import WarningRow from "./WarningRow"

import McpResourceRow from "../mcp/McpResourceRow"

import { Mention } from "./Mention"
import { isShowableTimestamp, MessageTimestamp } from "./MessageTimestamp"
import { CheckpointSaved } from "./checkpoints/CheckpointSaved"
import { FollowUpSuggest } from "./FollowUpSuggest"
import { BatchFilePermission } from "./BatchFilePermission"
import { BatchDiffApproval } from "./BatchDiffApproval"
import { ProgressIndicator } from "./ProgressIndicator"
import { Markdown } from "./Markdown"
import { CommandExecution } from "./CommandExecution"
import { CommandExecutionError } from "./CommandExecutionError"
import { AutoApprovedRequestLimitWarning } from "./AutoApprovedRequestLimitWarning"
import { InProgressRow, CondensationResultRow, CondensationErrorRow, TruncationResultRow } from "./context-management"
import { InstructionRefreshWarningRow } from "./InstructionRefreshWarningRow"
import CodebaseSearchResultsDisplay from "./CodebaseSearchResultsDisplay"
import { appendImages } from "@src/utils/imageUtils"
import { McpExecution } from "./McpExecution"
import { ChatTextArea } from "./ChatTextArea"
import { MAX_IMAGES_PER_MESSAGE } from "./constants"
import { useSelectedModel } from "../ui/hooks/useSelectedModel"
import {
	BookOpen,
	Eye,
	FileDiff,
	Image as ImageIcon,
	ListTree,
	Undo2,
	ChevronRight,
	MessageCircleQuestionMark,
	SquareArrowOutUpRight,
	FileCode2,
	PocketKnife,
	FolderTree,
	SquareTerminal,
	Repeat2,
	Split,
	ArrowRight,
	Check,
	OctagonX,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { PathTooltip } from "../ui/PathTooltip"
import { OpenMarkdownPreviewButton } from "./OpenMarkdownPreviewButton"
import { CopyIconButton } from "../common/CopyIconButton"
import { SeeNewChangesButtons } from "./SeeNewChangesButtons"
import { BrowserActionToolBlock } from "./BrowserActionToolBlock"
import { ExtraToolBlock, EXTRA_TOOL_KINDS } from "./ExtraToolBlock"
import { OutsideWorkspaceBadge } from "./OutsideWorkspaceBadge"
import { MessageModificationConfirmationDialog } from "./MessageModificationConfirmationDialog"

// Helper function to get previous todos before a specific message
function getPreviousTodos(messages: ClineMessage[], currentMessageTs: number): any[] {
	// Find the previous updateTodoList message before the current one
	const previousUpdateIndex = messages
		.slice()
		.reverse()
		.findIndex((msg) => {
			if (msg.ts >= currentMessageTs) return false
			if (msg.type === "ask" && msg.ask === "tool") {
				try {
					const tool = JSON.parse(msg.text || "{}")
					return tool.tool === "updateTodoList"
				} catch {
					return false
				}
			}
			return false
		})

	if (previousUpdateIndex !== -1) {
		const previousMessage = messages.slice().reverse()[previousUpdateIndex]
		try {
			const tool = JSON.parse(previousMessage.text || "{}")
			return tool.todos || []
		} catch {
			return []
		}
	}

	// If no previous updateTodoList message, return empty array
	return []
}

function isNewTaskMessage(message: ClineMessage): boolean {
	return message.ask === "tool" && safeJsonParse<ClineSayTool>(message.text)?.tool === "newTask"
}

function getLinkedChildTaskId(
	message: ClineMessage,
	messages: ClineMessage[],
	childIds: string[],
	completedByChildId?: string,
): string | undefined {
	if (message.childTaskId) return message.childTaskId

	const messageIndex = messages.findIndex((candidate) => candidate.ts === message.ts)
	if (messageIndex < 0) return undefined

	const precedingNewTasks = messages.slice(0, messageIndex + 1).filter(isNewTaskMessage)
	const newTask = precedingNewTasks.at(-1)
	if (newTask?.childTaskId) return newTask.childTaskId

	// Only subtask_result rows pass completedByChildId; it beats positional guesses after rejected legacy asks.
	if (
		completedByChildId &&
		!messages.slice(messageIndex + 1).some((candidate) => candidate.say === "subtask_result")
	) {
		return completedByChildId
	}

	const childTaskId = childIds[precedingNewTasks.length - 1]
	// Rejected asks must not borrow a child explicitly assigned to another approval.
	const isAssignedToAnotherAsk = messages.some(
		(candidate) => isNewTaskMessage(candidate) && candidate.childTaskId === childTaskId,
	)
	return isAssignedToAnotherAsk ? undefined : childTaskId
}

interface CompactReadFileRowProps {
	path?: string
	content?: string
	reason?: string
	startLine?: number
	verb: string
}

function normalizeFileOpenTarget(filePath?: string): string | undefined {
	if (!filePath) {
		return undefined
	}
	return filePath.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(filePath) || filePath.startsWith("./")
		? filePath
		: `./${filePath}`
}

const CompactReadFileRow = ({ path, content, reason, startLine, verb }: CompactReadFileRowProps) => {
	const { fileName, fileIconUrl } = getFileDisplayInfo(path)
	const lineSuffix = startLine ? `#L${startLine}` : ""
	const openTarget = content && !content.includes("\n") ? content : normalizeFileOpenTarget(path)
	return (
		<div
			onClick={() => {
				if (!openTarget) {
					return
				}
				vscode.postMessage({
					type: "openFile",
					text: openTarget,
					values: startLine ? { line: startLine } : undefined,
				})
			}}
			className="group flex items-center gap-2 rounded-lg px-2 py-0.5 text-[13px] text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground cursor-pointer select-none transition-colors">
			<span className="w-[88px] shrink-0 text-[12px] text-vscode-descriptionForeground/80 truncate">{verb}</span>
			{fileIconUrl ? (
				<img src={fileIconUrl} alt="" className="size-3.5 shrink-0" />
			) : (
				<FileCode2 className="size-3.5 shrink-0 opacity-75" />
			)}
			<PathTooltip content={formatPathTooltip(path, reason)}>
				<div className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
					<span className="truncate font-medium text-vscode-foreground/90">
						{fileName || formatPathTooltip(path, reason)}
					</span>
					{lineSuffix && (
						<span className="shrink-0 font-mono text-[11px] text-vscode-descriptionForeground/80">
							{lineSuffix}
						</span>
					)}
				</div>
			</PathTooltip>
			{openTarget && (
				<SquareArrowOutUpRight
					className="size-3.5 shrink-0 text-vscode-descriptionForeground opacity-0 group-hover:opacity-100 transition-opacity"
					aria-hidden
				/>
			)}
		</div>
	)
}

interface CompactExpandableToolRowProps {
	icon: React.ReactNode
	label: React.ReactNode
	isExpanded: boolean
	onToggle: () => void
	accordionProps: React.ComponentProps<typeof CodeAccordion>
}

const CompactExpandableToolRow = ({
	icon,
	label,
	isExpanded,
	onToggle,
	accordionProps,
	onJumpToFile,
	onOpenDiff,
	openFileLabel,
	openDiffLabel,
}: CompactExpandableToolRowProps & {
	onJumpToFile?: () => void
	onOpenDiff?: () => void
	openFileLabel?: string
	openDiffLabel?: string
}) => (
	<div className="flex flex-col gap-1">
		<div
			onClick={onToggle}
			className="group flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground cursor-pointer select-none transition-colors">
			{icon}
			<div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">{label}</div>
			{onOpenDiff && (
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation()
						onOpenDiff()
					}}
					aria-label={openDiffLabel}
					title={openDiffLabel}
					className="inline-flex h-5 shrink-0 items-center gap-1 rounded-md border border-vscode-panel-border/80 bg-vscode-foreground/[0.06] px-1.5 text-[11px] font-medium text-vscode-foreground opacity-70 group-hover:opacity-100 hover:bg-vscode-foreground/[0.12] cursor-pointer transition-opacity">
					<FileDiff className="size-3 shrink-0" aria-hidden />
					<span>{openDiffLabel}</span>
				</button>
			)}
			{onJumpToFile && (
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation()
						onJumpToFile()
					}}
					aria-label={openFileLabel}
					title={openFileLabel}
					className="inline-flex size-5 shrink-0 items-center justify-center rounded border-0 bg-transparent text-vscode-descriptionForeground opacity-70 group-hover:opacity-100 hover:bg-vscode-foreground/10 hover:text-vscode-foreground cursor-pointer transition-opacity">
					<SquareArrowOutUpRight className="size-3.5" aria-hidden />
				</button>
			)}
			<ChevronRight
				className={cn(
					"size-3.5 shrink-0 opacity-50 transition-transform duration-150 group-hover:opacity-100",
					!onOpenDiff && !onJumpToFile && "ml-auto",
					isExpanded && "rotate-90 opacity-90",
				)}
			/>
		</div>
		{isExpanded && (
			<div className="pl-5">
				<CodeAccordion {...accordionProps} />
			</div>
		)}
	</div>
)

function buildCompactFileActionProps(
	tool: ClineSayTool,
	t: (key: string, options?: Record<string, unknown>) => string,
	options: {
		messageTs: number
		messageId?: string
		diffCode: string
		isLoading?: boolean
		isExpanded: boolean
		onToggle: () => void
		onJumpToFile?: () => void
		onOpenDiff?: () => void
	},
) {
	const { fileName, fileIconUrl } = getFileDisplayInfo(tool.path)
	const isCreated = tool.tool === "newFileCreated"
	const statusLabel = isCreated
		? t("chat:fileChangesInConversation.status.created", { defaultValue: "Created" })
		: t("chat:fileChangesInConversation.status.edited", { defaultValue: "Edited" })

	return {
		icon: (
			<span
				className={cn(
					"w-[88px] shrink-0 text-[12px] truncate",
					isCreated ? "text-vscode-charts-green" : "text-vscode-descriptionForeground/80",
				)}>
				{statusLabel}
			</span>
		),
		label: (
			<PathTooltip content={formatPathTooltip(tool.path)}>
				<div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
					{fileIconUrl ? (
						<img src={fileIconUrl} alt="" className="size-3.5 shrink-0" />
					) : (
						<FileCode2 className="size-3.5 shrink-0 opacity-75" />
					)}
					<span className="min-w-0 truncate font-medium text-vscode-foreground/90">
						{fileName || formatPathTooltip(tool.path)}
					</span>
					{tool.diffStats && (tool.diffStats.added > 0 || tool.diffStats.removed > 0) && (
						<span className="flex shrink-0 items-center gap-1.5 text-[11px] font-medium tabular-nums">
							<span className="text-vscode-charts-green">+{tool.diffStats.added}</span>
							<span className="text-vscode-charts-red">-{tool.diffStats.removed}</span>
						</span>
					)}
				</div>
			</PathTooltip>
		),
		isExpanded: options.isExpanded,
		onToggle: options.onToggle,
		onJumpToFile: options.onJumpToFile,
		onOpenDiff: options.onOpenDiff,
		openFileLabel: tool.path ? t("chat:codeAccordion.openFileAriaLabel", { path: tool.path }) : undefined,
		openDiffLabel: t("chat:fileChangesInConversation.openDiff", { defaultValue: "Open diff in editor" }),
		accordionProps: {
			path: tool.path,
			code: options.diffCode,
			language: "diff",
			isLoading: options.isLoading,
			isExpanded: options.isExpanded,
			onToggleExpand: options.onToggle,
			onJumpToFile: options.onJumpToFile,
			onOpenDiff: options.onOpenDiff,
			openDiffLabel: t("chat:fileChangesInConversation.openDiff", { defaultValue: "Open diff in editor" }),
			diffStats: tool.diffStats,
		},
	}
}

interface ChatRowProps {
	message: ClineMessage
	lastModifiedMessage?: ClineMessage
	isExpanded: boolean
	isLast: boolean
	isStreaming: boolean
	onToggleExpand: (ts: number) => void
	onHeightChange: (isTaller: boolean) => void
	onSuggestionClick?: (suggestion: SuggestionItem, event?: React.MouseEvent) => void
	onBatchFileResponse?: (response: { [key: string]: boolean }) => void
	onFollowUpUnmount?: () => void
	isFollowUpAnswered?: boolean
	isFollowUpAutoApprovalPaused?: boolean
	editable?: boolean
	hasCheckpoint?: boolean
	completionCheckpoint?: CompletionCheckpoint
	onJumpToPreviousCheckpoint?: () => void
	inStepGroup?: boolean
	hasPendingApproval?: boolean
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
interface ChatRowContentProps extends Omit<ChatRowProps, "onHeightChange" | "inStepGroup"> {}

const ChatRow = memo(
	(props: ChatRowProps) => {
		const { isLast, onHeightChange, message, inStepGroup = false } = props
		const rowRef = useRef<HTMLDivElement>(null)
		const prevHeightRef = useRef(0)

		useEffect(() => {
			const el = rowRef.current
			if (!isLast || !el || typeof ResizeObserver === "undefined") {
				return
			}

			const reportHeight = (nextHeight: number) => {
				if (!nextHeight || nextHeight === Infinity || nextHeight === prevHeightRef.current) {
					return
				}
				const isInitialRender = prevHeightRef.current === 0
				if (!isInitialRender) {
					onHeightChange(nextHeight > prevHeightRef.current)
				}
				prevHeightRef.current = nextHeight
			}

			reportHeight(el.getBoundingClientRect().height)

			const observer = new ResizeObserver((entries) => {
				const entry = entries[0]
				if (!entry) {
					return
				}
				reportHeight(entry.contentRect.height)
			})
			observer.observe(el)

			return () => observer.disconnect()
		}, [isLast, onHeightChange, message.ts])

		// we cannot return null as virtuoso does not support it, so we use a separate visibleMessages array to filter out messages that should not be rendered
		return (
			<div ref={rowRef} className={inStepGroup ? "px-0.5 py-0.5" : "px-[15px] py-[10px]"}>
				<ChatRowContent {...props} />
			</div>
		)
	},
	// memo does shallow comparison of props, so we need to do deep comparison of arrays/objects whose properties might change
	deepEqual,
)

export default ChatRow

const TodoListToolRow = memo(({ messageTs, todos }: { messageTs: number; todos: any[] }) => {
	const { clineMessages } = useExtensionState()
	const previousTodos = useMemo(() => getPreviousTodos(clineMessages, messageTs), [clineMessages, messageTs])
	return <TodoChangeDisplay previousTodos={previousTodos} newTodos={todos} />
})

const NewTaskToolRow = memo(({ message, tool }: { message: ClineMessage; tool: ClineSayTool }) => {
	const { t } = useAppTranslation()
	const { clineMessages, currentTaskItem } = useExtensionState()
	const childTaskId = getLinkedChildTaskId(message, clineMessages, currentTaskItem?.childIds ?? [])
	const currentMessageIndex = clineMessages.findIndex((msg) => msg.ts === message.ts)
	const nextMessage = currentMessageIndex >= 0 ? clineMessages[currentMessageIndex + 1] : undefined
	const isFollowedBySubtaskResult = nextMessage?.type === "say" && nextMessage?.say === "subtask_result"
	const [isExpanded, setIsExpanded] = useState(message.isAnswered !== true)

	if (message.isAnswered === true) {
		return (
			<div className="flex flex-col gap-1">
				<div
					onClick={() => setIsExpanded((prev) => !prev)}
					className="group flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground cursor-pointer select-none transition-colors">
					<Split className="size-3.5 shrink-0 opacity-75" />
					<span className="min-w-0 flex-1 truncate">
						<Trans
							t={t}
							i18nKey="chat:subtasks.wantsToCreate"
							components={{ code: <code className="font-mono text-xs">{tool.mode}</code> }}
							values={{ mode: tool.mode }}
						/>
					</span>
					{childTaskId && !isFollowedBySubtaskResult && (
						<button
							type="button"
							className="inline-flex shrink-0 items-center gap-1 rounded border-0 bg-transparent px-1.5 py-0.5 text-xs text-vscode-textLink-foreground hover:underline cursor-pointer"
							onClick={(e) => {
								e.stopPropagation()
								vscode.postMessage({ type: "showTaskWithId", text: childTaskId })
							}}>
							{t("chat:subtasks.goToSubtask")}
							<ArrowRight className="size-3" />
						</button>
					)}
					<ChevronRight
						className={cn(
							"size-3.5 shrink-0 opacity-50 transition-transform duration-150 group-hover:opacity-100",
							isExpanded && "rotate-90 opacity-90",
						)}
					/>
				</div>
				{isExpanded && tool.content && (
					<div className="ml-5 rounded-xl border border-vscode-panel-border/60 bg-vscode-foreground/[0.02] px-3 py-2 text-xs text-vscode-descriptionForeground">
						<MarkdownBlock markdown={tool.content} />
					</div>
				)}
			</div>
		)
	}

	return (
		<div className="rounded-xl border border-vscode-panel-border/75 bg-vscode-foreground/[0.02] px-3 py-2.5">
			<div className="flex items-center gap-2 mb-1.5 text-[13px] font-medium text-vscode-foreground">
				<Split className="size-4 shrink-0 opacity-80" />
				<span>
					<Trans
						t={t}
						i18nKey="chat:subtasks.wantsToCreate"
						components={{ code: <code>{tool.mode}</code> }}
						values={{ mode: tool.mode }}
					/>
				</span>
			</div>
			<div className="text-xs text-vscode-descriptionForeground">
				<MarkdownBlock markdown={tool.content} />
				{childTaskId && !isFollowedBySubtaskResult && (
					<button
						className="cursor-pointer flex gap-1 items-center mt-2 text-xs text-vscode-textLink-foreground hover:underline font-normal"
						onClick={() => vscode.postMessage({ type: "showTaskWithId", text: childTaskId })}>
						{t("chat:subtasks.goToSubtask")}
						<ArrowRight className="size-3" />
					</button>
				)}
			</div>
		</div>
	)
})

const SubtaskResultRow = memo(({ message }: { message: ClineMessage }) => {
	const { t } = useAppTranslation()
	const { clineMessages, currentTaskItem } = useExtensionState()
	const completedChildTaskId = getLinkedChildTaskId(
		message,
		clineMessages,
		currentTaskItem?.childIds ?? [],
		currentTaskItem?.completedByChildId,
	)
	const [isExpanded, setIsExpanded] = useState((message.text?.length ?? 0) <= 280)

	return (
		<div className="rounded-xl border border-vscode-panel-border/75 bg-vscode-foreground/[0.02] px-3 py-2">
			<div
				onClick={() => setIsExpanded((prev) => !prev)}
				className="group flex items-center gap-1.5 text-[13px] font-medium text-vscode-foreground cursor-pointer select-none">
				<Check className="size-3.5 shrink-0 text-vscode-charts-green" />
				<span className="min-w-0 flex-1 truncate">{t("chat:subtasks.resultContent")}</span>
				{completedChildTaskId && (
					<button
						type="button"
						className="inline-flex shrink-0 items-center gap-1 rounded border-0 bg-transparent px-1.5 py-0.5 text-xs text-vscode-textLink-foreground hover:underline font-normal cursor-pointer"
						onClick={(e) => {
							e.stopPropagation()
							vscode.postMessage({ type: "showTaskWithId", text: completedChildTaskId })
						}}>
						{t("chat:subtasks.goToSubtask")}
						<ArrowRight className="size-3" />
					</button>
				)}
				<ChevronRight
					className={cn(
						"size-3.5 shrink-0 text-vscode-descriptionForeground opacity-60 transition-transform duration-150 group-hover:opacity-100",
						isExpanded && "rotate-90 opacity-100",
					)}
				/>
			</div>
			{isExpanded && message.text && (
				<div className="mt-1.5 border-t border-vscode-panel-border/50 pt-1.5 text-xs text-vscode-descriptionForeground">
					<MarkdownBlock markdown={message.text} />
				</div>
			)}
		</div>
	)
})

const UserFeedbackEditArea = memo(
	({
		editedContent,
		setEditedContent,
		placeholderText,
		editImages,
		setEditImages,
		onSend,
		onSelectImages,
		onCancel,
	}: {
		editedContent: string
		setEditedContent: React.Dispatch<React.SetStateAction<string>>
		placeholderText: string
		editImages: string[]
		setEditImages: React.Dispatch<React.SetStateAction<string[]>>
		onSend: () => void
		onSelectImages: () => void
		onCancel: () => void
	}) => {
		const { apiConfiguration } = useChatRowStaticState()
		const { info: model } = useSelectedModel(apiConfiguration)
		return (
			<div className="flex flex-col gap-2">
				<ChatTextArea
					inputValue={editedContent}
					setInputValue={setEditedContent}
					sendingDisabled={false}
					selectApiConfigDisabled={true}
					placeholderText={placeholderText}
					selectedImages={editImages}
					setSelectedImages={setEditImages}
					onSend={onSend}
					onSelectImages={onSelectImages}
					shouldDisableImages={!model?.supportsImages}
					isEditMode={true}
					onCancel={onCancel}
				/>
			</div>
		)
	},
)

export const ChatRowContent = ({
	message,
	lastModifiedMessage,
	isExpanded,
	isLast,
	isStreaming,
	onToggleExpand,
	onSuggestionClick,
	onFollowUpUnmount,
	onBatchFileResponse,
	isFollowUpAnswered,
	isFollowUpAutoApprovalPaused,
	completionCheckpoint,
	onJumpToPreviousCheckpoint,
	hasPendingApproval = true,
}: ChatRowContentProps) => {
	const { t } = useAppTranslation()

	const { mcpServers, alwaysAllowMcp, currentCheckpoint, enableCheckpoints, cwd, timeFormat, dateFormat } =
		useChatRowStaticState()
	const isNoProject = cwd === ""
	const [isEditing, setIsEditing] = useState(false)
	const [editedContent, setEditedContent] = useState("")
	const [editImages, setEditImages] = useState<string[]>([])
	const [confirmRevertOpen, setConfirmRevertOpen] = useState(false)

	// Handle message events for image selection during edit mode
	useEffect(() => {
		const handleMessage = (event: MessageEvent) => {
			const msg = event.data
			if (msg.type === "selectedImages" && msg.context === "edit" && msg.messageTs === message.ts && isEditing) {
				setEditImages((prevImages) => appendImages(prevImages, msg.images, MAX_IMAGES_PER_MESSAGE))
			}
		}

		window.addEventListener("message", handleMessage)
		return () => window.removeEventListener("message", handleMessage)
	}, [isEditing, message.ts])

	// Memoized callback to prevent re-renders caused by inline arrow functions.
	const handleToggleExpand = useCallback(() => {
		onToggleExpand(message.ts)
	}, [onToggleExpand, message.ts])

	// Handle edit button click
	const handleEditClick = useCallback(() => {
		setIsEditing(true)
		setEditedContent(message.text || "")
		setEditImages(message.images || [])
		// Edit mode is now handled entirely in the frontend
		// No need to notify the backend
	}, [message.text, message.images])

	// Handle cancel edit
	const handleCancelEdit = useCallback(() => {
		setIsEditing(false)
		setEditedContent(message.text || "")
		setEditImages(message.images || [])
	}, [message.text, message.images])

	// Handle save edit
	const handleSaveEdit = useCallback(() => {
		setIsEditing(false)
		// Send edited message to backend
		vscode.postMessage({
			type: "submitEditedMessage",
			value: message.ts,
			editedMessageContent: editedContent,
			images: editImages,
		})
	}, [message.ts, editedContent, editImages])

	// Handle image selection for editing
	const handleSelectImages = useCallback(() => {
		vscode.postMessage({ type: "selectImages", context: "edit", messageTs: message.ts })
	}, [message.ts])

	const [cost, apiReqCancelReason, apiReqStreamingFailedMessage] = useMemo(() => {
		if (message.text !== null && message.text !== undefined && message.say === "api_req_started") {
			const info = safeJsonParse<ClineApiReqInfo>(message.text)
			return [info?.cost, info?.cancelReason, info?.streamingFailedMessage]
		}

		return [undefined, undefined, undefined]
	}, [message.text, message.say])

	// When resuming task, last won't be api_req_failed but a resume_task
	// message, so api_req_started will show loading spinner. That's why we just
	// remove the last api_req_started that failed without streaming anything.
	const apiRequestFailedMessage =
		isLast && lastModifiedMessage?.ask === "api_req_failed" // if request is retried then the latest message is a api_req_retried
			? lastModifiedMessage?.text
			: undefined

	const isCommandExecuting =
		isLast && lastModifiedMessage?.ask === "command" && lastModifiedMessage?.text?.includes(COMMAND_OUTPUT_STRING)

	const isMcpServerResponding = isLast && lastModifiedMessage?.say === "mcp_server_request_started"

	const type = message.type === "ask" ? message.ask : message.say

	const normalColor = "var(--vscode-foreground)"
	const errorColor = "var(--vscode-errorForeground)"
	const successColor = "var(--vscode-charts-green)"
	const cancelledColor = "var(--vscode-descriptionForeground)"

	const [icon, title] = useMemo(() => {
		switch (type) {
			case "error":
			case "mistake_limit_reached":
				return [null, null] // These will be handled by ErrorRow component
			case "command":
				if (message.autoApprovalDecision === "deny") {
					return [
						<OctagonX key="denied-icon" className="size-4 text-vscode-errorForeground" />,
						<span key="denied-title" className="font-bold text-vscode-errorForeground">
							{t("chat:commandExecution.denied")}
						</span>,
					]
				}
				return [
					isCommandExecuting ? <ProgressIndicator /> : <SquareTerminal className="size-4" />,
					<span
						key="command-title"
						className="inline-flex flex-wrap items-center gap-2"
						style={{ color: normalColor, fontWeight: "bold" }}>
						<span>{t("chat:commandExecution.running")}</span>
						{!isCommandExecuting && !message.isAnswered && isNoProject && <OutsideWorkspaceBadge />}
					</span>,
				]
			case "use_mcp_server":
				const mcpServerUse = safeJsonParse<ClineAskUseMcpServer>(message.text)
				if (mcpServerUse === undefined) {
					return [null, null]
				}
				return [
					isMcpServerResponding ? (
						<ProgressIndicator />
					) : (
						<span
							className="codicon codicon-server"
							style={{ color: normalColor, marginBottom: "-1.5px" }}></span>
					),
					<span style={{ color: normalColor, fontWeight: "bold" }}>
						{mcpServerUse.type === "use_mcp_tool"
							? t("chat:mcp.wantsToUseTool", { serverName: mcpServerUse.serverName })
							: t("chat:mcp.wantsToAccessResource", { serverName: mcpServerUse.serverName })}
					</span>,
				]
			case "completion_result":
				return [
					<span
						className="codicon codicon-check"
						style={{ color: successColor, marginBottom: "-1.5px" }}></span>,
					<span style={{ color: successColor, fontWeight: "bold" }}>{t("chat:taskCompleted")}</span>,
				]
			case "api_req_rate_limit_wait":
				return []
			case "api_req_retry_delayed":
				return []
			case "api_req_started":
				const getIconSpan = (iconName: string, color: string) => (
					<div
						style={{
							width: 16,
							height: 16,
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
						}}>
						<span
							className={`codicon codicon-${iconName}`}
							style={{ color, fontSize: 16, marginBottom: "-1.5px" }}
						/>
					</div>
				)
				return [
					apiReqCancelReason !== null && apiReqCancelReason !== undefined ? (
						apiReqCancelReason === "user_cancelled" ? (
							getIconSpan("error", cancelledColor)
						) : (
							getIconSpan("error", errorColor)
						)
					) : cost !== null && cost !== undefined ? (
						getIconSpan("arrow-swap", normalColor)
					) : apiRequestFailedMessage ? (
						getIconSpan("error", errorColor)
					) : isLast ? (
						<ProgressIndicator />
					) : (
						getIconSpan("arrow-swap", normalColor)
					),
					apiReqCancelReason !== null && apiReqCancelReason !== undefined ? (
						apiReqCancelReason === "user_cancelled" ? (
							<span style={{ color: normalColor, fontWeight: "bold" }}>
								{t("chat:apiRequest.cancelled")}
							</span>
						) : (
							<span style={{ color: errorColor, fontWeight: "bold" }}>
								{t("chat:apiRequest.streamingFailed")}
							</span>
						)
					) : cost !== null && cost !== undefined ? (
						<span style={{ color: normalColor }}>{t("chat:apiRequest.title")}</span>
					) : apiRequestFailedMessage ? (
						<span style={{ color: errorColor }}>{t("chat:apiRequest.failed")}</span>
					) : (
						<span style={{ color: normalColor }}>{t("chat:apiRequest.streaming")}</span>
					),
				]
			case "followup":
				return [
					<MessageCircleQuestionMark className="w-4 shrink-0" />,
					<span style={{ color: normalColor, fontWeight: "bold" }}>{t("chat:questions.hasQuestion")}</span>,
				]
			default:
				return [null, null]
		}
	}, [
		type,
		isCommandExecuting,
		message,
		isMcpServerResponding,
		apiReqCancelReason,
		cost,
		apiRequestFailedMessage,
		isNoProject,
		t,
		isLast,
	])

	const headerStyle: React.CSSProperties = {
		display: "flex",
		alignItems: "center",
		gap: "10px",
		cursor: "default",
		marginBottom: "10px",
		wordBreak: "break-word",
	}

	const tool = useMemo(
		() => (message.ask === "tool" ? safeJsonParse<ClineSayTool>(message.text) : null),
		[message.ask, message.text],
	)

	// Unified diff content (provided by backend when relevant)
	const unifiedDiff = useMemo(() => {
		if (!tool) return undefined
		return (tool.content ?? tool.diff) as string | undefined
	}, [tool])

	const targetFilePath = useMemo(() => normalizeFileOpenTarget(tool?.path), [tool?.path])

	const onJumpToFile = useMemo(() => {
		if (!targetFilePath) {
			return undefined
		}
		return () => vscode.postMessage({ type: "openFile", text: targetFilePath })
	}, [targetFilePath])

	const onOpenFileDiff = useMemo(() => {
		if (!targetFilePath || (!unifiedDiff && !tool?.diff && !tool?.content)) {
			return undefined
		}
		return () =>
			vscode.postMessage({
				type: "openFileDiff",
				text: targetFilePath,
				messageTs: message.ts,
				messageId: message.messageId,
			})
	}, [targetFilePath, unifiedDiff, tool, message.ts, message.messageId])

	const followUpData = useMemo(() => {
		if (message.type === "ask" && message.ask === "followup" && !message.partial) {
			return safeJsonParse<FollowUpData>(message.text)
		}
		return null
	}, [message.type, message.ask, message.partial, message.text])

	if (tool) {
		const toolIcon = (name: string) => (
			<span
				className={`codicon codicon-${name}`}
				style={{ color: "var(--vscode-foreground)", marginBottom: "-1.5px" }}></span>
		)

		const outsideWorkspaceBadge = (show?: boolean, isProtected?: boolean) =>
			show && !isProtected ? <OutsideWorkspaceBadge /> : null

		switch (tool.tool as string) {
			case "editedExistingFile":
			case "appliedDiff":
			case "newFileCreated":
			case "searchAndReplace":
			case "search_and_replace":
			case "search_replace":
			case "edit":
			case "edit_file":
			case "apply_patch":
			case "apply_diff":
				// Check if this is a batch diff request
				if (message.type === "ask" && tool.batchDiffs && Array.isArray(tool.batchDiffs)) {
					return (
						<>
							<div style={headerStyle}>
								<FileDiff className="w-4 shrink-0" />
								<span style={{ fontWeight: "bold" }}>
									{t("chat:fileOperations.wantsToApplyBatchChanges")}
								</span>
								{outsideWorkspaceBadge(tool.isOutsideWorkspace)}
							</div>
							<BatchDiffApproval files={tool.batchDiffs} ts={message.ts} />
						</>
					)
				}

				// Regular single file diff
				if (
					message.isAnswered === true ||
					Boolean(message.partial) ||
					(!hasPendingApproval && message.autoApprovalDecision !== "deny")
				) {
					return (
						<CompactExpandableToolRow
							{...buildCompactFileActionProps(tool, t, {
								messageTs: message.ts,
								messageId: message.messageId,
								diffCode: unifiedDiff ?? tool.content ?? tool.diff ?? "",
								isLoading: message.partial,
								isExpanded,
								onToggle: handleToggleExpand,
								onJumpToFile,
								onOpenDiff: onOpenFileDiff,
							})}
						/>
					)
				}

				return (
					<>
						<div style={headerStyle}>
							{tool.isProtected ? (
								<span
									className="codicon codicon-lock"
									style={{ color: "var(--vscode-editorWarning-foreground)", marginBottom: "-1.5px" }}
								/>
							) : (
								toolIcon("diff")
							)}
							<span style={{ fontWeight: "bold" }}>
								{tool.isProtected
									? t("chat:fileOperations.wantsToEditProtected")
									: tool.isOutsideWorkspace
										? t("chat:fileOperations.wantsToEditOutsideWorkspace")
										: t("chat:fileOperations.wantsToEdit")}
							</span>
							{outsideWorkspaceBadge(tool.isOutsideWorkspace, tool.isProtected)}
						</div>
						<div className="pl-6">
							<CodeAccordion
								path={tool.path}
								code={unifiedDiff ?? tool.content ?? tool.diff ?? ""}
								language="diff"
								progressStatus={message.progressStatus}
								isLoading={message.partial}
								isExpanded={isExpanded}
								onToggleExpand={handleToggleExpand}
								onJumpToFile={onJumpToFile}
								onOpenDiff={onOpenFileDiff}
								openDiffLabel={t("chat:fileChangesInConversation.openDiff", {
									defaultValue: "Open diff in editor",
								})}
								diffStats={tool.diffStats}
							/>
						</div>
					</>
				)
			case "insertContent":
				if (
					message.isAnswered === true ||
					Boolean(message.partial) ||
					(!hasPendingApproval && message.autoApprovalDecision !== "deny")
				) {
					return (
						<CompactExpandableToolRow
							{...buildCompactFileActionProps(tool, t, {
								messageTs: message.ts,
								messageId: message.messageId,
								diffCode: unifiedDiff ?? tool.diff ?? "",
								isLoading: message.partial,
								isExpanded,
								onToggle: handleToggleExpand,
								onJumpToFile,
								onOpenDiff: onOpenFileDiff,
							})}
						/>
					)
				}
				return (
					<>
						<div style={headerStyle}>
							{tool.isProtected ? (
								<span
									className="codicon codicon-lock"
									style={{ color: "var(--vscode-editorWarning-foreground)", marginBottom: "-1.5px" }}
								/>
							) : (
								toolIcon("insert")
							)}
							<span style={{ fontWeight: "bold" }}>
								{tool.isProtected
									? t("chat:fileOperations.wantsToEditProtected")
									: tool.isOutsideWorkspace
										? t("chat:fileOperations.wantsToEditOutsideWorkspace")
										: tool.lineNumber === 0
											? t("chat:fileOperations.wantsToInsertAtEnd")
											: t("chat:fileOperations.wantsToInsertWithLineNumber", {
													lineNumber: tool.lineNumber,
												})}
							</span>
							{outsideWorkspaceBadge(tool.isOutsideWorkspace, tool.isProtected)}
						</div>
						<div className="pl-6">
							<CodeAccordion
								path={tool.path}
								code={unifiedDiff ?? tool.diff}
								language="diff"
								progressStatus={message.progressStatus}
								isLoading={message.partial}
								isExpanded={isExpanded}
								onToggleExpand={handleToggleExpand}
								onJumpToFile={onJumpToFile}
								onOpenDiff={onOpenFileDiff}
								openDiffLabel={t("chat:fileChangesInConversation.openDiff", {
									defaultValue: "Open diff in editor",
								})}
								diffStats={tool.diffStats}
							/>
						</div>
					</>
				)
			case "codebaseSearch": {
				return (
					<div
						className={cn(
							message.isAnswered === true
								? "flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground"
								: "flex items-center gap-2.5 mb-2.5 font-bold",
						)}>
						{toolIcon("search")}
						<span className="min-w-0 truncate">
							{tool.path ? (
								<Trans
									t={t}
									i18nKey="chat:codebaseSearch.wantsToSearchWithPath"
									components={{ code: <code></code> }}
									values={{ query: tool.query, path: tool.path }}
								/>
							) : (
								<Trans
									t={t}
									i18nKey="chat:codebaseSearch.wantsToSearch"
									components={{ code: <code></code> }}
									values={{ query: tool.query }}
								/>
							)}
						</span>
					</div>
				)
			}
			case "updateTodoList" as any: {
				const todos = (tool as any).todos || []
				return <TodoListToolRow messageTs={message.ts} todos={todos} />
			}
			case "readFile":
				// Check if this is a batch file permission request
				const isBatchRequest = message.type === "ask" && tool.batchFiles && Array.isArray(tool.batchFiles)

				if (isBatchRequest) {
					if (message.isAnswered === true) {
						const batchFiles = tool.batchFiles || []
						return (
							<div className="flex flex-col gap-0.5">
								<div className="flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground">
									<Eye className="w-4 shrink-0" />
									<span>{t("chat:fileOperations.wantsToReadMultiple")}</span>
									{outsideWorkspaceBadge(batchFiles.some((file) => file.isOutsideWorkspace))}
								</div>
								<div className="ml-4 flex flex-col gap-0.5 border-l border-vscode-panel-border/60 pl-1.5">
									{batchFiles.map((file, index) => (
										<CompactReadFileRow
											key={`${file.path}-${index}-${message.ts}`}
											path={file.path}
											content={file.content}
											reason={file.lineSnippet}
											verb={t("chat:fileOperations.didRead")}
										/>
									))}
								</div>
							</div>
						)
					}

					return (
						<>
							<div style={headerStyle}>
								<Eye className="w-4 shrink-0" />
								<span style={{ fontWeight: "bold" }}>
									{t("chat:fileOperations.wantsToReadMultiple")}
								</span>
								{outsideWorkspaceBadge((tool.batchFiles || []).some((file) => file.isOutsideWorkspace))}
							</div>
							<BatchFilePermission
								files={tool.batchFiles || []}
								onPermissionResponse={(response) => {
									onBatchFileResponse?.(response)
								}}
								ts={message?.ts}
							/>
						</>
					)
				}

				// Regular single file read request
				if (message.type === "say" || message.isAnswered === true) {
					return (
						<CompactReadFileRow
							path={tool.path}
							content={tool.content}
							reason={tool.reason}
							startLine={tool.startLine}
							verb={t("chat:fileOperations.didRead")}
						/>
					)
				}

				const {
					fileName: askFileName,
					dirPath: askDirPath,
					fileIconUrl: askFileIconUrl,
				} = getFileDisplayInfo(tool.path)

				return (
					<>
						<div style={headerStyle}>
							<FileCode2 className="w-4 shrink-0" />
							<span style={{ fontWeight: "bold" }}>
								{tool.isOutsideWorkspace
									? t("chat:fileOperations.wantsToReadOutsideWorkspace")
									: tool.additionalFileCount && tool.additionalFileCount > 0
										? t("chat:fileOperations.wantsToReadAndXMore", {
												count: tool.additionalFileCount,
											})
										: t("chat:fileOperations.wantsToRead")}
							</span>
							{outsideWorkspaceBadge(tool.isOutsideWorkspace)}
						</div>
						<div className="pl-6">
							<ToolUseBlock>
								<ToolUseBlockHeader
									className="group gap-2"
									onClick={() => {
										const openTarget =
											tool.content && !tool.content.includes("\n")
												? tool.content
												: normalizeFileOpenTarget(tool.path)
										if (!openTarget) {
											return
										}
										vscode.postMessage({
											type: "openFile",
											text: openTarget,
											values: tool.startLine ? { line: tool.startLine } : undefined,
										})
									}}>
									{askFileIconUrl ? (
										<img src={askFileIconUrl} alt="" className="size-3.5 shrink-0" />
									) : (
										<FileCode2 className="size-3.5 shrink-0 opacity-75" />
									)}
									<PathTooltip content={formatPathTooltip(tool.path, tool.reason)}>
										<div className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
											<span className="shrink-0 font-medium text-vscode-foreground">
												{askFileName || formatPathTooltip(tool.path, tool.reason)}
											</span>
											{askDirPath && (
												<span className="min-w-0 truncate text-[11px] text-vscode-descriptionForeground">
													{askDirPath}
												</span>
											)}
										</div>
									</PathTooltip>
									<SquareArrowOutUpRight
										className="w-4 shrink-0 codicon codicon-link-external opacity-70 group-hover:opacity-100 transition-opacity"
										style={{ fontSize: 13.5, margin: "1px 0" }}
									/>
								</ToolUseBlockHeader>
							</ToolUseBlock>
						</div>
					</>
				)
			case "skill": {
				const skillInfo = tool
				const hasSkillDetails = Boolean(skillInfo.args || skillInfo.description)
				if (message.type === "say" || message.isAnswered === true) {
					return (
						<div className="flex flex-col gap-1">
							<div
								onClick={hasSkillDetails ? handleToggleExpand : undefined}
								className={cn(
									"group flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground transition-colors",
									hasSkillDetails &&
										"cursor-pointer select-none hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground",
								)}>
								<BookOpen className="size-3.5 shrink-0 opacity-75" />
								<span className="shrink-0">{t("chat:skill.didLoad")}</span>
								<span className="min-w-0 truncate font-medium text-vscode-foreground/90">
									{skillInfo.skill}
								</span>
								{skillInfo.source && (
									<VSCodeBadge style={{ fontSize: "calc(var(--vscode-font-size) - 2px)" }}>
										{skillInfo.source}
									</VSCodeBadge>
								)}
								{hasSkillDetails && (
									<ChevronRight
										className={cn(
											"ml-auto size-3.5 shrink-0 opacity-50 transition-transform duration-150 group-hover:opacity-100",
											isExpanded && "rotate-90 opacity-90",
										)}
									/>
								)}
							</div>
							{isExpanded && hasSkillDetails && (
								<div className="ml-5 rounded-lg border border-vscode-panel-border/60 bg-vscode-foreground/[0.02] px-3 py-2 text-xs text-vscode-descriptionForeground flex flex-col gap-1">
									{skillInfo.description && <div>{skillInfo.description}</div>}
									{skillInfo.args && (
										<div>
											<span className="font-medium text-vscode-foreground">
												{t("chat:arguments")}{" "}
											</span>
											<span>{skillInfo.args}</span>
										</div>
									)}
								</div>
							)}
						</div>
					)
				}
				return (
					<>
						<div style={headerStyle}>
							{toolIcon("book")}
							<span style={{ fontWeight: "bold" }}>
								{message.type === "ask" ? t("chat:skill.wantsToLoad") : t("chat:skill.didLoad")}
							</span>
						</div>
						<div
							className="mt-1 rounded-xl border border-vscode-panel-border/75 bg-vscode-foreground/[0.02] overflow-hidden cursor-pointer"
							onClick={handleToggleExpand}>
							<ToolUseBlockHeader
								className="group"
								style={{
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									padding: "10px 12px",
								}}>
								<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
									<span style={{ fontWeight: "500", fontSize: "var(--vscode-font-size)" }}>
										{skillInfo.skill}
									</span>
									{skillInfo.source && (
										<VSCodeBadge style={{ fontSize: "calc(var(--vscode-font-size) - 2px)" }}>
											{skillInfo.source}
										</VSCodeBadge>
									)}
								</div>
								<span
									className={`codicon codicon-chevron-${isExpanded ? "up" : "down"} opacity-0 group-hover:opacity-100 transition-opacity duration-200`}></span>
							</ToolUseBlockHeader>
							{isExpanded && (skillInfo.args || skillInfo.description) && (
								<div
									style={{
										padding: "12px 16px",
										borderTop: "1px solid var(--vscode-editorGroup-border)",
										display: "flex",
										flexDirection: "column",
										gap: "8px",
									}}>
									{skillInfo.description && (
										<div style={{ color: "var(--vscode-descriptionForeground)" }}>
											{skillInfo.description}
										</div>
									)}
									{skillInfo.args && (
										<div>
											<span style={{ fontWeight: "500" }}>{t("chat:arguments")} </span>
											<span style={{ color: "var(--vscode-descriptionForeground)" }}>
												{skillInfo.args}
											</span>
										</div>
									)}
								</div>
							)}
						</div>
					</>
				)
			}
			case "listFilesTopLevel":
				if (message.type === "say" || message.isAnswered === true) {
					const label = tool.isOutsideWorkspace
						? t("chat:directoryOperations.didViewTopLevelOutsideWorkspace")
						: t("chat:directoryOperations.didViewTopLevel")
					return (
						<CompactExpandableToolRow
							icon={<ListTree className="size-3.5 shrink-0 opacity-75" />}
							label={
								<>
									<span className="shrink-0">{label}</span>
									<PathTooltip content={formatPathTooltip(tool.path)}>
										<span className="min-w-0 truncate font-medium text-vscode-foreground/85">
											{formatPathTooltip(tool.path)}
										</span>
									</PathTooltip>
								</>
							}
							isExpanded={isExpanded}
							onToggle={handleToggleExpand}
							accordionProps={{
								path: tool.path,
								code: tool.content,
								language: "shell-session",
								isExpanded,
								onToggleExpand: handleToggleExpand,
							}}
						/>
					)
				}
				return (
					<>
						<div style={headerStyle}>
							<ListTree className="w-4 shrink-0" />
							<span style={{ fontWeight: "bold" }}>
								{tool.isOutsideWorkspace
									? t("chat:directoryOperations.wantsToViewTopLevelOutsideWorkspace")
									: t("chat:directoryOperations.wantsToViewTopLevel")}
							</span>
							{outsideWorkspaceBadge(tool.isOutsideWorkspace)}
						</div>
						<div className="pl-6">
							<CodeAccordion
								path={tool.path}
								code={tool.content}
								language="shell-session"
								isExpanded={isExpanded}
								onToggleExpand={handleToggleExpand}
							/>
						</div>
					</>
				)
			case "listFilesRecursive":
				if (message.type === "say" || message.isAnswered === true) {
					const label = tool.isOutsideWorkspace
						? t("chat:directoryOperations.didViewRecursiveOutsideWorkspace")
						: t("chat:directoryOperations.didViewRecursive")
					return (
						<CompactExpandableToolRow
							icon={<FolderTree className="size-3.5 shrink-0 opacity-75" />}
							label={
								<>
									<span className="shrink-0">{label}</span>
									<PathTooltip content={formatPathTooltip(tool.path)}>
										<span className="min-w-0 truncate font-medium text-vscode-foreground/85">
											{formatPathTooltip(tool.path)}
										</span>
									</PathTooltip>
								</>
							}
							isExpanded={isExpanded}
							onToggle={handleToggleExpand}
							accordionProps={{
								path: tool.path,
								code: tool.content,
								language: "shellsession",
								isExpanded,
								onToggleExpand: handleToggleExpand,
							}}
						/>
					)
				}
				return (
					<>
						<div style={headerStyle}>
							<FolderTree className="w-4 shrink-0" />
							<span style={{ fontWeight: "bold" }}>
								{tool.isOutsideWorkspace
									? t("chat:directoryOperations.wantsToViewRecursiveOutsideWorkspace")
									: t("chat:directoryOperations.wantsToViewRecursive")}
							</span>
							{outsideWorkspaceBadge(tool.isOutsideWorkspace)}
						</div>
						<div className="pl-6">
							<CodeAccordion
								path={tool.path}
								code={tool.content}
								language="shellsession"
								isExpanded={isExpanded}
								onToggleExpand={handleToggleExpand}
							/>
						</div>
					</>
				)
			case "searchFiles":
				if (message.type === "say" || message.isAnswered === true) {
					return (
						<CompactExpandableToolRow
							icon={toolIcon("search")}
							label={
								<span className="min-w-0 flex-1 truncate">
									<Trans
										t={t}
										i18nKey={
											tool.isOutsideWorkspace
												? "chat:directoryOperations.didSearchOutsideWorkspace"
												: "chat:directoryOperations.didSearch"
										}
										components={{
											code: (
												<code className="font-mono text-xs text-vscode-foreground/90">
													{tool.regex}
												</code>
											),
										}}
										values={{ regex: tool.regex }}
									/>
								</span>
							}
							isExpanded={isExpanded}
							onToggle={handleToggleExpand}
							accordionProps={{
								path: tool.path! + (tool.filePattern ? `/(${tool.filePattern})` : ""),
								code: tool.content,
								language: "shellsession",
								isExpanded,
								onToggleExpand: handleToggleExpand,
							}}
						/>
					)
				}
				return (
					<>
						<div style={headerStyle}>
							{toolIcon("search")}
							<span style={{ fontWeight: "bold" }}>
								<Trans
									t={t}
									i18nKey={
										tool.isOutsideWorkspace
											? "chat:directoryOperations.wantsToSearchOutsideWorkspace"
											: "chat:directoryOperations.wantsToSearch"
									}
									components={{ code: <code className="font-medium">{tool.regex}</code> }}
									values={{ regex: tool.regex }}
								/>
							</span>
							{outsideWorkspaceBadge(tool.isOutsideWorkspace)}
						</div>
						<div className="pl-6">
							<CodeAccordion
								path={tool.path! + (tool.filePattern ? `/(${tool.filePattern})` : "")}
								code={tool.content}
								language="shellsession"
								isExpanded={isExpanded}
								onToggleExpand={handleToggleExpand}
							/>
						</div>
					</>
				)
			case "switchMode":
				return (
					<div
						className={cn(
							"flex items-center gap-2",
							message.type === "say" || message.isAnswered === true
								? "rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground"
								: "mb-2.5 font-bold",
						)}>
						<PocketKnife className="size-4 shrink-0 opacity-80" />
						<span className="min-w-0">
							{message.type === "ask" ? (
								<>
									{tool.reason ? (
										<Trans
											t={t}
											i18nKey="chat:modes.wantsToSwitchWithReason"
											components={{ code: <code className="font-medium">{tool.mode}</code> }}
											values={{ mode: tool.mode, reason: tool.reason }}
										/>
									) : (
										<Trans
											t={t}
											i18nKey="chat:modes.wantsToSwitch"
											components={{ code: <code className="font-medium">{tool.mode}</code> }}
											values={{ mode: tool.mode }}
										/>
									)}
								</>
							) : (
								<>
									{tool.reason ? (
										<Trans
											t={t}
											i18nKey="chat:modes.didSwitchWithReason"
											components={{ code: <code className="font-medium">{tool.mode}</code> }}
											values={{ mode: tool.mode, reason: tool.reason }}
										/>
									) : (
										<Trans
											t={t}
											i18nKey="chat:modes.didSwitch"
											components={{ code: <code className="font-medium">{tool.mode}</code> }}
											values={{ mode: tool.mode }}
										/>
									)}
								</>
							)}
						</span>
					</div>
				)
			case "newTask":
				return <NewTaskToolRow message={message} tool={tool} />
			case "finishTask":
				if (message.isAnswered === true) {
					return (
						<div className="flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground">
							<Check className="size-3.5 shrink-0 text-vscode-charts-green" />
							<span className="truncate font-medium text-vscode-foreground/90">
								{t("chat:subtasks.wantsToFinish")}
							</span>
						</div>
					)
				}
				return (
					<>
						<div style={headerStyle}>
							{toolIcon("check-all")}
							<span style={{ fontWeight: "bold" }}>{t("chat:subtasks.wantsToFinish")}</span>
						</div>
						<div className="text-muted-foreground pl-6">
							<MarkdownBlock markdown={t("chat:subtasks.completionInstructions")} />
						</div>
					</>
				)
			case "runSlashCommand": {
				const slashCommandInfo = tool
				const hasSlashDetails = Boolean(slashCommandInfo.args || slashCommandInfo.description)
				if (message.type === "say" || message.isAnswered === true) {
					return (
						<div className="flex flex-col gap-1">
							<div
								onClick={hasSlashDetails ? handleToggleExpand : undefined}
								className={cn(
									"group flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground transition-colors",
									hasSlashDetails &&
										"cursor-pointer select-none hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground",
								)}>
								<SquareTerminal className="size-3.5 shrink-0 opacity-75" />
								<span className="shrink-0">{t("chat:slashCommand.didRun")}</span>
								<code className="min-w-0 truncate font-mono text-xs font-medium text-vscode-foreground/90">
									/{slashCommandInfo.command}
								</code>
								{slashCommandInfo.source && (
									<VSCodeBadge style={{ fontSize: "calc(var(--vscode-font-size) - 2px)" }}>
										{slashCommandInfo.source}
									</VSCodeBadge>
								)}
								{hasSlashDetails && (
									<ChevronRight
										className={cn(
											"ml-auto size-3.5 shrink-0 opacity-50 transition-transform duration-150 group-hover:opacity-100",
											isExpanded && "rotate-90 opacity-90",
										)}
									/>
								)}
							</div>
							{isExpanded && hasSlashDetails && (
								<div className="ml-5 rounded-lg border border-vscode-panel-border/60 bg-vscode-foreground/[0.02] px-3 py-2 text-xs text-vscode-descriptionForeground flex flex-col gap-1">
									{slashCommandInfo.args && (
										<div>
											<span className="font-medium text-vscode-foreground">
												{t("chat:arguments")}{" "}
											</span>
											<span>{slashCommandInfo.args}</span>
										</div>
									)}
									{slashCommandInfo.description && <div>{slashCommandInfo.description}</div>}
								</div>
							)}
						</div>
					)
				}
				return (
					<>
						<div style={headerStyle}>
							{toolIcon("play")}
							<span style={{ fontWeight: "bold" }}>
								{message.type === "ask"
									? t("chat:slashCommand.wantsToRun")
									: t("chat:slashCommand.didRun")}
							</span>
						</div>
						<div
							className="mt-1 rounded-xl border border-vscode-panel-border/75 bg-vscode-foreground/[0.02] overflow-hidden cursor-pointer"
							onClick={handleToggleExpand}>
							<ToolUseBlockHeader
								className="group"
								style={{
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									padding: "10px 12px",
								}}>
								<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
									<span style={{ fontWeight: "500", fontSize: "var(--vscode-font-size)" }}>
										/{slashCommandInfo.command}
									</span>
									{slashCommandInfo.source && (
										<VSCodeBadge style={{ fontSize: "calc(var(--vscode-font-size) - 2px)" }}>
											{slashCommandInfo.source}
										</VSCodeBadge>
									)}
								</div>
								<span
									className={`codicon codicon-chevron-${isExpanded ? "up" : "down"} opacity-0 group-hover:opacity-100 transition-opacity duration-200`}></span>
							</ToolUseBlockHeader>
							{isExpanded && (slashCommandInfo.args || slashCommandInfo.description) && (
								<div
									style={{
										padding: "12px 16px",
										borderTop: "1px solid var(--vscode-editorGroup-border)",
										display: "flex",
										flexDirection: "column",
										gap: "8px",
									}}>
									{slashCommandInfo.args && (
										<div>
											<span style={{ fontWeight: "500" }}>{t("chat:arguments")} </span>
											<span style={{ color: "var(--vscode-descriptionForeground)" }}>
												{slashCommandInfo.args}
											</span>
										</div>
									)}
									{slashCommandInfo.description && (
										<div style={{ color: "var(--vscode-descriptionForeground)" }}>
											{slashCommandInfo.description}
										</div>
									)}
								</div>
							)}
						</div>
					</>
				)
			}
			case "generateImage":
				if (message.type === "say" || message.isAnswered === true) {
					const hasPromptContent = Boolean(tool.content?.trim())
					return (
						<div className="flex flex-col gap-1">
							<div
								onClick={hasPromptContent ? handleToggleExpand : undefined}
								className={cn(
									"group flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground transition-colors",
									hasPromptContent &&
										"cursor-pointer select-none hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground",
								)}>
								<ImageIcon className="size-3.5 shrink-0 opacity-75" />
								<span className="shrink-0 font-medium text-vscode-foreground/90">
									{t("chat:fileOperations.didGenerateImage")}
								</span>
								{tool.path && (
									<span className="min-w-0 truncate font-mono text-[11px]">{tool.path}</span>
								)}
								{hasPromptContent && (
									<ChevronRight
										className={cn(
											"ml-auto size-3.5 shrink-0 opacity-50 transition-transform duration-150 group-hover:opacity-100",
											isExpanded && "rotate-90 opacity-90",
										)}
									/>
								)}
							</div>
							{isExpanded && hasPromptContent && (
								<div className="ml-5 rounded-lg border border-vscode-panel-border/60 bg-vscode-foreground/[0.02] px-3 py-2 text-xs text-vscode-descriptionForeground break-words">
									{tool.content}
								</div>
							)}
						</div>
					)
				}
				return (
					<>
						<div style={headerStyle}>
							{tool.isProtected ? (
								<span
									className="codicon codicon-lock"
									style={{ color: "var(--vscode-editorWarning-foreground)", marginBottom: "-1.5px" }}
								/>
							) : (
								toolIcon("file-media")
							)}
							<span style={{ fontWeight: "bold" }}>
								{message.type === "ask"
									? tool.isProtected
										? t("chat:fileOperations.wantsToGenerateImageProtected")
										: tool.isOutsideWorkspace
											? t("chat:fileOperations.wantsToGenerateImageOutsideWorkspace")
											: t("chat:fileOperations.wantsToGenerateImage")
									: t("chat:fileOperations.didGenerateImage")}
							</span>
							{message.type === "ask" && outsideWorkspaceBadge(tool.isOutsideWorkspace, tool.isProtected)}
						</div>
						{message.type === "ask" && (
							<div className="pl-6">
								<ToolUseBlock>
									<div className="p-2">
										<div className="mb-2 break-words">{tool.content}</div>
										<div className="flex items-center gap-1 text-xs text-vscode-descriptionForeground">
											{tool.path}
										</div>
									</div>
								</ToolUseBlock>
							</div>
						)}
					</>
				)
			case "browserAction":
				return (
					<BrowserActionToolBlock
						tool={tool}
						isAsk={message.type === "ask"}
						isAnswered={message.isAnswered === true}
						isOutsideWorkspace={isNoProject}
						images={message.images}
						isExpanded={isExpanded}
						onToggleExpand={handleToggleExpand}
						headerStyle={headerStyle}
						t={t}
					/>
				)
			case "runSubagents":
			case "presentPlan":
			case "fetchUrl":
			case "webSearch":
			case "getDiagnostics":
			case "codeNavigation":
			case "messageSubagent":
			case "manageSubagentWorktree":
			case "memorySave":
			case "readBackgroundOutput":
			case "stopBackgroundCommand":
				return (
					<ExtraToolBlock
						tool={tool}
						isAsk={message.type === "ask"}
						isAnswered={message.isAnswered === true}
						isPartial={Boolean(message.partial)}
						isOutsideWorkspace={isNoProject}
					/>
				)
			default:
				if (EXTRA_TOOL_KINDS.has(tool.tool)) {
					return (
						<ExtraToolBlock
							tool={tool}
							isAsk={message.type === "ask"}
							isAnswered={message.isAnswered === true}
							isPartial={Boolean(message.partial)}
						/>
					)
				}
				return null
		}
	}

	switch (message.type) {
		case "say":
			switch (message.say) {
				case "diff_error":
					return (
						<ErrorRow
							type="diff_error"
							message={message.text || ""}
							expandable={true}
							showCopyButton={true}
						/>
					)
				case "subtask_result":
					return <SubtaskResultRow message={message} />
				case "reasoning":
					return (
						<ReasoningBlock
							content={message.text || ""}
							ts={message.ts}
							isStreaming={isStreaming}
							isLast={isLast}
						/>
					)
				case "api_req_started":
					// Determine if the API request is in progress
					const isApiRequestInProgress =
						apiReqCancelReason === undefined && apiRequestFailedMessage === undefined && cost === undefined

					return (
						<>
							<div
								className={`group text-sm transition-opacity ${
									isApiRequestInProgress ? "opacity-100" : "opacity-40 hover:opacity-100"
								}`}
								style={{
									...headerStyle,
									marginBottom:
										((cost === null || cost === undefined) && apiRequestFailedMessage) ||
										apiReqStreamingFailedMessage
											? 10
											: 0,
									justifyContent: "space-between",
								}}>
								<div style={{ display: "flex", alignItems: "center", gap: "10px", flexGrow: 1 }}>
									{icon}
									{title}
								</div>
								<div
									className="text-xs text-vscode-dropdown-foreground border-vscode-dropdown-border/50 border px-1.5 py-0.5 rounded-lg"
									style={{ opacity: cost !== null && cost !== undefined && cost > 0 ? 1 : 0 }}>
									${Number(cost || 0)?.toFixed(4)}
								</div>
							</div>
							{(((cost === null || cost === undefined) && apiRequestFailedMessage) ||
								apiReqStreamingFailedMessage) && (
								<ErrorRow
									type="api_failure"
									message={apiRequestFailedMessage || apiReqStreamingFailedMessage || ""}
									docsURL={
										apiRequestFailedMessage?.toLowerCase().includes("powershell")
											? "https://github.com/cline/cline/wiki/TroubleShooting-%E2%80%90-%22PowerShell-is-not-recognized-as-an-internal-or-external-command%22"
											: undefined
									}
									errorDetails={apiReqStreamingFailedMessage}
								/>
							)}
						</>
					)
				case "api_req_retry_delayed":
					let body = t(`chat:apiRequest.failed`)
					let retryInfo, rawError, code, docsURL
					if (message.text !== undefined) {
						// Try to show richer error message for that code, if available
						const potentialCode = parseInt(message.text.substring(0, 3))
						if (!isNaN(potentialCode) && potentialCode >= 400) {
							code = potentialCode
							const stringForError = `chat:apiRequest.errorMessage.${code}`
							const errorMessage = t(stringForError, { defaultValue: "" })
							if (errorMessage) {
								body = errorMessage
								// Fill this out in upcoming PRs
								// Do not remove this
								// switch(code) {
								// 	case ERROR_CODE:
								// 		docsURL = ???
								// 		break;
								// }
							} else {
								// Non-HTTP-status-code error message - store full text as errorDetails
								body = t("chat:apiRequest.errorMessage.unknown")
								docsURL =
									"mailto:support@zoocode.dev?subject=Unknown API Error&body=[Please include full error details]"
							}
						}

						// This isn't pretty, but since the retry logic happens at a lower level
						// and the message object is just a flat string, we need to extract the
						// retry information using this "tag" as a convention
						const retryTimerMatch = message.text.match(/<retry_timer>(.*?)<\/retry_timer>/)
						const retryTimer = retryTimerMatch && retryTimerMatch[1] ? parseInt(retryTimerMatch[1], 10) : 0
						rawError = message.text.replace(/<retry_timer>(.*?)<\/retry_timer>/, "").trim()
						retryInfo = retryTimer > 0 && (
							<p
								className={cn(
									"mt-2 font-light text-xs  text-vscode-descriptionForeground cursor-default flex items-center gap-1 transition-all duration-1000",
									retryTimer === 0 ? "opacity-0 max-h-0" : "max-h-2 opacity-100",
								)}>
								<Repeat2 className="size-3" strokeWidth={1.5} />
								<span>{retryTimer}s</span>
							</p>
						)
					}
					return (
						<ErrorRow
							type="api_req_retry_delayed"
							code={code}
							message={body}
							docsURL={docsURL}
							additionalContent={retryInfo}
							errorDetails={rawError}
						/>
					)
				case "api_req_rate_limit_wait": {
					const isWaiting = message.partial === true

					const waitSeconds = (() => {
						if (!message.text) return undefined
						try {
							const data = JSON.parse(message.text)
							return typeof data.seconds === "number" ? data.seconds : undefined
						} catch {
							return undefined
						}
					})()

					return isWaiting && waitSeconds !== undefined ? (
						<div
							className={`group text-sm transition-opacity opacity-100`}
							style={{
								...headerStyle,
								marginBottom: 0,
								justifyContent: "space-between",
							}}>
							<div style={{ display: "flex", alignItems: "center", gap: "10px", flexGrow: 1 }}>
								<ProgressIndicator />
								<span style={{ color: normalColor }}>{t("chat:apiRequest.rateLimitWait")}</span>
							</div>
							<span className="text-xs font-light text-vscode-descriptionForeground">{waitSeconds}s</span>
						</div>
					) : null
				}
				case "api_req_finished":
					return null // we should never see this message type
				case "text":
					return (
						<div className="group relative">
							<div>
								<Markdown markdown={message.text} partial={message.partial} showCopyButton={false} />
								{message.images && message.images.length > 0 && (
									<div style={{ marginTop: "10px" }}>
										{message.images.map((image, index) => (
											<ImageBlock key={index} imageData={image} />
										))}
									</div>
								)}
							</div>
							{/* When the reply was sent. Held back while it streams, so the line does not appear and
							    shift as the text grows. */}
							{!message.partial && (isShowableTimestamp(message.ts) || Boolean(message.text)) && (
								<div className="mt-1.5 flex items-center gap-1.5 text-vscode-descriptionForeground">
									{isShowableTimestamp(message.ts) && (
										<MessageTimestamp
											ts={message.ts}
											timeFormat={timeFormat}
											dateFormat={dateFormat}
										/>
									)}
									{message.text && (
										<CopyIconButton
											text={message.text}
											tooltip={t("chat:copyAsMarkdown")}
											className="opacity-60 group-hover:opacity-100 hover:opacity-100"
										/>
									)}
									<OpenMarkdownPreviewButton markdown={message.text} />
								</div>
							)}
						</div>
					)
				case "user_feedback":
					return (
						<div className="group flex flex-col items-end">
							{!isEditing && message.images && message.images.length > 0 && (
								<Thumbnails images={message.images} size={64} style={{ marginBottom: "8px" }} />
							)}
							<div
								className={cn(
									"overflow-hidden whitespace-pre-wrap",
									isEditing
										? "w-full rounded-xl border border-vscode-panel-border bg-vscode-editor-background text-vscode-editor-foreground"
										: "max-w-[85%] rounded-xl bg-vscode-foreground/[0.08] px-3 py-1.5 text-vscode-foreground cursor-text",
								)}>
								{isEditing ? (
									<UserFeedbackEditArea
										editedContent={editedContent}
										setEditedContent={setEditedContent}
										placeholderText={t("chat:editMessage.placeholder")}
										editImages={editImages}
										setEditImages={setEditImages}
										onSend={handleSaveEdit}
										onSelectImages={handleSelectImages}
										onCancel={handleCancelEdit}
									/>
								) : (
									<div
										className="wrap-anywhere rounded-md transition-colors"
										onClick={(e) => {
											e.stopPropagation()
											if (!isStreaming) {
												handleEditClick()
											}
										}}>
										<Mention text={message.text} />
									</div>
								)}
							</div>
							{/* Timestamp + subtle action bar aligned flush-right below the bubble */}
							{!isEditing && (
								<div className="mt-2 flex items-center justify-end gap-2 pr-1 text-vscode-descriptionForeground">
									{isShowableTimestamp(message.ts) && (
										<MessageTimestamp
											ts={message.ts}
											timeFormat={timeFormat}
											dateFormat={dateFormat}
											className="mr-0.5"
										/>
									)}
									{message.text && (
										<CopyIconButton
											text={message.text}
											tooltip={t("common:mermaid.buttons.copy")}
											className="opacity-60 hover:opacity-100"
										/>
									)}
									<div
										className="cursor-pointer shrink-0 opacity-60 hover:opacity-100 transition-opacity text-vscode-descriptionForeground hover:text-vscode-foreground"
										style={{ visibility: isStreaming ? "hidden" : "visible" }}
										title={t("common:confirmation.revertToMessage")}
										onClick={(e) => {
											e.stopPropagation()
											setConfirmRevertOpen(true)
										}}>
										<Undo2
											className="w-3.5 h-3.5 shrink-0"
											aria-label={t("common:confirmation.revertToMessage")}
										/>
									</div>
								</div>
							)}
							<MessageModificationConfirmationDialog
								open={confirmRevertOpen}
								onOpenChange={setConfirmRevertOpen}
								type="revert"
								onConfirm={() => {
									setConfirmRevertOpen(false)
									vscode.postMessage({ type: "revertToMessage", value: message.ts })
								}}
							/>
						</div>
					)
				case "user_feedback_diff":
					const tool = safeJsonParse<ClineSayTool>(message.text)
					return (
						<div style={{ marginTop: -10, width: "100%" }}>
							<CodeAccordion
								code={tool?.diff}
								language="diff"
								isFeedback={true}
								isExpanded={isExpanded}
								onToggleExpand={handleToggleExpand}
							/>
						</div>
					)
				case "error":
					// Check if this is a model response error based on marker strings from backend
					const isNoToolsUsedError = message.text === "MODEL_NO_TOOLS_USED"
					const isNoAssistantMessagesError = message.text === "MODEL_NO_ASSISTANT_MESSAGES"

					if (isNoToolsUsedError) {
						return (
							<ErrorRow
								type="error"
								title={t("chat:modelResponseIncomplete")}
								message={t("chat:modelResponseErrors.noToolsUsed")}
								errorDetails={t("chat:modelResponseErrors.noToolsUsedDetails")}
							/>
						)
					}

					if (isNoAssistantMessagesError) {
						return (
							<ErrorRow
								type="error"
								title={t("chat:modelResponseIncomplete")}
								message={t("chat:modelResponseErrors.noAssistantMessages")}
								errorDetails={t("chat:modelResponseErrors.noAssistantMessagesDetails")}
							/>
						)
					}

					// Fallback for generic errors
					return (
						<ErrorRow type="error" message={message.text || t("chat:error")} errorDetails={message.text} />
					)
				case "completion_result":
					return (
						<div className="group">
							<div style={headerStyle}>
								{icon}
								{title}
								<div style={{ flexGrow: 1 }} />
								<OpenMarkdownPreviewButton markdown={message.text} />
							</div>
							<div className="border-l border-green-600/30 ml-2 pl-4 pb-1">
								<Markdown markdown={message.text} partial={message.partial} showCopyButton={false} />
								{!message.partial && enableCheckpoints !== false && completionCheckpoint ? (
									<SeeNewChangesButtons key={completionCheckpoint.ts} />
								) : null}
							</div>
							{/* When the final result was sent. Held back while it streams, like other replies. */}
							{!message.partial && (isShowableTimestamp(message.ts) || Boolean(message.text)) && (
								<div className="ml-6 mt-1.5 flex items-center gap-1.5 text-vscode-descriptionForeground">
									{isShowableTimestamp(message.ts) && (
										<MessageTimestamp
											ts={message.ts}
											timeFormat={timeFormat}
											dateFormat={dateFormat}
										/>
									)}
									{message.text && (
										<CopyIconButton
											text={message.text}
											tooltip={t("chat:copyAsMarkdown")}
											className="opacity-60 group-hover:opacity-100 hover:opacity-100"
										/>
									)}
								</div>
							)}
						</div>
					)
				case "shell_integration_warning":
					return <CommandExecutionError />
				case "checkpoint_saved":
					return (
						<CheckpointSaved
							ts={message.ts!}
							commitHash={message.text!}
							currentHash={currentCheckpoint}
							checkpoint={message.checkpoint}
							onJumpToPreviousCheckpoint={onJumpToPreviousCheckpoint}
						/>
					)
				case "condense_context":
					// In-progress state
					if (message.partial) {
						return <InProgressRow eventType="condense_context" startedAt={message.ts} />
					}
					// Completed state
					if (message.contextCondense) {
						return <CondensationResultRow data={message.contextCondense} />
					}
					return null
				case "condense_context_error":
					return <CondensationErrorRow errorText={message.text} />
				case "instruction_refresh_warning":
					return <InstructionRefreshWarningRow failureText={message.text} />
				case "sliding_window_truncation":
					// In-progress state
					if (message.partial) {
						return <InProgressRow eventType="sliding_window_truncation" startedAt={message.ts} />
					}
					// Completed state
					if (message.contextTruncation) {
						return <TruncationResultRow data={message.contextTruncation} />
					}
					return null
				case "codebase_search_result":
					let parsed: {
						content: {
							query: string
							results: Array<{
								filePath: string
								score: number
								startLine: number
								endLine: number
								codeChunk: string
							}>
						}
					} | null = null

					try {
						if (message.text) {
							parsed = JSON.parse(message.text)
						}
					} catch (error) {
						console.error("Failed to parse codebaseSearch content:", error)
					}

					if (parsed && !parsed?.content) {
						console.error("Invalid codebaseSearch content structure:", parsed.content)
						return <div>{t("chat:codebaseSearch.displayError")}</div>
					}

					const { results = [] } = parsed?.content || {}

					return <CodebaseSearchResultsDisplay results={results} />
				case "user_edit_todos":
					return <UpdateTodoListToolBlock userEdited onChange={() => {}} />
				case "tool" as any:
					// Handle say tool messages
					const sayTool = safeJsonParse<ClineSayTool>(message.text)
					if (!sayTool) return null

					switch (sayTool.tool as string) {
						case "runSlashCommand": {
							const slashCommandInfo = sayTool
							const hasSlashDetails = Boolean(slashCommandInfo.args || slashCommandInfo.description)
							return (
								<div className="flex flex-col gap-1">
									<div
										onClick={hasSlashDetails ? handleToggleExpand : undefined}
										className={cn(
											"group flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground transition-colors",
											hasSlashDetails &&
												"cursor-pointer select-none hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground",
										)}>
										<SquareTerminal className="size-3.5 shrink-0 opacity-75" />
										<span className="shrink-0">{t("chat:slashCommand.didRun")}</span>
										<code className="min-w-0 truncate font-mono text-xs font-medium text-vscode-foreground/90">
											/{slashCommandInfo.command}
										</code>
										{slashCommandInfo.source && (
											<VSCodeBadge style={{ fontSize: "calc(var(--vscode-font-size) - 2px)" }}>
												{slashCommandInfo.source}
											</VSCodeBadge>
										)}
										{hasSlashDetails && (
											<ChevronRight
												className={cn(
													"ml-auto size-3.5 shrink-0 opacity-50 transition-transform duration-150 group-hover:opacity-100",
													isExpanded && "rotate-90 opacity-90",
												)}
											/>
										)}
									</div>
									{isExpanded && hasSlashDetails && (
										<div className="ml-5 rounded-lg border border-vscode-panel-border/60 bg-vscode-foreground/[0.02] px-3 py-2 text-xs text-vscode-descriptionForeground flex flex-col gap-1">
											{slashCommandInfo.args && (
												<div>
													<span className="font-medium text-vscode-foreground">
														{t("chat:arguments")}{" "}
													</span>
													<span>{slashCommandInfo.args}</span>
												</div>
											)}
											{slashCommandInfo.description && <div>{slashCommandInfo.description}</div>}
										</div>
									)}
								</div>
							)
						}
						case "readCommandOutput": {
							const formatBytes = (bytes: number) => {
								if (bytes < 1024) return `${bytes} B`
								if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
								return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
							}

							// Determine if this is a search operation
							const isSearch = sayTool.searchPattern !== undefined

							let infoText = ""
							if (isSearch) {
								// Search mode: show pattern and match count
								const matchText =
									sayTool.matchCount !== undefined
										? sayTool.matchCount === 1
											? "1 match"
											: `${sayTool.matchCount} matches`
										: ""
								infoText = `search: "${sayTool.searchPattern}"${matchText ? ` • ${matchText}` : ""}`
							} else if (
								sayTool.readStart !== undefined &&
								sayTool.readEnd !== undefined &&
								sayTool.totalBytes !== undefined
							) {
								// Read mode: show byte range
								infoText = `${formatBytes(sayTool.readStart)} - ${formatBytes(sayTool.readEnd)} of ${formatBytes(sayTool.totalBytes)}`
							} else if (sayTool.totalBytes !== undefined) {
								infoText = formatBytes(sayTool.totalBytes)
							}

							return (
								<div className="flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground">
									<FileCode2 className="size-3.5 shrink-0 opacity-75" />
									<span className="shrink-0 font-medium text-vscode-foreground/90">
										{t("chat:readCommandOutput.title")}
									</span>
									{infoText && (
										<span className="min-w-0 truncate text-xs text-vscode-descriptionForeground">
											{infoText}
										</span>
									)}
								</div>
							)
						}
						case "editedExistingFile":
						case "appliedDiff":
						case "newFileCreated":
						case "insertContent":
						case "searchAndReplace": {
							const sayTargetPath = normalizeFileOpenTarget(sayTool.path)
							return (
								<CompactExpandableToolRow
									{...buildCompactFileActionProps(sayTool, t, {
										messageTs: message.ts,
										messageId: message.messageId,
										diffCode: sayTool.content ?? sayTool.diff ?? "",
										isLoading: message.partial,
										isExpanded,
										onToggle: handleToggleExpand,
										onJumpToFile: sayTargetPath
											? () => vscode.postMessage({ type: "openFile", text: sayTargetPath })
											: undefined,
										onOpenDiff:
											sayTargetPath && (sayTool.content || sayTool.diff)
												? () =>
														vscode.postMessage({
															type: "openFileDiff",
															text: sayTargetPath,
															messageTs: message.ts,
															messageId: message.messageId,
														})
												: undefined,
									})}
								/>
							)
						}
						case "readFile":
							return (
								<CompactReadFileRow
									path={sayTool.path}
									content={sayTool.content}
									reason={sayTool.reason}
									startLine={sayTool.startLine}
									verb={t("chat:fileOperations.didRead")}
								/>
							)
						case "browserAction":
							return (
								<BrowserActionToolBlock
									tool={sayTool}
									isAsk={false}
									images={message.images}
									isExpanded={isExpanded}
									onToggleExpand={handleToggleExpand}
									headerStyle={headerStyle}
									t={t}
								/>
							)
						case "runSubagents":
						case "presentPlan":
						case "fetchUrl":
						case "webSearch":
						case "getDiagnostics":
						case "codeNavigation":
						case "messageSubagent":
						case "manageSubagentWorktree":
						case "memorySave":
						case "readBackgroundOutput":
						case "stopBackgroundCommand":
							return <ExtraToolBlock tool={sayTool} isAsk={false} isPartial={Boolean(message.partial)} />
						default:
							if (EXTRA_TOOL_KINDS.has(sayTool.tool)) {
								return (
									<ExtraToolBlock tool={sayTool} isAsk={false} isPartial={Boolean(message.partial)} />
								)
							}
							return null
					}
				case "image":
					// Parse the JSON to get imageUri and imagePath
					const imageInfo = safeJsonParse<{ imageUri: string; imagePath: string }>(message.text || "{}")
					if (!imageInfo) {
						return null
					}
					return (
						<div style={{ marginTop: "10px" }}>
							<ImageBlock imageUri={imageInfo.imageUri} imagePath={imageInfo.imagePath} />
						</div>
					)
				case "ignored_disabled_tools_warning": {
					const ignoredData = safeJsonParse<{ ignoredTools: unknown }>(message.text || "{}")
					const ignoredTools = ignoredData?.ignoredTools
					if (
						!Array.isArray(ignoredTools) ||
						ignoredTools.length === 0 ||
						!ignoredTools.every((tool) => typeof tool === "string")
					) {
						return null
					}
					return (
						<WarningRow
							title={t("chat:ignoredDisabledTools.title")}
							message={t("chat:ignoredDisabledTools.messageTemplate", {
								tools: ignoredTools.join(", "),
							})}
						/>
					)
				}
				default:
					return (
						<>
							{title && (
								<div style={headerStyle}>
									{icon}
									{title}
								</div>
							)}
							<div style={{ paddingTop: 10 }}>
								<Markdown markdown={message.text} partial={message.partial} />
							</div>
						</>
					)
			}
		case "ask":
			switch (message.ask) {
				case "mistake_limit_reached":
					return <ErrorRow type="mistake_limit" message={message.text || ""} errorDetails={message.text} />
				case "command":
					return (
						<CommandExecution
							executionId={message.ts.toString()}
							text={message.text}
							icon={icon}
							title={title}
							isDenied={message.autoApprovalDecision === "deny"}
							compact={
								message.autoApprovalDecision !== "deny" &&
								(message.isAnswered === true ||
									Boolean(message.partial) ||
									isCommandExecuting ||
									!hasPendingApproval)
							}
							isLive={isLast}
						/>
					)
				case "use_mcp_server":
					// Parse the message text to get the MCP server request
					const messageJson = safeJsonParse<any>(message.text, {})

					// Extract the response field if it exists
					const { response, ...mcpServerRequest } = messageJson

					// Create the useMcpServer object with the response field
					const useMcpServer: ClineAskUseMcpServer = {
						...mcpServerRequest,
						response,
					}

					if (!useMcpServer) {
						return null
					}

					const server = mcpServers.find((server) => server.name === useMcpServer.serverName)

					if (message.isAnswered === true) {
						return useMcpServer.type === "use_mcp_tool" ? (
							<McpExecution
								executionId={message.ts.toString()}
								text={useMcpServer.arguments !== "{}" ? useMcpServer.arguments : undefined}
								serverName={useMcpServer.serverName}
								toolName={useMcpServer.toolName}
								isArguments={true}
								server={server}
								useMcpServer={useMcpServer}
								alwaysAllowMcp={alwaysAllowMcp}
								compact={true}
							/>
						) : (
							<div className="flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground">
								<span className="codicon codicon-server shrink-0 opacity-75" />
								<span className="shrink-0 font-medium text-vscode-foreground/90">
									{useMcpServer.serverName}
								</span>
								{useMcpServer.uri && (
									<code className="min-w-0 truncate font-mono text-[11px]">{useMcpServer.uri}</code>
								)}
							</div>
						)
					}

					return (
						<>
							<div style={headerStyle}>
								{icon}
								{title}
							</div>
							<div className="w-full bg-vscode-editor-background border border-vscode-panel-border rounded-[10px] overflow-hidden p-2 mt-2">
								{useMcpServer.type === "access_mcp_resource" && (
									<McpResourceRow
										item={{
											// Use the matched resource/template details, with fallbacks
											...(findMatchingResourceOrTemplate(
												useMcpServer.uri || "",
												server?.resources,
												server?.resourceTemplates,
											) || {
												name: "",
												mimeType: "",
												description: "",
											}),
											// Always use the actual URI from the request
											uri: useMcpServer.uri || "",
										}}
									/>
								)}
								{useMcpServer.type === "use_mcp_tool" && (
									<McpExecution
										executionId={message.ts.toString()}
										text={useMcpServer.arguments !== "{}" ? useMcpServer.arguments : undefined}
										serverName={useMcpServer.serverName}
										toolName={useMcpServer.toolName}
										isArguments={true}
										server={server}
										useMcpServer={useMcpServer}
										alwaysAllowMcp={alwaysAllowMcp}
									/>
								)}
							</div>
						</>
					)
				case "completion_result":
					if (message.text) {
						return (
							<div className="group">
								<div style={headerStyle}>
									{icon}
									{title}
									<div style={{ flexGrow: 1 }} />
									{!message.partial && message.text && (
										<CopyIconButton
											text={message.text}
											tooltip={t("chat:copyAsMarkdown")}
											className="opacity-60 group-hover:opacity-100 hover:opacity-100"
										/>
									)}
									<OpenMarkdownPreviewButton markdown={message.text} />
								</div>
								<div style={{ color: "var(--vscode-charts-green)", paddingTop: 10 }}>
									<Markdown
										markdown={message.text}
										partial={message.partial}
										showCopyButton={false}
									/>
									{!message.partial && enableCheckpoints !== false && completionCheckpoint ? (
										<SeeNewChangesButtons key={completionCheckpoint.ts} />
									) : null}
								</div>
							</div>
						)
					} else {
						return null // Don't render anything when we get a completion_result ask without text
					}
				case "followup":
					return message.partial === true ? (
						<div className="mb-2 rounded-2xl border border-vscode-panel-border/80 bg-vscode-foreground/[0.03] px-3.5 py-3">
							<Markdown markdown={message?.text} />
						</div>
					) : (
						<FollowUpSuggest
							question={followUpData?.question}
							questions={followUpData?.questions}
							suggestions={followUpData?.suggest}
							multiSelect={followUpData?.multiSelect}
							onSuggestionClick={onSuggestionClick}
							ts={message?.ts}
							onCancelAutoApproval={onFollowUpUnmount}
							isAnswered={isFollowUpAnswered}
							isFollowUpAutoApprovalPaused={isFollowUpAutoApprovalPaused}
							allowCustomInput
						/>
					)
				case "auto_approval_max_req_reached": {
					return <AutoApprovedRequestLimitWarning message={message} />
				}
				default:
					return null
			}
	}
}
