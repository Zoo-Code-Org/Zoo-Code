import assert from "node:assert/strict"

import { MessageQueueService } from "../src/core/message-queue/MessageQueueService"

// Bounded production adapter for claim, save, and acknowledge. Task request tests
// check the API-history boundary; this checks the real queue across action orders.
type Action = "add-a" | "add-b" | "claim" | "release" | "save" | "ack" | "ask" | "edit-a" | "commit-a" | "remove-b"
const actions: Action[] = ["add-a", "add-b", "claim", "release", "save", "ack", "ask", "edit-a", "commit-a", "remove-b"]
const maxDepth = 9

class World {
	readonly queue = new MessageQueueService()
	readonly ids = new Map<string, string>()
	readonly delivered = new Set<string>()
	readonly removed = new Set<string>()
	claimed: string | undefined
	saved = false
	editToken: number | undefined

	apply(action: Action): boolean {
		switch (action) {
			case "add-a":
			case "add-b": {
				const text = action.slice(-1)
				if (this.ids.has(text)) return false
				this.ids.set(text, this.queue.addMessage(text)!.id)
				return true
			}
			case "claim": {
				if (this.claimed) return false
				const message = this.queue.claimNextMessage()
				if (!message) return false
				this.claimed = message.id
				return true
			}
			case "release":
				if (!this.claimed || this.saved) return false
				this.queue.releaseMessage(this.claimed)
				this.claimed = undefined
				return true
			case "save":
				if (!this.claimed || this.saved) return false
				this.saved = true
				return true
			case "ack":
				if (!this.claimed || !this.saved) return false
				this.queue.removeMessage(this.claimed)
				this.delivered.add(this.claimed)
				this.claimed = undefined
				this.saved = false
				return true
			case "ask": {
				const message = this.queue.claimNextMessage()
				if (!message) return false
				this.queue.removeMessage(message.id)
				this.delivered.add(message.id)
				return true
			}
			case "edit-a": {
				const id = this.ids.get("a")
				if (!id || this.editToken !== undefined) return false
				const token = this.queue.beginEdit(id)
				if (token === undefined) return false
				this.editToken = token
				return true
			}
			case "commit-a": {
				const id = this.ids.get("a")
				if (!id || this.editToken === undefined) return false
				assert.ok(this.queue.commitEdit(id, this.editToken, "a edited"))
				this.editToken = undefined
				return true
			}
			case "remove-b": {
				const id = this.ids.get("b")
				if (!id || !this.queue.removeMessage(id)) return false
				if (this.claimed === id && this.saved) this.delivered.add(id)
				else this.removed.add(id)
				if (this.claimed === id) {
					this.claimed = undefined
					this.saved = false
				}
				return true
			}
		}
	}

	check(): void {
		for (const id of this.ids.values()) {
			const queued = this.queue.messages.some((message) => message.id === id)
			const consumed = this.delivered.has(id)
			assert.equal(
				Number(queued) + Number(consumed) + Number(this.removed.has(id)),
				1,
				`message ${id} was lost or duplicated`,
			)
		}
		if (this.claimed) {
			assert.ok(this.queue.messages.some((message) => message.id === this.claimed))
		}
	}

	key(): string {
		return JSON.stringify({
			ids: [...this.ids.keys()],
			queue: this.queue.messages.map((message) => [...this.ids].find(([, id]) => id === message.id)?.[0]),
			claimed: [...this.ids].find(([, id]) => id === this.claimed)?.[0],
			saved: this.saved,
			delivered: [...this.delivered].map((id) => [...this.ids].find(([, value]) => value === id)?.[0]).sort(),
			removed: [...this.removed].map((id) => [...this.ids].find(([, value]) => value === id)?.[0]).sort(),
			editing: this.editToken !== undefined,
		})
	}
}

function replay(trace: Action[]): World {
	const world = new World()
	for (const action of trace) assert.ok(world.apply(action))
	world.check()
	return world
}

const traces: Action[][] = [[]]
const seen = new Set<string>([new World().key()])
const reached = new Set<Action>()
for (let i = 0; i < traces.length; i++) {
	const trace = traces[i]!
	if (trace.length === maxDepth) continue
	for (const action of actions) {
		const world = replay(trace)
		if (!world.apply(action)) continue
		world.check()
		reached.add(action)
		const key = world.key()
		if (seen.has(key)) continue
		seen.add(key)
		traces.push([...trace, action])
	}
}
assert.deepEqual([...reached].sort(), [...actions].sort(), "model action is unreachable")
console.log(`Queue delivery model check passed: ${seen.size} states, depth <= ${maxDepth}`)
