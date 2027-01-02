import { providerIdentifiers } from "@roo-code/types"
// npx vitest src/components/chat/__tests__/TaskHeader.spec.tsx

import React from "react"
import { act } from "@testing-library/react"
import { renderWithExtensionState, screen, fireEvent } from "@/utils/test-utils"

import type { ProviderSettings } from "@roo-code/types"

import TaskHeader, { TaskHeaderProps } from "../TaskHeader"

// Mock i18n
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => key, // Simple mock that returns the key
	}),
}))

vi.mock("react-i18next", () => ({
	// Mock initReactI18next to prevent initialization errors in tests
	initReactI18next: {
		type: "3rdParty",
		init: vi.fn(),
	},
}))

// Mock the vscode API - use vi.hoisted to ensure the mock is available when vi.mock is hoisted
const { mockPostMessage } = vi.hoisted(() => ({
	mockPostMessage: vi.fn(),
}))
vi.mock("@/utils/vscode", () => ({
	vscode: {
		postMessage: mockPostMessage,
	},
}))

// Mock the VSCodeBadge component
vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeBadge: ({ children }: { children: React.ReactNode }) => <div data-testid="vscode-badge">{children}</div>,
}))

vi.mock("@src/components/common/DismissibleUpsell", () => ({
	default: ({
		children,
		onClick,
		upsellId,
	}: {
		children: React.ReactNode
		onClick?: () => void
		upsellId: string
	}) => (
		<button type="button" data-testid={`upsell-${upsellId}`} onClick={onClick}>
			{children}
		</button>
	),
}))

// Create a variable to hold the mock state
const mockExtensionState: {
	apiConfiguration: ProviderSettings
	currentTaskItem: { id: string; task?: string; title?: string; autoTitle?: string } | null
	clineMessages: any[]
	taskHistory: any[]
	zooCodeIsAuthenticated?: boolean
	zooCodeBaseUrl?: string
	remoteControlEnabled?: boolean
	remoteControlSessionActive?: boolean
	remoteControlNeedsGateway?: boolean
	remoteControlAvailable?: boolean
	renderContext?: "sidebar" | "editor"
	timeFormat?: "auto" | "12h" | "24h"
	dateFormat?: "auto" | "mdy" | "dmy" | "ymd"
} = {
	apiConfiguration: {
		apiProvider: providerIdentifiers.anthropic,
		apiKey: "test-api-key",
		apiModelId: "claude-3-opus-20240229",
	} as ProviderSettings,
	currentTaskItem: { id: "test-task-id" },
	clineMessages: [],
	taskHistory: [],
	zooCodeIsAuthenticated: false,
	remoteControlEnabled: false,
	remoteControlSessionActive: false,
	remoteControlAvailable: false,
}

// Mock the ExtensionStateContext
vi.mock("@src/context/ExtensionStateContext", () => ({
	ExtensionStateContextProvider: ({ children }: any) => children,
	useExtensionState: () => mockExtensionState,
}))

// Mock findLastIndex from @roo/array
vi.mock("@roo/array", () => ({
	findLastIndex: (array: any[], predicate: (item: any) => boolean) => {
		for (let i = array.length - 1; i >= 0; i--) {
			if (predicate(array[i])) {
				return i
			}
		}
		return -1
	},
}))

// Create a variable to hold the mock model info for useSelectedModel
let mockModelInfo: { contextWindow: number; maxTokens: number; supportsPromptCache?: boolean } | undefined

beforeEach(() => {
	mockModelInfo = { contextWindow: 1000, maxTokens: 200, supportsPromptCache: true }
	mockMaxOutputTokens = 0
})

// Mock useSelectedModel hook
vi.mock("@/components/ui/hooks/useSelectedModel", () => ({
	useSelectedModel: () => ({
		provider: providerIdentifiers.anthropic,
		id: "test-model",
		info: mockModelInfo,
		isLoading: false,
		isError: false,
	}),
}))

// Mock getModelMaxOutputTokens from @roo/api
let mockMaxOutputTokens = 0
vi.mock("@roo/api", () => ({
	getModelMaxOutputTokens: () => mockMaxOutputTokens,
}))

describe("TaskHeader", () => {
	const defaultProps: TaskHeaderProps = {
		task: { type: "say", ts: Date.now(), text: "Test task", images: [] },
		tokensIn: 100,
		tokensOut: 50,
		totalCost: 0.05,
		contextTokens: 200,
		buttonsDisabled: false,
		handleCondenseContext: vi.fn(),
	}

	const renderTaskHeader = (props: Partial<TaskHeaderProps> = {}) => {
		return renderWithExtensionState(<TaskHeader {...defaultProps} {...props} />)
	}

	it("should display cost when totalCost is greater than 0", () => {
		renderTaskHeader()
		expect(screen.getByText("$0.05")).toBeInTheDocument()
	})

	it("should not display cost when totalCost is 0", () => {
		renderTaskHeader({ totalCost: 0 })
		expect(screen.queryByText("$0.0000")).not.toBeInTheDocument()
	})

	it("should not display cost when totalCost is null", () => {
		renderTaskHeader({ totalCost: null as any })
		expect(screen.queryByText(/\$/)).not.toBeInTheDocument()
	})

	it("should not display cost when totalCost is undefined", () => {
		renderTaskHeader({ totalCost: undefined as any })
		expect(screen.queryByText(/\$/)).not.toBeInTheDocument()
	})

	it("should not display cost when totalCost is NaN", () => {
		renderTaskHeader({ totalCost: NaN })
		expect(screen.queryByText(/\$/)).not.toBeInTheDocument()
	})

	it("should render the condense context button in the collapsed state", () => {
		renderTaskHeader()
		// Button is visible without expanding the task header
		const buttons = screen.getAllByRole("button")
		const condenseButton = buttons.find((button) => button.querySelector("svg.lucide-list-chevrons-down-up"))
		expect(condenseButton).toBeDefined()
		expect(condenseButton?.querySelector("svg")).toBeInTheDocument()
	})

	it("should render the condense context button when expanded", () => {
		renderTaskHeader()
		const taskHeader = screen.getByText("Test task")
		fireEvent.click(taskHeader)

		const buttons = screen.getAllByRole("button")
		const condenseButton = buttons.find((button) => button.querySelector("svg.lucide-list-chevrons-down-up"))
		expect(condenseButton).toBeDefined()
		expect(condenseButton?.querySelector("svg")).toBeInTheDocument()
	})

	describe("when the task was sent", () => {
		const SENT = new Date(2024, 2, 7, 14, 41, 0, 0).getTime() // years back: a date, not "Today"
		const expand = () => fireEvent.click(screen.getByText("Test task"))
		const task = { ...defaultProps.task, ts: SENT }

		afterEach(() => {
			delete mockExtensionState.timeFormat
			delete mockExtensionState.dateFormat
		})

		it("shows the time under the expanded task, in the chosen time and date format", () => {
			Object.assign(mockExtensionState, { timeFormat: "24h", dateFormat: "ymd" })
			renderWithExtensionState(<TaskHeader {...defaultProps} task={task} />)
			expand()

			const timestamp = screen.getByTestId("message-timestamp")
			expect(timestamp.textContent).toContain("2024-03-07")
			expect(timestamp.textContent).toContain("14:41")
			expect(timestamp).toHaveAttribute("datetime", new Date(SENT).toISOString())
		})

		it("follows a different format", () => {
			Object.assign(mockExtensionState, { timeFormat: "12h", dateFormat: "dmy" })
			renderWithExtensionState(<TaskHeader {...defaultProps} task={task} />)
			expand()

			const text = screen.getByTestId("message-timestamp").textContent!
			expect(text).toContain("07/03/2024")
			expect(text).toMatch(/2:41\s?PM/i)
		})

		it.each([
			["zero", 0],
			["negative", -1],
			["not a number", Number.NaN],
			["beyond the range of a date", 8.64e15 + 1],
		])("shows no time, and still the expanded task, when the task's time is %s", (_name, ts) => {
			renderWithExtensionState(<TaskHeader {...defaultProps} task={{ ...defaultProps.task, ts }} />)

			expand()

			expect(screen.getByText("chat:task.title")).toBeInTheDocument()
			expect(screen.queryByTestId("message-timestamp")).not.toBeInTheDocument()
		})

		it("leaves no empty block under the expanded task when the time is invalid", () => {
			const valid = renderWithExtensionState(<TaskHeader {...defaultProps} task={task} />)
			expand()
			const withTime = valid.container.querySelectorAll("div").length
			valid.unmount()

			const invalid = renderWithExtensionState(
				<TaskHeader {...defaultProps} task={{ ...defaultProps.task, ts: 0 }} />,
			)
			expand()

			expect(invalid.container.querySelectorAll("div").length).toBe(withTime - 1)
		})

		it("is not shown while the task is collapsed", () => {
			renderWithExtensionState(<TaskHeader {...defaultProps} task={task} />)

			expect(screen.queryByTestId("message-timestamp")).not.toBeInTheDocument()
		})

		it("keeps the task expanded when the time is clicked, as for the other controls under the task", () => {
			renderWithExtensionState(<TaskHeader {...defaultProps} task={task} />)
			expand()
			expect(screen.getByText("chat:task.title")).toBeInTheDocument()

			fireEvent.click(screen.getByTestId("message-timestamp"))

			expect(screen.getByText("chat:task.title")).toBeInTheDocument()
		})
	})

	it("should call handleCondenseContext when condense context button is clicked", () => {
		const handleCondenseContext = vi.fn()
		renderTaskHeader({ handleCondenseContext })

		// Button is clickable in collapsed state without expanding first
		const buttons = screen.getAllByRole("button")
		const condenseButton = buttons.find((button) => button.querySelector("svg.lucide-list-chevrons-down-up"))
		expect(condenseButton).toBeDefined()
		fireEvent.click(condenseButton!)
		expect(handleCondenseContext).toHaveBeenCalledWith("test-task-id")
		// Clicking the condense button must not expand the header (stopPropagation guard).
		// The expanded state renders the "chat:task.title" label, which stays absent while collapsed.
		expect(screen.queryByText("chat:task.title")).not.toBeInTheDocument()
	})

	it("should disable the condense context button when buttonsDisabled is true", () => {
		const handleCondenseContext = vi.fn()
		renderTaskHeader({ buttonsDisabled: true, handleCondenseContext })

		// Button is disabled in collapsed state without expanding first
		const buttons = screen.getAllByRole("button")
		const condenseButton = buttons.find((button) => button.querySelector("svg.lucide-list-chevrons-down-up"))
		expect(condenseButton).toBeDefined()
		expect(condenseButton).toBeDisabled()
		fireEvent.click(condenseButton!)
		expect(handleCondenseContext).not.toHaveBeenCalled()
	})

	describe("Back to parent task button", () => {
		beforeEach(() => {
			mockPostMessage.mockClear()
		})

		it("should not show back button when parentTaskId is not provided", () => {
			renderTaskHeader()
			expect(screen.queryByText("chat:task.backToParentTask")).not.toBeInTheDocument()
		})

		it("should not show back button when parentTaskId is undefined", () => {
			renderTaskHeader({ parentTaskId: undefined })
			expect(screen.queryByText("chat:task.backToParentTask")).not.toBeInTheDocument()
		})

		it("should show back button when parentTaskId is provided", () => {
			renderTaskHeader({ parentTaskId: "parent-task-123" })
			expect(screen.getByText("chat:task.backToParentTask")).toBeInTheDocument()
		})

		it("should call vscode.postMessage with showTaskWithId when back button is clicked", () => {
			renderTaskHeader({ parentTaskId: "parent-task-123" })

			const backButton = screen.getByText("chat:task.backToParentTask")
			fireEvent.click(backButton)

			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showTaskWithId",
				text: "parent-task-123",
			})
		})

		it("should show back button with ArrowLeft icon", () => {
			renderTaskHeader({ parentTaskId: "parent-task-123" })

			// Find the button containing the back text and verify it has the ArrowLeft icon
			const backButton = screen.getByText("chat:task.backToParentTask").closest("button")
			expect(backButton).toBeInTheDocument()
			expect(backButton?.querySelector("svg.lucide-arrow-left")).toBeInTheDocument()
		})
	})

	describe("Delegated parent waiting-on-subtask banner", () => {
		beforeEach(() => {
			mockPostMessage.mockClear()
		})

		afterEach(() => {
			mockExtensionState.currentTaskItem = { id: "test-task-id" }
			mockExtensionState.taskHistory = []
		})

		it("does not show the banner when currentTaskItem is not delegated", () => {
			mockExtensionState.currentTaskItem = { id: "test-task-id", status: "active" } as any
			renderTaskHeader()
			expect(screen.queryByText("chat:task.waitingOnSubtask")).not.toBeInTheDocument()
		})

		it("shows the banner when currentTaskItem is delegated with an awaitingChildId", () => {
			mockExtensionState.currentTaskItem = {
				id: "parent-1",
				status: "delegated",
				awaitingChildId: "child-1",
			} as any
			renderTaskHeader()
			expect(screen.getByText("chat:task.waitingOnSubtask")).toBeInTheDocument()
		})

		it("navigates to the awaited child when the banner is clicked", () => {
			mockExtensionState.currentTaskItem = {
				id: "parent-1",
				status: "delegated",
				awaitingChildId: "child-1",
			} as any
			renderTaskHeader()

			fireEvent.click(screen.getByText("chat:task.waitingOnSubtask"))

			expect(mockPostMessage).toHaveBeenCalledWith({ type: "showTaskWithId", text: "child-1" })
		})

		it("does not show an Abandon button (removed: implicit sever on re-delegation)", () => {
			mockExtensionState.currentTaskItem = {
				id: "parent-1",
				status: "delegated",
				awaitingChildId: "child-1",
			} as any
			renderTaskHeader()

			expect(screen.getByText("chat:task.waitingOnSubtask")).toBeInTheDocument()
			expect(screen.queryByText("history:abandonSubtask")).not.toBeInTheDocument()
		})
	})

	describe("Rename", () => {
		beforeEach(() => {
			mockPostMessage.mockClear()
			mockExtensionState.currentTaskItem = { id: "test-task-id", task: "Test task" }
		})

		afterEach(() => {
			mockExtensionState.currentTaskItem = { id: "test-task-id" }
		})

		it("shows the custom title instead of the first message when the task is renamed", () => {
			mockExtensionState.currentTaskItem = { id: "test-task-id", task: "Test task", title: "My title" }
			renderTaskHeader()

			expect(screen.getByText("My title")).toBeInTheDocument()
			expect(screen.queryByText("Test task")).not.toBeInTheDocument()
		})

		it.each([
			["the custom title over the generated title", "My title", "Generated", "My title"],
			["the generated title without a custom title", undefined, "Generated", "Generated"],
		])("shows %s in the collapsed header", (_label, title, autoTitle, expected) => {
			mockExtensionState.currentTaskItem = { id: "test-task-id", task: "Test task", title, autoTitle }
			renderTaskHeader()

			expect(screen.getByText(expected)).toBeInTheDocument()
			expect(screen.queryByText("Test task")).not.toBeInTheDocument()
		})

		it.each([
			["the custom title", "My title", "My title"],
			["the default label without a custom title", undefined, "chat:task.title"],
		])("shows %s as the expanded heading", (_label, title, expected) => {
			mockExtensionState.currentTaskItem = { id: "test-task-id", task: "Test task", title }
			renderTaskHeader()
			fireEvent.click(screen.getByText(title ?? "Test task"))

			expect(screen.getByText(expected)).toHaveClass("font-bold")
			expect(screen.queryByTestId("task-title-input")).not.toBeInTheDocument()
		})

		it("closes the header editor on Escape without saving", () => {
			renderTaskHeader()
			fireEvent.click(screen.getByText("Test task"))
			fireEvent.click(screen.getByTestId("rename-current-task-button"))

			fireEvent.keyDown(screen.getByTestId("task-title-input"), { key: "Escape" })

			expect(screen.queryByTestId("task-title-input")).not.toBeInTheDocument()
			expect(screen.getByText("chat:task.title")).toBeInTheDocument()
			expect(mockPostMessage).not.toHaveBeenCalled()
		})

		it("renames from the expanded header without collapsing it", () => {
			renderTaskHeader()
			fireEvent.click(screen.getByText("Test task"))

			fireEvent.click(screen.getByTestId("rename-current-task-button"))
			const input = screen.getByTestId("task-title-input")
			fireEvent.click(input)
			fireEvent.change(input, { target: { value: "Renamed" } })
			fireEvent.keyDown(input, { key: "Enter" })

			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "renameTaskWithId",
				taskId: "test-task-id",
				text: "Renamed",
			})
			expect(screen.queryByTestId("task-title-input")).not.toBeInTheDocument()
			expect(screen.getByTestId("rename-current-task-button")).toBeInTheDocument()
		})
	})

	describe("Context window percentage calculation", () => {
		// The percentage should be calculated as:
		// contextTokens / (contextWindow - reservedForOutput) * 100
		// This represents the percentage of AVAILABLE input space used,
		// not the percentage of the total context window.

		beforeEach(() => {
			// Set up mock model with known contextWindow
			mockModelInfo = { contextWindow: 1000, maxTokens: 200 }
			// Set up mock for getModelMaxOutputTokens to return reservedForOutput
			mockMaxOutputTokens = 200
		})

		it("should calculate percentage based on available input space, not total context window", () => {
			// With the formula: contextTokens / (contextWindow - reservedForOutput) * 100
			// If contextTokens = 200, contextWindow = 1000, reservedForOutput = 200
			// Then available input space = 1000 - 200 = 800
			// Percentage = 200 / 800 * 100 = 25%
			//
			// Old (incorrect) formula would have been: (200 + 200) / 1000 * 100 = 40%

			renderTaskHeader({ contextTokens: 200 })

			// The percentage should be rendered in the collapsed header state
			// Verify that 25% is displayed (correct formula) and NOT 40% (old incorrect formula)
			expect(screen.getByText("25%")).toBeInTheDocument()
			expect(screen.queryByText("40%")).not.toBeInTheDocument()
		})

		it("should handle edge case when available input space is zero", () => {
			// When contextWindow equals reservedForOutput, available space is 0
			// The percentage should be 0 to avoid division by zero
			mockModelInfo = { contextWindow: 200, maxTokens: 200 }
			mockMaxOutputTokens = 200

			renderTaskHeader({ contextTokens: 100 })

			// Should show 0% when available input space is 0
			expect(screen.getByText("0%")).toBeInTheDocument()
		})

		it("should treat a negative maxTokens (vscode-lm reports -1) as zero reserve", () => {
			// vscode-lm reports maxTokens: -1 (unlimited). The guard must treat that negative reserve
			// as zero, so available space == contextWindow rather than being inflated by a kept -1.
			mockModelInfo = { contextWindow: 1000, maxTokens: -1 }
			mockMaxOutputTokens = -1

			renderTaskHeader({ contextTokens: 250 })

			expect(screen.getByText("25%")).toBeInTheDocument()
		})
	})

	describe("remote steer control", () => {
		beforeEach(() => {
			mockPostMessage.mockClear()
			mockExtensionState.apiConfiguration = {
				apiProvider: providerIdentifiers.zooGateway,
			} as ProviderSettings
			mockExtensionState.zooCodeIsAuthenticated = true
			mockExtensionState.remoteControlNeedsGateway = false
			mockExtensionState.remoteControlEnabled = false
			mockExtensionState.remoteControlSessionActive = false
			mockExtensionState.remoteControlAvailable = false
			mockExtensionState.zooCodeBaseUrl = undefined
			mockExtensionState.currentTaskItem = { id: "test-task-id" }
			mockExtensionState.clineMessages = [{ type: "say", say: "completion_result", ts: 1, text: "done" }]
		})

		afterEach(() => {
			mockExtensionState.apiConfiguration = {
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "test-api-key",
				apiModelId: "claude-3-opus-20240229",
			} as ProviderSettings
			mockExtensionState.zooCodeIsAuthenticated = false
			mockExtensionState.remoteControlEnabled = false
			mockExtensionState.remoteControlSessionActive = false
			mockExtensionState.remoteControlAvailable = false
			mockExtensionState.zooCodeBaseUrl = undefined
			mockExtensionState.currentTaskItem = { id: "test-task-id" }
			mockExtensionState.clineMessages = []
			mockExtensionState.renderContext = undefined
		})

		const remoteButton = () => screen.queryByRole("button", { name: /^chat:task\.(steerRemotely|remoteSession)/ })
		const openRemoteSession = () => fireEvent.click(remoteButton()!)
		const popover = () => screen.getByTestId("remote-session-popover")
		const sent = (type: string) => mockPostMessage.mock.calls.filter(([message]) => message.type === type)
		/** Answers one of the starts that were sent, by default the newest, as the extension does. */
		const reportStarted = (success: boolean, start = sent("startRemoteControlSession").length - 1) => {
			const { text, requestId } = sent("startRemoteControlSession")[start][0]
			act(() => {
				window.dispatchEvent(
					new MessageEvent("message", {
						data: { type: "remoteControlSessionStarted", success, text, requestId },
					}),
				)
			})
		}

		it("ignores the reply to an earlier start of the same task while a newer one is pending", () => {
			const view = renderTaskHeader()
			const showTask = (id: string, tokensIn: number) => {
				mockExtensionState.currentTaskItem = { id }
				view.rerender(<TaskHeader {...defaultProps} tokensIn={tokensIn} />)
			}
			openRemoteSession()
			fireEvent.click(screen.getByText("chat:task.steerRemotelyStart"))
			showTask("second-task", 101)
			fireEvent.click(screen.getByText("chat:task.steerRemotelyStart"))
			showTask("test-task-id", 102)
			fireEvent.click(screen.getByText("chat:task.steerRemotelyStart"))

			reportStarted(false, 0)
			expect(screen.getByText("chat:task.steerRemotelyStarting")).toBeDisabled()
			reportStarted(true, 2)
			expect(sent("openExternal")).toHaveLength(1)
		})

		it("ignores a late reply for a task the user has left while another start is pending", () => {
			const view = renderTaskHeader()
			openRemoteSession()
			fireEvent.click(screen.getByText("chat:task.steerRemotelyStart"))

			mockExtensionState.currentTaskItem = { id: "second-task" }
			view.rerender(<TaskHeader {...defaultProps} tokensIn={101} />)
			// The second task has its own start; it is not shown as starting because of the first one.
			fireEvent.click(screen.getByText("chat:task.steerRemotelyStart"))

			reportStarted(true, 0)
			expect(sent("openExternal")).toHaveLength(0)
			expect(screen.getByText("chat:task.steerRemotelyStarting")).toBeDisabled()

			reportStarted(true, 1)
			expect(sent("openExternal")).toHaveLength(1)
			expect(screen.queryByTestId("remote-session-popover")).not.toBeInTheDocument()
		})

		it("leaves the next task's popover alone when an earlier task's start succeeds late", () => {
			const view = renderTaskHeader()
			const showTask = (id: string, tokensIn: number) => {
				mockExtensionState.currentTaskItem = { id }
				view.rerender(<TaskHeader {...defaultProps} tokensIn={tokensIn} />)
			}
			openRemoteSession()
			fireEvent.click(screen.getByText("chat:task.steerRemotelyStart"))
			showTask("second-task", 101)

			reportStarted(true, 0)
			expect(sent("openExternal")).toHaveLength(0)
			expect(popover()).toBeInTheDocument()
			// The first task is not left as starting.
			showTask("test-task-id", 102)
			expect(screen.queryByText("chat:task.steerRemotelyStarting")).not.toBeInTheDocument()
		})

		it("announces when the connection drops and when it comes back, with the popover closed", () => {
			const view = renderTaskHeader()
			const announced = () => screen.getByRole("status").textContent
			expect(announced()).toBe("")

			mockExtensionState.remoteControlEnabled = true
			const said = [true, false, true].map((available, index) => {
				mockExtensionState.remoteControlAvailable = available
				view.rerender(<TaskHeader {...defaultProps} tokensIn={101 + index} />)
				return announced()
			})
			expect(said).toEqual([
				"chat:task.steerRemotelyActive",
				"chat:task.steerRemotelyReconnecting",
				"chat:task.steerRemotelyActive",
			])
		})

		it("shares nothing until the notice has been shown and sharing is started from it", () => {
			mockExtensionState.zooCodeBaseUrl = "https://www.zoocode.dev"
			renderTaskHeader()
			expect(screen.queryByText("chat:task.steerRemotelyHint")).not.toBeInTheDocument()

			openRemoteSession()
			expect(popover()).toHaveTextContent("chat:task.steerRemotelyHint")
			expect(sent("startRemoteControlSession")).toHaveLength(0)

			fireEvent.click(screen.getByText("chat:task.steerRemotelyStart"))
			expect(sent("startRemoteControlSession")).toEqual([
				[{ type: "startRemoteControlSession", text: "test-task-id", requestId: expect.any(String) }],
			])
			// The dashboard opens only once the extension reports the session running.
			expect(sent("openExternal")).toHaveLength(0)

			reportStarted(true)
			expect(sent("openExternal")).toEqual([
				[{ type: "openExternal", url: "https://www.zoocode.dev/dashboard/agents/ide" }],
			])
			expect(screen.queryByTestId("remote-session-popover")).not.toBeInTheDocument()
		})

		it("shares nothing when the notice is cancelled", () => {
			renderTaskHeader()
			openRemoteSession()
			fireEvent.click(screen.getByText("common:answers.cancel"))
			expect(screen.queryByTestId("remote-session-popover")).not.toBeInTheDocument()
			expect(sent("startRemoteControlSession")).toHaveLength(0)
		})

		it("offers no remote session in an editor tab, whose task remote control does not follow", () => {
			mockExtensionState.renderContext = "editor"
			renderTaskHeader()
			expect(remoteButton()).not.toBeInTheDocument()
		})

		it("shows that the remote session is starting until the extension reports it on", () => {
			renderTaskHeader()
			openRemoteSession()
			fireEvent.click(screen.getByText("chat:task.steerRemotelyStart"))
			const starting = screen.getByText("chat:task.steerRemotelyStarting")
			expect(starting).toBeDisabled()
			fireEvent.click(starting)
			expect(sent("startRemoteControlSession")).toHaveLength(1)

			reportStarted(false)
			expect(screen.getByText("chat:task.steerRemotelyStart")).toBeEnabled()
			expect(sent("openExternal")).toHaveLength(0)
		})

		it("does not call a session that is still starting a lost connection", () => {
			const view = renderTaskHeader()
			openRemoteSession()
			fireEvent.click(screen.getByText("chat:task.steerRemotelyStart"))
			mockExtensionState.remoteControlEnabled = true
			view.rerender(<TaskHeader {...defaultProps} tokensIn={101} />)
			expect(screen.getByText("chat:task.steerRemotelyStarting")).toBeInTheDocument()
			expect(screen.queryByText("chat:task.steerRemotelyReconnecting")).not.toBeInTheDocument()
		})

		it("can end a session that is still starting, and then opens no dashboard", () => {
			const view = renderTaskHeader()
			openRemoteSession()
			fireEvent.click(screen.getByText("chat:task.steerRemotelyStart"))
			expect(screen.queryByText("chat:task.endRemoteSession")).not.toBeInTheDocument()

			mockExtensionState.remoteControlEnabled = true
			view.rerender(<TaskHeader {...defaultProps} tokensIn={101} />)
			expect(screen.getByText("chat:task.steerRemotelyStarting")).toBeDisabled()
			fireEvent.click(screen.getByText("chat:task.endRemoteSession"))
			expect(sent("endRemoteControlSession")).toHaveLength(1)

			reportStarted(true)
			expect(sent("openExternal")).toHaveLength(0)
		})

		it("can end the session from a task that is not shared, without calling that task shared", () => {
			mockExtensionState.remoteControlSessionActive = true
			mockExtensionState.remoteControlAvailable = true
			renderTaskHeader()
			expect(remoteButton()).not.toHaveTextContent("chat:task.remoteSession")

			openRemoteSession()
			expect(screen.getByText("chat:task.steerRemotelyStart")).toBeEnabled()
			fireEvent.click(screen.getByText("chat:task.endRemoteSession"))
			expect(sent("endRemoteControlSession")).toHaveLength(1)
			expect(sent("startRemoteControlSession")).toHaveLength(0)
		})

		it("keeps a visible label on the header while the task is shared", () => {
			mockExtensionState.remoteControlEnabled = true
			mockExtensionState.remoteControlAvailable = true
			mockExtensionState.zooCodeBaseUrl = "https://www.zoocode.dev"
			renderTaskHeader()
			expect(remoteButton()).toHaveTextContent("chat:task.remoteSession")

			openRemoteSession()
			expect(popover()).toHaveTextContent("chat:task.steerRemotelyActiveHint")
			fireEvent.click(screen.getByText("chat:task.openRemoteDashboard"))
			expect(sent("openExternal")).toEqual([
				[{ type: "openExternal", url: "https://www.zoocode.dev/dashboard/agents/ide" }],
			])

			openRemoteSession()
			fireEvent.click(screen.getByText("chat:task.endRemoteSession"))
			expect(sent("endRemoteControlSession")).toHaveLength(1)
		})

		it("keeps showing a running session, and can end it, while the task uses another provider", () => {
			mockExtensionState.apiConfiguration = { apiProvider: providerIdentifiers.anthropic } as ProviderSettings
			mockExtensionState.remoteControlNeedsGateway = true
			mockExtensionState.remoteControlEnabled = true
			mockExtensionState.remoteControlAvailable = true
			renderTaskHeader()

			openRemoteSession()
			expect(popover()).toHaveTextContent("chat:task.steerRemotelyActiveHint")
			fireEvent.click(screen.getByText("chat:task.endRemoteSession"))
			expect(sent("endRemoteControlSession")).toHaveLength(1)
		})

		it("says it is reconnecting, and can still end the session, when Zoo cannot be reached", () => {
			mockExtensionState.remoteControlEnabled = true
			renderTaskHeader()
			expect(remoteButton()).toHaveTextContent("chat:task.remoteSession")

			openRemoteSession()
			expect(popover()).toHaveTextContent("chat:task.steerRemotelyReconnectingHint")
			expect(screen.queryByText("chat:task.openRemoteDashboard")).not.toBeInTheDocument()
			fireEvent.click(screen.getByText("chat:task.endRemoteSession"))
			expect(sent("endRemoteControlSession")).toHaveLength(1)
		})

		it.each([true, false])(
			"explains that Zoo Gateway is needed on another provider (signed in: %s)",
			(signedIn) => {
				// The open task can still run on Zoo Gateway; the session depends on the selected profile.
				mockExtensionState.remoteControlNeedsGateway = true
				mockExtensionState.zooCodeIsAuthenticated = signedIn
				renderTaskHeader()

				openRemoteSession()
				expect(popover()).toHaveTextContent("chat:task.steerRemotelyNeedsGateway")
				expect(screen.queryByText("chat:task.steerRemotelyStart")).not.toBeInTheDocument()
				fireEvent.click(screen.getByText("chat:task.steerRemotelyOpenSettings"))
				expect(mockPostMessage).toHaveBeenCalledWith({ type: "switchTab", tab: "settings" })
			},
		)

		it("offers a session while only the open task runs on another provider", () => {
			mockExtensionState.apiConfiguration = { apiProvider: providerIdentifiers.anthropic } as ProviderSettings
			renderTaskHeader()
			openRemoteSession()
			expect(screen.getByText("chat:task.steerRemotelyStart")).toBeInTheDocument()
		})

		it("shows no button on a signed-out Zoo Gateway profile or without a current task", () => {
			mockExtensionState.zooCodeIsAuthenticated = false
			const view = renderTaskHeader()
			expect(remoteButton()).not.toBeInTheDocument()
			view.unmount()

			mockExtensionState.zooCodeIsAuthenticated = true
			mockExtensionState.currentTaskItem = null as never
			renderTaskHeader()
			expect(remoteButton()).not.toBeInTheDocument()
		})

		it("does not expand the task when the button or its popover is clicked", () => {
			renderTaskHeader()
			openRemoteSession()
			fireEvent.click(screen.getByText("chat:task.steerRemotelyHint"))
			expect(screen.queryByText("chat:task.title")).not.toBeInTheDocument()
		})

		it("normalizes a trailing slash on the Zoo base URL for dashboard links", () => {
			mockExtensionState.remoteControlEnabled = true
			mockExtensionState.remoteControlAvailable = true
			mockExtensionState.zooCodeBaseUrl = "https://www.zoocode.dev/"
			renderTaskHeader()
			openRemoteSession()
			fireEvent.click(screen.getByText("chat:task.openRemoteDashboard"))
			expect(sent("openExternal")).toEqual([
				[{ type: "openExternal", url: "https://www.zoocode.dev/dashboard/agents/ide" }],
			])
		})
	})

	describe("Context window chip availability", () => {
		const expand = () => fireEvent.click(screen.getByText("Test task"))

		it.each([undefined, 0, -1])("keeps Condense available when the window is %s", (window) => {
			mockModelInfo = window === undefined ? undefined : { contextWindow: window, maxTokens: 200 }
			const handleCondenseContext = vi.fn()
			renderTaskHeader({ handleCondenseContext })

			expect(screen.queryByTestId("context-window-size")).not.toBeInTheDocument()
			expect(screen.queryByText(/%$/)).not.toBeInTheDocument()
			expect(screen.queryByText("·")).not.toBeInTheDocument()
			fireEvent.click(screen.getByRole("button", { name: "chat:task.condenseContext" }))
			expect(handleCondenseContext).toHaveBeenCalledTimes(1)

			expand()
			expect(screen.queryByText("chat:task.contextWindow")).not.toBeInTheDocument()
			expect(screen.queryByTestId("context-window-size")).not.toBeInTheDocument()
			expect(screen.getByText("$0.05")).toBeInTheDocument()
			fireEvent.click(screen.getByRole("button", { name: "chat:task.condenseContext" }))
			expect(handleCondenseContext).toHaveBeenCalledTimes(2)
			expect(handleCondenseContext).toHaveBeenLastCalledWith("test-task-id")
		})

		it.each([0, 0.05])("shows context metrics with a known window and a cost of %s", (totalCost) => {
			renderTaskHeader({ totalCost })

			expect(screen.getByText("20%")).toBeInTheDocument()
			expect(screen.getByTestId("context-window-size")).toHaveTextContent(/1\.0/)
			expect(screen.queryAllByText("·")).toHaveLength(totalCost > 0 ? 1 : 0)

			expand()
			expect(screen.getByText("chat:task.contextWindow")).toBeInTheDocument()
			expect(screen.getByTestId("context-window-size")).toHaveTextContent(/1\.0/)
			expect(screen.getByRole("button", { name: "chat:task.condenseContext" })).toBeEnabled()
		})
	})
})
