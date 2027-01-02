import { newTaskTool } from "../../tools/NewTaskTool"
import { Task } from "../Task"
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
	async function createTask(alwaysAllowCrossModeSubtasks?: boolean) {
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
		const addToClineMessages = vi.fn<Task["addToClineMessages"]>(async () => {})
		fields["addToClineMessages"] = addToClineMessages
		fields["saveClineMessages"] = vi.fn(async () => {})
		fields["updateClineMessage"] = vi.fn(async () => {})
		fields["cancelAutoApprovalTimeout"] = vi.fn(() => {})
		fields["checkpointSave"] = vi.fn(async () => {})
		fields["emit"] = vi.fn()
		const delegateParentAndOpenChild = vi.fn(async () => ({ taskId: "child-task" }))
		fields["providerRef"] = {
			deref: () => ({
				getState: async () => ({
					autoApprovalEnabled: true,
					alwaysAllowSubtasks: true,
					alwaysAllowModeSwitch: true,
					alwaysAllowCrossModeSubtasks,
				}),
				delegateParentAndOpenChild,
			}),
		}
		return { task, addToClineMessages, delegateParentAndOpenChild }
	}

	it("passes currentMode for a tool ask", async () => {
		const { task } = await createTask()
		const spy = vi.mocked(autoApprovalModule.checkAutoApproval)

		const askPromise = task.ask("tool", JSON.stringify({ tool: "newTask", modeSlug: "code" }), false)
		await vi.waitFor(() => expect(spy).toHaveBeenCalled())
		expect(spy.mock.calls[0][0]).toMatchObject({ ask: "tool", currentMode: "ask" })

		task.approveAsk()
		await askPromise
	})

	it.each([undefined, false])("waits before opening a cross-mode child with override %s", async (override) => {
		const { task, addToClineMessages, delegateParentAndOpenChild } = await createTask(override)
		const handleError = vi.fn()

		const delegation = newTaskTool.execute({ mode: "code", message: "Implement the change" }, task, {
			askApproval: async (type, text) => (await task.ask(type, text, false)).response === "yesButtonClicked",
			handleError,
			pushToolResult: vi.fn(),
			toolCallId: "",
		})

		try {
			await vi.waitFor(() => expect(addToClineMessages).toHaveBeenCalled())
			expect(addToClineMessages).toHaveBeenCalledWith(
				expect.objectContaining({ type: "ask", ask: "tool", isAnswered: undefined }),
			)
			expect(delegateParentAndOpenChild).not.toHaveBeenCalled()
		} finally {
			task.approveAsk()
			await delegation
		}

		expect(handleError).not.toHaveBeenCalled()
		expect(delegateParentAndOpenChild).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ parentTaskId: task.taskId, mode: "code" }),
		)
	})
})
