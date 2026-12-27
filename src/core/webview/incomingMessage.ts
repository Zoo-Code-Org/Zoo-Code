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

/** Resolve mentions only for the intended run and check it again immediately before insertion. */
export async function queueIncomingMessage(
	provider: ClineProvider,
	payload: IncomingMessage & { taskId?: string; taskInstanceId?: string },
): Promise<boolean> {
	const task = provider.getCurrentTask()
	if (
		!task ||
		!payload.taskId ||
		!payload.taskInstanceId ||
		task.taskId !== payload.taskId ||
		task.instanceId !== payload.taskInstanceId
	) {
		return false
	}

	const resolved = await resolveIncomingImages(provider, payload)
	if (provider.getCurrentTask() !== task) return false
	return Boolean(task.messageQueueService.addMessage(resolved.text, resolved.images, payload.segments))
}
