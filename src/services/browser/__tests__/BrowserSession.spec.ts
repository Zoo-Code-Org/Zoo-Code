import { describe, it, expect, vi, beforeEach } from "vitest"
import type { LookupAddress } from "node:dns"
import dns from "node:dns/promises"

import {
	BrowserSession,
	parseViewportSize,
	sanitizeBrowserLogUrl,
	validateNavigationUrl,
	validatePressKey,
} from "../BrowserSession"

describe("BrowserSession helpers", () => {
	beforeEach(() => {
		vi.restoreAllMocks()
	})

	describe("parseViewportSize", () => {
		it("parses valid viewport strings and clamps dimensions", () => {
			expect(parseViewportSize("1440x900")).toEqual({ width: 1440, height: 900 })
			expect(parseViewportSize("100x100")).toEqual({ width: 320, height: 240 })
			expect(parseViewportSize("9999x9999")).toEqual({ width: 2560, height: 1600 })
			expect(parseViewportSize("invalid")).toEqual({ width: 1280, height: 800 })
		})
	})

	describe("validateNavigationUrl", () => {
		it("allows http/https localhost and public URLs", async () => {
			vi.spyOn(dns, "lookup").mockResolvedValue([
				{ address: "93.184.216.34", family: 4 },
			] as unknown as LookupAddress)

			await expect(validateNavigationUrl("http://localhost:3000/app")).resolves.toBeInstanceOf(URL)
			await expect(validateNavigationUrl("http://127.0.0.1:8080/health")).resolves.toBeInstanceOf(URL)
			await expect(validateNavigationUrl("https://example.com/docs?q=1")).resolves.toBeInstanceOf(URL)
		})

		it("blocks cloud metadata hosts, link-local IPs, 0.0.0.0, and non-http protocols", async () => {
			await expect(validateNavigationUrl("http://169.254.169.254/latest/meta-data")).rejects.toThrow(/blocked/i)
			await expect(validateNavigationUrl("http://[::ffff:169.254.169.254]/")).rejects.toThrow(/blocked/i)
			await expect(validateNavigationUrl("http://0.0.0.0:8000/")).rejects.toThrow(/blocked/i)
			await expect(validateNavigationUrl("http://metadata.google.internal/")).rejects.toThrow(/blocked/i)
			await expect(validateNavigationUrl("file:///etc/passwd")).rejects.toThrow(/protocol/i)
		})

		it("blocks hostnames resolving via DNS to link-local metadata IP", async () => {
			vi.spyOn(dns, "lookup").mockResolvedValue([
				{ address: "169.254.169.254", family: 4 },
			] as unknown as LookupAddress)

			await expect(validateNavigationUrl("https://rebind.example.com/")).rejects.toThrow(/blocked/i)
		})
	})

	describe("validatePressKey", () => {
		it("accepts named keys, single characters, and modifier combinations", () => {
			expect(validatePressKey("Enter")).toBe("Enter")
			expect(validatePressKey("Control + a")).toBe("Control+a")
			expect(validatePressKey("Escape")).toBe("Escape")
		})

		it("rejects unknown key names and invalid modifiers", () => {
			expect(() => validatePressKey("")).toThrow(/Missing key name/i)
			expect(() => validatePressKey("InvalidKeyName")).toThrow(/Unsupported key/i)
			expect(() => validatePressKey("Super+a")).toThrow(/Unsupported modifier/i)
		})
	})

	describe("viewport bounds check", () => {
		it("throws when click coordinates fall outside viewport", async () => {
			const session = new BrowserSession() as unknown as {
				page: { isClosed: () => boolean }
				viewport: { width: number; height: number }
				click: (coord: string) => Promise<unknown>
			}
			session.page = { isClosed: () => false }
			session.viewport = { width: 1280, height: 800 }

			await expect(session.click("1500,200")).rejects.toThrow(/outside the current viewport/i)
			await expect(session.click("-5,10")).rejects.toThrow(/outside the current viewport/i)
		})
	})

	describe("sanitizeBrowserLogUrl", () => {
		it("redacts query values, credentials, and fragments from logged URLs", () => {
			expect(sanitizeBrowserLogUrl("https://user:secret@api.example.com/v1/items?token=abc&page=2#sec")).toBe(
				"https://api.example.com/v1/items?token=***&page=***",
			)
		})
	})
})
