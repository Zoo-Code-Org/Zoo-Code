import { Task } from "../Task"
import { AskIgnoredError } from "../AskIgnoredError"
import { MessageQueueService } from "../../message-queue/MessageQueueService"
import { setAbortLatch } from "../../../test-utils/run-state"

// Issue 2475: two queued messages that leave the queue in one tick collapsed into one
// ask response, and the first message never reached the conversation. The spec is
// docs/architecture/tla/QueuedMessageSlot.tla. Each test is one sentence of that spec,
// run on the real ask() and the real drain path. A test that only counts
// submitUserMessage calls does not see the loss, so none is mocked here.

type AskResult = Awaited<ReturnType<Task["ask"]>>
type StateProvider = { getState: () => Promise<Record<string, boolean>> }

// A Task with its prototype only. ask(), handleWebviewAskResponse and the drain path
// read the fields set below and call the methods replaced here; the constructor, the
// provider and the API loop take no part.
function createTask(provider: StateProvider = { getState: async () => ({}) }): Task {
	const task = Object.create(Task.prototype, {
		taskId: { value: "task-queued-slot", enumerable: true },
		instanceId: { value: "instance-queued-slot", enumerable: true },
	}) as Task
	setAbortLatch(task, false)
	task.clineMessages = []
	task["askResponse"] = undefined
	task["askResponseText"] = undefined
	task["askResponseImages"] = undefined
	task["askResponseSegments"] = undefined
	task["scheduledQueuedMessage"] = undefined
	task["undeliveredQueuedMessage"] = undefined
	task["lastMessageTs"] = undefined
	// The double provides deref() only; ask() and submitUserMessage read nothing else.
	task["providerRef"] = { deref: () => provider } as unknown as Task["providerRef"]
	task["addToClineMessages"] = vi.fn(async () => {})
	task["updateClineMessage"] = vi.fn(async () => {})
	task["saveClineMessages"] = vi.fn(async () => true)
	task["cancelAutoApprovalTimeout"] = vi.fn(() => {})
	task["checkpointSave"] = vi.fn(async () => undefined)
	task["emit"] = vi.fn()
	Object.defineProperty(task, "messageQueueService", { value: new MessageQueueService() })
	// The constructor registers the production drained handler. Bind the same
	// method here, so this fixture runs the production callback, not a copy.
	task["registerQueueDrainedHandler"]()
	return task
}

// One event-loop turn: a scheduled slot write lands, a 100 ms poll does not.
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

const queuedTexts = (task: Task) => task.messageQueueService.messages.map((message) => message.text)

// Starts an ask. A click ends it when no queued message answers it, so a lost message
// fails the assertion on the result instead of hanging the test.
async function askOrClick(task: Task): Promise<AskResult> {
	const result = task.ask("followup", "Q?", false)
	const click = setTimeout(() => task.handleWebviewAskResponse("yesButtonClicked"), 300)
	try {
		return await result
	} finally {
		clearTimeout(click)
	}
}

// The distinct orders of a multiset of steps.
function distinctOrders(steps: string[]): string[][] {
	const counts = new Map<string, number>()
	for (const step of steps) {
		counts.set(step, (counts.get(step) ?? 0) + 1)
	}
	const orders: string[][] = []
	const walk = (prefix: string[]) => {
		if (prefix.length === steps.length) {
			orders.push(prefix)
			return
		}
		for (const [step, count] of counts) {
			if (count === 0) {
				continue
			}
			counts.set(step, count - 1)
			walk([...prefix, step])
			counts.set(step, count)
		}
	}
	walk([])
	return orders
}

describe("Task queued message slot (issue 2475)", () => {
	// NoLoss: two drains in one tick must not collapse into one response.
	it("delivers two messages drained in one tick to two asks, in queue order", async () => {
		const task = createTask()
		const first = task.ask("followup", "Q1?", false)
		await tick()

		task.messageQueueService.addMessage("first")
		task.messageQueueService.addMessage("second")
		// Two file edits end in one tick (apply_patch with two files): two drains run
		// before one poll of the first ask.
		task.processQueuedMessages()
		task.processQueuedMessages()

		expect(await first).toMatchObject({ response: "messageResponse", text: "first" })
		// The second message waits in the queue until an ask can read it.
		expect(queuedTexts(task)).toStrictEqual(["second"])

		expect(await askOrClick(task)).toMatchObject({ response: "messageResponse", text: "second" })
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	// A drain with no ask waiting is held in the slot and returned to the front by
	// the next ask start, so the ask still delivers it once, in order.
	it("returns a message drained while no ask waits, and the next ask takes it", async () => {
		const task = createTask()
		task.messageQueueService.addMessage("typed while a tool ran")

		task.processQueuedMessages()
		await tick()

		expect(queuedTexts(task)).toStrictEqual([])
		expect(task["askResponseText"]).toBe("typed while a tool ran")

		expect(await askOrClick(task)).toMatchObject({ response: "messageResponse", text: "typed while a tool ran" })
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	// NoClickReturn: a click must not replace a drained message that no ask has read.
	it("returns a drained message to the queue when a click replaces it, and the next ask takes it once", async () => {
		const task = createTask()
		const first = task.ask("followup", "Q1?", false)
		await tick()
		task.messageQueueService.addMessage("first")
		task.processQueuedMessages()
		await tick()
		expect(task["askResponseText"]).toBe("first")

		task.handleWebviewAskResponse("yesButtonClicked")

		expect(await first).toMatchObject({ response: "yesButtonClicked" })
		expect(queuedTexts(task)).toStrictEqual(["first"])

		expect(await askOrClick(task)).toMatchObject({ response: "messageResponse", text: "first" })
		expect(task.messageQueueService.isEmpty()).toBe(true)
		// DeliveredOnce: the returned message is not delivered a second time.
		expect(await askOrClick(task)).toMatchObject({ response: "yesButtonClicked", text: undefined })
	})

	// NoStartReturn: a new ask must not clear a drained message that no ask has read.
	it("returns a drained message to the queue when its ask ended before the write landed", async () => {
		const task = createTask()
		const first = task.ask("followup", "Q1?", false)
		await tick()
		task.messageQueueService.addMessage("first")
		task.processQueuedMessages()
		task.handleWebviewAskResponse("yesButtonClicked")
		expect(await first).toMatchObject({ response: "yesButtonClicked" })

		await tick()
		// The click returned the scheduled message before its write ran, so the write never lands.
		expect(task["askResponseText"]).toBeUndefined()
		expect(queuedTexts(task)).toStrictEqual(["first"])

		expect(await askOrClick(task)).toMatchObject({ response: "messageResponse", text: "first" })
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	// InOrder: a returned message stays ahead of the messages queued behind it.
	it("returns a drained message ahead of the message queued behind it", async () => {
		const task = createTask()
		const first = task.ask("followup", "Q1?", false)
		await tick()
		task.messageQueueService.addMessage("first")
		task.messageQueueService.addMessage("second")
		task.processQueuedMessages()
		task.handleWebviewAskResponse("yesButtonClicked")
		expect(await first).toMatchObject({ response: "yesButtonClicked" })
		await tick()

		expect(queuedTexts(task)).toStrictEqual(["first", "second"])
		expect(await askOrClick(task)).toMatchObject({ response: "messageResponse", text: "first" })
		expect(await askOrClick(task)).toMatchObject({ response: "messageResponse", text: "second" })
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	// The blocked-drain path (the "drained" event) follows the same rule.
	it("returns a message that a blocked drain served while no ask waits", async () => {
		const task = createTask()
		const queue = task.messageQueueService
		const id = queue.addMessage("held by an edit")!.id
		const token = queue.beginEdit(id)!
		const first = task.ask("followup", "Q1?", false)
		await tick()

		// The edit holds the message, so the drain waits for the edit to end.
		task.processQueuedMessages()
		task.handleWebviewAskResponse("yesButtonClicked")
		expect(await first).toMatchObject({ response: "yesButtonClicked" })

		queue.commitEdit(id, token, "edited")
		await tick()
		// No ask waits, so the slot holds the message; the next ask returns and takes it.
		expect(task["askResponseText"]).toBe("edited")

		expect(await askOrClick(task)).toMatchObject({ response: "messageResponse", text: "edited" })
		expect(queue.isEmpty()).toBe(true)
	})

	// Empty queued text writes no response. It must not hold the slot: the next
	// queued message still drains behind it.
	it("lets the next queued message drain behind an empty drained message", async () => {
		const task = createTask()
		const first = task.ask("followup", "Q1?", false)
		await tick()
		const queue = task.messageQueueService
		queue.addMessage("first")
		queue.addMessage("second")
		// Make the head empty after the queue holds it, as an edit can.
		const head = queue.messages[0]!
		head.text = ""
		// Two drains run: the empty head writes nothing, the second still sends.
		task.processQueuedMessages()
		task.processQueuedMessages()
		await tick()

		expect(await first).toMatchObject({ response: "messageResponse", text: "second" })
		expect(queue.isEmpty()).toBe(true)
	})

	// The stale scheduled write: a click returns the scheduled message, and the
	// armed callback then does nothing. The scheduler-selected shape stays a
	// spec gap (see QueuedMessageSlot.tla); this test runs it on the real code.
	it("does not write a scheduled message that a click already returned", async () => {
		const task = createTask()
		const first = task.ask("followup", "Q1?", false)
		await tick()
		task.messageQueueService.addMessage("first")
		task.processQueuedMessages()
		// The click returns the scheduled message before its write runs.
		task.handleWebviewAskResponse("yesButtonClicked")
		expect(await first).toMatchObject({ response: "yesButtonClicked" })
		await tick()

		expect(task["askResponseText"]).toBeUndefined()
		expect(queuedTexts(task)).toStrictEqual(["first"])
		expect(await askOrClick(task)).toMatchObject({ response: "messageResponse", text: "first" })
	})

	// A direct send must not overwrite a drained message still unread in the slot.
	it("returns a drained message when a direct send lands in the slot", async () => {
		const task = createTask()
		const first = task.ask("followup", "Q1?", false)
		await tick()
		task.messageQueueService.addMessage("first")
		task.processQueuedMessages()
		await tick()
		expect(task["askResponseText"]).toBe("first")

		await task.submitUserMessage("direct")

		expect(task["askResponseText"]).toBe("direct")
		expect(queuedTexts(task)).toStrictEqual(["first"])
		expect(await first).toMatchObject({ response: "messageResponse", text: "direct" })
		expect(await askOrClick(task)).toMatchObject({ response: "messageResponse", text: "first" })
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	// An aborted ask must not drop a drained message that landed in the slot unread.
	it("returns a drained message when its ask aborts before the poll reads it", async () => {
		const task = createTask()
		const pending = task.ask("followup", "Q1?", false)
		await tick()
		task.messageQueueService.addMessage("first")
		task.processQueuedMessages()
		await tick()
		expect(task["askResponseText"]).toBe("first")

		setAbortLatch(task, true)
		await expect(pending).rejects.toThrowError(/task task-queued-slot\.instance-queued-slot aborted/)
		expect(queuedTexts(task)).toStrictEqual(["first"])
	})

	// Property (spec step 10): every order of two drains, two writes, one click and two
	// ask starts delivers each queued message exactly once, in queue order.
	it("delivers each queued message once, in order, for every order of the drain, write, click and ask steps", async () => {
		// Date stays real: ask() tells asks apart by ts.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate"] })
		const orders = distinctOrders(["drain", "drain", "write", "write", "click", "ask", "ask"])
		expect(orders).toHaveLength(630)

		try {
			for (const order of orders) {
				const label = order.join(" ")
				const task = createTask()
				const queue = task.messageQueueService
				queue.addMessage("first")
				queue.addMessage("second")
				const delivered: (string | undefined)[] = []
				const rejected: unknown[] = []
				let askLive = false
				const startAsk = () => {
					askLive = true
					void task
						.ask("followup", "Q?", false)
						.then((result) => {
							delivered.push(result.text)
						})
						.catch((error: unknown) => {
							rejected.push(error)
						})
				}
				// Ends the live ask: the polls run, then a click ends an ask that no
				// queued message answers.
				const settle = async () => {
					if (!askLive) {
						return
					}
					await vi.advanceTimersByTimeAsync(150)
					if (askLive) {
						askLive = false
						task.handleWebviewAskResponse("yesButtonClicked")
						await vi.advanceTimersByTimeAsync(150)
					}
				}

				for (const step of order) {
					if (step === "drain") {
						task.processQueuedMessages()
					} else if (step === "write") {
						// A scheduled slot write lands. A 100 ms poll does not run yet.
						await vi.advanceTimersByTimeAsync(1)
					} else if (step === "click") {
						if (askLive) {
							askLive = false
							task.handleWebviewAskResponse("yesButtonClicked")
						}
					} else if (!askLive) {
						startAsk()
						await vi.advanceTimersByTimeAsync(1)
					}
				}

				await settle()
				for (let asks = 0; !queue.isEmpty() && asks < 4; asks++) {
					startAsk()
					await settle()
				}

				expect(delivered, label).toStrictEqual(["first", "second"])
				expect(queue.isEmpty(), label).toBe(true)
				expect(
					rejected.filter((error) => !(error instanceof AskIgnoredError)),
					label,
				).toStrictEqual([])
			}
		} finally {
			vi.useRealTimers()
		}
	}, 60_000)
})
