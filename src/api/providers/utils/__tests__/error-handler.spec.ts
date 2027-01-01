import {
	describeOpenAIStreamErrors,
	getNumericHttpStatus,
	handleOpenAIError,
	handleProviderError,
	hasNumericHttpStatus,
} from "../error-handler"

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

		it.each([
			Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
			{ message: "other side closed", code: "UND_ERR_SOCKET" },
		])("shows the underlying socket reason for a terminated stream (%j)", (cause) => {
			const original = new TypeError("terminated", { cause })

			const result = handleProviderError(original, providerName)

			expect(result.message).toBe(
				"TestProvider completion error: terminated (response stream ended unexpectedly; cause: other side closed; code: UND_ERR_SOCKET)",
			)
			expect(result.cause).toBe(original)
		})

		it("does not expand causes for other error messages", () => {
			const original = new Error("Permission denied", { cause: { message: "socket closed", code: "ECONNRESET" } })
			const result = handleProviderError(original, providerName)
			expect(result.message).toBe("TestProvider completion error: Permission denied")
			expect(result.cause).toBe(original)
		})

		it.each([undefined, { message: " ", code: 42 }])(
			"preserves the existing message without useful details (%j)",
			(cause) => {
				const result = handleProviderError(new TypeError("terminated", { cause }), providerName)
				expect(result.message).toBe("TestProvider completion error: terminated")
			},
		)
	})

	describe("stream termination diagnostics", () => {
		async function* brokenStream(error: unknown) {
			yield "first chunk"
			throw error
		}

		it("leaves logging of stream failures to the task", async () => {
			const error = new TypeError("terminated", { cause: { code: "ECONNRESET" } })
			error.stack = "private request details"
			const log = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				const stream = describeOpenAIStreamErrors(brokenStream(error), providerName)
				await stream.next()
				await expect(stream.next()).rejects.toMatchObject({ cause: error })
				expect(log).not.toHaveBeenCalled()
			} finally {
				log.mockRestore()
			}
		})

		it("adds the transport cause to a terminated stream without hiding earlier chunks", async () => {
			const error = new TypeError("terminated", { cause: { code: "ECONNRESET" } })
			const stream = describeOpenAIStreamErrors(brokenStream(error), providerName)
			await expect(stream.next()).resolves.toEqual({ value: "first chunk", done: false })
			await expect(stream.next()).rejects.toMatchObject({
				message:
					"TestProvider completion error: terminated (response stream ended unexpectedly; code: ECONNRESET)",
				cause: error,
			})
		})

		it.each([undefined, {}, { message: " ", code: "\t" }, { message: 1, code: false }])(
			"preserves the original termination when the cause has no details (%j)",
			async (cause) => {
				const error = new TypeError("terminated", { cause })
				const stream = describeOpenAIStreamErrors(brokenStream(error), providerName)
				await expect(stream.next()).resolves.toEqual({ value: "first chunk", done: false })
				await expect(stream.next()).rejects.toBe(error)
			},
		)

		it("copies only recognized diagnostics from the transport cause", async () => {
			const sensitiveCause = { message: "secret-token", code: "ECONNRESET" }
			const error = new TypeError("terminated", { cause: sensitiveCause })
			const stream = describeOpenAIStreamErrors(brokenStream(error), providerName)
			await stream.next()
			const failure = await stream.next().catch((reason: unknown) => reason)
			expect(failure).toHaveProperty("message", expect.stringContaining("code: ECONNRESET"))
			expect((failure as Error).message).not.toContain(sensitiveCause.message)
			expect((failure as Error).cause).toBe(error)
		})

		it.each([new Error("rate limited"), "terminated"])(
			"leaves unrelated thrown values unchanged (%s)",
			async (error) => {
				const stream = describeOpenAIStreamErrors(brokenStream(error), providerName)
				await expect(stream.next()).resolves.toEqual({ value: "first chunk", done: false })
				await expect(stream.next()).rejects.toBe(error)
			},
		)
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
