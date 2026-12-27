import type { MentionSegment } from "@roo-code/types"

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

/** Resolve mentions only for the intended run and check it again immediately before insertion. */
export async function queueIncomingMessage(
	provider: ClineProvider,
	payload: IncomingMessage & TaskTarget,
): Promise<boolean> {
	const task = getIncomingTask(provider, payload)
	if (!task) return false

	const resolved = await resolveIncomingImages(provider, payload)
	if (getIncomingTask(provider, payload) !== task) return false
	return Boolean(task.messageQueueService.addMessage(resolved.text, resolved.images, payload.segments))
}
