import { Task } from "../Task"
import { setAbortLatch } from "../../../test-utils/run-state"

// When the backend auto-resolves an interactive ask, isAnswered:true is stamped
// on the ClineMessage before it is added so the webview state snapshot already
// carries the resolved flag. This eliminates the race between showing approval
// buttons and the former separate clearApprovalButtons message.

type ProviderStub = {
	getState: () => Promise<any>
	postMessageToWebview: ReturnType<typeof vi.fn>
}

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

function buildTask(provider: ProviderStub | undefined) {
	const task = Object.create(Task.prototype) as Task
	setAbortLatch(task, false)
	task.markInitialized()
	;(task as any).clineMessages = []
	;(task as any).askResponse = undefined
	;(task as any).askResponseText = undefined
	;(task as any).askResponseImages = undefined
	;(task as any).lastMessageTs = undefined
	;(task as any).addToClineMessages = vi.fn(async () => {})
	;(task as any).saveClineMessages = vi.fn(async () => {})
	;(task as any).updateClineMessage = vi.fn(async () => {})
	;(task as any).cancelAutoApprovalTimeout = vi.fn(() => {})
	;(task as any).checkpointSave = vi.fn(async () => {})
	;(task as any).emit = vi.fn()
	;(task as any).providerRef = { deref: () => provider }

	return task
}

async function attachQueue(task: Task) {
	const { MessageQueueService } = await import("../../message-queue/MessageQueueService")
	;(task as any).messageQueueService = new MessageQueueService()
}

describe.each(["command", "tool"] as const)("Manual %s approval", (ask) => {
	it.each(["Run", "approveAsk"])("updates and saves the ask immediately after %s", (source) => {
		const task = buildTask(undefined)
		task.clineMessages.push({ type: "ask", ask, ts: 1, text: "sleep 30" })

		if (source === "Run") {
			task.handleWebviewAskResponse("yesButtonClicked")
		} else {
			task.approveAsk()
		}

		expect(task.clineMessages[0].isAnswered).toBe(true)
		expect(task["updateClineMessage"]).toHaveBeenCalledWith(task.clineMessages[0])
		expect(task["saveClineMessages"]).toHaveBeenCalledOnce()
	})
})

describe("Manual command approval", () => {
	it("does not approve an earlier command when the user approves a retry", () => {
		const task = buildTask(undefined)
		task.clineMessages.push(
			{ type: "ask", ask: "command", ts: 1, text: "sleep 30" },
			{ type: "ask", ask: "api_req_failed", ts: 2 },
		)

		task.approveAsk()

		expect(task.clineMessages[0].isAnswered).toBeUndefined()
		expect(task["updateClineMessage"]).not.toHaveBeenCalled()
	})
})

describe("Task.ask auto-approval stamping", () => {
	it("stamps isAnswered:true on the message when a command ask is auto-approved", async () => {
		const postMessageToWebview = vi.fn().mockResolvedValue(undefined)
		const provider: ProviderStub = {
			postMessageToWebview,
			getState: async () => ({
				autoApprovalEnabled: true,
				alwaysAllowExecute: true,
				allowedCommands: ["echo"],
				deniedCommands: [],
			}),
		}

		const task = buildTask(provider)
		await attachQueue(task)

		const result = await task.ask("command", "echo hi", false)

		expect(result.response).toBe("yesButtonClicked")
		// The message must carry isAnswered:true so the webview never shows buttons.
		const addCall = (task as any).addToClineMessages.mock.calls[0][0]
		expect(addCall.isAnswered).toBe(true)
		// clearApprovalButtons is no longer sent as a separate message.
		expect(postMessageToWebview).not.toHaveBeenCalledWith({ type: "clearApprovalButtons" })
	})

	it("stamps isAnswered:true on the message when a command ask is auto-denied", async () => {
		const postMessageToWebview = vi.fn().mockResolvedValue(undefined)
		const provider: ProviderStub = {
			postMessageToWebview,
			getState: async () => ({
				autoApprovalEnabled: true,
				alwaysAllowExecute: true,
				allowedCommands: [],
				deniedCommands: ["echo"],
			}),
		}

		const task = buildTask(provider)
		await attachQueue(task)

		const result = await task.ask("command", "echo hi", false)

		expect(result.response).toBe("noButtonClicked")
		const addCall = (task as any).addToClineMessages.mock.calls[0][0]
		expect(addCall.isAnswered).toBe(true)
		expect(postMessageToWebview).not.toHaveBeenCalledWith({ type: "clearApprovalButtons" })
	})

	it("does not stamp isAnswered when the ask requires a manual decision", async () => {
		const postMessageToWebview = vi.fn().mockResolvedValue(undefined)
		const provider: ProviderStub = {
			postMessageToWebview,
			getState: async () => ({
				autoApprovalEnabled: false,
				alwaysAllowExecute: false,
				allowedCommands: [],
				deniedCommands: [],
			}),
		}

		const task = buildTask(provider)
		await attachQueue(task)

		const askPromise = task.ask("command", "echo hi", false)

		// Simulate the user clicking Run after the buttons are shown.
		setTimeout(() => {
			task.approveAsk()
		}, 0)

		await askPromise

		const addCall = (task as any).addToClineMessages.mock.calls[0][0]
		expect(addCall.isAnswered).toBeFalsy()
		expect(postMessageToWebview).not.toHaveBeenCalledWith({ type: "clearApprovalButtons" })
	})

	it("does not stamp isAnswered for the followup timeout branch", async () => {
		const postMessageToWebview = vi.fn().mockResolvedValue(undefined)
		const provider: ProviderStub = {
			postMessageToWebview,
			getState: async () => ({
				autoApprovalEnabled: true,
				alwaysAllowFollowupQuestions: true,
				followupAutoApproveTimeoutMs: 60_000,
			}),
		}

		const task = buildTask(provider)
		await attachQueue(task)

		const suggestions = JSON.stringify({ suggest: [{ answer: "yes" }] })
		const askPromise = task.ask("followup", suggestions, false)

		// Resolve the ask before the long timeout fires so the test completes.
		setTimeout(() => {
			task.approveAsk()
		}, 0)

		await askPromise

		const addCall = (task as any).addToClineMessages.mock.calls[0][0]
		expect(addCall.isAnswered).toBeFalsy()
		expect(postMessageToWebview).not.toHaveBeenCalledWith({ type: "clearApprovalButtons" })
	})
})
