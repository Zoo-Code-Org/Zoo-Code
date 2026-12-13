import React, { createContext, useContext } from "react"
import { render, screen, act, fireEvent } from "@testing-library/react"
import { TooltipProvider } from "@radix-ui/react-tooltip"
import type { SuggestionItem } from "@roo-code/types"

import { FollowUpSuggest } from "../FollowUpSuggest"

// Mock the translation hook
vi.mock("@src/i18n/TranslationContext", () => ({
	TranslationProvider: ({ children }: { children: React.ReactNode }) => children,
	useAppTranslation: () => ({
		t: (key: string, options?: any) => {
			if (key === "chat:followUpSuggest.countdownDisplay" && options?.count !== undefined) {
				return `${options.count}s`
			}
			if (key === "chat:followUpSuggest.copyToInput") {
				return "Copy to input"
			}
			if (key === "chat:followUpSuggest.timerPrefix" && options?.seconds !== undefined) {
				return "Auto-approve enabled. Selecting in " + options.seconds + "s…"
			}

			return key
		},
	}),
}))

// Test-specific extension state context that only provides the values needed by FollowUpSuggest
interface TestExtensionState {
	autoApprovalEnabled: boolean
	alwaysAllowFollowupQuestions: boolean
	followupAutoApproveTimeoutMs: number
}

const TestExtensionStateContext = createContext<TestExtensionState | undefined>(undefined)

// Mock the useExtensionState hook to use our test context
vi.mock("@src/context/ExtensionStateContext", () => ({
	useExtensionState: () => {
		const context = useContext(TestExtensionStateContext)
		if (!context) {
			throw new Error("useExtensionState must be used within TestExtensionStateProvider")
		}
		return context
	},
}))

// Test provider that only provides the specific values needed by FollowUpSuggest
const TestExtensionStateProvider: React.FC<{
	children: React.ReactNode
	value: TestExtensionState
}> = ({ children, value }) => {
	return <TestExtensionStateContext.Provider value={value}>{children}</TestExtensionStateContext.Provider>
}

// Helper function to render component with test providers
const renderWithTestProviders = (component: React.ReactElement, extensionState: TestExtensionState) => {
	return render(
		<TestExtensionStateProvider value={extensionState}>
			<TooltipProvider>{component}</TooltipProvider>
		</TestExtensionStateProvider>,
	)
}

describe("FollowUpSuggest", () => {
	const mockSuggestions = [{ answer: "First suggestion" }, { answer: "Second suggestion" }]

	const mockOnSuggestionClick = vi.fn()
	const mockOnCancelAutoApproval = vi.fn()

	// Default test state with auto-approval enabled
	const defaultTestState: TestExtensionState = {
		autoApprovalEnabled: true,
		alwaysAllowFollowupQuestions: true,
		followupAutoApproveTimeoutMs: 3000, // 3 seconds for testing
	}

	beforeEach(() => {
		vi.clearAllMocks()
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("should display countdown timer when auto-approval is enabled", () => {
		renderWithTestProviders(
			<FollowUpSuggest
				suggestions={mockSuggestions}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
			/>,
			defaultTestState,
		)

		// Should countdown and mention
		expect(screen.getByText(/3s/)).toBeInTheDocument()
		expect(screen.getByText(/Selecting in 3s/)).toBeInTheDocument()
	})

	it("should not display countdown timer when isAnswered is true", () => {
		renderWithTestProviders(
			<FollowUpSuggest
				suggestions={mockSuggestions}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
				isAnswered={true}
			/>,
			defaultTestState,
		)

		// Should not show countdown
		expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()
	})

	it("should clear interval and call onCancelAutoApproval when component unmounts", () => {
		const { unmount } = renderWithTestProviders(
			<FollowUpSuggest
				suggestions={mockSuggestions}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
			/>,
			defaultTestState,
		)

		// Unmount the component
		unmount()

		// onCancelAutoApproval should have been called
		expect(mockOnCancelAutoApproval).toHaveBeenCalled()
	})

	it("should not show countdown when auto-approval is disabled", () => {
		const testState: TestExtensionState = {
			...defaultTestState,
			autoApprovalEnabled: false,
		}

		renderWithTestProviders(
			<FollowUpSuggest
				suggestions={mockSuggestions}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
			/>,
			testState,
		)

		// Should not show countdown
		expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()
	})

	it("should not show countdown when alwaysAllowFollowupQuestions is false", () => {
		const testState: TestExtensionState = {
			...defaultTestState,
			alwaysAllowFollowupQuestions: false,
		}

		renderWithTestProviders(
			<FollowUpSuggest
				suggestions={mockSuggestions}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
			/>,
			testState,
		)

		// Should not show countdown
		expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()
	})

	it("should use custom timeout value from extension state", () => {
		const testState: TestExtensionState = {
			...defaultTestState,
			followupAutoApproveTimeoutMs: 5000, // 5 seconds
		}

		renderWithTestProviders(
			<FollowUpSuggest
				suggestions={mockSuggestions}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
			/>,
			testState,
		)

		// Should show initial countdown (5 seconds)
		expect(screen.getByText(/5s/)).toBeInTheDocument()
	})

	it("should render suggestions without countdown when both auto-approval settings are disabled", () => {
		const testState: TestExtensionState = {
			autoApprovalEnabled: false,
			alwaysAllowFollowupQuestions: false,
			followupAutoApproveTimeoutMs: 3000,
		}

		renderWithTestProviders(
			<FollowUpSuggest
				suggestions={mockSuggestions}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
			/>,
			testState,
		)

		// Should render suggestions
		expect(screen.getByText("First suggestion")).toBeInTheDocument()
		expect(screen.getByText("Second suggestion")).toBeInTheDocument()

		// Should not show countdown
		expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()
	})

	it("should not render when no suggestions are provided", () => {
		const { container } = renderWithTestProviders(
			<FollowUpSuggest
				suggestions={[]}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
			/>,
			defaultTestState,
		)

		// Component should not render anything
		expect(container.firstChild).toBeNull()
	})

	it("should not render when onSuggestionClick is not provided", () => {
		const { container } = renderWithTestProviders(
			<FollowUpSuggest suggestions={mockSuggestions} ts={123} onCancelAutoApproval={mockOnCancelAutoApproval} />,
			defaultTestState,
		)

		// Component should not render anything
		expect(container.firstChild).toBeNull()
	})

	it("should render malformed object mode values without crashing", () => {
		const suggestions = [{ answer: "Use code mode", mode: { mode_slug: "code" } }] as any

		renderWithTestProviders(
			<FollowUpSuggest
				suggestions={suggestions}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
			/>,
			defaultTestState,
		)

		expect(screen.getByText("Use code mode")).toBeInTheDocument()
		expect(screen.getByText("code")).toBeInTheDocument()
	})

	it("should stop countdown when user manually responds (isAnswered becomes true)", () => {
		const { rerender } = renderWithTestProviders(
			<FollowUpSuggest
				suggestions={mockSuggestions}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
				isAnswered={false}
			/>,
			defaultTestState,
		)

		// Initially should show countdown
		expect(screen.getByText(/3s/)).toBeInTheDocument()

		// Simulate user manually responding by setting isAnswered to true
		rerender(
			<TestExtensionStateProvider value={defaultTestState}>
				<TooltipProvider>
					<FollowUpSuggest
						suggestions={mockSuggestions}
						onSuggestionClick={mockOnSuggestionClick}
						ts={123}
						onCancelAutoApproval={mockOnCancelAutoApproval}
						isAnswered={true}
					/>
				</TooltipProvider>
			</TestExtensionStateProvider>,
		)

		// Countdown should no longer be visible immediately after isAnswered becomes true
		expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()

		// Advance timer to ensure countdown doesn't restart or continue
		vi.advanceTimersByTime(5000)

		// onSuggestionClick should not have been called (auto-selection stopped)
		expect(mockOnSuggestionClick).not.toHaveBeenCalled()

		// Countdown should still not be visible
		expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()

		// Verify onCancelAutoApproval was called when the countdown was stopped
		expect(mockOnCancelAutoApproval).toHaveBeenCalled()
	})

	it("should handle race condition when timeout fires but user has already responded", () => {
		// This test simulates the scenario where:
		// 1. Auto-approval countdown starts
		// 2. User manually responds (isAnswered becomes true)
		// 3. The timeout still fires (because it was already scheduled)
		// 4. The auto-selection should NOT happen because user already responded

		const { rerender } = renderWithTestProviders(
			<FollowUpSuggest
				suggestions={mockSuggestions}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
				isAnswered={false}
			/>,
			defaultTestState,
		)

		// Initially should show countdown
		expect(screen.getByText(/3s/)).toBeInTheDocument()

		// Advance timer to just before timeout completes (2.5 seconds)
		vi.advanceTimersByTime(2500)

		// User manually responds before timeout completes
		rerender(
			<TestExtensionStateProvider value={defaultTestState}>
				<TooltipProvider>
					<FollowUpSuggest
						suggestions={mockSuggestions}
						onSuggestionClick={mockOnSuggestionClick}
						ts={123}
						onCancelAutoApproval={mockOnCancelAutoApproval}
						isAnswered={true}
					/>
				</TooltipProvider>
			</TestExtensionStateProvider>,
		)

		// Countdown should be hidden immediately
		expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()

		// Now advance timer past the original timeout duration
		vi.advanceTimersByTime(1000) // Total: 3.5 seconds

		// onSuggestionClick should NOT have been called
		// This verifies the fix for the race condition
		expect(mockOnSuggestionClick).not.toHaveBeenCalled()
	})

	it("should update countdown display as time progresses", async () => {
		renderWithTestProviders(
			<FollowUpSuggest
				suggestions={mockSuggestions}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
				isAnswered={false}
			/>,
			defaultTestState,
		)

		// Initially should show 3s
		expect(screen.getByText(/3s/)).toBeInTheDocument()

		// Advance timer by 1 second and wait for React to update
		await act(async () => {
			vi.advanceTimersByTime(1000)
		})

		// Check countdown updated to 2s
		expect(screen.getByText(/2s/)).toBeInTheDocument()

		// Advance timer by another second
		await act(async () => {
			vi.advanceTimersByTime(1000)
		})

		// Check countdown updated to 1s
		expect(screen.getByText(/1s/)).toBeInTheDocument()

		// Advance timer to completion - countdown should disappear
		await act(async () => {
			vi.advanceTimersByTime(1000)
		})

		// Countdown should no longer be visible after reaching 0
		expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()

		// The component itself doesn't trigger auto-selection, that's handled by ChatView
		expect(mockOnSuggestionClick).not.toHaveBeenCalled()
	})

	it("should handle component unmounting during countdown", () => {
		const { unmount } = renderWithTestProviders(
			<FollowUpSuggest
				suggestions={mockSuggestions}
				onSuggestionClick={mockOnSuggestionClick}
				ts={123}
				onCancelAutoApproval={mockOnCancelAutoApproval}
				isAnswered={false}
			/>,
			defaultTestState,
		)

		// Initially should show countdown
		expect(screen.getByText(/3s/)).toBeInTheDocument()

		// Advance timer partially
		vi.advanceTimersByTime(1500)

		// Unmount component before countdown completes
		unmount()

		// onCancelAutoApproval should have been called
		expect(mockOnCancelAutoApproval).toHaveBeenCalled()

		// Advance timer past the original timeout
		vi.advanceTimersByTime(2000)

		// onSuggestionClick should NOT have been called (component doesn't auto-select)
		expect(mockOnSuggestionClick).not.toHaveBeenCalled()
	})

	describe("isFollowUpAutoApprovalPaused prop", () => {
		it("should not display countdown timer when isFollowUpAutoApprovalPaused is true", () => {
			renderWithTestProviders(
				<FollowUpSuggest
					suggestions={mockSuggestions}
					onSuggestionClick={mockOnSuggestionClick}
					ts={123}
					onCancelAutoApproval={mockOnCancelAutoApproval}
					isFollowUpAutoApprovalPaused={true}
				/>,
				defaultTestState,
			)

			// Should not show countdown when user is typing
			expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()
		})

		it("should stop countdown when user starts typing (isFollowUpAutoApprovalPaused becomes true)", () => {
			const { rerender } = renderWithTestProviders(
				<FollowUpSuggest
					suggestions={mockSuggestions}
					onSuggestionClick={mockOnSuggestionClick}
					ts={123}
					onCancelAutoApproval={mockOnCancelAutoApproval}
					isFollowUpAutoApprovalPaused={false}
				/>,
				defaultTestState,
			)

			// Initially should show countdown
			expect(screen.getByText(/3s/)).toBeInTheDocument()

			// Simulate user starting to type by setting isFollowUpAutoApprovalPaused to true
			rerender(
				<TestExtensionStateProvider value={defaultTestState}>
					<TooltipProvider>
						<FollowUpSuggest
							suggestions={mockSuggestions}
							onSuggestionClick={mockOnSuggestionClick}
							ts={123}
							onCancelAutoApproval={mockOnCancelAutoApproval}
							isFollowUpAutoApprovalPaused={true}
						/>
					</TooltipProvider>
				</TestExtensionStateProvider>,
			)

			// Countdown should be hidden immediately when user starts typing
			expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()

			// Advance timer to ensure countdown doesn't continue
			vi.advanceTimersByTime(5000)

			// onSuggestionClick should not have been called
			expect(mockOnSuggestionClick).not.toHaveBeenCalled()

			// Countdown should still not be visible
			expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()
		})

		it("should resume countdown when user clears input (isFollowUpAutoApprovalPaused becomes false)", async () => {
			const { rerender } = renderWithTestProviders(
				<FollowUpSuggest
					suggestions={mockSuggestions}
					onSuggestionClick={mockOnSuggestionClick}
					ts={123}
					onCancelAutoApproval={mockOnCancelAutoApproval}
					isFollowUpAutoApprovalPaused={true}
				/>,
				defaultTestState,
			)

			// Should not show countdown when paused
			expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()

			// Simulate user clearing input by setting isFollowUpAutoApprovalPaused to false
			rerender(
				<TestExtensionStateProvider value={defaultTestState}>
					<TooltipProvider>
						<FollowUpSuggest
							suggestions={mockSuggestions}
							onSuggestionClick={mockOnSuggestionClick}
							ts={123}
							onCancelAutoApproval={mockOnCancelAutoApproval}
							isFollowUpAutoApprovalPaused={false}
						/>
					</TooltipProvider>
				</TestExtensionStateProvider>,
			)

			// Countdown should resume from the full timeout
			expect(screen.getByText(/3s/)).toBeInTheDocument()
		})

		it("should not show countdown when both isAnswered and isFollowUpAutoApprovalPaused are true", () => {
			renderWithTestProviders(
				<FollowUpSuggest
					suggestions={mockSuggestions}
					onSuggestionClick={mockOnSuggestionClick}
					ts={123}
					onCancelAutoApproval={mockOnCancelAutoApproval}
					isAnswered={true}
					isFollowUpAutoApprovalPaused={true}
				/>,
				defaultTestState,
			)

			// Should not show countdown
			expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()
		})

		it("should handle pause during countdown progress", async () => {
			const { rerender } = renderWithTestProviders(
				<FollowUpSuggest
					suggestions={mockSuggestions}
					onSuggestionClick={mockOnSuggestionClick}
					ts={123}
					onCancelAutoApproval={mockOnCancelAutoApproval}
					isFollowUpAutoApprovalPaused={false}
				/>,
				defaultTestState,
			)

			// Initially should show 3s
			expect(screen.getByText(/3s/)).toBeInTheDocument()

			// Advance timer by 1 second
			await act(async () => {
				vi.advanceTimersByTime(1000)
			})

			// Should show 2s
			expect(screen.getByText(/2s/)).toBeInTheDocument()

			// User starts typing (pause)
			rerender(
				<TestExtensionStateProvider value={defaultTestState}>
					<TooltipProvider>
						<FollowUpSuggest
							suggestions={mockSuggestions}
							onSuggestionClick={mockOnSuggestionClick}
							ts={123}
							onCancelAutoApproval={mockOnCancelAutoApproval}
							isFollowUpAutoApprovalPaused={true}
						/>
					</TooltipProvider>
				</TestExtensionStateProvider>,
			)

			// Countdown should be hidden
			expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()

			// Advance timer while paused
			await act(async () => {
				vi.advanceTimersByTime(2000)
			})

			// Countdown should still be hidden
			expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()

			// User clears input (unpause) - countdown should restart from full duration
			rerender(
				<TestExtensionStateProvider value={defaultTestState}>
					<TooltipProvider>
						<FollowUpSuggest
							suggestions={mockSuggestions}
							onSuggestionClick={mockOnSuggestionClick}
							ts={123}
							onCancelAutoApproval={mockOnCancelAutoApproval}
							isFollowUpAutoApprovalPaused={false}
						/>
					</TooltipProvider>
				</TestExtensionStateProvider>,
			)

			// Countdown should restart from full timeout (3s)
			expect(screen.getByText(/3s/)).toBeInTheDocument()
		})
	})

	describe("auto-approve toggle off mid-countdown", () => {
		it("should call onCancelAutoApproval when autoApprovalEnabled changes to false during countdown", async () => {
			const { rerender } = renderWithTestProviders(
				<FollowUpSuggest
					suggestions={mockSuggestions}
					onSuggestionClick={mockOnSuggestionClick}
					ts={123}
					onCancelAutoApproval={mockOnCancelAutoApproval}
					isAnswered={false}
				/>,
				defaultTestState,
			)

			// Should show countdown initially
			expect(screen.getByText(/3s/)).toBeInTheDocument()

			// Advance timer partially
			await act(async () => {
				vi.advanceTimersByTime(1000)
			})

			// Countdown should be at 2s
			expect(screen.getByText(/2s/)).toBeInTheDocument()

			// Clear mock to track calls from the toggle-off
			mockOnCancelAutoApproval.mockClear()

			// User toggles auto-approve off
			rerender(
				<TestExtensionStateProvider value={{ ...defaultTestState, autoApprovalEnabled: false }}>
					<TooltipProvider>
						<FollowUpSuggest
							suggestions={mockSuggestions}
							onSuggestionClick={mockOnSuggestionClick}
							ts={123}
							onCancelAutoApproval={mockOnCancelAutoApproval}
							isAnswered={false}
						/>
					</TooltipProvider>
				</TestExtensionStateProvider>,
			)

			// Countdown should disappear
			expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()

			// onCancelAutoApproval should have been called to cancel the backend timeout
			expect(mockOnCancelAutoApproval).toHaveBeenCalled()

			// Advance timer past original timeout - nothing should happen
			await act(async () => {
				vi.advanceTimersByTime(5000)
			})

			// onSuggestionClick should NOT have been called
			expect(mockOnSuggestionClick).not.toHaveBeenCalled()
		})

		it("should call onCancelAutoApproval when alwaysAllowFollowupQuestions changes to false during countdown", async () => {
			const { rerender } = renderWithTestProviders(
				<FollowUpSuggest
					suggestions={mockSuggestions}
					onSuggestionClick={mockOnSuggestionClick}
					ts={123}
					onCancelAutoApproval={mockOnCancelAutoApproval}
					isAnswered={false}
				/>,
				defaultTestState,
			)

			// Should show countdown initially
			expect(screen.getByText(/3s/)).toBeInTheDocument()

			// Clear mock to track calls from the toggle-off
			mockOnCancelAutoApproval.mockClear()

			// User disables follow-up question auto-approval
			rerender(
				<TestExtensionStateProvider value={{ ...defaultTestState, alwaysAllowFollowupQuestions: false }}>
					<TooltipProvider>
						<FollowUpSuggest
							suggestions={mockSuggestions}
							onSuggestionClick={mockOnSuggestionClick}
							ts={123}
							onCancelAutoApproval={mockOnCancelAutoApproval}
							isAnswered={false}
						/>
					</TooltipProvider>
				</TestExtensionStateProvider>,
			)

			// Countdown should disappear
			expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()

			// onCancelAutoApproval should have been called to cancel the backend timeout
			expect(mockOnCancelAutoApproval).toHaveBeenCalled()
		})
	})

	describe("suggestions with blank or missing answers (issue #1226)", () => {
		/**
		 * Malformed follow-up payloads as they can arrive from the model: the
		 * extension-host transport does not validate `FollowUpData`, so a
		 * suggestion item may be missing `answer` or carry a blank value.
		 * `SuggestionItem` models a missing or blank `answer` (see
		 * `hasUsableAnswer`) but not a non-string one, so the fixtures keep
		 * their malformed shape and cross into the component prop at one
		 * documented boundary instead of disabling type checks with `any`.
		 */
		type MalformedSuggestionPayload = { answer?: unknown }

		const renderWithMalformedSuggestions = (payloads: MalformedSuggestionPayload[]) => {
			// Documented double assertion at the component boundary: FollowUpSuggest
			// must tolerate malformed transport data, which `SuggestionItem`
			// cannot fully express (issue #1226).
			const suggestions = payloads as unknown as SuggestionItem[]

			return renderWithTestProviders(
				<FollowUpSuggest
					suggestions={suggestions}
					onSuggestionClick={mockOnSuggestionClick}
					ts={123}
					onCancelAutoApproval={mockOnCancelAutoApproval}
				/>,
				defaultTestState,
			)
		}

		it("should not render anything when all answers are blank, missing, or non-string", () => {
			const { container } = renderWithMalformedSuggestions([
				{ answer: "" },
				{ answer: "   \n\t " },
				{ answer: undefined },
				{ answer: 42 },
			])

			// Blank suggestions are filtered out, so no buttons or countdown render.
			expect(container.firstChild).toBeNull()
		})

		it("should only render suggestions with non-blank answers", () => {
			renderWithMalformedSuggestions([
				{ answer: "" },
				{ answer: "Valid suggestion" },
				{ answer: undefined },
				{ answer: "   " },
			])

			expect(screen.getByText("Valid suggestion")).toBeInTheDocument()
			expect(screen.queryAllByRole("button")).toHaveLength(1)
		})

		it("should not start the auto-approve countdown when all answers are blank", () => {
			renderWithMalformedSuggestions([{ answer: "" }, { answer: undefined }])

			vi.advanceTimersByTime(10000)

			expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument()
			// Auto-approval must not select a blank suggestion.
			expect(mockOnSuggestionClick).not.toHaveBeenCalled()
		})

		it("does not call the cancel callback on unmount when no usable suggestion starts the countdown", () => {
			const { unmount } = renderWithMalformedSuggestions([{ answer: "" }])

			unmount()

			// No countdown started, so unmounting must not cancel a backend timeout.
			expect(mockOnCancelAutoApproval).not.toHaveBeenCalled()
		})
	})

	describe("stale visible-suggestions memo (issue #1226)", () => {
		it("re-renders the suggestion list when the suggestions prop changes", () => {
			const { rerender } = renderWithTestProviders(
				<FollowUpSuggest
					suggestions={[{ answer: "First" }]}
					onSuggestionClick={mockOnSuggestionClick}
					ts={123}
					onCancelAutoApproval={mockOnCancelAutoApproval}
				/>,
				defaultTestState,
			)

			expect(screen.getByText("First")).toBeInTheDocument()

			// A stale memo would keep rendering the original suggestion.
			rerender(
				<TestExtensionStateProvider value={defaultTestState}>
					<TooltipProvider>
						<FollowUpSuggest
							suggestions={[{ answer: "Second" }]}
							onSuggestionClick={mockOnSuggestionClick}
							ts={123}
							onCancelAutoApproval={mockOnCancelAutoApproval}
						/>
					</TooltipProvider>
				</TestExtensionStateProvider>,
			)

			expect(screen.getByText("Second")).toBeInTheDocument()
			expect(screen.queryByText("First")).not.toBeInTheDocument()
		})
	})

	describe("skip button and recommended prefix stripping", () => {
		it("renders a Skip button when allowCustomInput is true and sends skip answer on click", () => {
			renderWithTestProviders(
				<FollowUpSuggest
					suggestions={[{ answer: "(Recommended) Choice A" }, { answer: "Choice B" }]}
					onSuggestionClick={mockOnSuggestionClick}
					ts={123}
					onCancelAutoApproval={mockOnCancelAutoApproval}
					allowCustomInput
				/>,
				defaultTestState,
			)

			const skipBtn = screen.getByRole("button", { name: "chat:followUpSuggest.skip" })
			fireEvent.click(skipBtn)

			expect(mockOnCancelAutoApproval).toHaveBeenCalled()
			expect(mockOnSuggestionClick).toHaveBeenCalledWith(
				{ answer: "chat:followUpSuggest.skip" },
				expect.any(Object),
			)
		})

		it("strips (Recommended) prefix from answer when clicking a suggestion", () => {
			renderWithTestProviders(
				<FollowUpSuggest
					suggestions={[{ answer: "(Recommended) Choice A" }]}
					onSuggestionClick={mockOnSuggestionClick}
					ts={123}
					onCancelAutoApproval={mockOnCancelAutoApproval}
					allowCustomInput
				/>,
				defaultTestState,
			)

			fireEvent.click(screen.getByText("Choice A"))
			expect(mockOnSuggestionClick).toHaveBeenCalledWith({ answer: "Choice A" }, expect.any(Object))
		})
	})

	describe("multi-step wizard and multi-select", () => {
		it("walks through multiple steps and submits combined answers across steps", () => {
			renderWithTestProviders(
				<FollowUpSuggest
					questions={[
						{
							question: "First step question",
							multiSelect: false,
							suggest: [{ answer: "Alpha" }, { answer: "Beta" }],
						},
						{
							question: "Second step question",
							multiSelect: true,
							suggest: [{ answer: "Red" }, { answer: "Blue" }],
						},
					]}
					onSuggestionClick={mockOnSuggestionClick}
					ts={456}
					onCancelAutoApproval={mockOnCancelAutoApproval}
					allowCustomInput
				/>,
				defaultTestState,
			)

			expect(screen.getByText("1/2")).toBeInTheDocument()
			expect(screen.getByText("First step question")).toBeInTheDocument()

			// Step 1 click auto-advances to step 2
			fireEvent.click(screen.getByText("Alpha"))
			expect(screen.getByText("2/2")).toBeInTheDocument()
			expect(screen.getByText("Second step question")).toBeInTheDocument()
			expect(screen.getByText("chat:followUpSuggest.multiSelect")).toBeInTheDocument()

			// Step 2 multi-select picks two choices and submits together
			fireEvent.click(screen.getByText("Red"))
			fireEvent.click(screen.getByText("Blue"))
			fireEvent.click(screen.getByRole("button", { name: /chat:followUpSuggest\.submit/ }))

			expect(mockOnSuggestionClick).toHaveBeenCalledWith(
				{ answer: "1. First step question: Alpha\n2. Second step question: Red; Blue" },
				expect.any(Object),
			)
		})
	})
})
