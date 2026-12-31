import { Task } from "../Task"
import type { ClineMessage } from "@roo-code/types"
import * as autoApprovalModule from "../../auto-approval"
import { setAbortLatch } from "../../../test-utils/run-state"

// Contract test for issue 2906: Task.ask must hand checkAutoApproval the
// asking task's own mode. Without it every new_task ask counts as
// cross-mode, so same-mode delegations stop auto-approving on the subtask
// setting alone. This test pins that wiring.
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

describe("Task.ask forwards the task's own mode to checkAutoApproval", () => {
	async function createTask() {
		const task = Object.create(Task.prototype, {
			taskId: { value: "task-current-mode", enumerable: true },
			instanceId: { value: "instance-current-mode", enumerable: true },
		}) as Task
		setAbortLatch(task, false)
		task.markInitialized()
		// Private ask-flow fields, set through bracket notation.
		const fields = task as unknown as Record<string, unknown>
		fields["clineMessages"] = []
		fields["askResponse"] = undefined
		fields["askResponseText"] = undefined
		fields["askResponseImages"] = undefined
		fields["lastMessageTs"] = undefined
		// The task runs in the restricted mode of the issue.
		fields["_taskMode"] = "ask"
		fields["taskModeReady"] = Promise.resolve()
		const { MessageQueueService } = await import("../../message-queue/MessageQueueService")
		fields["messageQueueService"] = new MessageQueueService()
		fields["addToClineMessages"] = vi.fn(async (message: ClineMessage) => {
			task.clineMessages.push(message)
		})
		fields["saveClineMessages"] = vi.fn(async () => {})
		fields["updateClineMessage"] = vi.fn(async () => {})
		fields["cancelAutoApprovalTimeout"] = vi.fn(() => {})
		fields["checkpointSave"] = vi.fn(async () => {})
		fields["emit"] = vi.fn()
		fields["providerRef"] = {
			deref: () => ({ getState: async () => ({ autoApprovalEnabled: true, alwaysAllowSubtasks: true }) }),
		}
		return task
	}

	it("passes currentMode for a tool ask", async () => {
		const task = await createTask()
		const spy = vi.mocked(autoApprovalModule.checkAutoApproval)

		const askPromise = task.ask("tool", JSON.stringify({ tool: "newTask", modeSlug: "code" }), false)
		await vi.waitFor(() => expect(spy).toHaveBeenCalled())
		expect(spy.mock.calls[0][0]).toMatchObject({ ask: "tool", currentMode: "ask" })

		task.approveAsk()
		await askPromise
	})

	it("accepts one reply for the live ask and rejects missing, duplicate, and older tokens", async () => {
		const task = await createTask()
		const first = task.ask("followup", "first", false)
		await vi.waitFor(() => expect(task.clineMessages.at(-1)?.askToken).toBeTruthy())
		const firstToken = task.clineMessages.at(-1)?.askToken
		expect(task.tryHandleWebviewAskResponse(undefined, "yesButtonClicked")).toBe(false)
		expect(task.tryHandleWebviewAskResponse(firstToken, "yesButtonClicked")).toBe(true)
		expect(task.tryHandleWebviewAskResponse(firstToken, "yesButtonClicked")).toBe(false)
		expect((await first).response).toBe("yesButtonClicked")

		const second = task.ask("followup", "second", false)
		await vi.waitFor(() => expect(task.clineMessages).toHaveLength(2))
		const secondToken = task.clineMessages.at(-1)?.askToken
		expect(secondToken).not.toBe(firstToken)
		expect(task.tryHandleWebviewAskResponse(firstToken, "yesButtonClicked")).toBe(false)
		expect(task.tryHandleWebviewAskResponse(secondToken, "noButtonClicked")).toBe(true)
		expect((await second).response).toBe("noButtonClicked")
	})

	it("rejects a reply after another message supersedes its ask", async () => {
		const task = await createTask()
		const pending = task.ask("followup", "first", false)
		const settled = pending.catch((error: unknown) => error)
		await vi.waitFor(() => expect(task.clineMessages.at(-1)?.askToken).toBeTruthy())
		const token = task.clineMessages.at(-1)?.askToken
		await task.say("text", "another message")
		expect(task.tryHandleWebviewAskResponse(token, "yesButtonClicked")).toBe(false)
		await expect(settled).resolves.toMatchObject({ message: expect.stringContaining("superseded") })
	})

	it("accepts a reply after a non-interactive status row", async () => {
		const task = await createTask()
		const pending = task.ask("followup", "first", false)
		await vi.waitFor(() => expect(task.clineMessages.at(-1)?.askToken).toBeTruthy())
		const token = task.clineMessages.at(-1)?.askToken
		await task.say("text", "status", undefined, undefined, undefined, undefined, { isNonInteractive: true })
		expect(task.tryHandleWebviewAskResponse(token, "yesButtonClicked")).toBe(true)
		expect((await pending).response).toBe("yesButtonClicked")
	})

	it("rejects a reply after explicit ask supersession without a new row", async () => {
		const task = await createTask()
		const pending = task.ask("followup", "first", false)
		const settled = pending.catch((error: unknown) => error)
		await vi.waitFor(() => expect(task.clineMessages.at(-1)?.askToken).toBeTruthy())
		const token = task.clineMessages.at(-1)?.askToken
		await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(task.clineMessages.at(-1)?.ts ?? 0))
		task.supersedePendingAsk()
		expect(task.tryHandleWebviewAskResponse(token, "yesButtonClicked")).toBe(false)
		await expect(settled).resolves.toMatchObject({ message: expect.stringContaining("superseded") })
	})
})
