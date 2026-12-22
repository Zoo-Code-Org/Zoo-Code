import path from "path"
import fs from "fs/promises"

import { type ClineSayTool, DEFAULT_WRITE_DELAY_MS } from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import { getReadablePath } from "../../utils/path"
import { isPathOutsideWorkspace } from "../../utils/pathUtils"
import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { fileExistsAtPath } from "../../utils/fs"
import { versionTokenOfStat } from "../../utils/versionToken"
import { RecordSource } from "../context-tracking/FileContextTrackerTypes"
import { unescapeHtmlEntities } from "../../utils/text-normalization"
import { EXPERIMENT_IDS, experiments } from "../../shared/experiments"
import { computeDiffStats, sanitizeUnifiedDiff } from "../diff/stats"
import type { DiffResult, ToolUse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface ApplyDiffParams {
	path: string
	diff: string
}

const DETAILED_APPLY_DIFF_FAILURES = 5
const MAX_DETAILED_FAILURE_CHARACTERS = 4000
const MAX_SUMMARY_FAILURE_CHARACTERS = 200
const MAX_ABBREVIATED_FAILURES = 50

export class ApplyDiffTool extends BaseTool<"apply_diff"> {
	readonly name = "apply_diff" as const

	async execute(params: ApplyDiffParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { askApproval, handleError, pushToolResult } = callbacks
		let { path: relPath, diff: diffContent } = params

		if (diffContent && !task.api.getModel().id.includes("claude")) {
			diffContent = unescapeHtmlEntities(diffContent)
		}

		try {
			if (!relPath) {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_diff")
				pushToolResult(await task.sayAndCreateMissingParamError("apply_diff", "path"))
				return
			}

			if (!diffContent) {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_diff")
				pushToolResult(await task.sayAndCreateMissingParamError("apply_diff", "diff"))
				return
			}

			const accessAllowed = task.rooIgnoreController?.validateAccess(relPath)

			if (!accessAllowed) {
				await task.say("rooignore_error", relPath)
				pushToolResult(formatResponse.rooIgnoreError(relPath))
				return
			}

			const absolutePath = path.resolve(task.cwd, relPath)
			const fileExists = await fileExistsAtPath(absolutePath)

			if (!fileExists) {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_diff")
				const formattedError = `File does not exist at path: ${absolutePath}\n\n<error_details>\nThe specified file could not be found. Please verify the file path and try again.\n</error_details>`
				await task.say("error", formattedError)
				task.didToolFailInCurrentTurn = true
				pushToolResult(formattedError)
				return
			}

			// The diff below is built from this exact read, so the save that follows must be
			// authorized against the version captured here - not against whatever version the
			// diff view happens to stat afterwards (there is no diff view on the
			// focus-disruption path). Same contract as ApplyPatchTool's hunk read: stat
			// around the read and keep the token only when the file did not change underneath
			// it. The token stays local until the guarded publish consumes it: observing at
			// read time would leave it in the task-wide registry through a failed hunk, a
			// rejection, and the diff-view branch, where a later write_to_file could spend it
			// on an unrelated overwrite.
			let readVersionToken: string | undefined
			const preReadStats = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
			const originalContent: string = await fs.readFile(absolutePath, "utf-8")
			const postReadStats = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
			if (preReadStats && postReadStats) {
				const preReadToken = versionTokenOfStat(preReadStats)
				if (preReadToken === versionTokenOfStat(postReadStats)) {
					readVersionToken = preReadToken
				}
			}

			// Apply the diff to the original content
			const diffResult = (await task.diffStrategy?.applyDiff(
				originalContent,
				diffContent,
				parseInt(params.diff.match(/:start_line:(\d+)/)?.[1] ?? ""),
			)) ?? {
				success: false,
				error: "No diff strategy available",
			}

			if (!diffResult.success) {
				task.consecutiveMistakeCount++
				const currentCount = (task.consecutiveMistakeCountForApplyDiff.get(relPath) || 0) + 1
				task.consecutiveMistakeCountForApplyDiff.set(relPath, currentCount)
				let formattedError = ""
				TelemetryService.instance.captureDiffApplicationError(task.taskId, currentCount)

				if (diffResult.failParts && diffResult.failParts.length > 0) {
					const failedParts = diffResult.failParts.filter((part) => !part.success)
					const summary =
						failedParts.length > 1
							? `${failedParts.length} diff blocks failed to apply. Fix the failures below before retrying.\n\n`
							: ""

					formattedError = `Unable to apply diff to file: ${absolutePath}\n\n<error_details>\n${summary}${this.formatFailedParts(failedParts)}\n</error_details>`
				} else {
					// `details` may carry search/best-match file text, so it is never forwarded.
					formattedError = `Unable to apply diff to file: ${absolutePath}\n\n<error_details>\n${this.truncate(
						diffResult.error ?? "Unknown apply_diff failure",
						MAX_DETAILED_FAILURE_CHARACTERS,
					)}\n</error_details>`
				}

				if (currentCount >= 2) {
					await task.say("diff_error", formattedError)
				}

				task.recordToolError("apply_diff", formattedError)

				pushToolResult(formattedError)
				return
			}

			task.consecutiveMistakeCount = 0
			task.consecutiveMistakeCountForApplyDiff.delete(relPath)

			// Generate backend-unified diff for display in chat/webview
			const unifiedPatchRaw = formatResponse.createPrettyPatch(relPath, originalContent, diffResult.content)
			const unifiedPatch = sanitizeUnifiedDiff(unifiedPatchRaw)
			const diffStats = computeDiffStats(unifiedPatch) || undefined

			// Check if preventFocusDisruption experiment is enabled
			const provider = task.providerRef.deref()
			const state = await provider?.getState()
			const diagnosticsEnabled = state?.diagnosticsEnabled ?? true
			const writeDelayMs = state?.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS
			const isPreventFocusDisruptionEnabled = experiments.isEnabled(
				state?.experiments ?? {},
				EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION,
			)

			// Check if file is write-protected
			const isWriteProtected = task.rooProtectedController?.isWriteProtected(relPath) || false
			const isOutsideWorkspace = isPathOutsideWorkspace(absolutePath)

			const sharedMessageProps: ClineSayTool = {
				tool: "appliedDiff",
				path: getReadablePath(task.cwd, relPath),
				diff: diffContent,
				isOutsideWorkspace,
			}

			if (isPreventFocusDisruptionEnabled) {
				// Direct file write without diff view
				const completeMessage = JSON.stringify({
					...sharedMessageProps,
					diff: diffContent,
					content: unifiedPatch,
					originalContent,
					diffStats,
					isProtected: isWriteProtected,
				} satisfies ClineSayTool)

				let toolProgressStatus

				if (task.diffStrategy && task.diffStrategy.getProgressStatus) {
					const block: ToolUse<"apply_diff"> = {
						type: "tool_use",
						name: "apply_diff",
						params: { path: relPath, diff: diffContent },
						partial: false,
					}
					toolProgressStatus = task.diffStrategy.getProgressStatus(block, diffResult)
				}

				const didApprove = await askApproval("tool", completeMessage, toolProgressStatus, isWriteProtected)

				if (!didApprove) {
					return
				}

				// Save directly without showing diff view or opening the file. The diff is
				// applied to an existing file, so edit-guard semantics require a prior read.
				// The observation is recorded here, at the guarded publish that consumes it,
				// so a failed hunk, a rejection, and the diff-view branch leave no token in
				// the task-wide registry.
				task.diffViewProvider.editType = "modify"
				task.diffViewProvider.originalContent = originalContent
				if (readVersionToken === undefined && task.observationRegistry.has(absolutePath)) {
					// This read straddled a write (or one of its stats failed), so it produced no token
					// of its own, yet an earlier read left this path observed. Publishing now would let
					// that other read's token authorize an overwrite of content this tool never
					// verified - the failure the unobserved-edit guard exists to stop, reached through a
					// registry entry the guard has no reason to distrust. Fail closed. When nothing is
					// observed the read still continues and the guard's own remediation answers, which
					// is the behavior the stat-failure rows in applyDiffTool.guardedWrite.spec.ts lock.
					throw new Error(
						`The file ${relPath} changed while it was being read for this diff, so nothing was saved. Read the file again and reapply the diff against the current content.`,
					)
				}
				if (readVersionToken !== undefined) {
					task.observationRegistry.observe(absolutePath, readVersionToken)
				}
				await task.diffViewProvider.saveDirectly(
					relPath,
					diffResult.content,
					false,
					diagnosticsEnabled,
					writeDelayMs,
					"edit",
				)
			} else {
				// Original behavior with diff view
				// Show diff view before asking for approval
				task.diffViewProvider.editType = "modify"
				await task.diffViewProvider.open(relPath)
				// The diff above was computed against this tool's own read, but open() re-reads
				// the file and records that newer text as the save baseline. If the file changed
				// between the two reads, saveChanges() would guard the newer baseline while
				// publishing content derived from the older one, silently overwriting the write
				// that landed in between. Fail closed instead: nothing is saved until the model
				// re-reads and reapplies against the current content.
				if (task.diffViewProvider.originalContent !== originalContent) {
					task.consecutiveMistakeCount++
					task.recordToolError("apply_diff")
					const staleError = `The file ${relPath} changed after it was read for this diff, so the diff was not applied. Read the file again and reapply the diff to its current content.`
					await task.say("error", staleError)
					task.didToolFailInCurrentTurn = true
					try {
						await task.diffViewProvider.revertChanges()
					} finally {
						// The rollback retires the editor buffer, but open() had already recorded the
						// newer on-disk version as this flow's observation (DiffViewProvider.ts:149-157).
						// Leaving it current would let a later write - write_to_file with the
						// focus-disruption save - publish on a read this tool abandoned, so retire that
						// path only; other files keep what their own reads recorded. It runs in finally
						// because a rollback that itself rejects (revertChanges saves, unlinks and rmdirs)
						// must not leave that newer token in the task-wide registry for the next guarded
						// write to spend; the original error still reaches handleError unchanged.
						task.observationRegistry.forget(absolutePath)
					}
					task.processQueuedMessages()
					pushToolResult(staleError)
					return
				}
				await task.diffViewProvider.update(diffResult.content, true)
				task.diffViewProvider.scrollToFirstDiff()

				const completeMessage = JSON.stringify({
					...sharedMessageProps,
					diff: diffContent,
					content: unifiedPatch,
					originalContent,
					diffStats,
					isProtected: isWriteProtected,
				} satisfies ClineSayTool)

				let toolProgressStatus

				if (task.diffStrategy && task.diffStrategy.getProgressStatus) {
					const block: ToolUse<"apply_diff"> = {
						type: "tool_use",
						name: "apply_diff",
						params: { path: relPath, diff: diffContent },
						partial: false,
					}
					toolProgressStatus = task.diffStrategy.getProgressStatus(block, diffResult)
				}

				const didApprove = await askApproval("tool", completeMessage, toolProgressStatus, isWriteProtected)

				if (!didApprove) {
					await task.diffViewProvider.revertChanges()
					task.processQueuedMessages()
					return
				}

				// Call saveChanges to update the DiffViewProvider properties
				await task.diffViewProvider.saveChanges(diagnosticsEnabled, writeDelayMs)
			}

			// Track file edit operation
			if (relPath) {
				await task.fileContextTracker.trackFileContext(relPath, "roo_edited" as RecordSource)
			}

			// Used to determine if we should wait for busy terminal to update before sending api request
			task.didEditFile = true

			// Prefer the parser's count: truncation repair can split inline markers into extra blocks.
			const searchBlocks =
				diffResult.blockCount ?? (diffContent.match(/^<<<<<<< SEARCH>?[^\S\r\n]*\r?$/gm) || []).length
			const unappliedParts = diffResult.failParts?.filter((part) => !part.success) ?? []
			let partFailHint = ""

			if (unappliedParts.length > 0) {
				const appliedBlocks = Math.max(0, searchBlocks - unappliedParts.length)
				partFailHint =
					`Applied ${appliedBlocks} of ${searchBlocks} diff blocks to ${absolutePath}. ` +
					`The other ${unappliedParts.length} did NOT apply. ` +
					`Inspect the saved file before retrying, since an earlier block may already contain the intended change. ` +
					`Then resend ONLY the failed blocks that are still needed; the blocks that already applied will no longer match.\n\n` +
					`<error_details>\n${this.formatFailedParts(unappliedParts)}\n</error_details>\n\n`
			}

			// Get the formatted response message
			const message = await task.diffViewProvider.pushToolWriteResult(task, task.cwd, !fileExists)

			// Check for single SEARCH/REPLACE block warning
			const singleBlockNotice =
				searchBlocks === 1
					? "\n<notice>Making multiple related changes in a single apply_diff is more efficient. If other changes are needed in this file, please include them as additional SEARCH/REPLACE blocks.</notice>"
					: ""

			if (partFailHint) {
				pushToolResult(partFailHint + message + singleBlockNotice)
			} else {
				pushToolResult(message + singleBlockNotice)
			}

			await task.diffViewProvider.reset()
			this.resetPartialState()

			// Process any queued messages after file edit completes
			task.processQueuedMessages()

			return
		} catch (error) {
			await handleError("applying diff", error as Error)
			await task.diffViewProvider.reset()
			this.resetPartialState()
			task.processQueuedMessages()
			return
		}
	}

	/** Strategy errors are file-content-free diagnostics; `details` may hold file text and is never rendered. */
	private formatFailedParts(failedParts: Extract<DiffResult, { success: false }>[]): string {
		const renderedCount = Math.min(failedParts.length, MAX_ABBREVIATED_FAILURES)
		const sections = failedParts.slice(0, renderedCount).map((failPart, index) => {
			const label = failedParts.length > 1 ? `--- Failure ${index + 1} of ${failedParts.length} ---\n` : ""
			const error = failPart.error ?? "Unknown apply_diff failure"

			if (index >= DETAILED_APPLY_DIFF_FAILURES) {
				const summaryLine = error.split("\n")[0]
				return `${label}${this.truncate(summaryLine, MAX_SUMMARY_FAILURE_CHARACTERS)}`
			}

			return this.truncate(`${label}${error}`, MAX_DETAILED_FAILURE_CHARACTERS)
		})

		const trailers: string[] = []
		const abbreviatedRangeStart = DETAILED_APPLY_DIFF_FAILURES + 1

		if (renderedCount > DETAILED_APPLY_DIFF_FAILURES) {
			trailers.push(
				`(Failures ${abbreviatedRangeStart}-${renderedCount} are shown as a single summary line each; retry those blocks individually for full detail.)`,
			)
		}

		const omitted = failedParts.length - renderedCount

		if (omitted > 0) {
			trailers.push(`(+${omitted} more failures not shown; retry those blocks individually for full detail.)`)
		}

		return [sections.join("\n\n"), ...trailers].join("\n\n")
	}

	private truncate(text: string, maxCharacters: number): string {
		if (text.length <= maxCharacters) {
			return text
		}

		const omitted = text.length - maxCharacters

		return `${text.slice(0, maxCharacters)}\n... [truncated; ${omitted} characters omitted — retry this block alone for full detail]`
	}

	override async handlePartial(task: Task, block: ToolUse<"apply_diff">): Promise<void> {
		const relPath: string | undefined = block.params.path
		const diffContent: string | undefined = block.params.diff

		// Wait for path to stabilize before showing UI (prevents truncated paths)
		if (!this.hasPathStabilized(relPath)) {
			return
		}

		// relPath is guaranteed non-null after hasPathStabilized
		const absolutePath = path.resolve(task.cwd, relPath!)

		const sharedMessageProps: ClineSayTool = {
			tool: "appliedDiff",
			path: getReadablePath(task.cwd, relPath),
			diff: diffContent,
			isOutsideWorkspace: isPathOutsideWorkspace(absolutePath),
		}

		let toolProgressStatus

		if (task.diffStrategy && task.diffStrategy.getProgressStatus) {
			toolProgressStatus = task.diffStrategy.getProgressStatus(block)
		}

		if (toolProgressStatus && Object.keys(toolProgressStatus).length === 0) {
			return
		}

		await task.ask("tool", JSON.stringify(sharedMessageProps), block.partial, toolProgressStatus).catch(() => {})
	}
}

export const applyDiffTool = new ApplyDiffTool()
