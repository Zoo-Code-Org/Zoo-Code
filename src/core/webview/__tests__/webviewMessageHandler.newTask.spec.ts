import { describe, it, expect, beforeEach, vi } from "vitest"
import * as vscode from "vscode"
import { webviewMessageHandler } from "../webviewMessageHandler"
import type { ClineProvider } from "../ClineProvider"
import { MessageQueueService } from "../../message-queue/MessageQueueService"
import type { MentionSegment } from "@roo-code/types"
import type { WebviewMessage } from "../../../shared/WebviewMessage"

vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string) => key),
	changeLanguage: vi.fn(),
}))

vi.mock("vscode", () => ({
	window: {
		showErrorMessage: vi.fn(),
		showWarningMessage: vi.fn(),
		showInformationMessage: vi.fn(),
	},
	workspace: {
		workspaceFolders: undefined,
		getConfiguration: vi.fn(() => ({
			get: vi.fn(),
			update: vi.fn(),
		})),
	},
	ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
	Uri: {
		parse: vi.fn((str: string) => ({ toString: () => str })),
		file: vi.fn((path: string) => ({ fsPath: path })),
	},
	env: { openExternal: vi.fn() },
	commands: { executeCommand: vi.fn() },
}))

const { resolveImageMentions } = vi.hoisted(() => ({
	resolveImageMentions: vi.fn(async ({ images }: { images?: string[] }) => ({ text: "", images: images ?? [] })),
}))
vi.mock("../../mentions/resolveImageMentions", () => ({ resolveImageMentions }))

vi.mock("../../task-persistence", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../task-persistence")>()),
	saveTaskMessages: vi.fn(),
}))

const generated = (text: string): MentionSegment => ({ text, source: "generated" })
const user = (text: string): MentionSegment => ({ text, source: "user" })

describe("webviewMessageHandler mention segment forwarding", () => {
	// Narrow double: the handler under test only touches these members.
	// The single cast at construction keeps every use site type-checked.
	let provider: {
		createTask: ReturnType<typeof vi.fn>
		postMessageToWebview: ReturnType<typeof vi.fn>
		getCurrentTask: ReturnType<typeof vi.fn>
		getState: ReturnType<typeof vi.fn>
		postStateToWebview: ReturnType<typeof vi.fn>
		log: ReturnType<typeof vi.fn>
		contextProxy: { globalStorageUri: { fsPath: string } }
	}
	let providerAsClineProvider: ClineProvider
	let currentTask: {
		abort?: boolean
		hasPendingAsk: ReturnType<typeof vi.fn>
		lastMessageTs: number
		handleWebviewAskResponse: ReturnType<typeof vi.fn>
		messageQueueService: {
			addMessage: ReturnType<typeof vi.fn>
			beginEdit: ReturnType<typeof vi.fn>
			commitEdit: ReturnType<typeof vi.fn>
		}
	}

	beforeEach(() => {
		vi.clearAllMocks()
		currentTask = {
			hasPendingAsk: vi.fn(() => true),
			lastMessageTs: 5,
			handleWebviewAskResponse: vi.fn(),
			messageQueueService: {
				addMessage: vi.fn(),
				beginEdit: vi.fn(() => 7),
				commitEdit: vi.fn(() => true),
			},
		}
		provider = {
			createTask: vi.fn().mockResolvedValue({ taskId: "task-1" }),
			postMessageToWebview: vi.fn().mockResolvedValue(undefined),
			getCurrentTask: vi.fn(() => currentTask),
			getState: vi.fn().mockResolvedValue({ maxImageFileSize: 5, maxTotalImageSize: 20 }),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
			log: vi.fn(),
			contextProxy: { globalStorageUri: { fsPath: "/tmp/storage" } },
		}
		providerAsClineProvider = provider as unknown as ClineProvider
	})

	const text = "context @/secret\nuser line"
	const segments = [generated("context @/secret\n"), user("user line")]
	// Segments that the handler must replace with all generated text.
	const rejected = [
		{ label: "omitted", segments: undefined },
		{ label: "not matching the text", segments: [user("other")] },
		{ label: "invalid", segments: [{ text, source: "system" }] },
	]

	describe.each([
		{
			type: "newTask" as const,
			read: () => provider.createTask.mock.calls[0],
			segmentsOf: (call: unknown[]) => (call[3] as { segments: MentionSegment[] }).segments,
		},
		{
			type: "askResponse" as const,
			read: () => currentTask.handleWebviewAskResponse.mock.calls[0],
			segmentsOf: (call: unknown[]) => call[3] as MentionSegment[],
		},
		{
			type: "queueMessage" as const,
			read: () => currentTask.messageQueueService.addMessage.mock.calls[0],
			segmentsOf: (call: unknown[]) => call[2] as MentionSegment[],
		},
	])("$type", ({ type, read, segmentsOf }) => {
		const send = (extra: Record<string, unknown>) =>
			webviewMessageHandler(providerAsClineProvider, {
				type,
				askResponse: "messageResponse",
				...extra,
			} as WebviewMessage)

		it("forwards matching segments", async () => {
			await send({ text, segments })
			expect(segmentsOf(read()!)).toEqual(segments)
		})

		it.each(rejected)("treats segments that are $label as all generated", async ({ segments: bad }) => {
			await send({ text, segments: bad })
			expect(segmentsOf(read()!)).toEqual([generated(text)])
		})

		it.each([
			{ label: "user segment", segments: [user("see @/a.png")], expected: "see @/a.png" },
			{ label: "generated segment", segments: [generated("see @/a.png")], expected: "" },
		])("scans only user text for images with a $label", async ({ segments: given, expected }) => {
			await send({ text: "see @/a.png", segments: given })
			expect(resolveImageMentions).toHaveBeenCalledWith(expect.objectContaining({ text: expected }))
		})
	})

	describe.each(["askResponse", "queueMessage"] as const)("%s, when the image scan takes a while", (type) => {
		const makeTask = (taskId: string) => ({
			taskId,
			hasPendingAsk: vi.fn(() => true),
			lastMessageTs: 5,
			handleWebviewAskResponse: vi.fn(),
			messageQueueService: { addMessage: vi.fn() },
		})
		const received = (task: ReturnType<typeof makeTask>) => [
			...task.handleWebviewAskResponse.mock.calls,
			...task.messageQueueService.addMessage.mock.calls,
		]
		const sendDuringSwitch = async (after: object | undefined, input: Partial<WebviewMessage>) => {
			const before = makeTask("task")
			let finishScan!: (images: string[]) => void
			resolveImageMentions.mockImplementationOnce(
				() => new Promise((resolve) => (finishScan = (images) => resolve({ text: "", images }))),
			)
			provider.getCurrentTask.mockReturnValue(before)
			const handled = webviewMessageHandler(providerAsClineProvider, {
				type,
				askResponse: "messageResponse",
				...input,
			})
			await vi.waitFor(() => expect(finishScan).toBeDefined())
			provider.getCurrentTask.mockReturnValue(after)
			expect(received(before)).toEqual([])
			return { before, finish: async () => (finishScan(["scanned"]), await handled) }
		}

		it("reaches the restored copy of the same task, once the scan is done", async () => {
			const after = makeTask("task")
			const { before, finish } = await sendDuringSwitch(after, { text, images: ["pasted"], segments })
			expect(received(after)).toEqual([])
			await finish()
			expect(received(before)).toEqual([])
			expect(received(after)).toEqual([
				type === "askResponse"
					? ["messageResponse", text, ["scanned"], segments]
					: [text, ["scanned"], segments],
			])
			expect(provider.postMessageToWebview).not.toHaveBeenCalled()
		})

		it.each([
			{ now: "another task is open", open: true, input: { text, images: ["pasted"], segments } },
			{ now: "no task is open", open: false, input: { text, images: [], segments } },
			{ now: "another task is open and only an image was sent", open: true, input: { images: ["pasted"] } },
		])("goes back to the chat box when $now", async ({ open, input }) => {
			const after = open ? makeTask("other") : undefined
			const { before, finish } = await sendDuringSwitch(after, input)
			await finish()
			expect(received(before)).toEqual([])
			expect(after ? received(after) : []).toEqual([])
			expect(provider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
				type: "invoke",
				invoke: "setChatBoxMessage",
				segments: expect.anything(),
				...input,
			})
		})

		it("gives nothing back for a button without text", async () => {
			const { finish } = await sendDuringSwitch(makeTask("other"), {
				askResponse: "yesButtonClicked",
				images: [],
			})
			await finish()
			expect(provider.postMessageToWebview).not.toHaveBeenCalled()
		})
	})

	it.each([
		["queues a reply, which the next prompt would discard", "messageResponse", true],
		["still forwards a button", "noButtonClicked", false],
	] as const)("%s, when the prompt was answered from the dashboard already", async (_name, askResponse, queued) => {
		currentTask.hasPendingAsk.mockReturnValue(false)
		resolveImageMentions.mockResolvedValueOnce({ text, images: ["pasted"] })
		await webviewMessageHandler(providerAsClineProvider, { type: "askResponse", askResponse, text, segments })
		expect(currentTask.messageQueueService.addMessage.mock.calls).toEqual(
			queued ? [[text, ["pasted"], segments, { remote: true }]] : [],
		)
		expect(currentTask.handleWebviewAskResponse).toHaveBeenCalledTimes(queued ? 0 : 1)
	})

	it("does not let a button for a prompt that was answered already change what the task does next", async () => {
		currentTask.hasPendingAsk.mockReturnValue(false)
		resolveImageMentions.mockResolvedValueOnce({ text, images: [] })
		await webviewMessageHandler(providerAsClineProvider, {
			type: "askResponse",
			askResponse: "noButtonClicked",
			askTs: 5,
			text,
			segments,
		})
		expect(currentTask.handleWebviewAskResponse).not.toHaveBeenCalled()
		expect(currentTask.messageQueueService.addMessage.mock.calls).toEqual([[text, [], segments, { remote: true }]])
	})

	it("keeps a reply to an answered prompt for the next one, also when a file edit finishes before it", async () => {
		const queue = new MessageQueueService()
		Object.assign(currentTask, { messageQueueService: queue })
		currentTask.hasPendingAsk.mockReturnValue(false)
		resolveImageMentions.mockResolvedValueOnce({ text, images: [] })
		await webviewMessageHandler(providerAsClineProvider, {
			type: "askResponse",
			askResponse: "messageResponse",
			text,
			segments,
		})
		// The file edit tools drain the queue while no prompt waits, and the next prompt discards what they took.
		expect(queue.drain()).toBeUndefined()
		expect(queue.messages).toMatchObject([{ text }])
	})

	it.each([
		{ askResponse: "yesButtonClicked", typed: "", askTs: 5, reaches: "nothing" },
		{ askResponse: "noButtonClicked", typed: "not this one", askTs: 5, reaches: "the queue" },
		{ askResponse: "messageResponse", typed: "looks good", askTs: 5, reaches: "the queue" },
		{ askResponse: "objectResponse", typed: "{}", askTs: 5, reaches: "nothing" },
		{ askResponse: "yesButtonClicked", typed: "", askTs: 9, reaches: "the prompt" },
		{ askResponse: "yesButtonClicked", typed: "", askTs: undefined, reaches: "the prompt" },
	] as const)(
		"an answer ($askResponse) for prompt $askTs reaches $reaches when prompt 9 opened during the image scan",
		async ({ askResponse, typed, askTs, reaches }) => {
			let finishScan!: () => void
			resolveImageMentions.mockReturnValueOnce(
				new Promise((resolve) => (finishScan = () => resolve({ text: typed, images: [] }))),
			)
			const segments = [{ text: typed, source: "user" as const }]
			const answered = webviewMessageHandler(providerAsClineProvider, {
				type: "askResponse",
				askResponse,
				askTs,
				text: typed,
				segments,
			})
			await vi.waitFor(() => expect(resolveImageMentions).toHaveBeenCalledOnce())
			expect(currentTask.handleWebviewAskResponse).not.toHaveBeenCalled()
			expect(currentTask.messageQueueService.addMessage).not.toHaveBeenCalled()
			currentTask.lastMessageTs = 9
			finishScan()
			await answered
			expect(currentTask.handleWebviewAskResponse).toHaveBeenCalledTimes(reaches === "the prompt" ? 1 : 0)
			// The real queue takes no empty message.
			const queued = currentTask.messageQueueService.addMessage.mock.calls.filter(([queuedText]) => queuedText)
			expect(queued.map(([queuedText]) => queuedText)).toEqual(reaches === "the queue" ? [typed] : [])
		},
	)

	it("keeps the original text and images when it forwards", async () => {
		const message: WebviewMessage = { type: "newTask", text, segments }
		await webviewMessageHandler(providerAsClineProvider, message)

		expect(provider.createTask).toHaveBeenCalledWith(text, [], undefined, expect.anything(), undefined)
	})

	describe("a start that fails", () => {
		const start = () => webviewMessageHandler(providerAsClineProvider, { type: "newTask", text, segments })
		const resetChat = { type: "invoke", invoke: "newChat" }

		it.each([
			{ name: "the task that was open", successor: false },
			{ name: "a task that opened during the wait", successor: true },
		])("keeps the chat of $name", async ({ successor }) => {
			let openTask: object = currentTask
			provider.getCurrentTask.mockImplementation(() => openTask)
			provider.createTask.mockImplementation(async () => {
				if (successor) openTask = { taskId: "successor" }
				throw new Error("refused")
			})

			await start()

			expect(provider.postMessageToWebview).not.toHaveBeenCalledWith(resetChat)
			expect(provider.postStateToWebview).toHaveBeenCalledOnce()
			expect(vscode.window.showErrorMessage).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("refused"))
		})

		it("shows the error when the state refresh fails too", async () => {
			provider.createTask.mockRejectedValue(new Error("refused"))
			provider.postStateToWebview.mockRejectedValue(new Error("disk error"))

			await start()

			expect(vscode.window.showErrorMessage).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("refused"))
			expect(provider.log).toHaveBeenCalledWith(expect.stringContaining("disk error"))
			expect(provider.postMessageToWebview).not.toHaveBeenCalledWith(resetChat)
		})

		it("resets the chat when no task is open", async () => {
			provider.createTask.mockImplementation(async () => {
				provider.getCurrentTask.mockReturnValue(undefined)
				throw new Error("failed")
			})

			await start()

			expect(provider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith(resetChat)
			expect(vscode.window.showErrorMessage).toHaveBeenCalledOnce()
		})
	})

	it("authorizes nothing in an edited message", async () => {
		const submitUserMessage = vi.fn()
		const editTask = {
			taskId: "task-1",
			clineMessages: [{ ts: 1, type: "say", say: "user_feedback", text: "old" }],
			apiConversationHistory: [],
			overwriteClineMessages: vi.fn(),
			overwriteApiConversationHistory: vi.fn(),
			submitUserMessage,
			messageManager: { rewindToTimestamp: vi.fn() },
		}
		provider.getCurrentTask.mockReturnValue(editTask)
		const message: WebviewMessage = { type: "editMessageConfirm", messageTs: 1, text: "see @/a.png" }
		await webviewMessageHandler(providerAsClineProvider, message)

		expect(resolveImageMentions).toHaveBeenCalledWith(expect.objectContaining({ text: "" }))
		expect(submitUserMessage).toHaveBeenCalledWith("see @/a.png", expect.anything(), undefined, undefined, [
			generated("see @/a.png"),
		])
	})

	describe("editQueuedMessage", () => {
		const edit = (payload: unknown) =>
			webviewMessageHandler(providerAsClineProvider, { type: "editQueuedMessage", payload } as WebviewMessage)

		it("commits a valid edit with its segments and the resolved images", async () => {
			resolveImageMentions.mockResolvedValueOnce({ text: "", images: ["data:resolved"] })
			await edit({ id: "q1", text, images: ["data:old"], segments })
			expect(currentTask.messageQueueService.beginEdit).toHaveBeenCalledWith("q1")
			expect(currentTask.messageQueueService.commitEdit).toHaveBeenCalledWith(
				"q1",
				7,
				text,
				["data:resolved"],
				segments,
			)
		})

		it.each([
			{ label: "user segment", segs: [user("see @/a.png")], scanned: "see @/a.png" },
			{ label: "generated segment", segs: [generated("see @/a.png")], scanned: "" },
		])("scans only user text for images in an edit with a $label", async ({ segs, scanned }) => {
			await edit({ id: "q1", text: "see @/a.png", segments: segs })
			expect(resolveImageMentions).toHaveBeenCalledWith(expect.objectContaining({ text: scanned }))
		})

		// Mirrors docs/architecture/tla/QueueEditRace.tla, mode Claim.
		it("holds the message during the image scan and commits once, after the scan", async () => {
			let finish: (value: { text: string; images: string[] }) => void = () => {}
			resolveImageMentions.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
			const pending = edit({ id: "q1", text, segments })

			await vi.waitFor(() => expect(resolveImageMentions).toHaveBeenCalled())
			expect(currentTask.messageQueueService.beginEdit).toHaveBeenCalledTimes(1)
			expect(currentTask.messageQueueService.commitEdit).not.toHaveBeenCalled()

			finish({ text: "", images: ["data:b"] })
			await pending
			expect(currentTask.messageQueueService.commitEdit).toHaveBeenCalledWith("q1", 7, text, ["data:b"], segments)
		})

		it("keeps the old images and still commits when the image scan fails", async () => {
			resolveImageMentions.mockRejectedValueOnce(new Error("disk"))
			await edit({ id: "q1", text, images: ["data:old"], segments })
			expect(currentTask.messageQueueService.commitEdit).toHaveBeenCalledWith(
				"q1",
				7,
				text,
				["data:old"],
				segments,
			)
		})

		it.each([
			{ when: "the task closes", removed: false, drafts: ["newest"] },
			{ when: "the user removes the message and the task closes", removed: true, drafts: [] },
		])("returns $drafts as the draft when $when during two edits", async ({ removed, drafts }) => {
			const queue = new MessageQueueService()
			const { id } = queue.addMessage("sent")!
			provider.getCurrentTask.mockReturnValue({ ...currentTask, messageQueueService: queue } as never)
			let finishScans!: () => void
			const scans = new Promise<void>((resolve) => (finishScans = resolve))
			const scan = async () => {
				await scans
				return { text: "", images: [] }
			}
			resolveImageMentions.mockClear()
			resolveImageMentions.mockImplementationOnce(scan).mockImplementationOnce(scan)
			provider.postMessageToWebview.mockClear()
			const edits = ["older", "newest"].map((text) => edit({ id, text }))
			await vi.waitFor(() => expect(resolveImageMentions).toHaveBeenCalledTimes(2))
			expect(provider.postMessageToWebview).not.toHaveBeenCalled()
			if (removed) queue.removeMessage(id)
			queue.dispose()
			provider.getCurrentTask.mockReturnValue(undefined)
			finishScans()
			await Promise.all(edits)
			expect(provider.postMessageToWebview.mock.calls.map(([sent]) => sent)).toEqual(
				drafts.map((text) => expect.objectContaining({ invoke: "setChatBoxMessage", text })),
			)
		})

		it("scans nothing and logs when the message has left the queue", async () => {
			currentTask.messageQueueService.beginEdit.mockReturnValueOnce(undefined)
			resolveImageMentions.mockClear()
			await edit({ id: "q1", text, segments })
			expect(resolveImageMentions).not.toHaveBeenCalled()
			expect(currentTask.messageQueueService.commitEdit).not.toHaveBeenCalled()
			expect(provider.log).toHaveBeenCalledWith(expect.stringContaining("Edit dropped"))
		})

		it.each([
			{ label: "missing", payload: undefined },
			{ label: "not an object", payload: "q1" },
			{ label: "missing an id", payload: { text } },
			{ label: "a non-string text", payload: { id: "q1", text: 1 } },
			{ label: "a non-list images field", payload: { id: "q1", text, images: "x" } },
		])("ignores a payload that is $label", async ({ payload }) => {
			await edit(payload)
			expect(currentTask.messageQueueService.beginEdit).not.toHaveBeenCalled()
		})
	})
})
