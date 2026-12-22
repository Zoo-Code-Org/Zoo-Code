import { fireEvent, render, screen } from "@/utils/test-utils"
import type { ClineMessage, TodoItem } from "@roo-code/types"

import { ComposerStatusBar } from "../ComposerStatusBar"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => key,
	}),
}))

const msg = (overrides: Partial<ClineMessage>): ClineMessage => ({
	ts: 1000,
	type: "say",
	...overrides,
})

describe("ComposerStatusBar", () => {
	it("shows running agent action, subagent counts, plan progress, and mode in the compact bar and opens details menu", () => {
		const messages: ClineMessage[] = [
			msg({ ts: 1000, say: "task", text: "Refactor UI" }),
			msg({
				ts: 2000,
				say: "tool",
				text: JSON.stringify({
					tool: "runSubagents",
					subagents: [
						{
							id: "s1",
							role: "Researcher",
							access: "read_only",
							workspace: "inherit",
							status: "completed",
							turns: 3,
							maxTurns: 8,
						},
						{
							id: "s2",
							role: "Implementer",
							access: "write",
							workspace: "worktree",
							status: "running",
							turns: 2,
							maxTurns: 10,
							currentTool: "edit_file",
						},
					],
				}),
			}),
			msg({
				ts: 3000,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({ tool: "readFile", path: "webview-ui/src/components/chat/ChatView.tsx" }),
			}),
		]
		const todos: TodoItem[] = [
			{ id: "1", content: "Inspect layout", status: "completed" },
			{ id: "2", content: "Implement status menu", status: "in_progress" },
			{ id: "3", content: "Verify build", status: "pending" },
		]

		render(
			<ComposerStatusBar
				messages={messages}
				todos={todos}
				mode="code"
				isTaskRunning={true}
				isWaitingForUserAction={false}
			/>,
		)

		const trigger = screen.getByTestId("composer-status-trigger")
		expect(trigger).toHaveTextContent("chat:composerStatus.running: chat:stepGroup.actions.readingFiles")
		expect(trigger).toHaveTextContent("ChatView.tsx")
		expect(screen.getByTestId("composer-status-subagents")).toHaveTextContent("1/2")
		expect(screen.getByTestId("composer-status-plan")).toHaveTextContent("1/3")
		expect(screen.getByTestId("composer-status-mode")).toHaveTextContent("Code")

		fireEvent.click(trigger)

		const menu = screen.getByTestId("composer-status-menu")
		expect(menu).toHaveTextContent("chat:composerStatus.agentSection")
		expect(menu).toHaveTextContent("readFile · ChatView.tsx")
		expect(menu).toHaveTextContent("chat:composerStatus.subagentsSection")
		expect(menu).toHaveTextContent("Implementer")
		expect(menu).toHaveTextContent("· edit_file")
		expect(menu).toHaveTextContent("2/10")
		expect(menu).toHaveTextContent("chat:composerStatus.planSection")
		expect(menu).toHaveTextContent("Implement status menu")
	})

	it("shows idle and waiting states cleanly when no subagents or plan exist", () => {
		const { rerender } = render(
			<ComposerStatusBar
				messages={[]}
				todos={[]}
				mode="architect"
				isTaskRunning={false}
				isWaitingForUserAction={false}
			/>,
		)

		const trigger = screen.getByTestId("composer-status-trigger")
		expect(trigger).toHaveTextContent("chat:composerStatus.idle")
		expect(screen.queryByTestId("composer-status-subagents")).not.toBeInTheDocument()
		expect(screen.queryByTestId("composer-status-plan")).not.toBeInTheDocument()

		fireEvent.click(trigger)
		const menu = screen.getByTestId("composer-status-menu")
		expect(menu).toHaveTextContent("chat:composerStatus.noSubagents")
		expect(menu).toHaveTextContent("chat:composerStatus.noPlan")

		rerender(
			<ComposerStatusBar
				messages={[msg({ ts: 1000, type: "ask", ask: "command", text: "pnpm test" })]}
				todos={[]}
				mode="architect"
				isTaskRunning={false}
				isWaitingForUserAction={true}
			/>,
		)
		expect(screen.getByTestId("composer-status-trigger")).toHaveTextContent("chat:composerStatus.waiting")
	})

	it("shows compact context suggestion pill at >= 80% usage when idle", () => {
		const onCondense = vi.fn()
		const { rerender } = render(
			<ComposerStatusBar
				messages={[]}
				todos={[]}
				mode="code"
				isTaskRunning={false}
				isWaitingForUserAction={false}
				contextUsagePercent={84}
				onCondenseContext={onCondense}
			/>,
		)

		const compactBtn = screen.getByTestId("composer-compact-trigger")
		expect(compactBtn).toHaveTextContent("84%")
		fireEvent.click(compactBtn)
		expect(onCondense).toHaveBeenCalledTimes(1)

		rerender(
			<ComposerStatusBar
				messages={[]}
				todos={[]}
				mode="code"
				isTaskRunning={false}
				isWaitingForUserAction={false}
				contextUsagePercent={65}
				onCondenseContext={onCondense}
			/>,
		)
		expect(screen.queryByTestId("composer-compact-trigger")).not.toBeInTheDocument()
	})
})
