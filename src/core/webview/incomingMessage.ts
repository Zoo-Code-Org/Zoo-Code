import type { ClineAskResponse, MentionSegment } from "@roo-code/types"

import { userText } from "../../shared/mentionSegments"
import { resolveImageMentions } from "../mentions/resolveImageMentions"
import type { ClineProvider } from "./ClineProvider"

interface IncomingMessage {
	text?: string
	images?: string[]
	segments: MentionSegment[]
}

export async function resolveIncomingImages(provider: ClineProvider, payload: IncomingMessage) {
	const task = provider.getCurrentTask()
	const cwd = task?.cwd || provider.cwd
	const state = await provider.getState()
	// Scan only user segments, so generated mentions attach no images.
	const resolved = await resolveImageMentions({
		text: userText(payload.segments),
		images: payload.images,
		cwd,
		rooIgnoreController: task?.rooIgnoreController,
		maxImageFileSize: state.maxImageFileSize,
		maxTotalImageSize: state.maxTotalImageSize,
	})
	return { text: payload.text ?? "", images: resolved.images }
}

interface TaskTarget {
	taskId?: string
	taskInstanceId?: string
}

/** Match both IDs because a task can restart while its previous run is still displayed. */
export function getIncomingTask(provider: ClineProvider, target: TaskTarget) {
	const task = provider.getCurrentTask()
	if (
		!task ||
		!target.taskId ||
		!target.taskInstanceId ||
		task.taskId !== target.taskId ||
		task.instanceId !== target.taskInstanceId ||
		task.abort ||
		task.abandoned
	) {
		return undefined
	}
	return task
}

const IMAGE_SCAN_TIMEOUT_MS = 30_000

/** Bound the scan itself so a late result cannot deliver a draft after a failed acknowledgement. */
async function resolveDraftImages(provider: ClineProvider, payload: IncomingMessage) {
	let timer: ReturnType<typeof setTimeout> | undefined
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("Image scan timed out")), IMAGE_SCAN_TIMEOUT_MS)
	})
	try {
		return await Promise.race([resolveIncomingImages(provider, payload), timeout])
	} finally {
		clearTimeout(timer)
	}
}

/** Check the run before the scan and again immediately before delivery. */
export async function deliverIncomingMessage(
	provider: ClineProvider,
	payload: IncomingMessage & TaskTarget & { type: "queueMessage" | "askResponse"; askResponse?: ClineAskResponse },
): Promise<boolean> {
	const task = getIncomingTask(provider, payload)
	const response = payload.type === "askResponse" ? payload.askResponse : undefined
	if (!task || (payload.type === "askResponse" && !response)) return false

	const resolved = await resolveDraftImages(provider, payload)
	if (getIncomingTask(provider, payload) !== task) return false
	if (response) {
		task.handleWebviewAskResponse(response, resolved.text, resolved.images, payload.segments)
		return true
	}
	return Boolean(task.messageQueueService.addMessage(resolved.text, resolved.images, payload.segments))
}
