import { EventEmitter } from "events";
import { v4 as uuidv4 } from "uuid";
import { normalizeSegments } from "../../shared/mentionSegments";
export class MessageQueueService extends EventEmitter {
    _messages;
    claimedMessageIds = new Set();
    editTokens = new Map();
    editSeq = 0;
    // Each blocked drain keeps the ids that edits held. See docs/architecture/tla/QueueDrainRetry.tla.
    blockedDrains = [];
    constructor() {
        super();
        this._messages = [];
    }
    findMessage(id) {
        const index = this._messages.findIndex((msg) => msg.id === id);
        if (index === -1) {
            return { index, message: undefined };
        }
        return { index, message: this._messages[index] };
    }
    addMessage(text, images, segments) {
        if (!text && !images?.length) {
            return undefined;
        }
        const message = {
            timestamp: Date.now(),
            id: uuidv4(),
            text,
            images,
            segments,
        };
        this._messages.push(message);
        this.emit("stateChanged", this._messages);
        return message;
    }
    removeMessage(id) {
        const { index, message } = this.findMessage(id);
        if (!message) {
            return false;
        }
        this._messages.splice(index, 1);
        this.claimedMessageIds.delete(id);
        this.editTokens.delete(id);
        this.emit("stateChanged", this._messages);
        this.serveBlockedDrains();
        return true;
    }
    /**
     * An edit holds the message, so a drain skips it until the edit commits. A newer edit replaces an older
     * one, and only the newest commits. Returns no token if the message is gone or a consumer holds it.
     * See docs/architecture/tla/QueueEditRace.tla.
     */
    beginEdit(id) {
        const { message } = this.findMessage(id);
        if (!message || (this.claimedMessageIds.has(id) && !this.editTokens.has(id))) {
            return undefined;
        }
        this.claimedMessageIds.add(id);
        const token = ++this.editSeq;
        this.editTokens.set(id, token);
        return token;
    }
    /** Sets text, segments and images together for the newest edit, then lets the message go. */
    commitEdit(id, token, text, images, segments) {
        const { message } = this.findMessage(id);
        if (!message || this.editTokens.get(id) !== token) {
            return false;
        }
        // The editor tags each input event. A diff of the saved text would tag generated text user.
        message.segments = normalizeSegments(text, segments);
        message.timestamp = Date.now();
        message.text = text;
        message.images = images;
        this.editTokens.delete(id);
        this.claimedMessageIds.delete(id);
        this.emit("stateChanged", this._messages);
        this.serveBlockedDrains();
        return true;
    }
    dequeueMessage() {
        const index = this._messages.findIndex((message) => !this.claimedMessageIds.has(message.id));
        if (index === -1) {
            return undefined;
        }
        const [message] = this._messages.splice(index, 1);
        this.emit("stateChanged", this._messages);
        return message;
    }
    /**
     * One drain call. It returns the next message. If edits hold every message, the call waits.
     * The "drained" event then sends one of the held messages when its edit ends.
     */
    drain() {
        const message = this.dequeueMessage();
        if (!message && this.editTokens.size > 0) {
            this.blockedDrains.push([...this.editTokens.keys()]);
        }
        return message;
    }
    // A blocked drain sends one message of its own ids. It ends when all of them are gone.
    serveBlockedDrains() {
        const pending = this.blockedDrains;
        this.blockedDrains = [];
        for (const ids of pending) {
            const live = this._messages.filter((message) => ids.includes(message.id));
            if (live.length === 0) {
                continue;
            }
            const next = live.find((message) => !this.claimedMessageIds.has(message.id));
            if (!next) {
                this.blockedDrains.push(ids);
                continue;
            }
            this._messages.splice(this._messages.indexOf(next), 1);
            this.emit("stateChanged", this._messages);
            this.emit("drained", next);
        }
    }
    claimNextMessage() {
        const message = this._messages.find((candidate) => !this.claimedMessageIds.has(candidate.id));
        if (message) {
            this.claimedMessageIds.add(message.id);
        }
        return message;
    }
    /**
     * Makes a claimed message available to a later consumer without removing it.
     * Durable consumers must use removeMessage() only after their persistence write succeeds.
     */
    releaseMessage(messageId) {
        const released = this.claimedMessageIds.delete(messageId);
        if (released) {
            this.serveBlockedDrains();
        }
        return released;
    }
    get messages() {
        return this._messages;
    }
    isEmpty() {
        return this._messages.length === 0;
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
    hasUnclaimed() {
        return this._messages.some((message) => !this.claimedMessageIds.has(message.id));
    }
    dispose() {
        this._messages = [];
        this.claimedMessageIds.clear();
        this.editTokens.clear();
        this.blockedDrains = [];
        this.removeAllListeners();
    }
}
//# sourceMappingURL=MessageQueueService.js.map