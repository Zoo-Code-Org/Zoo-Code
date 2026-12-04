import type { ApiMessage } from "../../task-persistence"
import { formatEnvironmentBlock } from "../../environment/environmentSnapshots"
import { projectEnvironmentHistory } from "../projectEnvironmentHistory"

const text = (value: string) => ({ type: "text" as const, text: value })
const current = (value: string) =>
	text(`<environment_details>\n<current_environment>\n${value}\n</current_environment>\n</environment_details>`)

describe("projectEnvironmentHistory", () => {
	it("drops only the older current-state blocks, retaining terminal output verbatim", () => {
		const observations = text(`<environment_observations>
# Actively Running Terminals
### New Output
# Current Mode
error from the script
====

REMINDERS

more terminal output
</environment_observations>`)
		const oldState = current("# VSCode Visible Files\nold.ts\n\n====\n\nREMINDERS\nold checklist")
		const latestState = current("# VSCode Visible Files\nnew.ts\n\n====\n\nREMINDERS\nnew checklist")
		const older: ApiMessage = { role: "user", content: [text("user request"), oldState, observations] }
		const tool: ApiMessage = {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "call-1", content: "tool output" }],
		}
		const latest: ApiMessage = { role: "user", content: [latestState] }

		const projected = projectEnvironmentHistory([older, tool, latest])

		expect(projected[0].content).toEqual([text("user request"), observations])
		expect(projected[1]).toBe(tool)
		expect(projected[2]).toBe(latest)
		expect(older.content).toEqual([text("user request"), oldState, observations])
	})

	it("keeps legacy combined blocks intact even when newer current state is present", () => {
		const older: ApiMessage = {
			role: "user",
			content: [
				text(
					"<environment_details>\n# Actively Running Terminals\n# Current Mode\nerror\n====\n\nREMINDERS\noutput\n</environment_details>",
				),
			],
		}
		const latest: ApiMessage = { role: "user", content: [current("# Current Mode\ncode")] }
		const projected = projectEnvironmentHistory([older, latest])
		expect(projected[0]).toBe(older)
		expect(projected[1]).toBe(latest)
	})

	it("removes empty stale state turns and retains matching text from the assistant", () => {
		const older: ApiMessage = { role: "user", content: [current("old state")] }
		const assistant: ApiMessage = { role: "assistant", content: [current("example")] }
		const latest: ApiMessage = { role: "user", content: [current("new state")] }

		expect(projectEnvironmentHistory([older, assistant, latest])).toEqual([assistant, latest])
	})

	it("keeps the most recent workspace listing independently of current state", () => {
		const oldWorkspace = text(formatEnvironmentBlock("workspace_snapshot", "old file listing"))
		const newWorkspace = text(formatEnvironmentBlock("workspace_snapshot", "new file listing"))
		const first: ApiMessage = { role: "user", content: [text("first"), oldWorkspace, current("old state")] }
		const second: ApiMessage = { role: "user", content: [text("second"), newWorkspace, current("new state")] }
		const last: ApiMessage = { role: "user", content: [current("latest")] }

		const projected = projectEnvironmentHistory([first, second, last])

		expect(projected.map(({ content }) => content)).toEqual([
			[text("first")],
			[text("second"), newWorkspace],
			last.content,
		])
		expect(first.content).toContain(oldWorkspace)
	})

	it("keeps only the last snapshot of each kind within a single message", () => {
		const earlier = current("earlier state")
		const final = current("final state")
		const observations = text("important terminal output")
		const message: ApiMessage = { role: "user", content: [earlier, observations, earlier, final] }

		expect(projectEnvironmentHistory([message])).toEqual([{ ...message, content: [observations, final] }])
		expect(message.content).toEqual([earlier, observations, earlier, final])
	})

	it("returns history untouched when no structured state is present", () => {
		const history: ApiMessage[] = [{ role: "user", content: "Explain <environment_details> tags" }]
		expect(projectEnvironmentHistory(history)).toBe(history)
	})
})
