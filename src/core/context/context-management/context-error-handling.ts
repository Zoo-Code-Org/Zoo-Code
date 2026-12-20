import { APIError } from "openai"

/**
 * Status a provider must attach to an error for it to be routed to the condense path. Exported so
 * providers raising a context-window failure locally stay coupled to the predicate below.
 */
export const CONTEXT_WINDOW_EXCEEDED_STATUS = 400

export function checkContextWindowExceededError(error: unknown): boolean {
	return (
		checkIsOpenAIContextWindowError(error) ||
		checkIsOpenRouterContextWindowError(error) ||
		checkIsAnthropicContextWindowError(error)
	)
}

function checkIsOpenRouterContextWindowError(error: unknown): boolean {
	try {
		if (!error || typeof error !== "object") {
			return false
		}

		// Use Record<string, any> for proper type narrowing
		const err = error as Record<string, any>
		const nestedCode = err.code ?? err.error?.code
		const status = err.status ?? err.error?.status ?? err.response?.status ?? nestedCode
		const message: string = String(err.message || err.error?.message || "")

		// Known OpenAI/OpenRouter-style signal (code 400 and message includes "context length")
		const CONTEXT_ERROR_PATTERNS = [
			/\bcontext\s*(?:length|window)\b/i,
			/\bmaximum\s*context\b/i,
			/\b(?:input\s*)?tokens?\s*exceed/i,
			/\btoo\s*many\s*tokens?\b/i,
		] as const

		return (
			String(status) === String(CONTEXT_WINDOW_EXCEEDED_STATUS) &&
			CONTEXT_ERROR_PATTERNS.some((pattern) => pattern.test(message))
		)
	} catch {
		return false
	}
}

// Docs: https://platform.openai.com/docs/guides/error-codes/api-errors
function checkIsOpenAIContextWindowError(error: unknown): boolean {
	try {
		// Check for LengthFinishReasonError
		if (error && typeof error === "object" && "name" in error && error.name === "LengthFinishReasonError") {
			return true
		}

		const KNOWN_CONTEXT_ERROR_SUBSTRINGS = ["token", "context length", "maximum context"] as const

		if (!error || !(error instanceof APIError)) {
			return false
		}

		// OpenAI SDK puts the HTTP status in `status`; `code` carries the
		// provider error code (e.g. "context_length_exceeded"), not "400".
		// Gateways such as Command Code therefore never matched a
		// `code === "400"` check and fell through to generic backoff retry.
		const nested = (error as unknown as { error?: { code?: unknown } }).error
		const code = error.code?.toString() ?? nested?.code?.toString()
		const isBadRequest = String(error.status) === String(CONTEXT_WINDOW_EXCEEDED_STATUS) || code === "400"
		const isContextLengthCode = code === "context_length_exceeded"

		return (
			(isBadRequest || isContextLengthCode) &&
			(isContextLengthCode ||
				KNOWN_CONTEXT_ERROR_SUBSTRINGS.some((substring) => error.message.includes(substring)))
		)
	} catch {
		return false
	}
}

function checkIsAnthropicContextWindowError(response: unknown): boolean {
	try {
		// Type guard to safely access properties
		if (!response || typeof response !== "object") {
			return false
		}

		// Use type assertions with proper checks
		const res = response as Record<string, any>

		// Check for Anthropic-specific error structure with more specific validation
		if (res.error?.error?.type === "invalid_request_error") {
			const message: string = String(res.error?.error?.message || "")

			// More specific patterns for context window errors
			const contextWindowPatterns = [
				/prompt is too long/i,
				/maximum.*tokens/i,
				/context.*too.*long/i,
				/exceeds.*context/i,
				/token.*limit/i,
				/context_length_exceeded/i,
				/max_tokens_to_sample/i,
			]

			// Additional check for Anthropic-specific error codes
			const errorCode = res.error?.error?.code
			if (errorCode === "context_length_exceeded" || errorCode === "invalid_request_error") {
				return contextWindowPatterns.some((pattern) => pattern.test(message))
			}

			return contextWindowPatterns.some((pattern) => pattern.test(message))
		}

		return false
	} catch {
		return false
	}
}
