import { getImageMimeType, isSupportedImageMimeType, isWellFormedImageBase64, omittedImageNote } from "../imageMime"

describe("isSupportedImageMimeType", () => {
	it.each(["image/jpeg", "image/png", "image/gif", "image/webp"])(
		"accepts the provider-safe type %s",
		(mediaType) => {
			expect(isSupportedImageMimeType(mediaType)).toBe(true)
		},
	)

	it.each(["image/x-icon", "image/svg+xml", "image/bmp", "image/tiff", "image/avif", "image/heic", undefined])(
		"rejects %s",
		(mediaType) => {
			expect(isSupportedImageMimeType(mediaType)).toBe(false)
		},
	)
})

describe("isWellFormedImageBase64", () => {
	it.each(["Zm9vYg==", "abc123", "Zm9v"])("accepts a standard-alphabet payload: %s", (data) => {
		expect(isWellFormedImageBase64(data)).toBe(true)
	})

	it.each(["", "  ", "not an image!", "abc\ndef", "###", "a", "abcde", "Zm9vYg="])(
		"rejects a malformed payload: %s",
		(data) => {
			expect(isWellFormedImageBase64(data)).toBe(false)
		},
	)
})

describe("omittedImageNote", () => {
	it("names the media type for a provider-unsafe image", () => {
		const note = omittedImageNote("image/x-icon")
		expect(note).toContain("image/x-icon")
		expect(note).toContain("provider-safe")
	})

	it("names the malformed payload for a safe media type", () => {
		const note = omittedImageNote("image/png")
		expect(note).toContain("image/png")
		expect(note).toContain("malformed")
	})

	it("carries no base64 bytes and no remote URL", () => {
		const note = omittedImageNote("image/x-icon")
		expect(note).not.toMatch(/base64,[A-Za-z0-9+/=]+/)
		expect(note).not.toContain("http")
	})

	it("falls back to unknown for a missing media type", () => {
		expect(omittedImageNote(undefined)).toContain("unknown")
	})

	it("is deterministic", () => {
		expect(omittedImageNote("image/bmp")).toBe(omittedImageNote("image/bmp"))
	})
})

describe("getImageMimeType", () => {
	it("reads the media type from a data URL", () => {
		expect(getImageMimeType("data:image/png;base64,abc")).toBe("image/png")
	})

	it("returns undefined for a non-data-URL string", () => {
		expect(getImageMimeType("https://example.com/img.png")).toBeUndefined()
	})
})
