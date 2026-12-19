export function getImageMimeType(dataUrl) {
    return /^data:([^;]+);base64,/.exec(dataUrl)?.[1];
}
/**
 * All providers consume the shared Anthropic image-block contract. Since model
 * capabilities expose only supportsImages, conservatively use its four MIME
 * types rather than assuming provider-specific support for other encodings.
 */
export function isSupportedImageMimeType(mimeType) {
    return (mimeType === "image/jpeg" || mimeType === "image/png" || mimeType === "image/gif" || mimeType === "image/webp");
}
//# sourceMappingURL=imageMime.js.map