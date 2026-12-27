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

vi.mock("../ChatRow", async (importOriginal) => {
	const { default: ChatRow } = await importOriginal<typeof import("../ChatRow")>()
	return {
		default: function MockChatRow(props: React.ComponentProps<typeof ChatRow>) {
			const { message, isToolActive, completionCheckpoint } = props
			return (
				<div data-testid="chat-row" data-active-tool={isToolActive ? message.ts : undefined}>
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
	activeToolTs?: number | null,
	currentTaskInstanceId = "instance-a",
) => {
	window.postMessage(
		{
			type: "state",
			state: {
				version: "1.0.0",
				clineMessages,
				taskLoopActive,
				activeToolTs,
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
			expect(queued()).toEqual({ type: "queueMessage", text, images: [], segments: [{ text, source: "user" }] })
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

	function invoke(
		invoke: "setChatBoxMessage" | "primaryButtonClick" | "secondaryButtonClick" | "newChat",
		text?: string,
		images?: string[],
	) {
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { data: { type: "invoke", invoke, text, images } }))
		})
	}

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

	it("shows disabled Stop until the submitted task has both identifiers", async () => {
		renderChatView()
		invoke("setChatBoxMessage", "first")
		fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
		const stop = screen.getByLabelText("chat:stop.title")
		expect(stop).toBeDisabled()
		fireEvent.click(stop)
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "cancelTask" }))
		const messages: ClineMessage[] = [{ type: "say", say: "task", ts: 1, text: "first" }]
		await act(async () => hydrateState(messages, false, "a", null, ""))
		await screen.findByText(/first/)
		expect(screen.getByLabelText("chat:stop.title")).toBeDisabled()
		await act(async () => hydrateState(messages, true))
		await waitFor(() => expect(screen.getByLabelText("chat:stop.title")).toBeEnabled())
	})

	it("allows a new task after Stop before the loop starts without a newChat notification", async () => {
		renderChatView()
		invoke("setChatBoxMessage", "first")
		fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
		await act(async () => hydrateState([{ type: "say", say: "task", ts: 1, text: "first" }], false))
		await screen.findByText(/first/)
		fireEvent.click(screen.getByLabelText("chat:stop.title"))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "cancelTask",
			taskId: "a",
			taskInstanceId: "instance-a",
		})
		await act(async () => hydrateState([], false, "", null, ""))
		await waitFor(() => expect(screen.queryByText(/first/)).toBeNull())
		expect(screen.queryByLabelText("chat:stop.title")).toBeNull()
		invoke("setChatBoxMessage", "retry")
		fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
		expect(vscode.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "newTask", text: "retry" }))
	})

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
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "askResponse", askResponse })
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
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "askResponse", askResponse: "yesButtonClicked" })
		expect(await screen.findByLabelText("chat:stop.title")).toBeEnabled()
		expect(screen.queryByText(`${key}.button`)).toBeNull()
	})

	it("does not show the active tool spinner for an auto-denied ask", async () => {
		const { container } = renderChatView()
		await act(async () =>
			hydrateState(
				[
					{ type: "say", say: "task", ts: 1 },
					{
						type: "ask",
						ask: "tool",
						ts: 2,
						text: '{"tool":"readFile","path":"a"}',
						isAnswered: true,
						autoApprovalDecision: "deny",
					},
				],
				true,
				"a",
				2,
			),
		)
		await screen.findByText(/autoApprovalDecision/)
		const fileIcon = container.querySelector(".lucide-file-code-2")
		expect(fileIcon).toBeInTheDocument()
		expect(fileIcon?.parentElement?.querySelector('[role="progressbar"]')).toBeNull()
		expect(screen.getByLabelText("chat:stop.title")).toBeEnabled()
		expect(container.querySelector("[data-active-tool]")).toBeNull()
	})

	it.each(["readFile", "appliedDiff", "listFilesTopLevel"])(
		"keeps the grouped row active while a later %s runs",
		async (tool) => {
			const { container } = renderChatView()
			const ask = (ts: number): ClineMessage => ({
				type: "ask",
				ask: "tool",
				ts,
				text: JSON.stringify({ tool, path: `file-${ts}` }),
				isAnswered: true,
			})
			const messages: ClineMessage[] = [
				{ type: "say", say: "task", ts: 1, text: "Initial task" },
				ask(2),
				{ type: "say", say: "api_req_started", ts: 3, text: "{}" },
				ask(4),
			]
			const activeRow = () => container.querySelector("[data-active-tool]")
			await act(async () => hydrateState(messages, true, "a", 4))
			await waitFor(() => expect(activeRow()).toHaveAttribute("data-active-tool", "2"))
			await act(async () => hydrateState(messages, true, "a", null))
			await waitFor(() => expect(activeRow()).toBeNull())
		},
	)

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

	it("keeps the command active while Proceed and Kill are available", async () => {
		const { container } = renderChatView()
		const messages: ClineMessage[] = [
			...answeredCommandAsk(),
			{ type: "ask", ask: "command_output", ts: 3, text: "Running" },
		]
		await act(async () => hydrateState(messages, true, "a", 2))
		await screen.findByText("chat:proceedWhileRunning.title")
		expect(screen.getByText("chat:killCommand.title")).toBeInTheDocument()
		expect(screen.queryByLabelText("chat:stop.title")).toBeNull()
		expect(container.querySelector("[data-active-tool]")).toHaveAttribute("data-active-tool", "2")

		await act(async () => hydrateState(messages, false, "a", null))
		await waitFor(() => expect(container.querySelector("[data-active-tool]")).toBeNull())
	})

	it("moves the spinner between tools and keeps Stop available after the last tool", async () => {
		const { container } = renderChatView()
		const first = answeredCommandAsk()
		const second: ClineMessage = {
			type: "ask",
			ask: "tool",
			ts: 3,
			text: '{"tool":"readFile","path":"a"}',
			partial: true,
		}
		const active = () =>
			Array.from(container.querySelectorAll("[data-active-tool]"), (row) => row.getAttribute("data-active-tool"))
		await act(async () => hydrateState(first, true, "a", 2))
		await waitFor(() => expect(active()).toEqual(["2"]))
		await act(async () => hydrateState([...first, second], true, "a", 3))
		await waitFor(() => expect(active()).toEqual(["3"]))
		const done = [...first, { ...second, partial: false, isAnswered: true }]
		await act(async () => hydrateState(done, true, "a", null))
		await waitFor(() => expect(active()).toEqual([]))
		expect(screen.getByLabelText("chat:stop.title")).toBeEnabled()
	})

	it.each(["mcp_server_request_started", "mcp_server_response"])(
		"clears MCP approval controls when an external approval leads to %s",
		async (say) => {
			renderChatView()
			const messages = askMessages("use_mcp_server")
			await act(async () => hydrateState(messages, true, "a", 2))
			await screen.findByText("chat:approve.title")
			await act(async () => hydrateState([...messages, { type: "say", say, ts: 3 }], true, "a", 2))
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
			expect(vscode.postMessage).toHaveBeenCalledWith({ type: "askResponse", askResponse: "yesButtonClicked" })
		},
	)

	it("shows Stop after external approval and on remount before any command output", async () => {
		const view = renderChatView()
		await act(async () => hydrateState(commandAsk(), true, "a", 2))
		expect(await screen.findByText(RUN_BUTTON_LABEL)).toBeEnabled()

		const answered = answeredCommandAsk()
		window.postMessage({ type: "messageUpdated", clineMessage: answered[1] }, "*")

		const expectRunning = async (container: HTMLElement) => {
			expect(await screen.findByLabelText("chat:stop.title")).toBeInTheDocument()
			expect(screen.queryByText(RUN_BUTTON_LABEL)).toBeNull()
			expect(screen.queryByText(DENY_BUTTON_LABEL)).toBeNull()
			expect(container.querySelector("[data-active-tool]")).toBeInTheDocument()
		}
		await expectRunning(view.container)

		view.unmount()
		const remounted = renderChatView()
		await act(async () => hydrateState(answered, true, "a", 2))
		await expectRunning(remounted.container)
	})

	it("restores Stop after manual approval and clears it on a task switch", async () => {
		const { container } = renderChatView()
		await act(async () => hydrateState(commandAsk(), true, "a", 2))
		const run = await screen.findByText(RUN_BUTTON_LABEL)
		expect(screen.queryByLabelText("chat:stop.title")).not.toBeInTheDocument()
		expect(container.querySelector("[data-active-tool]")).toBeNull()
		fireEvent.click(run)
		expect(container.querySelector("[data-active-tool]")).toBeInTheDocument()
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
