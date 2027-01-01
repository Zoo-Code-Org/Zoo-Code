import type { ClineAskResponse, MentionSegment, WebviewMessage } from "@roo-code/types"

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

// ChatView selects the route. The host retains the payload and the original run
// so a late or duplicate reply cannot submit a second message.
type ApiMessageRoute = NonNullable<WebviewMessage["apiMessageRoute"]>
const pendingRoutes = new Map<string, (provider: ClineProvider, message: WebviewMessage) => void>()

export function resolveApiMessageRoute(provider: ClineProvider, message: WebviewMessage) {
	if (message.requestId) pendingRoutes.get(message.requestId)?.(provider, message)
}

export async function requestApiMessageRoute(
	provider: ClineProvider,
	target: Required<TaskTarget> & { requestId: string },
): Promise<ApiMessageRoute> {
	const { requestId } = target
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await new Promise<ApiMessageRoute>((resolve, reject) => {
			timer = setTimeout(() => resolve("refuse"), 5_000)
			pendingRoutes.set(requestId, (sender, message) => {
				if (sender !== provider) return
				const matches = message.taskId === target.taskId && message.taskInstanceId === target.taskInstanceId
				resolve(matches ? (message.apiMessageRoute ?? "refuse") : "refuse")
			})
			void provider.postMessageToWebview({ type: "apiMessageRouteRequest", ...target }).catch(reject)
		})
	} finally {
		clearTimeout(timer)
		pendingRoutes.delete(requestId)
	}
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
	payload: IncomingMessage &
		TaskTarget & { type: "queueMessage" | "queueFeedback" | "askResponse"; askResponse?: ClineAskResponse },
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
	if (payload.type === "queueFeedback") {
		return Boolean(
			task.messageQueueService.addMessage(resolved.text, resolved.images, payload.segments, "feedback"),
		)
	}
	return Boolean(task.messageQueueService.addMessage(resolved.text, resolved.images, payload.segments))
}
