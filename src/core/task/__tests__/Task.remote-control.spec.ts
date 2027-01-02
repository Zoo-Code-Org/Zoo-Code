import { executeRemoteCommand, remoteSegments, type ZooRemoteCommand } from "@roo-code/core"

import { providerIdentifiers, RooCodeEventName, type ClineMessage } from "@roo-code/types"

import { Task } from "../Task"
import type { ClineProvider } from "../../webview/ClineProvider"
import { webviewMessageHandler } from "../../webview/webviewMessageHandler"
import { setAbortLatch } from "../../../test-utils/run-state"
import { joinSegments, userSegments } from "../../../shared/mentionSegments"
import { toRemoteHostTask } from "../../../services/zoo-remote-control/remoteHostTask"

/** Private fields the tests set on a task built without its constructor. */
function fields(task: Task) {
	return task as unknown as Record<string, unknown>
}

function buildTask() {
	const task = Object.create(Task.prototype) as Task
	setAbortLatch(task, false)
	const clineMessages: unknown[] = []
	const provider = {
		postMessageToWebview: vi.fn().mockResolvedValue(undefined),
		getState: async () => ({ autoApprovalEnabled: false, allowedCommands: [], deniedCommands: [] }),
	}
	Object.assign(fields(task), {
		taskId: "task-1",
		clineMessages,
		apiConfiguration: { apiProvider: providerIdentifiers.zooGateway },
		runRejections: [],
		askResponse: undefined,
		askResponseText: undefined,
		askResponseImages: undefined,
		lastMessageTs: undefined,
		addToClineMessages: vi.fn(async (message: unknown) => {
			clineMessages.push(message)
		}),
		saveClineMessages: vi.fn(async () => {}),
		updateClineMessage: vi.fn(async () => {}),
		cancelAutoApprovalTimeout: vi.fn(() => {}),
		checkpointSave: vi.fn(async () => {}),
		emit: vi.fn(),
		providerRef: { deref: () => provider },
	})
	task.markInitialized()
	return task
}

async function attachQueue(task: Task) {
	const { MessageQueueService } = await import("../../message-queue/MessageQueueService")
	fields(task).messageQueueService = new MessageQueueService()
}

async function runRemote(task: Task, command: ZooRemoteCommand) {
	const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
	await executeRemoteCommand({
		handledCommands: new Map(),
		command,
		epoch: 1,
		client: { ackCommand },
		host: {
			isLifecycleCurrent: () => true,
			isEligible: () => true,
			isTaskConsented: (taskId) => taskId === task.taskId,
			handleModeSwitch: vi.fn(),
			switchModel: vi.fn(),
			getCurrentTask: () => toRemoteHostTask(task),
			cancelCurrentTask: vi.fn(),
			resumeTask: vi.fn(),
			startNewTask: vi.fn(),
			endRemoteSession: vi.fn(),
		},
	})
	return ackCommand.mock.calls.map(([ack]) => ack)
}

describe("images sent with an answer", () => {
	const [png, bmp] = ["data:image/png;base64,iVBORw0KGgo=", "data:image/bmp;base64,Qk0="]

	it.each([
		{ ask: "tool", response: "yesButtonClicked", images: [bmp, png], expected: [png] },
		{ ask: "tool", response: "noButtonClicked", images: [bmp], expected: [] },
		{ ask: "followup", response: "messageResponse", images: [png, bmp], expected: [png] },
		{ ask: "use_mcp_server", response: "yesButtonClicked", images: undefined, expected: undefined },
	] as const)(
		"reach the $ask as $expected after $response with $images",
		async ({ ask, response, images, expected }) => {
			const task = buildTask()
			await attachQueue(task)
			const answer = task.ask(ask, "{}", false)
			await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
			task.handleWebviewAskResponse(response, undefined, images && [...images])
			await expect(answer).resolves.toMatchObject({ response, images: expected })
		},
	)
})

describe("Task.hasPendingAsk", () => {
	it.each([
		["no ask has been shown", [], undefined, undefined, false, false],
		["a blocking ask waits", [{ ts: 5, type: "ask", ask: "command" }], 5, undefined, false, true],
		[
			"the ask is still streaming",
			[{ ts: 5, type: "ask", ask: "command", partial: true }],
			5,
			undefined,
			false,
			false,
		],
		[
			"the last message is a say at the ask's millisecond",
			[{ ts: 5, type: "say", say: "text" }],
			5,
			undefined,
			false,
			false,
		],
		["the ask has been answered", [{ ts: 5, type: "ask", ask: "command" }], 5, "yesButtonClicked", false, false],
		["the task was aborted", [{ ts: 5, type: "ask", ask: "command" }], 5, undefined, true, false],
	])(
		"matches whether an ask is waiting when %s",
		async (_name, messages, lastMessageTs, askResponse, aborted, expected) => {
			const task = buildTask()
			await attachQueue(task)
			fields(task).clineMessages = messages
			fields(task).lastMessageTs = lastMessageTs
			fields(task).askResponse = askResponse
			fields(task).activeBlockingAskId = 1
			setAbortLatch(task, aborted)

			expect(task.hasPendingAsk()).toBe(expected)
			expect(toRemoteHostTask(task)!.pendingAskTs()).toBe(expected ? lastMessageTs : undefined)
		},
	)

	it("is true while ask() waits and false once it is answered", async () => {
		const task = buildTask()
		await attachQueue(task)

		const asked = task.ask("command", "echo hi", false)
		await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
		expect(toRemoteHostTask(task)!.pendingAskTs()).toBe(task.lastMessageTs)

		const whenAnswered: boolean[] = []
		vi.mocked(task.emit).mockImplementation((event) => {
			if (event === RooCodeEventName.TaskAskResponded) whenAnswered.push(task.hasPendingAsk())
			return true
		})
		task.approveAsk()
		await asked
		expect(whenAnswered).toEqual([false])
		expect(task.hasPendingAsk()).toBe(false)
	})

	it("is false once the ask is superseded, also within the same millisecond", async () => {
		const task = buildTask()
		await attachQueue(task)
		const result = expect(task.ask("command", "echo hi", false)).rejects.toThrow("superseded")
		await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
		const clock = vi.spyOn(Date, "now").mockReturnValue(task.lastMessageTs!)
		task.supersedePendingAsk()
		clock.mockRestore()
		expect(task.hasPendingAsk()).toBe(false)
		await result
	})

	it("goes by the open question when an earlier command shares its millisecond", async () => {
		const task = buildTask()
		await attachQueue(task)
		task.clineMessages = [
			{ ts: 5, type: "ask", ask: "command", text: "echo hi" },
			{ ts: 5, type: "ask", ask: "followup", text: "Which one?" },
		]
		task.lastMessageTs = 5
		fields(task).activeBlockingAskId = 1
		expect(task.hasPendingAsk()).toBe(true)

		vi.spyOn(task.messageQueueService, "isAnsweringAsk").mockReturnValue(true)
		expect(task.hasPendingAsk()).toBe(false)
	})

	it("is false while an ask that auto-approval already decided is being shown", async () => {
		const task = buildTask()
		await attachQueue(task)
		const provider = fields(task).providerRef as { deref: () => { getState: unknown } }
		const getState = async () => ({ autoApprovalEnabled: true, alwaysAllowReadOnly: true })
		fields(task).providerRef = { deref: () => ({ ...provider.deref(), getState }) }
		const whileShown: unknown[] = []
		fields(task).addToClineMessages = async (message: unknown) => {
			task.clineMessages.push(message as ClineMessage)
			whileShown.push(fields(task).askResponse, task.hasPendingAsk())
		}

		const { response } = await task.ask("tool", JSON.stringify({ tool: "readFile", path: "a.ts" }), false)
		expect(response).toBe("yesButtonClicked")
		expect(whileShown).toEqual([undefined, false])
	})
})

describe("remote commands on a real task", () => {
	it("approves the waiting ask with the dashboard's text", async () => {
		const task = buildTask()
		await attachQueue(task)
		const asked = task.ask("command", "echo hi", false)
		await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))

		const acks = await runRemote(task, {
			commandId: "a1",
			type: "approve_ask",
			taskId: "task-1",
			payload: { askTs: task.lastMessageTs, text: "go ahead" },
		})

		await expect(asked).resolves.toEqual({
			response: "yesButtonClicked",
			text: "go ahead",
			images: [],
			segments: remoteSegments("go ahead"),
		})
		expect(acks).toEqual([{ commandId: "a1", status: "acked" }])
		expect(task.hasPendingAsk()).toBe(false)
	})

	it("refuses a denial that arrives right after the approval of the same ask", async () => {
		const task = buildTask()
		await attachQueue(task)
		const asked = task.ask("command", "echo hi", false)
		await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
		const payload = { askTs: task.lastMessageTs }

		const approved = runRemote(task, { commandId: "a1", type: "approve_ask", taskId: "task-1", payload })
		const denied = runRemote(task, { commandId: "d1", type: "deny_ask", taskId: "task-1", payload })

		expect(await approved).toEqual([{ commandId: "a1", status: "acked" }])
		expect(await denied).toEqual([{ commandId: "d1", status: "failed", errorCode: "no_pending_ask" }])
		await expect(asked).resolves.toMatchObject({ response: "yesButtonClicked" })
	})

	it("denies a command while a message queued in the IDE is only being checked as its answer", async () => {
		const task = buildTask()
		await attachQueue(task)
		task.messageQueueService.addMessage("typed in the IDE")
		const state = { autoApprovalEnabled: false, allowedCommands: [], deniedCommands: [] }
		let finishCheck!: (fresh: typeof state) => void
		const getState = vi
			.fn()
			.mockResolvedValueOnce(state)
			.mockReturnValueOnce(new Promise((resolve) => (finishCheck = resolve)))
		fields(task).providerRef = { deref: () => ({ postMessageToWebview: vi.fn(), getState }) }

		const asked = task.ask("command", "rm -rf data", false)
		await vi.waitFor(() => expect(getState).toHaveBeenCalledTimes(2))
		const payload = { askTs: task.lastMessageTs }
		const acks = await runRemote(task, { commandId: "d1", type: "deny_ask", taskId: "task-1", payload })
		finishCheck(state)

		expect(acks).toEqual([{ commandId: "d1", status: "acked" }])
		await expect(asked).resolves.toMatchObject({ response: "noButtonClicked" })
		expect(task.messageQueueService.messages).toMatchObject([{ text: "typed in the IDE" }])
		expect(task.messageQueueService.hasUnclaimed()).toBe(true)
	})

	it("reports an answer that the task did not take, and the question still waits for one", async () => {
		const task = buildTask()
		await attachQueue(task)
		const asked = task.ask("followup", "Which one?", false)
		await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
		const { providerRef } = fields(task)
		const payload = { askTs: task.lastMessageTs, text: "the first" }
		const answer = { type: "answer_followup" as const, taskId: "task-1", payload }

		vi.spyOn(console, "error").mockImplementationOnce(() => {})
		fields(task).providerRef = { deref: () => undefined }
		expect(await runRemote(task, { commandId: "f1", ...answer })).toEqual([
			expect.objectContaining({ commandId: "f1", status: "failed", errorCode: "execution_failed" }),
		])

		fields(task).providerRef = providerRef
		expect(await runRemote(task, { commandId: "f2", ...answer })).toEqual([{ commandId: "f2", status: "acked" }])
		await expect(asked).resolves.toMatchObject({ response: "messageResponse", text: "the first" })
	})

	it("refuses an approval aimed at an earlier ask and leaves the current one waiting", async () => {
		const task = buildTask()
		await attachQueue(task)
		const asked = task.ask("command", "echo hi", false)
		await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
		const askTs = task.lastMessageTs as number

		const acks = await runRemote(task, {
			commandId: "a1",
			type: "approve_ask",
			taskId: "task-1",
			payload: { askTs: askTs - 1 },
		})

		expect(acks).toEqual([{ commandId: "a1", status: "failed", errorCode: "ask_mismatch" }])
		expect(task.hasPendingAsk()).toBe(true)

		await runRemote(task, { commandId: "d1", type: "deny_ask", taskId: "task-1", payload: { askTs } })
		await expect(asked).resolves.toMatchObject({ response: "noButtonClicked" })
	})

	describe("a message sent while the task was busy", () => {
		const text = "wait, do not delete anything"
		const sendWhileBusy = (task: Task) =>
			runRemote(task, { commandId: "m1", type: "message", taskId: "task-1", payload: { text } })

		it.each([
			["command", "rm -rf data"],
			["tool", JSON.stringify({ tool: "editedExistingFile", path: "a.ts" })],
			["use_mcp_server", JSON.stringify({ serverName: "s", toolName: "t" })],
		] as const)("never approves a later %s, and goes along with the user's decision", async (ask, askText) => {
			const task = buildTask()
			await attachQueue(task)
			expect(await sendWhileBusy(task)).toEqual([{ commandId: "m1", status: "acked" }])

			const settled = vi.fn()
			const asked = task.ask(ask, askText, false)
			void asked.then(settled)
			await new Promise((resolve) => setTimeout(resolve, 400))
			expect(settled).not.toHaveBeenCalled()
			expect(task.hasPendingAsk()).toBe(true)

			task.denyAsk()
			await expect(asked).resolves.toMatchObject({ response: "noButtonClicked", text })
			expect(task.messageQueueService.isEmpty()).toBe(true)
		})

		it("stays queued while the user edits it, and goes along with the first decision after that", async () => {
			const task = buildTask()
			await attachQueue(task)
			await sendWhileBusy(task)
			const { id } = task.messageQueueService.messages[0]
			const token = task.messageQueueService.beginEdit(id)!

			const first = task.ask("command", "ls", false)
			await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
			task.approveAsk()
			expect((await first).text ?? "").toBe("")

			expect(task.messageQueueService.commitEdit(id, token, "edited", [], userSegments("edited"))).toBe(true)
			const second = task.ask("command", "pwd", false)
			await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
			task.approveAsk()
			await expect(second).resolves.toMatchObject({ response: "yesButtonClicked", text: "edited" })
			expect(task.messageQueueService.isEmpty()).toBe(true)
		})

		it.each(["before", "after"])(
			"comes after a reply when its edit is saved after that reply, and started %s it",
			async (started) => {
				const task = buildTask()
				await attachQueue(task)
				await sendWhileBusy(task)
				const queue = task.messageQueueService
				const { id } = queue.messages[0]
				let token = started === "before" ? queue.beginEdit(id) : undefined
				const asked = task.ask("command", "ls", false)
				await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
				// All before the prompt reads the reply.
				task.handleWebviewAskResponse("messageResponse", "my reply", [], userSegments("my reply"))
				token ??= queue.beginEdit(id)
				expect(queue.commitEdit(id, token!, "edited", [], userSegments("edited"))).toBe(true)
				expect((await asked).text).toBe("my reply")
				expect(queue.messages).toMatchObject([{ text: "edited" }])
			},
		)

		it("never approves a command prompt that was already open", async () => {
			const task = buildTask()
			await attachQueue(task)
			const settled = vi.fn()
			const asked = task.ask("command", "rm -rf data", false)
			void asked.then(settled)
			await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))

			task.messageQueueService.addMessage(text, undefined, undefined, { remote: true })
			await new Promise((resolve) => setTimeout(resolve, 400))
			expect(settled).not.toHaveBeenCalled()

			task.approveAsk()
			await expect(asked).resolves.toMatchObject({ response: "yesButtonClicked", text })
		})

		it.each([
			[
				"a denial with text from the web",
				(task: Task) => toRemoteHostTask(task)!.denyAsk({ text: "use the trash instead" }),
				"noButtonClicked",
			],
			[
				"a reply from the web",
				(task: Task) => toRemoteHostTask(task)!.submitMessage("use the trash instead"),
				"messageResponse",
			],
			[
				"a reply typed in the IDE",
				(task: Task) =>
					task.handleWebviewAskResponse(
						"messageResponse",
						"use the trash instead",
						[],
						userSegments("use the trash instead"),
					),
				"messageResponse",
			],
			[
				"feedback typed with a button in the IDE, which belongs to that decision",
				(task: Task) =>
					task.handleWebviewAskResponse(
						"yesButtonClicked",
						"use the trash instead",
						[],
						userSegments("use the trash instead"),
					),
				"yesButtonClicked",
			],
		] as const)("goes before %s, in the order they were sent", async (_name, decide, response) => {
			const task = buildTask()
			await attachQueue(task)
			await sendWhileBusy(task)
			const image = "data:image/png;base64,AAAA"
			task.messageQueueService.addMessage("typed in the IDE")
			task.messageQueueService.addMessage("see @/a.ts", [image], remoteSegments("see @/a.ts"), { remote: true })
			const asked = task.ask("command", "rm -rf data", false)
			await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))

			await decide(task)

			const answer = await asked
			expect(answer).toMatchObject({
				response,
				text: `${text}\n\nsee @/a.ts\n\nuse the trash instead`,
				images: [image],
			})
			expect(joinSegments(answer.segments ?? [])).toBe(answer.text)
			expect(answer.segments).toContainEqual({ text: "see @/a.ts", source: "remote" })
			expect(task.messageQueueService.messages).toMatchObject([{ text: "typed in the IDE" }])
		})

		it.each([
			["goes before a reply that arrives while an earlier message is checked against the command policy", true],
			["stays queued when that earlier message is the answer", false],
		])("%s", async (_name, reply) => {
			const task = buildTask()
			await attachQueue(task)
			task.messageQueueService.addMessage("typed in the IDE")
			await sendWhileBusy(task)
			const state = { autoApprovalEnabled: false, allowedCommands: [], deniedCommands: [] }
			let finishCheck!: (fresh: typeof state) => void
			const getState = vi
				.fn()
				.mockResolvedValueOnce(state)
				.mockReturnValueOnce(new Promise((resolve) => (finishCheck = resolve)))
			fields(task).providerRef = { deref: () => ({ postMessageToWebview: vi.fn(), getState }) }

			const asked = task.ask("command", "ls", false)
			await vi.waitFor(() => expect(getState).toHaveBeenCalledTimes(2))
			expect(task.hasPendingAsk()).toBe(true)
			if (reply) task.handleWebviewAskResponse("messageResponse", "my reply", [], userSegments("my reply"))
			finishCheck(state)

			expect((await asked).text).toBe(reply ? `${text}\n\nmy reply` : "typed in the IDE")
			expect(task.hasPendingAsk()).toBe(false)
			expect(task.messageQueueService.messages).toMatchObject([{ text: reply ? "typed in the IDE" : text }])
		})

		it("stays queued when a retry prompt gets text, which that prompt does not read", async () => {
			const task = buildTask()
			await attachQueue(task)
			await sendWhileBusy(task)
			const asked = task.ask("api_req_failed", "{}", false)
			await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))

			toRemoteHostTask(task)!.approveAsk({ text: "retry now" })

			await expect(asked).resolves.toMatchObject({ response: "yesButtonClicked", text: "" })
			expect(task.messageQueueService.messages).toMatchObject([{ text }, { text: "retry now", remote: true }])
		})

		it("stays queued behind a reply that arrived before it", async () => {
			const task = buildTask()
			await attachQueue(task)
			const asked = task.ask("command", "rm -rf data", false)
			await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))

			// ask() reads the reply at its next poll, so this message arrives before that.
			await toRemoteHostTask(task)!.submitMessage("use the trash instead")
			await sendWhileBusy(task)

			await expect(asked).resolves.toMatchObject({ text: "use the trash instead" })
			expect(task.messageQueueService.messages).toMatchObject([{ text }])
		})

		it("leaves an answer given in the IDE as it is, such as the permissions for a batch of files", async () => {
			const task = buildTask()
			await attachQueue(task)
			await sendWhileBusy(task)
			const asked = task.ask("tool", JSON.stringify({ tool: "readFile", path: "a.ts" }), false)
			await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
			const permissions = JSON.stringify({ "a.ts": true, "b.ts": false })

			task.handleWebviewAskResponse("objectResponse", permissions)

			await expect(asked).resolves.toMatchObject({ response: "objectResponse", text: permissions })
			expect(task.messageQueueService.messages).toMatchObject([{ text }])
		})

		it("answers a question first, so a reply to that question is refused instead of used for a later one", async () => {
			const task = buildTask()
			await attachQueue(task)
			await sendWhileBusy(task)
			let acks: unknown
			// The question is on screen, but not saved yet, so the queued message has not answered it.
			fields(task).addToClineMessages = vi.fn(async (message: ClineMessage) => {
				task.clineMessages.push(message)
				const payload = { askTs: message.ts, text: "the second one" }
				acks = await runRemote(task, { commandId: "m2", type: "message", taskId: "task-1", payload })
			})

			await expect(task.ask("followup", "Which one?", false)).resolves.toMatchObject({ text })
			expect(acks).toEqual([{ commandId: "m2", status: "failed", errorCode: "no_pending_ask" }])
			expect(task.messageQueueService.isEmpty()).toBe(true)
		})

		it("goes along with feedback, but not with an automatic denial, after a command was denied for the whole turn", async () => {
			const task = buildTask()
			await attachQueue(task)
			await sendWhileBusy(task)
			task.recordBlanketCommandDenial()
			const plain = task.ask("command", "echo 1", false)
			await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
			task.approveAsk()
			expect((await plain).text).toBeUndefined()
			expect(task.messageQueueService.messages).toMatchObject([{ text }])

			const asked = task.ask("command", "echo 2", false)
			await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
			toRemoteHostTask(task)!.denyAsk({ text: "stop" })
			await expect(asked).resolves.toMatchObject({ text: `${text}\n\nstop` })
			expect(task.messageQueueService.isEmpty()).toBe(true)
		})

		it("reaches the agent with a command that the settings approve", async () => {
			const task = buildTask()
			await attachQueue(task)
			const state = { autoApprovalEnabled: true, alwaysAllowExecute: true, allowedCommands: ["echo"] }
			const provider = { postMessageToWebview: vi.fn().mockResolvedValue(undefined), getState: async () => state }
			fields(task).providerRef = { deref: () => provider }
			await sendWhileBusy(task)

			await expect(task.ask("command", "echo hi", false)).resolves.toMatchObject({
				response: "yesButtonClicked",
				text,
			})
			expect(task.messageQueueService.isEmpty()).toBe(true)
		})

		it.each(["api_req_failed", "auto_approval_max_req_reached"] as const)(
			"waits through an %s prompt, which reads only the button",
			async (ask) => {
				const task = buildTask()
				await attachQueue(task)
				await sendWhileBusy(task)
				const asked = task.ask(ask, "{}", false)
				await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
				await new Promise((resolve) => setTimeout(resolve, 250))
				expect(task.hasPendingAsk()).toBe(true)

				task.approveAsk()

				const answer = await asked
				expect(answer.response).toBe("yesButtonClicked")
				expect(answer.text).toBeUndefined()
				expect(task.messageQueueService.messages).toMatchObject([{ text }])
			},
		)

		it("is not lost when a file edit finishes before the next prompt", async () => {
			const task = buildTask()
			await attachQueue(task)
			await sendWhileBusy(task)

			task.processQueuedMessages()
			await new Promise((resolve) => setTimeout(resolve, 50))
			const asked = task.ask("command", "rm -rf data", false)
			await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
			task.approveAsk()

			await expect(asked).resolves.toMatchObject({ response: "yesButtonClicked", text })
		})

		it("keeps a message queued in the IDE behind it, and both arrive in order", async () => {
			const task = buildTask()
			await attachQueue(task)
			await sendWhileBusy(task)
			task.messageQueueService.addMessage("use tabs")

			task.processQueuedMessages()
			await new Promise((resolve) => setTimeout(resolve, 50))

			await expect(task.ask("followup", "Which one?", false)).resolves.toMatchObject({ text })
			await expect(task.ask("followup", "And now?", false)).resolves.toMatchObject({ text: "use tabs" })
		})

		it("does not lose a message that arrives while an earlier one is about to answer a question", async () => {
			const task = buildTask()
			await attachQueue(task)
			await sendWhileBusy(task)
			// The question is on screen, but not saved yet, so the queued message has not answered it.
			fields(task).addToClineMessages = vi.fn(async (message: ClineMessage) => {
				task.clineMessages.push(message)
				if (message.text === "Which one?") await toRemoteHostTask(task)!.submitMessage("and use tabs")
			})

			await expect(task.ask("followup", "Which one?", false)).resolves.toMatchObject({ text })
			await expect(task.ask("followup", "And now?", false)).resolves.toMatchObject({ text: "and use tabs" })
		})

		it("does not lose a reply typed in the IDE while it is about to answer a question", async () => {
			const task = buildTask()
			await attachQueue(task)
			await sendWhileBusy(task)
			// Only what the message handler reads for a reply. The constructor would need a whole extension host.
			const provider = {
				getCurrentTask: () => task,
				getState: async () => ({ maxImageFileSize: 5, maxTotalImageSize: 20 }),
				contextProxy: { globalStorageUri: { fsPath: "/tmp/storage" } },
			} as unknown as ClineProvider
			// The question is on screen, but saving it is still going on, so the queued message has not answered it.
			fields(task).addToClineMessages = vi.fn(async (message: ClineMessage) => {
				task.clineMessages.push(message)
				if (message.text !== "Which one?") return
				const [reply, askTs] = ["use tabs", message.ts]
				const answer = { type: "askResponse", askResponse: "messageResponse", askTs, text: reply } as const
				await webviewMessageHandler(provider, { ...answer, segments: userSegments(reply) })
			})

			await expect(task.ask("followup", "Which one?", false)).resolves.toMatchObject({ text })
			await expect(task.ask("followup", "And now?", false)).resolves.toMatchObject({ text: "use tabs" })
		})

		it("still answers a question", async () => {
			const task = buildTask()
			await attachQueue(task)
			await sendWhileBusy(task)

			await expect(task.ask("followup", "Which one?", false)).resolves.toMatchObject({
				response: "messageResponse",
				text,
			})
		})

		it("leaves a message queued in the IDE as it was", async () => {
			const task = buildTask()
			await attachQueue(task)
			task.messageQueueService.addMessage("go on")

			await expect(task.ask("command", "echo hi", false)).resolves.toMatchObject({
				response: "yesButtonClicked",
				text: "go on",
			})
		})
	})
})
