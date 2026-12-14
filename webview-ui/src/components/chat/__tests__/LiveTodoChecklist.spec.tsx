import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import type { TodoItem } from "@roo-code/types"

import { LiveTodoChecklist } from "../LiveTodoChecklist"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, params?: Record<string, unknown>) => {
			if (key === "chat:liveChecklist.title") return "Task progress"
			if (key === "chat:liveChecklist.progress") return `${params?.completed}/${params?.total}`
			return key
		},
	}),
}))

describe("LiveTodoChecklist", () => {
	it("returns null when todos list is empty or missing", () => {
		const { container } = render(<LiveTodoChecklist todos={[]} />)
		expect(container.firstChild).toBeNull()
	})

	it("renders steps expanded while work is in progress and toggles on click", () => {
		const todos: TodoItem[] = [
			{ id: "1", content: "Inspect grouping", status: "completed" },
			{ id: "2", content: "Build checklist card", status: "in_progress" },
			{ id: "3", content: "Run tests", status: "pending" },
		]

		render(<LiveTodoChecklist todos={todos} />)

		expect(screen.getByText("Task progress")).toBeInTheDocument()
		expect(screen.getByText("1/3")).toBeInTheDocument()
		expect(screen.getByText("Inspect grouping")).toBeInTheDocument()
		expect(screen.getByText("Build checklist card")).toBeInTheDocument()
		expect(screen.getByText("Run tests")).toBeInTheDocument()

		fireEvent.click(screen.getByRole("button"))
		expect(screen.queryByText("Inspect grouping")).not.toBeInTheDocument()
		expect(screen.getByText("Build checklist card")).toBeInTheDocument()
	})

	it("starts collapsed once every step is completed", () => {
		const todos: TodoItem[] = [
			{ id: "1", content: "Step one", status: "completed" },
			{ id: "2", content: "Step two", status: "completed" },
		]

		render(<LiveTodoChecklist todos={todos} />)

		expect(screen.getByText("2/2")).toBeInTheDocument()
		expect(screen.queryByText("Step one")).not.toBeInTheDocument()

		fireEvent.click(screen.getByRole("button"))
		expect(screen.getByText("Step one")).toBeInTheDocument()
	})
})
