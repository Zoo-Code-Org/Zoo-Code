import { act, render, screen } from "@/utils/test-utils"
import type { SubagentRunSnapshot } from "@roo-code/types"

import { vscode } from "@src/utils/vscode"

import { SubagentLiveViewer } from "../SubagentLiveViewer"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@src/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ reasoningBlockCollapsed: false }),
}))

const postMessage = vi.mocked(vscode.postMessage)

const runningRun = (overrides: Partial<SubagentRunSnapshot> = {}): SubagentRunSnapshot => ({
	runId: "run-1",
	parentTaskId: "task-1",
	toolUseId: "tool-1",
	groupId: "group-1",
	agentName: "explore",
	description: "Inspect tests under src/auth",
	modelId: "some-model",
	status: "running",
	startedAt: 1000,
	toolCallCount: 5,
	tokenUsage: { input: 2000, output: 300 },
	filesRead: [],
	filesModified: [],
	...overrides,
})

const sendUpdate = (run: SubagentRunSnapshot) =>
	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: "subagentUpdate",
					subagentUpdate: { parentTaskId: "task-1", groupId: "group-1", runs: [run] },
				},
			}),
		)
	})

describe("SubagentLiveViewer", () => {
	beforeEach(() => {
		postMessage.mockClear()
	})

	it("subscribes to live updates when opened, unsubscribes when closed", () => {
		const { rerender } = render(
			<SubagentLiveViewer runId="run-1" title="My run" isOpen onClose={() => undefined} />,
		)

		expect(postMessage).toHaveBeenCalledWith({ type: "setSubagentLiveViewer", runId: "run-1", open: true })

		rerender(<SubagentLiveViewer runId="run-1" title="My run" isOpen={false} onClose={() => undefined} />)

		expect(postMessage).toHaveBeenCalledWith({ type: "setSubagentLiveViewer", runId: "run-1", open: false })
	})

	it("leads with the instruction the subagent was given", () => {
		render(<SubagentLiveViewer runId="run-1" title="My run" run={runningRun()} isOpen onClose={() => undefined} />)

		expect(screen.getByText("Inspect tests under src/auth")).toBeInTheDocument()
		expect(screen.getByText("chat:subagents.dashInstruction")).toBeInTheDocument()
	})

	it("reveals the full prompt when the description is clicked", () => {
		render(
			<SubagentLiveViewer
				runId="run-1"
				title="My run"
				run={runningRun({ prompt: "Look at the fixtures and fix the jwt signature." })}
				isOpen
				onClose={() => undefined}
			/>,
		)

		// Only the short description is shown until it is expanded.
		expect(screen.queryByText("Look at the fixtures and fix the jwt signature.")).not.toBeInTheDocument()

		act(() => void screen.getByText("Inspect tests under src/auth").click())

		expect(screen.getByText("Look at the fixtures and fix the jwt signature.")).toBeInTheDocument()

		// Clicking again collapses it.
		act(() => void screen.getByText("Inspect tests under src/auth").click())
		expect(screen.queryByText("Look at the fixtures and fix the jwt signature.")).not.toBeInTheDocument()
	})

	it("lists the steps it has performed so far, in sequence", () => {
		render(
			<SubagentLiveViewer
				runId="run-1"
				title="My run"
				run={runningRun({
					currentAction: "Fixing the jwt signature",
					activity: [
						{ id: 1, tool: "read_file", ts: 1, labelKey: "readfile", path: "src/auth/jwt.test.ts" },
						{
							id: 2,
							tool: "execute_command",
							ts: 2,
							labelKey: "executecommand",
							path: "pnpm test -- src/auth",
						},
					],
				})}
				isOpen
				onClose={() => undefined}
			/>,
		)

		expect(screen.getByText("chat:subagents.dashProgress")).toBeInTheDocument()
		expect(screen.getByText("chat:subagents.actions.readfile")).toBeInTheDocument()
		expect(screen.getByText(/jwt\.test\.ts/)).toBeInTheDocument()
		expect(screen.getByText("chat:subagents.actions.executecommand")).toBeInTheDocument()
		// The current action is shown as the live working line.
		expect(screen.getByText("Fixing the jwt signature")).toBeInTheDocument()
		expect(screen.getByText("chat:subagents.dashWorkingOn")).toBeInTheDocument()
	})

	it("shows only the recent activity entries until expanded", () => {
		const activity = Array.from({ length: 8 }, (_, i) => ({
			id: i + 1,
			tool: "read_file",
			ts: i + 1,
			labelKey: "readfile",
			path: `src/file-${i + 1}.ts`,
		}))
		render(
			<SubagentLiveViewer
				runId="run-1"
				title="My run"
				run={runningRun({ activity })}
				isOpen
				onClose={() => undefined}
			/>,
		)

		// Only the five most recent entries are visible initially; the oldest
		// ones are hidden behind the "show more" toggle.
		expect(screen.queryByText(/src\/file-3\.ts/)).not.toBeInTheDocument()
		expect(screen.getByText(/src\/file-4\.ts/)).toBeInTheDocument()
		expect(screen.getByText(/src\/file-8\.ts/)).toBeInTheDocument()

		// Clicking the toggle reveals the full, chronological list.
		act(() => void screen.getByText("chat:subagents.dashShowMoreCount").click())

		expect(screen.getByText(/src\/file-1\.ts/)).toBeInTheDocument()
		expect(screen.getByText("chat:subagents.dashShowLess")).toBeInTheDocument()

		// Clicking again collapses to the recent window.
		act(() => void screen.getByText("chat:subagents.dashShowLess").click())
		expect(screen.queryByText(/src\/file-1\.ts/)).not.toBeInTheDocument()
		expect(screen.getByText("chat:subagents.dashShowMoreCount")).toBeInTheDocument()
	})

	it("follows newer snapshots pushed over subagentUpdate", () => {
		render(<SubagentLiveViewer runId="run-1" title="My run" isOpen onClose={() => undefined} />)

		sendUpdate(runningRun({ currentAction: "Rewriting src/auth/jwt.ts" }))

		expect(screen.getByText("Rewriting src/auth/jwt.ts")).toBeInTheDocument()
	})

	it("stops showing a running run when a cancel update arrives", () => {
		render(<SubagentLiveViewer runId="run-1" title="My run" run={runningRun()} isOpen onClose={() => undefined} />)

		// Running while live.
		expect(screen.getByText("chat:subagents.dashRunning")).toBeInTheDocument()
		expect(screen.queryByText("chat:subagents.dashCancelledOutcome")).not.toBeInTheDocument()

		// A cancel update flips the run to a terminal state.
		sendUpdate(runningRun({ status: "cancelled", completedAt: 2000 }))

		expect(screen.queryByText("chat:subagents.dashRunning")).not.toBeInTheDocument()
		expect(screen.getByText("chat:subagents.dashCancelled")).toBeInTheDocument()
		expect(screen.getByText("chat:subagents.dashConclusion")).toBeInTheDocument()
		expect(screen.getByText("chat:subagents.dashCancelledOutcome")).toBeInTheDocument()
	})

	it("shows no conclusion while running, then adds it when the run finishes", () => {
		const { rerender } = render(
			<SubagentLiveViewer runId="run-1" title="My run" run={runningRun()} isOpen onClose={() => undefined} />,
		)

		expect(screen.queryByText("chat:subagents.dashConclusion")).not.toBeInTheDocument()

		rerender(
			<SubagentLiveViewer
				runId="run-1"
				title="My run"
				run={runningRun({ status: "completed", summary: "Fixed the jwt typing." })}
				isOpen
				onClose={() => undefined}
			/>,
		)

		expect(screen.getByText("chat:subagents.dashConclusion")).toBeInTheDocument()
		expect(screen.getByText("Fixed the jwt typing.")).toBeInTheDocument()
	})

	it("shows the error when the run fails", () => {
		render(
			<SubagentLiveViewer
				runId="run-1"
				title="My run"
				run={runningRun({ status: "failed", error: "patch did not apply" })}
				isOpen
				onClose={() => undefined}
			/>,
		)

		expect(screen.getByText("chat:subagents.dashConclusion")).toBeInTheDocument()
		expect(screen.getByText("patch did not apply")).toBeInTheDocument()
	})
})
