import { renderHook, act } from "@/utils/test-utils"

import type { HistoryItem } from "@roo-code/types"

import { useTaskSearch } from "../useTaskSearch"

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: vi.fn(),
}))

vi.mock("@/utils/highlight", () => ({
	highlightFzfMatch: vi.fn((text) => `<mark>${text}</mark>`),
}))

import { useExtensionState } from "@/context/ExtensionStateContext"
import { highlightFzfMatch } from "@/utils/highlight"

const mockUseExtensionState = useExtensionState as ReturnType<typeof vi.fn>
const mockHighlightFzfMatch = highlightFzfMatch as ReturnType<typeof vi.fn>

const mockTaskHistory: HistoryItem[] = [
	{
		id: "task-1",
		number: 1,
		task: "Create a React component",
		ts: new Date("2022-02-16T12:00:00").getTime(),
		tokensIn: 100,
		tokensOut: 50,
		totalCost: 0.01,
		workspace: "/workspace/project1",
	},
	{
		id: "task-2",
		number: 2,
		task: "Write unit tests",
		ts: new Date("2022-02-17T12:00:00").getTime(),
		tokensIn: 200,
		tokensOut: 100,
		totalCost: 0.02,
		cacheWrites: 25,
		cacheReads: 10,
		workspace: "/workspace/project1",
	},
	{
		id: "task-3",
		number: 3,
		task: "Fix bug in authentication",
		ts: new Date("2022-02-15T12:00:00").getTime(),
		tokensIn: 150,
		tokensOut: 75,
		totalCost: 0.05,
		workspace: "/workspace/project2",
	},
]

describe("useTaskSearch", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		// No acquireVsCodeApi in jsdom: VSCodeAPIWrapper falls back to
		// localStorage for getState/setState, so this resets webview view state.
		localStorage.clear()
		mockUseExtensionState.mockReturnValue({
			taskHistory: mockTaskHistory,
			cwd: "/workspace/project1",
		} as any)
	})

	it("returns all tasks by default", () => {
		const { result } = renderHook(() => useTaskSearch())

		expect(result.current.tasks).toHaveLength(2) // Only tasks from current workspace
		expect(result.current.tasks[0].id).toBe("task-2") // Newest first
		expect(result.current.tasks[1].id).toBe("task-1")
	})

	it("filters tasks by current workspace by default", () => {
		const { result } = renderHook(() => useTaskSearch())

		expect(result.current.tasks).toHaveLength(2)
		expect(result.current.tasks.every((task) => task.workspace === "/workspace/project1")).toBe(true)
	})

	it("shows all workspaces when showAllWorkspaces is true", () => {
		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setShowAllWorkspaces(true)
		})

		expect(result.current.tasks).toHaveLength(3)
		expect(result.current.showAllWorkspaces).toBe(true)
	})

	it("sorts by newest by default", () => {
		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setShowAllWorkspaces(true)
		})

		expect(result.current.sortOption).toBe("newest")
		expect(result.current.tasks[0].id).toBe("task-2") // Feb 17
		expect(result.current.tasks[1].id).toBe("task-1") // Feb 16
		expect(result.current.tasks[2].id).toBe("task-3") // Feb 15
	})

	it("sorts by oldest", () => {
		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setShowAllWorkspaces(true)
			result.current.setSortOption("oldest")
		})

		expect(result.current.tasks[0].id).toBe("task-3") // Feb 15
		expect(result.current.tasks[1].id).toBe("task-1") // Feb 16
		expect(result.current.tasks[2].id).toBe("task-2") // Feb 17
	})

	it("sorts by most expensive", () => {
		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setShowAllWorkspaces(true)
			result.current.setSortOption("mostExpensive")
		})

		expect(result.current.tasks[0].id).toBe("task-3") // $0.05
		expect(result.current.tasks[1].id).toBe("task-2") // $0.02
		expect(result.current.tasks[2].id).toBe("task-1") // $0.01
	})

	it("sorts by most tokens", () => {
		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setShowAllWorkspaces(true)
			result.current.setSortOption("mostTokens")
		})

		// task-2: 200 + 100 + 25 + 10 = 335 tokens
		// task-3: 150 + 75 = 225 tokens
		// task-1: 100 + 50 = 150 tokens
		expect(result.current.tasks[0].id).toBe("task-2")
		expect(result.current.tasks[1].id).toBe("task-3")
		expect(result.current.tasks[2].id).toBe("task-1")
	})

	it("filters tasks by search query", () => {
		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setShowAllWorkspaces(true)
			result.current.setSearchQuery("React")
		})

		expect(result.current.tasks).toHaveLength(1)
		expect(result.current.tasks[0].id).toBe("task-1")
		expect((result.current.tasks[0] as any).highlight).toBe("<mark>Create a React component</mark>")
	})

	it("searches and highlights the custom title of a renamed task", () => {
		mockUseExtensionState.mockReturnValue({
			taskHistory: [{ ...mockTaskHistory[1], title: "Coverage sprint" }],
			cwd: "/workspace/project1",
		})
		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setSearchQuery("Coverage")
		})

		expect(result.current.tasks).toEqual([
			expect.objectContaining({ id: "task-2", highlight: "<mark>Coverage sprint</mark>" }),
		])
	})

	it("searches the generated title and the original prompt of an auto-titled task", () => {
		mockUseExtensionState.mockReturnValue({
			taskHistory: [{ ...mockTaskHistory[1], autoTitle: "Coverage sprint" }],
			cwd: "/workspace/project1",
		})
		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setSearchQuery("Coverage")
		})
		expect(result.current.tasks).toEqual([
			expect.objectContaining({ id: "task-2", highlight: "<mark>Coverage sprint</mark>" }),
		])

		act(() => {
			result.current.setSearchQuery("unit tests")
		})
		expect(result.current.tasks).toEqual([expect.objectContaining({ id: "task-2" })])
	})

	describe("with the real highlighter", () => {
		beforeEach(async () => {
			const actual = await vi.importActual<typeof import("@/utils/highlight")>("@/utils/highlight")
			mockHighlightFzfMatch.mockImplementation(actual.highlightFzfMatch)
		})

		afterEach(() => {
			mockHighlightFzfMatch.mockImplementation((text: string) => `<mark>${text}</mark>`)
		})

		it.each([
			{ name: "only the original prompt", query: "unit tests" },
			{ name: "the title", query: "Docs" },
		])("escapes an HTML-bearing title when the search matches $name", ({ query }) => {
			mockUseExtensionState.mockReturnValue({
				taskHistory: [{ ...mockTaskHistory[1], autoTitle: '<a href="x">Docs</a>' }],
				cwd: "/workspace/project1",
			})
			const { result } = renderHook(() => useTaskSearch())

			act(() => {
				result.current.setSearchQuery(query)
			})

			expect(result.current.tasks).toEqual([expect.objectContaining({ id: "task-2" })])
			const highlight = (result.current.tasks[0] as { highlight?: string }).highlight
			expect(highlight).toContain("&lt;a href=&quot;x&quot;&gt;")
			expect(highlight).not.toContain("<a ")
		})
	})

	it("keeps match positions from a custom title that is longer than the task", () => {
		// "Write unit tests" (16 chars) vs "Coverage sprint with deep tests" (31 chars):
		// with the old task.length bound, every position of "deep" (21-24) would be filtered out.
		mockUseExtensionState.mockReturnValue({
			taskHistory: [{ ...mockTaskHistory[1], title: "Coverage sprint with deep tests" }],
			cwd: "/workspace/project1",
		})
		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setSearchQuery("deep")
		})

		expect(result.current.tasks).toEqual([
			expect.objectContaining({ id: "task-2", highlight: "<mark>Coverage sprint with deep tests</mark>" }),
		])
		// fzf reports positions in match order; normalize before comparing so this pins the
		// position set (21-24), not fzf's internal ordering.
		const lastCall = mockHighlightFzfMatch.mock.calls.at(-1)
		expect(lastCall?.[0]).toBe("Coverage sprint with deep tests")
		expect([...(lastCall?.[1] ?? [])].sort((a, b) => a - b)).toEqual([21, 22, 23, 24])
	})

	it("automatically switches to mostRelevant when searching", () => {
		const { result } = renderHook(() => useTaskSearch())

		// Initially lastNonRelevantSort should be "newest" (the default)
		expect(result.current.lastNonRelevantSort).toBe("newest")

		act(() => {
			result.current.setSortOption("oldest")
		})

		expect(result.current.sortOption).toBe("oldest")

		// Clear lastNonRelevantSort to test the auto-switch behavior
		act(() => {
			result.current.setLastNonRelevantSort(null)
		})

		act(() => {
			result.current.setSearchQuery("test")
		})

		// The hook should automatically switch to mostRelevant when there's a search query
		// and the current sort is not mostRelevant and lastNonRelevantSort is null
		expect(result.current.sortOption).toBe("mostRelevant")
		expect(result.current.lastNonRelevantSort).toBe("oldest")
	})

	it("restores previous sort when clearing search", () => {
		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setSortOption("mostExpensive")
		})

		expect(result.current.sortOption).toBe("mostExpensive")

		// Clear lastNonRelevantSort to enable the auto-switch behavior
		act(() => {
			result.current.setLastNonRelevantSort(null)
		})

		act(() => {
			result.current.setSearchQuery("test")
		})

		expect(result.current.sortOption).toBe("mostRelevant")
		expect(result.current.lastNonRelevantSort).toBe("mostExpensive")

		act(() => {
			result.current.setSearchQuery("")
		})

		expect(result.current.sortOption).toBe("mostExpensive")
		expect(result.current.lastNonRelevantSort).toBe(null)
	})

	it("handles empty task history", () => {
		mockUseExtensionState.mockReturnValue({
			taskHistory: [],
			cwd: "/workspace/project1",
		} as any)

		const { result } = renderHook(() => useTaskSearch())

		expect(result.current.tasks).toHaveLength(0)
	})

	it("filters out tasks without timestamp or task content", () => {
		const incompleteTaskHistory = [
			...mockTaskHistory,
			{
				id: "incomplete-1",
				number: 4,
				task: "",
				ts: Date.now(),
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			},
			{
				id: "incomplete-2",
				number: 5,
				task: "Valid task",
				ts: 0,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			},
		] as HistoryItem[]

		mockUseExtensionState.mockReturnValue({
			taskHistory: incompleteTaskHistory,
			cwd: "/workspace/project1",
		} as any)

		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setShowAllWorkspaces(true)
		})

		// Should only include tasks with both ts and task content
		expect(result.current.tasks).toHaveLength(3)
		expect(result.current.tasks.every((task) => task.ts && task.task)).toBe(true)
	})

	it("handles search with no results", () => {
		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setShowAllWorkspaces(true)
			result.current.setSearchQuery("nonexistent")
		})

		expect(result.current.tasks).toHaveLength(0)
	})

	it("preserves search results order when using mostRelevant sort", () => {
		const { result } = renderHook(() => useTaskSearch())

		act(() => {
			result.current.setShowAllWorkspaces(true)
			result.current.setSearchQuery("test")
			result.current.setSortOption("mostRelevant")
		})

		// When searching, mostRelevant should preserve fzf order
		// When not searching, it should fall back to newest
		expect(result.current.sortOption).toBe("mostRelevant")
	})

	describe("multi-root history scope (#2864)", () => {
		it("keeps tasks of every window root visible while the active root moves", () => {
			// The active editor sits in the second root, as after @-mentioning a
			// file there; tasks of the first root must stay listed.
			mockUseExtensionState.mockReturnValue({
				taskHistory: mockTaskHistory,
				cwd: "/workspace/project2",
				workspaceRoots: ["/workspace/project1", "/workspace/project2"],
			} as any)
			const { result } = renderHook(() => useTaskSearch())

			// Newest first: task-2 (Feb 17), task-1 (Feb 16), task-3 (Feb 15).
			expect(result.current.tasks.map((task) => task.id)).toEqual(["task-2", "task-1", "task-3"])
		})

		it("still hides tasks whose root is not part of this window", () => {
			mockUseExtensionState.mockReturnValue({
				taskHistory: mockTaskHistory,
				cwd: "/workspace/project1",
				workspaceRoots: ["/workspace/project1"],
			} as any)
			const { result } = renderHook(() => useTaskSearch())

			// task-3 lives on /workspace/project2, a root of another window.
			expect(result.current.tasks.map((task) => task.id)).toEqual(["task-2", "task-1"])
		})

		it("matches only the posted cwd when the host posts no roots", () => {
			mockUseExtensionState.mockReturnValue({
				taskHistory: mockTaskHistory,
				cwd: "/workspace/project1",
				workspaceRoots: [],
			} as any)
			const { result } = renderHook(() => useTaskSearch())

			expect(result.current.tasks.map((task) => task.id)).toEqual(["task-2", "task-1"])
		})

		it("restores the persisted All choice on a fresh mount", () => {
			// task-3 lives on a root no window here has open, so only the All
			// choice can list it: a scope fallback would drop it again.
			mockUseExtensionState.mockReturnValue({
				taskHistory: mockTaskHistory,
				cwd: "/workspace/project1",
				workspaceRoots: ["/workspace/project1"],
			} as any)
			const first = renderHook(() => useTaskSearch())
			expect(first.result.current.tasks.map((task) => task.id)).toEqual(["task-2", "task-1"])
			act(() => {
				first.result.current.setShowAllWorkspaces(true)
			})
			// The All scope lists tasks of every window, the foreign root included.
			expect(first.result.current.tasks.map((task) => task.id)).toEqual(["task-2", "task-1", "task-3"])
			first.unmount()

			// A remount (window reload, view re-open) keeps the user's choice.
			const second = renderHook(() => useTaskSearch())
			expect(second.result.current.showAllWorkspaces).toBe(true)
			expect(second.result.current.tasks.map((task) => task.id)).toEqual(["task-2", "task-1", "task-3"])
			second.unmount()
		})

		it("starts scoped to the current window when nothing is persisted", () => {
			const { result } = renderHook(() => useTaskSearch())

			expect(result.current.showAllWorkspaces).toBe(false)
			expect(result.current.tasks.map((task) => task.id)).toEqual(["task-2", "task-1"])
		})

		it("propagates a scope change to every mounted instance", () => {
			// HistoryView and the Home preview each mount the hook, and the
			// preview stays mounted while the History tab is open: a toggle
			// must re-scope both lists at once, not wait for a remount.
			const view = renderHook(() => useTaskSearch())
			const preview = renderHook(() => useTaskSearch())
			expect(preview.result.current.showAllWorkspaces).toBe(false)
			expect(preview.result.current.tasks.map((task) => task.id)).toEqual(["task-2", "task-1"])

			act(() => {
				view.result.current.setShowAllWorkspaces(true)
			})

			expect(view.result.current.showAllWorkspaces).toBe(true)
			expect(preview.result.current.showAllWorkspaces).toBe(true)
			expect(preview.result.current.tasks.map((task) => task.id)).toEqual(["task-2", "task-1", "task-3"])

			act(() => {
				view.result.current.setShowAllWorkspaces(false)
			})

			expect(preview.result.current.showAllWorkspaces).toBe(false)
			expect(preview.result.current.tasks.map((task) => task.id)).toEqual(["task-2", "task-1"])
			view.unmount()
			preview.unmount()
		})
	})
})
