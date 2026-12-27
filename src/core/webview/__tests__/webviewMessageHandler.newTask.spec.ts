import { describe, it, expect, beforeEach, vi } from "vitest"
import * as vscode from "vscode"
import { webviewMessageHandler } from "../webviewMessageHandler"
import type { ClineProvider } from "../ClineProvider"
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
		taskId: string
		instanceId: string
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
			taskId: "task-1",
			instanceId: "run-1",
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
				...(type !== "newTask" && { taskId: currentTask.taskId, taskInstanceId: currentTask.instanceId }),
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

	const target = { taskId: "task-1", taskInstanceId: "run-1" }
	const approval = {
		type: "askResponse",
		askResponse: "yesButtonClicked",
		requestId: "approval",
		text,
		segments,
	} as const

	const expectApprovalResult = (success: boolean) =>
		expect(provider.postMessageToWebview).toHaveBeenCalledWith({
			type: "askResponseResult",
			requestId: approval.requestId,
			success,
		})

	it("confirms delivery of approval feedback to the displayed run", async () => {
		await webviewMessageHandler(providerAsClineProvider, { ...approval, ...target })
		expect(currentTask.handleWebviewAskResponse).toHaveBeenCalledWith("yesButtonClicked", text, [], segments)
		expectApprovalResult(true)
	})

	it("delivers an approval without feedback as empty text and images", async () => {
		await webviewMessageHandler(providerAsClineProvider, {
			type: "askResponse",
			askResponse: "yesButtonClicked",
			...target,
		})
		expect(currentTask.handleWebviewAskResponse).toHaveBeenCalledWith("yesButtonClicked", "", [], [])
		expect(provider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("declines an incomplete approval without queuing it", async () => {
		await webviewMessageHandler(providerAsClineProvider, { ...approval, ...target, askResponse: undefined })
		expectApprovalResult(false)
		expect(resolveImageMentions).not.toHaveBeenCalled()
		expect(currentTask.messageQueueService.addMessage).not.toHaveBeenCalled()
	})

	it("tracks the run displayed by ChatView until it unmounts", async () => {
		await webviewMessageHandler(providerAsClineProvider, { type: "chatViewTask", ...target })
		expect(providerAsClineProvider.webviewTask).toEqual(target)
		await webviewMessageHandler(providerAsClineProvider, { type: "chatViewTask" })
		expect(providerAsClineProvider.webviewTask).toBeUndefined()
	})

	it.each([{}, { ...target, taskId: "other" }, { ...target, taskInstanceId: "previous" }])(
		"ignores readiness and approval from an unknown run: %o",
		async (stale) => {
			await webviewMessageHandler(providerAsClineProvider, { type: "chatViewTask", ...stale })
			expect(providerAsClineProvider.webviewTask).toBeUndefined()
			await webviewMessageHandler(providerAsClineProvider, { ...approval, ...stale })
			expectApprovalResult(false)
			expect(resolveImageMentions).not.toHaveBeenCalled()
			expect(currentTask.handleWebviewAskResponse).not.toHaveBeenCalled()
		},
	)

	it("does not deliver an approval to a replacement run during image resolution", async () => {
		const replacement = { ...currentTask, instanceId: "run-2", handleWebviewAskResponse: vi.fn() }
		provider.getState.mockImplementationOnce(async () => {
			provider.getCurrentTask.mockReturnValue(replacement)
			return {}
		})
		await webviewMessageHandler(providerAsClineProvider, { ...approval, ...target })
		expectApprovalResult(false)
		expect(resolveImageMentions).toHaveBeenCalled()
		expect(currentTask.handleWebviewAskResponse).not.toHaveBeenCalled()
		expect(replacement.handleWebviewAskResponse).not.toHaveBeenCalled()
	})

	const queueDraft = () =>
		webviewMessageHandler(providerAsClineProvider, {
			type: "queueMessage",
			requestId: "draft-1",
			taskId: currentTask.taskId,
			taskInstanceId: currentTask.instanceId,
			text,
			images: ["attached"],
			segments,
		})

	const expectQueueResult = (success: boolean) =>
		expect(provider.postMessageToWebview).toHaveBeenCalledWith({
			type: "queueMessageResult",
			requestId: "draft-1",
			success,
		})

	it.each([true, false])("reports whether the queue accepted the draft: %s", async (accepted) => {
		currentTask.messageQueueService.addMessage.mockReturnValue(accepted ? { id: "queued" } : undefined)
		await queueDraft()
		expect(currentTask.messageQueueService.addMessage).toHaveBeenCalledWith(text, ["attached"], segments)
		expectQueueResult(accepted)
	})

	it.each([undefined, { taskId: "task-2" }, { instanceId: "run-2" }])(
		"declines the draft before scanning mentions when the target is stale: %o",
		async (change) => {
			provider.getCurrentTask.mockReturnValue(change && { ...currentTask, ...change })
			await queueDraft()
			expect(resolveImageMentions).not.toHaveBeenCalled()
			expect(currentTask.messageQueueService.addMessage).not.toHaveBeenCalled()
			expectQueueResult(false)
		},
	)

	it("declines the draft when the image scan fails", async () => {
		resolveImageMentions.mockRejectedValueOnce(new Error("scan failed"))
		await queueDraft()
		expect(currentTask.messageQueueService.addMessage).not.toHaveBeenCalled()
		expectQueueResult(false)
	})

	it.each(["queueMessage", "askResponse"] as const)(
		"rejects a stalled %s scan and ignores its late result",
		async (type) => {
			vi.useFakeTimers()
			try {
				let finishScan!: () => void
				resolveImageMentions.mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							finishScan = () => resolve({ text, images: ["late"] })
						}),
				)
				const pending =
					type === "queueMessage"
						? queueDraft()
						: webviewMessageHandler(providerAsClineProvider, { ...approval, ...target })
				await vi.advanceTimersByTimeAsync(30_000)
				if (type === "queueMessage") expectQueueResult(false)
				else expectApprovalResult(false)
				await pending
				finishScan()
				await vi.advanceTimersByTimeAsync(0)
				expect(currentTask.messageQueueService.addMessage).not.toHaveBeenCalled()
				expect(currentTask.handleWebviewAskResponse).not.toHaveBeenCalled()
				expect(provider.postMessageToWebview).toHaveBeenCalledTimes(1)
			} finally {
				vi.useRealTimers()
			}
		},
	)

	it.each(["abort", "abandoned"])("rejects a draft if %s becomes true during the scan", async (flag) => {
		resolveImageMentions.mockImplementationOnce(async () => {
			Object.assign(currentTask, { [flag]: true })
			return { text, images: [] }
		})
		await queueDraft()
		expect(currentTask.messageQueueService.addMessage).not.toHaveBeenCalled()
		expectQueueResult(false)
	})

	it.each([{ taskId: "task-2" }, { instanceId: "run-2" }])(
		"rejects a queue request when the run changes during image resolution: %o",
		async (change) => {
			const addMessage = vi.fn()
			resolveImageMentions.mockImplementationOnce(async () => {
				provider.getCurrentTask.mockReturnValue({
					...currentTask,
					...change,
					messageQueueService: { addMessage },
				})
				return { text, images: ["image"] }
			})
			await queueDraft()
			expectQueueResult(false)
			expect(resolveImageMentions).toHaveBeenCalled()
			expect(addMessage).not.toHaveBeenCalled()
			expect(currentTask.messageQueueService.addMessage).not.toHaveBeenCalled()
		},
	)

	it("confirms task creation after forwarding the text and images", async () => {
		const message: WebviewMessage = { type: "newTask", text, segments, images: ["attached"] }
		await webviewMessageHandler(providerAsClineProvider, message)

		expect(provider.createTask).toHaveBeenCalledWith(text, ["attached"], undefined, expect.anything(), undefined)
		expect(provider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "invoke",
			invoke: "newChat",
			success: true,
		})
	})

	it.each([new Error("No workspace"), "No workspace"])(
		"releases the pending submission when creation fails with %s",
		async (error) => {
			provider.createTask.mockRejectedValueOnce(error)
			await webviewMessageHandler(providerAsClineProvider, { type: "newTask", text, segments })
			expect(provider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
				type: "invoke",
				invoke: "newChat",
				success: false,
			})
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("Failed to create task: No workspace")
		},
	)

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
