/**
 * General error handler for API provider errors
 * Transforms technical errors into user-friendly messages while preserving metadata
 *
 * This utility ensures consistent error handling across all API providers:
 * - Preserves HTTP status codes for UI-aware error display
 * - Maintains error details for retry logic (e.g., RetryInfo for 429 errors)
 * - Provides consistent error message formatting
 * - Enables telemetry and debugging with complete error context
 */

import i18n from "../../../i18n/setup"

/**
 * Handles API provider errors and transforms them into user-friendly messages
 * while preserving important metadata for retry logic and UI display.
 *
 * @param error - The error to handle
 * @param providerName - The name of the provider for context in error messages
 * @param options - Optional configuration for error handling
 * @returns A wrapped Error with preserved metadata (status, errorDetails, code)
 *
 * @example
 * // Basic usage
 * try {
 *   await apiClient.createMessage(...)
 * } catch (error) {
 *   throw handleProviderError(error, "OpenAI")
 * }
 *
 * @example
 * // With custom message prefix
 * catch (error) {
 *   throw handleProviderError(error, "Anthropic", { messagePrefix: "streaming" })
 * }
 */
/**
 * Whether the error carries a numeric HTTP status (SDK APIs expose it as
 * `status` or, for the AI SDK, `statusCode`).
 *
 * Use before classifying a failure purely by cancellation state: a terminal
 * API failure (401/429/5xx) can land in the same tick as an abort, and it must
 * keep its own identity so retry, backoff and the UI still see the provider
 * error instead of a cancellation.
 */
export function hasNumericHttpStatus(error: unknown): boolean {
	if (!error || typeof error !== "object") return false
	const candidate = error as { status?: unknown; statusCode?: unknown }
	for (const status of [candidate.status, candidate.statusCode]) {
		// Number.isFinite does not coerce, so it already rejects every non-number;
		// a separate typeof check would be dead weight (and an equivalent mutant).
		if (Number.isFinite(status)) return true
	}
	return false
}

/**
 * The numeric HTTP status carried by an error, or `undefined` when it carries none.
 * Same field order as hasNumericHttpStatus — `status` (most SDKs expose it that way)
 * before `statusCode` (the AI SDK's APICallError shape) — and only finite numbers,
 * so a null or stringy status never becomes a retry header or a telemetry property.
 */
export function getNumericHttpStatus(error: unknown): number | undefined {
	if (!error || typeof error !== "object") return undefined
	const candidate = error as { status?: unknown; statusCode?: unknown }
	// Number.isFinite does not coerce, so the value it accepted has to be handed back
	// with a cast: there is no narrower form for an already-validated unknown number.
	if (Number.isFinite(candidate.status)) return candidate.status as number
	return Number.isFinite(candidate.statusCode) ? (candidate.statusCode as number) : undefined
}

export function handleProviderError(
	error: unknown,
	providerName: string,
	options?: {
		/** Custom message prefix (default: "completion") */
		messagePrefix?: string
		/** Custom message transformer */
		messageTransformer?: (msg: string) => string
	},
): Error {
	const messagePrefix = options?.messagePrefix || "completion"

	if (error instanceof Error) {
		const anyErr = error as any
		const msg = anyErr?.error?.metadata?.raw || error.message || ""

		// Log the original error details for debugging
		console.error(`[${providerName}] API error:`, {
			message: msg,
			name: error.name,
			stack: error.stack,
			status: anyErr.status,
			statusCode: anyErr.statusCode,
		})

		let wrapped: Error

		// Special case: Invalid character/ByteString conversion error in API key
		// This is specific to OpenAI-compatible SDKs
		if (msg.includes("Cannot convert argument to a ByteString")) {
			wrapped = new Error(i18n.t("common:errors.api.invalidKeyInvalidChars"))
		} else {
			// Apply custom transformer if provided, otherwise use default format
			const finalMessage = options?.messageTransformer
				? options.messageTransformer(msg)
				: `${providerName} ${messagePrefix} error: ${msg}`
			wrapped = new Error(finalMessage)
		}

		// Preserve HTTP status and structured details for retry/backoff + UI
		// These fields are used by Task.backoffAndAnnounce() and ChatRow/ErrorRow
		// to provide status-aware error messages and handling. AI SDK errors (e.g.,
		// APICallError) expose the HTTP status as `statusCode` instead of `status`,
		// so fall back to it: a real 429 must reach Task.backoffAndAnnounce's .status check.
		// Only a numeric status can drive backoff: a null or nonnumeric status
		// would be echoed straight into the retry header, so take a numeric status
		// first and fall back to a numeric statusCode.
		const numericStatus = typeof anyErr.status === "number" ? anyErr.status : undefined
		const numericStatusCode = typeof anyErr.statusCode === "number" ? anyErr.statusCode : undefined
		const preservedStatus = numericStatus !== undefined ? numericStatus : numericStatusCode
		if (preservedStatus !== undefined) {
			;(wrapped as any).status = preservedStatus
		}
		if (anyErr.errorDetails !== undefined) {
			;(wrapped as any).errorDetails = anyErr.errorDetails
		}
		if (anyErr.code !== undefined) {
			;(wrapped as any).code = anyErr.code
		}
		// Preserve AWS-specific metadata if present (for Bedrock)
		if (anyErr.$metadata !== undefined) {
			;(wrapped as any).$metadata = anyErr.$metadata
		}

		return wrapped
	}

	// Non-Error: wrap with provider-specific prefix
	console.error(`[${providerName}] Non-Error exception:`, error)
	const wrapped = new Error(`${providerName} ${messagePrefix} error: ${String(error)}`)

	// Also try to preserve status for non-Error exceptions (e.g., plain objects with
	// status or statusCode, matching the AI SDK APICallError shape)
	const anyErr = error as any
	const plainStatus =
		typeof anyErr?.status === "number"
			? anyErr.status
			: typeof anyErr?.statusCode === "number"
				? anyErr.statusCode
				: undefined
	if (plainStatus !== undefined) {
		;(wrapped as any).status = plainStatus
	}

	return wrapped
}

/**
 * Specialized handler for OpenAI-compatible providers
 * Re-exports with OpenAI-specific defaults for backward compatibility
 */
export function handleOpenAIError(
	error: unknown,
	providerName: string,
	options?: { messageTransformer?: (msg: string) => string },
): Error {
	return handleProviderError(error, providerName, { messagePrefix: "completion", ...options })
}

/**
 * Display-only form of an endpoint URL: userinfo, query parameters and
 * fragments are dropped, host and path stay for diagnosis. Input that does
 * not parse as a URL is returned unchanged.
 */
function displayEndpointUrl(raw: string): string {
	try {
		const url = new URL(raw)
		return `${url.origin}${url.pathname}`
	} catch {
		return raw
	}
}

/**
 * The message body for an Azure OpenAI chat-completions 404: the request
 * named a deployment (the model id doubles as the deployment name) that the
 * endpoint does not have, so the body names that deployment and the endpoint
 * in display-only form. Credentials in the endpoint URL never reach the
 * message. Every non-Azure source, non-404 status, and empty deployment
 * keeps the original body; the caller wraps it with the provider prefix.
 */
export function azureDeployment404Message(
	msg: string,
	ctx: { isAzureOpenAi: boolean; status?: number; deployment: string; endpoint: string },
): string {
	if (!ctx.isAzureOpenAi || ctx.status !== 404 || !ctx.deployment) return msg
	return (
		`Azure OpenAI could not find deployment "${ctx.deployment}" at ${displayEndpointUrl(ctx.endpoint)}. ` +
		"Enter the deployment name from Azure AI Foundry, not the model name. " +
		`Original error: ${msg}`
	)
}
