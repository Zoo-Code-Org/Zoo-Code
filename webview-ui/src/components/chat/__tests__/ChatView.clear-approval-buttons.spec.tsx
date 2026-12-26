// pnpm --filter @roo-code/vscode-webview test src/components/chat/__tests__/ChatView.clear-approval-buttons.spec.tsx

import React from "react"
import type { ReturnedDraft } from "@roo-code/types"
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

vi.mock("../ProgressIndicator", () => ({ ProgressIndicator: () => <div data-testid="tool-progress" /> }))

vi.mock("../ChatRow", () => ({
	default: function MockChatRow({
		toolProgress,
		message,
		completionCheckpoint,
	}: {
		toolProgress?: React.ReactNode
		message: ClineMessage
		completionCheckpoint?: { ts: number; commitHash: string }
	}) {
		return (
			<div data-testid="chat-row">
				{toolProgress}
				{JSON.stringify(message)}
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
}))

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

const hydrateState = (clineMessages: ClineMessage[], currentTaskId?: string, currentTaskInstanceId?: string) => {
	window.dispatchEvent(
		new MessageEvent("message", {
			data: {
				type: "state",
				state: {
					version: "1.0.0",
					currentTaskId,
					currentTaskInstanceId,
					clineMessages,
					taskHistory: [],
					shouldShowAnnouncement: false,
					allowedCommands: [],
					alwaysAllowExecute: false,
					cloudIsAuthenticated: false,
					telemetrySetting: "enabled",
				},
			},
		}),
	)
}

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
			{ type: "say", say: "text", ts: 2, text: "Starting work", partial: false },
			{ type: "say", say: "text", ts: 3, text: "working", partial: true },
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

	const stopButton = () => screen.queryByRole("button", { name: "chat:stop.title" })
	const request = { type: "say", say: "api_req_started", ts: 2, text: '{"cost":0.01}' } as const

	it("targets the resumed instance before it produces new messages", () => {
		renderChatView()
		const snapshot = (currentTaskInstanceId: string, clineMessagesSeq: number) => {
			const state = { currentTaskId: "same-task", currentTaskInstanceId, clineMessagesSeq, clineMessages: [] }
			act(() => {
				window.dispatchEvent(new MessageEvent("message", { data: { type: "state", state } }))
			})
		}
		snapshot("original", 5)
		snapshot("resumed", 6)
		snapshot("original", 5)
		fireEvent.click(screen.getByRole("button", { name: "chat:stop.title" }))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "cancelTask",
			taskId: "same-task",
			taskInstanceId: "resumed",
		})
	})

	it("stops the displayed task after a delayed settings push from another task", async () => {
		renderChatView()
		await act(async () => hydrateState([], "task-b", "run-b"))
		const state = { currentTaskId: "task-a", currentTaskInstanceId: "run-a" }
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { data: { type: "state", state } }))
		})
		fireEvent.click(screen.getByRole("button", { name: "chat:stop.title" }))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "cancelTask",
			taskId: "task-b",
			taskInstanceId: "run-b",
		})
	})

	it("shows Stop from the first task snapshot and hides it when the task closes", async () => {
		renderChatView()
		expect(stopButton()).toBeNull()
		invoke("sendMessage", "start")
		expect(stopButton()).toBeDisabled()
		fireEvent.click(stopButton()!)
		invoke("secondaryButtonClick")
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "cancelTask" }))
		await act(async () => hydrateState([], "task-1", "run-1"))
		expect(stopButton()).toBeInTheDocument()
		fireEvent.click(stopButton()!)
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "cancelTask",
			taskId: "task-1",
			taskInstanceId: "run-1",
		})
		await act(async () => hydrateState([]))
		expect(stopButton()).toBeNull()
	})

	it.each([
		{ ask: "command", button: RUN_BUTTON_LABEL, response: "yesButtonClicked" },
		{ ask: "command", button: DENY_BUTTON_LABEL, response: "noButtonClicked" },
		{ ask: "followup" },
		{ ask: "completion_result", button: START_NEW_TASK_BUTTON_LABEL },
	])("preserves $ask controls after background output (case %#)", async ({ ask, button, response }) => {
		renderChatView()
		const [task, prompt] = askMessages(ask)
		const history = [task, request, { ...prompt, ts: 3 }]
		await act(async () => hydrateState(history, "task-1"))
		expect(stopButton()).toBeNull()
		const output = { type: "say", say: "command_output", ts: 4, text: "done", partial: false } as const
		await act(async () => hydrateState([...history, output], "task-1"))
		expect(stopButton()).toBeNull()
		if (ask === "followup") {
			const composer = screen.getByRole("textbox")
			expect(composer).toBeEnabled()
			fireEvent.input(composer, { target: { value: "my answer" } })
			fireEvent.keyDown(composer, { key: "Enter" })
			expect(vscode.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({ type: "askResponse", askResponse: "messageResponse", text: "my answer" }),
			)
		} else {
			const control = screen.getByText(button!)
			expect(control).toBeEnabled()
			fireEvent.click(control)
			if (ask === "completion_result") {
				expect(vscode.postMessage).toHaveBeenCalledWith({ type: "clearTask" })
			} else {
				expect(vscode.postMessage).toHaveBeenCalledWith(
					expect.objectContaining({ type: "askResponse", askResponse: response }),
				)
				expect(stopButton()).toBeInTheDocument()
			}
		}
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "queueMessage" }))
	})

	it.each(["completion_result", "api_req_finished"])("keeps Stop through a usage update until %s", async (say) => {
		renderChatView()
		const task = { type: "say", say: "text", ts: 1, text: "Initial task" } as const
		await act(async () => hydrateState([task], "task-1"))
		expect(stopButton()).toBeInTheDocument()
		await act(async () => hydrateState([task, { ...request, text: "{}" }], "task-1"))
		expect(stopButton()).toBeInTheDocument()
		await act(async () => hydrateState([task, request], "task-1"))
		expect(stopButton()).toBeInTheDocument()
		await act(async () => hydrateState([task, request, { type: "say", say, ts: 3, text: request.text }], "task-1"))
		expect(stopButton()).toBeNull()
	})

	it.each(["api_req_retried", "api_req_retry_delayed", "api_req_rate_limit_wait"])(
		"shows Stop after a model error, replaces it with Retry, then restores Stop on %s",
		async (say) => {
			renderChatView()
			const [task] = commandAsk()
			const error = { type: "say", say: "error", ts: 3, text: "MODEL_NO_ASSISTANT_MESSAGES" } as const
			const history = [task, request, error]
			await act(async () => hydrateState(history, "task-1"))
			expect(stopButton()).toBeInTheDocument()

			const retry = { type: "ask", ask: "api_req_failed", ts: 4 } as const
			await act(async () => hydrateState([...history, retry], "task-1"))
			expect(stopButton()).toBeNull()
			expect(screen.getByText("chat:retry.title")).toBeEnabled()

			await act(async () => hydrateState([...history, retry, { type: "say", say, ts: 5 }], "task-1"))
			expect(screen.queryByText("chat:retry.title")).toBeNull()
			expect(stopButton()).toBeInTheDocument()
		},
	)

	it.each(["explicit", "approval timestamp"])(
		"keeps command B's controls when A finishes (%s ID)",
		async (source) => {
			renderChatView()
			const [task, approval] = commandAsk()
			const prompt = {
				...askMessages("command_output")[1],
				ts: 3,
				commandExecutionId: source === "explicit" ? "b" : undefined,
			}
			const history = [task, approval, prompt]
			await act(async () => hydrateState(history, "task-1"))
			const done = { type: "say", say: "command_output", ts: 4, text: "done", commandExecutionId: "a" } as const
			await act(async () => hydrateState([...history, done], "task-1"))
			expect(screen.getByText("chat:proceedWhileRunning.title")).toBeEnabled()
			expect(screen.getByText("chat:killCommand.title")).toBeEnabled()
			expect(stopButton()).toBeNull()
			const final = { ...done, ts: 5, commandExecutionId: prompt.commandExecutionId ?? String(approval.ts) }
			await act(async () => hydrateState([...history, done, final], "task-1"))
			expect(screen.queryByText("chat:proceedWhileRunning.title")).toBeNull()
			expect(screen.queryByText("chat:killCommand.title")).toBeNull()
			expect(stopButton()).toBeInTheDocument()
		},
	)

	it("keeps command controls through a checkpoint and partial output until the command finishes", async () => {
		renderChatView()
		const history = [...askMessages("command_output"), { type: "say", say: "checkpoint_saved", ts: 3 } as const]
		const output = { type: "say", say: "command_output", ts: 4, text: "working", partial: true } as const
		await act(async () => hydrateState(history, "task-1"))
		expect(screen.getByText("chat:proceedWhileRunning.title")).toBeEnabled()
		await act(async () => hydrateState([...history, output], "task-1"))
		expect(screen.getByText("chat:proceedWhileRunning.title")).toBeEnabled()
		expect(screen.getByText("chat:killCommand.title")).toBeEnabled()
		expect(stopButton()).toBeNull()

		await act(async () => hydrateState([...history, { ...output, text: "done", partial: false }], "task-1"))
		expect(screen.queryByText("chat:proceedWhileRunning.title")).toBeNull()
		expect(screen.queryByText("chat:killCommand.title")).toBeNull()
		expect(stopButton()).toBeInTheDocument()
	})

	it("clears command controls when an error ends the prompt and shows Stop until recovery", async () => {
		renderChatView()
		const [task, prompt] = askMessages("command_output")
		const history = [task, request, { ...prompt, ts: 3 }]
		await act(async () => hydrateState(history, "task-1"))
		expect(screen.getByText("chat:proceedWhileRunning.title")).toBeEnabled()
		expect(stopButton()).toBeNull()

		const error = { type: "say", say: "error", ts: 4, text: "Command timed out" } as const
		await act(async () => hydrateState([...history, error], "task-1"))
		expect(screen.queryByText("chat:proceedWhileRunning.title")).toBeNull()
		expect(screen.queryByText("chat:killCommand.title")).toBeNull()
		expect(stopButton()).toBeInTheDocument()

		await act(async () => hydrateState([...history, error, { type: "ask", ask: "resume_task", ts: 5 }], "task-1"))
		expect(screen.getByText(RESUME_BUTTON_LABEL)).toBeEnabled()
		expect(stopButton()).toBeNull()
	})

	it("keeps a prompt open when a checkpoint arrives and clears it on resolution", async () => {
		renderChatView()
		const [task, prompt] = commandAsk()
		const checkpoint = { type: "say", say: "checkpoint_saved", ts: 3 } as const
		await act(async () => hydrateState([task, prompt, checkpoint]))
		expect(screen.getByText(RUN_BUTTON_LABEL)).toBeEnabled()
		expect(stopButton()).toBeNull()
		await act(async () => hydrateState([task, { ...prompt, isAnswered: true }, checkpoint]))
		expect(screen.queryByText(RUN_BUTTON_LABEL)).toBeNull()
		expect(stopButton()).toBeInTheDocument()
	})

	it("accepts a pending command with an empty draft after a checkpoint arrives", async () => {
		const ref = React.createRef<ChatViewRef>()
		renderWithExtensionState(<ChatView ref={ref} {...defaultProps} />)
		await act(async () => hydrateState([...commandAsk(), { type: "say", say: "checkpoint_saved", ts: 3 }]))

		act(() => ref.current!.acceptInput())

		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "askResponse", askResponse: "yesButtonClicked" })
		expect(screen.queryByText(RUN_BUTTON_LABEL)).toBeNull()
	})

	const approvalCases = [
		{
			name: "file read",
			ask: "tool",
			text: '{"tool":"readFile","path":"file.ts"}',
			label: "chat:approve.title",
		},
		{
			name: "file edit",
			ask: "tool",
			text: '{"tool":"editedExistingFile","path":"file.ts"}',
			label: "chat:save.title",
		},
		{
			name: "command",
			ask: "command",
			text: "echo hi",
			label: RUN_BUTTON_LABEL,
		},
		{
			name: "MCP tool",
			ask: "use_mcp_server",
			text: JSON.stringify({
				type: "use_mcp_tool",
				serverName: "docs",
				toolName: "search",
				arguments: JSON.stringify({ query: "file.ts" }),
			}),
			label: "chat:approve.title",
		},
	]

	const updateMessage = (clineMessage: ClineMessage) => {
		window.dispatchEvent(new MessageEvent("message", { data: { type: "messageUpdated", clineMessage } }))
	}

	const expectRunning = (label: string) => {
		expect(stopButton()).toBeInTheDocument()
		expect(screen.queryByText(label)).toBeNull()
		expect(screen.queryByText(DENY_BUTTON_LABEL)).toBeNull()
	}

	it.each(approvalCases)(
		"shows the $name controls only when the request needs a decision",
		async ({ ask, text, label }) => {
			renderChatView()
			const prompt = { type: "ask", ask, ts: 3, text } as const
			await act(async () => hydrateState([commandAsk()[0], request, { ...prompt, partial: true }], "task-1"))
			expectRunning(label)

			await act(async () => updateMessage({ ...prompt, partial: false }))
			expect(screen.getByRole("button", { name: label })).toBeEnabled()
			expect(screen.getByRole("button", { name: DENY_BUTTON_LABEL })).toBeEnabled()
			expect(stopButton()).toBeNull()
		},
	)

	it.each(approvalCases)("keeps approval buttons hidden when Zoo approves a $name", async ({ ask, text, label }) => {
		renderChatView()
		const prompt = { type: "ask", ask, ts: 3, text } as const
		await act(async () => hydrateState([commandAsk()[0], request, { ...prompt, partial: true }], "task-1"))
		expectRunning(label)
		expect(screen.queryByTestId("tool-progress")).toBeNull()

		const answered = { ...prompt, partial: false, isAnswered: true }
		await act(async () => updateMessage(answered))
		expectRunning(label)
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "askResponse" }))
		if (ask === "tool") {
			expect(screen.getByTestId("tool-progress").parentElement).toHaveTextContent(ask)
			await act(async () => hydrateState([commandAsk()[0], request, answered, { ...request, ts: 4 }], "task-1"))
			expect(screen.queryByTestId("tool-progress")).toBeNull()
		}
	})

	it.each([RUN_BUTTON_LABEL, DENY_BUTTON_LABEL])(
		"keeps Stop visible after %s and a late usage update",
		async (label) => {
			renderChatView()
			const [task, prompt] = commandAsk()
			const pending = { ...prompt, ts: 3 }
			await act(async () => hydrateState([task, { ...request, text: "{}" }, pending]))
			fireEvent.click(screen.getByText(label))
			expect(stopButton()).toBeInTheDocument()
			await act(async () => hydrateState([task, request, { ...pending, text: "echo hi updated" }]))
			expect(stopButton()).toBeInTheDocument()
			expect(screen.queryByText(RUN_BUTTON_LABEL)).toBeNull()
			expect(screen.queryByText(DENY_BUTTON_LABEL)).toBeNull()

			await act(async () => hydrateState([task, request, pending, { ...pending, ts: 4 }]))
			expect(screen.getByText(RUN_BUTTON_LABEL)).toBeEnabled()
			expect(stopButton()).toBeNull()
		},
	)

	it.each(["followup", "completion_result", "api_req_failed", "resume_task"])(
		"hides Stop during %s even when API usage is still pending",
		async (ask) => {
			renderChatView()
			const [task, prompt] = askMessages(ask)
			await act(async () => hydrateState([task, { ...request, text: "{}" }, { ...prompt, ts: 3 }]))
			expect(stopButton()).toBeNull()
		},
	)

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

	function invoke(
		invoke: "setChatBoxMessage" | "primaryButtonClick" | "secondaryButtonClick" | "sendMessage" | "newChat",
		text?: string,
		images?: string[],
	) {
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { data: { type: "invoke", invoke, text, images } }))
		})
	}

	describe("refused queue submissions", () => {
		const image = "data:image/png;base64," + btoa("returned")
		const draft: ReturnedDraft = {
			requestId: "submission-1",
			taskId: "task-1",
			text: "",
			images: [image],
			segments: [],
		}
		const deliver = (returnedDraft: ReturnedDraft) =>
			act(() => {
				window.dispatchEvent(new MessageEvent("message", { data: { type: "returnedDraft", returnedDraft } }))
			})
		const send = () => fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
		const queued = () =>
			vi
				.mocked(vscode.postMessage)
				.mock.calls.map(([m]) => m)
				.filter((m) => m.type === "queueMessage")

		it("restores text and images after startup fails for the registered task", () => {
			renderChatView()
			act(() => hydrateState([], draft.taskId))
			invoke("newChat")
			const text = "follow-up"
			deliver({ ...draft, text, segments: [{ text, source: "user" }] })

			expect(screen.getByRole("textbox")).toHaveValue(text)
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "acceptReturnedDraft",
				taskId: draft.taskId,
				requestId: draft.requestId,
			})
			send()
			expect(queued()).toMatchObject([{ taskId: draft.taskId, text, images: [image] }])
		})

		it("keeps an image-only submission separate from a full composer and ignores replays", () => {
			renderChatView()
			expect(vscode.postMessage).toHaveBeenCalledWith({ type: "requestReturnedDrafts" })
			act(() => hydrateState([], "task-1"))
			const images = Array.from(
				{ length: MAX_IMAGES_PER_MESSAGE },
				(_, i) => "data:image/png;base64," + btoa(String(i)),
			)
			invoke("setChatBoxMessage", "current", images)
			deliver(draft)
			deliver(draft)
			expect(vscode.postMessage).not.toHaveBeenCalledWith(
				expect.objectContaining({ type: "acceptReturnedDraft" }),
			)
			send()
			expect(queued()[0]).toMatchObject({ taskId: "task-1", text: "current", images })
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "acceptReturnedDraft",
				taskId: draft.taskId,
				requestId: draft.requestId,
			})
			send()
			expect(queued()[1]).toMatchObject({ taskId: "task-1", text: "", images: [image] })
			expect(queued()[1]?.requestId).not.toBe(queued()[0]?.requestId)
			deliver(draft)
			send()
			expect(queued()).toHaveLength(2)
		})

		it("does not truncate or acknowledge an oversized return before restoring a valid draft", () => {
			renderChatView()
			act(() => hydrateState([], "task-1"))
			deliver({ ...draft, requestId: "oversized", images: Array<string>(MAX_IMAGES_PER_MESSAGE + 1).fill(image) })
			deliver(draft)
			send()
			expect(queued()).toMatchObject([{ text: "", images: [image] }])
			expect(vscode.postMessage).not.toHaveBeenCalledWith(
				expect.objectContaining({ type: "acceptReturnedDraft", requestId: "oversized" }),
			)
		})

		it("drops pending and late drafts on task switch and requests replay on visibility", () => {
			renderChatView()
			act(() => hydrateState([], "task-1"))
			invoke("setChatBoxMessage", "busy", [])
			deliver(draft)
			act(() => hydrateState([], "other"))
			deliver({ ...draft, requestId: "late" })
			vi.mocked(vscode.postMessage).mockClear()
			act(() => {
				window.dispatchEvent(
					new MessageEvent("message", { data: { type: "action", action: "didBecomeVisible" } }),
				)
			})
			expect(vscode.postMessage).toHaveBeenCalledWith({ type: "requestReturnedDrafts" })
			act(() => hydrateState([], "task-1"))
			invoke("setChatBoxMessage", "", [])
			expect(vscode.postMessage).not.toHaveBeenCalledWith(
				expect.objectContaining({ type: "acceptReturnedDraft" }),
			)
		})

		it("restores each current draft with its own mention sources", () => {
			renderChatView()
			act(() => hydrateState([], "other"))
			const segments = [
				{ text: "ctx @/secret ", source: "generated" },
				{ text: "user", source: "user" },
			] as const
			const text = "ctx @/secret user"
			deliver({ ...draft, text, segments: [...segments] })
			deliver({ ...draft, requestId: "submission-2" })
			expect(screen.getByRole("textbox")).toHaveValue("")
			expect(vscode.postMessage).not.toHaveBeenCalledWith(
				expect.objectContaining({ type: "acceptReturnedDraft" }),
			)
			act(() => hydrateState([], "task-1"))
			expect(screen.getByRole("textbox")).toHaveValue("")
			deliver({ ...draft, text, segments: [...segments] })
			deliver({ ...draft, requestId: "submission-2" })
			expect(screen.getByRole("textbox")).toHaveValue(text)
			send()
			send()
			expect(queued()).toMatchObject([
				{ text, segments, images: [image] },
				{ text: "", images: [image] },
			])
		})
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

	it("keeps the next draft and its image when task creation completes", () => {
		renderChatView()
		const composer = screen.getByRole("textbox")
		fireEvent.input(composer, { target: { value: "first" } })
		fireEvent.keyDown(composer, { key: "Enter" })
		expect(composer).toHaveValue("")
		const image = "data:image/png;base64,c2VsZWN0ZWQ="
		invoke("setChatBoxMessage", "next draft", [image])
		act(() => hydrateState([], "task-1", "run-1"))
		expect(composer).toHaveValue("next draft")
		fireEvent.keyDown(composer, { key: "Enter" })
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ type: "queueMessage", text: "next draft", images: [image] }),
		)
	})

	it("keeps an unanswered command visible when the task creation snapshot includes that command", async () => {
		renderChatView()
		await act(async () => hydrateState(commandAsk(), "task-1"))
		expect(screen.getByText(RUN_BUTTON_LABEL)).toBeEnabled()
		await act(async () => hydrateState(commandAsk(), "task-1", "run-1"))
		expect(screen.getByText(RUN_BUTTON_LABEL)).toBeEnabled()
		expect(screen.getByText(DENY_BUTTON_LABEL)).toBeEnabled()
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "askResponse" }))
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
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "askResponse", askResponse })
	})

	it("cancels streaming when the extension invokes the secondary action", async () => {
		renderChatView()
		await act(async () =>
			hydrateState(
				[
					{ type: "say", say: "task", ts: 1, text: "Initial task" },
					{ type: "say", say: "text", ts: 2, text: "still writing", partial: true },
				],
				"task-1",
				"run-1",
			),
		)
		await screen.findByRole("button", { name: "chat:stop.title" })
		invoke("secondaryButtonClick")
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "cancelTask",
			taskId: "task-1",
			taskInstanceId: "run-1",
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

	it.each(approvalCases)(
		"hides approval buttons for an already approved $name on the first update",
		async ({ ask, text, label }) => {
			renderChatView()
			const prompt = { type: "ask", ask, ts: 3, text, isAnswered: true } as const
			await act(async () => hydrateState([commandAsk()[0], request, prompt], "task-1"))
			expectRunning(label)
			expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "askResponse" }))
		},
	)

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
