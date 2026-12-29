import { memo, useRef, useState, useMemo } from "react"
import { useEvent } from "react-use"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import {
	ChevronUp,
	ChevronDown,
	HardDriveDownload,
	HardDriveUpload,
	ListChevronsDownUp,
	ArrowLeft,
	ArrowRight,
} from "lucide-react"
import prettyBytes from "pretty-bytes"

import { providerIdentifiers, type ClineMessage, type ExtensionMessage } from "@roo-code/types"

import { getModelMaxOutputTokens } from "@roo/api"

import { formatLargeNumber } from "@src/utils/format"
import { cn } from "@src/lib/utils"
import { StandardTooltip, Button, Table, TableBody, TableRow, TableCell, CircularProgress } from "@src/components/ui"
import { useExtensionState } from "@src/context/ExtensionStateContext"
import { useSelectedModel } from "@/components/ui/hooks/useSelectedModel"
import { vscode } from "@src/utils/vscode"

import Thumbnails from "../common/Thumbnails"
import { TaskTitleEditor } from "../history/TaskTitleEditor"
import { TaskActions } from "./TaskActions"
import { isShowableTimestamp, MessageTimestamp } from "./MessageTimestamp"
import { ContextWindowProgress } from "./ContextWindowProgress"
import { Mention } from "./Mention"
import { TodoListDisplay } from "./TodoListDisplay"
import { LucideIconButton } from "./LucideIconButton"
import { RemoteSessionButton, type RemoteSessionState } from "./RemoteSessionButton"

export interface TaskHeaderProps {
	task: ClineMessage
	tokensIn: number
	tokensOut: number
	cacheWrites?: number
	cacheReads?: number
	totalCost: number
	aggregatedCost?: number
	hasSubtasks?: boolean
	parentTaskId?: string
	costBreakdown?: string
	contextTokens: number
	buttonsDisabled: boolean
	handleCondenseContext: (taskId: string) => void
	todos?: any[]
}

const TaskHeader = ({
	task,
	tokensIn,
	tokensOut,
	cacheWrites,
	cacheReads,
	totalCost,
	aggregatedCost,
	hasSubtasks,
	parentTaskId,
	costBreakdown,
	contextTokens,
	buttonsDisabled,
	handleCondenseContext,
	todos,
}: TaskHeaderProps) => {
	const { t } = useAppTranslation()
	const {
		apiConfiguration,
		currentTaskItem,
		timeFormat,
		dateFormat,
		zooCodeIsAuthenticated,
		zooCodeBaseUrl,
		remoteControlEnabled,
		remoteControlSessionActive,
		remoteControlAvailable,
		renderContext,
	} = useExtensionState()
	const { id: modelId, info: model } = useSelectedModel(apiConfiguration)
	const [isTaskExpanded, setIsTaskExpanded] = useState(false)
	const [isRenaming, setIsRenaming] = useState(false)
	const customTitle = currentTaskItem?.title || currentTaskItem?.autoTitle

	const textContainerRef = useRef<HTMLDivElement>(null)
	const textRef = useRef<HTMLDivElement>(null)
	const contextWindow = model?.contextWindow
	const hasContextWindow = typeof contextWindow === "number" && contextWindow > 0

	const isZooGateway = apiConfiguration?.apiProvider === providerIdentifiers.zooGateway
	// Remote control follows the sidebar's task; an editor tab runs its own.
	const canShowRemoteSession = Boolean(
		currentTaskItem && renderContext !== "editor" && (zooCodeIsAuthenticated || !isZooGateway),
	)

	const openRemoteDashboard = () => {
		const base = (zooCodeBaseUrl || "https://www.zoocode.dev").replace(/\/$/, "")
		vscode.postMessage({ type: "openExternal", url: `${base}/dashboard/agents/ide` })
	}

	const openProviderSettings = () => {
		vscode.postMessage({ type: "switchTab", tab: "settings" })
	}

	// Connecting takes a few seconds; the extension reports when it has finished, whether it worked or not.
	const [pendingStart, setPendingStart] = useState<{ taskId?: string; requestId: string }>()
	const steerStarting = pendingStart !== undefined && pendingStart.taskId === currentTaskItem?.id
	const [remoteSessionOpen, setRemoteSessionOpen] = useState(false)
	useEvent("message", (event: MessageEvent) => {
		const message: ExtensionMessage = event.data
		if (message.type !== "remoteControlSessionStarted") return
		// A late reply to an earlier start must not end or complete a newer one, also for the same task.
		if (!pendingStart || message.requestId !== pendingStart.requestId) return
		setPendingStart(undefined)
		// The user can have opened another task since, whose popover is another one.
		if (!message.success || !steerStarting) return
		setRemoteSessionOpen(false)
		// Open the dashboard only once the session runs, so it never shows a task that is not shared.
		openRemoteDashboard()
	})

	const startRemoteSessionAndOpenDashboard = () => {
		const taskId = currentTaskItem?.id
		const requestId = crypto.randomUUID()
		setPendingStart({ taskId, requestId })
		vscode.postMessage({ type: "startRemoteControlSession", text: taskId, requestId })
	}

	const endRemoteSession = () => {
		// A start that is still running must not open the dashboard after the user has ended it.
		setPendingStart(undefined)
		vscode.postMessage({ type: "endRemoteControlSession" })
	}

	const remoteSessionState = ((): RemoteSessionState => {
		// The session turns on before its first contact with Zoo, which would read as a lost connection.
		if (remoteControlEnabled && !steerStarting) return remoteControlAvailable ? "active" : "reconnecting"
		return isZooGateway ? "offer" : "needs-gateway"
	})()

	const remoteSessionButton = canShowRemoteSession && (
		<RemoteSessionButton
			state={remoteSessionState}
			starting={steerStarting}
			canEnd={Boolean(remoteControlEnabled || remoteControlSessionActive)}
			open={remoteSessionOpen}
			onOpenChange={setRemoteSessionOpen}
			onStart={startRemoteSessionAndOpenDashboard}
			onEnd={endRemoteSession}
			onOpenDashboard={openRemoteDashboard}
			onOpenSettings={openProviderSettings}
		/>
	)

	// Calculate maxTokens (reserved for output) once for reuse in percentage and tooltip
	const maxTokens = useMemo(
		() =>
			model
				? getModelMaxOutputTokens({
						modelId,
						model,
						settings: apiConfiguration,
					})
				: 0,
		[model, modelId, apiConfiguration],
	)
	// vscode-lm reports maxTokens: -1 (unlimited); a negative reserve must not distort the window math.
	const reservedForOutput = maxTokens && maxTokens > 0 ? maxTokens : 0

	const condenseButton = (
		<LucideIconButton
			title={t("chat:task.condenseContext")}
			icon={ListChevronsDownUp}
			disabled={buttonsDisabled}
			onClick={() => currentTaskItem && handleCondenseContext(currentTaskItem.id)}
		/>
	)

	// Kept together, so that both move below the context bar when a narrow sidebar has no room beside it.
	const headerButtons = (
		<div className="ml-auto flex shrink-0 items-center gap-1">
			{remoteSessionButton}
			{condenseButton}
		</div>
	)

	const hasTodos = todos && Array.isArray(todos) && todos.length > 0

	// Determine if this is a subtask (has a parent)
	const isSubtask = !!parentTaskId

	const handleBackToParent = () => {
		if (parentTaskId) {
			vscode.postMessage({ type: "showTaskWithId", text: parentTaskId })
		}
	}

	// Is this task itself a delegated parent still waiting on a subtask? See #559.
	const awaitingChildId = currentTaskItem?.status === "delegated" ? currentTaskItem.awaitingChildId : undefined

	const handleGoToSubtask = () => {
		if (awaitingChildId) {
			vscode.postMessage({ type: "showTaskWithId", text: awaitingChildId })
		}
	}

	return (
		<div className="group pt-2 pb-0 px-3">
			{isSubtask && (
				<div className="mb-2" onClick={(e) => e.stopPropagation()}>
					<Button
						variant="ghost"
						size="sm"
						onClick={handleBackToParent}
						className="flex items-center gap-1.5 text-xs text-vscode-descriptionForeground hover:text-vscode-foreground">
						<ArrowLeft className="size-3" />
						{t("chat:task.backToParentTask")}
					</Button>
				</div>
			)}
			{awaitingChildId && (
				<div className="mb-2" onClick={(e) => e.stopPropagation()}>
					<Button
						variant="ghost"
						size="sm"
						onClick={handleGoToSubtask}
						className="flex items-center gap-1.5 text-xs text-vscode-descriptionForeground hover:text-vscode-foreground">
						<span className="codicon codicon-sync text-[11px]" />
						{t("chat:task.waitingOnSubtask")}
						<ArrowRight className="size-3" />
					</Button>
				</div>
			)}
			<div
				className={cn(
					"px-3 pt-2.5 pb-2 flex flex-col gap-1.5 relative z-1 cursor-pointer",
					"bg-vscode-input-background hover:bg-vscode-input-background/90",
					"text-vscode-foreground/80 hover:text-vscode-foreground",
					"shadow-lg shadow-vscode-sideBar-background/50 rounded-xl",
					hasTodos && "border-b-0",
				)}
				onClick={(e) => {
					// Don't expand if clicking on todos section
					if (e.target instanceof Element && e.target.closest("[data-todo-list]")) {
						return
					}

					// Don't expand if clicking on buttons or interactive elements
					if (
						e.target instanceof Element &&
						(e.target.closest("button") ||
							e.target.closest('[role="button"]') ||
							e.target.closest("[data-radix-popper-content-wrapper]") ||
							e.target.closest("img") ||
							e.target.tagName === "IMG")
					) {
						return
					}

					// Don't expand/collapse if user is selecting text
					const selection = window.getSelection()
					if (selection && selection.toString().length > 0) {
						return
					}

					setIsTaskExpanded(!isTaskExpanded)
				}}>
				<div className="flex justify-between items-center gap-0">
					<div className="flex items-center select-none grow min-w-0">
						<div className="grow min-w-0">
							{isTaskExpanded &&
								(isRenaming && currentTaskItem ? (
									<TaskTitleEditor
										item={currentTaskItem}
										onDone={() => setIsRenaming(false)}
										className="text-sm"
									/>
								) : (
									<span className="font-bold">{customTitle || t("chat:task.title")}</span>
								))}
							{!isTaskExpanded && (
								<div className="flex items-center gap-2 whitespace-nowrap overflow-hidden text-ellipsis">
									{customTitle ? (
										<span className="overflow-hidden text-ellipsis">{customTitle}</span>
									) : (
										<Mention text={task.text} />
									)}
								</div>
							)}
						</div>
						<div className="flex items-center shrink-0 ml-2" onClick={(e) => e.stopPropagation()}>
							<StandardTooltip content={isTaskExpanded ? t("chat:task.collapse") : t("chat:task.expand")}>
								<button
									onClick={() => setIsTaskExpanded(!isTaskExpanded)}
									className="shrink-0 min-h-[20px] min-w-[20px] p-[2px] cursor-pointer opacity-85 hover:opacity-100 bg-transparent border-none rounded-md">
									{isTaskExpanded ? (
										<ChevronUp size={16} />
									) : (
										<ChevronDown size={16} className="opacity-0 group-hover:opacity-100" />
									)}
								</button>
							</StandardTooltip>
						</div>
					</div>
				</div>
				{!isTaskExpanded && (
					<div
						className="flex items-center justify-between text-sm text-muted-foreground/70"
						onClick={(e) => e.stopPropagation()}>
						<div className="flex items-center gap-2">
							{hasContextWindow && (
								<StandardTooltip
									content={(() => {
										const availableSpace = contextWindow - (contextTokens || 0) - reservedForOutput

										return (
											<Table className="text-base ml-1.5">
												<TableBody>
													<TableRow>
														<TableCell className="font-medium whitespace-nowrap">
															{t("chat:tokenProgress.tokensUsedLabel")}
														</TableCell>
														<TableCell className="text-right text-[0.9em] font-mono">
															{formatLargeNumber(contextTokens || 0, t)} /{" "}
															{formatLargeNumber(contextWindow, t)}
														</TableCell>
													</TableRow>
													{reservedForOutput > 0 && (
														<TableRow>
															<TableCell className="font-medium whitespace-nowrap">
																{t("chat:tokenProgress.reservedForResponseLabel")}
															</TableCell>
															<TableCell className="text-right text-[0.9em] font-mono">
																{formatLargeNumber(reservedForOutput, t)}
															</TableCell>
														</TableRow>
													)}
													{availableSpace > 0 && (
														<TableRow>
															<TableCell className="font-medium whitespace-nowrap">
																{t("chat:tokenProgress.availableSpaceLabel")}
															</TableCell>
															<TableCell className="text-right text-[0.9em] font-mono">
																{formatLargeNumber(availableSpace, t)}
															</TableCell>
														</TableRow>
													)}
												</TableBody>
											</Table>
										)
									})()}
									side="top"
									sideOffset={8}>
									<span className="flex items-center gap-1.5">
										{(() => {
											// Calculate percentage of available input space used
											// Available input space = context window - reserved for output
											const availableInputSpace = contextWindow - reservedForOutput
											const percentage =
												availableInputSpace > 0
													? Math.round(((contextTokens || 0) / availableInputSpace) * 100)
													: 0
											return (
												<>
													<CircularProgress percentage={percentage} />
													<span>{percentage}%</span>
												</>
											)
										})()}
									</span>
								</StandardTooltip>
							)}
							{!!totalCost && (
								<>
									{hasContextWindow && <span>·</span>}
									<StandardTooltip
										content={
											hasSubtasks ? (
												<div>
													<div>
														{t("chat:costs.totalWithSubtasks", {
															cost: (aggregatedCost ?? totalCost).toFixed(2),
														})}
													</div>
													{costBreakdown && (
														<div className="text-xs mt-1">{costBreakdown}</div>
													)}
												</div>
											) : (
												<div>{t("chat:costs.total", { cost: totalCost.toFixed(2) })}</div>
											)
										}
										side="top"
										sideOffset={8}>
										<>
											<span>
												${(aggregatedCost ?? totalCost).toFixed(2)}
												{hasSubtasks && (
													<span
														className="text-xs ml-1"
														title={t("chat:costs.includesSubtasks")}>
														*
													</span>
												)}
											</span>
										</>
									</StandardTooltip>
								</>
							)}
						</div>
						<div
							className="flex flex-wrap items-center justify-end gap-1 ml-8 w-60 min-w-[120px] shrink"
							onClick={(e) => e.stopPropagation()}>
							{hasContextWindow && (
								<ContextWindowProgress
									contextWindow={contextWindow}
									contextTokens={contextTokens || 0}
									maxTokens={maxTokens ?? undefined}
								/>
							)}
							{headerButtons}
						</div>
					</div>
				)}
				{/* Expanded state: Show task text and images */}
				{isTaskExpanded && (
					<>
						<div
							ref={textContainerRef}
							className="text-vscode-font-size overflow-y-auto break-words break-anywhere relative">
							<div
								ref={textRef}
								className="overflow-auto max-h-80 whitespace-pre-wrap break-words break-anywhere cursor-text py-0.5"
								style={{
									display: "-webkit-box",
									WebkitLineClamp: "unset",
									WebkitBoxOrient: "vertical",
								}}>
								<Mention text={task.text} />
							</div>
						</div>
						{task.images && task.images.length > 0 && <Thumbnails images={task.images} />}

						{/* When the task's first message was sent (follows the Time/Date format settings). */}
						{isShowableTimestamp(task.ts) && (
							<div onClick={(e) => e.stopPropagation()}>
								<MessageTimestamp ts={task.ts} timeFormat={timeFormat} dateFormat={dateFormat} />
							</div>
						)}

						<div onClick={(e) => e.stopPropagation()}>
							<TaskActions
								item={currentTaskItem}
								buttonsDisabled={buttonsDisabled}
								onRename={isRenaming ? undefined : () => setIsRenaming(true)}
							/>
						</div>

						<div className="pt-3 mt-2 -mx-2.5 px-2.5 border-t border-vscode-sideBar-background">
							<table className="w-full text-sm">
								<tbody>
									<tr>
										<th
											className="font-medium text-left align-top w-1 whitespace-nowrap pr-3 h-[24px]"
											data-testid={hasContextWindow ? "context-window-label" : undefined}>
											{hasContextWindow && t("chat:task.contextWindow")}
										</th>
										<td className="font-light align-top">
											<div className="max-w-md -mt-1.5 flex flex-wrap gap-1">
												{hasContextWindow && (
													<ContextWindowProgress
														contextWindow={contextWindow}
														contextTokens={contextTokens || 0}
														maxTokens={maxTokens ?? undefined}
													/>
												)}
												{headerButtons}
											</div>
										</td>
									</tr>

									<tr>
										<th className="font-medium text-left align-top w-1 whitespace-nowrap pr-3 h-[24px]">
											{t("chat:task.tokens")}
										</th>
										<td className="font-light align-top">
											<div className="flex items-center gap-1 flex-wrap">
												{typeof tokensIn === "number" && tokensIn > 0 && (
													<span>↑ {formatLargeNumber(tokensIn, t)}</span>
												)}
												{typeof tokensOut === "number" && tokensOut > 0 && (
													<span>↓ {formatLargeNumber(tokensOut, t)}</span>
												)}
											</div>
										</td>
									</tr>

									{((typeof cacheReads === "number" && cacheReads > 0) ||
										(typeof cacheWrites === "number" && cacheWrites > 0)) && (
										<tr>
											<th className="font-medium text-left align-top w-1 whitespace-nowrap pr-3 h-[24px]">
												{t("chat:task.cache")}
											</th>
											<td className="font-light align-top">
												<div className="flex items-center gap-1 flex-wrap">
													{typeof cacheWrites === "number" && cacheWrites > 0 && (
														<>
															<HardDriveDownload className="size-2.5" />
															<span>{formatLargeNumber(cacheWrites, t)}</span>
														</>
													)}
													{typeof cacheReads === "number" && cacheReads > 0 && (
														<>
															<HardDriveUpload className="size-2.5" />
															<span>{formatLargeNumber(cacheReads, t)}</span>
														</>
													)}
												</div>
											</td>
										</tr>
									)}

									{!!totalCost && (
										<tr>
											<th className="font-medium text-left align-top w-1 whitespace-nowrap pr-3 h-[24px]">
												{t("chat:task.apiCost")}
											</th>
											<td className="font-light align-top">
												<StandardTooltip
													content={
														hasSubtasks ? (
															<div>
																<div>
																	{t("chat:costs.totalWithSubtasks", {
																		cost: (aggregatedCost ?? totalCost).toFixed(2),
																	})}
																</div>
																{costBreakdown && (
																	<div className="text-xs mt-1">{costBreakdown}</div>
																)}
															</div>
														) : (
															<div>
																{t("chat:costs.total", { cost: totalCost.toFixed(2) })}
															</div>
														)
													}
													side="top"
													sideOffset={8}>
													<span>
														${(aggregatedCost ?? totalCost).toFixed(2)}
														{hasSubtasks && (
															<span
																className="text-xs ml-1"
																title={t("chat:costs.includesSubtasks")}>
																*
															</span>
														)}
													</span>
												</StandardTooltip>
											</td>
										</tr>
									)}

									{/* Size display */}
									{!!currentTaskItem?.size && currentTaskItem.size > 0 && (
										<tr>
											<th className="font-medium text-left align-top w-1 whitespace-nowrap pr-2 h-[20px]">
												{t("chat:task.size")}
											</th>
											<td className="font-light align-top">
												{prettyBytes(currentTaskItem.size)}
											</td>
										</tr>
									)}
								</tbody>
							</table>
						</div>
					</>
				)}
				{/* Todo list - always shown at bottom when todos exist */}
				{hasTodos && <TodoListDisplay todos={todos ?? (task as any)?.tool?.todos ?? []} />}
			</div>
		</div>
	)
}

export default memo(TaskHeader)
