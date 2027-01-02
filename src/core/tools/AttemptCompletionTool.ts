import * as vscode from "vscode"

import { RooCodeEventName, type HistoryItem, type PendingTaskAction } from "@roo-code/types"

import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { Package } from "../../shared/package"
import type { ToolUse } from "../../shared/tools"
import { t } from "../../i18n"

import { BaseTool, ToolCallbacks } from "./BaseTool"
import { sanitizeToolUseId } from "../../utils/tool-id"
import { parentAwaitsChild } from "../task-persistence/taskLifecycle"

interface AttemptCompletionParams {
	result: string
	command?: string
}

type FinishSubtaskAction = Extract<PendingTaskAction, { kind: "finish_subtask" }>

export interface AttemptCompletionCallbacks extends ToolCallbacks {
	askFinishSubTaskApproval: (completionAskTs?: number) => Promise<boolean>
	toolDescription: () => string
}

/**
 * Interface for provider methods needed by AttemptCompletionTool for delegation handling.
 */
interface DelegationProvider {
	log(message: string): void
	getTaskWithId(id: string): Promise<{ historyItem: HistoryItem }>
	refreshTaskHistoryItem(id: string): Promise<HistoryItem | undefined>
	setPendingTaskAction(taskId: string, pendingAction: PendingTaskAction): Promise<void>
	clearPendingTaskAction(taskId: string, actionId: string): Promise<boolean>
	emitDelegatedTaskCompleted(
		taskId: string,
		tokenUsage: ReturnType<Task["getTokenUsage"]>,
		toolUsage: Task["toolUsage"],
	): void
	reopenParentFromDelegation(params: {
		parentTaskId: string
		childTaskId: string
		completionResultSummary: string
		pendingActionId?: string
	}): Promise<boolean>
}

export class AttemptCompletionTool extends BaseTool<"attempt_completion"> {
	readonly name = "attempt_completion" as const

	async execute(params: AttemptCompletionParams, task: Task, callbacks: AttemptCompletionCallbacks): Promise<void> {
		const { result } = params
		const { handleError, pushToolResult, askFinishSubTaskApproval, toolCallId } = callbacks

		// Prevent attempt_completion if any tool failed in the current turn
		if (task.didToolFailInCurrentTurn) {
			const errorMsg = t("common:errors.attempt_completion_tool_failed")

			await task.say("error", errorMsg)
			pushToolResult(formatResponse.toolError(errorMsg))
			return
		}

		const preventCompletionWithOpenTodos = vscode.workspace
			.getConfiguration(Package.name)
			.get<boolean>("preventCompletionWithOpenTodos", false)

		const hasIncompleteTodos = task.todoList && task.todoList.some((todo) => todo.status !== "completed")

		if (preventCompletionWithOpenTodos && hasIncompleteTodos) {
			task.consecutiveMistakeCount++
			task.recordToolError("attempt_completion")

			pushToolResult(
				formatResponse.toolError(
					"Cannot complete task while there are incomplete todos. Please finish all todos before attempting completion.",
				),
			)

			return
		}

		try {
			if (!result) {
				task.consecutiveMistakeCount++
				task.recordToolError("attempt_completion")
				pushToolResult(await task.sayAndCreateMissingParamError("attempt_completion", "result"))
				return
			}

			task.consecutiveMistakeCount = 0

			const assistantMessageId = task.currentAssistantMessageId
			await task.say("completion_result", result, undefined, false)

			// Whether this attempt_completion call is a stale replay of an already-completed
			// subtask (user revisiting it from history) rather than a live model-initiated
			// completion. Determined below, before telemetry is flushed, so a replay -- which
			// runs this handler again on a fresh Task instance with a zero telemetry baseline
			// -- doesn't produce a duplicate "attempt_completion" installment for work that
			// was already reported when the subtask first completed.
			let isStaleHistoryReplay = false
			// Whether the delegation branch below already flushed telemetry (it needs to
			// flush before delegateToParent, which may return early) -- prevents the shared
			// fallthrough flush from double-reporting when delegation falls through to
			// "continue" instead of returning.
			let hasFlushedTelemetry = false
			// Hoisted so the completion-ask retry can pass the same staged finish_subtask
			// action back to delegateToParent while it is still live.
			let stagedPendingAction: FinishSubtaskAction | undefined

			// Check for subtask using parentTaskId (metadata-driven delegation)
			if (task.parentTaskId) {
				// Check if this subtask has already completed and returned to parent
				// to prevent duplicate tool_results when user revisits from history
				const provider = task.providerRef.deref() as DelegationProvider | undefined
				if (provider) {
					let historyLookupTaskId = task.taskId
					try {
						const { historyItem } = await provider.getTaskWithId(task.taskId)
						const status = historyItem?.status

						if (status === "completed") {
							// Subtask already completed - skip delegation flow entirely
							// Fall through to normal completion ask flow below (outside this if block)
							// This shows the user the completion result and waits for acceptance
							// without injecting another tool_result to the parent
							isStaleHistoryReplay = true
						} else if (status === "active" || status === "interrupted") {
							const pendingActionId = toolCallId ? sanitizeToolUseId(toolCallId) : undefined
							if (pendingActionId) {
								const pendingAction: FinishSubtaskAction = {
									kind: "finish_subtask",
									actionId: pendingActionId,
									...(assistantMessageId && { assistantMessageId }),
									approvalText: JSON.stringify({ tool: "finishTask" }),
									parentTaskId: task.parentTaskId,
									result,
								}
								// Stage the return intent before the parent gate so a transient
								// gate miss or a failed parent read still has a replayable action.
								// Confirmed detachment and local completion acceptance settle it.
								await provider.setPendingTaskAction(task.taskId, pendingAction)
								task.setPendingTaskAction(pendingAction)
								stagedPendingAction = pendingAction
							}

							historyLookupTaskId = task.parentTaskId
							let parentHistory: HistoryItem | undefined = (
								await provider.getTaskWithId(task.parentTaskId)
							).historyItem
							if (!parentAwaitsChild(parentHistory, task.taskId)) {
								// A cached parent read can be stale. One authoritative disk reread
								// separates that from a genuinely detached parent.
								parentHistory = await provider.refreshTaskHistoryItem(task.parentTaskId)
							}

							if (parentAwaitsChild(parentHistory, task.taskId)) {
								// Known not to be a stale history replay (status was "active", not
								// "completed"), so flush telemetry before the delegation call, which
								// may return early below. hasFlushedTelemetry prevents the shared
								// fallthrough flush further down from double-reporting if delegation
								// falls through to "continue" instead of returning.
								task.flushTelemetryInstallment("attempt_completion")
								hasFlushedTelemetry = true

								try {
									const persistenceReady = await task.waitForCurrentAssistantMessagePersistence()
									if (!persistenceReady) return
								} catch (error) {
									await handleError("persisting task completion", error as Error)
									return
								}

								const delegation = await this.delegateToParent(
									task,
									result,
									provider,
									pendingActionId,
									askFinishSubTaskApproval,
									pushToolResult,
								)
								if (delegation !== "continue") return
								if (pendingActionId) {
									// The failed reopen already cleared the staged action.
									stagedPendingAction = undefined
								}
							} else {
								if (parentHistory && stagedPendingAction) {
									// A defined refreshed parent record confirms detachment; do
									// not leave the freshly staged action behind.
									await this.clearStagedPendingAction(task, provider, stagedPendingAction)
									stagedPendingAction = undefined
								}
								// Parent already detached, such as when the user cancelled this child.
								// Fall through to the normal completion ask flow.
								const msg =
									`[AttemptCompletionTool] Skipping delegation for child ${task.taskId}: ` +
									`parent ${task.parentTaskId} is not awaiting this child. ` +
									`Diagnostic: { childStatus: "${status}", parentStatus: "${parentHistory?.status}", awaitingChildId: "${parentHistory?.awaitingChildId}" }`
								provider.log(msg)
								console.warn(msg)
							}
						} else {
							// Unexpected status (undefined or "delegated") - log error and skip delegation
							// undefined indicates a bug in status persistence during child creation
							// "delegated" would mean this child has its own grandchild pending (shouldn't reach attempt_completion)
							provider.log(
								`[AttemptCompletionTool] Unexpected child task status "${status}" for task ${task.taskId}. ` +
									`Expected "active", "interrupted", or "completed". Skipping delegation to prevent data corruption.`,
							)
							// Fall through to normal completion ask flow
						}
					} catch (err) {
						// If we can't get the history, log error and skip delegation
						provider.log(
							`[AttemptCompletionTool] Failed to get history for task ${historyLookupTaskId}: ${(err as Error)?.message ?? String(err)}. ` +
								`Skipping delegation.`,
						)
						// Fall through to normal completion ask flow
					}
				}
			}

			// PostHog telemetry: report here, once per model-initiated attempt_completion
			// call, regardless of whether the user goes on to accept, decline, or give
			// feedback. Gating this on user acceptance previously meant a task that never
			// got an explicit "yes" (declined, abandoned mid-review, etc.) reported nothing
			// at all. This is independent of the public TaskCompleted API event, which still
			// only fires once the task is genuinely finished. Skipped for a stale history
			// replay (revisiting an already-completed subtask) since that reruns this handler
			// on a fresh Task instance and would otherwise double-report work already flushed
			// when the subtask first completed, and skipped if the delegation branch above
			// already flushed.
			if (!isStaleHistoryReplay && !hasFlushedTelemetry) {
				task.emitFinalTokenUsageUpdate()
				task.flushTelemetryInstallment("attempt_completion")
			}

			const { response, text, images, queuedMessageId, segments, askTs } = await task.ask(
				"completion_result",
				"",
				false,
			)

			if (response === "yesButtonClicked") {
				// A skipped handoff (a transient gate miss or a failed reopen) used to
				// land here: the user accepted the completion ask, the provider recorded
				// the child "completed", and every later attempt_completion then stopped
				// as a stale replay - the result never reached the orchestrator (#2677).
				// While the parent still awaits this child, the yes button re-attempts
				// the handoff instead of acknowledging the child in place.
				if (!isStaleHistoryReplay && task.parentTaskId) {
					const provider = task.providerRef.deref() as DelegationProvider | undefined

					if (provider && (await this.parentStillAwaitingChild(task, provider))) {
						const livePendingAction = task["pendingAction"]
						// Retry with the staged action only while the live in-memory action
						// still targets this parent. Otherwise keep the legacy undefined id.
						const retryPendingActionId =
							stagedPendingAction &&
							livePendingAction?.actionId === stagedPendingAction.actionId &&
							livePendingAction?.kind === "finish_subtask" &&
							livePendingAction.parentTaskId === task.parentTaskId &&
							stagedPendingAction.parentTaskId === task.parentTaskId
								? stagedPendingAction.actionId
								: undefined
						const delegation = await this.delegateToParent(
							task,
							result,
							provider,
							retryPendingActionId,
							askFinishSubTaskApproval,
							pushToolResult,
							askTs,
						)

						if (delegation !== "continue") {
							return
						}
						// "continue": the reopen found the parent detached after all.
						// Fall through to the plain acknowledgment below.
						if (retryPendingActionId) {
							stagedPendingAction = undefined
						}
					}
				}
				// A completed history record suppresses duplicate public events. The
				// freshly accepted turn still needs its own save for the shadow state.
				if (isStaleHistoryReplay) {
					if (askTs !== undefined) {
						void task.recordReplayCompletionAfterSave(askTs).catch((error) => {
							console.warn("[AttemptCompletionTool] Failed to record replay completion", error)
						})
					}
					return
				}

				try {
					if (!(await task.waitForCurrentAssistantMessagePersistence())) return
					if (task.abort || task.abandoned) {
						return
					}
					if (stagedPendingAction) {
						const provider = task.providerRef.deref() as DelegationProvider | undefined
						if (provider) {
							// Explicit local acceptance settles the staged return intent.
							await this.clearStagedPendingAction(task, provider, stagedPendingAction)
							if (task.abort || task.abandoned) {
								// Cancellation landed while the clear was in flight: restore the
								// identical return intent so a later revisit can replay it. Retry
								// the provider write once; the clear and restore are not atomic.
								try {
									await provider.setPendingTaskAction(task.taskId, stagedPendingAction)
								} catch (error) {
									provider.log(
										`[AttemptCompletionTool] Failed to restore staged finish_subtask action for task ${task.taskId}; retrying once: ${error instanceof Error ? error.message : String(error)}`,
									)
									await provider.setPendingTaskAction(task.taskId, stagedPendingAction)
								}
								task.setPendingTaskAction(stagedPendingAction)
								return
							}
							stagedPendingAction = undefined
						}
					}
					if (askTs !== undefined && !task.abort && !task.abandoned) {
						task.markCompletionAccepted(askTs)
					}
					this.emitPublicTaskCompleted(task)
				} catch (error) {
					await handleError("persisting task completion", error as Error)
				}
				return
			}

			// User provided feedback - push tool result to continue the conversation
			if (queuedMessageId) {
				const persisted = await task.persistQueuedFeedbackAndAcknowledge(queuedMessageId, text, images)
				if (!persisted) {
					throw new Error(`Failed to persist queued completion feedback ${queuedMessageId}`)
				}
			} else {
				await task.say("user_feedback", text ?? "", images)
			}

			const feedbackText = `<user_message>\n${text}\n</user_message>`
			// Only user segments expand. The tool result repeats the text by design.
			task.userMessageContent.push(...(await task.userInputContent(text ?? "", segments)))
			pushToolResult(formatResponse.toolResult(feedbackText, images))
		} catch (error) {
			await handleError("inspecting site", error as Error)
		}
	}

	/**
	 * Handles the common delegation flow when a subtask completes.
	 * Returns:
	 * - "delegated" when completion was approved and parent resumed
	 * - "denied" when user denied finishing the subtask
	 * - undefined when the persistence generation ended during approval
	 * - "continue" when caller should fall through to normal completion ask flow
	 */
	private async delegateToParent(
		task: Task,
		result: string,
		provider: DelegationProvider,
		pendingActionId: string | undefined,
		askFinishSubTaskApproval: (completionAskTs?: number) => Promise<boolean>,
		pushToolResult: (result: string) => void,
		completionAskTs?: number,
	): Promise<"delegated" | "denied" | "continue" | undefined> {
		const didApprove = await askFinishSubTaskApproval(completionAskTs)

		if (!didApprove) {
			pushToolResult(formatResponse.toolDenied())
			return "denied"
		}
		if (!(await task.waitForCurrentAssistantMessagePersistence())) {
			return
		}

		const didReopen = await provider.reopenParentFromDelegation({
			parentTaskId: task.parentTaskId!,
			childTaskId: task.taskId,
			completionResultSummary: result,
			...(pendingActionId && { pendingActionId }),
		})

		if (didReopen === false) {
			if (pendingActionId) {
				await provider.clearPendingTaskAction(task.taskId, pendingActionId)
				if (task["pendingAction"]?.actionId === pendingActionId) {
					task["pendingAction"] = undefined
				}
			}
			return "continue"
		}

		pushToolResult("")
		task.emitFinalTokenUsageUpdate()
		provider.emitDelegatedTaskCompleted(task.taskId, task.getTokenUsage(), task.toolUsage)
		return "delegated"
	}

	/**
	 * Re-reads the delegation gate before a retried handoff: the parent record
	 * must still await this child. When the cached read fails or misses, one
	 * authoritative disk reread guards against a transient stale cache. A read
	 * failure still counts as "not awaiting", so the caller keeps the plain
	 * acknowledgment path (#2677).
	 */
	private async parentStillAwaitingChild(task: Task, provider: DelegationProvider): Promise<boolean> {
		if (!task.parentTaskId) {
			return false
		}
		let parentHistory: HistoryItem | undefined
		try {
			parentHistory = (await provider.getTaskWithId(task.parentTaskId)).historyItem
		} catch {
			parentHistory = undefined
		}
		if (!parentHistory) {
			try {
				parentHistory = await provider.refreshTaskHistoryItem(task.parentTaskId)
			} catch {
				return false
			}
		}
		return parentAwaitsChild(parentHistory, task.taskId)
	}

	/**
	 * Clears a finish_subtask action staged by this call from the provider store
	 * and the live task. Task exposes no public pending-action reset, so the
	 * in-memory marker clears after the store clear call completes.
	 */
	private async clearStagedPendingAction(
		task: Task,
		provider: DelegationProvider,
		pendingAction: FinishSubtaskAction,
	): Promise<void> {
		await provider.clearPendingTaskAction(task.taskId, pendingAction.actionId)
		if (task["pendingAction"]?.actionId === pendingAction.actionId) {
			task["pendingAction"] = undefined
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"attempt_completion">): Promise<void> {
		const result: string | undefined = block.params.result
		const command: string | undefined = block.params.command

		const lastMessage = task.clineMessages.at(-1)

		if (command) {
			if (lastMessage && lastMessage.ask === "command") {
				await task.ask("command", command ?? "", block.partial).catch(() => {})
			} else {
				await task.say("completion_result", result ?? "", undefined, false)
				await task.ask("command", command ?? "", block.partial).catch(() => {})
			}
		} else {
			await task.say("completion_result", result ?? "", undefined, block.partial)
		}
	}

	/**
	 * Emits the public RooCodeEventName.TaskCompleted API event. Only called once the
	 * task is genuinely finished (user accepted, or a subtask was successfully delegated
	 * back to its parent) and the matching assistant turn is restart-visible -- unlike the
	 * PostHog telemetry flush, which reports on every model-initiated attempt_completion call.
	 */
	private emitPublicTaskCompleted(task: Task): void {
		// Force final token usage update before emitting TaskCompleted.
		// This ensures the latest stats are captured regardless of throttle timer.
		task.emitFinalTokenUsageUpdate()

		task.emit(RooCodeEventName.TaskCompleted, task.taskId, task.getTokenUsage(), task.toolUsage)
	}
}

export const attemptCompletionTool = new AttemptCompletionTool()
