import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { ClineMessage } from "@roo-code/types"

import { StepGroupRow } from "../StepGroupRow"
import type { StepGroupItem } from "@src/utils/stepGrouping"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, params?: Record<string, unknown>) => {
			if (key === "chat:stepGroup.workedFor") return `Worked for ${params?.duration}`
			if (key === "chat:stepGroup.steps") return `${params?.count} steps`
			if (key === "chat:stepGroup.running") return `Running ${params?.action}`
			if (key === "chat:stepGroup.working") return "Working"
			if (key === "chat:stepGroup.actions.readingFiles") return "file reads"
			if (key === "chat:stepGroup.actions.runningCommand") return "command"
			return key
		},
	}),
}))

const makeMsg = (overrides: Partial<ClineMessage>): ClineMessage => ({
	ts: 1000,
	type: "say",
	...overrides,
})

describe("StepGroupRow", () => {
	it("renders completed summary with duration and step count and toggles inner messages", () => {
		const group: StepGroupItem = {
			kind: "step_group",
			ts: 1000,
			endTs: 13000,
			type: "say",
			isActive: false,
			messages: [
				makeMsg({ ts: 1000, say: "reasoning", text: "Checking" }),
				makeMsg({
					ts: 13000,
					type: "ask",
					ask: "tool",
					text: JSON.stringify({ tool: "readFile" }),
					isAnswered: true,
				}),
			],
		}
		const onToggleExpand = vi.fn()

		const { rerender } = render(
			<StepGroupRow
				group={group}
				isExpanded={false}
				onToggleExpand={onToggleExpand}
				renderMessage={(m) => <div key={m.ts}>{m.text}</div>}
			/>,
		)

		const trigger = screen.getByRole("button")
		expect(trigger).toHaveTextContent("Worked for 12s · 2 steps")
		expect(screen.queryByText("Checking")).not.toBeInTheDocument()

		fireEvent.click(trigger)
		expect(onToggleExpand).toHaveBeenCalledWith(1000)

		rerender(
			<StepGroupRow
				group={group}
				isExpanded={true}
				onToggleExpand={onToggleExpand}
				renderMessage={(m) => <div key={m.ts}>{m.text}</div>}
			/>,
		)
		expect(screen.getByText("Checking")).toBeInTheDocument()
	})

	it("shows active running label when group is active", () => {
		const group: StepGroupItem = {
			kind: "step_group",
			ts: Date.now() - 4000,
			endTs: Date.now(),
			type: "say",
			isActive: true,
			messages: [
				makeMsg({ ts: Date.now() - 4000, say: "reasoning", text: "Plan" }),
				makeMsg({ ts: Date.now(), ask: "command", type: "ask", text: "pnpm test" }),
			],
		}

		render(
			<StepGroupRow
				group={group}
				isExpanded={false}
				onToggleExpand={vi.fn()}
				renderMessage={(m) => <div key={m.ts}>{m.text}</div>}
			/>,
		)

		expect(screen.getByRole("button").textContent).toMatch(/Running command/)
	})
})
