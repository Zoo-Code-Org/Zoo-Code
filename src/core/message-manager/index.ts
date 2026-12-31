import * as path from "path"
import type { ApiMessage } from "../task-persistence"
import { Task } from "../task/Task"
import { snapshotHistory } from "../task-persistence/historySnapshot"
import { cleanupAfterTruncation } from "../condense"
import { OutputInterceptor } from "../../integrations/terminal/OutputInterceptor"
import { getTaskDirectoryPath } from "../../utils/storage"

export interface RewindOptions {
	/** Whether to include the target message in deletion (edit=true, delete=false) */
	includeTargetMessage?: boolean
	/** Skip cleanup for special cases (default: false) */
	skipCleanup?: boolean
	/** API history boundary when the UI target is resolved by ID/index. */
	apiCutoffTs?: number
	/** Stable identity of the UI turn at the API cutoff, if available. */
	apiCutoffMessageId?: string
	/** Result of the cutoff check completed before restoring a checkpoint. */
	validatedApiCutoff?: { index: number | undefined }
}

interface ContextEventIds {
	condenseIds: Set<string>
	truncationIds: Set<string>
}

/**
 * MessageManager provides centralized handling for all conversation rewind operations.
 *
 * This ensures that whenever UI chat history is rewound (delete, edit, checkpoint restore, etc.),
 * the API conversation history is properly maintained, including:
 * - Removing orphaned Summary messages when their condense_context is removed
 * - Removing orphaned truncation markers when their sliding_window_truncation is removed
 * - Cleaning up orphaned condenseParent/truncationParent tags
 *
 * Usage (always access via Task.messageManager getter):
 * ```typescript
 * await task.messageManager.rewindToTimestamp(messageTs, { includeTargetMessage: false })
 * ```
 *
 * @see Task.messageManager - The getter that provides lazy-initialized access to this manager
 */
export class MessageManager {
	constructor(private task: Task) {}

	/**
	 * Rewind conversation to a specific timestamp.
	 * This is the SINGLE entry point for all message deletion operations.
	 *
	 * @param ts - The timestamp to rewind to
	 * @param options - Rewind options
	 * @throws Error if timestamp not found in clineMessages
	 */
	async rewindToTimestamp(ts: number, options: RewindOptions = {}): Promise<void> {
		const { includeTargetMessage = false, skipCleanup = false } = options

		// Find the index in clineMessages
		const clineIndex = this.task.clineMessages.findIndex((m) => m.ts === ts)
		if (clineIndex === -1) {
			throw new Error(`Message with timestamp ${ts} not found in clineMessages`)
		}

		// Calculate the actual cutoff index
		const cutoffIndex = includeTargetMessage ? clineIndex + 1 : clineIndex

		await this.performRewind(cutoffIndex, ts, { skipCleanup })
	}

	/**
	 * Rewind conversation to a specific index in clineMessages.
	 * Keeps messages [0, toIndex) and removes [toIndex, end].
	 *
	 * @param toIndex - The index to rewind to (exclusive)
	 * @param options - Rewind options
	 */
	async rewindToIndex(toIndex: number, options: RewindOptions = {}): Promise<void> {
		const cutoffTs = options.apiCutoffTs ?? this.task.clineMessages[toIndex]?.ts ?? Date.now()
		await this.performRewind(toIndex, cutoffTs, options)
	}

	/**
	 * Internal method that performs the actual rewind operation.
	 */
	private async performRewind(toIndex: number, cutoffTs: number, options: RewindOptions): Promise<void> {
		const { skipCleanup = false, apiCutoffMessageId, validatedApiCutoff } = options
		const apiCutoffIndex = validatedApiCutoff
			? validatedApiCutoff.index
			: apiCutoffMessageId === undefined
				? undefined
				: this.resolveApiCutoffIndex(apiCutoffMessageId, cutoffTs)

		const removedIds = this.collectRemovedContextEventIds(toIndex)
		const originalRows = this.task.clineMessages
		const retained = originalRows.slice(0, toIndex)
		const ownsRows = () =>
			this.task.clineMessages === retained && retained.length === toIndex && !this.task.abandoned
		const sourceHistory = this.task.apiConversationHistory
		const sourceLength = sourceHistory.length
		const savingRows = this.task.overwriteClineMessages(retained)
		const pendingRows = this.task.clineMessages
		// overwriteClineMessages stamps missing row IDs synchronously before its first await.
		const writtenRows = snapshotHistory(pendingRows)
		const pendingCount = pendingRows.length
		if ((await savingRows) === false) {
			if (ownsRows()) await this.task.overwriteClineMessages(originalRows, false)
			throw new Error("Failed to save rewound chat history")
		}
		try {
			if (
				this.task.abandoned ||
				this.task.clineMessages !== pendingRows ||
				pendingRows.length !== pendingCount ||
				sourceHistory !== this.task.apiConversationHistory ||
				sourceHistory.length !== sourceLength
			)
				throw new Error("Conversation changed while saving the rewind")
			await this.truncateApiHistoryWithCleanup(cutoffTs, removedIds, skipCleanup, apiCutoffIndex)
		} catch (error) {
			// A new instance may already have saved the same task. Compare on disk under
			// the storage lock rather than publishing from the abandoned task.
			if (this.task.abandoned) {
				try {
					await this.task.restoreAbandonedRewind(writtenRows, originalRows)
				} catch (restoreError) {
					throw new AggregateError(
						[error, restoreError],
						"Rewind failed and chat history could not be restored",
					)
				}
			} else if (ownsRows()) {
				if ((await this.task.overwriteClineMessages(originalRows)) === false)
					throw new AggregateError([error], "Rewind failed and chat history could not be restored")
			}
			throw error
		}
	}

	/** Resolve before applying the workspace checkpoint or deleting either history. */
	resolveApiCutoffIndex(messageId: string, cutoffTs: number): number | undefined {
		const history = this.task.apiConversationHistory
		// Each history independently assigns timestamp ordinals to legacy rows.
		// Only a shared, non-generated identity is an authoritative cross-store link.
		const exact = messageId.startsWith("legacy:")
			? -1
			: history.findIndex(
					(message) => message.messageId === messageId && !message.isSummary && !message.isTruncationMarker,
				)
		if (exact !== -1) return exact

		const ui = this.task.clineMessages
		const targetIndex = ui.findIndex((message) => message.messageId === messageId)
		const target = ui[targetIndex]
		if (target?.type !== "say" || (target.say !== "user_feedback" && !(targetIndex === 0 && target.say === "text")))
			return undefined

		// UI and API turns are written separately, so the API timestamp may be later.
		// Legacy history also has user-role tool results that have no matching UI prompt.
		const repeatedAtCutoff = ui.some(
			(message, index) =>
				index > targetIndex &&
				message.say === "user_feedback" &&
				message.ts === cutoffTs &&
				message.text?.trim() === target.text?.trim(),
		)
		const nextPrompt = ui.find(
			(message, index) => index > targetIndex && message.say === "user_feedback" && message.ts > cutoffTs,
		)
		let precedingIndex = targetIndex - 1
		while (precedingIndex > 0 && ui[precedingIndex].say !== "user_feedback") precedingIndex--
		const preceding = ui[precedingIndex]
		const precedingPrompt =
			preceding?.say === "user_feedback" || (precedingIndex === 0 && preceding?.say === "text")
				? preceding
				: undefined
		const text = target.text?.trim()
		const precedingText = precedingPrompt?.text?.trim()
		const precedingSavedSeparately =
			text !== undefined &&
			text === precedingText &&
			precedingPrompt !== undefined &&
			history.some(
				(message) =>
					message.role === "user" &&
					!message.isSummary &&
					!message.isTruncationMarker &&
					message.ts !== undefined &&
					message.ts >= precedingPrompt.ts &&
					message.ts < cutoffTs &&
					this.countUserPrompts(message, text) === 1,
			)
		let candidatesAtCutoff = 0
		let hasCandidates = false
		let overlapsPrecedingPrompt = false
		let targetSharesApiTurn = false
		const matchingText: number[] = []
		for (const [index, message] of history.entries()) {
			if (
				message.role !== "user" ||
				message.isSummary ||
				message.isTruncationMarker ||
				message.ts === undefined ||
				message.ts < cutoffTs ||
				(nextPrompt && message.ts > nextPrompt.ts)
			)
				continue
			hasCandidates = true
			if (message.ts === cutoffTs) candidatesAtCutoff++
			const targetCount = text ? this.countUserPrompts(message, text) : 0
			const containsPrecedingPrompt =
				precedingText === text
					? targetCount > (precedingSavedSeparately ? 1 : 0)
					: !!precedingText && this.countUserPrompts(message, precedingText) > 0
			if (containsPrecedingPrompt) overlapsPrecedingPrompt = true
			if (targetCount > 0) {
				matchingText.push(index)
				if (containsPrecedingPrompt) targetSharesApiTurn = true
			}
		}
		if (matchingText.length === 1 && !targetSharesApiTurn && !repeatedAtCutoff) return matchingText[0]

		// Ambiguous legacy data cannot safely decide which turn the user selected.
		// Abort before restoring files or changing the two persisted histories.

		if (
			matchingText.length > 1 ||
			(repeatedAtCutoff && hasCandidates) ||
			(hasCandidates && precedingPrompt?.ts === cutoffTs) ||
			candidatesAtCutoff > 1 ||
			overlapsPrecedingPrompt
		) {
			throw new Error(
				"Cannot identify the selected prompt in the saved API history. No files or messages were changed.",
			)
		}
		return undefined
	}

	private countUserPrompts(message: ApiMessage, text: string): number {
		const wrapped = `<user_message>\n${text}\n</user_message>`
		const matches = (value: string) => value.trim() === text || value.trim() === wrapped
		if (typeof message.content === "string") return Number(matches(message.content))
		let wrappedResults = 0
		let topLevel = 0
		const total = message.content.reduce((count, block) => {
			if (block.type === "text") {
				if (matches(block.text)) topLevel++
				return count
			}
			if (block.type !== "tool_result") return count
			const matchesFeedback = (value: string) => {
				const trimmed = value.trim()
				if (trimmed === wrapped) wrappedResults++
				if (trimmed === wrapped || trimmed.endsWith(`\n${wrapped}`)) return true
				if (!trimmed.startsWith("{")) return false
				try {
					// Producers serialize an envelope on one line, optionally followed by tool output.
					const [envelope] = trimmed.split(/\r?\n/, 1)
					const result: unknown = JSON.parse(envelope)
					return (
						typeof result === "object" &&
						result !== null &&
						"status" in result &&
						(result.status === "approved" || result.status === "denied") &&
						"feedback" in result &&
						typeof result.feedback === "string" &&
						matches(result.feedback)
					)
				} catch {
					return false
				}
			}
			return (
				count +
				(typeof block.content === "string"
					? Number(matchesFeedback(block.content))
					: (block.content?.filter((item) => item.type === "text" && matchesFeedback(item.text)).length ?? 0))
			)
		}, 0)
		// A follow-up is saved as user text and as a bare tool result. Preserve other matches.
		return total + topLevel - Math.min(topLevel, wrappedResults)
	}
	/**
	 * Collect condenseIds and truncationIds from context-management events
	 * that will be removed during the rewind.
	 *
	 * This is critical for maintaining the linkage between:
	 * - condense_context (clineMessage) ↔ Summary (apiMessage)
	 * - sliding_window_truncation (clineMessage) ↔ Truncation marker (apiMessage)
	 */
	private collectRemovedContextEventIds(fromIndex: number): ContextEventIds {
		const condenseIds = new Set<string>()
		const truncationIds = new Set<string>()

		for (let i = fromIndex; i < this.task.clineMessages.length; i++) {
			const msg = this.task.clineMessages[i]

			// Collect condenseIds from condense_context events
			if (msg.say === "condense_context" && msg.contextCondense?.condenseId) {
				condenseIds.add(msg.contextCondense.condenseId)
				console.log(`[MessageManager] Found condense_context to remove: ${msg.contextCondense.condenseId}`)
			}

			// Collect truncationIds from sliding_window_truncation events
			if (msg.say === "sliding_window_truncation" && msg.contextTruncation?.truncationId) {
				truncationIds.add(msg.contextTruncation.truncationId)
				console.log(
					`[MessageManager] Found sliding_window_truncation to remove: ${msg.contextTruncation.truncationId}`,
				)
			}
		}

		return { condenseIds, truncationIds }
	}

	/**
	 * Truncate API history by timestamp, remove orphaned summaries/markers,
	 * and clean up orphaned tags - all in a single write operation.
	 *
	 * This combined approach:
	 * 1. Avoids multiple writes to API history
	 * 2. Only writes if the history actually changed
	 * 3. Handles both truncation and cleanup atomically
	 *
	 * Note on timestamp handling:
	 * Due to async execution during streaming, clineMessage timestamps may not
	 * perfectly align with API message timestamps. Specifically, a "user_feedback"
	 * clineMessage can have a timestamp BEFORE the assistant API message that
	 * triggered it (because tool execution happens concurrently with stream
	 * completion). To handle this race condition, we find the first API user
	 * message at or after the cutoff and use its timestamp as the actual boundary.
	 */
	private async truncateApiHistoryWithCleanup(
		cutoffTs: number,
		removedIds: ContextEventIds,
		skipCleanup: boolean,
		apiCutoffIndex?: number,
	): Promise<void> {
		const originalHistory = this.task.apiConversationHistory
		let apiHistory = apiCutoffIndex === undefined ? [...originalHistory] : originalHistory.slice(0, apiCutoffIndex)

		// Step 1: Determine the actual cutoff timestamp
		// Check if there's an API message with an exact timestamp match
		const hasExactMatch = apiHistory.some((m) => m.ts === cutoffTs)
		// Check if there are any messages before the cutoff that would be preserved
		const hasMessageBeforeCutoff = apiHistory.some((m) => m.ts !== undefined && m.ts < cutoffTs)

		let actualCutoff: number = cutoffTs

		if (!hasExactMatch && hasMessageBeforeCutoff) {
			// No exact match but there are earlier messages means we might have a race
			// condition where the clineMessage timestamp is earlier than any API message
			// due to async execution. In this case, look for the first API user message
			// at or after the cutoff to use as the actual boundary.
			// This ensures assistant messages that preceded the user's response are preserved.
			const firstUserMsgIndexToRemove = apiHistory.findIndex(
				(m) => m.ts !== undefined && m.ts >= cutoffTs && m.role === "user",
			)

			if (firstUserMsgIndexToRemove !== -1) {
				// Use the user message's timestamp as the actual cutoff
				actualCutoff = apiHistory[firstUserMsgIndexToRemove].ts!
			}
			// else: no user message found, use original cutoffTs (fallback)
		}

		// Step 2: Filter by the actual cutoff timestamp
		if (apiCutoffIndex === undefined) {
			apiHistory = apiHistory.filter((m) => !m.ts || m.ts < actualCutoff)
		}

		// Step 3: Remove Summaries whose condense_context was removed
		if (removedIds.condenseIds.size > 0) {
			apiHistory = apiHistory.filter((msg) => {
				if (msg.isSummary && msg.condenseId && removedIds.condenseIds.has(msg.condenseId)) {
					console.log(`[MessageManager] Removing orphaned Summary with condenseId: ${msg.condenseId}`)
					return false
				}
				return true
			})
		}

		// Step 4: Remove truncation markers whose sliding_window_truncation was removed
		if (removedIds.truncationIds.size > 0) {
			apiHistory = apiHistory.filter((msg) => {
				if (msg.isTruncationMarker && msg.truncationId && removedIds.truncationIds.has(msg.truncationId)) {
					console.log(
						`[MessageManager] Removing orphaned truncation marker with truncationId: ${msg.truncationId}`,
					)
					return false
				}
				return true
			})
		}

		// Step 5: Cleanup orphaned tags (unless skipped)
		if (!skipCleanup) {
			apiHistory = cleanupAfterTruncation(apiHistory)
		}

		const historyChanged =
			apiHistory.length !== originalHistory.length || apiHistory.some((msg, i) => msg !== originalHistory[i])

		const retainedCount = apiHistory.length
		if (historyChanged && (await this.task.overwriteApiConversationHistory(apiHistory)) === false) {
			if (
				this.task.apiConversationHistory === apiHistory &&
				apiHistory.length === retainedCount &&
				!this.task.abandoned
			)
				await this.task.overwriteApiConversationHistory(originalHistory, false)
			throw new Error("Failed to save rewound API history")
		}

		// Only remove artifacts once both histories have been saved.
		// Collect timestamps from remaining messages to identify valid artifact IDs
		// Artifacts whose IDs don't match any remaining message timestamp will be removed
		if (!skipCleanup) {
			const validIds = new Set<string>()

			// Collect timestamps from remaining clineMessages
			for (const msg of this.task.clineMessages) {
				if (msg.ts) {
					validIds.add(String(msg.ts))
				}
			}

			// Collect timestamps from remaining apiHistory
			for (const msg of apiHistory) {
				if (msg.ts) {
					validIds.add(String(msg.ts))
				}
			}

			// Cleanup artifacts asynchronously (fire-and-forget with error handling)
			this.cleanupOrphanedArtifacts(validIds).catch((error) => {
				console.error("[MessageManager] Error cleaning up orphaned command output artifacts:", error)
			})
		}
	}

	/**
	 * Cleanup orphaned command output artifacts.
	 * Removes artifact files whose execution IDs don't match any remaining message timestamps.
	 */
	private async cleanupOrphanedArtifacts(validIds: Set<string>): Promise<void> {
		try {
			// Access globalStoragePath and taskId through the task reference
			const task = this.task as any // Access private member
			const globalStoragePath = task.globalStoragePath
			const taskId = task.taskId

			if (!globalStoragePath || !taskId) {
				return
			}

			const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId)
			const outputDir = path.join(taskDir, "command-output")
			await OutputInterceptor.cleanupByIds(outputDir, validIds)
		} catch (error) {
			// Silently fail - cleanup is best-effort
			console.debug("[MessageManager] Artifact cleanup skipped:", error)
		}
	}
}
