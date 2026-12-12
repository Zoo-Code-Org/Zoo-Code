import * as path from "path"

import type { ClineMessage } from "@roo-code/types"

import { SKIP_JSON_WRITE, safeWriteJson, type SafeWriteJsonTraceStage } from "../../utils/safeWriteJson"
import { GlobalFileNames } from "../../shared/globalFileNames"
import { getTaskDirectoryPath } from "../../utils/storage"
import { ensureMessageIdentifiers, mergeClineMessageSnapshots } from "./mergeMessageSnapshots"
import { formatErrorDetail, getErrorCode, readFileWithMissingRetry } from "./readFileWithMissingRetry"
import { tracePersistenceEvent, type PersistenceTraceStage } from "./persistenceTrace"

const uiMessagesTraceStages: Record<SafeWriteJsonTraceStage, PersistenceTraceStage> = {
	recover: "ui-messages-recovery",
	"write-start": "ui-messages-write-start",
	"backup-rename": "ui-messages-backup-rename",
	"replacement-rename": "ui-messages-replacement-rename",
	"write-complete": "ui-messages-write-complete",
}

export type TaskMessagesReadErrorKind = "not_found" | "invalid" | "io_error"

export class TaskMessagesReadError extends Error {
	constructor(
		public readonly kind: TaskMessagesReadErrorKind,
		message: string,
		public readonly originalError?: unknown,
	) {
		super(message)
		this.name = "TaskMessagesReadError"
	}
}

export type ReadTaskMessagesOptions = {
	taskId: string
	globalStoragePath: string
}

export async function readTaskMessages({
	taskId,
	globalStoragePath,
}: ReadTaskMessagesOptions): Promise<ClineMessage[]> {
	const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId)
	const filePath = path.join(taskDir, GlobalFileNames.uiMessages)

	let fileContent: string
	try {
		fileContent = await readFileWithMissingRetry(filePath)
	} catch (error) {
		const kind = getErrorCode(error) === "ENOENT" ? "not_found" : "io_error"
		throw new TaskMessagesReadError(
			kind,
			`Failed to read task messages for ${taskId} at ${filePath}${formatErrorDetail(error)}`,
			error,
		)
	}

	let parsedData: unknown
	try {
		parsedData = JSON.parse(fileContent)
	} catch (error) {
		throw new TaskMessagesReadError(
			"invalid",
			`Failed to parse task messages for ${taskId} at ${filePath}${formatErrorDetail(error)}`,
			error,
		)
	}

	if (!Array.isArray(parsedData)) {
		throw new TaskMessagesReadError(
			"invalid",
			`Task messages for ${taskId} at ${filePath} must be an array, got ${typeof parsedData}`,
		)
	}

	return parsedData
}

// A worker may finish while the parent is idle or rewinding. Patch only the
// original approval under the same lock as normal message saves.
export async function saveSubagentResult(
	{ taskId, globalStoragePath }: ReadTaskMessagesOptions,
	approval: ClineMessage,
) {
	const { messageId, subagentResult, ts } = approval
	if (!messageId || !subagentResult || subagentResult.parent !== taskId) return
	const directory = await getTaskDirectoryPath(globalStoragePath, taskId)
	await safeWriteJson(path.join(directory, GlobalFileNames.uiMessages), subagentResult, {
		merge: (existing) => {
			if (!Array.isArray(existing)) return SKIP_JSON_WRITE
			const message = existing.find(
				(item: ClineMessage) => item?.messageId === messageId && item.ts === ts && item.ask === "tool",
			)
			if (!message) return SKIP_JSON_WRITE
			message.subagentResult = subagentResult
			return existing
		},
	})
}

export type SaveTaskMessagesOptions = {
	messages: ClineMessage[]
	taskId: string
	globalStoragePath: string
	merge?: boolean
}

export async function saveTaskMessages({
	messages,
	taskId,
	globalStoragePath,
	merge = false,
}: SaveTaskMessagesOptions): Promise<ClineMessage[]> {
	ensureMessageIdentifiers(messages)
	const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId)
	const filePath = path.join(taskDir, GlobalFileNames.uiMessages)
	let savedMessages = messages
	await safeWriteJson(filePath, messages, {
		...(merge && {
			merge: (existing, incoming) => {
				savedMessages = mergeClineMessageSnapshots(existing, incoming) as ClineMessage[]
				return savedMessages
			},
		}),
		// Trace the replacement-protocol stages with the task ID so restart
		// logs can order UI-message writer activity across processes.
		trace: (event) =>
			tracePersistenceEvent(uiMessagesTraceStages[event.stage], {
				taskId,
				filePath,
				detail: event.detail,
			}),
	})
	return savedMessages
}
