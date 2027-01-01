import { EventEmitter } from "events"

import { v4 as uuidv4 } from "uuid"

import type { MentionSegment, QueuedMessage } from "@roo-code/types"

import { normalizeSegments } from "../../shared/mentionSegments"

export interface QueueEvents {
	stateChanged: [messages: QueuedMessage[]]
	/** A blocked drain found a message. The consumer sends it. */
	drained: [message: QueuedMessage]
}

export class MessageQueueService extends EventEmitter<QueueEvents> {
	private _messages: QueuedMessage[]
	private claimedMessageIds = new Set<string>()
	private editTokens = new Map<string, number>()
	/** Messages whose edit has not been saved. Saving replaces the message, so none has to be taken out. */
	static readonly beingEdited = new WeakSet<QueuedMessage>()
	private editSeq = 0
	// Each blocked drain keeps the ids that edits held. See docs/architecture/tla/QueueDrainRetry.tla.
	private blockedDrains: string[][] = []

	constructor() {
		super()

		this._messages = []
	}

	private findMessage(id: string) {
		const index = this._messages.findIndex((msg) => msg.id === id)

		if (index === -1) {
			return { index, message: undefined }
		}

		return { index, message: this._messages[index] }
	}

	public addMessage(text: string, images?: string[], segments?: MentionSegment[], options?: { remote?: boolean }) {
		if (!text && !images?.length) {
			return undefined
		}

		const message: QueuedMessage = {
			timestamp: Date.now(),
			id: uuidv4(),
			text,
			images,
			segments,
			...options,
		}

		this._messages.push(message)
		this.emit("stateChanged", this._messages)

		return message
	}

	/** Puts messages that were sent earlier, to a task this one takes over from, before the ones already here. */
	public putFirst(earlier: QueuedMessage[]): void {
		this._messages.unshift(...earlier)
		this.emit("stateChanged", this._messages)
	}

	public removeMessage(id: string): boolean {
		const { index, message } = this.findMessage(id)

		if (!message) {
			return false
		}

		this._messages.splice(index, 1)
		this.claimedMessageIds.delete(id)
		this.editTokens.delete(id)
		this.emit("stateChanged", this._messages)
		this.serveBlockedDrains()
		return true
	}

	/**
	 * An edit holds the message, so a drain skips it until the edit commits. A newer edit replaces an older
	 * one, and only the newest commits. Returns no token if the message is gone or a consumer holds it.
	 * See docs/architecture/tla/QueueEditRace.tla.
	 */
	public beginEdit(id: string): number | undefined {
		const { message } = this.findMessage(id)

		if (!message || (this.claimedMessageIds.has(id) && !this.editTokens.has(id))) {
			return undefined
		}

		this.claimedMessageIds.add(id)
		const token = ++this.editSeq
		this.editTokens.set(id, token)
		MessageQueueService.beingEdited.add(message)
		return token
	}

	/** Sets text, segments and images together for the newest edit, then lets the message go. */
	public commitEdit(id: string, token: number, text: string, images?: string[], segments?: unknown): boolean {
		const { index, message } = this.findMessage(id)

		if (!message || !this.isNewestEdit(id, token)) {
			return false
		}

		// A new object, because the edited message was not sent before an answer that came before this save.
		// The editor tags each input event. A diff of the saved text would tag generated text user.
		const content = { text, images, segments: normalizeSegments(text, segments) }
		this._messages[index] = { ...message, ...content, timestamp: Date.now() }
		this.editTokens.delete(id)
		this.claimedMessageIds.delete(id)
		this.emit("stateChanged", this._messages)
		this.serveBlockedDrains()
		return true
	}

	/** Whether no newer edit of the message began and nobody removed it. Closing the queue leaves the answer as it is. */
	public isNewestEdit(id: string, token: number): boolean {
		return this.editTokens.get(id) === token
	}

	public dequeueMessage(): QueuedMessage | undefined {
		const index = this._messages.findIndex((message) => !this.claimedMessageIds.has(message.id))
		if (index === -1) {
			return undefined
		}
		const [message] = this._messages.splice(index, 1)
		this.emit("stateChanged", this._messages)
		return message
	}

	/**
	 * The remote messages that go before an answer that arrives now. One that is being edited counts as sent when the
	 * edit is saved.
	 */
	public remoteSentBeforeAnswer(): QueuedMessage[] {
		return this._messages.filter((m) => m.remote && !this.claimedMessageIds.has(m.id))
	}

	/** Takes those of `sent` that are still queued, free and not edited since. */
	public takeRemote(sent: QueuedMessage[] = []): QueuedMessage[] {
		const taken = sent.filter((m) => this._messages.includes(m) && !this.claimedMessageIds.has(m.id))
		taken.forEach(({ id }) => this.removeMessage(id))
		return taken
	}

	/**
	 * One drain call. It returns the next message. If edits hold every message, the call waits.
	 * The "drained" event then sends one of the held messages when its edit ends.
	 *
	 * A drain can run while no ask waits, and the next ask then discards the message. A remote message stays
	 * queued instead: the next ask takes it, or sends it along with the decision.
	 */
	public drain(): QueuedMessage | undefined {
		if (this.nextUnclaimed()?.remote) return undefined
		const message = this.dequeueMessage()
		const held = [...this.editTokens.keys()].filter((id) => !this.findMessage(id).message?.remote)
		if (!message && held.length > 0) {
			this.blockedDrains.push(held)
		}
		return message
	}

	// A blocked drain sends one message of its own ids. It ends when all of them are gone.
	private serveBlockedDrains(): void {
		const pending = this.blockedDrains
		this.blockedDrains = []
		for (const ids of pending) {
			const live = this._messages.filter((message) => ids.includes(message.id))
			if (live.length === 0) {
				continue
			}
			const next = live.find((message) => !this.claimedMessageIds.has(message.id))
			if (!next) {
				this.blockedDrains.push(ids)
				continue
			}
			this._messages.splice(this._messages.indexOf(next), 1)
			this.emit("stateChanged", this._messages)
			this.emit("drained", next)
		}
	}

	/** The message that `claimNextMessage` would take. */
	public nextUnclaimed(): QueuedMessage | undefined {
		return this._messages.find((candidate) => !this.claimedMessageIds.has(candidate.id))
	}

	public claimNextMessage(): QueuedMessage | undefined {
		const message = this.nextUnclaimed()
		if (message) {
			this.claimedMessageIds.add(message.id)
		}
		return message
	}

	/**
	 * Makes a claimed message available to a later consumer without removing it.
	 * Durable consumers must use removeMessage() only after their persistence write succeeds.
	 */
	public releaseMessage(messageId: string): boolean {
		const released = this.claimedMessageIds.delete(messageId)
		if (released) {
			this.serveBlockedDrains()
		}
		return released
	}

	public get messages(): QueuedMessage[] {
		return this._messages
	}

	public isEmpty(): boolean {
		return this._messages.length === 0
	}

	/**
	 * Whether at least one queued message is still available to be claimed.
	 *
	 * `isEmpty()` measures the queue's length and is blind to claims, so a
	 * message some consumer is holding (claim is not a removal) still makes it
	 * report a non-empty queue. Consumers that are about to take a message need
	 * this instead: it answers "is there anything I may take", which is false
	 * when every remaining message is already spoken for.
	 */
	public hasUnclaimed(): boolean {
		return this._messages.some((message) => !this.claimedMessageIds.has(message.id))
	}

	/** Whether an ask is taking a message as its answer. An open editor also holds a claim, but answers nothing. */
	public isAnsweringAsk(): boolean {
		return [...this.claimedMessageIds].some((id) => !this.editTokens.has(id))
	}

	public dispose(): void {
		this._messages = []
		this.claimedMessageIds.clear()
		this.blockedDrains = []
		this.removeAllListeners()
	}
}
