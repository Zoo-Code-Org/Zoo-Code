import { GlobalState, ClineMessage, ClineAsk, ClineSay } from "@roo-code/types"

import { getApiMetrics } from "../../shared/getApiMetrics"
import { ClineAskResponse } from "../../shared/WebviewMessage"

export interface AutoApprovalResult {
	shouldProceed: boolean
	requiresApproval: boolean
	approvalType?: "requests" | "cost"
	approvalCount?: number | string
}

// Floating-point comparison tolerance for the cost limit, shared by the
// interactive check and the read-only probe so both trigger at the same point.
const COST_LIMIT_EPSILON = 0.0001

/**
 * Say rows that represent a provider request charged against the auto-approval
 * request budget: the request loop's own start row plus the idle-condense
 * summary rows (a background summary is a real request, and a failed one
 * already spent its call).
 */
const BUDGETED_REQUEST_SAYS: ReadonlySet<ClineSay> = new Set([
	"api_req_started",
	"condense_context",
	"condense_context_error",
])

export class AutoApprovalHandler {
	private lastResetMessageIndex: number = 0
	private consecutiveAutoApprovedRequestsCount: number = 0
	private consecutiveAutoApprovedCost: number = 0

	/**
	 * Number of provider requests since the last reset, including the request
	 * being checked. Counts the request-loop rows (`api_req_started`) plus the
	 * idle-condense summary rows (`condense_context` / `condense_context_error`):
	 * an idle summary is a real provider request, so it must spend the same
	 * budget a foreground request does. The single source of the counting for
	 * both the interactive limit checks and the read-only `wouldExceedLimits`
	 * probe, so a background summary can never slip past the cap while the
	 * foreground check would have stopped.
	 */
	private requestCountAfterReset(messages: ClineMessage[]): number {
		return (
			messages
				.slice(this.lastResetMessageIndex)
				.filter((msg) => msg.type === "say" && BUDGETED_REQUEST_SAYS.has(msg.say as ClineSay)).length + 1
		)
	}

	/**
	 * Total cost of the messages since the last reset, the single source for
	 * both the interactive cost limit and the read-only `wouldExceedLimits` probe.
	 */
	private costAfterReset(messages: ClineMessage[]): number {
		return getApiMetrics(messages.slice(this.lastResetMessageIndex)).totalCost
	}

	/**
	 * Check if auto-approval limits have been reached and handle user approval if needed
	 */
	async checkAutoApprovalLimits(
		state: GlobalState | undefined,
		messages: ClineMessage[],
		askForApproval: (
			type: ClineAsk,
			data: string,
		) => Promise<{ response: ClineAskResponse; text?: string; images?: string[] }>,
	): Promise<AutoApprovalResult> {
		// Check request count limit
		const requestResult = await this.checkRequestLimit(state, messages, askForApproval)
		if (!requestResult.shouldProceed || requestResult.requiresApproval) {
			return requestResult
		}

		// Check cost limit
		const costResult = await this.checkCostLimit(state, messages, askForApproval)
		return costResult
	}

	/**
	 * Calculate request count and check if limit is exceeded
	 */
	private async checkRequestLimit(
		state: GlobalState | undefined,
		messages: ClineMessage[],
		askForApproval: (
			type: ClineAsk,
			data: string,
		) => Promise<{ response: ClineAskResponse; text?: string; images?: string[] }>,
	): Promise<AutoApprovalResult> {
		const maxRequests = state?.allowedMaxRequests || Infinity

		// Calculate request count from messages after the last reset point
		this.consecutiveAutoApprovedRequestsCount = this.requestCountAfterReset(messages)

		if (this.consecutiveAutoApprovedRequestsCount > maxRequests) {
			const { response } = await askForApproval(
				"auto_approval_max_req_reached",
				JSON.stringify({ count: maxRequests, type: "requests" }),
			)

			// If we get past the promise, it means the user approved and did not start a new task
			if (response === "yesButtonClicked") {
				// Reset tracking by recording the current message count
				this.lastResetMessageIndex = messages.length
				return {
					shouldProceed: true,
					requiresApproval: true,
					approvalType: "requests",
					approvalCount: maxRequests,
				}
			}

			return {
				shouldProceed: false,
				requiresApproval: true,
				approvalType: "requests",
				approvalCount: maxRequests,
			}
		}

		return { shouldProceed: true, requiresApproval: false }
	}

	/**
	 * Calculate current cost and check if limit is exceeded
	 */
	private async checkCostLimit(
		state: GlobalState | undefined,
		messages: ClineMessage[],
		askForApproval: (
			type: ClineAsk,
			data: string,
		) => Promise<{ response: ClineAskResponse; text?: string; images?: string[] }>,
	): Promise<AutoApprovalResult> {
		const maxCost = state?.allowedMaxCost || Infinity

		// Calculate total cost from messages after the last reset point
		this.consecutiveAutoApprovedCost = this.costAfterReset(messages)

		if (this.consecutiveAutoApprovedCost > maxCost + COST_LIMIT_EPSILON) {
			const { response } = await askForApproval(
				"auto_approval_max_req_reached",
				JSON.stringify({ count: maxCost.toFixed(2), type: "cost" }),
			)

			// If we get past the promise, it means the user approved and did not start a new task
			if (response === "yesButtonClicked") {
				// Reset tracking by recording the current message count
				// Future calculations will only include messages after this point
				this.lastResetMessageIndex = messages.length
				return {
					shouldProceed: true,
					requiresApproval: true,
					approvalType: "cost",
					approvalCount: maxCost.toFixed(2),
				}
			}

			return {
				shouldProceed: false,
				requiresApproval: true,
				approvalType: "cost",
				approvalCount: maxCost.toFixed(2),
			}
		}

		return { shouldProceed: true, requiresApproval: false }
	}

	/**
	 * Read-only budget probe: true when issuing one more request would exceed
	 * the configured request-count or cost limits. Shares the counting helpers
	 * with checkRequestLimit/checkCostLimit (same slice since the last reset,
	 * same +1 for the request being checked, same cost epsilon) but records
	 * nothing and never asks, so callers such as the idle-condense gate can
	 * decline silently without popping the auto-approval prompt from the
	 * background.
	 */
	wouldExceedLimits(state: GlobalState | undefined, messages: ClineMessage[]): boolean {
		if (this.requestCountAfterReset(messages) > (state?.allowedMaxRequests || Infinity)) {
			return true
		}

		return this.costAfterReset(messages) > (state?.allowedMaxCost || Infinity) + COST_LIMIT_EPSILON
	}

	/**
	 * Reset the tracking (typically called when starting a new task)
	 */
	resetRequestCount(): void {
		this.lastResetMessageIndex = 0
		this.consecutiveAutoApprovedRequestsCount = 0
		this.consecutiveAutoApprovedCost = 0
	}

	/**
	 * Get current approval state for debugging/testing
	 */
	getApprovalState(): { requestCount: number; currentCost: number } {
		return {
			requestCount: this.consecutiveAutoApprovedRequestsCount,
			currentCost: this.consecutiveAutoApprovedCost,
		}
	}
}
