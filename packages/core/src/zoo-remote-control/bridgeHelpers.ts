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

/**
 * Drops queued messages that a stored snapshot already holds in a newer version. The answered mark of a
 * message in the snapshot stays queued, because only an event carries it.
 */
export function withoutEventsInSnapshot(
	events: ZooRemoteEvent[],
	snapshotTaskId: string,
	lastCoveredSeq: number,
	snapshot: { ts: number }[],
) {
	const inSnapshot = new Set(snapshot.map(({ ts }) => ts))
	return events.filter(
		({ taskId, seq, message }) =>
			!message ||
			taskId !== snapshotTaskId ||
			(seq ?? 0) > lastCoveredSeq ||
			(message.isAnswered === true && inSnapshot.has(message.ts)),
	)
}

/** Keep failed batch ahead of newer events; retain the newest `max` under pressure. */
export function requeueRemoteEventsKeepingNewest<T>(failedBatch: T[], pending: T[], max: number) {
	const all = [...failedBatch, ...pending]
	return all.slice(Math.max(0, Math.ceil(all.length - max)))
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
 * Event sequence numbers come from the clock (microsecond scale) so they stay above any
 * sequence the server has already stored for this instance, including a snapshot written
 * after earlier events, and never repeat across windows or reloads.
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
	return { commands, invalidCommandIds }
}

/** Timestamp of the ask `lastMessageTs` still points at, even if a later say was appended. */
export function blockingAskTimestamp(
	messages: ReadonlyArray<{ ts?: number; type?: string; partial?: boolean }>,
	lastMessageTs: number | undefined,
	settled: boolean,
): number | undefined {
	if (settled || typeof lastMessageTs !== "number") return undefined
	// A say can share the ask's millisecond, so match the ask itself.
	const blocking = messages.find((message) => message.ts === lastMessageTs && message.type === "ask")
	if (!blocking || blocking.partial === true) return undefined
	return lastMessageTs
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
