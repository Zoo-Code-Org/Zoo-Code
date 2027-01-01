import { Task } from "../Task"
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
		task.markInitialized()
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

	it.each([true, false])("routes the handoff identity when it matches the completion ask (%s)", async (matches) => {
		const task = await createTask()
		const postAsk = vi.mocked(task["addToClineMessages"])
		postAsk.mockImplementation(async () => {
			task["askResponse"] = "yesButtonClicked"
		})

		const completion = await task.ask("completion_result", "Done")
		expect(completion.askTs).toBeTypeOf("number")
		const handoffCompletionAskTs = completion.askTs! + (matches ? 0 : 1)
		const approval = await task.ask("tool", JSON.stringify({ tool: "finishTask" }), undefined, undefined, false, {
			handoffCompletionAskTs,
		})

		expect(approval.askTs).toBeUndefined()
		expect(task.runState.ask).toEqual({ tag: "none" })
		expect(task.runState.lastCompletionAskTs).toBe(matches ? completion.askTs : undefined)
	})

	it.each(["standalone", "complete", "finalized partial"] as const)(
		"an older ask cannot settle a newer %s approval created in the same millisecond",
		async (kind) => {
			const task = await createTask()
			const clock = vi.spyOn(Date, "now").mockReturnValue(100)
			try {
				vi.mocked(task["addToClineMessages"]).mockImplementation(async (message) => {
					task.clineMessages.push(message)
				})
				const older = task.ask("followup", "Older ask")
				void older.catch(() => undefined)
				await vi.waitFor(() => expect(task.runState.ask).toMatchObject({ tag: "other", askTs: 1 }))

				if (kind === "finalized partial") {
					await expect(task.ask("tool", "Approval", true)).rejects.toThrow("new partial")
				}
				const partialTs = task.clineMessages.at(-1)?.ts
				const approval = task.ask("tool", "Approval", kind === "standalone" ? undefined : false)
				void approval.catch(() => undefined)
				await vi.waitFor(() => expect(task.runState.ask).toMatchObject({ tag: "approval" }))
				expect(task.runState.ask).toMatchObject({ tag: "approval", askTs: 2 })
				expect(task.clineMessages.map(({ ts }) => ts)).toEqual([100, 100])
				await expect(older).rejects.toThrow("superseded")
				expect(task.runState.ask).toMatchObject({ tag: "approval", askTs: 2 })
				if (kind === "finalized partial") {
					expect(task.clineMessages.at(-1)).toMatchObject({ ts: partialTs, partial: false })
				}
				task["askResponse"] = "yesButtonClicked"
				await expect(approval).resolves.toMatchObject({ response: "yesButtonClicked" })
				expect(task.runState.ask).toEqual({ tag: "none" })
			} finally {
				task.requestAbort(false)
				clock.mockRestore()
			}
		},
	)

	it("can supersede an ask without allocating a new transcript timestamp", async () => {
		const task = await createTask()
		const clock = vi.spyOn(Date, "now").mockReturnValue(100)
		try {
			const ask = task.ask("followup", "Pending")
			const result = expect(ask).rejects.toThrow("superseded")
			await vi.waitFor(() => expect(task.runState.ask).toMatchObject({ tag: "other", askTs: 1 }))
			task.supersedePendingAsk()
			await result
			expect(task.lastMessageTs).toBe(100)
			expect(task.runState.ask).toEqual({ tag: "none" })
		} finally {
			task.requestAbort(false)
			clock.mockRestore()
		}
	})

	it("tracks the pre-turn recovery ask after local completion", async () => {
		const task = await createTask()
		task.markStreamStarted()
		task.markStreamEnded()
		task.markAskStarted({ tag: "completion", askTs: 1 })
		task.markAskSettled(1)
		task.markCompletionAccepted(1)
		expect(task.runState.phase).toBe("completed")

		const recovery = task.ask("mistake_limit_reached", "What should the task do next?")
		await vi.waitFor(() => expect(task.runState.ask.tag).toBe("other"))
		expect(task.runState.phase).toBe("running")
		task["askResponse"] = "yesButtonClicked"
		await expect(recovery).resolves.toMatchObject({ response: "yesButtonClicked" })
		expect(task.runState.ask).toEqual({ tag: "none" })
	})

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

	it("preserves approve-with-feedback behavior for ordinary tool asks", async () => {
		const task = await createTask()
		task.messageQueueService.addMessage("Use this context")

		const result = await task.ask("tool", JSON.stringify({ tool: "otherTool" }), false)

		expect(result).toMatchObject({ response: "yesButtonClicked", text: "Use this context" })
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	it.each([
		"readFile",
		"listFiles",
		"listFilesTopLevel",
		"listFilesRecursive",
		"searchFiles",
		"codebaseSearch",
		"runSlashCommand",
	])("uses queued feedback to reject %s before the ask", async (tool) => {
		const task = await createTask()
		task.messageQueueService.addMessage("queued context")
		const result = await task.ask("tool", JSON.stringify({ tool, path: "private" }), false)
		expect(result).toMatchObject({ response: "messageResponse", text: "queued context" })
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	it.each([
		"readFile",
		"listFiles",
		"listFilesTopLevel",
		"listFilesRecursive",
		"searchFiles",
		"codebaseSearch",
		"runSlashCommand",
	])("uses queued feedback to reject %s during the ask", async (tool) => {
		const task = await createTask()
		const ask = task.ask("tool", JSON.stringify({ tool, path: "private" }), false)
		task.messageQueueService.addMessage("late context")
		expect(await ask).toMatchObject({ response: "messageResponse", text: "late context" })
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	it("uses queued feedback to reject an otherwise auto-approved read", async () => {
		const task = await createTask({
			getState: async () => ({ autoApprovalEnabled: true, alwaysAllowReadOnly: true }),
		})
		task.messageQueueService.addMessage("queued context")
		const result = await task.ask("tool", JSON.stringify({ tool: "readFile", path: "public.txt" }), false)
		expect(result).toMatchObject({ response: "messageResponse", text: "queued context" })
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	it("passes image-only queued feedback through a rejected read ask", async () => {
		const task = await createTask()
		const image = "data:image/png;base64,cGhvdG8="
		task.messageQueueService.addMessage("", [image])
		const result = await task.ask("tool", JSON.stringify({ tool: "readFile", path: "private" }), false)
		expect(result).toMatchObject({ response: "messageResponse", images: [image] })
		expect(task.messageQueueService.isEmpty()).toBe(true)
	})

	it("auto-approves a read when no queued feedback exists", async () => {
		const task = await createTask({
			getState: async () => ({ autoApprovalEnabled: true, alwaysAllowReadOnly: true }),
		})
		const result = await task.ask("tool", JSON.stringify({ tool: "readFile", path: "public.txt" }), false)
		expect(result).toMatchObject({ response: "yesButtonClicked", text: undefined })
	})

	it.each(["approve", "deny"])("honors explicit %s for a read without queued feedback", async (decision) => {
		const task = await createTask()
		const ask = task.ask("tool", JSON.stringify({ tool: "readFile", path: "private" }), false)
		setTimeout(() => (decision === "approve" ? task.approveAsk() : task.denyAsk()), 0)
		expect(await ask).toMatchObject({ response: decision === "approve" ? "yesButtonClicked" : "noButtonClicked" })
	})

	it.each([
		["tool", JSON.stringify({ tool: "newFileCreated", path: "later.txt" })],
		["command", "touch later.txt"],
		["use_mcp_server", "{}"],
	] as const)("does not let feedback from a read approve a later %s ask", async (type, text) => {
		const task = await createTask()
		task.messageQueueService.addMessage("stop, do not change anything")
		const read = await task.ask("tool", JSON.stringify({ tool: "readFile", path: "private" }), false)
		expect(read).toMatchObject({ response: "messageResponse", text: "stop, do not change anything" })
		expect(task.messageQueueService.isEmpty()).toBe(true)
		const laterAsk = task.ask(type, text, false)
		const premature = await Promise.race([
			laterAsk,
			new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 100)),
		])
		expect(premature).toBe("pending")
		task.denyAsk()
		expect(await laterAsk).toMatchObject({ response: "noButtonClicked", text: undefined })
	})

	it.each([
		["command", "npm test"],
		["use_mcp_server", "{}"],
		["tool", "not-json"],
	] as const)("preserves approve-with-feedback behavior for %s asks", async (type, text) => {
		const task = await createTask()
		task.messageQueueService.addMessage("Approval context")

		const result = await task.ask(type, text, false)

		expect(result).toMatchObject({ response: "yesButtonClicked", text: "Approval context" })
		expect(task.messageQueueService.isEmpty()).toBe(true)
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

	it("releases durable queued feedback when its ask is superseded", async () => {
		const task = await createTask()
		let finishAddingAsk!: () => void
		const addingAsk = new Promise<void>((resolve) => {
			finishAddingAsk = resolve
		})
		const access = getQueueTaskTestAccess(task)
		access.addToClineMessages = vi.fn(() => addingAsk)
		task.messageQueueService.addMessage("Still durable")
		const ask = task.ask("tool", JSON.stringify({ tool: "finishTask" }), false)
		await Promise.resolve()
		access.lastMessageTs = Date.now() + 1
		finishAddingAsk()

		await expect(ask).rejects.toThrow("superseded")
		expect(task.messageQueueService.messages).toHaveLength(1)
		expect(task.messageQueueService.claimNextMessage()?.text).toBe("Still durable")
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
		await Promise.resolve()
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
