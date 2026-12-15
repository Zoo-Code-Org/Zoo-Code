import type { MentionSegment } from "@roo-code/types"
import { Task } from "../task/Task"
import { ClineProvider } from "./ClineProvider"
import { PartialCheckpointRestoreError } from "../checkpoints/PartialCheckpointRestoreError"
import * as vscode from "vscode"

import { t } from "../../i18n"

const restoringTasks = new WeakSet<Task>()

export interface CheckpointRestoreConfig {
	provider: ClineProvider
	currentCline: Task
	messageTs: number
	messageIndex: number
	checkpoint: { hash: string }
	operation: "delete" | "edit"
	editData?: {
		editedContent: string
		images?: string[]
		segments?: MentionSegment[]
		apiConversationHistoryIndex: number
	}
}

/**
 * Handles checkpoint restoration for both delete and edit operations.
 * This consolidates the common logic while handling operation-specific behavior.
 */
export async function handleCheckpointRestoreOperation(config: CheckpointRestoreConfig): Promise<void> {
	const { provider, currentCline, messageTs, checkpoint, operation, editData } = config
	if (restoringTasks.has(currentCline)) throw new Error("A checkpoint restore is already in progress for this task.")
	restoringTasks.add(currentCline)

	let checkpointRestored = false
	const wasAborted = currentCline.abort

	try {
		checkpointRestored = await currentCline.checkpointRestore({
			ts: messageTs,
			commitHash: checkpoint.hash,
			mode: "restore",
			operation,
			restart: false,
		})
		if (!checkpointRestored) throw new Error("The requested checkpoint is no longer available.")

		// Reopen only the owning task, once, after both histories were written.
		await provider.restartTaskIfCurrent(currentCline, undefined, {
			requireExisting: true,
			pendingEdit:
				operation === "edit" && editData
					? { ...editData, messageTs, messageIndex: config.messageIndex }
					: undefined,
		})
	} catch (error) {
		console.error(`Error in checkpoint restore (${operation}):`, error)
		void vscode.window.showErrorMessage(
			t("common:errors.checkpoint_restore_failed", {
				error: error instanceof Error ? error.message : String(error),
			}),
		)
		if (
			!checkpointRestored &&
			(!wasAborted || operation === "delete") &&
			currentCline.abort &&
			provider.getCurrentTask() === currentCline &&
			!(error instanceof PartialCheckpointRestoreError)
		) {
			try {
				const restart = t("common:checkpoints.restart")
				const response = await vscode.window.showWarningMessage(
					t("common:checkpoints.restart_after_restore_failure"),
					restart,
				)
				if (response === restart) {
					await provider.restartTaskIfCurrent(currentCline)
				}
			} catch (restartError) {
				console.error("Failed to restart task after checkpoint restore failure:", restartError)
			}
		}
		throw error
	} finally {
		restoringTasks.delete(currentCline)
	}
}
