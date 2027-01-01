// pnpm --filter @roo-code/vscode-webview test src/components/chat/__tests__/ChatView.clear-approval-buttons.spec.tsx

import React from "react"
import { renderWithExtensionState, waitFor, act, fireEvent, screen } from "@/utils/test-utils"

import { vscode } from "@src/utils/vscode"

import ChatView, { ChatViewProps, ChatViewRef } from "../ChatView"
import { MAX_IMAGES_PER_MESSAGE } from "../constants"

interface ClineMessage {
	type: "say" | "ask"
	say?: string
	ask?: string
	ts: number
	text?: string
	partial?: boolean
	isAnswered?: boolean
	isProtected?: boolean
	autoApprovalDecision?: "deny"
	checkpoint?: Record<string, unknown>
}

vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

const mockPlayFunction = vi.fn()
vi.mock("use-sound", () => ({
	default: vi.fn().mockImplementation(() => [mockPlayFunction]),
}))

const captureBatchResponse = vi.fn<(respond: (decisions: Record<string, boolean>) => void) => void>()

vi.mock("../ChatRow", async (importOriginal) => {
	const { default: ChatRow } = await importOriginal<typeof import("../ChatRow")>()
	return {
		default: function MockChatRow(props: React.ComponentProps<typeof ChatRow>) {
			const { message, completionCheckpoint } = props
			if (message.ask === "tool" && props.onBatchFileResponse) captureBatchResponse(props.onBatchFileResponse)
			return (
				<div data-testid="chat-row">
					{JSON.stringify(message)}
					{(message.ask === "auto_approval_max_req_reached" || message.autoApprovalDecision === "deny") && (
						<ChatRow {...props} />
					)}
					{((message.type === "say" && message.say === "completion_result") ||
						(message.type === "ask" && message.ask === "completion_result" && message.text)) &&
					completionCheckpoint ? (
						<div data-testid="completion-checkpoint-actions">
							<button type="button">chat:seeNewChanges.title</button>
							<button type="button">chat:restoreChanges.title</button>
						</div>
					) : null}
				</div>
			)
		},
	}
})

vi.mock("../AutoApproveMenu", () => ({
	default: () => null,
}))

vi.mock("react-virtuoso", () => ({
	Virtuoso: function MockVirtuoso({
		data,
		itemContent,
	}: {
		data: ClineMessage[]
		itemContent: (index: number, item: ClineMessage) => React.ReactNode
	}) {
		return (
			<div data-testid="virtuoso-item-list">
				{data.map((item, index) => (
					<div key={item.ts} data-testid={`virtuoso-item-${index}`}>
						{itemContent(index, item)}
					</div>
				))}
			</div>
		)
	},
}))

vi.mock("../../common/VersionIndicator", () => ({
	default: vi.fn(() => null),
}))

vi.mock("@src/components/welcome/RooTips", () => ({
	default: () => <div data-testid="roo-tips">Tips content</div>,
}))

vi.mock("@src/components/welcome/RooHero", () => ({
	default: () => <div data-testid="roo-hero">Hero content</div>,
}))

vi.mock("../common/TelemetryBanner", () => ({
	default: () => null,
}))

// The i18n mock returns the key itself, so button labels render as their keys.
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => key,
	}),
}))

vi.mock("react-i18next", () => ({
	Trans: ({ i18nKey, children }: { i18nKey: string; children?: React.ReactNode }) => <>{children || i18nKey}</>,
}))

const RUN_BUTTON_LABEL = "chat:runCommand.title"
const DENY_BUTTON_LABEL = "chat:reject.title"
const RESUME_BUTTON_LABEL = "chat:resumeTask.title"
const START_NEW_TASK_BUTTON_LABEL = "chat:startNewTask.title"
const SEE_NEW_CHANGES_BUTTON_LABEL = "chat:seeNewChanges.title"
const RESTORE_CHANGES_BUTTON_LABEL = "chat:restoreChanges.title"

const hydrateState = (
	clineMessages: ClineMessage[],
	taskLoopActive?: boolean,
	currentTaskId?: string,
	currentTaskInstanceId = "instance-a",
) => {
	window.postMessage(
		{
			type: "state",
			state: {
				version: "1.0.0",
				clineMessages,
				taskLoopActive,
				currentTaskId: currentTaskId ?? "a",
				currentTaskInstanceId,
				taskHistory: [],
				shouldShowAnnouncement: false,
				allowedCommands: [],
				alwaysAllowExecute: false,
				cloudIsAuthenticated: false,
				telemetrySetting: "enabled",
			},
		},
		"*",
	)
}

const target = { taskId: "a", taskInstanceId: "instance-a" }

const defaultProps: ChatViewProps = {
	isHidden: false,
	showAnnouncement: false,
	hideAnnouncement: () => {},
}

const renderChatView = (props: Partial<ChatViewProps> = {}) =>
	renderWithExtensionState(<ChatView {...defaultProps} {...props} />)

const askMessages = (ask: string): ClineMessage[] => [
	{ type: "say", say: "task", ts: 1, text: "Initial task" },
	{ type: "ask", ask, ts: 2, text: "echo hi", partial: false },
]

const commandAsk = (): ClineMessage[] => askMessages("command")

const answeredCommandAsk = (): ClineMessage[] => [
	{ type: "say", say: "task", ts: 1, text: "Initial task" },
	{ type: "ask", ask: "command", ts: 2, text: "echo hi", partial: false, isAnswered: true },
]

const completionAskWithoutCheckpoint = (): ClineMessage[] => [
	{ type: "say", say: "task", ts: 1, text: "Initial task" },
	{ type: "ask", ask: "completion_result", ts: 2, text: "Task complete", partial: false },
]

const completionAskWithCheckpoint = (): ClineMessage[] => [
	{ type: "say", say: "task", ts: 1, text: "Initial task" },
	{
		type: "say",
		say: "checkpoint_saved",
		ts: 2,
		text: "checkpoint-after-user-prompt",
		checkpoint: { suppressMessage: true },
	},
	{ type: "say", say: "completion_result", ts: 3, text: "Task complete" },
	{ type: "ask", ask: "completion_result", ts: 4, text: "", partial: false },
]

const askOnlyCompletionWithCheckpoint = (): ClineMessage[] => [
	{ type: "say", say: "task", ts: 1, text: "Initial task" },
	{
		type: "say",
		say: "checkpoint_saved",
		ts: 2,
		text: "checkpoint-after-user-prompt",
		checkpoint: { suppressMessage: true },
	},
	{ type: "ask", ask: "completion_result", ts: 3, text: "Task complete", partial: false },
]

describe("ChatView approval button behavior", () => {
	beforeEach(() => vi.clearAllMocks())

	describe("queued message segments", () => {
		const streaming = (): ClineMessage[] => [
			{ type: "say", say: "task", ts: 1, text: "Initial task" },
			{ type: "say", say: "text", ts: 2, text: "working", partial: true },
		]
		const fills = [
			{
				label: "generated",
				fill: () =>
					window.postMessage({ type: "invoke", invoke: "setChatBoxMessage", text: "ctx @/secret" }, "*"),
				value: "ctx @/secret",
				source: "generated",
			},
			{
				label: "typed",
				fill: () => fireEvent.input(screen.getByRole("textbox"), { target: { value: "use @/ok" } }),
				value: "use @/ok",
				source: "user",
			},
		] as const
		const queued = () => vi.mocked(vscode.postMessage).mock.calls.find(([m]) => m.type === "queueMessage")?.[0]
		const reply = (requestId: string | undefined, success: boolean) => {
			act(() => {
				window.dispatchEvent(
					new MessageEvent("message", {
						data: { type: "queueMessageResult", requestId, success },
					}),
				)
			})
		}

		it("confirms the displayed run after its first message and clears it on unmount", async () => {
			const view = renderChatView()
			await act(async () => hydrateState([], true))
			await screen.findByLabelText("chat:stop.title")
			expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "chatViewTask" }))
			await act(async () => hydrateState(streaming(), true))
			await waitFor(() => expect(vscode.postMessage).toHaveBeenCalledWith({ type: "chatViewTask", ...target }))
			view.unmount()
			expect(vscode.postMessage).toHaveBeenCalledWith({ type: "chatViewTask" })
		})

		it.each([
			[RUN_BUTTON_LABEL, "yesButtonClicked"],
			[DENY_BUTTON_LABEL, "noButtonClicked"],
		])("keeps a pending draft out of %s feedback", async (button, askResponse) => {
			renderChatView()
			await act(async () => hydrateState(streaming(), true))
			await screen.findByLabelText("chat:stop.title")
			const input = screen.getByRole("textbox")
			const text = "queued feedback"
			const images = ["data:image/png;base64,YQ=="]
			invoke("setChatBoxMessage", text, images)
			fireEvent.keyDown(input, { key: "Enter" })
			const draft = queued()
			expect(draft).toMatchObject({ requestId: expect.any(String), text, images })
			await act(async () => hydrateState(commandAsk(), true))
			fireEvent.click(await screen.findByText(button))
			const responses = vi.mocked(vscode.postMessage).mock.calls.filter(([m]) => m.type === "askResponse")
			expect(responses).toEqual([
				[{ type: "askResponse", ...target, askResponse, requestId: expect.any(String) }],
			])
			expect(input).toHaveValue(text)
			reply(draft?.requestId, true)
			expect(input).toHaveValue("")
		})

		it.each(["Enter", "Enqueue"])("keeps a rejected %s draft intact until a retry succeeds", async (action) => {
			renderChatView()
			await act(async () => hydrateState(streaming(), true))
			await screen.findByLabelText("chat:stop.title")
			const input = screen.getByRole("textbox")
			const text = "context @/image.png"
			const images = ["data:image/png;base64,YQ=="]
			invoke("setChatBoxMessage", text, images)
			const send = () =>
				action === "Enter"
					? fireEvent.keyDown(input, { key: "Enter" })
					: fireEvent.click(screen.getByRole("button", { name: "chat:enqueueMessage" }))
			send()
			const first = queued()
			expect(first).toMatchObject({ requestId: expect.any(String), text, images, taskInstanceId: "instance-a" })
			expect(input).toHaveValue(text)
			reply("unrelated", true)
			send()
			expect(vi.mocked(vscode.postMessage).mock.calls.filter(([m]) => m.type === "queueMessage")).toHaveLength(1)

			const restarted = streaming()
			restarted[1]!.text = "restarted"
			invoke("newChat")
			expect(input).toHaveValue(text)
			await act(async () => hydrateState(restarted, true, "a", "instance-b"))
			await screen.findByText(/restarted/)
			reply(first?.requestId, false)
			expect(input).toHaveValue(text)
			vi.mocked(vscode.postMessage).mockClear()
			send()
			const retry = queued()
			expect(retry).toMatchObject({
				text,
				images,
				segments: [{ text, source: "generated" }],
				taskInstanceId: "instance-b",
			})
			expect(retry?.requestId).not.toEqual(first?.requestId)
			reply(first?.requestId, true)
			expect(input).toHaveValue(text)
			reply(retry?.requestId, true)
			expect(input).toHaveValue("")
			expect(screen.queryByRole("button", { name: "chat:enqueueMessage" })).toBeNull()
		})

		it.each(["text", "images"])("keeps newer %s when an old queue request succeeds", async (edit) => {
			renderChatView()
			await act(async () => hydrateState(streaming(), true))
			await screen.findByLabelText("chat:stop.title")
			const input = screen.getByRole("textbox")
			fireEvent.input(input, { target: { value: "draft" } })
			fireEvent.keyDown(input, { key: "Enter" })
			const requestId = queued()?.requestId
			expect(requestId).toBeTruthy()
			const images = ["data:image/png;base64,YQ=="]
			if (edit === "text") {
				fireEvent.input(input, { target: { value: "revised" } })
			} else {
				act(() => {
					window.dispatchEvent(new MessageEvent("message", { data: { type: "selectedImages", images } }))
				})
			}
			reply(requestId, true)
			vi.mocked(vscode.postMessage).mockClear()
			fireEvent.keyDown(input, { key: "Enter" })
			expect(queued()).toMatchObject({
				text: edit === "text" ? "revised" : "draft",
				images: edit === "images" ? images : [],
			})
		})

		it("queues a draft after command output ends while the task loop is active", async () => {
			const ref = React.createRef<ChatViewRef>()
			renderWithExtensionState(<ChatView ref={ref} {...defaultProps} />)
			const messages: ClineMessage[] = [
				{ type: "say", say: "task", ts: 1, text: "Initial task" },
				{ type: "say", say: "api_req_started", ts: 2, text: '{"cost":1}' },
				{ type: "ask", ask: "command_output", ts: 3, text: "Running" },
			]
			await act(async () => hydrateState(messages, true))
			await screen.findByText("chat:proceedWhileRunning.title")
			await act(async () =>
				hydrateState([...messages, { type: "say", say: "command_output", ts: 4, text: "Done" }], true),
			)
			await screen.findByLabelText("chat:stop.title")
			expect(screen.queryByText("chat:proceedWhileRunning.title")).toBeNull()

			const text = "Run the tests"
			fireEvent.input(screen.getByRole("textbox"), { target: { value: text } })
			await act(async () => ref.current!.acceptInput())
			expect(queued()).toEqual({
				type: "queueMessage",
				requestId: expect.any(String),
				taskId: "a",
				taskInstanceId: "instance-a",
				text,
				images: [],
				segments: [{ text, source: "user" }],
			})
			expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "askResponse" }))
		})

		it.each(fills)("the enqueue button sends $label text with its source", async ({ fill, value, source }) => {
			renderChatView()
			await act(async () => hydrateState(streaming()))
			await act(async () => {
				fill()
			})
			await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue(value))
			await act(async () => {
				fireEvent.click(await screen.findByRole("button", { name: "chat:enqueueMessage" }))
			})

			expect(queued()).toMatchObject({ text: value, segments: [{ text: value, source }] })
		})

		it.each(fills)(
			"acceptInput during command_output sends $label text with its source",
			async ({ fill, value, source }) => {
				const ref = React.createRef<ChatViewRef>()
				renderWithExtensionState(<ChatView ref={ref} {...defaultProps} />)
				await act(async () => hydrateState(askMessages("command_output")))
				await act(async () => {
					fill()
				})
				await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue(value))
				await act(async () => {
					ref.current!.acceptInput()
				})

				expect(queued()).toMatchObject({ text: value, segments: [{ text: value, source }] })
			},
		)
	})

	it("shows Run/Deny buttons for a command ask that requires manual approval", async () => {
		const { queryByText } = renderChatView()

		await act(async () => {
			hydrateState(commandAsk())
		})

		await waitFor(() => {
			expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument()
			expect(queryByText(DENY_BUTTON_LABEL)).toBeInTheDocument()
		})
	})

	it("routes per-file decisions to the run that requested the batch", async () => {
		renderChatView()
		const batchFiles = [
			{ key: "a", path: "a.ts" },
			{ key: "b", path: "b.ts" },
		]
		await act(async () =>
			hydrateState(
				[
					{ type: "say", say: "task", ts: 1, text: "Read files" },
					{ type: "ask", ask: "tool", ts: 2, text: JSON.stringify({ tool: "readFile", batchFiles }) },
				],
				true,
			),
		)
		await screen.findByText("chat:read-batch.approve.title")
		const respond = captureBatchResponse.mock.lastCall?.[0]
		expect(respond).toBeDefined()
		const decisions = { a: true, b: false }
		respond?.(decisions)
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "askResponse",
			...target,
			askResponse: "objectResponse",
			text: JSON.stringify(decisions),
			requestId: expect.any(String),
		})
	})

	function invoke(
		invoke: "sendMessage" | "setChatBoxMessage" | "primaryButtonClick" | "secondaryButtonClick" | "newChat",
		text?: string,
		images?: string[],
		run?: typeof target,
	) {
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", { data: { type: "invoke", invoke, text, images, ...run } }),
			)
		})
	}

	it.each([undefined, { ...target, taskId: "other" }, { ...target, taskInstanceId: "previous" }])(
		"ignores API sends that do not target the displayed run: %o",
		async (run) => {
			renderChatView()
			await act(async () => hydrateState(commandAsk(), true))
			await screen.findByText(RUN_BUTTON_LABEL)
			vi.mocked(vscode.postMessage).mockClear()
			invoke("sendMessage", "answer", [], run)
			expect(vscode.postMessage).not.toHaveBeenCalled()
			expect(screen.getByText(RUN_BUTTON_LABEL)).toBeEnabled()
		},
	)

	it("does not turn a late API reply into a new task", () => {
		renderChatView()
		invoke("sendMessage", "answer", [], target)
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "newTask" }))
	})

	it("starts a task for an unscoped API send when no run is displayed", () => {
		renderChatView()
		invoke("sendMessage", "new request")
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ type: "newTask", text: "new request" }),
		)
	})

	function requestRoute(run = target) {
		const data = { type: "apiMessageRouteRequest", requestId: "api-1", ...run }
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { data }))
		})
	}

	it.each([
		{ ...target, taskId: "other" },
		{ ...target, taskInstanceId: "previous" },
	])("refuses an API route for a different run: %o", async (run) => {
		renderChatView()
		await act(async () => hydrateState(commandAsk(), true))
		await screen.findByText(RUN_BUTTON_LABEL)
		requestRoute(run)
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "apiMessageRoute",
			requestId: "api-1",
			...run,
			apiMessageRoute: "refuse",
		})
		expect(screen.getByText(RUN_BUTTON_LABEL)).toBeEnabled()
	})

	it("requests queue delivery during a turn without clearing the draft", async () => {
		renderChatView()
		await act(async () => hydrateState([{ type: "say", say: "task", ts: 1, text: "In progress" }], true))
		await screen.findByLabelText("chat:stop.title")
		const input = screen.getByRole("textbox")
		fireEvent.input(input, { target: { value: "draft" } })
		requestRoute()
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "apiMessageRoute",
			requestId: "api-1",
			...target,
			apiMessageRoute: "queue",
		})
		expect(input).toHaveValue("draft")
	})

	it.each([true, false])("routes API feedback for a confirmed command with isProtected=%s", async (isProtected) => {
		renderChatView()
		const messages = commandAsk()
		messages[1]!.isProtected = isProtected
		await act(async () => hydrateState(messages, true))
		await screen.findByText(RUN_BUTTON_LABEL)
		const composer = screen.getByRole("textbox")
		fireEvent.input(composer, { target: { value: "my draft" } })
		vi.mocked(vscode.postMessage).mockClear()
		requestRoute()
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "apiMessageRoute",
			requestId: "api-1",
			...target,
			apiMessageRoute: "feedback",
		})
		expect(vscode.postMessage).toHaveBeenCalledTimes(1)
		expect(composer).toHaveValue("my draft")
		expect(screen.getByText(RUN_BUTTON_LABEL)).toBeEnabled()
		const data = { type: "askResponseResult", ...target, requestId: "api-1", success: true }
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { data }))
		})
		expect(screen.queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
		expect(composer).toHaveValue("my draft")
	})

	it.each([false, true])(
		"sends inserted images in order with an existing selection: %s",
		async (hasSelectedImage) => {
			renderChatView()
			const composer = screen.getByRole("textbox")
			fireEvent.input(composer, { target: { value: "my response" } })
			const selected = "data:image/png;base64,c2VsZWN0ZWQ="
			const inserted = "data:image/png;base64,aW5zZXJ0ZWQ="
			if (hasSelectedImage) {
				act(() => {
					window.dispatchEvent(
						new MessageEvent("message", { data: { type: "selectedImages", images: [selected] } }),
					)
				})
			}
			invoke("setChatBoxMessage", "editor context", [inserted])
			fireEvent.keyDown(composer, { key: "Enter" })
			expect(vscode.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "newTask",
					text: "my response editor context",
					images: hasSelectedImage ? [selected, inserted] : [inserted],
				}),
			)
		},
	)

	it.each([true, false])("keeps a send received before registration across creation success=%s", (success) => {
		renderChatView()
		invoke("setChatBoxMessage", "first")
		const input = screen.getByRole("textbox")
		fireEvent.keyDown(input, { key: "Enter" })
		const images = ["data:image/png;base64,YQ=="]
		invoke("sendMessage", "next", images)
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { data: { type: "invoke", invoke: "newChat", success } }))
		})
		expect(input).toHaveValue("next")
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "queueMessage" }))
		if (!success) {
			fireEvent.keyDown(input, { key: "Enter" })
			expect(vscode.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({ type: "newTask", text: "next", images }),
			)
		}
	})

	it("shows disabled Stop until the submitted task has both identifiers", async () => {
		renderChatView()
		invoke("setChatBoxMessage", "first")
		fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
		const stop = screen.getByLabelText("chat:stop.title")
		expect(stop).toBeDisabled()
		fireEvent.click(stop)
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "cancelTask" }))
		const messages: ClineMessage[] = [{ type: "say", say: "task", ts: 1, text: "first" }]
		await act(async () => hydrateState(messages, false, "a", ""))
		await screen.findByText(/first/)
		invoke("setChatBoxMessage", "next")
		expect(screen.queryByRole("button", { name: "chat:enqueueMessage" })).toBeNull()
		fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
		expect(screen.getByRole("textbox")).toHaveValue("next")
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "queueMessage" }))
		expect(screen.getByLabelText("chat:stop.title")).toBeDisabled()
		await act(async () => hydrateState(messages, true))
		await waitFor(() => expect(screen.getByLabelText("chat:stop.title")).toBeEnabled())
	})

	it("keeps Stop available until the host accepts cancellation of this pending run", async () => {
		renderChatView()
		invoke("setChatBoxMessage", "first")
		fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
		await act(async () => hydrateState([{ type: "say", say: "task", ts: 1, text: "first" }], false))
		await screen.findByText(/first/)
		const reply = (success: boolean, taskInstanceId = target.taskInstanceId) =>
			act(() => {
				window.dispatchEvent(
					new MessageEvent("message", {
						data: { type: "cancelTaskResult", ...target, taskInstanceId, success },
					}),
				)
			})
		fireEvent.click(screen.getByLabelText("chat:stop.title"))
		reply(false)
		reply(true, "previous")
		expect(screen.getByLabelText("chat:stop.title")).toBeEnabled()
		fireEvent.click(screen.getByLabelText("chat:stop.title"))
		reply(true)
		expect(screen.queryByLabelText("chat:stop.title")).toBeNull()
	})

	it.each(["Stop", "external clear"])(
		"allows a new task after %s before the loop starts without a second reset",
		async (source) => {
			renderChatView()
			invoke("setChatBoxMessage", "first")
			fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
			await act(async () => hydrateState([{ type: "say", say: "task", ts: 1, text: "first" }], false))
			await screen.findByText(/first/)
			act(() => {
				window.dispatchEvent(
					new MessageEvent("message", { data: { type: "invoke", invoke: "newChat", success: true } }),
				)
			})
			expect(screen.getByLabelText("chat:stop.title")).toBeEnabled()
			if (source === "Stop") {
				fireEvent.click(screen.getByLabelText("chat:stop.title"))
				expect(vscode.postMessage).toHaveBeenCalledWith({
					type: "cancelTask",
					taskId: "a",
					taskInstanceId: "instance-a",
				})
			}
			await act(async () => hydrateState([], false, "", ""))
			await waitFor(() => expect(screen.queryByText(/first/)).toBeNull())
			expect(screen.queryByLabelText("chat:stop.title")).toBeNull()
			invoke("setChatBoxMessage", "retry")
			fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
			expect(vscode.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "newTask", text: "retry" }))
		},
	)

	it("starts another new task after creation fails without a state update", () => {
		renderChatView()
		for (const text of ["first", "retry"]) {
			invoke("setChatBoxMessage", text)
			fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
			expect(vscode.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({ type: "newTask", text, images: [] }),
			)
			invoke("setChatBoxMessage", "discard me", ["data:image/png;base64,YQ=="])
			expect(screen.getByRole("textbox")).toHaveValue("discard me")
			invoke("newChat")
			expect(screen.getByRole("textbox")).toHaveValue("")
			expect(screen.queryByLabelText("chat:stop.title")).toBeNull()
		}
	})

	it("keeps the composer image limit when the extension adds multiple attachments", () => {
		renderChatView()
		const selected = Array.from(
			{ length: MAX_IMAGES_PER_MESSAGE - 1 },
			(_, index) => "data:image/png;base64," + btoa("selected-" + index),
		)
		const first = "data:image/png;base64," + btoa("first")
		const excess = "data:image/png;base64," + btoa("excess")
		invoke("setChatBoxMessage", "selected", selected)
		invoke("setChatBoxMessage", "inserted", [first, excess])
		fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "newTask",
				text: "selected inserted",
				images: [...selected, first],
			}),
		)
	})

	it("appends generated context to the current draft before approving from the extension", async () => {
		renderChatView()
		await act(async () => hydrateState(commandAsk()))
		await screen.findByText(RUN_BUTTON_LABEL)
		fireEvent.input(screen.getByRole("textbox"), { target: { value: "my request" } })
		invoke("setChatBoxMessage", "editor context")
		expect(screen.getByRole("textbox")).toHaveValue("my request editor context")
		invoke("primaryButtonClick", "my request editor context")
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "askResponse",
				askResponse: "yesButtonClicked",
				segments: [
					{ text: "my request", source: "user" },
					{ text: " editor context", source: "generated" },
				],
			}),
		)
	})

	it.each([
		["primaryButtonClick", "continue"],
		["secondaryButtonClick", "abort"],
	] as const)("handles %s from the extension for a running command", async (action, terminalOperation) => {
		renderChatView()
		await act(async () => hydrateState(askMessages("command_output")))
		await screen.findByText("chat:proceedWhileRunning.title")
		invoke(action)
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "terminalOperation", terminalOperation })
	})

	it.each([
		["command", RUN_BUTTON_LABEL, "primaryButtonClick", "yesButtonClicked"],
		["command", DENY_BUTTON_LABEL, "secondaryButtonClick", "noButtonClicked"],
		["resume_task", RESUME_BUTTON_LABEL, "primaryButtonClick", "yesButtonClicked"],
	] as const)("handles %s with empty feedback using %s", async (ask, button, action, askResponse) => {
		renderChatView()
		await act(async () => hydrateState(askMessages(ask)))
		await screen.findByText(button)
		invoke(action)
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "askResponse",
			...target,
			askResponse,
			requestId: expect.any(String),
		})
	})

	it("allows Stop for a streaming host without loop or instance fields", async () => {
		renderChatView()
		window.postMessage(
			{
				type: "state",
				state: {
					currentTaskId: "legacy",
					clineMessages: [
						{ type: "say", say: "task", ts: 1, text: "Initial task" },
						{ type: "say", say: "text", ts: 2, text: "still writing", partial: true },
					],
				},
			},
			"*",
		)
		fireEvent.click(await screen.findByLabelText("chat:stop.title"))
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ type: "cancelTask", taskId: "legacy" }),
		)
	})

	it("cancels streaming when the extension invokes the secondary action", async () => {
		renderChatView()
		await act(async () =>
			hydrateState([
				{ type: "say", say: "task", ts: 1, text: "Initial task" },
				{ type: "say", say: "text", ts: 2, text: "still writing", partial: true },
			]),
		)
		await screen.findByRole("button", { name: "chat:stop.title" })
		invoke("secondaryButtonClick")
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "cancelTask",
			taskId: "a",
			taskInstanceId: "instance-a",
		})
	})

	it("starts a new task when the extension rejects a resume prompt", async () => {
		renderChatView()
		await act(async () => hydrateState(askMessages("resume_task")))
		await screen.findByText(RESUME_BUTTON_LABEL)
		invoke("secondaryButtonClick")
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "clearTask" })
	})

	it("starts a new task from a completed-task prompt", async () => {
		renderChatView()
		await act(async () => hydrateState(askMessages("resume_completed_task")))
		await screen.findByText(START_NEW_TASK_BUTTON_LABEL)
		invoke("primaryButtonClick")
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "clearTask" })
	})

	describe("approval feedback segments", () => {
		it.each([RUN_BUTTON_LABEL, DENY_BUTTON_LABEL, "Enter"])(
			"preserves rejected %s feedback and clears only an accepted retry",
			async (action) => {
				renderChatView()
				await act(async () => hydrateState(commandAsk(), true))
				await screen.findByText(RUN_BUTTON_LABEL)
				const input = screen.getByRole("textbox")
				const images = ["data:image/png;base64,YQ=="]
				invoke("setChatBoxMessage", "", images)
				fireEvent.input(input, { target: { value: "feedback" } })
				const send = () => {
					vi.mocked(vscode.postMessage).mockClear()
					if (action === "Enter") fireEvent.keyDown(input, { key: "Enter" })
					else fireEvent.click(screen.getByText(action))
					const response = vi
						.mocked(vscode.postMessage)
						.mock.calls.find(([m]) => m.type === "askResponse")?.[0]
					expect(response).toMatchObject({ requestId: expect.any(String), text: "feedback", images })
					return response?.requestId
				}
				const reply = (requestId: string | undefined, success: boolean) =>
					act(() => {
						window.dispatchEvent(
							new MessageEvent("message", { data: { type: "askResponseResult", requestId, success } }),
						)
					})
				const first = send()
				expect(input).toHaveValue("feedback")
				reply(first, false)
				expect(screen.getByText(RUN_BUTTON_LABEL)).toBeEnabled()
				const retry = send()
				reply(first, true)
				expect(input).toHaveValue("feedback")
				reply(retry, true)
				expect(input).toHaveValue("")
			},
		)

		it.each([true, false])(
			"keeps edits after a run change when the old approval returns success=%s",
			async (success) => {
				renderChatView()
				await act(async () => hydrateState(commandAsk(), true))
				const run = await screen.findByText(RUN_BUTTON_LABEL)
				const input = screen.getByRole("textbox")
				fireEvent.input(input, { target: { value: "feedback" } })
				fireEvent.click(run)
				const requestId = vi
					.mocked(vscode.postMessage)
					.mock.calls.find(([m]) => m.type === "askResponse")?.[0].requestId
				expect(requestId).toBeTruthy()
				await act(async () =>
					hydrateState([{ type: "say", say: "task", ts: 3, text: "restarted" }], true, "a", "instance-b"),
				)
				await screen.findByText(/restarted/)
				expect(input).toHaveValue("feedback")
				fireEvent.input(input, { target: { value: "updated" } })
				act(() => {
					window.dispatchEvent(
						new MessageEvent("message", { data: { type: "askResponseResult", requestId, success } }),
					)
				})
				expect(input).toHaveValue("updated")
				expect(screen.queryByText(RUN_BUTTON_LABEL)).toBeNull()
			},
		)

		const typed = async (input: HTMLElement) => {
			fireEvent.input(input, { target: { value: "use @/ok" } })
		}
		// The extension fills the box with text that has no user segments.
		const generated = async () => {
			window.postMessage({ type: "invoke", invoke: "setChatBoxMessage", text: "ctx @/secret" }, "*")
		}

		it.each([
			{ ask: "command", button: RUN_BUTTON_LABEL, askResponse: "yesButtonClicked" },
			{ ask: "command", button: DENY_BUTTON_LABEL, askResponse: "noButtonClicked" },
			{ ask: "resume_task", button: RESUME_BUTTON_LABEL, askResponse: "yesButtonClicked" },
		])("sends user segments for typed text with $ask $askResponse", async ({ ask, button, askResponse }) => {
			const { getByText, getByRole } = renderChatView()

			await act(async () => {
				hydrateState(askMessages(ask))
			})
			await waitFor(() => expect(getByText(button)).toBeInTheDocument())

			await act(async () => {
				await typed(getByRole("textbox"))
			})
			await act(async () => {
				fireEvent.click(getByText(button))
			})

			expect(vscode.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "askResponse",
					askResponse,
					text: "use @/ok",
					segments: [{ text: "use @/ok", source: "user" }],
				}),
			)
		})

		it.each([
			{ ask: "command", button: RUN_BUTTON_LABEL, askResponse: "yesButtonClicked" },
			{ ask: "command", button: DENY_BUTTON_LABEL, askResponse: "noButtonClicked" },
			{ ask: "resume_task", button: RESUME_BUTTON_LABEL, askResponse: "yesButtonClicked" },
		])("keeps generated text generated with $ask $askResponse", async ({ ask, button, askResponse }) => {
			const { getByText, getByRole } = renderChatView()

			await act(async () => {
				hydrateState(askMessages(ask))
			})
			await waitFor(() => expect(getByText(button)).toBeInTheDocument())

			await act(async () => {
				await generated()
			})
			await waitFor(() => expect(getByRole("textbox")).toHaveValue("ctx @/secret"))
			await act(async () => {
				fireEvent.click(getByText(button))
			})

			expect(vscode.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "askResponse",
					askResponse,
					text: "ctx @/secret",
					segments: [{ text: "ctx @/secret", source: "generated" }],
				}),
			)
		})

		it("keeps generated text generated after the user deletes it and undoes", async () => {
			const { getByText, getByRole } = renderChatView()

			await act(async () => {
				hydrateState(askMessages("command"))
			})
			await waitFor(() => expect(getByText(RUN_BUTTON_LABEL)).toBeInTheDocument())

			await act(async () => {
				await generated()
			})
			await waitFor(() => expect(getByRole("textbox")).toHaveValue("ctx @/secret"))
			await act(async () => {
				fireEvent.input(getByRole("textbox"), { target: { value: "" }, inputType: "deleteContentBackward" })
			})
			await act(async () => {
				fireEvent.input(getByRole("textbox"), {
					target: { value: "ctx @/secret" },
					inputType: "historyUndo",
				})
			})
			await act(async () => {
				fireEvent.click(getByText(RUN_BUTTON_LABEL))
			})

			expect(vscode.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "askResponse",
					text: "ctx @/secret",
					segments: [{ text: "ctx @/secret", source: "generated" }],
				}),
			)
		})
	})

	it.each([
		["command", "echo hi", RUN_BUTTON_LABEL],
		[
			"use_mcp_server",
			JSON.stringify({ type: "use_mcp_tool", serverName: "docs", toolName: "search" }),
			"chat:approve.title",
		],
		["tool", JSON.stringify({ tool: "readFile", path: "a.ts" }), "chat:approve.title"],
		["tool", JSON.stringify({ tool: "appliedDiff", path: "a.ts" }), "chat:save.title"],
	])("keeps Stop through partial and auto-approved %s %s", async (ask, text, label) => {
		renderChatView()
		const show = (partial: boolean) =>
			hydrateState(
				[
					{ type: "say", say: "task", ts: 1, text: "Initial task" },
					{ type: "say", say: "api_req_started", ts: 2, text: partial ? "{}" : '{"cost":0}' },
					{ type: "ask", ask, ts: 3, text, partial, isAnswered: !partial },
				],
				true,
			)
		for (const partial of [true, false]) {
			await act(async () => show(partial))
			expect(await screen.findByLabelText("chat:stop.title")).toBeInTheDocument()
			expect(screen.queryByText(label)).not.toBeInTheDocument()
			expect(screen.queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
		}
		fireEvent.click(screen.getByLabelText("chat:stop.title"))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "cancelTask",
			taskId: "a",
			taskInstanceId: "instance-a",
		})
	})

	it.each([
		["command", "echo hi", RUN_BUTTON_LABEL],
		[
			"use_mcp_server",
			JSON.stringify({ type: "use_mcp_tool", serverName: "docs", toolName: "search" }),
			"chat:approve.title",
		],
		["tool", JSON.stringify({ tool: "readFile", path: "a.ts" }), "chat:approve.title"],
	])(
		"clears %s approval buttons when a partial preview becomes answered without replaying",
		async (ask, text, label) => {
			renderChatView()
			const show = (partial: boolean) =>
				hydrateState(
					[
						{ type: "say", say: "task", ts: 1, text: "Initial task" },
						{ type: "say", say: "api_req_started", ts: 2, text: partial ? "{}" : '{"cost":0}' },
						{ type: "ask", ask, ts: 3, text, partial, isAnswered: !partial },
					],
					true,
				)
			await act(async () => show(true))
			expect(await screen.findByLabelText("chat:stop.title")).toBeInTheDocument()
			expect(screen.queryByText(label)).not.toBeInTheDocument()
			expect(screen.queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()

			vi.mocked(vscode.postMessage).mockClear()
			await act(async () => show(false))
			expect(await screen.findByLabelText("chat:stop.title")).toBeInTheDocument()
			expect(screen.queryByText(label)).not.toBeInTheDocument()
			expect(screen.queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
			// The answered ask must not replay the earlier automatic decision.
			const responses = vi
				.mocked(vscode.postMessage)
				.mock.calls.filter(([message]) => message.type === "askResponse")
			expect(responses).toHaveLength(0)
		},
	)

	it.each([
		["command", "echo hi", RUN_BUTTON_LABEL],
		[
			"use_mcp_server",
			JSON.stringify({ type: "use_mcp_tool", serverName: "docs", toolName: "search" }),
			"chat:approve.title",
		],
		["tool", JSON.stringify({ tool: "readFile", path: "a.ts" }), "chat:approve.title"],
	])("shows approval buttons for a complete unanswered %s ask", async (ask, text, label) => {
		renderChatView()
		await act(async () =>
			hydrateState(
				[
					{ type: "say", say: "task", ts: 1, text: "Initial task" },
					{ type: "ask", ask, ts: 2, text, partial: false },
				],
				true,
			),
		)
		expect(await screen.findByText(label)).toBeInTheDocument()
		expect(screen.getByText(DENY_BUTTON_LABEL)).toBeEnabled()
	})

	it("does not simulate Stop for an absent secondary button after streaming", async () => {
		renderChatView()
		await act(async () =>
			hydrateState(
				[
					{ type: "say", say: "task", ts: 1 },
					{ type: "say", say: "api_req_started", ts: 2, text: '{"cost":1}' },
					{ type: "ask", ask: "tool", ts: 3, text: '{"tool":"readFile","path":"a"}', isAnswered: true },
				],
				true,
			),
		)
		await screen.findByLabelText("chat:stop.title")
		invoke("secondaryButtonClick")
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "cancelTask" }))
	})

	it("keeps Stop while a result is displayed before the completion prompt", async () => {
		renderChatView()
		await act(async () =>
			hydrateState(
				[
					{ type: "say", say: "task", ts: 1 },
					{ type: "say", say: "api_req_started", ts: 2, text: "{}" },
					{ type: "say", say: "completion_result", ts: 3, text: "Done", partial: false },
				],
				true,
			),
		)
		expect(await screen.findByLabelText("chat:stop.title")).toBeEnabled()
	})

	it.each([
		["request", '{"count":5}', "ask.autoApprovedRequestLimitReached"],
		["cost", '{"count":5,"type":"cost"}', "ask.autoApprovedCostLimitReached"],
	])("keeps the %s limit pending across a checkpoint and command output until approval", async (_, text, key) => {
		renderChatView()
		const messages: ClineMessage[] = [
			{ type: "say", say: "task", ts: 1 },
			{ type: "say", say: "api_req_started", ts: 2, text: "{}" },
		]
		await act(async () => hydrateState(messages, true))
		await screen.findByLabelText("chat:stop.title")
		const pending: ClineMessage[] = [
			...messages,
			{ type: "ask", ask: "auto_approval_max_req_reached", ts: 3, text },
		]
		await act(async () => hydrateState(pending, true))
		await screen.findByText(`${key}.button`)
		expect(screen.queryByLabelText("chat:stop.title")).toBeNull()

		await act(async () =>
			hydrateState(
				[
					...pending,
					{ type: "say", say: "checkpoint_saved", ts: 4, text: "abc" },
					{ type: "say", say: "command_output", ts: 5, text: "background output" },
				],
				true,
			),
		)
		await screen.findByText(/checkpoint_saved/)
		expect(screen.getByText(`${key}.title`)).toBeInTheDocument()
		expect(screen.queryByLabelText("chat:stop.title")).toBeNull()
		fireEvent.click(screen.getByText(`${key}.button`))
		const responses = vi.mocked(vscode.postMessage).mock.calls.filter(([message]) => message.type === "askResponse")
		expect(responses).toEqual([
			[{ type: "askResponse", ...target, askResponse: "yesButtonClicked", requestId: expect.any(String) }],
		])
		expect(await screen.findByLabelText("chat:stop.title")).toBeEnabled()
		expect(screen.queryByText(`${key}.button`)).toBeNull()
	})

	it.each([
		["completed task prompt", { type: "ask", ask: "resume_completed_task", text: "" }],
		["answered completion", { type: "ask", ask: "completion_result", text: "", isAnswered: true }],
		["completion prompt", { type: "ask", ask: "completion_result", text: "" }],
	] as const)("hides Stop on a %s while the loop is still active", async (_label, result) => {
		renderChatView()
		const task: ClineMessage = { type: "say", say: "task", ts: 1, text: "Initial task" }
		const partial: ClineMessage = { type: "say", say: "completion_result", ts: 2, text: "Do", partial: true }
		await act(async () => hydrateState([task, partial], true, "a"))
		expect(await screen.findByLabelText("chat:stop.title")).toBeInTheDocument()

		const completed: ClineMessage[] = [task, { ...result, ts: 2, partial: false }]
		await act(async () => hydrateState(completed, true, "a"))
		await waitFor(() => expect(screen.queryByLabelText("chat:stop.title")).toBeNull())

		const next: ClineMessage = { type: "say", say: "api_req_started", ts: 3, text: "{}" }
		await act(async () => hydrateState([...completed, next], true, "a"))
		expect(await screen.findByLabelText("chat:stop.title")).toBeInTheDocument()
	})

	it("hides Stop while Proceed and Kill are available", async () => {
		renderChatView()
		const messages: ClineMessage[] = [
			...answeredCommandAsk(),
			{ type: "ask", ask: "command_output", ts: 3, text: "Running" },
		]
		await act(async () => hydrateState(messages, true, "a"))
		await screen.findByText("chat:proceedWhileRunning.title")
		expect(screen.getByText("chat:killCommand.title")).toBeInTheDocument()
		expect(screen.queryByLabelText("chat:stop.title")).toBeNull()
	})

	it.each(["mcp_server_request_started", "mcp_server_response"])(
		"clears MCP approval controls when an external approval leads to %s",
		async (say) => {
			renderChatView()
			const messages = askMessages("use_mcp_server")
			await act(async () => hydrateState(messages, true, "a"))
			await screen.findByText("chat:approve.title")
			await act(async () => hydrateState([...messages, { type: "say", say, ts: 3 }], true, "a"))
			await screen.findByLabelText("chat:stop.title")
			expect(screen.queryByText("chat:approve.title")).toBeNull()
			expect(screen.queryByText(DENY_BUTTON_LABEL)).toBeNull()
		},
	)

	it.each(["mcp_server_request_started", "mcp_server_response"])(
		"keeps a pending command approval usable after %s",
		async (say) => {
			renderChatView()
			const messages = commandAsk()
			await act(async () => hydrateState(messages, true, "a"))
			await screen.findByText(RUN_BUTTON_LABEL)

			// Wait for the posted state before checking controls that were already visible.
			await act(async () => {
				const delivered = new Promise<void>((resolve) =>
					window.addEventListener("message", () => resolve(), { once: true }),
				)
				hydrateState([...messages, { type: "say", say, ts: 3 }], true, "a")
				await delivered
			})

			expect(screen.getByText(DENY_BUTTON_LABEL)).toBeEnabled()
			expect(screen.queryByLabelText("chat:stop.title")).toBeNull()
			fireEvent.click(screen.getByText(RUN_BUTTON_LABEL))
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "askResponse",
				...target,
				askResponse: "yesButtonClicked",
				requestId: expect.any(String),
			})
		},
	)

	it("shows Stop after external approval and on remount before any command output", async () => {
		const view = renderChatView()
		await act(async () => hydrateState(commandAsk(), true, "a"))
		expect(await screen.findByText(RUN_BUTTON_LABEL)).toBeEnabled()

		const answered = answeredCommandAsk()
		window.postMessage({ type: "messageUpdated", clineMessage: answered[1] }, "*")

		const expectRunning = async () => {
			expect(await screen.findByLabelText("chat:stop.title")).toBeInTheDocument()
			expect(screen.queryByText(RUN_BUTTON_LABEL)).toBeNull()
			expect(screen.queryByText(DENY_BUTTON_LABEL)).toBeNull()
		}
		await expectRunning()

		view.unmount()
		renderChatView()
		await act(async () => hydrateState(answered, true, "a"))
		await expectRunning()
	})

	it("restores Stop after manual approval and clears it on a task switch", async () => {
		renderChatView()
		await act(async () => hydrateState(commandAsk(), true, "a"))
		const run = await screen.findByText(RUN_BUTTON_LABEL)
		expect(screen.queryByLabelText("chat:stop.title")).not.toBeInTheDocument()
		fireEvent.click(run)
		expect(await screen.findByLabelText("chat:stop.title")).toBeInTheDocument()
		await act(async () => hydrateState([{ type: "say", say: "task", ts: 4, text: "Other" }], false, "b"))
		await waitFor(() => expect(screen.queryByLabelText("chat:stop.title")).not.toBeInTheDocument())
	})

	it.each(["api_req_rate_limit_wait", "api_req_retry_delayed"])("keeps Stop during %s", async (say) => {
		renderChatView()
		await act(async () =>
			hydrateState(
				[
					{ type: "say", say: "task", ts: 1, text: "Initial task" },
					{ type: "say", say: "api_req_started", ts: 2, text: '{"cost":1}' },
					{ type: "say", say, ts: 3, text: "5" },
				],
				true,
			),
		)
		expect(await screen.findByLabelText("chat:stop.title")).toBeInTheDocument()
	})

	it("never shows Run/Deny buttons when the command ask is already answered (auto-approved)", async () => {
		const { queryByText } = renderChatView()

		await act(async () => {
			hydrateState(answeredCommandAsk())
		})

		// isAnswered:true on the message means the ask was resolved before the
		// webview rendered it -- buttons must never appear.
		await waitFor(() => {
			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
			expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
		})

		// No askResponse should have been sent, since the backend already responded.
		const askResponseCalls = (vscode.postMessage as ReturnType<typeof vi.fn>).mock.calls.filter(
			([msg]) => msg?.type === "askResponse",
		)
		expect(askResponseCalls).toHaveLength(0)
	})

	it("shows Kilo-style completion checkpoint actions inline when a latest-prompt checkpoint is available", async () => {
		const { queryByText, queryByTestId } = renderChatView()

		await act(async () => {
			hydrateState(completionAskWithCheckpoint())
		})

		await waitFor(() => {
			expect(queryByTestId("completion-checkpoint-actions")).toBeInTheDocument()
			expect(queryByText(SEE_NEW_CHANGES_BUTTON_LABEL)).toBeInTheDocument()
			expect(queryByText(RESTORE_CHANGES_BUTTON_LABEL)).toBeInTheDocument()
			expect(queryByText(START_NEW_TASK_BUTTON_LABEL)).toBeInTheDocument()
		})
	})

	it("shows inline checkpoint actions for ask-only completion rows with text", async () => {
		const { queryByText, queryByTestId } = renderChatView()

		await act(async () => {
			hydrateState(askOnlyCompletionWithCheckpoint())
		})

		await waitFor(() => {
			expect(queryByTestId("completion-checkpoint-actions")).toBeInTheDocument()
			expect(queryByText(SEE_NEW_CHANGES_BUTTON_LABEL)).toBeInTheDocument()
			expect(queryByText(RESTORE_CHANGES_BUTTON_LABEL)).toBeInTheDocument()
		})
	})

	it("keeps Start New Task for completion results without a latest-prompt checkpoint", async () => {
		const { queryByText } = renderChatView()

		await act(async () => {
			hydrateState(completionAskWithoutCheckpoint())
		})

		await waitFor(() => {
			expect(queryByText(START_NEW_TASK_BUTTON_LABEL)).toBeInTheDocument()
			expect(queryByText(SEE_NEW_CHANGES_BUTTON_LABEL)).not.toBeInTheDocument()
			expect(queryByText(RESTORE_CHANGES_BUTTON_LABEL)).not.toBeInTheDocument()
		})
	})

	it("keeps Start New Task as the bottom completion action even when inline checkpoint actions are available", async () => {
		const { getByText } = renderChatView()

		await act(async () => {
			hydrateState(completionAskWithCheckpoint())
		})

		await waitFor(() => {
			expect(getByText(START_NEW_TASK_BUTTON_LABEL)).toBeInTheDocument()
		})

		fireEvent.click(getByText(START_NEW_TASK_BUTTON_LABEL))
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "clearTask" })
	})
})
