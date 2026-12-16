// Property test for QueuedAskApproval (docs/architecture/tla/QueuedAskApproval.tla,
// thread 4939609085): the TLA+ gate table replayed on the real Task.ask code.
// For every (ask-time approves, fresh approves) combination, a queued message
// must never resolve a command ask as an approval unless both oracles approve
// it; when both approve, the approve-with-feedback consume is preserved.
//
// fast-check is not a dependency of this repo (no fast-check in any
// package.json), so the property is an exhaustive enumeration of the 2x2
// oracle table instead of a randomized generator — the domain is finite and
// small by design, and enumeration covers it completely.

import { Task } from "../Task"
import { setAbortLatch } from "../../../test-utils/run-state"

type ProviderStub = {
	getState: () => Promise<Record<string, unknown>>
	postMessageToWebview: ReturnType<typeof vi.fn>
}

async function buildTask(provider: ProviderStub) {
	const task = Object.create(Task.prototype) as Task
	setAbortLatch(task, false)
	task["clineMessages"] = []
	task["askResponse"] = undefined
	task["askResponseText"] = undefined
	task["askResponseImages"] = undefined
	task["lastMessageTs"] = undefined
	task["addToClineMessages"] = vi.fn(async () => {})
	task["saveClineMessages"] = vi.fn(async () => true)
	task["updateClineMessage"] = vi.fn(async () => {})
	task["cancelAutoApprovalTimeout"] = vi.fn(() => {})
	task["checkpointSave"] = vi.fn(async () => {})
	task["emit"] = vi.fn()
	task["providerRef"] = { deref: () => provider } as unknown as Task["providerRef"]
	Object.defineProperty(task, "workspacePath", { value: "/path/to/task-workspace" })
	const { MessageQueueService } = await import("../../message-queue/MessageQueueService")
	const queue = new MessageQueueService()
	Object.defineProperty(task, "messageQueueService", { value: queue })
	return { task, queue }
}

/**
 * One row of the gate table: the ask-time snapshot approves or asks, the
 * fresh re-read approves or asks. The queued message is already in the queue
 * when the ask starts, so the claim gate and both consume sites run.
 */
const TABLE = [
	{ label: "ask-time asks, fresh asks", askTime: false, fresh: false, expected: "pending" },
	{ label: "ask-time asks, fresh approves", askTime: false, fresh: true, expected: "pending" },
	{ label: "ask-time approves, fresh asks", askTime: true, fresh: false, expected: "pending" },
	{ label: "ask-time approves, fresh approves", askTime: true, fresh: true, expected: "consume" },
] as const

describe("queued command approval property (QueuedAskApproval.tla)", () => {
	it.each(TABLE)("$label: queued message $expected", async ({ askTime, fresh, expected }) => {
		let getStateCalls = 0
		const provider: ProviderStub = {
			postMessageToWebview: vi.fn().mockResolvedValue(undefined),
			getState: async () => {
				getStateCalls++
				return {
					autoApprovalEnabled: true,
					alwaysAllowExecute: true,
					allowedCommands: getStateCalls === 1 ? (askTime ? ["rm x"] : []) : fresh ? ["rm x"] : [],
				}
			},
		}
		const { task, queue } = await buildTask(provider)
		queue.addMessage("property queued feedback")

		const askPromise = task.ask("command", "rm x", false)

		if (expected === "pending") {
			const winner = await Promise.race([
				askPromise,
				new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 300)),
			])
			expect(winner).toBe("pending")
			expect(queue.messages).toHaveLength(1)
			expect(queue.hasUnclaimed()).toBe(true)

			task.approveAsk()
			const result = await askPromise
			expect(result.response).toBe("yesButtonClicked")
			expect(result.text).toBeUndefined()
			expect(result.queuedMessageId).toBeUndefined()
			expect(queue.messages).toHaveLength(1)
		} else {
			const result = await askPromise
			expect(result.response).toBe("yesButtonClicked")
			expect(result.text).toBe("property queued feedback")
			expect(queue.messages).toHaveLength(0)
		}
	})
})
