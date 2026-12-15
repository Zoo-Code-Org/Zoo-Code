import { toRequestyServiceUrl } from "../requesty"

describe("toRequestyServiceUrl", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		// Mock console.warn to avoid noise in test output
		vi.spyOn(console, "warn").mockImplementation(function () {})
	})

	describe("with default parameters", () => {
		it("should return default router URL when no baseUrl provided", () => {
			const result = toRequestyServiceUrl()
			expect(result).toBe("https://router.requesty.ai/v1")
		})

		it("should return default router URL when baseUrl is undefined", () => {
			const result = toRequestyServiceUrl(undefined)
			expect(result).toBe("https://router.requesty.ai/v1")
		})

		it("should return default router URL when baseUrl is empty string", () => {
			const result = toRequestyServiceUrl("")
			expect(result).toBe("https://router.requesty.ai/v1")
		})
	})

	describe("with custom baseUrl", () => {
		it("should use custom baseUrl for router service", () => {
			const result = toRequestyServiceUrl("https://custom.requesty.ai/v1")
			expect(result).toBe("https://custom.requesty.ai/v1")
		})

		it("should handle baseUrl with trailing slash", () => {
			const result = toRequestyServiceUrl("https://custom.requesty.ai/v1/")
			expect(result).toBe("https://custom.requesty.ai/v1/")
		})

		it("should handle baseUrl without path", () => {
			const result = toRequestyServiceUrl("https://custom.requesty.ai")
			expect(result).toBe("https://custom.requesty.ai/")
		})

		it("should handle localhost URLs", () => {
			const result = toRequestyServiceUrl("http://localhost:8080/v1")
			expect(result).toBe("http://localhost:8080/v1")
		})

		it("should handle URLs with ports", () => {
			const result = toRequestyServiceUrl("https://custom.requesty.ai:3000/v1")
			expect(result).toBe("https://custom.requesty.ai:3000/v1")
		})
	})

	describe("with different service types", () => {
		it("should return router URL for router service", () => {
			const result = toRequestyServiceUrl("https://router.requesty.ai/v1", "router")
			expect(result).toBe("https://router.requesty.ai/v1")
		})

		it("should replace router with app and remove v1 for app service", () => {
			const result = toRequestyServiceUrl("https://router.requesty.ai/v1", "app")
			expect(result).toBe("https://app.requesty.ai/")
		})

		it("should replace router with api and remove v1 for api service", () => {
			const result = toRequestyServiceUrl("https://router.requesty.ai/v1", "api")
			expect(result).toBe("https://api.requesty.ai/")
		})

		it.each([
			["https://router.custom.example/v1", "app", "https://router.custom.example/"],
			["https://router.router-custom.example/v1", "api", "https://router.router-custom.example/"],
			["https://router.requesty.ai:8443/v1", "api", "https://router.requesty.ai:8443/"],
			["http://router.requesty.ai/v1", "app", "http://router.requesty.ai/"],
		] as const)("preserves the custom origin of %s for the %s service", (baseUrl, service, expected) => {
			expect(toRequestyServiceUrl(baseUrl, service)).toBe(expected)
		})
	})

	describe("error handling", () => {
		it("should fall back to default URL for invalid baseUrl", () => {
			const result = toRequestyServiceUrl("not-a-valid-url")
			expect(result).toBe("https://router.requesty.ai/v1")
			expect(console.warn).toHaveBeenCalledWith("Invalid base URL provided, falling back to default")
		})

		it("should fall back to default URL for malformed URL", () => {
			const result = toRequestyServiceUrl("ht!tp://[invalid")
			expect(result).toBe("https://router.requesty.ai/v1")
			expect(console.warn).toHaveBeenCalled()
		})

		// Regression: the warning logged the raw URL or a regex-redacted copy. A malformed
		// deep-link baseUrl leaked its credential text to the log before the consent dialog.
		it.each([
			"https://user:secret@host:invalid/v1",
			"https://user:sec/ret@host:invalid/v1",
			"https:/user:secret@host:invalid/v1",
			"https:secret@h:bad",
		])("should not log credential text from the invalid URL %s", (baseUrl) => {
			expect(toRequestyServiceUrl(baseUrl)).toBe("https://router.requesty.ai/v1")
			expect(console.warn).toHaveBeenCalledTimes(1)
			expect(String(vi.mocked(console.warn).mock.calls[0])).not.toMatch(/user|secret|sec\/ret/)
		})

		it("should fall back to default app URL for invalid baseUrl with app service", () => {
			const result = toRequestyServiceUrl("invalid-url", "app")
			expect(result).toBe("https://app.requesty.ai/")
			expect(console.warn).toHaveBeenCalled()
		})

		it("should handle null baseUrl gracefully", () => {
			const result = toRequestyServiceUrl(null)
			expect(result).toBe("https://router.requesty.ai/v1")
		})

		it("should handle non-string baseUrl gracefully", () => {
			// Exercise the runtime fallback for a persisted value with an invalid type.
			const invalidBaseUrl = 123 as unknown as string
			const result = toRequestyServiceUrl(invalidBaseUrl)
			expect(result).toBe("https://router.requesty.ai/v1")
		})
	})

	describe("edge cases", () => {
		it("should handle protocol-relative URLs by falling back to default", () => {
			const result = toRequestyServiceUrl("//custom.requesty.ai/v1")
			// Protocol-relative URLs are not valid for URL constructor, will fall back
			expect(result).toBe("https://router.requesty.ai/v1")
			expect(console.warn).toHaveBeenCalled()
		})

		it("should preserve query parameters", () => {
			const result = toRequestyServiceUrl("https://custom.requesty.ai/v1?key=value")
			expect(result).toBe("https://custom.requesty.ai/v1?key=value")
		})

		it("should preserve URL fragments", () => {
			const result = toRequestyServiceUrl("https://custom.requesty.ai/v1#section")
			expect(result).toBe("https://custom.requesty.ai/v1#section")
		})

		it("should handle URLs with authentication", () => {
			const result = toRequestyServiceUrl("https://user:pass@custom.requesty.ai/v1")
			expect(result).toBe("https://user:pass@custom.requesty.ai/v1")
		})
	})
})
