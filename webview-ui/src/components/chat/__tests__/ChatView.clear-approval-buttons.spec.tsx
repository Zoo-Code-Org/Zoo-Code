// pnpm --filter @roo-code/vscode-webview test src/components/chat/__tests__/ChatView.clear-approval-buttons.spec.tsx

import React from "react"
import { renderWithExtensionState, waitFor, act, fireEvent, screen } from "@/utils/test-utils"

import { vscode } from "@src/utils/vscode"

import ChatView, { ChatViewProps, ChatViewRef } from "../ChatView"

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

vi.mock("../ChatRow", () => ({
	default: function MockChatRow({
		message,
		completionCheckpoint,
	}: {
		message: ClineMessage
		completionCheckpoint?: { ts: number; commitHash: string }
	}) {
		return (
			<div data-testid="chat-row">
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

interface QueuedMessage {
	id: string
	text: string
	images?: string[]
}

const hydrateState = (
	clineMessages: ClineMessage[],
	messageQueue: QueuedMessage[] = [],
	stateExtra: Record<string, unknown> = {},
) => {
	window.postMessage(
		{
			type: "state",
			state: {
				version: "1.0.0",
				clineMessages,
				messageQueue,
				taskHistory: [],
				shouldShowAnnouncement: false,
				allowedCommands: [],
				alwaysAllowExecute: false,
				cloudIsAuthenticated: false,
				telemetrySetting: "enabled",
				...stateExtra,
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

const autoApprovedCommandAsk = (): ClineMessage[] => [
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

	describe("masked command asks in a full-state snapshot (#998)", () => {
		const task: ClineMessage = { type: "say", say: "task", ts: 1, text: "Initial task" }

		const commandAsk = (ts: number, answered = false): ClineMessage => ({
			type: "ask",
			ask: "command",
			ts,
			text: "git ls-files -u",
			partial: false,
			...(answered ? { isAnswered: true } : {}),
		})

		const say = (kind: string, ts: number, partial = false): ClineMessage => ({
			type: "say",
			say: kind,
			ts,
			// The isStreaming memo parses an api_req_started text as a cost record.
			text: kind === "api_req_started" ? '{"tokensIn":100,"tokensOut":50,"cost":0.001}' : "command output",
			partial,
		})

		// An absence assertion must run after the rows render and the effects
		// flush. Otherwise it passes before the ask was ever presented.
		const settle = async (getAllByTestId: (id: string) => HTMLElement[]) => {
			await waitFor(() => expect(getAllByTestId("chat-row").length).toBeGreaterThan(0))
			await act(async () => {
				await Promise.resolve()
			})
		}

		it.each([
			{ label: "command_output say", tail: say("command_output", 3) },
			{ label: "partial command_output say", tail: say("command_output", 3, true) },
			{ label: "text say", tail: say("text", 3) },
			{ label: "error say", tail: say("error", 3) },
		])(
			"shows Run/Deny when the snapshot ends in a $label after an unanswered command ask",
			async ({ tail }: { tail: ClineMessage }) => {
				const { queryByText } = renderChatView()

				await act(async () => {
					hydrateState([task, commandAsk(2), tail])
				})

				await waitFor(
					() => {
						expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument()
						expect(queryByText(DENY_BUTTON_LABEL)).toBeInTheDocument()
					},
					// A larger budget than the 1 s default keeps the check
					// stable on a loaded test machine.
					{ timeout: 5000 },
				)
			},
		)

		it("keeps no Run/Deny when the masked command ask is already answered", async () => {
			const { queryByText, getAllByTestId } = renderChatView()

			await act(async () => {
				hydrateState([task, commandAsk(2, true), say("command_output", 3)])
			})
			await settle(getAllByTestId)

			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
			expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
		})

		it("keeps no Run/Deny when api_req_started supersedes the masked command ask", async () => {
			const { queryByText, getAllByTestId } = renderChatView()

			await act(async () => {
				hydrateState([task, commandAsk(2), say("api_req_started", 3)])
			})
			await settle(getAllByTestId)

			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
			expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
		})

		it("shows the newest unanswered command ask, not an older answered one", async () => {
			const { queryByText } = renderChatView()

			await act(async () => {
				hydrateState([task, commandAsk(2, true), commandAsk(3), say("command_output", 4)])
			})

			await waitFor(
				() => {
					expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument()
					expect(queryByText(DENY_BUTTON_LABEL)).toBeInTheDocument()
				},
				// A larger budget than the 1 s default keeps the check
				// stable on a loaded test machine.
				{ timeout: 5000 },
			)
		})

		it("keeps no Run/Deny when the newest masked command ask is answered", async () => {
			const { queryByText, getAllByTestId } = renderChatView()

			await act(async () => {
				hydrateState([task, commandAsk(2), commandAsk(3, true), say("command_output", 4)])
			})
			await settle(getAllByTestId)

			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
			expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
		})

		it("enables Run/Deny when a partial command ask completes in a later snapshot (#998 review round 2)", async () => {
			const { queryByText, getByRole } = renderChatView()

			// The live partial command ask presents the command controls but
			// keeps them disabled while the ask is still streaming in.
			await act(async () => {
				hydrateState([task, { ...commandAsk(2), partial: true }])
			})

			await waitFor(
				() => {
					expect(getByRole("button", { name: RUN_BUTTON_LABEL })).toBeDisabled()
					expect(getByRole("button", { name: DENY_BUTTON_LABEL })).toBeDisabled()
				},
				{ timeout: 5000 },
			)

			// The next snapshot completes the ask and appends a say. The
			// completed ask must restore the ENABLED Run/Deny controls even
			// though clineAsk already reads "command" — presence of the
			// labels alone would not establish the enabled state.
			await act(async () => {
				hydrateState([task, commandAsk(2), say("text", 3)])
			})

			await waitFor(
				() => {
					expect(getByRole("button", { name: RUN_BUTTON_LABEL })).toBeEnabled()
					expect(getByRole("button", { name: DENY_BUTTON_LABEL })).toBeEnabled()
				},
				{ timeout: 5000 },
			)
			expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument()
		})

		it("raises Run/Deny when a completed ask sits behind two unchanged say rows (#998 review r8)", async () => {
			const { queryByText, getByRole, getAllByTestId } = renderChatView()

			// The partial ask hides behind two streaming rows: a partial ask
			// presents no controls and the say tail masks the ask, so nothing
			// is up yet.
			await act(async () => {
				hydrateState([task, { ...commandAsk(2), partial: true }, say("command_output", 3), say("text", 4)])
			})
			await settle(getAllByTestId)
			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()

			// The ask completes in place. The last two rows stay deeply
			// equal, so the lastMessage effect cannot re-run; the messages
			// reconcile must raise the ENABLED controls.
			await act(async () => {
				hydrateState([task, commandAsk(2), say("command_output", 3), say("text", 4)])
			})

			await waitFor(
				() => {
					expect(getByRole("button", { name: RUN_BUTTON_LABEL })).toBeEnabled()
					expect(getByRole("button", { name: DENY_BUTTON_LABEL })).toBeEnabled()
				},
				{ timeout: 5000 },
			)
		})

		it("keeps no Run button behind unchanged rows when the newest row is a tool ask (#998 review r8)", async () => {
			const { queryByText, getAllByTestId } = renderChatView()

			// A completed command ask below a newer unanswered tool ask must
			// not restore command controls: the newest-row guard wins.
			await act(async () => {
				hydrateState([
					task,
					commandAsk(2),
					say("command_output", 3),
					say("text", 4),
					{ type: "ask", ask: "tool", ts: 5, text: '{"tool":"readFile","path":"a.ts"}', partial: false },
				])
			})
			await settle(getAllByTestId)

			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
		})

		it("keeps a newer tool ask's controls when the command ask is answered in the same snapshot (#998 review round 2)", async () => {
			const { queryByText } = renderChatView()

			// The command controls are active...
			await act(async () => {
				hydrateState([task, commandAsk(2)])
			})
			await waitFor(
				() => {
					expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument()
				},
				{ timeout: 5000 },
			)

			// ...then the snapshot marks that command answered and appends a
			// newer unanswered tool ask. The tool ask's Approve controls must
			// survive: the command reconcile may not clear a newer ask's
			// controls while React has not yet flushed its setClineAsk.
			const toolAsk: ClineMessage = {
				type: "ask",
				ask: "tool",
				ts: 3,
				text: '{"tool":"readFile","path":"/tmp/example.ts","content":""}',
				partial: false,
			}

			await act(async () => {
				hydrateState([task, commandAsk(2, true), toolAsk])
			})

			await waitFor(
				() => {
					expect(queryByText("chat:approve.title")).toBeInTheDocument()
				},
				{ timeout: 5000 },
			)
			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
		})

		it("keeps no Run/Deny when a newer command_output ask supersedes the masked command ask", async () => {
			const { queryByText, getAllByTestId } = renderChatView()

			await act(async () => {
				hydrateState([
					task,
					commandAsk(2),
					{ type: "ask", ask: "command_output", ts: 3, text: "", partial: false },
					say("text", 4),
				])
			})
			await settle(getAllByTestId)

			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
			expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
		})

		it("does not re-show Run/Deny after the user answers the masked ask and output streams", async () => {
			const { getByText, queryByText, getAllByTestId } = renderChatView()

			await act(async () => {
				hydrateState([task, commandAsk(2), say("command_output", 3, true)])
			})
			await waitFor(() => expect(getByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

			await act(async () => {
				fireEvent.click(getByText(RUN_BUTTON_LABEL))
			})

			expect(vscode.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({ type: "askResponse", askResponse: "yesButtonClicked" }),
			)
			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()

			await act(async () => {
				hydrateState([task, commandAsk(2), say("command_output", 3, true), say("command_output", 4, true)])
			})
			await settle(getAllByTestId)

			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
			expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
		})

		it("keeps Run/Deny hidden when a preceding-row update re-runs the live command branch after a local Run (review r9)", async () => {
			const { getByText, queryByText, getAllByTestId } = renderChatView()

			await act(async () => {
				hydrateState([task, say("api_req_started", 1), commandAsk(2)])
			})
			await waitFor(() => expect(getByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

			await act(async () => {
				fireEvent.click(getByText(RUN_BUTTON_LABEL))
			})
			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()

			// An in-flight cost update changes only the preceding api_req_started
			// row while the command ask still waits for the host stamp. The rerun
			// of the last-two-rows effect must not re-enable the controls that
			// the local Run just cleared (review r9 4724197009).
			await act(async () => {
				hydrateState([
					task,
					{
						type: "say",
						say: "api_req_started",
						ts: 1,
						text: '{"tokensIn":140,"tokensOut":80,"cost":0.002}',
						partial: false,
					},
					commandAsk(2),
				])
			})
			await settle(getAllByTestId)

			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
			expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
		})

		it("clears stale Run/Deny when a newer answered ask installs no controls (review r9)", async () => {
			const { getByRole, queryByText, getAllByTestId } = renderChatView()

			await act(async () => {
				hydrateState([task, commandAsk(2)])
			})
			await waitFor(() => expect(getByRole("button", { name: RUN_BUTTON_LABEL })).toBeEnabled(), {
				timeout: 5000,
			})

			// The host stamps command A answered and an auto-answered tool ask B
			// sits at the tail. B installs no controls (it is answered), so the
			// reconcile must still clear A's stale Run/Deny (review r9 4724197014).
			await act(async () => {
				hydrateState([
					task,
					commandAsk(2, true),
					{
						type: "ask",
						ask: "tool",
						ts: 3,
						text: '{"tool":"readFile","path":"/tmp/example.ts","content":""}',
						partial: false,
						isAnswered: true,
					},
				])
			})
			await settle(getAllByTestId)

			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
			expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
		})

		it("keeps a newer pending tool ask's controls when an older command ask is answered (review r9)", async () => {
			const { getByRole, queryByText } = renderChatView()

			// The preservation case (review r9 4724197014): a newer UNANSWERED
			// tool ask owns the presentation and keeps its approval controls.
			await act(async () => {
				hydrateState([
					task,
					commandAsk(2, true),
					{
						type: "ask",
						ask: "tool",
						ts: 3,
						text: '{"tool":"readFile","path":"/tmp/example.ts","content":""}',
						partial: false,
					},
				])
			})
			await waitFor(() => expect(getByRole("button", { name: "chat:approve.title" })).toBeEnabled(), {
				timeout: 5000,
			})
			// The command's Run is gone; the visible reject button belongs to
			// the tool ask, whose secondary shares the chat:reject.title label.
			expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
		})

		// Literal expected outcomes per named snapshot shape (review r9
		// 4724197000): no test-local derivation mirrors the implementation.
		// Run/Deny show exactly when the newest ask-or-api_req_started row is
		// a pending command ask. The shapes keep the mixed ask types, answered
		// states, partial states, and superseding rows.
		const prefixCases: Record<string, ClineMessage[]> = {
			"text say": [task, say("text", 2)],
			"pending command ask": [task, commandAsk(2)],
			"answered command ask": [task, commandAsk(2, true)],
			"command_output ask": [
				task,
				commandAsk(2),
				{ type: "ask", ask: "command_output", ts: 3, text: "", partial: false },
			],
		}
		const tailCases: Record<string, ClineMessage> = {
			"command_output say": say("command_output", 3),
			"partial command_output say": say("command_output", 3, true),
			"text say": say("text", 3),
			"error say": say("error", 3),
			"api_req_started say": say("api_req_started", 3),
			"pending command ask": commandAsk(3),
			"answered command ask": commandAsk(3, true),
		}
		const runButtonMatrix: Array<[string, string, boolean]> = [
			["text say", "command_output say", false],
			["text say", "partial command_output say", false],
			["text say", "text say", false],
			["text say", "error say", false],
			["text say", "api_req_started say", false],
			["text say", "pending command ask", true],
			["text say", "answered command ask", false],
			["pending command ask", "command_output say", true],
			["pending command ask", "partial command_output say", true],
			["pending command ask", "text say", true],
			["pending command ask", "error say", true],
			["pending command ask", "api_req_started say", false],
			["pending command ask", "pending command ask", true],
			["pending command ask", "answered command ask", false],
			["answered command ask", "command_output say", false],
			["answered command ask", "partial command_output say", false],
			["answered command ask", "text say", false],
			["answered command ask", "error say", false],
			["answered command ask", "api_req_started say", false],
			["answered command ask", "pending command ask", true],
			["answered command ask", "answered command ask", false],
			["command_output ask", "command_output say", false],
			["command_output ask", "partial command_output say", false],
			["command_output ask", "text say", false],
			["command_output ask", "error say", false],
			["command_output ask", "api_req_started say", false],
			["command_output ask", "pending command ask", true],
			["command_output ask", "answered command ask", false],
		]

		it.each(runButtonMatrix)(
			"presents Run for the %s prefix + %s tail shape",
			async (prefix, tail, showsRun) => {
				const { queryByText, getAllByTestId, unmount } = renderChatView()

				await act(async () => {
					hydrateState([...prefixCases[prefix], tailCases[tail]])
				})
				await settle(getAllByTestId)

				// The presence check waits, so a slow render cannot make a
				// true shape read as false. The absence check runs after the
				// settle step, so it cannot read a false shape as true.
				if (showsRun) {
					await waitFor(() => expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), {
						timeout: 5000,
					})
				} else {
					expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
				}
				unmount()
			},
			60000,
		)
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

	it("never shows Run/Deny buttons when the command ask is already answered (auto-approved)", async () => {
		const { queryByText } = renderChatView()

		await act(async () => {
			hydrateState(autoApprovedCommandAsk())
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

describe("warm-state reconciliation of recovered command asks (#998 review)", () => {
	const task: ClineMessage = { type: "say", say: "task", ts: 1, text: "Initial task" }

	const commandAsk = (ts: number, answered = false): ClineMessage => ({
		type: "ask",
		ask: "command",
		ts,
		text: "git status",
		partial: false,
		...(answered ? { isAnswered: true } : {}),
	})

	const partialCommandAsk = (ts: number): ClineMessage => ({
		type: "ask",
		ask: "command",
		ts,
		text: "git status",
		partial: true,
	})

	const say = (kind: string, ts: number, partial = false): ClineMessage => ({
		type: "say",
		say: kind,
		ts,
		// The isStreaming memo parses an api_req_started text as a cost record.
		text: kind === "api_req_started" ? '{"tokensIn":100,"tokensOut":50,"cost":0.001}' : "command output",
		partial,
	})

	const toolAsk = (ts: number): ClineMessage => ({
		type: "ask",
		ask: "tool",
		ts,
		text: '{"tool":"readFile"}',
		partial: false,
	})

	// The ask switch does not handle this ask, so clineAsk keeps its old value.
	const maxReqAsk = (ts: number): ClineMessage => ({
		type: "ask",
		ask: "auto_approval_max_req_reached",
		ts,
		text: "",
		partial: false,
	})

	// A legacy say record can carry an ask field. The parser allows it.
	const legacyCommandSay = (ts: number): ClineMessage => ({
		type: "say",
		say: "text",
		ts,
		text: "legacy record",
		ask: "command",
	})

	const settle = async (getAllByTestId: (id: string) => HTMLElement[]) => {
		await waitFor(() => expect(getAllByTestId("chat-row").length).toBeGreaterThan(0))
		await act(async () => {
			await Promise.resolve()
		})
	}

	const sentTypes = () =>
		(vscode.postMessage as ReturnType<typeof vi.fn>).mock.calls.map(([m]) => (m as { type?: string }).type)

	const queuedPayloads = () =>
		vi
			.mocked(vscode.postMessage)
			.mock.calls.filter(([m]) => (m as { type?: string }).type === "queueMessage")
			.map(([m]) => m as { type?: string; text?: string })

	const asked = (response: string) =>
		(vscode.postMessage as ReturnType<typeof vi.fn>).mock.calls.some(
			([m]) =>
				(m as { type?: string; askResponse?: string }).type === "askResponse" &&
				(m as { askResponse?: string }).askResponse === response,
		)

	const cancelled = () => sentTypes().includes("cancelTask")

	beforeEach(() => vi.clearAllMocks())

	it("clears recovered Run/Deny when the host stamps the masked ask answered", async () => {
		const { queryByText, getAllByTestId } = renderChatView()

		await act(async () => {
			hydrateState([task, commandAsk(2), say("command_output", 3)])
		})
		await waitFor(() => expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

		// The host stamps isAnswered through messageUpdated. The trailing say
		// stays the last message, so only the messages-keyed reconcile sees it.
		await act(async () => {
			hydrateState([task, commandAsk(2, true), say("command_output", 3)])
		})
		await settle(getAllByTestId)

		expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
		expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
	})

	it("keeps recovered Run/Deny while the ask stays unanswered", async () => {
		const { queryByText, getAllByTestId } = renderChatView()

		await act(async () => {
			hydrateState([task, commandAsk(2), say("command_output", 3)])
		})
		await waitFor(() => expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

		await act(async () => {
			hydrateState([task, commandAsk(2), say("command_output", 3), say("text", 4)])
		})
		await settle(getAllByTestId)

		expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument()
		expect(queryByText(DENY_BUTTON_LABEL)).toBeInTheDocument()
	})

	it("clears Run/Deny when the host stamps a live command ask", async () => {
		const { queryByText, getAllByTestId } = renderChatView()

		await act(async () => {
			hydrateState([task, commandAsk(2)])
		})
		await waitFor(() => expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

		// A dwell-timeout approval stamps the ask without a click.
		await act(async () => {
			hydrateState([task, commandAsk(2, true)])
		})
		await settle(getAllByTestId)

		expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
		expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
	})

	it("Deny answers the recovered command ask behind a partial text say", async () => {
		const { queryByText, getByRole, getAllByTestId } = renderChatView()

		await act(async () => {
			hydrateState([task, commandAsk(2), say("text", 3, true)])
		})
		await waitFor(() => expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

		await act(async () => {
			fireEvent.click(getByRole("button", { name: DENY_BUTTON_LABEL }))
		})

		expect(asked("noButtonClicked")).toBe(true)
		expect(cancelled()).toBe(false)
		expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()

		// The answered ts is remembered, so later partial says cannot re-show.
		await act(async () => {
			hydrateState([task, commandAsk(2), say("text", 3, true), say("text", 4, true)])
		})
		// Wait for the state post to land before the absence check.
		await waitFor(() =>
			expect(getAllByTestId("chat-row").some((row) => row.textContent?.includes('"ts":4'))).toBe(true),
		)

		expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
		expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
	})

	it("text feedback for a recovered command ask routes past the streaming queue guard (review 6087624965)", async () => {
		const { getByRole, queryByText } = renderChatView()

		// Recovered command ask behind a partial text say: the controls are
		// enabled while isStreaming stays true (the last message is partial).
		await act(async () => {
			hydrateState([task, commandAsk(2), say("text", 3, true)])
		})
		await waitFor(() => expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

		// The user answers the ask with text feedback instead of Run/Deny.
		// While isStreaming the footer button is the stop button, so the
		// textarea's Enter path is the real submit route to handleSendMessage.
		await act(async () => {
			fireEvent.input(getByRole("textbox"), { target: { value: "do not run this" } })
		})
		await act(async () => {
			fireEvent.keyDown(getByRole("textbox"), { key: "Enter" })
		})

		// The reply must answer the ask, not queue: Task.ts can claim a
		// queued message for an unprotected command ask as yesButtonClicked,
		// so queued text would approve the command it was meant to stop.
		expect(asked("messageResponse")).toBe(true)
		// Value assertion (review r9 4724197002): the payload must carry the
		// exact submitted text, not just the response discriminator.
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ type: "askResponse", askResponse: "messageResponse", text: "do not run this" }),
		)
		expect(sentTypes()).not.toContain("queueMessage")
	})

	it("text feedback routes past a non-empty queue when a command ask waits (review 6088302272 follow-up)", async () => {
		// The queue-drain clause bows to the same exception as the streaming
		// guard: with a pending command ask, the reply must answer the ask,
		// not join the queue. A queued message cannot stand in for this
		// ask's answer — for a protected ask the queue never drains into it,
		// and for an unprotected one the host can claim the queued text as
		// yesButtonClicked, so "do not run this" would approve the command
		// it was meant to stop.
		const earlierReply: QueuedMessage[] = [{ id: "q1", text: "earlier queued reply", images: [] }]
		const { getByRole, queryByText } = renderChatView()

		await act(async () => {
			hydrateState([task, commandAsk(2), say("text", 3, true)], earlierReply)
		})
		await waitFor(() => expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

		await act(async () => {
			fireEvent.input(getByRole("textbox"), { target: { value: "do not run this" } })
		})
		await act(async () => {
			fireEvent.keyDown(getByRole("textbox"), { key: "Enter" })
		})

		expect(asked("messageResponse")).toBe(true)
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ type: "askResponse", askResponse: "messageResponse", text: "do not run this" }),
		)
		expect(sentTypes()).not.toContain("queueMessage")
		// The exemption answers the ask; it must not drain or echo the
		// earlier queued item either.
		expect(queuedPayloads().every((m) => m.text !== "do not run this")).toBe(true)
	})

	it("text feedback queues when a newer partial command ask streams over an older cancelled ask (review 6088358220)", async () => {
		const { getByRole, queryByText } = renderChatView()

		// An older cancelled command ask stays unanswered in persisted
		// state. A newer partial command ask streams over it: the newest
		// ask row is not an answerable ask, so the lookup must not match
		// the older row. The reply queues; answering the older ask would
		// post an orphan response the host discards, and the message is
		// lost.
		await act(async () => {
			hydrateState([task, commandAsk(2), partialCommandAsk(3)])
		})
		await waitFor(() => expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

		// While streaming the footer button is the stop button, so the
		// textarea's Enter path is the real submit route to handleSendMessage.
		await act(async () => {
			fireEvent.input(getByRole("textbox"), { target: { value: "do not run this" } })
		})
		await act(async () => {
			fireEvent.keyDown(getByRole("textbox"), { key: "Enter" })
		})

		expect(asked("messageResponse")).toBe(false)
		expect(sentTypes()).toContain("queueMessage")
		// Value assertion (review r9 4724197002): the queued payload must
		// carry the exact submitted text.
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ type: "queueMessage", text: "do not run this" }),
		)
	})

	it("a direct text reply keeps a trailing say from restoring Run/Deny before the host stamp (#998 review)", async () => {
		const { getByRole } = renderChatView()

		await act(async () => {
			hydrateState([task, commandAsk(2)])
		})
		await waitFor(() => expect(getByRole("button", { name: RUN_BUTTON_LABEL })).toBeEnabled(), { timeout: 5000 })

		// The user answers the command ask with a direct text reply, not a
		// Run or Deny click. The webview must record the answered ts before
		// it dispatches the reply (thread 4680322926).
		await act(async () => {
			fireEvent.input(getByRole("textbox"), { target: { value: "use flags, not rm" } })
		})
		await act(async () => {
			fireEvent.click(getByRole("button", { name: "chat:pressToSend" }))
		})

		expect(asked("messageResponse")).toBe(true)
		// Value assertion (review r9 4724197002): the direct reply payload
		// must carry the exact submitted text.
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ type: "askResponse", askResponse: "messageResponse", text: "use flags, not rm" }),
		)
		// The chat reset disables the controls until the host state lands.
		expect(getByRole("button", { name: RUN_BUTTON_LABEL })).toBeDisabled()

		// A snapshot that ends in a say lands before the host stamps
		// isAnswered. It must not restore the answered ask's controls.
		await act(async () => {
			hydrateState([task, commandAsk(2), say("command_output", 3)])
		})
		await waitFor(() => expect(getByRole("button", { name: RUN_BUTTON_LABEL })).toBeDisabled())
		expect(getByRole("button", { name: DENY_BUTTON_LABEL })).toBeDisabled()

		// The host stamp then settles the ask. Still no restored controls.
		await act(async () => {
			hydrateState([task, commandAsk(2, true), say("command_output", 3)])
		})
		await act(async () => {
			await Promise.resolve()
		})

		expect(getByRole("button", { name: RUN_BUTTON_LABEL })).toBeDisabled()
		expect(getByRole("button", { name: DENY_BUTTON_LABEL })).toBeDisabled()
	})

	it("Deny cancels the stream when a tool ask streams and no command ask waits", async () => {
		const { getByRole, getAllByTestId } = renderChatView()

		await act(async () => {
			hydrateState([task, toolAsk(2)])
		})
		await waitFor(() => expect(getByRole("button", { name: DENY_BUTTON_LABEL })).toBeInTheDocument())

		await act(async () => {
			hydrateState([task, toolAsk(2), say("text", 3, true)])
		})
		// Wait for the state post to land before the click reads isStreaming.
		await waitFor(() =>
			expect(getAllByTestId("chat-row").some((row) => row.textContent?.includes('"ts":3'))).toBe(true),
		)

		await act(async () => {
			fireEvent.click(getByRole("button", { name: DENY_BUTTON_LABEL }))
		})
		expect(cancelled()).toBe(true)
		expect(asked("noButtonClicked")).toBe(false)
	})

	it("Deny cancels when a tool ask streams even if an older command ask waits", async () => {
		const { getByRole, getAllByTestId } = renderChatView()

		await act(async () => {
			hydrateState([task, commandAsk(2), toolAsk(3)])
		})
		await waitFor(() => expect(getByRole("button", { name: DENY_BUTTON_LABEL })).toBeInTheDocument())

		await act(async () => {
			hydrateState([task, commandAsk(2), toolAsk(3), say("text", 4, true)])
		})
		// Wait for the state post to land before the click reads isStreaming.
		await waitFor(() =>
			expect(getAllByTestId("chat-row").some((row) => row.textContent?.includes('"ts":4'))).toBe(true),
		)

		await act(async () => {
			fireEvent.click(getByRole("button", { name: DENY_BUTTON_LABEL }))
		})

		expect(cancelled()).toBe(true)
		expect(asked("noButtonClicked")).toBe(false)
	})

	it("clears stale Run/Deny when a newer ask supersedes the recovered command ask", async () => {
		const { queryByText, getAllByTestId } = renderChatView()

		await act(async () => {
			hydrateState([task, commandAsk(2)])
		})
		await waitFor(() => expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

		// The ask switch does not handle the newer ask, so clineAsk stays "command".
		await act(async () => {
			hydrateState([task, commandAsk(2), maxReqAsk(3)])
		})
		await act(async () => {
			hydrateState([task, commandAsk(2), maxReqAsk(3), say("text", 4)])
		})
		await settle(getAllByTestId)

		expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
		expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
	})

	it("keeps tool approval buttons when an older command ask is answered", async () => {
		const { queryByText, getAllByTestId } = renderChatView()

		await act(async () => {
			hydrateState([task, commandAsk(2, true), toolAsk(3)])
		})
		await waitFor(() => expect(queryByText(DENY_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

		await act(async () => {
			hydrateState([task, commandAsk(2, true), toolAsk(3), say("text", 4)])
		})
		await settle(getAllByTestId)

		expect(queryByText("chat:approve.title")).toBeInTheDocument()
		expect(queryByText(DENY_BUTTON_LABEL)).toBeInTheDocument()
	})

	it("Deny on a tool ask with no command ask sends noButtonClicked and does not cancel", async () => {
		const { getByRole } = renderChatView()

		await act(async () => {
			hydrateState([task, toolAsk(2)])
		})
		await waitFor(() => expect(getByRole("button", { name: DENY_BUTTON_LABEL })).toBeInTheDocument())

		await act(async () => {
			fireEvent.click(getByRole("button", { name: DENY_BUTTON_LABEL }))
		})

		expect(asked("noButtonClicked")).toBe(true)
		expect(cancelled()).toBe(false)
	})

	it("keeps no Run/Deny when the masked command ask is partial", async () => {
		const { queryByText, getAllByTestId } = renderChatView()

		await act(async () => {
			hydrateState([task, partialCommandAsk(2), say("command_output", 3)])
		})
		await settle(getAllByTestId)

		expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
		expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
	})

	it("keeps no Run/Deny while a newer partial command ask streams over an older pending one", async () => {
		const { queryByText, getAllByTestId } = renderChatView()

		// The newest ask row is the streaming partial ask behind a trailing
		// say: the lookup must answer for that row only, so the older pending
		// ask behind it must not raise controls. A lookup that scanned past
		// the newest row would present Run/Deny for the older ask while the
		// newer one is still streaming (#998 review, human round 1 thread on
		// the reconcile guard).
		await act(async () => {
			hydrateState([task, commandAsk(2), partialCommandAsk(3), say("text", 4)])
		})
		await settle(getAllByTestId)

		expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
		expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
	})

	it("carries the answered row's ts on the Run click and resets the memory on task change", async () => {
		const { getByText, queryByText, getAllByTestId } = renderChatView()

		// Task A: a masked pending command ask. The Run click records the
		// row's ts and sends it with the response, so the host can reject a
		// stale answer (#998 review, human round 1 thread on the target ts).
		await act(async () => {
			hydrateState([task, commandAsk(2), say("command_output", 3)])
		})
		await waitFor(() => expect(getByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

		await act(async () => {
			fireEvent.click(getByText(RUN_BUTTON_LABEL))
		})
		const askResponseCalls = (vscode.postMessage as ReturnType<typeof vi.fn>).mock.calls.filter(
			([m]) => (m as { type?: string }).type === "askResponse",
		)
		expect(askResponseCalls[0]?.[0]).toMatchObject({
			type: "askResponse",
			askResponse: "yesButtonClicked",
			askTs: 2,
		})
		expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()

		// Task B reuses the same fixture ts. The task-change reset must drop
		// the local-answer memory, or B's own pending ask stays masked behind
		// its say and its Run/Deny never show (issue 998 review, human round
		// 1 thread on the reset).
		await act(async () => {
			hydrateState([task, commandAsk(2), say("command_output", 3)], [], { currentTaskId: "task-b" })
		})
		await waitFor(() => expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })
		await settle(getAllByTestId)
	})

	it("shows Run/Deny for the real ask when a legacy say record carries an ask field", async () => {
		const { queryByText, getByRole, getAllByTestId } = renderChatView()

		await act(async () => {
			hydrateState([task, commandAsk(2), legacyCommandSay(3)])
		})
		await waitFor(() => expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

		await act(async () => {
			fireEvent.click(getByRole("button", { name: DENY_BUTTON_LABEL }))
		})
		expect(asked("noButtonClicked")).toBe(true)

		// The recorded ts is the real ask's, so a later say cannot re-show.
		await act(async () => {
			hydrateState([task, commandAsk(2), legacyCommandSay(3), say("text", 4)])
		})
		// Wait for the state post to land before the absence check.
		await waitFor(() =>
			expect(getAllByTestId("chat-row").some((row) => row.textContent?.includes('"ts":4'))).toBe(true),
		)

		expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
		expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
	})

	it("clears stale Run/Deny when a replaced snapshot holds no command ask", async () => {
		const { queryByText, getAllByTestId } = renderChatView()

		await act(async () => {
			hydrateState([task, commandAsk(2), say("command_output", 3)])
		})
		await waitFor(() => expect(queryByText(RUN_BUTTON_LABEL)).toBeInTheDocument(), { timeout: 5000 })

		await act(async () => {
			hydrateState([{ type: "say", say: "task", ts: 10, text: "Another task" }])
		})
		await settle(getAllByTestId)

		expect(queryByText(RUN_BUTTON_LABEL)).not.toBeInTheDocument()
		expect(queryByText(DENY_BUTTON_LABEL)).not.toBeInTheDocument()
	})
})
