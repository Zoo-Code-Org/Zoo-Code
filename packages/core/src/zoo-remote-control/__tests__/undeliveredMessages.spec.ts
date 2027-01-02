import { describe, expect, it } from "vitest"

import { UndeliveredMessages } from "../undeliveredMessages.js"

type Message = { text: string; remote?: boolean }
const message = (text: string, remote = true): Message => ({ text, remote })

describe("UndeliveredMessages", () => {
	it("hands out the remote messages of every kept queue once, in order", () => {
		const kept = new UndeliveredMessages<Message>()
		const first = [message("a"), message("typed in the IDE", false)]
		kept.keep("task", first)
		kept.keep("task", [message("c")])
		kept.keep("other", [message("d")])
		// The queue of a task that still closes, or that failed to load, can grow and be kept again.
		first.push(message("b"))
		kept.keep("task", first)

		expect(kept.take("task", new Set()).map(({ text }) => text)).toEqual(["a", "b", "c"])
		expect(kept.take("task", new Set())).toEqual([])
		expect([...kept.keys()]).toEqual(["other"])
	})

	it("leaves out one that is being edited and takes every message out of its old queue", () => {
		const kept = new UndeliveredMessages<Message>()
		const queue = [message("old text"), message("b")]
		const editing = new Set([queue[0]!])
		kept.keep("task", queue)
		expect(kept.take("task", editing).map(({ text }) => text)).toEqual(["b"])
		expect(queue).toEqual([])
	})

	it("gives what is still kept to the task that takes over, after what that one has", () => {
		const kept = new UndeliveredMessages<Message>()
		kept.keep("parent", [message("a")])
		const queue = [message("b")]
		kept.keep("child", queue)
		kept.passOn("child", "parent")
		queue.push(message("c"))
		kept.passOn("nothing kept", "parent")
		expect([...kept.keys()]).toEqual(["parent"])
		expect(kept.take("parent", new Set()).map(({ text }) => text)).toEqual(["a", "b", "c"])
	})

	it("keeps a task without a queue, and drops what a Stop deletes", () => {
		const kept = new UndeliveredMessages<Message>()
		kept.keep("task")
		expect(kept.take("task", new Set())).toEqual([])
		kept.keep("task", [message("a")])
		kept.delete("task")
		expect(kept.take("task", new Set())).toEqual([])
	})
})
