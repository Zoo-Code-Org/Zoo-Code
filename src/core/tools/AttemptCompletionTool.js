import * as vscode from "vscode";
import { RooCodeEventName } from "@roo-code/types";
import { formatResponse } from "../prompts/responses";
import { Package } from "../../shared/package";
import { t } from "../../i18n";
import { BaseTool } from "./BaseTool";
import { sanitizeToolUseId } from "../../utils/tool-id";
import { parentAwaitsChild } from "../task-persistence/taskLifecycle";
export class AttemptCompletionTool extends BaseTool {
    name = "attempt_completion";
    async execute(params, task, callbacks) {
        const { result } = params;
        const { handleError, pushToolResult, askFinishSubTaskApproval, toolCallId } = callbacks;
        // Prevent attempt_completion if any tool failed in the current turn
        if (task.didToolFailInCurrentTurn) {
            const errorMsg = t("common:errors.attempt_completion_tool_failed");
            await task.say("error", errorMsg);
            pushToolResult(formatResponse.toolError(errorMsg));
            return;
        }
        const preventCompletionWithOpenTodos = vscode.workspace
            .getConfiguration(Package.name)
            .get("preventCompletionWithOpenTodos", false);
        const hasIncompleteTodos = task.todoList && task.todoList.some((todo) => todo.status !== "completed");
        if (preventCompletionWithOpenTodos && hasIncompleteTodos) {
            task.consecutiveMistakeCount++;
            task.recordToolError("attempt_completion");
            pushToolResult(formatResponse.toolError("Cannot complete task while there are incomplete todos. Please finish all todos before attempting completion."));
            return;
        }
        try {
            if (!result) {
                task.consecutiveMistakeCount++;
                task.recordToolError("attempt_completion");
                pushToolResult(await task.sayAndCreateMissingParamError("attempt_completion", "result"));
                return;
            }
            task.consecutiveMistakeCount = 0;
            await task.say("completion_result", result, undefined, false);
            // Whether this attempt_completion call is a stale replay of an already-completed
            // subtask (user revisiting it from history) rather than a live model-initiated
            // completion. Determined below, before telemetry is flushed, so a replay -- which
            // runs this handler again on a fresh Task instance with a zero telemetry baseline
            // -- doesn't produce a duplicate "attempt_completion" installment for work that
            // was already reported when the subtask first completed.
            let isStaleHistoryReplay = false;
            // Whether the delegation branch below already flushed telemetry (it needs to
            // flush before delegateToParent, which may return early) -- prevents the shared
            // fallthrough flush from double-reporting when delegation falls through to
            // "continue" instead of returning.
            let hasFlushedTelemetry = false;
            // Check for subtask using parentTaskId (metadata-driven delegation)
            if (task.parentTaskId) {
                // Check if this subtask has already completed and returned to parent
                // to prevent duplicate tool_results when user revisits from history
                const provider = task.providerRef.deref();
                if (provider) {
                    let historyLookupTaskId = task.taskId;
                    try {
                        const { historyItem } = await provider.getTaskWithId(task.taskId);
                        const status = historyItem?.status;
                        if (status === "completed") {
                            // Subtask already completed - skip delegation flow entirely
                            // Fall through to normal completion ask flow below (outside this if block)
                            // This shows the user the completion result and waits for acceptance
                            // without injecting another tool_result to the parent
                            isStaleHistoryReplay = true;
                        }
                        else if (status === "active" || status === "interrupted") {
                            historyLookupTaskId = task.parentTaskId;
                            const { historyItem: parentHistory } = await provider.getTaskWithId(task.parentTaskId);
                            if (parentAwaitsChild(parentHistory, task.taskId)) {
                                const pendingActionId = toolCallId ? sanitizeToolUseId(toolCallId) : undefined;
                                if (pendingActionId) {
                                    const pendingAction = {
                                        kind: "finish_subtask",
                                        actionId: pendingActionId,
                                        approvalText: JSON.stringify({ tool: "finishTask" }),
                                        parentTaskId: task.parentTaskId,
                                        result,
                                    };
                                    await provider.setPendingTaskAction(task.taskId, pendingAction);
                                    task.setPendingTaskAction(pendingAction);
                                }
                                // Known not to be a stale history replay (status was "active", not
                                // "completed"), so flush telemetry before the delegation call, which
                                // may return early below. hasFlushedTelemetry prevents the shared
                                // fallthrough flush further down from double-reporting if delegation
                                // falls through to "continue" instead of returning.
                                task.flushTelemetryInstallment("attempt_completion");
                                hasFlushedTelemetry = true;
                                try {
                                    const persistenceReady = await task.waitForCurrentAssistantMessagePersistence();
                                    if (!persistenceReady)
                                        return;
                                }
                                catch (error) {
                                    await handleError("persisting task completion", error);
                                    return;
                                }
                                const delegation = await this.delegateToParent(task, result, provider, pendingActionId, askFinishSubTaskApproval, pushToolResult);
                                if (delegation !== "continue")
                                    return;
                            }
                            else {
                                // Parent already detached, such as when the user cancelled this child.
                                // Fall through to the normal completion ask flow.
                                const msg = `[AttemptCompletionTool] Skipping delegation for child ${task.taskId}: ` +
                                    `parent ${task.parentTaskId} is not awaiting this child. ` +
                                    `Diagnostic: { childStatus: "${status}", parentStatus: "${parentHistory?.status}", awaitingChildId: "${parentHistory?.awaitingChildId}" }`;
                                provider.log(msg);
                                console.warn(msg);
                            }
                        }
                        else {
                            // Unexpected status (undefined or "delegated") - log error and skip delegation
                            // undefined indicates a bug in status persistence during child creation
                            // "delegated" would mean this child has its own grandchild pending (shouldn't reach attempt_completion)
                            provider.log(`[AttemptCompletionTool] Unexpected child task status "${status}" for task ${task.taskId}. ` +
                                `Expected "active", "interrupted", or "completed". Skipping delegation to prevent data corruption.`);
                            // Fall through to normal completion ask flow
                        }
                    }
                    catch (err) {
                        // If we can't get the history, log error and skip delegation
                        provider.log(`[AttemptCompletionTool] Failed to get history for task ${historyLookupTaskId}: ${err?.message ?? String(err)}. ` +
                            `Skipping delegation.`);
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
                task.emitFinalTokenUsageUpdate();
                task.flushTelemetryInstallment("attempt_completion");
            }
            const { response, text, images, queuedMessageId, segments } = await task.ask("completion_result", "", false);
            if (response === "yesButtonClicked") {
                // A skipped handoff (a transient gate miss or a failed reopen) used to
                // land here: the user accepted the completion ask, the provider recorded
                // the child "completed", and every later attempt_completion then stopped
                // as a stale replay - the result never reached the orchestrator (#2677).
                // While the parent still awaits this child, the yes button re-attempts
                // the handoff instead of acknowledging the child in place.
                if (!isStaleHistoryReplay && task.parentTaskId) {
                    const provider = task.providerRef.deref();
                    if (provider && (await this.parentStillAwaitingChild(task, provider))) {
                        const delegation = await this.delegateToParent(task, result, provider, undefined, askFinishSubTaskApproval, pushToolResult);
                        if (delegation !== "continue") {
                            return;
                        }
                        // "continue": the reopen found the parent detached after all.
                        // Fall through to the plain acknowledgment below.
                    }
                }
                // A stale history replay reruns this handler on a fresh Task instance for a
                // subtask that already completed (and already emitted TaskCompleted) the first
                // time through -- re-acknowledging it from history must not emit it again.
                if (!isStaleHistoryReplay) {
                    try {
                        await this.emitPublicTaskCompleted(task);
                    }
                    catch (error) {
                        await handleError("persisting task completion", error);
                    }
                }
                return;
            }
            // User provided feedback - push tool result to continue the conversation
            if (queuedMessageId) {
                const persisted = await task.persistQueuedFeedbackAndAcknowledge(queuedMessageId, text, images);
                if (!persisted) {
                    throw new Error(`Failed to persist queued completion feedback ${queuedMessageId}`);
                }
            }
            else {
                await task.say("user_feedback", text ?? "", images);
            }
            const feedbackText = `<user_message>\n${text}\n</user_message>`;
            // Only user segments expand. The tool result repeats the text by design.
            task.userMessageContent.push(...(await task.userInputContent(text ?? "", segments)));
            pushToolResult(formatResponse.toolResult(feedbackText, images));
        }
        catch (error) {
            await handleError("inspecting site", error);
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
    async delegateToParent(task, result, provider, pendingActionId, askFinishSubTaskApproval, pushToolResult) {
        const didApprove = await askFinishSubTaskApproval();
        if (!didApprove) {
            pushToolResult(formatResponse.toolDenied());
            return "denied";
        }
        if (!(await task.waitForCurrentAssistantMessagePersistence())) {
            return;
        }
        const didReopen = await provider.reopenParentFromDelegation({
            parentTaskId: task.parentTaskId,
            childTaskId: task.taskId,
            completionResultSummary: result,
            ...(pendingActionId && { pendingActionId }),
        });
        if (didReopen === false) {
            if (pendingActionId) {
                await provider.clearPendingTaskAction(task.taskId, pendingActionId);
            }
            return "continue";
        }
        pushToolResult("");
        task.emitFinalTokenUsageUpdate();
        provider.emitDelegatedTaskCompleted(task.taskId, task.getTokenUsage(), task.toolUsage);
        return "delegated";
    }
    /**
     * Re-reads the delegation gate before a retried handoff: the parent record
     * must still await this child. A read failure counts as "not awaiting", so
     * the caller keeps the plain acknowledgment path (#2677).
     */
    async parentStillAwaitingChild(task, provider) {
        if (!task.parentTaskId) {
            return false;
        }
        try {
            const { historyItem: parentHistory } = await provider.getTaskWithId(task.parentTaskId);
            return parentAwaitsChild(parentHistory, task.taskId);
        }
        catch {
            return false;
        }
    }
    async handlePartial(task, block) {
        const result = block.params.result;
        const command = block.params.command;
        const lastMessage = task.clineMessages.at(-1);
        if (command) {
            if (lastMessage && lastMessage.ask === "command") {
                await task.ask("command", command ?? "", block.partial).catch(() => { });
            }
            else {
                await task.say("completion_result", result ?? "", undefined, false);
                await task.ask("command", command ?? "", block.partial).catch(() => { });
            }
        }
        else {
            await task.say("completion_result", result ?? "", undefined, block.partial);
        }
    }
    /**
     * Emits the public RooCodeEventName.TaskCompleted API event. Only called once the
     * task is genuinely finished (user accepted, or a subtask was successfully delegated
     * back to its parent) and the matching assistant turn is restart-visible -- unlike the
     * PostHog telemetry flush, which reports on every model-initiated attempt_completion call.
     */
    async emitPublicTaskCompleted(task) {
        const persistenceReady = await task.waitForCurrentAssistantMessagePersistence();
        if (!persistenceReady)
            return;
        // Force final token usage update before emitting TaskCompleted.
        // This ensures the latest stats are captured regardless of throttle timer.
        task.emitFinalTokenUsageUpdate();
        task.emit(RooCodeEventName.TaskCompleted, task.taskId, task.getTokenUsage(), task.toolUsage);
    }
}
export const attemptCompletionTool = new AttemptCompletionTool();
//# sourceMappingURL=AttemptCompletionTool.js.map