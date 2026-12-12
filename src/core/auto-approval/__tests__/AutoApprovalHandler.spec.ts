import { GlobalState, ClineMessage } from "@roo-code/types"

import { AutoApprovalHandler } from "../AutoApprovalHandler"

vi.mock("../../../shared/getApiMetrics", () => ({
	getApiMetrics: vi.fn(),
}))

import { getApiMetrics } from "../../../shared/getApiMetrics"

describe("AutoApprovalHandler", () => {
	let handler: AutoApprovalHandler
	let mockAskForApproval: any
	let mockState: GlobalState
	const mockGetApiMetrics = getApiMetrics as any

	beforeEach(() => {
		handler = new AutoApprovalHandler()
		mockAskForApproval = vi.fn()
		mockState = {} as GlobalState
		vi.clearAllMocks()

		// Default mock for getApiMetrics
		mockGetApiMetrics.mockReturnValue({ totalCost: 0 })
	})

	describe("checkAutoApprovalLimits", () => {
		it("should proceed when no limits are set", async () => {
			const messages: ClineMessage[] = []
			const result = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			expect(result.shouldProceed).toBe(true)
			expect(result.requiresApproval).toBe(false)
			expect(mockAskForApproval).not.toHaveBeenCalled()
		})

		it("should check request limit before cost limit", async () => {
			mockState.allowedMaxRequests = 1
			mockState.allowedMaxCost = 10
			const messages: ClineMessage[] = []

			// First call should be under limit (count = 1)
			const result1 = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)
			expect(result1.shouldProceed).toBe(true)
			expect(result1.requiresApproval).toBe(false)

			// Add a message to simulate first request completed
			messages.push({ type: "say", say: "api_req_started", text: "{}", ts: 1000 })

			// Second call should trigger request limit (1 message + current = 2 > 1)
			mockAskForApproval.mockResolvedValue({ response: "yesButtonClicked" })
			const result2 = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			expect(mockAskForApproval).toHaveBeenCalledWith(
				"auto_approval_max_req_reached",
				JSON.stringify({ count: 1, type: "requests" }),
			)
			expect(result2.shouldProceed).toBe(true)
			expect(result2.requiresApproval).toBe(true)
			expect(result2.approvalType).toBe("requests")
		})
	})

	describe("request limit handling", () => {
		beforeEach(() => {
			mockState.allowedMaxRequests = 3
		})

		it("should calculate request count from messages", async () => {
			const messages: ClineMessage[] = []

			// First check - no messages yet, count should be 1 (for current request)
			await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)
			let state = handler.getApprovalState()
			expect(state.requestCount).toBe(1)

			// Add API request messages
			messages.push({ type: "say", say: "api_req_started", text: "{}", ts: 1000 })
			await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)
			state = handler.getApprovalState()
			expect(state.requestCount).toBe(2) // 1 message + current request

			messages.push({ type: "say", say: "api_req_started", text: "{}", ts: 2000 })
			await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)
			state = handler.getApprovalState()
			expect(state.requestCount).toBe(3) // 2 messages + current request
		})

		it("should ask for approval when limit is exceeded", async () => {
			const messages: ClineMessage[] = []

			// Add 3 API request messages (to simulate 3 requests made)
			for (let i = 0; i < 3; i++) {
				messages.push({ type: "say", say: "api_req_started", text: "{}", ts: 1000 + i })
			}

			// Next check should trigger approval (3 messages + current = 4 > 3)
			mockAskForApproval.mockResolvedValue({ response: "yesButtonClicked" })
			const result = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			expect(mockAskForApproval).toHaveBeenCalledWith(
				"auto_approval_max_req_reached",
				JSON.stringify({ count: 3, type: "requests" }),
			)
			expect(result.shouldProceed).toBe(true)
			expect(result.requiresApproval).toBe(true)
		})

		it("should reset count when user approves", async () => {
			const messages: ClineMessage[] = []

			// Add messages to exceed limit
			for (let i = 0; i < 3; i++) {
				messages.push({ type: "say", say: "api_req_started", text: "{}", ts: 1000 + i })
			}

			// Next request should trigger approval and reset
			mockAskForApproval.mockResolvedValue({ response: "yesButtonClicked" })
			await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			// Add more messages after reset
			messages.push({ type: "say", say: "api_req_started", text: "{}", ts: 4000 })

			// Next check should only count messages after reset
			const result = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)
			expect(result.requiresApproval).toBe(false) // Should not require approval (1 message + current = 2 <= 3)

			const state = handler.getApprovalState()
			expect(state.requestCount).toBe(2) // 1 message after reset + current request
		})

		it("should not proceed when user rejects", async () => {
			const messages: ClineMessage[] = []

			// Add messages to exceed limit
			for (let i = 0; i < 3; i++) {
				messages.push({ type: "say", say: "api_req_started", text: "{}", ts: 1000 + i })
			}

			// Next request with rejection
			mockAskForApproval.mockResolvedValue({ response: "noButtonClicked" })
			const result = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			expect(result.shouldProceed).toBe(false)
			expect(result.requiresApproval).toBe(true)
		})
	})

	describe("cost limit handling", () => {
		beforeEach(() => {
			mockState.allowedMaxCost = 5.0
		})

		it("should calculate cost from messages", async () => {
			const messages: ClineMessage[] = []

			mockGetApiMetrics.mockReturnValue({ totalCost: 3.5 })
			const result = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			expect(mockGetApiMetrics).toHaveBeenCalledWith(messages)
			expect(result.shouldProceed).toBe(true)
			expect(result.requiresApproval).toBe(false)
		})

		it("should ask for approval when cost limit is exceeded", async () => {
			const messages: ClineMessage[] = []

			mockGetApiMetrics.mockReturnValue({ totalCost: 5.5 })
			mockAskForApproval.mockResolvedValue({ response: "yesButtonClicked" })

			const result = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			expect(mockAskForApproval).toHaveBeenCalledWith(
				"auto_approval_max_req_reached",
				JSON.stringify({ count: "5.00", type: "cost" }),
			)
			expect(result.shouldProceed).toBe(true)
			expect(result.requiresApproval).toBe(true)
			expect(result.approvalType).toBe("cost")
		})

		it("should handle floating-point precision correctly", async () => {
			const messages: ClineMessage[] = []

			// Test edge case where cost is exactly at limit (should not trigger)
			mockGetApiMetrics.mockReturnValue({ totalCost: 5.0 })
			const result1 = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)
			expect(result1.requiresApproval).toBe(false)

			// Test with slight floating-point error (should not trigger)
			mockGetApiMetrics.mockReturnValue({ totalCost: 5.00009 })
			const result2 = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)
			expect(result2.requiresApproval).toBe(false)

			// Test when actually exceeded (should trigger)
			mockGetApiMetrics.mockReturnValue({ totalCost: 5.001 })
			mockAskForApproval.mockResolvedValue({ response: "yesButtonClicked" })
			const result3 = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)
			expect(result3.requiresApproval).toBe(true)
		})

		it("should reset cost tracking on approval", async () => {
			const messages: ClineMessage[] = [
				{ type: "say", say: "api_req_started", text: '{"cost": 3.0}', ts: 1000 },
				{ type: "say", say: "api_req_started", text: '{"cost": 3.0}', ts: 2000 },
			]

			// First check - cost exceeds limit (6.0 > 5.0)
			mockGetApiMetrics.mockReturnValue({ totalCost: 6.0 })
			mockAskForApproval.mockResolvedValue({ response: "yesButtonClicked" })

			const result1 = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)
			expect(result1.shouldProceed).toBe(true)
			expect(result1.requiresApproval).toBe(true)

			// Add more messages after reset
			messages.push(
				{ type: "say", say: "api_req_started", text: '{"cost": 2.0}', ts: 3000 },
				{ type: "say", say: "api_req_started", text: '{"cost": 1.0}', ts: 4000 },
			)

			// Second check - should only count messages after reset (3.0 < 5.0)
			mockGetApiMetrics.mockReturnValue({ totalCost: 3.0 })
			const result2 = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			// Should not require approval since cost after reset is under limit
			expect(result2.shouldProceed).toBe(true)
			expect(result2.requiresApproval).toBe(false)

			// Verify it's only calculating cost from messages after reset point
			expect(mockGetApiMetrics).toHaveBeenLastCalledWith(messages.slice(2))
		})

		it("should track multiple cost resets correctly", async () => {
			const messages: ClineMessage[] = []

			// First cost limit hit
			messages.push({ type: "say", say: "api_req_started", text: '{"cost": 6.0}', ts: 1000 })
			mockGetApiMetrics.mockReturnValue({ totalCost: 6.0 })
			mockAskForApproval.mockResolvedValue({ response: "yesButtonClicked" })

			await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			// Add more messages
			messages.push(
				{ type: "say", say: "api_req_started", text: '{"cost": 3.0}', ts: 2000 },
				{ type: "say", say: "api_req_started", text: '{"cost": 3.0}', ts: 3000 },
			)

			// Second cost limit hit (only counting from index 1)
			mockGetApiMetrics.mockReturnValue({ totalCost: 6.0 })
			await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			// Add more messages after second reset
			messages.push({ type: "say", say: "api_req_started", text: '{"cost": 2.0}', ts: 4000 })

			// Third check - should only count from last reset
			mockGetApiMetrics.mockReturnValue({ totalCost: 2.0 })
			const result = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			expect(result.requiresApproval).toBe(false)
			expect(mockGetApiMetrics).toHaveBeenLastCalledWith(messages.slice(3))
		})
	})

	describe("combined limits", () => {
		it("should handle both request and cost limits", async () => {
			mockState.allowedMaxRequests = 2
			mockState.allowedMaxCost = 10.0
			const messages: ClineMessage[] = []

			mockGetApiMetrics.mockReturnValue({ totalCost: 3.0 })

			// First request should pass (count = 1)
			let result = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)
			expect(result.shouldProceed).toBe(true)
			expect(result.requiresApproval).toBe(false)

			// Add a message and check again (count = 2)
			messages.push({ type: "say", say: "api_req_started", text: "{}", ts: 1000 })
			result = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)
			expect(result.shouldProceed).toBe(true)
			expect(result.requiresApproval).toBe(false)

			// Add another message - third request should trigger request limit (count = 3 > 2)
			messages.push({ type: "say", say: "api_req_started", text: "{}", ts: 2000 })
			mockAskForApproval.mockResolvedValue({ response: "yesButtonClicked" })
			result = await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			expect(mockAskForApproval).toHaveBeenCalledWith(
				"auto_approval_max_req_reached",
				JSON.stringify({ count: 2, type: "requests" }),
			)
			expect(result.shouldProceed).toBe(true)
			expect(result.requiresApproval).toBe(true)
			expect(result.approvalType).toBe("requests")
		})
	})

	// The idle-condense gate probes budgets through wouldExceedLimits, which
	// mirrors checkRequestLimit/checkCostLimit's counting math. These tests pin
	// the mirror: same verdicts, same reset semantics, and no side effects
	// (no ask, no tracked-count change) so a background probe never pops the
	// auto-approval prompt.
	describe("wouldExceedLimits", () => {
		it("proceeds when no limits are set", () => {
			expect(handler.wouldExceedLimits(mockState, [])).toBe(false)
		})

		it("reports the request limit as exceeded with the same +1 and slice as the interactive check", () => {
			mockState.allowedMaxRequests = 3
			// Mixed input: non-request rows (asks, text says) interleaved between
			// the request rows. A predicate that counted every chat row would
			// report the limit differently, so the assertions below pin the
			// filter to budgeted request rows only.
			const messages: ClineMessage[] = [
				{ type: "say", say: "api_req_started", text: "{}", ts: 1000 },
				{ type: "ask", ask: "followup", text: "What next?", ts: 1001 },
				{ type: "say", say: "api_req_started", text: "{}", ts: 1002 },
				{ type: "say", say: "text", text: "working", ts: 1003 },
			]

			// 2 request rows + the request being checked = 3, not over the limit:
			// the probe allows one more request. The interleaved non-request rows
			// must not change the verdict.
			expect(handler.wouldExceedLimits(mockState, messages)).toBe(false)

			messages.push({ type: "say", say: "api_req_started", text: "{}", ts: 1004 })
			// 3 request rows + 1 = 4 > 3: the limit is exceeded.
			expect(handler.wouldExceedLimits(mockState, messages)).toBe(true)
		})

		it("counts idle-condense summary rows against the request budget", () => {
			mockState.allowedMaxRequests = 3
			// An idle summary is a real provider request: its condense_context row
			// (and the error row of a failed one) must spend the same budget a
			// foreground request does, or repeated idle summaries slip past the cap.
			const messages: ClineMessage[] = [
				{ type: "say", say: "api_req_started", text: "{}", ts: 1000 },
				{ type: "say", say: "condense_context", text: "{}", ts: 1001 },
			]

			// 2 budgeted rows + the request being checked = 3: one more allowed.
			expect(handler.wouldExceedLimits(mockState, messages)).toBe(false)

			messages.push({ type: "say", say: "condense_context_error", text: "rate limited", ts: 1002 })
			// 3 budgeted rows + 1 = 4 > 3: the failed summary already spent its call.
			expect(handler.wouldExceedLimits(mockState, messages)).toBe(true)
		})

		it("reports the cost limit as exceeded past the same epsilon as the interactive check", () => {
			mockState.allowedMaxCost = 5.0
			const messages: ClineMessage[] = []

			mockGetApiMetrics.mockReturnValue({ totalCost: 5.00009 })
			expect(handler.wouldExceedLimits(mockState, messages)).toBe(false)
			mockGetApiMetrics.mockReturnValue({ totalCost: 5.001 })
			expect(handler.wouldExceedLimits(mockState, messages)).toBe(true)
		})

		it("counts only messages since a reset the interactive approval made", async () => {
			mockState.allowedMaxRequests = 3
			const messages: ClineMessage[] = []
			for (let i = 0; i < 3; i++) {
				messages.push({ type: "say", say: "api_req_started", text: "{}", ts: 1000 + i })
			}
			expect(handler.wouldExceedLimits(mockState, messages)).toBe(true)

			// The user approves the interactive prompt, which resets the slice.
			mockAskForApproval.mockResolvedValue({ response: "yesButtonClicked" })
			await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			// After the reset the probe must also see the budget as available;
			// if it drifted from the interactive slice, an idle condense would
			// stay declined even though the request loop keeps going.
			expect(handler.wouldExceedLimits(mockState, messages)).toBe(false)
		})

		it("is read-only: no approval ask and no tracked-count change", () => {
			mockState.allowedMaxRequests = 3
			mockState.allowedMaxCost = 5.0
			const messages: ClineMessage[] = [{ type: "say", say: "api_req_started", text: "{}", ts: 1000 }]
			mockGetApiMetrics.mockReturnValue({ totalCost: 5.5 })

			expect(handler.wouldExceedLimits(mockState, messages)).toBe(true)

			expect(mockAskForApproval).not.toHaveBeenCalled()
			const state = handler.getApprovalState()
			expect(state.requestCount).toBe(0)
			expect(state.currentCost).toBe(0)
		})
	})

	describe("resetRequestCount", () => {
		it("should reset tracking", async () => {
			mockState.allowedMaxRequests = 5
			mockState.allowedMaxCost = 10.0
			const messages: ClineMessage[] = []

			// Add some messages
			for (let i = 0; i < 3; i++) {
				messages.push({ type: "say", say: "api_req_started", text: "{}", ts: 1000 + i })
			}

			mockGetApiMetrics.mockReturnValue({ totalCost: 5.0 })
			await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			let state = handler.getApprovalState()
			expect(state.requestCount).toBe(4) // 3 messages + current
			expect(state.currentCost).toBe(5.0)

			// Reset
			handler.resetRequestCount()

			// After reset, counts should be zero
			state = handler.getApprovalState()
			expect(state.requestCount).toBe(0)
			expect(state.currentCost).toBe(0)

			// Next check should start fresh
			mockGetApiMetrics.mockReturnValue({ totalCost: 8.0 })
			await handler.checkAutoApprovalLimits(mockState, messages, mockAskForApproval)

			state = handler.getApprovalState()
			expect(state.requestCount).toBe(4) // All messages counted again
			expect(state.currentCost).toBe(8.0)
		})
	})
})
