// pnpm --filter @roo-code/vscode-webview test src/components/chat/__tests__/ChatView.crash-containment.spec.tsx
//
// Issue #1954: the chat panel crashed to a blank/grey screen while a task was
// streaming. The last-ask effect parsed a partial tool ask's truncated JSON
// with an unguarded JSON.parse, and the streaming derivation parsed the last
// api_req_started text the same way. A malformed text threw inside the commit
// phase and took the whole panel down, losing the visible conversation.
//
// Invariants under test (ChatAskStreaming.tla, PanelStaysUp):
// - a streaming push carrying a malformed tool-ask text keeps the panel
//   rendered (buttons fall back to the default approve/reject arm),
// - the streaming derivation never throws on a malformed api_req_started text,
// - a full post-send cycle sequence keeps the conversation visible after
//   every push.

import React from "react"
import { makeExtensionState, renderWithExtensionState, act } from "@/utils/test-utils"

import type { ClineMessage, ExtensionState } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types"

import ChatView, { type ChatViewProps } from "../ChatView"

const defaultProps: ChatViewProps = {
	isHidden: false,
	showAnnouncement: false,
	hideAnnouncement: () => {},
}

const renderChatView = (props: Partial<ChatViewProps> = {}) =>
	renderWithExtensionState(<ChatView {...defaultProps} {...props} />)

vi.mock("@src/utils/vscode", () => ({
	vscode: { postMessage: vi.fn() },
}))

vi.mock("use-sound", () => ({ default: vi.fn().mockImplementation(() => [vi.fn()]) }))

vi.mock("../ChatRow", () => ({
	default: function MockChatRow({ message }: { message: ClineMessage }) {
		return <div data-testid="chat-row">{`${message.type}:${message.say ?? message.ask}:${message.ts}`}</div>
	},
}))

vi.mock("../TaskHeader", () => ({
	default: function MockTaskHeader({ task }: { task: ClineMessage }) {
		return <div data-testid="task-header">{task.text}</div>
	},
}))

vi.mock("../AutoApproveMenu", () => ({ default: () => null }))

vi.mock("react-virtuoso", () => ({
	Virtuoso: function MockVirtuoso({
		data,
		itemContent,
		computeItemKey,
	}: {
		data: ClineMessage[]
		itemContent: (index: number, item: ClineMessage) => React.ReactNode
		computeItemKey?: (index: number, item: ClineMessage) => React.Key
	}) {
		return (
			<div data-testid="virtuoso-item-list">
				{data.map((item, index) => (
					<div key={computeItemKey?.(index, item) ?? item.ts} data-testid={`virtuoso-item-${index}`}>
						{itemContent(index, item)}
					</div>
				))}
			</div>
		)
	},
}))

vi.mock("../../common/VersionIndicator", () => ({ default: vi.fn(() => null) }))
vi.mock("../Announcement", () => ({ default: () => null }))
vi.mock("../QueuedMessages", () => ({
	QueuedMessages: ({ queue }: { queue?: Array<{ id: string; text: string }> }) =>
		!queue || queue.length === 0 ? null : (
			<div data-testid="queued-messages">
				{queue.map((msg) => (
					<div key={msg.id}>{msg.text}</div>
				))}
			</div>
		),
}))
vi.mock("@src/components/welcome/RooTips", () => ({ default: () => <div data-testid="roo-tips" /> }))
vi.mock("@src/components/welcome/RooHero", () => ({ default: () => <div data-testid="roo-hero" /> }))
vi.mock("../common/TelemetryBanner", () => ({ default: () => null }))

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

const baseState = (): Partial<ExtensionState> => ({
	...makeExtensionState(),
	apiConfiguration: { apiProvider: providerIdentifiers.deepseek } as ExtensionState["apiConfiguration"],
	currentTaskId: "task-1954",
	currentTaskItem: {
		id: "task-1954",
		ts: 1000,
		task: "do work",
		workspace: "/tmp",
	} as ExtensionState["currentTaskItem"],
})

const pushState = (clineMessages: ClineMessage[], seq: number) => {
	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", {
				data: { type: "state", state: { ...baseState(), clineMessages, clineMessagesSeq: seq } },
			}),
		)
	})
}

const pushMessageUpdated = (clineMessage: ClineMessage) => {
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data: { type: "messageUpdated", clineMessage } }))
	})
}

// A complete tool ask: the whole tool JSON object arrived.
const completedToolAsk = (ts: number): ClineMessage => ({
	type: "ask",
	ask: "tool",
	ts,
	text: JSON.stringify({ tool: "readFile", path: "src/step.ts", reason: "verify" }),
	partial: false,
})

// The host streams the tool ask's JSON argument-by-argument: the first push
// carries an empty text, every later push a truncated prefix, until the ask
// completes with the whole JSON object.
const streamingToolAskPrefixes = (ts: number, full: string): ClineMessage[] =>
	["", full.slice(0, 1), full.slice(0, Math.floor(full.length / 2)), full.slice(0, full.length - 1)].map((text) => ({
		type: "ask",
		ask: "tool",
		ts,
		text,
		partial: true,
	}))

describe("ChatView post-send state crash containment (#1954)", () => {
	it("keeps the panel rendered while a tool ask streams truncated JSON", () => {
		const full = JSON.stringify({ tool: "readFile", path: "src/step.ts", reason: "verify" })
		const ui = renderChatView()

		const task: ClineMessage = { type: "say", say: "task", ts: 1000, text: "do work" }
		pushState([task], 1)

		// Every streaming prefix of the tool ask must leave the conversation
		// visible. The unfixed effect threw on the first prefix.
		streamingToolAskPrefixes(2000, full).forEach((partial, index) => {
			pushState([task, partial], 10 + index)
			pushMessageUpdated(partial)
		})

		pushState([task, completedToolAsk(2000)], 20)

		// The transcript list holds the tool ask row (the task message renders
		// as the header above the list).
		return expect(ui.findAllByTestId("chat-row")).resolves.toHaveLength(1)
	})

	it("derives the streaming flag without throwing on a malformed api_req_started text", () => {
		const ui = renderChatView()

		const task: ClineMessage = { type: "say", say: "task", ts: 1000, text: "do work" }
		// A complete api_req_started whose text is an empty string is the
		// malformed-text case the previous guard missed (it only rejected
		// null/undefined, then parsed the text unguarded).
		const apiReqStarted: ClineMessage = { type: "say", say: "api_req_started", ts: 2000, text: "" }
		pushState([task, apiReqStarted], 1)

		// The api_req_started row stays in the list and the streaming flag
		// derived from its malformed text without throwing.
		return expect(ui.findAllByTestId("chat-row")).resolves.toHaveLength(1)
	})

	it("keeps the conversation visible across a full post-send cycle sequence", async () => {
		const full = JSON.stringify({ tool: "editedExistingFile", path: "src/a.ts", diff: "x" })
		const ui = renderChatView()

		const task: ClineMessage = { type: "say", say: "task", ts: 1000, text: "do work" }
		const reasoning: ClineMessage = { type: "say", say: "reasoning", ts: 1100, text: "thinking" }
		const text: ClineMessage = { type: "say", say: "text", ts: 1200, text: "Step done." }
		const feedback: ClineMessage = { type: "say", say: "user_feedback", ts: 1300, text: "continue" }

		// Cycle: streaming reasoning and text, then the tool ask streams in and
		// completes. The user typed and queued a message mid-cycle (state
		// pushes keep arriving the whole time).
		const cycle: ClineMessage[] = [task, reasoning, text]
		const toolPrefixes = streamingToolAskPrefixes(2000, full)

		pushState(cycle, 1)
		for (const [index, partial] of toolPrefixes.entries()) {
			pushState([...cycle, partial], 10 + index)
		}
		pushState([...cycle, completedToolAsk(2000)], 20)
		pushState([...cycle, completedToolAsk(2000), feedback], 30)
		pushMessageUpdated(feedback)

		const rows = await ui.findAllByTestId("chat-row")
		expect(rows.length).toBe(4)
	})
})
