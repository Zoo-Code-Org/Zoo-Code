import type { ClineMessage } from "@roo-code/types"

import { checkAutoApproval } from "../../auto-approval"
import { MessageQueueService } from "../../message-queue/MessageQueueService"
import { Task } from "../Task"
import { setAbortLatch } from "../../../test-utils/run-state"

// Narrow test: this file exercises one `Task.ask` behavior through an
// `Object.create(Task.prototype)` double, so the heavy dependency subtrees
// that only the full constructor path touches are stubbed out to cut their
// import cost. Factories keep the real modules from executing.
vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn(() => ({
		getModel: () => ({ info: {}, id: "test-model" }),
	})),
}))
vi.mock("../../../api/providers/zoo-gateway", () => ({
	isZooPassSubscriptionError: vi.fn(() => false),
	ZOO_GATEWAY_SERVICE: {},
	toGatewayStreamError: vi.fn((raw: unknown) => new Error(String(raw))),
	classifyGatewayApiError: vi.fn(),
	ZooGatewayHandler: vi.fn(),
}))
vi.mock("../../prompts/system", () => ({
	getPromptComponent: vi.fn(),
	SYSTEM_PROMPT: vi.fn(async () => ""),
}))
vi.mock("../../../services/code-index/code-index-manager-registry", () => ({
	CodeIndexManagerRegistry: {
		getOrCreate: vi.fn(),
	},
}))
vi.mock("../../../integrations/terminal/TerminalRegistry", () => ({
	TerminalRegistry: {
		releaseTerminalsForTask: vi.fn(),
	},
}))
vi.mock("../../../integrations/misc/extract-text", () => ({
	getSupportedBinaryFormats: vi.fn(() => [] as string[]),
	extractTextFromFileWithMetadata: vi.fn(),
	extractTextFromFile: vi.fn(),
	extractTextFromBuffer: vi.fn(),
	addLineNumbers: vi.fn(),
	everyLineHasLineNumbers: vi.fn(),
	stripLineNumbers: vi.fn(),
	truncateOutput: vi.fn(),
	applyRunLengthEncoding: vi.fn(),
	processCarriageReturns: vi.fn(),
	processBackspaces: vi.fn(),
}))
vi.mock("../../../services/mcp/McpServerManager", () => ({
	McpServerManager: {
		getInstance: vi.fn(async () => undefined),
	},
}))
vi.mock("../../mentions/processUserContentMentions", () => ({
	wrapUserMessage: vi.fn((segments: unknown) => segments),
	expandUserMentions: vi.fn(async () => undefined),
}))

vi.mock("../../auto-approval", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../auto-approval")>()
	return { ...actual, checkAutoApproval: vi.fn(actual.checkAutoApproval) }
})

function buildTask(getState: () => Promise<Record<string, unknown>>) {
	const task = Object.create(Task.prototype) as Task
	setAbortLatch(task, false)
	task.markInitialized()
	task["clineMessages"] = []
	task["lastMessageTs"] = undefined
	task["addToClineMessages"] = vi.fn(async () => {})
	task["saveClineMessages"] = vi.fn(async () => true)
	task["updateClineMessage"] = vi.fn(async () => {})
	// Double assertion: `providerRef` is a `WeakRef<ClineProvider>`; `Task.ask` only calls `deref()` and `getState()`.
	task["providerRef"] = { deref: () => ({ getState }) } as unknown as Task["providerRef"]
	Object.defineProperty(task, "messageQueueService", { value: new MessageQueueService() })
	return task
}

function deferred() {
	let release!: () => void
	const promise = new Promise<void>((resolve) => {
		release = resolve
	})
	return { promise, release }
}

describe("Task.ask shadow writes", () => {
	it("settles the blocking ask when posting its row fails", async () => {
		const task = buildTask(async () => ({}))
		vi.mocked(task["addToClineMessages"]).mockImplementationOnce(async () => {
			expect(task.runState.ask).toEqual({ tag: "other", askTs: 1 })
			throw new Error("could not post ask")
		})

		await expect(task.ask("followup", "Question", false)).rejects.toThrow("could not post ask")
		expect(task.runState.ask).toEqual({ tag: "none" })
	})

	it("does not apply an older approval timeout to the current ask", async () => {
		vi.useFakeTimers()
		const task = buildTask(async () => ({}))
		const approveOlder = vi.fn(() => ({ askResponse: "yesButtonClicked" as const }))
		try {
			vi.mocked(checkAutoApproval)
				.mockResolvedValueOnce({ decision: "timeout", timeout: 10, fn: approveOlder })
				.mockResolvedValueOnce({ decision: "ask" })
			const older = task.ask("tool", "Older approval")
			void older.catch(() => undefined)
			await vi.advanceTimersByTimeAsync(0)
			expect(task.runState.ask).toEqual({ tag: "approval", askTs: 1 })

			const newer = task.ask("tool", "Newer approval")
			void newer.catch(() => undefined)
			await vi.advanceTimersByTimeAsync(0)
			expect(task.runState.ask).toEqual({ tag: "approval", askTs: 2 })
			await vi.advanceTimersByTimeAsync(10)

			expect(approveOlder).not.toHaveBeenCalled()
			expect(task["askResponse"]).toBeUndefined()
			expect(task.runState.ask).toEqual({ tag: "approval", askTs: 2 })
			await vi.advanceTimersByTimeAsync(100)
			await expect(older).rejects.toThrow("superseded")
			expect(task.runState.ask).toEqual({ tag: "approval", askTs: 2 })

			task.handleWebviewAskResponse("noButtonClicked")
			await vi.advanceTimersByTimeAsync(100)
			await expect(newer).resolves.toMatchObject({ response: "noButtonClicked" })
			expect(task.runState.ask).toEqual({ tag: "none" })
		} finally {
			task.requestAbort(false)
			await vi.advanceTimersByTimeAsync(100)
			vi.useRealTimers()
		}
	})

	it("keeps partial asks out of the kernel", async () => {
		const task = buildTask(async () => ({}))
		const start = vi.spyOn(task, "markAskStarted")

		await expect(task.ask("followup", "Partial", true)).rejects.toThrow("new partial")

		expect(start).not.toHaveBeenCalled()
		expect(task.runState.ask).toEqual({ tag: "none" })
	})
})

describe("Task.ask abort during the auto-approval await", () => {
	it.each([
		["complete", false],
		["undefined", undefined],
		["partial", true],
	] as const)("does not add an ask row when aborted mid-await (partial=%s)", async (_label, partial) => {
		const gate = deferred()
		const task = buildTask(async () => {
			await gate.promise
			return { autoApprovalEnabled: true, alwaysAllowReadOnly: true }
		})

		const askPromise = task.ask("tool", JSON.stringify({ tool: "readFile" }), partial)
		setAbortLatch(task, true)
		gate.release()

		await expect(askPromise).rejects.toMatchObject({
			name: "Error",
			message: `[RooCode#ask] task ${task.taskId}.${task.instanceId} aborted`,
		})
		expect(task["addToClineMessages"]).not.toHaveBeenCalled()
		expect(task["lastMessageTs"]).toBeUndefined()
	})

	it("does not add an ask row when aborted while checkAutoApproval is pending", async () => {
		const gate = deferred()
		vi.mocked(checkAutoApproval).mockImplementationOnce(async () => {
			await gate.promise
			return { decision: "ask" }
		})
		const task = buildTask(async () => ({}))

		const askPromise = task.ask("tool", JSON.stringify({ tool: "readFile" }), false)
		await vi.waitFor(() => expect(checkAutoApproval).toHaveBeenCalled())
		setAbortLatch(task, true)
		gate.release()

		await expect(askPromise).rejects.toMatchObject({
			name: "Error",
			message: `[RooCode#ask] task ${task.taskId}.${task.instanceId} aborted`,
		})
		expect(task["addToClineMessages"]).not.toHaveBeenCalled()
		expect(task["lastMessageTs"]).toBeUndefined()
	})

	it.each([
		["partial update", true],
		["partial completion", false],
	] as const)("leaves an existing partial row untouched on %s when aborted mid-await", async (_label, partial) => {
		const gate = deferred()
		const task = buildTask(async () => {
			await gate.promise
			return {}
		})
		const original: ClineMessage = { ts: 1, type: "ask", ask: "followup", text: "old", partial: true }
		task["clineMessages"] = [{ ...original }]

		const askPromise = task.ask("followup", "new", partial)
		setAbortLatch(task, true)
		gate.release()

		await expect(askPromise).rejects.toMatchObject({
			name: "Error",
			message: `[RooCode#ask] task ${task.taskId}.${task.instanceId} aborted`,
		})
		expect(task["clineMessages"]).toEqual([original])
		expect(task["saveClineMessages"]).not.toHaveBeenCalled()
		expect(task["updateClineMessage"]).not.toHaveBeenCalled()
		expect(task["lastMessageTs"]).toBeUndefined()
	})

	it("releases the claimed queued message when aborted mid-await", async () => {
		const gate = deferred()
		const task = buildTask(async () => {
			await gate.promise
			return {}
		})
		task.messageQueueService.addMessage("queued feedback")

		const askPromise = task.ask("followup", "Q?", false)
		setAbortLatch(task, true)
		gate.release()

		await expect(askPromise).rejects.toMatchObject({
			name: "Error",
			message: `[RooCode#ask] task ${task.taskId}.${task.instanceId} aborted`,
		})
		expect(task["addToClineMessages"]).not.toHaveBeenCalled()
		expect(task.messageQueueService.claimNextMessage()?.text).toBe("queued feedback")
	})
})
