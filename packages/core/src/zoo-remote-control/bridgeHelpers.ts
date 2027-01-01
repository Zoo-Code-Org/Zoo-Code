/** Nickname-only workspace label — never an absolute disk path. */
export function workspaceNicknameFromFsPath(workspaceRoot: string | undefined) {
	if (!workspaceRoot) {
		return undefined
	}

	// Avoid trailing-separator regexes (CodeQL js/polynomial-redos on long `/` runs).
	let end = workspaceRoot.length
	while (end > 0) {
		const code = workspaceRoot.charCodeAt(end - 1)
		if (code !== 47 /* / */ && code !== 92 /* \ */) {
			break
		}
		end -= 1
	}
	if (end === 0) {
		return undefined
	}

	let start = 0
	for (let i = end - 1; i >= 0; i -= 1) {
		const code = workspaceRoot.charCodeAt(i)
		if (code === 47 || code === 92) {
			start = i + 1
			break
		}
	}

	const nickname = workspaceRoot.slice(start, end)
	return nickname.length > 0 ? nickname : undefined
}

export function remoteMessageKey(taskId: string, message: { messageId?: string; ts: number }) {
	return message.messageId ?? `${taskId}:${message.ts}`
}

export function resolveRemoteMessageAction(
	action: string | undefined,
	partial: boolean | undefined,
): "created" | "updated" {
	if (action === "created" || action === "updated") {
		return action
	}

	return partial ? "updated" : "created"
}

/** The event that tells the dashboard what a task is doing now. */
export function currentStatusEventType(
	task: { abort: boolean; taskStatus: TaskStatus; clineMessages: ClineMessage[]; runState: { phase: string } },
	isAnswered: (message: ClineMessage) => boolean,
) {
	// It can stay open like this, for example after a checkpoint could not be restored.
	if (task.abort) return "task_aborted"
	if (task.taskStatus !== TaskStatus.Running) return `task_${task.taskStatus}` as const
	// Set once the accepted result is saved, and until a new turn starts. Condensing the context starts none.
	if (task.runState.phase === "completed") return "task_completed"
	// A task counts as running for a moment after it presents its result, and again once that is answered.
	const last = task.clineMessages.at(-1)
	if (last?.ask !== "completion_result" || last.partial) return "task_active"
	return isAnswered(last) ? "task_active" : "task_idle"
}

/**
 * A completion is announced after the history is saved. By then a reopened copy of the task can have taken its
 * place and even be running again. Only the task that finished is marked as completed.
 */
export function isOutdatedCompletion(
	{ type, taskId }: { type: ZooRemoteEvent["type"]; taskId: string },
	open: { taskId: string; runState: { phase: string } } | undefined,
) {
	return type === "task_completed" && open?.taskId === taskId && open.runState.phase !== "completed"
}

/** Whether the user deleted this message while its event was on the way. Unknown for a task that is not open. */
export function wasDeletedFrom(
	task: { taskId: string; clineMessages: ClineMessage[] } | undefined,
	{ taskId, message }: { taskId: string; message: ClineMessage },
) {
	if (task?.taskId !== taskId || !Array.isArray(task.clineMessages)) return false
	const key = remoteMessageKey(taskId, message)
	return !task.clineMessages.some((current) => remoteMessageKey(taskId, current) === key)
}

/** Drops this task's queued messages that the user has deleted since. */
export function withoutDeletedMessages(
	events: ZooRemoteEvent[],
	task: { taskId: string; clineMessages: ClineMessage[] },
) {
	return events.filter(({ taskId, message }) => !message || !wasDeletedFrom(task, { taskId, message }))
}

/**
 * Drops queued messages that a stored snapshot already holds in a newer version. The answered mark of a
 * message in the snapshot stays queued, because only an event carries it.
 */
export function withoutEventsInSnapshot(
	events: ZooRemoteEvent[],
	snapshotTaskId: string,
	lastCoveredSeq: number,
	snapshot: { messageId?: string; ts: number }[],
) {
	const inSnapshot = new Set(snapshot.map((message) => remoteMessageKey(snapshotTaskId, message)))
	return events.filter(
		({ taskId, seq, message }) =>
			!message ||
			taskId !== snapshotTaskId ||
			(seq ?? 0) > lastCoveredSeq ||
			(message.isAnswered === true && inSnapshot.has(remoteMessageKey(taskId, message))),
	)
}

/** Drops the queued statuses of a task up to `lastSeq`. */
export function withoutStatusesUpTo(events: ZooRemoteEvent[], statusTaskId: string, lastSeq: number) {
	return events.filter(
		({ taskId, type, seq }) => taskId !== statusTaskId || !type.startsWith("task_") || (seq ?? 0) > lastSeq,
	)
}

/**
 * Keep failed batch ahead of newer events, and at most `max` of them. The oldest go first, except the last
 * status of each task: a later snapshot brings back messages, but not that a task has finished.
 */
export function requeueRemoteEventsKeepingNewest(
	failedBatch: ZooRemoteEvent[],
	pending: ZooRemoteEvent[],
	max: number,
) {
	const all = [...failedBatch, ...pending]
	let excess = Math.ceil(all.length - max)
	if (excess <= 0) return all
	const lastStatus = new Map(all.filter(({ type }) => type.startsWith("task_")).map((event) => [event.taskId, event]))
	const kept = all.filter((event) => lastStatus.get(event.taskId) === event || excess-- <= 0)
	return kept.slice(Math.max(0, Math.ceil(kept.length - max)))
}

/** The longest the server can space polls out, so a Stop or Abort still arrives soon. */
const COMMAND_POLL_MAX_INTERVAL_MS = 10_000

/** How many polls of a timer that runs every `intervalMs` to leave out, so the next one starts at least `nextPollMs` after this one. */
export function remotePollsToSkip(nextPollMs = 0, intervalMs: number) {
	return Math.max(0, Math.ceil(Math.min(nextPollMs, COMMAND_POLL_MAX_INTERVAL_MS) / intervalMs) - 1)
}

export function partialFlushDecision(
	lastPartialFlushAt: number,
	now: number,
	minIntervalMs: number,
): "arm" | "wait" | "flush" {
	if (lastPartialFlushAt === 0) {
		return "arm"
	}

	return now - lastPartialFlushAt < minIntervalMs ? "wait" : "flush"
}

export function isRemoteAuthBlockedStatus(status: number | undefined) {
	return status === 401 || status === 402 || status === 403
}

export function isRemoteNotFoundStatus(status: number | undefined) {
	return status === 404
}

/**
 * Event sequence numbers come from the clock (microsecond scale). They always rise from `previous`, so they
 * stay above everything already stored for this instance as long as the caller passes the last number it used.
 * A caller that starts again from 0 needs a new instance ID: the clock alone cannot rule out a repeat.
 */
export function nextZooRemoteEventSeq(previous: number, nowMs: number) {
	return Math.max(previous + 1, Math.floor(nowMs) * 1000)
}

/** Only network failures, timeouts, rate limits and server errors are worth sending again. */
export function isRemoteRetryableStatus(status: number | undefined) {
	return status === undefined || status === 0 || status === 408 || status === 429 || status >= 500
}

/** Split events into batches whose serialized array (brackets and commas included) stays under the size budget and the per-request count limit. */
export function chunkRemoteEvents<T>(events: T[], maxChars: number, maxCount = 200) {
	const chunks: T[][] = []
	let current: T[] = []
	let size = 2
	for (const event of events) {
		const eventSize = JSON.stringify(event).length
		if (current.length > 0 && (size + 1 + eventSize > maxChars || current.length >= maxCount)) {
			chunks.push(current)
			current = []
			size = 2
		}
		size += (current.length > 0 ? 1 : 0) + eventSize
		current.push(event)
	}
	if (current.length > 0) chunks.push(current)
	return chunks
}

import { TaskStatus, isButtonOnlyAsk, type ClineAsk, type ClineMessage, type ProviderSettings } from "@roo-code/types"

import {
	zooRemoteCommandIdSchema,
	zooRemoteCommandSchema,
	type ZooRemoteCommand,
	type ZooRemoteCommandsResponse,
	type ZooRemoteEvent,
} from "./types.js"

/** How many commands one poll may run. Overflow is acked as failed so it never runs late. */
export const MAX_REMOTE_COMMAND_BATCH = 25

function validCommandId(entry: unknown): string | undefined {
	const commandId = entry && typeof entry === "object" && "commandId" in entry ? entry.commandId : undefined
	const parsed = zooRemoteCommandIdSchema.safeParse(commandId)
	return parsed.success ? parsed.data : undefined
}

/**
 * Validate each command on its own. One invalid entry must not drop the rest of the batch,
 * because the server has already claimed the whole poll and will only release what we ack.
 * Entries past the first MAX_REMOTE_COMMAND_BATCH are acked as failed so they never run late;
 * overflow without a valid id is dropped.
 */
export function partitionRemoteCommands(data: unknown): ZooRemoteCommandsResponse | undefined {
	if (!data || typeof data !== "object" || Array.isArray(data) || !("commands" in data)) return undefined
	const entries = data.commands ?? []
	if (!Array.isArray(entries)) return undefined

	const commands: ZooRemoteCommand[] = []
	const invalidCommandIds: string[] = []
	entries.forEach((entry: unknown, index) => {
		const parsed = index < MAX_REMOTE_COMMAND_BATCH ? zooRemoteCommandSchema.safeParse(entry) : undefined
		if (parsed?.success) {
			commands.push(parsed.data)
			return
		}
		const commandId = validCommandId(entry)
		if (commandId !== undefined) invalidCommandIds.push(commandId)
	})
	const nextPollMs = "nextPollMs" in data && typeof data.nextPollMs === "number" ? data.nextPollMs : undefined
	return { commands, invalidCommandIds, ...(nextPollMs !== undefined && { nextPollMs }) }
}

/**
 * The ask that `lastMessageTs` still points at, even if a later say was appended.
 * An ask that auto-approval decided is shown as answered before its answer is set, so it never waits.
 */
export function blockingAsk<T extends { ts?: number; type?: string; partial?: boolean; isAnswered?: boolean }>(
	messages: ReadonlyArray<T>,
	lastMessageTs: number | undefined,
	settled: boolean,
): T | undefined {
	if (settled || typeof lastMessageTs !== "number") return undefined
	// A say or an earlier ask can share the ask's millisecond, so match the open ask itself, which is the last one.
	const isOpen = ({ ts, type, partial, isAnswered }: T) =>
		ts === lastMessageTs && type === "ask" && !partial && !isAnswered
	return messages.filter(isOpen).at(-1)
}

/**
 * Whether the chat box answered a prompt that is no longer the open one, because the dashboard answered it first.
 * Without an open prompt, a typed reply is stale because the next prompt would discard it, and an answer that names its
 * prompt is stale because that prompt is closed.
 */
export function isStaleAskResponse(
	{ askResponse, askTs }: { askResponse?: string; askTs?: number },
	openAskTs: number | undefined,
) {
	if (openAskTs === undefined && askResponse === "messageResponse") return true
	return askTs !== undefined && askTs !== openAskTs
}

export function generateZooRemoteInstanceId(now: number, sessionId: string | undefined) {
	if (typeof sessionId === "string" && sessionId.length > 0) {
		return sessionId
	}
	return `zoo-${now}-${Math.random().toString(36).slice(2, 10)}`
}

export type RemoteControlHttpKind = "auth_blocked" | "unavailable" | "success" | "failed"

export function classifyRemoteControlHttpResult(result: { ok: boolean; status?: number }): RemoteControlHttpKind {
	if (isRemoteAuthBlockedStatus(result.status)) {
		return "auth_blocked"
	}
	if (isRemoteNotFoundStatus(result.status)) {
		return "unavailable"
	}
	return result.ok ? "success" : "failed"
}

/** The mode of a task that may still be loading it: until then its getter throws. */
export function readTaskMode(task: { readonly taskMode: string } | undefined): string | undefined {
	try {
		return task?.taskMode
	} catch {
		return undefined
	}
}

type AskingTask = {
	hasPendingAsk: () => boolean
	lastMessageTs?: number
	clineMessages: ReadonlyArray<{ ts: number; ask?: ClineAsk }>
}

/** The ask that waits for an answer, or undefined when none does. An earlier one can share its timestamp. */
export function waitingAsk(task: AskingTask): ClineAsk | undefined {
	if (!task.hasPendingAsk()) return undefined
	return task.clineMessages.filter(({ ts, ask }) => ask && ts === task.lastMessageTs).at(-1)?.ask
}

/** The waiting ask, unless it reads only the button. */
export function askTakingText(task: AskingTask) {
	const ask = waitingAsk(task)
	return ask && !isButtonOnlyAsk(ask) ? ask : undefined
}

/** The profile change for picking a Zoo Gateway model. What was set for the old model may not fit the new one. */
export function gatewayModelPatch(modelId: string) {
	return { zooGatewayModelId: modelId, reasoningEffort: null, modelMaxTokens: null, modelMaxThinkingTokens: null }
}

/** Without a required provider every profile passes, and one without a provider is never activated. */
export function isOnProvider(
	profile: ProviderSettings | undefined,
	required: ProviderSettings["apiProvider"],
): boolean {
	return !required || !profile?.apiProvider || profile.apiProvider === required
}

/** For a resume from outside the IDE. */
export function assertOnProvider(
	apiProvider: ProviderSettings["apiProvider"],
	required: ProviderSettings["apiProvider"],
) {
	if (isOnProvider({ apiProvider }, required)) return
	throw new Error(`The task's profile uses ${apiProvider}, so it can only be resumed in the IDE`)
}
