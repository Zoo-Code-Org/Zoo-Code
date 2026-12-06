// npx vitest run core/task/__tests__/tool-ask-approval.spec.ts

import { type ClineMessage, type ExtensionState } from "@roo-code/types"

import { Task } from "../Task"
import { setAbortLatch } from "../../../test-utils/run-state"

// The outcome of a resolved "tool" ask (`toolApproval`) and the approval lookup in
// `Task.handleWebviewAskResponse` (issue #2504). The File Changes panel lists an
// answered tool ask as a change, so the `toolApproval` outcome carries the decision at the three
// sites that stamp it:
// - `ask` stamps an automatically resolved ask answered; the outcome says which way.
// - `finalizePartialToolAsk` stamps a partial ask answered because the tool failed
//   before approval. That edit never ran.
// - a rejected ask stays unanswered. An approval lookup that takes "the last
//   unanswered tool ask" stamps that rejected ask when the user later approves an
//   ask of another type (a command, a completion). Only the pending ask is approved.
vi.mock("../../environment/getEnvironmentDetails", () => ({
	getEnvironmentDetails: vi.fn().mockResolvedValue(""),
}))

// The policy seam: every test keeps the real rules through this mock except the
// auto-denial test, which overrides the decision in one place and resets it below.
type CheckAutoApproval = typeof import("../../auto-approval").checkAutoApproval
const policySeam = globalThis as { __toolAskPolicy?: CheckAutoApproval }
vi.mock("../../auto-approval", async (importOriginal) => {
	const actual = await importOriginal<{ checkAutoApproval: CheckAutoApproval }>()
	return {
		...actual,
		checkAutoApproval: async (...args: Parameters<CheckAutoApproval>) =>
			policySeam.__toolAskPolicy ? policySeam.__toolAskPolicy(...args) : actual.checkAutoApproval(...args),
	}
})

// A policy seam replaced in one test must not decide the next test's ask.
afterEach(() => {
	vi.restoreAllMocks()
	policySeam.__toolAskPolicy = undefined
})

/** The parts of the provider that `Task.ask` reaches for. */
type ProviderStub = {
	getState: () => Promise<Partial<ExtensionState>>
	postMessageToWebview: ReturnType<typeof vi.fn>
	postStateToWebviewWithoutTaskHistory: ReturnType<typeof vi.fn>
	postStateToWebviewThrottled: ReturnType<typeof vi.fn>
	flushPostStateToWebviewThrottled: ReturnType<typeof vi.fn>
	getSkillsManager: () => undefined
	cwd: string
}

const TASK_CWD = "/path/to/task-workspace"
const EDIT_ASK = JSON.stringify({ tool: "appliedDiff", path: "src/foo.ts", diff: "+line", isOutsideWorkspace: false })

function toolAsk(ts: number): ClineMessage {
	return { ts, messageId: `tool-${ts}`, type: "ask", ask: "tool", text: EDIT_ASK, partial: false }
}

function commandAsk(ts: number): ClineMessage {
	return { ts, messageId: `command-${ts}`, type: "ask", ask: "command", text: "npm test", partial: false }
}

/**
 * A Task without its constructor: the three methods under test read only the fields
 * seeded here, and the constructor would drag in the extension host.
 */
function buildTask(provider: ProviderStub) {
	const task = Object.create(Task.prototype) as Task
	setAbortLatch(task, false)
	task["clineMessages"] = []
	task["askResponse"] = undefined
	task["askResponseText"] = undefined
	task["askResponseImages"] = undefined
	task["lastMessageTs"] = undefined
	task["addToClineMessages"] = Task.prototype["addToClineMessages"].bind(task)
	task["saveClineMessages"] = vi.fn(async () => true)
	task["updateClineMessage"] = vi.fn(async () => {})
	task["cancelAutoApprovalTimeout"] = vi.fn(() => {})
	task["checkpointSave"] = vi.fn(async () => {})
	task["emit"] = vi.fn()
	// A double assertion is unavoidable here: `providerRef` is a `WeakRef<ClineProvider>`,
	// and the stub is neither a `WeakRef` nor a whole `ClineProvider`. `Task.ask` only
	// ever calls `deref()`, `getState()` and `postMessageToWebview()` on it.
	task["providerRef"] = { deref: () => provider } as unknown as Task["providerRef"]
	Object.defineProperty(task, "workspacePath", { value: TASK_CWD })
	return task
}

describe("Task.addToClineMessages tracks the pending ask id", () => {
	it("sets the id before the ask can be answered", async () => {
		const provider = {
			...buildProvider({}),
			postStateToWebviewThrottled: vi.fn().mockResolvedValue(undefined),
			flushPostStateToWebviewThrottled: vi.fn().mockResolvedValue(undefined),
		}
		const task = buildTask(buildProvider({}))
		task["providerRef"] = { deref: () => provider } as unknown as Task["providerRef"]
		task["addToClineMessages"] = Task.prototype["addToClineMessages"].bind(task)
		const pending = toolAsk(1)

		await task["addToClineMessages"](pending)

		expect(task["pendingAskMessageId"]).toBe(pending.messageId)
		expect(provider.flushPostStateToWebviewThrottled).toHaveBeenCalledOnce()
	})
})

async function attachQueue(task: Task) {
	const { MessageQueueService } = await import("../../message-queue/MessageQueueService")
	const queue = new MessageQueueService()
	Object.defineProperty(task, "messageQueueService", { value: queue })
	return queue
}

function buildProvider(state: Partial<ExtensionState>): ProviderStub {
	return {
		getState: async () => state,
		postMessageToWebview: vi.fn().mockResolvedValue(undefined),
		postStateToWebviewWithoutTaskHistory: vi.fn().mockResolvedValue(undefined),
		postStateToWebviewThrottled: vi.fn().mockResolvedValue(undefined),
		flushPostStateToWebviewThrottled: vi.fn().mockResolvedValue(undefined),
		getSkillsManager: () => undefined,
		cwd: TASK_CWD,
	}
}

describe("Task.ask stamps the outcome of an automatically resolved tool ask", () => {
	it("marks an automatically approved edit as approved", async () => {
		const task = buildTask(buildProvider({ autoApprovalEnabled: true, alwaysAllowWrite: true }))
		await attachQueue(task)

		const result = await task.ask("tool", EDIT_ASK, false)

		expect(result.response).toBe("yesButtonClicked")
		const message = task["clineMessages"][0]
		expect(message.isAnswered).toBe(true)
		expect(message.autoApprovalDecision).toBe("approve")
		expect(message.toolApproval).toBe("approved")
	})

	it("marks an automatically denied edit answered, denied and rejected", async () => {
		// No shipped rule denies a tool ask today (checkAutoApproval returns approve or
		// ask for tools), so the seam forces the denial the deny branch must survive:
		// the record must carry the outcome the panel filter excludes (#2504).
		policySeam.__toolAskPolicy = async () => ({ decision: "deny" })
		const task = buildTask(buildProvider({ autoApprovalEnabled: true }))
		await attachQueue(task)

		const result = await task.ask("tool", EDIT_ASK, false)

		expect(result.response).toBe("noButtonClicked")
		expect(task["clineMessages"][0]).toMatchObject({
			isAnswered: true,
			autoApprovalDecision: "deny",
			toolApproval: "rejected",
		})
	})

	it("preserves approval metadata when a partial edit completes under automatic approval", async () => {
		const task = buildTask(buildProvider({ autoApprovalEnabled: true, alwaysAllowWrite: true }))
		await attachQueue(task)

		await expect(task.ask("tool", EDIT_ASK, true)).rejects.toThrow("new partial")
		const result = await task.ask("tool", EDIT_ASK, false)

		expect(result.response).toBe("yesButtonClicked")
		expect(task["clineMessages"][0]).toMatchObject({
			isAnswered: true,
			autoApprovalDecision: "approve",
			toolApproval: "approved",
		})
	})

	it("restores the pending id when a partial ask completes after feedback", async () => {
		const task = buildTask(buildProvider({ autoApprovalEnabled: false }))
		await attachQueue(task)

		await expect(task.ask("tool", EDIT_ASK, true)).rejects.toThrow("new partial")
		const partial = task["clineMessages"][0]
		task.handleWebviewAskResponse("messageResponse", "feedback while streaming")
		expect(task["pendingAskMessageId"]).toBeUndefined()

		const askPromise = task.ask("tool", EDIT_ASK, false)
		await vi.waitFor(() => expect(task["pendingAskMessageId"]).toBe(partial.messageId))
		task.handleWebviewAskResponse("yesButtonClicked")

		expect((await askPromise).response).toBe("yesButtonClicked")
		expect(partial.isAnswered).toBe(true)
		expect(partial.toolApproval).toBe("approved")
	})

	// `ask` adds a complete message on two paths: with a `partial` argument (the tool
	// streams a partial first) and without one. Neither may put the key on the record.
	it.each([
		["with", false],
		["without", undefined],
	])(
		"leaves a pending edit (%s a partial argument) unanswered and without an outcome key",
		async (_label, partial) => {
			const task = buildTask(buildProvider({ autoApprovalEnabled: false }))
			await attachQueue(task)

			const askPromise = task.ask("tool", EDIT_ASK, partial)
			await vi.waitFor(() => expect(task["clineMessages"]).toHaveLength(1))

			const message = task["clineMessages"][0]
			// No `toolApproval: undefined` key: a snapshot merge spreads the record over
			// the disk copy, and an explicit undefined there would erase a stored outcome.
			expect("toolApproval" in message).toBe(false)
			expect(message.isAnswered).toBeUndefined()

			task.handleWebviewAskResponse("noButtonClicked")
			expect((await askPromise).response).toBe("noButtonClicked")
			expect(message.toolApproval).toBe("rejected")
		},
	)
})

describe("Task.handleWebviewAskResponse stamps the approval on the pending tool ask only", () => {
	it("marks the pending tool ask answered and approved", async () => {
		const task = buildTask(buildProvider({}))
		const pending = toolAsk(1)
		await task["addToClineMessages"](pending)
		task["lastMessageTs"] = 1

		task.handleWebviewAskResponse("yesButtonClicked")

		expect(pending.isAnswered).toBe(true)
		expect(pending.toolApproval).toBe("approved")
		expect(task["updateClineMessage"]).toHaveBeenCalledWith(pending)
		expect(task["saveClineMessages"]).toHaveBeenCalledTimes(2)
	})

	it("does not mark a rejected edit when a later command ask is approved at the same timestamp", async () => {
		const task = buildTask(buildProvider({}))
		const rejected = { ...toolAsk(1), toolApproval: "rejected" as const }
		const command = commandAsk(1)
		await task["addToClineMessages"](rejected)
		await task["addToClineMessages"](command)
		task["lastMessageTs"] = 1

		task.handleWebviewAskResponse("yesButtonClicked")

		expect(rejected).toStrictEqual({ ...toolAsk(1), toolApproval: "rejected" })
		expect(command.isAnswered).toBeUndefined()
		expect(task["updateClineMessage"]).not.toHaveBeenCalled()
	})

	it("records the rejected outcome without marking the ask approved", async () => {
		const task = buildTask(buildProvider({}))
		const pending = toolAsk(1)
		await task["addToClineMessages"](pending)
		task["lastMessageTs"] = 1

		task.handleWebviewAskResponse("noButtonClicked")

		expect(pending.isAnswered).toBeUndefined()
		expect(pending.toolApproval).toBe("rejected")
		expect(task["updateClineMessage"]).toHaveBeenCalledWith(pending)
		expect(task["saveClineMessages"]).toHaveBeenCalledTimes(2)
	})
})

describe("Task.supersedePendingAsk", () => {
	it("clears the pending id so a later approval does not stamp the superseded ask", async () => {
		const task = buildTask(buildProvider({}))
		const superseded = toolAsk(1)
		await task["addToClineMessages"](superseded)
		task["lastMessageTs"] = 1

		task.supersedePendingAsk()

		expect(task["pendingAskMessageId"]).toBeUndefined()
		task.handleWebviewAskResponse("yesButtonClicked")
		expect(superseded.isAnswered).toBeUndefined()
		expect("toolApproval" in superseded).toBe(false)
		expect(task["updateClineMessage"]).not.toHaveBeenCalled()
	})
})

describe("Task.finalizePartialToolAsk", () => {
	it("stamps the closed partial ask answered with the finalized outcome", async () => {
		const task = buildTask(buildProvider({}))
		const partial = { ...toolAsk(1), partial: true }
		await task["addToClineMessages"](partial)

		await task.finalizePartialToolAsk()

		expect(partial.partial).toBe(false)
		// Resolved by the system, not approved: the panel must not list the edit.
		expect(partial.isAnswered).toBe(true)
		expect(partial.toolApproval).toBe("finalized")
		expect(task["updateClineMessage"]).toHaveBeenCalledWith(partial)
	})
})
