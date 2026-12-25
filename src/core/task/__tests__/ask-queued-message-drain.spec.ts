import { Task } from "../Task"
import { RooCodeEventName } from "@roo-code/types"
import { setAbortLatch } from "../../../test-utils/run-state"

type QueueTaskTestAccess = {
	say: Task["say"]
	saveClineMessages: () => Promise<boolean>
	addToClineMessages: () => Promise<void>
	lastMessageTs?: number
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

const getQueueTaskTestAccess = (task: Task) => task as unknown as QueueTaskTestAccess

// Keep this test focused: if a queued message arrives while Task.ask() is blocked,
// it should be consumed and used to fulfill the ask.

describe("Task.ask queued message drain", () => {
	function createTask(provider?: { getState: () => Promise<Record<string, boolean>> }) {
		// Distinct task and instance ids, so an abort assertion can name this task instead of
		// accepting whatever the fixture left unset.
		const task = Object.create(Task.prototype, {
			taskId: { value: "task-ask-drain", enumerable: true },
			instanceId: { value: "instance-ask-drain", enumerable: true },
		}) as Task
		setAbortLatch(task, false)
		;(task as any).clineMessages = []
		;(task as any).askResponse = undefined
		;(task as any).askResponseText = undefined
		;(task as any).askResponseImages = undefined
		;(task as any).lastMessageTs = undefined
		return import("../../message-queue/MessageQueueService").then(({ MessageQueueService }) => {
			;(task as any).messageQueueService = new MessageQueueService()
			;(task as any).addToClineMessages = vi.fn(async () => {})
			;(task as any).saveClineMessages = vi.fn(async () => {})
			;(task as any).updateClineMessage = vi.fn(async () => {})
			;(task as any).cancelAutoApprovalTimeout = vi.fn(() => {})
			;(task as any).checkpointSave = vi.fn(async () => {})
			;(task as any).emit = vi.fn()
			;(task as any).providerRef = { deref: () => provider }
			return task
		})
	}

	it("consumes queued message while blocked on followup ask", async () => {
		const task = await createTask()

		const askPromise = task.ask("followup", "Q?", false)

		// Simulate webview queuing the user's selection text while the ask is pending.
		;(task as any).messageQueueService.addMessage("picked answer")

		const result = await askPromise
		expect(result.response).toBe("messageResponse")
		expect(result.text).toBe("picked answer")
	})

	it("forwards the queued message segments to the ask response", async () => {
		const task = await createTask()
		const segments = [{ text: "@/a", source: "user" as const }]

		const askPromise = task.ask("followup", "Q?", false)
		task.messageQueueService.addMessage("@/a", undefined, segments)

		const result = await askPromise
		expect(result.segments).toEqual(segments)
	})

	it("does not consume queued messages for command_output asks", async () => {
		const task = await createTask()

		const askPromise = task.ask("command_output", "command is still running...", false)
		;(task as any).messageQueueService.addMessage("1+1=?")

		setTimeout(() => {
			task.approveAsk()
		}, 0)

		const result = await askPromise

		expect(result.response).toBe("yesButtonClicked")
		expect(result.text).toBeUndefined()
		expect((task as any).messageQueueService.isEmpty()).toBe(false)
		expect((task as any).messageQueueService.messages[0]?.text).toBe("1+1=?")
	})

	it("does not consume a message already queued before a command_output ask", async () => {
		const task = await createTask()
		task.messageQueueService.addMessage("queued before output")

		const askPromise = task.ask("command_output", "command is still running...", false)
		setTimeout(() => task.approveAsk(), 0)
		const result = await askPromise

		expect(result).toMatchObject({ response: "yesButtonClicked", text: undefined })
		expect(task.messageQueueService.messages).toHaveLength(1)
		expect(task.messageQueueService.claimNextMessage()?.text).toBe("queued before output")
	})

	it.each(["api_req_failed", "auto_approval_max_req_reached"] as const)(
		"keeps queued feedback for the next request during %s",
		async (askType) => {
			const task = await createTask()
			task.messageQueueService.addMessage("retry feedback")

			const pending = task.ask(askType, "Request failed", false)
			const access = getQueueTaskTestAccess(task)
			await vi.waitFor(() => expect(access.lastMessageTs).toBeDefined())
			task.clineMessages.push({ ts: access.lastMessageTs!, type: "ask", ask: askType, text: "Request failed" })
			await new Promise<void>((resolve) => setTimeout(resolve, 2_100))
			expect(task.emit).toHaveBeenCalledWith(RooCodeEventName.TaskIdle, task.taskId)
			task.approveAsk()
			await pending

			expect(task.messageQueueService.messages.map((message) => message.text)).toEqual(["retry feedback"])
		},
	)

	it("keeps queued feedback during a partial edit cleanup ask", async () => {
		const task = await createTask()
		task.messageQueueService.addMessage("keep this feedback")

		const pending = task.ask(
			"tool",
			JSON.stringify({ tool: "appliedDiff" }),
			false,
			undefined,
			undefined,
			undefined,
			false,
		)
		setTimeout(() => task.approveAsk(), 0)
		await pending

		expect(task.messageQueueService.messages.map((message) => message.text)).toEqual(["keep this feedback"])
	})

	it("does not claim queued feedback for a partial ask", async () => {
		const task = await createTask()
		task.messageQueueService.addMessage("keep me")

		await expect(task.ask("tool", JSON.stringify({ tool: "readFile" }), true)).rejects.toThrow("new partial")

		expect(task.messageQueueService.claimNextMessage()?.text).toBe("keep me")
	})

	it.each(["finishTask", "newTask"])("queued feedback overrides auto-approval for %s", async (tool) => {
		const task = await createTask({
			getState: async () => ({ autoApprovalEnabled: true, alwaysAllowSubtasks: true }),
		})
		task.messageQueueService.addMessage("Please revise this first")

		const result = await task.ask("tool", JSON.stringify({ tool }), false)

		expect(result).toMatchObject({
			response: "messageResponse",
			text: "Please revise this first",
			images: undefined,
		})
		expect(result.queuedMessageId).toBe(task.messageQueueService.messages[0]?.id)
		expect(task.messageQueueService.isEmpty()).toBe(false)
		expect(task.messageQueueService.removeMessage(result.queuedMessageId!)).toBe(true)
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	it.each([
		["command", "npm test"],
		["use_mcp_server", JSON.stringify({ type: "use_mcp_tool", serverName: "test", toolName: "read" })],
		["tool", JSON.stringify({ tool: "readFile" })],
		["tool", "not-json"],
	] as const)("treats queued text as feedback for %s (%s)", async (type, text) => {
		for (const arrival of ["before", "during"]) {
			const task = await createTask()
			const queue = task.messageQueueService
			if (arrival === "before") {
				queue.addMessage("Please revise this first")
			}
			const ask = task.ask(type, text, false)
			if (arrival === "during") {
				await vi.waitFor(() => expect(getQueueTaskTestAccess(task).addToClineMessages).toHaveBeenCalled())
				queue.addMessage("Please revise this first")
			}

			expect(await ask).toMatchObject({ response: "messageResponse", text: "Please revise this first" })
			expect(queue.isEmpty()).toBe(true)
		}
	})

	it("leaves feedback queued when MCP policy approves an operation", async () => {
		const task = await createTask({ getState: async () => ({ autoApprovalEnabled: true, alwaysAllowMcp: true }) })
		task.messageQueueService.addMessage("For a later turn")

		const result = await task.ask("use_mcp_server", JSON.stringify({ type: "access_mcp_resource" }), false)

		expect(result).toMatchObject({ response: "yesButtonClicked", text: undefined })
		expect(task.messageQueueService.claimNextMessage()?.text).toBe("For a later turn")
	})

	it.each([
		{ tool: "readFile", allow: "alwaysAllowReadOnly" },
		{ tool: "newFileCreated", allow: "alwaysAllowWrite" },
	] as const)("leaves feedback queued when $tool is auto-approved", async ({ tool, allow }) => {
		const task = await createTask({ getState: async () => ({ autoApprovalEnabled: true, [allow]: true }) })
		task.messageQueueService.addMessage("For the next request")

		const result = await task.ask("tool", JSON.stringify({ tool, path: "a.txt" }), false)

		expect(result).toMatchObject({ response: "yesButtonClicked", text: undefined })
		expect(task.messageQueueService.claimNextMessage()?.text).toBe("For the next request")
	})

	it("does not auto-approve a protected command ask from a queued message", async () => {
		const task = await createTask({
			getState: async () => ({ autoApprovalEnabled: true, alwaysAllowExecute: true }),
		})
		task.messageQueueService.addMessage("run it anyway")

		const ask = task.ask("command", "rm -rf build", false, undefined, true)

		// The drain must not resolve the protected ask; only an explicit user
		// approval may.
		const premature = await Promise.race([
			ask,
			new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 250)),
		])
		expect(premature).toBe("pending")
		expect(task.messageQueueService.isEmpty()).toBe(false)

		task.approveAsk()
		const result = await ask
		expect(result).toMatchObject({ response: "yesButtonClicked", text: undefined })
		// claimNextMessage only returns unclaimed messages: the queued message must
		// still be present and unclaimed after the protected ask resolved.
		expect(task.messageQueueService.claimNextMessage()?.text).toBe("run it anyway")
	})

	it("does not auto-approve a protected command ask when a message is queued mid-wait", async () => {
		const task = await createTask({
			getState: async () => ({ autoApprovalEnabled: true, alwaysAllowExecute: true }),
		})

		const ask = task.ask("command", "rm -rf build", false, undefined, true)
		task.messageQueueService.addMessage("mid-wait message")

		const premature = await Promise.race([
			ask,
			new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 250)),
		])
		expect(premature).toBe("pending")
		expect(task.messageQueueService.isEmpty()).toBe(false)

		task.approveAsk()
		const result = await ask
		expect(result).toMatchObject({ response: "yesButtonClicked", text: undefined })
		// claimNextMessage only returns unclaimed messages: the queued message must
		// still be present and unclaimed after the protected ask resolved.
		expect(task.messageQueueService.claimNextMessage()?.text).toBe("mid-wait message")
	})

	// The drain guards key on the isProtected flag, so they also cover protected
	// write-tool asks (WriteToFileTool/EditTool/ApplyDiff/ApplyPatch mark blocked
	// writes protected via presentAssistantMessage). These mirror the command pair
	// above: alwaysAllowWrite covers the write, but without alwaysAllowWriteProtected
	// the protection keeps the ask pending, and a queued message must not stand in
	// for the explicit approval.
	it("does not auto-approve a protected write-tool ask from a queued message", async () => {
		const task = await createTask({
			getState: async () => ({ autoApprovalEnabled: true, alwaysAllowWrite: true }),
		})
		task.messageQueueService.addMessage("write it anyway")

		const ask = task.ask(
			"tool",
			JSON.stringify({ tool: "newFileCreated", path: "AGENTS.md" }),
			false,
			undefined,
			true,
		)

		// The drain must not resolve the protected ask; only an explicit user
		// approval may.
		const premature = await Promise.race([
			ask,
			new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 250)),
		])
		expect(premature).toBe("pending")
		expect(task.messageQueueService.isEmpty()).toBe(false)

		task.approveAsk()
		const result = await ask
		expect(result).toMatchObject({ response: "yesButtonClicked", text: undefined })
		// claimNextMessage only returns unclaimed messages: the queued message must
		// still be present and unclaimed after the protected ask resolved.
		expect(task.messageQueueService.claimNextMessage()?.text).toBe("write it anyway")
	})

	it("does not auto-approve a protected write-tool ask when a message is queued mid-wait", async () => {
		const task = await createTask({
			getState: async () => ({ autoApprovalEnabled: true, alwaysAllowWrite: true }),
		})

		const ask = task.ask(
			"tool",
			JSON.stringify({ tool: "newFileCreated", path: "AGENTS.md" }),
			false,
			undefined,
			true,
		)
		task.messageQueueService.addMessage("mid-wait message")

		const premature = await Promise.race([
			ask,
			new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 250)),
		])
		expect(premature).toBe("pending")
		expect(task.messageQueueService.isEmpty()).toBe(false)

		task.approveAsk()
		const result = await ask
		expect(result).toMatchObject({ response: "yesButtonClicked", text: undefined })
		// claimNextMessage only returns unclaimed messages: the queued message must
		// still be present and unclaimed after the protected ask resolved.
		expect(task.messageQueueService.claimNextMessage()?.text).toBe("mid-wait message")
	})

	it("claims lifecycle feedback that arrives while an ask is waiting", async () => {
		const task = await createTask()
		const ask = task.ask("tool", JSON.stringify({ tool: "finishTask" }), false)
		task.messageQueueService.addMessage("Late feedback")

		const result = await ask

		expect(result).toMatchObject({ response: "messageResponse", text: "Late feedback" })
		expect(result.queuedMessageId).toBe(task.messageQueueService.messages[0]?.id)
		expect(task.messageQueueService.claimNextMessage()).toBeUndefined()
	})

	it("uses queued feedback instead of accepting a completion result", async () => {
		const task = await createTask()
		task.messageQueueService.addMessage("One more change")

		const result = await task.ask("completion_result", "Done", false)

		expect(result).toMatchObject({ response: "messageResponse", text: "One more change" })
		expect(task.messageQueueService.isEmpty()).toBe(false)
		task.messageQueueService.removeMessage(result.queuedMessageId!)
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	it("retains lifecycle feedback until its history write succeeds", async () => {
		vi.useFakeTimers()
		try {
			const task = await createTask()
			task.messageQueueService.addMessage("Keep this message")
			const result = await task.ask("tool", JSON.stringify({ tool: "finishTask" }), false)
			const saveClineMessages = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
			const taskAccess = getQueueTaskTestAccess(task)
			taskAccess.say = vi.fn().mockResolvedValue(undefined)
			taskAccess.saveClineMessages = saveClineMessages

			const persistence = task.persistQueuedFeedbackAndAcknowledge(
				result.queuedMessageId!,
				result.text,
				result.images,
			)
			await vi.advanceTimersByTimeAsync(0)
			expect(task.messageQueueService.isEmpty()).toBe(false)
			expect(task.messageQueueService.claimNextMessage()).toBeUndefined()

			await vi.advanceTimersByTimeAsync(250)
			expect(await persistence).toBe(true)
			expect(task.messageQueueService.isEmpty()).toBe(true)
		} finally {
			vi.useRealTimers()
		}
	})

	it("retries a failed feedback write without duplicating the history row", async () => {
		vi.useFakeTimers()
		try {
			const task = await createTask()
			task.messageQueueService.addMessage("Retry feedback")
			const result = await task.ask("tool", JSON.stringify({ tool: "finishTask" }), false)
			const saveClineMessages = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
			const say = vi.fn().mockResolvedValue(undefined)
			const taskAccess = getQueueTaskTestAccess(task)
			taskAccess.say = say
			taskAccess.saveClineMessages = saveClineMessages

			const persistence = task.persistQueuedFeedbackAndAcknowledge(
				result.queuedMessageId!,
				result.text,
				result.images,
			)
			await vi.advanceTimersByTimeAsync(250)
			await persistence

			expect(say).toHaveBeenCalledTimes(1)
			expect(saveClineMessages).toHaveBeenCalledTimes(2)
			expect(task.messageQueueService.isEmpty()).toBe(true)
		} finally {
			vi.useRealTimers()
		}
	})

	it.each(["finishTask", "readFile"] as const)(
		"releases queued feedback when a %s ask is superseded",
		async (tool) => {
			const task = await createTask()
			let finishAddingAsk!: () => void
			const addingAsk = new Promise<void>((resolve) => {
				finishAddingAsk = resolve
			})
			const access = getQueueTaskTestAccess(task)
			access.addToClineMessages = vi.fn(() => addingAsk)
			task.messageQueueService.addMessage("Still durable")
			const ask = task.ask("tool", JSON.stringify({ tool }), false)
			await vi.waitFor(() => expect(access.addToClineMessages).toHaveBeenCalled())
			access.lastMessageTs = Date.now() + 1
			finishAddingAsk()

			await expect(ask).rejects.toThrow("superseded")
			expect(task.messageQueueService.messages).toHaveLength(1)
			expect(task.messageQueueService.claimNextMessage()?.text).toBe("Still durable")
		},
	)

	it("keeps queued feedback when the user answers a non-durable ask first", async () => {
		const task = await createTask()
		let finishAddingAsk!: () => void
		const addingAsk = new Promise<void>((resolve) => {
			finishAddingAsk = resolve
		})
		const access = getQueueTaskTestAccess(task)
		access.addToClineMessages = vi.fn(() => addingAsk)
		task.messageQueueService.addMessage("For the next turn")
		const ask = task.ask("tool", JSON.stringify({ tool: "readFile" }), false)
		await vi.waitFor(() => expect(access.addToClineMessages).toHaveBeenCalled())
		task.approveAsk()
		finishAddingAsk()

		await expect(ask).resolves.toMatchObject({ response: "yesButtonClicked", text: undefined })
		expect(task.messageQueueService.claimNextMessage()?.text).toBe("For the next turn")
	})

	it.each(["abort", "supersede"] as const)("releases a durable answer after %s", async (event) => {
		const task = await createTask()
		const access = getQueueTaskTestAccess(task)
		task.messageQueueService.addMessage("Persist me later")
		const answer = task["handleQueuedAskResponse"].bind(task)
		task["handleQueuedAskResponse"] = (message, resolution) => {
			const id = answer(message, resolution)
			if (event === "abort") setAbortLatch(task, true)
			else access.lastMessageTs = Date.now() + 1
			return id
		}

		const ask = task.ask("tool", JSON.stringify({ tool: "finishTask" }), false)
		await expect(ask).rejects.toThrow(event === "abort" ? "aborted" : "superseded")
		expect(task.messageQueueService.messages).toHaveLength(1)
		expect(task.messageQueueService.claimNextMessage()?.text).toBe("Persist me later")
	})

	it("releases durable queued feedback when its ask is aborted", async () => {
		const task = await createTask()
		let finishAddingAsk!: () => void
		const addingAsk = new Promise<void>((resolve) => {
			finishAddingAsk = resolve
		})
		const access = getQueueTaskTestAccess(task)
		access.addToClineMessages = vi.fn(() => addingAsk)
		task.messageQueueService.addMessage("Persist me later")
		const ask = task.ask("completion_result", "Done", false)
		await vi.waitFor(() => expect(access.addToClineMessages).toHaveBeenCalled())
		setAbortLatch(task, true)
		finishAddingAsk()

		// The abort must name this task and this instance: a regex that accepts any id would also
		// pass for another task's abort or a different prefix.
		await expect(ask).rejects.toMatchObject({
			message: `[ZooCode#ask] task ${task.taskId}.${task.instanceId} aborted`,
		})
		await expect(ask).rejects.toMatchObject({
			message: "[ZooCode#ask] task task-ask-drain.instance-ask-drain aborted",
		})
		expect(task.messageQueueService.messages).toHaveLength(1)
		expect(task.messageQueueService.claimNextMessage()?.text).toBe("Persist me later")
	})

	it("bounds durable feedback retries and releases the claim after persistent failure", async () => {
		vi.useFakeTimers()
		try {
			const task = await createTask()
			task.messageQueueService.addMessage("Do not spin")
			const result = await task.ask("completion_result", "Done", false)
			const access = getQueueTaskTestAccess(task)
			access.say = vi.fn().mockResolvedValue(undefined)
			access.saveClineMessages = vi.fn().mockResolvedValue(false)

			const persistence = task.persistQueuedFeedbackAndAcknowledge(
				result.queuedMessageId!,
				result.text,
				result.images,
			)
			await vi.runAllTimersAsync()

			await expect(persistence).resolves.toBe(false)
			expect(access.saveClineMessages).toHaveBeenCalledTimes(4)
			expect(task.messageQueueService.messages).toHaveLength(1)
			expect(task.messageQueueService.claimNextMessage()?.text).toBe("Do not spin")
		} finally {
			vi.useRealTimers()
		}
	})

	it("releases durable queued feedback when the task aborts during retry backoff", async () => {
		vi.useFakeTimers()
		try {
			const task = await createTask()
			task.messageQueueService.addMessage("Retry after abort")
			const result = await task.ask("completion_result", "Done", false)
			const access = getQueueTaskTestAccess(task)
			access.say = vi.fn().mockResolvedValue(undefined)
			access.saveClineMessages = vi.fn().mockResolvedValue(false)

			const persistence = task.persistQueuedFeedbackAndAcknowledge(
				result.queuedMessageId!,
				result.text,
				result.images,
			)
			await vi.advanceTimersByTimeAsync(0)
			expect(access.saveClineMessages).toHaveBeenCalledTimes(1)

			setAbortLatch(task, true)
			await vi.advanceTimersByTimeAsync(250)

			await expect(persistence).resolves.toBe(false)
			expect(access.saveClineMessages).toHaveBeenCalledTimes(1)
			expect(task.messageQueueService.messages).toHaveLength(1)
			expect(task.messageQueueService.claimNextMessage()?.text).toBe("Retry after abort")
		} finally {
			vi.useRealTimers()
		}
	})
})
