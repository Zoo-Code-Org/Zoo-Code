import { RooCodeEventName } from "@roo-code/types"
import { Task } from "../task/Task"
import { ClineProvider } from "./ClineProvider"
import { saveTaskMessages } from "../task-persistence"
import * as vscode from "vscode"
import pWaitFor from "p-wait-for"

import { t } from "../../i18n"

const restartOffers = new WeakMap<Task, AbortController>()

// VS Code does not expose a close handle for notifications. Settle our wait even
// if the user leaves the notification open, so a late click cannot revive a task.
async function waitForRestart(task: Task, attempt: AbortController, restart: string) {
	const cancel = () => attempt.abort()
	const cancelled = new Promise<undefined>((resolve) => {
		attempt.signal.addEventListener("abort", () => resolve(undefined), { once: true })
	})
	const timeout = setTimeout(cancel, 5 * 60_000)
	task.once(RooCodeEventName.TaskUnfocused, cancel)
	try {
		return await Promise.race([
			vscode.window.showWarningMessage(t("common:checkpoints.restart_after_restore_failure"), restart),
			cancelled,
		])
	} finally {
		clearTimeout(timeout)
		task.off(RooCodeEventName.TaskUnfocused, cancel)
	}
}

export interface CheckpointRestoreConfig {
	provider: ClineProvider
	currentCline: Task
	messageTs: number
	messageId?: string
	messageIndex: number
	checkpoint: { hash: string }
	operation: "delete" | "edit"
	editData?: {
		editedContent: string
		images?: string[]
		apiConversationHistoryIndex: number
	}
}

/**
 * Handles checkpoint restoration for both delete and edit operations.
 * This consolidates the common logic while handling operation-specific behavior.
 */
export async function handleCheckpointRestoreOperation(config: CheckpointRestoreConfig): Promise<void> {
	const { provider, currentCline, messageTs, messageId, checkpoint, operation, editData } = config

	// A second attempt can fail on the very same Task while its earlier warning is open.
	restartOffers.get(currentCline)?.abort()
	const attempt = new AbortController()
	restartOffers.set(currentCline, attempt)
	let checkpointRestored = false
	let pendingEditOwner: object | undefined

	try {
		// For delete operations, ensure the task is properly aborted to handle any pending ask operations
		// This prevents "Current ask promise was ignored" errors
		// For edit operations, we don't abort because the checkpoint restore will handle it
		if (operation === "delete" && currentCline && !currentCline.abort) {
			await currentCline.abortTask()
			// Wait a bit for the abort to complete
			await pWaitFor(() => currentCline.abort === true, {
				timeout: 1000,
				interval: 50,
			}).catch(() => {
				// Continue even if timeout - the abort flag should be set
			})
		}

		// For edit operations, set up pending edit data before restoration
		if (operation === "edit" && editData) {
			const operationId = `task-${currentCline.taskId}`
			pendingEditOwner = provider.setPendingEditOperation(operationId, {
				messageTs,
				editedContent: editData.editedContent,
				images: editData.images,
				messageIndex: config.messageIndex,
				apiConversationHistoryIndex: editData.apiConversationHistoryIndex,
			})
		}

		// Perform the checkpoint restoration
		await currentCline.checkpointRestore({
			ts: messageTs,
			...(messageId ? { messageId } : {}),
			commitHash: checkpoint.hash,
			mode: "restore",
			operation,
			...(operation === "delete" ? { reloadTask: false } : {}),
		})

		checkpointRestored = true

		// For delete operations, we need to save messages and reinitialize
		// For edit operations, the reinitialization happens automatically
		// and processes the pending edit
		if (operation === "delete") {
			// Save the updated messages to disk after checkpoint restoration
			await saveTaskMessages({
				messages: currentCline.clineMessages,
				taskId: currentCline.taskId,
				globalStoragePath: provider.contextProxy.globalStorageUri.fsPath,
			})

			// A task switch while persistence was pending owns the panel now.
			await provider.restartTaskIfCurrent(currentCline)
		}
		// For edit operations, the task cancellation in checkpointRestore
		// will trigger reinitialization, which will process pendingEditAfterRestore
	} catch (error) {
		if (operation === "edit" && !checkpointRestored && pendingEditOwner) {
			provider.clearPendingEditOperation(`task-${currentCline.taskId}`, pendingEditOwner)
		}
		console.error(`Error in checkpoint restore (${operation}):`, error)
		void vscode.window.showErrorMessage(
			t("common:errors.checkpoint_restore_failed", {
				error: error instanceof Error ? error.message : String(error),
			}),
		)
		if (operation === "delete" && currentCline.abort && provider.getCurrentTask() === currentCline) {
			// A notification can stay open indefinitely. Only the failed task may restart.
			const offerRestart = async () => {
				const restart = t("common:checkpoints.restart")
				if (restartOffers.get(currentCline) !== attempt) return
				const response = await waitForRestart(currentCline, attempt, restart)
				const stillRequested = () => !attempt.signal.aborted && restartOffers.get(currentCline) === attempt
				if (response === restart && stillRequested() && provider.getCurrentTask() === currentCline) {
					await provider.restartTaskIfCurrent(currentCline, stillRequested)
				}
			}
			void offerRestart().catch((error: unknown) =>
				console.error("Failed to restart task after checkpoint restore failure:", error),
			)
		}
		throw error
	}
}
