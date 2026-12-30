import { APIConnectionTimeoutError, APIUserAbortError } from "openai"

import {
	getNumericHttpStatus,
	handleOpenAIError,
	handleOpenAIRequestError,
	handleProviderError,
	hasNumericHttpStatus,
} from "../error-handler"
import { isTimeoutAbort, mergeAbortSignalAndTimeout, mergeAbortSignals } from "../abort-signal"

describe("handleProviderError", () => {
	const providerName = "TestProvider"

	describe("HTTP status preservation", () => {
		it("should preserve status code from Error with status field", () => {
			const error = new Error("API request failed") as any
			error.status = 401

			const result = handleProviderError(error, providerName)

			expect(result).toBeInstanceOf(Error)
			expect(result.message).toContain("TestProvider completion error")
			expect((result as any).status).toBe(401)
		})

		it("should preserve status code from Error with nested error structure", () => {
			const error = new Error("Wrapped error") as any
			error.status = 429
			error.errorDetails = [{ "@type": "type.googleapis.com/google.rpc.RetryInfo" }]

			const result = handleProviderError(error, providerName)

			expect((result as any).status).toBe(429)
			expect((result as any).errorDetails).toBeDefined()
		})

		it("should preserve status from non-Error exception", () => {
			const error = {
				status: 500,
				message: "Internal server error",
			}

			const result = handleProviderError(error, providerName)

			expect(result).toBeInstanceOf(Error)
			expect((result as any).status).toBe(500)
		})

		it("should not add status field if original error lacks it", () => {
			const error = new Error("Generic error")

			const result = handleProviderError(error, providerName)

			expect(result).toBeInstanceOf(Error)
			expect((result as any).status).toBeUndefined()
		})

		// AI SDK APICallError exposes the HTTP status as statusCode, not status — the same
		// fallback applies to non-Error exceptions so a real 429 reaches the .status check in
		// Task.backoffAndAnnounce regardless of how the provider threw it.
		it("should fall back to a numeric statusCode for non-Error exceptions without status", () => {
			const error = { statusCode: 429, message: "Rate limit exceeded" }

			const result = handleProviderError(error, providerName)

			expect(result).toBeInstanceOf(Error)
			expect((result as { status?: number }).status).toBe(429)
		})

		it("should not add status for non-Error exceptions lacking status and statusCode", () => {
			const error = { message: "Something went wrong" }

			const result = handleProviderError(error, providerName)

			expect(result).toBeInstanceOf(Error)
			expect(result).not.toHaveProperty("status")
		})

		it("should not treat a non-numeric statusCode as a status", () => {
			// Only numeric statusCode values are preserved: the typeof guard must reject strings.
			const error = { message: "weird", statusCode: "429" }

			const result = handleProviderError(error, providerName)

			expect(result).toBeInstanceOf(Error)
			// Asserting only the instance type would also pass if the string "429" were
			// copied into .status, which is the regression the typeof guard prevents.
			expect(result).not.toHaveProperty("status")
		})

		it("should prefer a numeric statusCode when status is null", () => {
			// A null status is not a status: backoff only understands a number, so the
			// numeric statusCode must win.
			const error = { message: "Rate limit exceeded", status: null, statusCode: 429 }
			const result = handleProviderError(error, providerName)
			expect((result as { status?: number }).status).toBe(429)
		})

		it("should prefer a numeric statusCode when status is a nonnumeric value", () => {
			// A truthy nonnumeric status would be echoed into the retry header, so it must
			// not win over a numeric statusCode.
			const error = new Error("weird")
			;(error as { status?: unknown }).status = "429"
			;(error as { statusCode?: number }).statusCode = 401
			const result = handleProviderError(error, providerName)
			expect((result as { status?: number }).status).toBe(401)
		})

		it("should keep a numeric status and ignore a nonnumeric statusCode", () => {
			const error = { message: "weird", status: 503, statusCode: "429" }
			const result = handleProviderError(error, providerName)
			expect((result as { status?: number }).status).toBe(503)
		})

		it("should not treat a nonnumeric statusCode as a status on an Error input", () => {
			// The typeof guard is what makes this total: an Error instance with a string
			// statusCode must not gain a status property.
			const error = new Error("weird")
			;(error as { statusCode?: unknown }).statusCode = "429"
			const result = handleProviderError(error, providerName)
			expect(result).not.toHaveProperty("status")
		})

		it("should wrap a null throw gracefully instead of re-throwing", () => {
			// Providers can throw non-object values (e.g. `throw null`): the optional chaining
			// must keep the handler total over any thrown value.
			const result = handleProviderError(null, providerName)

			expect(result).toBeInstanceOf(Error)
			expect(result.message).toContain("TestProvider completion error")
		})
	})

	describe("errorDetails preservation", () => {
		it("should preserve errorDetails array from original error", () => {
			const error = new Error("Rate limited") as any
			error.status = 429
			error.errorDetails = [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "5s" }]

			const result = handleProviderError(error, providerName)

			expect((result as any).errorDetails).toEqual(error.errorDetails)
		})

		it("should preserve code field from original error", () => {
			const error = new Error("Bad request") as any
			error.code = "invalid_request"

			const result = handleProviderError(error, providerName)

			expect((result as any).code).toBe("invalid_request")
		})

		it("should preserve AWS $metadata from original error", () => {
			const error = new Error("AWS error") as any
			error.$metadata = { httpStatusCode: 403, requestId: "test-123" }

			const result = handleProviderError(error, providerName)

			expect((result as any).$metadata).toEqual(error.$metadata)
		})
	})

	describe("custom message prefix", () => {
		it("should use custom message prefix when provided", () => {
			const error = new Error("Stream failed")

			const result = handleProviderError(error, providerName, { messagePrefix: "streaming" })

			expect(result.message).toBe("TestProvider streaming error: Stream failed")
		})

		it("should default to 'completion' prefix when not provided", () => {
			const error = new Error("Request failed")

			const result = handleProviderError(error, providerName)

			expect(result.message).toBe("TestProvider completion error: Request failed")
		})
	})

	describe("custom message transformer", () => {
		it("should use custom message transformer when provided", () => {
			const error = new Error("API error")

			const result = handleProviderError(error, providerName, {
				messageTransformer: (msg) => `Custom format: ${msg}`,
			})

			expect(result.message).toBe("Custom format: API error")
		})

		it("should preserve status even with custom transformer", () => {
			const error = new Error("Rate limited") as any
			error.status = 429

			const result = handleProviderError(error, providerName, {
				messageTransformer: (msg) => `Transformed: ${msg}`,
			})

			expect(result.message).toBe("Transformed: Rate limited")
			expect((result as any).status).toBe(429)
		})
	})

	describe("ByteString conversion errors", () => {
		it("should return localized message for ByteString conversion errors", () => {
			const error = new Error("Cannot convert argument to a ByteString")

			const result = handleProviderError(error, providerName)

			expect(result.message).not.toContain("TestProvider completion error")
			// The actual translated message depends on i18n setup
			expect(result.message).toBeTruthy()
		})

		it("should preserve status even for ByteString errors", () => {
			const error = new Error("Cannot convert argument to a ByteString") as any
			error.status = 400

			const result = handleProviderError(error, providerName)

			// Even though ByteString errors are typically client-side,
			// we preserve any status metadata that exists for debugging purposes
			expect((result as any).status).toBe(400)
		})
	})

	describe("error message formatting", () => {
		it("should wrap error message with provider name prefix", () => {
			const error = new Error("Authentication failed")

			const result = handleProviderError(error, providerName)

			expect(result.message).toBe("TestProvider completion error: Authentication failed")
		})

		it("should handle error with nested metadata", () => {
			const error = new Error("Network error") as any
			error.error = {
				metadata: {
					raw: "Connection refused",
				},
			}

			const result = handleProviderError(error, providerName)

			expect(result.message).toContain("Connection refused")
			expect(result.message).toContain("TestProvider completion error")
		})

		it("should handle non-Error exceptions", () => {
			const error = { message: "Something went wrong" }

			const result = handleProviderError(error, providerName)

			expect(result).toBeInstanceOf(Error)
			expect(result.message).toContain("TestProvider completion error")
			expect(result.message).toContain("[object Object]")
		})

		it("should handle string exceptions", () => {
			const error = "Connection timeout"

			const result = handleProviderError(error, providerName)

			expect(result).toBeInstanceOf(Error)
			expect(result.message).toBe("TestProvider completion error: Connection timeout")
		})
	})

	describe("real-world error scenarios", () => {
		it("should handle 401 Unauthorized with status and message", () => {
			const error = new Error("Unauthorized") as any
			error.status = 401

			const result = handleProviderError(error, providerName)

			expect(result.message).toContain("Unauthorized")
			expect((result as any).status).toBe(401)
		})

		it("should handle 429 Rate Limit with RetryInfo", () => {
			const error = new Error("Rate limit exceeded") as any
			error.status = 429
			error.errorDetails = [
				{
					"@type": "type.googleapis.com/google.rpc.RetryInfo",
					retryDelay: "10s",
				},
			]

			const result = handleProviderError(error, providerName)

			expect((result as any).status).toBe(429)
			expect((result as any).errorDetails).toBeDefined()
			expect((result as any).errorDetails[0].retryDelay).toBe("10s")
		})

		it("should handle 500 Internal Server Error", () => {
			const error = new Error("Internal server error") as any
			error.status = 500

			const result = handleProviderError(error, providerName)

			expect((result as any).status).toBe(500)
			expect(result.message).toContain("Internal server error")
		})

		it("should handle errors without status gracefully", () => {
			const error = new Error("Network connectivity issue")

			const result = handleProviderError(error, providerName)

			expect(result).toBeInstanceOf(Error)
			expect((result as any).status).toBeUndefined()
			expect(result.message).toContain("Network connectivity issue")
		})

		it("should handle Gemini-specific errors with custom transformer", () => {
			const error = new Error("Model not found") as any
			error.status = 404

			const result = handleProviderError(error, "Gemini", {
				messageTransformer: (msg) => `Gemini API Error: ${msg}`,
			})

			expect(result.message).toBe("Gemini API Error: Model not found")
			expect((result as any).status).toBe(404)
		})

		it("should handle Anthropic SDK errors", () => {
			const error = new Error("Invalid API key") as any
			error.status = 401
			error.error = { type: "authentication_error" }

			const result = handleProviderError(error, "Anthropic")

			expect((result as any).status).toBe(401)
			expect(result.message).toContain("Invalid API key")
		})
	})
})

describe("handleOpenAIError (backward compatibility)", () => {
	it("should be an alias for handleProviderError with completion prefix", () => {
		const error = new Error("API failed") as any
		error.status = 500

		const result = handleOpenAIError(error, "OpenAI")

		expect(result).toBeInstanceOf(Error)
		expect(result.message).toContain("OpenAI completion error")
		expect((result as any).status).toBe(500)
	})

	it("should preserve backward compatibility for existing callers", () => {
		const error = new Error("Authentication failed") as any
		error.status = 401

		const result = handleOpenAIError(error, "Roo Code Cloud")

		expect(result.message).toBe("Roo Code Cloud completion error: Authentication failed")
		expect((result as any).status).toBe(401)
	})
})

describe("hasNumericHttpStatus", () => {
	it("recognizes a numeric status or statusCode", () => {
		expect(hasNumericHttpStatus(Object.assign(new Error("401"), { status: 401 }))).toBe(true)
		expect(hasNumericHttpStatus(Object.assign(new Error("429"), { statusCode: 429 }))).toBe(true)
	})

	it("rejects non-numeric, non-finite, and non-object values", () => {
		expect(hasNumericHttpStatus(Object.assign(new Error("x"), { status: "429" }))).toBe(false)
		expect(hasNumericHttpStatus(Object.assign(new Error("x"), { status: Number.NaN }))).toBe(false)
		expect(hasNumericHttpStatus(Object.assign(new Error("x"), { status: Infinity }))).toBe(false)
		expect(hasNumericHttpStatus(Object.assign(new Error("x"), { statusCode: Infinity }))).toBe(false)
		expect(hasNumericHttpStatus(new Error("plain"))).toBe(false)
		expect(hasNumericHttpStatus(undefined)).toBe(false)
		expect(hasNumericHttpStatus(null)).toBe(false)
		expect(hasNumericHttpStatus("429")).toBe(false)
		expect(hasNumericHttpStatus(429)).toBe(false)
		// A callable is not an HTTP error carrier, even when a numeric status is
		// attached: the object guard must reject it (kills the surviving mutant on
		// that guard).
		expect(hasNumericHttpStatus(Object.assign(() => undefined, { status: 429 }))).toBe(false)
	})

	it("falls through to a numeric statusCode when status is not numeric", () => {
		expect(hasNumericHttpStatus({ status: "429", statusCode: 429 })).toBe(true)
		expect(hasNumericHttpStatus(Object.assign(new Error("x"), { status: "500", statusCode: 503 }))).toBe(true)
	})
})

describe("getNumericHttpStatus", () => {
	it("returns the numeric status, preferring status over statusCode", () => {
		expect(getNumericHttpStatus(Object.assign(new Error("401"), { status: 401 }))).toBe(401)
		expect(getNumericHttpStatus(Object.assign(new Error("429"), { statusCode: 429 }))).toBe(429)
		// Field order is the contract: status first, exactly as hasNumericHttpStatus reads it.
		expect(getNumericHttpStatus({ status: 401, statusCode: 429 })).toBe(401)
		expect(getNumericHttpStatus({ status: 401, statusCode: "nope" })).toBe(401)
	})

	it("falls back to a numeric statusCode when status is absent or not numeric", () => {
		// The fallback exists for the AI SDK's APICallError shape, which carries statusCode only.
		expect(getNumericHttpStatus({ statusCode: 429 })).toBe(429)
		expect(getNumericHttpStatus({ status: "429", statusCode: 429 })).toBe(429)
		expect(getNumericHttpStatus(Object.assign(new Error("x"), { status: Number.NaN, statusCode: 503 }))).toBe(503)
		expect(getNumericHttpStatus(Object.assign(new Error("x"), { status: "500", statusCode: 503 }))).toBe(503)
	})

	it("returns undefined when no field carries a finite number", () => {
		expect(getNumericHttpStatus(new Error("plain"))).toBeUndefined()
		expect(getNumericHttpStatus({ status: "429" })).toBeUndefined()
		expect(getNumericHttpStatus({ status: Number.NaN })).toBeUndefined()
		expect(getNumericHttpStatus({ status: Infinity })).toBeUndefined()
		expect(getNumericHttpStatus({ statusCode: Infinity })).toBeUndefined()
		expect(getNumericHttpStatus({ status: null, statusCode: null })).toBeUndefined()
		expect(getNumericHttpStatus({})).toBeUndefined()
	})

	it("returns undefined for values that are not error-carrying objects", () => {
		// The object guard runs before any field read: without it these inputs would either
		// throw on a property access or report a status from a non-carrier.
		expect(getNumericHttpStatus(null)).toBeUndefined()
		expect(getNumericHttpStatus(undefined)).toBeUndefined()
		expect(getNumericHttpStatus("429")).toBeUndefined()
		expect(getNumericHttpStatus(429)).toBeUndefined()
		// A callable is not an HTTP error carrier even when a numeric status is attached.
		expect(getNumericHttpStatus(Object.assign(() => undefined, { status: 429 }))).toBeUndefined()
		expect(getNumericHttpStatus(Object.assign(() => undefined, { statusCode: 429 }))).toBeUndefined()
	})
})

describe("handleOpenAIRequestError (abort awareness)", () => {
	it("normalizes a generic error to a fresh AbortError when the caller signal aborted", () => {
		const controller = new AbortController()
		controller.abort()
		const original = new Error("network failure")

		const result = handleOpenAIRequestError(original, "OpenAI", controller.signal)

		expect(result).not.toBe(original)
		expect(result.name).toBe("AbortError")
		expect(result.message).toBe("The OpenAI request was aborted")
		expect((result as Error & { cause?: unknown }).cause).toBe(original)
	})

	it("keeps a terminal HTTP failure status-classified when the caller has already aborted", () => {
		// Coverage-closing row for the status-first early return in handleOpenAIRequestError, not
		// repro: the guard already works, but no row above reaches it because none of their inputs
		// carries a numeric status, so that early return had nothing executing it. A 401/429 that
		// lands in the same tick as the caller's stop must keep its own identity - backoff and the
		// UI read the top-level status, and masking it as AbortError would hide the provider error.
		const original = Object.assign(new Error("Too many requests"), { status: 429 })
		const controller = new AbortController()
		controller.abort()

		const result = handleOpenAIRequestError(original, "OpenAI", controller.signal)

		expect(result).not.toBe(original)
		expect(result.name).toBe("Error")
		expect(result.message).toBe("OpenAI completion error: Too many requests")
		expect((result as Error & { status?: number }).status).toBe(429)
	})

	it("normalizes the SDK user-abort error when no signal was passed", () => {
		const result = handleOpenAIRequestError(new APIUserAbortError(), "Zai")

		expect(result.name).toBe("AbortError")
		expect(result.message).toBe("The Zai request was aborted")
	})

	it("keeps a timeout-triggered SDK abort classified as a timeout when the caller did not abort", () => {
		const original = new APIUserAbortError()
		const requestSignal = AbortSignal.abort(new DOMException("The operation was aborted", "TimeoutError"))

		const result = handleOpenAIRequestError(original, "OpenAI", undefined, requestSignal)

		expect(result.name).toBe("TimeoutError")
		expect(result.message).toBe("The OpenAI completion request timed out")
		expect((result as Error & { cause?: unknown }).cause).toBe(original)
	})

	it("keeps a timeout-triggered SDK abort classified as a timeout when the caller signal is not aborted", () => {
		const caller = new AbortController()
		const original = new APIUserAbortError()
		const requestSignal = AbortSignal.abort(new DOMException("The operation was aborted", "TimeoutError"))

		const result = handleOpenAIRequestError(original, "OpenAI", caller.signal, requestSignal)

		expect(result.name).toBe("TimeoutError")
		expect(result.message).toBe("The OpenAI completion request timed out")
		expect((result as Error & { cause?: unknown }).cause).toBe(original)
	})

	it("keeps a timeout-triggered native AbortError classified as a timeout when the caller did not abort", () => {
		const original = Object.assign(new Error("The operation was aborted"), { name: "AbortError" })
		const requestSignal = AbortSignal.abort(new DOMException("The operation was aborted", "TimeoutError"))

		const result = handleOpenAIRequestError(original, "OpenAI", undefined, requestSignal)

		expect(result.name).toBe("TimeoutError")
		expect(result.message).toBe("The OpenAI completion request timed out")
		expect((result as Error & { cause?: unknown }).cause).toBe(original)
	})

	it.each([
		["without a caller signal", () => undefined],
		["with a live caller signal", () => new AbortController().signal],
	])("classifies APIConnectionTimeoutError as a timeout %s", (_label, makeCallerSignal) => {
		const original = new APIConnectionTimeoutError()

		const result = handleOpenAIRequestError(original, "OpenAI", makeCallerSignal())

		expect(result.name).toBe("TimeoutError")
		expect(result.message).toBe("The OpenAI completion request timed out")
		expect((result as Error & { cause?: unknown }).cause).toBe(original)
	})

	it("keeps a caller cancellation classified as an abort for APIConnectionTimeoutError when the caller aborted", () => {
		const controller = new AbortController()
		controller.abort()
		const original = new APIConnectionTimeoutError()

		const result = handleOpenAIRequestError(original, "OpenAI", controller.signal)

		expect(result.name).toBe("AbortError")
		expect(result.message).toBe("The OpenAI request was aborted")
		expect((result as Error & { cause?: unknown }).cause).toBe(original)
	})

	it("keeps the abort contract when the request signal has not aborted", () => {
		// The guard must not assume a reason exists: an SDK abort can arrive while the
		// merged request signal is still live, and reading .name on an undefined reason
		// would turn a cancellation into a TypeError.
		const result = handleOpenAIRequestError(
			new APIUserAbortError(),
			"OpenAI",
			undefined,
			new AbortController().signal,
		)

		expect(result.name).toBe("AbortError")
		expect(result.message).toBe("The OpenAI request was aborted")
	})
	it("keeps a timeout classification when the request signal timed out even if the caller aborted", () => {
		const controller = new AbortController()
		controller.abort()
		const original = new APIUserAbortError()
		const requestSignal = AbortSignal.abort(new DOMException("The operation was aborted", "TimeoutError"))

		const result = handleOpenAIRequestError(original, "OpenAI", controller.signal, requestSignal)

		expect(result.name).toBe("TimeoutError")
		expect(result.message).toBe("The OpenAI completion request timed out")
		expect((result as Error & { cause?: unknown }).cause).toBe(original)
	})
	it("keeps a timeout classification when a caller stops after a real merged signal timed out", () => {
		// Merge with mergeAbortSignals (which calls AbortSignal.any), matching the composition used
		// by mergeAbortSignalAndTimeout and RequestConfigBuilder.addMergedSignal. The timeout signal
		// is already aborted before the caller aborts, so the deadline always fires first and the
		// merged signal keeps the TimeoutError reason. The first signal wins in
		// handleOpenAIRequestError, so this test verifies a TimeoutError result.
		const caller = new AbortController()
		const timedOut = AbortSignal.abort(new DOMException("The operation was aborted", "TimeoutError"))
		const requestSignal = mergeAbortSignals(caller.signal, timedOut)
		caller.abort()

		// Confirm the merged signal retained the TimeoutError reason so this test exercises the
		// timeout branch in handleOpenAIRequestError instead of falling through.
		expect(requestSignal.aborted, "the merge is already aborted by the timeout").toBe(true)
		expect((requestSignal.reason as { name?: string } | undefined)?.name).toBe("TimeoutError")
		expect(isTimeoutAbort(requestSignal), "the predicate the guard consults").toBe(true)

		const original = new APIUserAbortError()
		const result = handleOpenAIRequestError(original, "OpenAI", caller.signal, requestSignal)

		expect(result.name).toBe("TimeoutError")
		expect(result.message).toBe("The OpenAI completion request timed out")
		expect((result as Error & { cause?: unknown }).cause).toBe(original)
	})
	it("keeps an abort classification when the caller stops before the deadline on a real merged signal", () => {
		// Use a long deadline with mergeAbortSignalAndTimeout so the caller always fires first.
		const caller = new AbortController()
		const requestSignal = mergeAbortSignalAndTimeout(caller.signal, 60_000)
		caller.abort()

		expect(requestSignal?.aborted, "the merge is aborted by the caller").toBe(true)
		expect(isTimeoutAbort(requestSignal), "the caller reason is not TimeoutError").toBe(false)

		const original = new APIUserAbortError()
		const result = handleOpenAIRequestError(original, "OpenAI", caller.signal, requestSignal)

		expect(result.name).toBe("AbortError")
		expect(result.message).toBe("The OpenAI request was aborted")
		expect((result as Error & { cause?: unknown }).cause).toBe(original)
	})
	it("keeps a caller-only AbortSignal.timeout classified as an abort when no provider deadline is set", async () => {
		// mergeAbortSignalAndTimeout returns the caller signal unchanged when no usable timeout is
		// configured. A caller timeout must stay an AbortError instead of a provider TimeoutError.
		const callerSignal = AbortSignal.timeout(1)
		if (!callerSignal.aborted) {
			await new Promise<void>((resolve) =>
				callerSignal.addEventListener("abort", () => resolve(), { once: true }),
			)
		}
		const requestSignal = mergeAbortSignalAndTimeout(callerSignal, undefined)
		expect(requestSignal).toBe(callerSignal)
		expect(isTimeoutAbort(requestSignal), "caller signal carries TimeoutError reason").toBe(true)

		const original = new APIUserAbortError()
		const result = handleOpenAIRequestError(original, "OpenAI", callerSignal, requestSignal)

		expect(result.name).toBe("AbortError")
		expect(result.message).toBe("The OpenAI request was aborted")
		expect((result as Error & { cause?: unknown }).cause).toBe(original)
	})
	it("keeps a caller AbortSignal.timeout classified as an abort when it fires before a live provider deadline", async () => {
		// Merge a short caller timeout with a longer provider deadline so the caller timeout fires
		// first. The merged signal is distinct from callerSignal but retains the caller reason, so
		// the result must stay an AbortError.
		const callerSignal = AbortSignal.timeout(1)
		const requestSignal = mergeAbortSignalAndTimeout(callerSignal, 60_000)
		if (!callerSignal.aborted) {
			await new Promise<void>((resolve) =>
				callerSignal.addEventListener("abort", () => resolve(), { once: true }),
			)
		}
		expect(requestSignal).not.toBe(callerSignal)
		expect(isTimeoutAbort(requestSignal), "merged signal carries TimeoutError reason").toBe(true)
		expect(requestSignal?.reason, "merged signal keeps the caller timeout reason").toBe(callerSignal.reason)

		const original = new APIUserAbortError()
		const result = handleOpenAIRequestError(original, "OpenAI", callerSignal, requestSignal)

		expect(result.name).toBe("AbortError")
		expect(result.message).toBe("The OpenAI request was aborted")
		expect((result as Error & { cause?: unknown }).cause).toBe(original)
	})

	it("normalizes a native fetch-level AbortError when no signal was passed", () => {
		const result = handleOpenAIRequestError(
			Object.assign(new Error("aborted"), { name: "AbortError" }),
			"Fireworks",
		)

		expect(result.name).toBe("AbortError")
		expect(result.message).toBe("The Fireworks request was aborted")
	})

	it("keeps the provider-prefix wrap for a non-abort failure", () => {
		const original = new Error("rate limited")

		const result = handleOpenAIRequestError(original, "OpenAI", new AbortController().signal)

		expect(result).not.toBe(original)
		expect(result.name).toBe("Error")
		expect(result.message).toBe("OpenAI completion error: rate limited")
	})

	it("keeps a non-abort failure out of the timeout class once the deadline had fired", () => {
		// Thread PRRC_kwDOSK-bwM8AAAABHVoGiw: a malformed response body is a SyntaxError, and the request
		// deadline expiring later in the same call says which signal fired, not what the failure was.
		// Relabelling it TimeoutError put a parse failure behind the shared timeout message, so the
		// timeout branch now requires an abort-shaped error. The cause assertion separates the two
		// paths: the timeout branch attaches the original error as its cause, the wrap does not.
		const original = new SyntaxError("Unexpected token < in JSON at position 0")
		const requestSignal = AbortSignal.abort(new DOMException("The operation was aborted", "TimeoutError"))

		const result = handleOpenAIRequestError(original, "OpenAI", undefined, requestSignal)

		expect(result.name).toBe("Error")
		expect(result.message).toBe("OpenAI completion error: Unexpected token < in JSON at position 0")
		expect((result as Error & { cause?: unknown }).cause).toBeUndefined()
	})

	it("falls back to the provider-prefix wrap when no signal is available", () => {
		const result = handleOpenAIRequestError(new Error("boom"), "Kimi Code")

		expect(result.message).toBe("Kimi Code completion error: boom")
	})
})
