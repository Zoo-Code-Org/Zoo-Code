import * as path from "path"
import { constants, type BigIntStats } from "fs"
import * as fs from "fs/promises"

import type { RooIgnoreController } from "../ignore/RooIgnoreController"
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

const MAX_IMAGES_PER_MESSAGE = 20

export interface ResolveImageMentionsOptions {
	text: string
	images?: string[]
	cwd: string
	rooIgnoreController?: Pick<RooIgnoreController, "validateAccess">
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
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function sameEntry(before: BigIntStats, after: BigIntStats, compareDevice = true): boolean {
	return (
		(!compareDevice || before.dev === after.dev) &&
		before.ino === after.ino &&
		before.ctimeNs === after.ctimeNs &&
		before.mtimeNs === after.mtimeNs
	)
}

/**
 * Open the canonical target and verify the file and its parent directories before reading any bytes.
 * Opening with O_NOFOLLOW protects the leaf where supported; directory checks also detect changes
 * to intermediate components, which O_NOFOLLOW alone does not cover.
 */
async function openWorkspaceImage(root: string, relativeTarget: string): Promise<fs.FileHandle | undefined> {
	const target = path.join(root, relativeTarget)
	const parts = relativeTarget.split(path.sep).slice(0, -1)
	const parents: { name: string; stats: BigIntStats }[] = []
	let parent = root
	for (const part of ["", ...parts]) {
		parent = path.join(parent, part)
		const stats = await fs.lstat(parent, { bigint: true })
		if (!stats.isDirectory()) return
		parents.push({ name: parent, stats })
	}

	const expected = await fs.lstat(target, { bigint: true })
	if (!expected.isFile()) return

	const file = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
	let verified = false
	try {
		const opened = await file.stat({ bigint: true })
		// Some supported Windows hosts report different path and handle device IDs.
		// Keep the device check for two path stats, including every parent recheck.
		const comparePathHandleDevice = process.platform !== "win32"
		if (!opened.isFile() || !sameEntry(expected, opened, comparePathHandleDevice)) return
		if (!sameEntry(opened, await fs.lstat(target, { bigint: true }), comparePathHandleDevice)) return
		for (const { name, stats } of parents.reverse()) {
			if (!sameEntry(stats, await fs.lstat(name, { bigint: true }))) return
		}
		verified = true
		return file
	} finally {
		if (!verified) await file.close()
	}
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

	const imageMemoryTracker = new ImageMemoryTracker()
	const newImages: string[] = []
	const seenPaths = new Set<string>()

	let canonicalCwd: string | undefined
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

		try {
			canonicalCwd ??= await fs.realpath(cwd)
			const target = await fs.realpath(absPath)
			if (!isPathWithinCwd(target, canonicalCwd)) continue

			const relativeTarget = path.relative(canonicalCwd, target)
			if (
				rooIgnoreController &&
				!rooIgnoreController.validateAccess(relativeTarget, { canonicalWorkspaceRelative: true })
			) {
				continue
			}

			const file = await openWorkspaceImage(canonicalCwd, relativeTarget)
			if (!file) continue
			try {
				const validationResult = await validateImageForProcessing(
					file,
					supportsImages,
					maxImageFileSize,
					maxTotalImageSize,
					imageMemoryTracker.getTotalMemoryUsed(),
				)
				if (!validationResult.isValid) continue

				// Preserve MIME selection from the mention, even if an in-workspace link has a different extension.
				const { dataUrl } = await readImageAsDataUrlWithBuffer(absPath, file)
				if (!isSupportedImageMimeType(getImageMimeType(dataUrl))) continue

				// An image that is already attached takes no slot, so a kept mention cannot crowd out a new one.
				if (existingImages.includes(dataUrl) || newImages.includes(dataUrl)) continue
				newImages.push(dataUrl)

				if (validationResult.sizeInMB) {
					imageMemoryTracker.addMemoryUsage(validationResult.sizeInMB)
				}
			} finally {
				await file.close()
			}
		} catch {
			// Fail-soft: skip unreadable/missing files.
			continue
		}
	}

	const merged = dedupePreserveOrder([...existingImages, ...newImages]).slice(0, MAX_IMAGES_PER_MESSAGE)
	return { text, images: merged }
}
