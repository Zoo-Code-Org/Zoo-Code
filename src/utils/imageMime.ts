import type { Anthropic } from "@anthropic-ai/sdk"

export function getImageMimeType(dataUrl: string): string | undefined {
	return /^data:([^;]+);base64,/.exec(dataUrl)?.[1]
}

/**
 * All providers consume the shared Anthropic image-block contract. Since model
 * capabilities expose only supportsImages, conservatively use its four MIME
 * types rather than assuming provider-specific support for other encodings.
 */
export function isSupportedImageMimeType(
	mimeType: string | undefined,
): mimeType is Anthropic.Base64ImageSource["media_type"] {
	return (
		mimeType === "image/jpeg" || mimeType === "image/png" || mimeType === "image/gif" || mimeType === "image/webp"
	)
}

const BASE64_IMAGE_PAYLOAD = /^([A-Za-z0-9+/]+)(={0,2})$/

/**
 * A base64 payload a provider can decode: standard alphabet only, at most two
 * trailing pad characters, and a length base64 can actually represent.
 */
export function isWellFormedImageBase64(data: string): boolean {
	const match = BASE64_IMAGE_PAYLOAD.exec(data)
	if (!match) return false
	if (data.length % 4 === 1) return false
	const [, payload, padding] = match
	return padding.length === 0 || (payload.length + padding.length) % 4 === 0
}

/**
 * User-visible notice for an image block that did not cross the provider
 * boundary. It names the media type only; it never carries payload bytes or
 * a remote URL. A safe media type can only be omitted for a bad payload.
 */
export function omittedImageNote(mimeType: string | undefined): string {
	const named = mimeType ?? "unknown"
	if (!isSupportedImageMimeType(named)) {
		return `[Image omitted: ${named} is outside the provider-safe image set (jpeg, png, gif, webp).]`
	}
	return `[Image omitted: ${named} block had a malformed base64 payload.]`
}
