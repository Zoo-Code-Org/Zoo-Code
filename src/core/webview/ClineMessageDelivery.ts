import { createHash } from "node:crypto"
import type { ClineMessage, ClineMessagesDelta, ExtensionMessage, ExtensionState } from "@roo-code/types"
import { omitOriginalContent } from "./stripOriginalContent"

type TranscriptState = Pick<
	ExtensionState,
	"clineMessages" | "currentTaskId" | "currentTaskItem" | "currentTaskTodos" | "messageQueue" | "mcpToolStatus"
> & { clineMessagesSeq: number }

/** Retains compact fingerprints instead of a duplicate transcript. */
export class ClineMessageDelivery {
	private previous?: { taskId: string; seq: number; fingerprints: string[]; generation?: symbol }
	private lastSeq = -1
	private lastStateSeq = -1
	private lastHistorySeq = -1
	private readonly scalarRows = new WeakMap<
		ClineMessage,
		{ fields: Record<string, unknown>; fieldCount: number; fingerprint: string }
	>()

	resetTranscript() {
		this.previous = undefined
		this.lastStateSeq = -1
		this.lastSeq = -1
		this.lastHistorySeq = -1
	}

	// Same-renderer recovery: drop the fingerprint baseline so the next post
	// is a full snapshot, but keep sequence guards so an older in-flight read
	// cannot pass them and be mistaken for a successful delivery.
	resetTranscriptForRecovery() {
		this.previous = undefined
	}

	prepare(
		state: Pick<ExtensionState, "clineMessages"> & Partial<ExtensionState>,
		forceFull = false,
		generation?: symbol,
		supportsDeltas = true,
	): ExtensionMessage | undefined {
		return this.prepareMessage("state", state, forceFull, generation, supportsDeltas)
	}

	prepareRecovery(state: TranscriptState, generation?: symbol): ExtensionMessage | undefined {
		return this.prepareMessage("clineMessagesSync", state, true, generation, true)
	}

	private prepareMessage(
		type: "state" | "clineMessagesSync",
		state: Pick<ExtensionState, "clineMessages"> & Partial<ExtensionState>,
		forceFull: boolean,
		generation: symbol | undefined,
		supportsDeltas: boolean,
	): ExtensionMessage | undefined {
		const { clineMessages, currentTaskId, clineMessagesSeq, taskHistory } = state
		if (type === "state" && clineMessagesSeq !== undefined) {
			const hasNewHistory = taskHistory !== undefined && clineMessagesSeq > this.lastHistorySeq
			if (hasNewHistory) this.lastHistorySeq = clineMessagesSeq
			if (clineMessagesSeq <= this.lastStateSeq) {
				// Transcript-only posts can finish ahead of a full state post. Keep
				// the task history from the full post without replacing the transcript.
				return hasNewHistory ? { type: "taskHistoryUpdated", taskHistory } : undefined
			}
			this.lastStateSeq = clineMessagesSeq
			if (clineMessagesSeq <= this.lastSeq) {
				// Recovery already sent the transcript. Forward this state's
				// settings and history without replacing task-owned fields.
				const {
					clineMessages: _messages,
					clineMessagesSeq: _sequence,
					currentTaskId: _taskId,
					currentTaskItem: _task,
					currentTaskTodos: _todos,
					messageQueue: _queue,
					mcpToolStatus: _tools,
					...settings
				} = state
				return { type: "state", state: settings }
			}
		}
		if (clineMessagesSeq !== undefined) {
			if (clineMessagesSeq <= this.lastSeq) return undefined
			this.lastSeq = clineMessagesSeq
		}
		if (!clineMessages) {
			this.previous = undefined
			return { type, state }
		}
		// Fingerprint exactly what the renderer will receive. File-edit messages
		// retain whole pre-edit files on disk, but those bodies are never needed in
		// the transcript and can dominate both hashing work and wire payloads.
		if (!supportsDeltas || !currentTaskId || clineMessagesSeq === undefined) {
			this.previous = undefined
			return { type, state: { ...state, clineMessages: clineMessages.map(omitOriginalContent) } }
		}
		const fingerprints = clineMessages.map((message) => this.fingerprint(message))
		const previous = this.previous
		this.previous = { taskId: currentTaskId, seq: clineMessagesSeq, fingerprints, generation }
		if (
			forceFull ||
			!previous ||
			previous.taskId !== currentTaskId ||
			previous.generation !== generation ||
			clineMessages.length < previous.fingerprints.length
		) {
			return { type, state: { ...state, clineMessages: clineMessages.map(omitOriginalContent) } }
		}
		const delta: ClineMessagesDelta = {
			taskId: currentTaskId,
			baseSeq: previous.seq,
			baseLength: previous.fingerprints.length,
			length: clineMessages.length,
			updates: [],
		}
		for (let index = 0; index < fingerprints.length; index++) {
			if (fingerprints[index] !== previous.fingerprints[index]) {
				delta.updates.push({ index, message: omitOriginalContent(clineMessages[index]) })
			}
		}
		const { clineMessages: _messages, ...rest } = state
		return { type: "state", state: rest, clineMessagesDelta: delta }
	}

	private fingerprint(message: ClineMessage): string {
		const entries: [string, unknown][] = Object.entries(message)
		const previous = this.scalarRows.get(message)
		if (
			previous?.fieldCount === entries.length &&
			entries.every(([key, value]) => Object.hasOwn(previous.fields, key) && value === previous.fields[key])
		) {
			return previous.fingerprint
		}
		const fingerprint = createHash("sha256")
			.update(JSON.stringify(omitOriginalContent(message)))
			.digest("hex")
		// Legacy and nested metadata can change in place. Rehash those rows, while
		// sharing immutable strings from scalar-only rows in this weak cache.
		if (entries.some(([, value]) => value !== null && typeof value === "object")) {
			this.scalarRows.delete(message)
		} else {
			this.scalarRows.set(message, { fields: { ...message }, fieldCount: entries.length, fingerprint })
		}
		return fingerprint
	}
}
