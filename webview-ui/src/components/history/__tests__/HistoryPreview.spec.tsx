import { render, screen, renderHook, act } from "@/utils/test-utils"

import type { HistoryItem } from "@roo-code/types"

import HistoryPreview from "../HistoryPreview"
import type { TaskGroup } from "../types"

vi.mock("../useTaskSearch")
vi.mock("../useGroupedTasks")
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: vi.fn(),
}))

vi.mock("../TaskGroupItem", () => {
	return {
		default: vi.fn(({ group, variant }) => (
			<div data-testid={`task-group-${group.parent.id}`} data-variant={variant}>
				{group.parent.task}
			</div>
		)),
	}
})

import { useTaskSearch } from "../useTaskSearch"
import { useGroupedTasks } from "../useGroupedTasks"
import { useExtensionState } from "@/context/ExtensionStateContext"
import TaskGroupItem from "../TaskGroupItem"

const mockUseTaskSearch = useTaskSearch as any
const mockUseGroupedTasks = useGroupedTasks as any
const mockUseExtensionState = useExtensionState as any
const mockTaskGroupItem = TaskGroupItem as any

const mockTasks: HistoryItem[] = [
	{
		id: "task-1",
		number: 1,
		task: "First task",
		ts: 600,
		tokensIn: 100,
		tokensOut: 50,
		totalCost: 0.01,
	},
	{
		id: "task-2",
		number: 2,
		task: "Second task",
		ts: 500,
		tokensIn: 200,
		tokensOut: 100,
		totalCost: 0.02,
	},
	{
		id: "task-3",
		number: 3,
		task: "Third task",
		ts: 400,
		tokensIn: 150,
		tokensOut: 75,
		totalCost: 0.015,
	},
	{
		id: "task-4",
		number: 4,
		task: "Fourth task",
		ts: 300,
		tokensIn: 300,
		tokensOut: 150,
		totalCost: 0.03,
	},
	{
		id: "task-5",
		number: 5,
		task: "Fifth task",
		ts: 200,
		tokensIn: 250,
		tokensOut: 125,
		totalCost: 0.025,
	},
	{
		id: "task-6",
		number: 6,
		task: "Sixth task",
		ts: 100,
		tokensIn: 400,
		tokensOut: 200,
		totalCost: 0.04,
	},
]

// Helper to create mock groups from tasks
function createMockGroups(tasks: HistoryItem[]): TaskGroup[] {
	return tasks.map((task) => ({
		parent: { ...task, isSubtask: false },
		subtasks: [],
		isExpanded: false,
	}))
}

// Mixed roots: tasks 1/3/5 belong to this window, 2/4/6 to another one, so
// only the All choice can show the even-numbered tasks (#2864).
const scopeTasks: HistoryItem[] = [
	{
		id: "task-1",
		number: 1,
		task: "Window task one",
		ts: 600,
		tokensIn: 100,
		tokensOut: 50,
		totalCost: 0.01,
		workspace: "/workspace/project1",
	},
	{
		id: "task-2",
		number: 2,
		task: "Foreign task one",
		ts: 500,
		tokensIn: 200,
		tokensOut: 100,
		totalCost: 0.02,
		workspace: "/workspace/project2",
	},
	{
		id: "task-3",
		number: 3,
		task: "Window task two",
		ts: 400,
		tokensIn: 150,
		tokensOut: 75,
		totalCost: 0.015,
		workspace: "/workspace/project1",
	},
	{
		id: "task-4",
		number: 4,
		task: "Foreign task two",
		ts: 300,
		tokensIn: 300,
		tokensOut: 150,
		totalCost: 0.03,
		workspace: "/workspace/project2",
	},
	{
		id: "task-5",
		number: 5,
		task: "Window task three",
		ts: 200,
		tokensIn: 250,
		tokensOut: 125,
		totalCost: 0.025,
		workspace: "/workspace/project1",
	},
	{
		id: "task-6",
		number: 6,
		task: "Foreign task three",
		ts: 100,
		tokensIn: 400,
		tokensOut: 200,
		totalCost: 0.04,
		workspace: "/workspace/project2",
	},
]

const renderedGroupIds = (container: HTMLElement): (string | null)[] =>
	Array.from(container.querySelectorAll("[data-testid^='task-group-']")).map((el) => el.getAttribute("data-testid"))

describe("HistoryPreview", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		// No acquireVsCodeApi in jsdom: the real useTaskSearch persists the
		// All choice through the localStorage fallback of utils/vscode.
		localStorage.clear()
	})

	it("renders nothing when no tasks are available", () => {
		mockUseTaskSearch.mockReturnValue({
			tasks: [],
			searchQuery: "",
			setSearchQuery: vi.fn(),
			sortOption: "newest",
			setSortOption: vi.fn(),
			lastNonRelevantSort: null,
			setLastNonRelevantSort: vi.fn(),
			showAllWorkspaces: false,
			setShowAllWorkspaces: vi.fn(),
		})

		mockUseGroupedTasks.mockReturnValue({
			groups: [],
			flatTasks: null,
			toggleExpand: vi.fn(),
			isSearchMode: false,
		})

		const { container } = render(<HistoryPreview />)

		// Should render the container but no task groups
		expect(container.firstChild).toHaveClass("flex", "flex-col", "gap-1")
		expect(screen.queryByTestId(/task-group-/)).not.toBeInTheDocument()
	})

	it("renders up to 4 groups when tasks are available", () => {
		mockUseTaskSearch.mockReturnValue({
			tasks: mockTasks,
			searchQuery: "",
			setSearchQuery: vi.fn(),
			sortOption: "newest",
			setSortOption: vi.fn(),
			lastNonRelevantSort: null,
			setLastNonRelevantSort: vi.fn(),
			showAllWorkspaces: false,
			setShowAllWorkspaces: vi.fn(),
		})

		const mockGroups = createMockGroups(mockTasks)
		mockUseGroupedTasks.mockReturnValue({
			groups: mockGroups,
			flatTasks: null,
			toggleExpand: vi.fn(),
			isSearchMode: false,
		})

		render(<HistoryPreview />)

		// Should render only the first 4 groups
		expect(screen.getByTestId("task-group-task-1")).toBeInTheDocument()
		expect(screen.getByTestId("task-group-task-2")).toBeInTheDocument()
		expect(screen.getByTestId("task-group-task-3")).toBeInTheDocument()
		expect(screen.getByTestId("task-group-task-4")).toBeInTheDocument()
		expect(screen.queryByTestId("task-group-task-5")).not.toBeInTheDocument()
		expect(screen.queryByTestId("task-group-task-6")).not.toBeInTheDocument()
	})

	it("renders all groups when there are 4 or fewer", () => {
		const threeTasks = mockTasks.slice(0, 3)
		mockUseTaskSearch.mockReturnValue({
			tasks: threeTasks,
			searchQuery: "",
			setSearchQuery: vi.fn(),
			sortOption: "newest",
			setSortOption: vi.fn(),
			lastNonRelevantSort: null,
			setLastNonRelevantSort: vi.fn(),
			showAllWorkspaces: false,
			setShowAllWorkspaces: vi.fn(),
		})

		const mockGroups = createMockGroups(threeTasks)
		mockUseGroupedTasks.mockReturnValue({
			groups: mockGroups,
			flatTasks: null,
			toggleExpand: vi.fn(),
			isSearchMode: false,
		})

		render(<HistoryPreview />)

		expect(screen.getByTestId("task-group-task-1")).toBeInTheDocument()
		expect(screen.getByTestId("task-group-task-2")).toBeInTheDocument()
		expect(screen.getByTestId("task-group-task-3")).toBeInTheDocument()
		expect(screen.queryByTestId("task-group-task-4")).not.toBeInTheDocument()
		expect(screen.queryByTestId("task-group-task-5")).not.toBeInTheDocument()
		expect(screen.queryByTestId("task-group-task-6")).not.toBeInTheDocument()
	})

	it("renders only 1 group when there is only 1 task", () => {
		const oneTask = mockTasks.slice(0, 1)
		mockUseTaskSearch.mockReturnValue({
			tasks: oneTask,
			searchQuery: "",
			setSearchQuery: vi.fn(),
			sortOption: "newest",
			setSortOption: vi.fn(),
			lastNonRelevantSort: null,
			setLastNonRelevantSort: vi.fn(),
			showAllWorkspaces: false,
			setShowAllWorkspaces: vi.fn(),
		})

		const mockGroups = createMockGroups(oneTask)
		mockUseGroupedTasks.mockReturnValue({
			groups: mockGroups,
			flatTasks: null,
			toggleExpand: vi.fn(),
			isSearchMode: false,
		})

		render(<HistoryPreview />)

		expect(screen.getByTestId("task-group-task-1")).toBeInTheDocument()
		expect(screen.queryByTestId("task-group-task-2")).not.toBeInTheDocument()
	})

	it("passes correct props to TaskGroupItem components", () => {
		const threeTasks = mockTasks.slice(0, 3)
		mockUseTaskSearch.mockReturnValue({
			tasks: threeTasks,
			searchQuery: "",
			setSearchQuery: vi.fn(),
			sortOption: "newest",
			setSortOption: vi.fn(),
			lastNonRelevantSort: null,
			setLastNonRelevantSort: vi.fn(),
			showAllWorkspaces: false,
			setShowAllWorkspaces: vi.fn(),
		})

		const mockGroups = createMockGroups(threeTasks)
		mockUseGroupedTasks.mockReturnValue({
			groups: mockGroups,
			flatTasks: null,
			toggleExpand: vi.fn(),
			isSearchMode: false,
		})

		render(<HistoryPreview />)

		// Verify TaskGroupItem was called with correct props for first 3 groups
		expect(mockTaskGroupItem).toHaveBeenCalledWith(
			expect.objectContaining({
				group: mockGroups[0],
				variant: "compact",
			}),
			expect.anything(),
		)
		expect(mockTaskGroupItem).toHaveBeenCalledWith(
			expect.objectContaining({
				group: mockGroups[1],
				variant: "compact",
			}),
			expect.anything(),
		)
		expect(mockTaskGroupItem).toHaveBeenCalledWith(
			expect.objectContaining({
				group: mockGroups[2],
				variant: "compact",
			}),
			expect.anything(),
		)
	})

	it("displays the header and view all button", () => {
		mockUseTaskSearch.mockReturnValue({
			tasks: mockTasks,
			searchQuery: "",
			setSearchQuery: vi.fn(),
			sortOption: "newest",
			setSortOption: vi.fn(),
			lastNonRelevantSort: null,
			setLastNonRelevantSort: vi.fn(),
			showAllWorkspaces: false,
			setShowAllWorkspaces: vi.fn(),
		})

		const mockGroups = createMockGroups(mockTasks)
		mockUseGroupedTasks.mockReturnValue({
			groups: mockGroups,
			flatTasks: null,
			toggleExpand: vi.fn(),
			isSearchMode: false,
		})

		render(<HistoryPreview />)

		// Should show header and view all button
		expect(screen.getByText("history:recentTasks")).toBeInTheDocument()
		expect(screen.getByText("history:viewAllHistory")).toBeInTheDocument()
	})

	it("lists tasks of other windows when the persisted All choice is on (#2864)", async () => {
		// Deliberate: Home shares the hook, so an All choice made in History
		// (persisted in webview view state) widens the Home preview too. The
		// user opted in via the History selector and reverts it there.
		// Real hooks below: a double must not scope or truncate for the
		// component, or this test cannot catch Home ignoring scope changes.
		const actualHooks = await Promise.all([
			vi.importActual<typeof import("../useTaskSearch")>("../useTaskSearch"),
			vi.importActual<typeof import("../useGroupedTasks")>("../useGroupedTasks"),
		])
		mockUseTaskSearch.mockImplementation(() => actualHooks[0].useTaskSearch())
		mockUseGroupedTasks.mockImplementation((tasks: HistoryItem[], searchQuery: string) =>
			actualHooks[1].useGroupedTasks(tasks, searchQuery),
		)
		mockUseExtensionState.mockReturnValue({
			taskHistory: scopeTasks,
			cwd: "/workspace/project1",
			workspaceRoots: ["/workspace/project1"],
		})

		// Current scope: only this window's three tasks render.
		const scoped = render(<HistoryPreview />)
		expect(renderedGroupIds(scoped.container)).toEqual([
			"task-group-task-1",
			"task-group-task-3",
			"task-group-task-5",
		])
		scoped.unmount()

		// The All choice persists in webview view state (localStorage here),
		// so a fresh Home mount starts widened to every window.
		localStorage.setItem("vscodeState", JSON.stringify({ showAllWorkspaces: true }))
		const restored = render(<HistoryPreview />)
		// All six real groups reach the component: the fifth and sixth are
		// cut by the component's own limit, not by a test double.
		expect(renderedGroupIds(restored.container)).toEqual([
			"task-group-task-1",
			"task-group-task-2",
			"task-group-task-3",
			"task-group-task-4",
		])
		restored.unmount()
		localStorage.clear()

		// A mounted preview follows a live scope change from the History
		// instance without a remount.
		const history = renderHook(() => actualHooks[0].useTaskSearch())
		const live = render(<HistoryPreview />)
		expect(renderedGroupIds(live.container)).toEqual([
			"task-group-task-1",
			"task-group-task-3",
			"task-group-task-5",
		])
		act(() => {
			history.result.current.setShowAllWorkspaces(true)
		})
		expect(renderedGroupIds(live.container)).toEqual([
			"task-group-task-1",
			"task-group-task-2",
			"task-group-task-3",
			"task-group-task-4",
		])
		live.unmount()
		history.unmount()
	})

	it("calls toggleExpand when onToggleExpand is called", () => {
		const oneTask = mockTasks.slice(0, 1)
		mockUseTaskSearch.mockReturnValue({
			tasks: oneTask,
			searchQuery: "",
			setSearchQuery: vi.fn(),
			sortOption: "newest",
			setSortOption: vi.fn(),
			lastNonRelevantSort: null,
			setLastNonRelevantSort: vi.fn(),
			showAllWorkspaces: false,
			setShowAllWorkspaces: vi.fn(),
		})

		const mockToggleExpand = vi.fn()
		const mockGroups = createMockGroups(oneTask)
		mockUseGroupedTasks.mockReturnValue({
			groups: mockGroups,
			flatTasks: null,
			toggleExpand: mockToggleExpand,
			isSearchMode: false,
		})

		render(<HistoryPreview />)

		// Verify TaskGroupItem received onToggleExpand prop
		expect(mockTaskGroupItem).toHaveBeenCalledWith(
			expect.objectContaining({
				onToggleExpand: expect.any(Function),
			}),
			expect.anything(),
		)

		// Call the onToggleExpand function passed to TaskGroupItem
		const callArgs = mockTaskGroupItem.mock.calls[0][0]
		callArgs.onToggleExpand()

		// Verify toggleExpand was called with the parent id
		expect(mockToggleExpand).toHaveBeenCalledWith("task-1")
	})
})
