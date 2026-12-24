import * as path from "path"
import { realpath } from "fs/promises"

import { mentionRegexGlobal, unescapeSpaces } from "../../shared/context-mentions"
import { getImageMimeType, isSupportedImageMimeType } from "../../utils/imageMime"
import {
	isSupportedImageFormat,
	readImageAsDataUrlWithBuffer,
	validateImageForProcessing,
	ImageMemoryTracker,
	DEFAULT_MAX_IMAGE_FILE_SIZE_MB,
	DEFAULT_MAX_TOTAL_IMAGE_SIZE_MB,
} from "../tools/helpers/imageHelpers"

import { isWithinImageRoot, openImageFile, type OpenImageFile } from "../tools/helpers/openImageFile"

const MAX_IMAGES_PER_MESSAGE = 20

export interface ResolveImageMentionsOptions {
	text: string
	images?: string[]
	cwd: string
	rooIgnoreController?: { validateAccess: (filePath: string) => boolean }
	/** Whether the current model supports images. Defaults to true. */
	supportsImages?: boolean
	/** Maximum size per image file in MB. Defaults to 5MB. */
	maxImageFileSize?: number
	/** Maximum total size of all images in MB. Defaults to 20MB. */
	maxTotalImageSize?: number
}

export interface ResolveImageMentionsResult {
	text: string
	images: string[]
}

function isPathWithinCwd(absPath: string, cwd: string): boolean {
	const rel = path.relative(cwd, absPath)
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}

function dedupePreserveOrder(values: string[]): string[] {
	const seen = new Set<string>()
	const result: string[] = []
	for (const v of values) {
		if (seen.has(v)) continue
		seen.add(v)
		result.push(v)
	}
	return result
}

/**
 * Resolves local image file mentions like `@/path/to/image.png` found in `text` into `data:image/...;base64,...`
 * and appends them to the outgoing `images` array.
 *
 * Recognizes the same image extensions as the read_file tool, but only appends images
 * supported by the shared image-block contract (JPEG, PNG, GIF, and WebP).
 * Other image MIME types are skipped without changing the original text.
 *
 * Like the read_file tool:
 * - Respects per-file size limits (default 5MB)
 * - Respects total memory limits (default 20MB)
 * - Skips images if model doesn't support them
 * - Respects `.rooignore` via `rooIgnoreController.validateAccess` when provided
 */
export async function resolveImageMentions({
	text,
	images,
	cwd,
	rooIgnoreController,
	supportsImages = true,
	maxImageFileSize = DEFAULT_MAX_IMAGE_FILE_SIZE_MB,
	maxTotalImageSize = DEFAULT_MAX_TOTAL_IMAGE_SIZE_MB,
}: ResolveImageMentionsOptions): Promise<ResolveImageMentionsResult> {
	const existingImages = Array.isArray(images) ? dedupePreserveOrder(images) : []
	if (existingImages.length >= MAX_IMAGES_PER_MESSAGE) {
		return { text, images: existingImages.slice(0, MAX_IMAGES_PER_MESSAGE) }
	}

	// If model doesn't support images, skip image processing entirely
	if (!supportsImages) {
		return { text, images: existingImages }
	}

	const mentions = Array.from(text.matchAll(mentionRegexGlobal))
		.map((m) => m[1])
		.filter(Boolean)
	if (mentions.length === 0) {
		return { text, images: existingImages }
	}

	const imageMentions = mentions.filter((mention) => {
		if (!mention.startsWith("/")) return false
		const relPath = unescapeSpaces(mention.slice(1))
		const ext = path.extname(relPath).toLowerCase()
		return isSupportedImageFormat(ext)
	})

	if (imageMentions.length === 0) {
		return { text, images: existingImages }
	}

	const root = await realpath(cwd).catch(() => undefined)
	if (!root) return { text, images: existingImages }

	const imageMemoryTracker = new ImageMemoryTracker()
	const newImages: string[] = []
	const seenPaths = new Set<string>()

	for (const mention of imageMentions) {
		if (existingImages.length + newImages.length >= MAX_IMAGES_PER_MESSAGE) {
			break
		}

		const relPath = unescapeSpaces(mention.slice(1))
		const absPath = path.resolve(cwd, relPath)
		// A repeated path is read once. Check it before the validation and the read.
		if (seenPaths.has(absPath)) {
			continue
		}
		seenPaths.add(absPath)
		if (!isPathWithinCwd(absPath, cwd)) {
			continue
		}

		if (rooIgnoreController && !rooIgnoreController.validateAccess(relPath)) {
			continue
		}

		let image: OpenImageFile | undefined
		try {
			image = await openImageFile(absPath)
			if (!isWithinImageRoot(root, image.path) || rooIgnoreController?.validateAccess(image.path) === false) {
				continue
			}

			const validationResult = await validateImageForProcessing(
				image.stats.size,
				supportsImages,
				maxImageFileSize,
				maxTotalImageSize,
				imageMemoryTracker.getTotalMemoryUsed(),
			)

			if (!validationResult.isValid) {
				// Skip this image due to size/memory limits, but continue processing others
				continue
			}

			const remainingBytes = Math.floor(
				Math.min(maxImageFileSize, maxTotalImageSize - imageMemoryTracker.getTotalMemoryUsed()) * 1024 * 1024,
			)
			const { dataUrl, buffer } = await readImageAsDataUrlWithBuffer(absPath, image.handle, remainingBytes)
			if (!isSupportedImageMimeType(getImageMimeType(dataUrl))) {
				// Fail-soft: skip formats unsupported by the shared image-block contract.
				continue
			}
			// An image that is already attached takes no slot, so a kept mention cannot crowd out a new one.
			if (existingImages.includes(dataUrl) || newImages.includes(dataUrl)) {
				continue
			}
			newImages.push(dataUrl)

			// Track memory usage
			imageMemoryTracker.addMemoryUsage(buffer.length / (1024 * 1024))
		} catch {
			// Fail-soft: skip unreadable/missing files.
			continue
		} finally {
			await image?.handle.close()
		}
	}

	const merged = dedupePreserveOrder([...existingImages, ...newImages]).slice(0, MAX_IMAGES_PER_MESSAGE)
	return { text, images: merged }
}
