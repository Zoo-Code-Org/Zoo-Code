import * as path from "path"
import * as fs from "fs/promises"
import { tmpdir } from "os"

import { resolveImageMentions } from "../resolveImageMentions"
import { formatResponse } from "../../prompts/responses"
import { RooIgnoreController } from "../../ignore/RooIgnoreController"

vi.mock("../../tools/helpers/imageHelpers", () => ({
	isSupportedImageFormat: vi.fn((ext: string) =>
		[".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".tiff", ".tif", ".avif"].includes(
			ext.toLowerCase(),
		),
	),
	readImageAsDataUrlWithBuffer: vi.fn(),
	validateImageForProcessing: vi.fn(),
	ImageMemoryTracker: vi.fn().mockImplementation(function () {
		let totalMemoryUsed = 0
		return {
			getTotalMemoryUsed: vi.fn(() => totalMemoryUsed),
			addMemoryUsage: vi.fn((sizeInMB: number) => {
				totalMemoryUsed += sizeInMB
			}),
		}
	}),
	DEFAULT_MAX_IMAGE_FILE_SIZE_MB: 5,
	DEFAULT_MAX_TOTAL_IMAGE_SIZE_MB: 20,
}))

import { validateImageForProcessing, readImageAsDataUrlWithBuffer } from "../../tools/helpers/imageHelpers"

const mockReadImageAsDataUrl = vi.mocked(readImageAsDataUrlWithBuffer)
const mockValidateImage = vi.mocked(validateImageForProcessing)

describe("resolveImageMentions", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockReadImageAsDataUrl.mockReset()
		mockValidateImage.mockReset()
		// Default: validation passes
		mockValidateImage.mockResolvedValue({ isValid: true, sizeInMB: 0.1 })
	})

	it.each([
		["png", "image/png"],
		["PNG", "image/png"],
		["jpg", "image/jpeg"],
		["jpeg", "image/jpeg"],
		["gif", "image/gif"],
		["webp", "image/webp"],
	])("should append a supported %s image mention", async (extension, mimeType) => {
		const buffer = Buffer.from("image-bytes")
		const dataUrl = `data:${mimeType};base64,${buffer.toString("base64")}`
		mockReadImageAsDataUrl.mockResolvedValue({ dataUrl, buffer })
		const text = `Please look at @/assets/cat.${extension}`

		const result = await resolveImageMentions({
			text,
			images: [],
			cwd: "/workspace",
		})

		expect(mockValidateImage).toHaveBeenCalled()
		expect(mockReadImageAsDataUrl).toHaveBeenCalledWith(path.resolve("/workspace", `assets/cat.${extension}`))
		expect(result.text).toBe(text)
		expect(result.images).toEqual([dataUrl])
		expect(formatResponse.imageBlocks(result.images)).toEqual([
			{
				type: "image",
				source: { type: "base64", media_type: mimeType, data: buffer.toString("base64") },
			},
		])
	})

	it.each([
		["svg", "image/svg+xml"],
		["bmp", "image/bmp"],
		["ico", "image/x-icon"],
		["tiff", "image/tiff"],
		["tif", "image/tiff"],
		["avif", "image/avif"],
	])("should skip %s mentions with unsupported MIME types", async (extension, mimeType) => {
		const buffer = Buffer.from("unsupported-image-bytes")
		const dataUrl = `data:${mimeType};base64,${buffer.toString("base64")}`
		mockReadImageAsDataUrl.mockResolvedValue({ dataUrl, buffer })
		const text = `See @/image.${extension}`

		const result = await resolveImageMentions({
			text,
			images: [],
			cwd: "/workspace",
		})

		expect(result.text).toBe(text)
		expect(result.images).toEqual([])
		expect(formatResponse.imageBlocks(result.images)).toEqual([])
	})

	it.each(["not-a-data-url", "data:;base64,aW1hZ2U="])(
		"should skip image data URLs without a recognized MIME type: %s",
		async (dataUrl) => {
			mockReadImageAsDataUrl.mockResolvedValue({ dataUrl, buffer: Buffer.from("image-bytes") })

			const result = await resolveImageMentions({
				text: "See @/image.png",
				images: [],
				cwd: "/workspace",
			})

			expect(result.images).toEqual([])
		},
	)

	it("should preserve existing images and supported mentions when unsupported mentions are mixed in", async () => {
		const buffer = Buffer.from("image-bytes")
		const base64 = buffer.toString("base64")
		const existingImage = `data:image/png;base64,${base64}`
		const supportedImage = `data:image/webp;base64,${base64}`
		mockReadImageAsDataUrl
			.mockResolvedValueOnce({ dataUrl: `data:image/svg+xml;base64,${base64}`, buffer })
			.mockResolvedValueOnce({ dataUrl: supportedImage, buffer })
			.mockResolvedValueOnce({ dataUrl: `data:image/bmp;base64,${base64}`, buffer })
		const text = "Compare @/icon.svg, @/photo.webp and @/bitmap.bmp"

		const result = await resolveImageMentions({
			text,
			images: [existingImage],
			cwd: "/workspace",
		})

		expect(mockReadImageAsDataUrl).toHaveBeenCalledTimes(3)
		expect(result.text).toBe(text)
		expect(result.images).toEqual([existingImage, supportedImage])
		expect(formatResponse.imageBlocks(result.images)).toHaveLength(2)
	})

	it("should not count unsupported image mentions toward the total memory limit", async () => {
		mockValidateImage.mockImplementation(
			async (_filePath, _supportsImages, _maxImageFileSize, maxTotalImageSize, currentTotalMemoryUsed) => ({
				isValid: currentTotalMemoryUsed + 10 <= maxTotalImageSize,
				sizeInMB: 10,
			}),
		)
		const buffer = Buffer.from("image-bytes")
		const base64 = buffer.toString("base64")
		const firstSupportedImage = `data:image/png;base64,${base64}`
		const secondSupportedImage = `data:image/jpeg;base64,${base64}`
		mockReadImageAsDataUrl
			.mockResolvedValueOnce({ dataUrl: `data:image/svg+xml;base64,${base64}`, buffer })
			.mockResolvedValueOnce({ dataUrl: firstSupportedImage, buffer })
			.mockResolvedValueOnce({ dataUrl: secondSupportedImage, buffer })

		const result = await resolveImageMentions({
			text: "See @/icon.svg, @/first.png and @/second.jpg",
			images: [],
			cwd: "/workspace",
			maxImageFileSize: 10,
			maxTotalImageSize: 20,
		})

		expect(result.images).toEqual([firstSupportedImage, secondSupportedImage])
		expect(mockValidateImage).toHaveBeenNthCalledWith(2, path.resolve("/workspace", "first.png"), true, 10, 20, 0)
		expect(mockValidateImage).toHaveBeenNthCalledWith(3, path.resolve("/workspace", "second.jpg"), true, 10, 20, 10)
	})

	it("should not count unsupported image mentions toward the image count limit", async () => {
		const existingImages = Array.from(
			{ length: 19 },
			(_, index) => `data:image/png;base64,${Buffer.from(`existing-${index}`).toString("base64")}`,
		)
		const buffer = Buffer.from("new-image-bytes")
		const base64 = buffer.toString("base64")
		const supportedImage = `data:image/png;base64,${base64}`
		mockReadImageAsDataUrl
			.mockResolvedValueOnce({ dataUrl: `data:image/svg+xml;base64,${base64}`, buffer })
			.mockResolvedValueOnce({ dataUrl: supportedImage, buffer })

		const result = await resolveImageMentions({
			text: "See @/icon.svg, @/last.png and @/over-limit.jpg",
			images: existingImages,
			cwd: "/workspace",
		})

		expect(result.images).toEqual([...existingImages, supportedImage])
		expect(mockReadImageAsDataUrl).toHaveBeenCalledTimes(2)
	})

	it("should ignore non-image mentions", async () => {
		const result = await resolveImageMentions({
			text: "See @/src/index.ts",
			images: [],
			cwd: "/workspace",
		})

		expect(mockReadImageAsDataUrl).not.toHaveBeenCalled()
		expect(result.images).toEqual([])
	})

	it("does not read image mentions without a workspace path", async () => {
		const text = "See @/photo.png"
		const images = ["data:image/png;base64,cGFzdGVk"]
		const result = await resolveImageMentions({ text, images, cwd: "" })

		expect(result).toEqual({ text, images })
		expect(mockValidateImage).not.toHaveBeenCalled()
		expect(mockReadImageAsDataUrl).not.toHaveBeenCalled()
	})

	it("should skip unreadable files (fail-soft)", async () => {
		mockReadImageAsDataUrl.mockRejectedValue(new Error("ENOENT"))

		const result = await resolveImageMentions({
			text: "See @/missing.webp",
			images: [],
			cwd: "/workspace",
		})

		expect(result.images).toEqual([])
	})

	it.each(["ignore rule", "unreadable policy"])("skips file access with an %s", async (policy) => {
		const cwd = await fs.mkdtemp(path.join(tmpdir(), "image-mentions-"))
		try {
			const ignorePath = path.join(cwd, ".rooignore")
			if (policy === "ignore rule") {
				await fs.writeFile(ignorePath, "*.jpg\n")
			} else {
				await fs.mkdir(ignorePath)
			}
			const images = ["data:image/png;base64,cGFzdGVk"]
			const result = await resolveImageMentions({ text: "See @/photo.jpg", images, cwd })

			expect(mockValidateImage).not.toHaveBeenCalled()
			expect(mockReadImageAsDataUrl).not.toHaveBeenCalled()
			expect(result.images).toEqual(images)
		} finally {
			await fs.rm(cwd, { recursive: true, force: true })
		}
	})

	it.each([
		{ diskRule: "other.png\n", adoptedAllow: false, shouldRead: false },
		{ diskRule: "photo.png\n", adoptedAllow: true, shouldRead: false },
		{ diskRule: "other.png\n", adoptedAllow: true, shouldRead: true },
	])("requires both disk and adopted policy to allow an image", async ({ diskRule, adoptedAllow, shouldRead }) => {
		const cwd = await fs.mkdtemp(path.join(tmpdir(), "image-adopted-policy-"))
		try {
			await fs.writeFile(path.join(cwd, ".rooignore"), diskRule)
			const dataUrl = "data:image/png;base64,cGhvdG8="
			mockReadImageAsDataUrl.mockResolvedValue({ dataUrl, buffer: Buffer.from("photo") })
			const adoptedPolicy = { validateAccess: vi.fn(() => adoptedAllow) }

			const result = await resolveImageMentions({ text: "See @/photo.png", cwd, adoptedPolicy })

			expect(result.images).toEqual(shouldRead ? [dataUrl] : [])
			expect(adoptedPolicy.validateAccess).toHaveBeenCalledWith("photo.png")
			expect(mockReadImageAsDataUrl).toHaveBeenCalledTimes(shouldRead ? 1 : 0)
		} finally {
			await fs.rm(cwd, { recursive: true, force: true })
		}
	})

	it.each(["policy load", "image validation", "image read"])(
		"does not attach an image denied during %s",
		async (wait) => {
			const cwd = await fs.mkdtemp(path.join(tmpdir(), "image-adopted-race-"))
			let release: (() => void) | undefined
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			let entered: (() => void) | undefined
			const started = new Promise<void>((resolve) => {
				entered = resolve
			})
			let allowed = true
			const adoptedPolicy = { validateAccess: vi.fn(() => allowed) }
			const dataUrl = "data:image/png;base64,cGhvdG8="
			const loadSnapshot = RooIgnoreController.loadSnapshot
			const policySpy =
				wait === "policy load"
					? vi.spyOn(RooIgnoreController, "loadSnapshot").mockImplementation(async (workspace) => {
							entered?.()
							await gate
							return loadSnapshot(workspace)
						})
					: undefined
			if (wait === "image read") {
				mockReadImageAsDataUrl.mockImplementation(async () => {
					entered?.()
					await gate
					return { dataUrl, buffer: Buffer.from("photo") }
				})
			}
			if (wait === "image validation") {
				mockValidateImage.mockImplementation(async () => {
					entered?.()
					await gate
					return { isValid: true, sizeInMB: 0.1 }
				})
			}
			try {
				const result = resolveImageMentions({ text: "See @/photo.png", cwd, adoptedPolicy })
				await started
				allowed = false
				release?.()
				expect((await result).images).toEqual([])
				expect(mockValidateImage).toHaveBeenCalledTimes(wait === "policy load" ? 0 : 1)
				expect(mockReadImageAsDataUrl).toHaveBeenCalledTimes(wait === "image read" ? 1 : 0)
			} finally {
				release?.()
				policySpy?.mockRestore()
				await fs.rm(cwd, { recursive: true, force: true })
			}
		},
	)

	it("continues to a later allowed image after the first image is denied during its read", async () => {
		const cwd = await fs.mkdtemp(path.join(tmpdir(), "image-adopted-next-"))
		let denyFirst = false
		const adoptedPolicy = {
			validateAccess: vi.fn((relativePath: string) => relativePath !== "first.png" || !denyFirst),
		}
		mockReadImageAsDataUrl.mockImplementation(async (filePath) => {
			if (path.basename(filePath) === "first.png") {
				denyFirst = true
			}
			return {
				dataUrl: `data:image/png;base64,${Buffer.from(path.basename(filePath)).toString("base64")}`,
				buffer: Buffer.from("photo"),
			}
		})
		try {
			const result = await resolveImageMentions({ text: "See @/first.png and @/second.png", cwd, adoptedPolicy })
			expect(result.images).toEqual([`data:image/png;base64,${Buffer.from("second.png").toString("base64")}`])
			expect(mockReadImageAsDataUrl).toHaveBeenCalledTimes(2)
		} finally {
			await fs.rm(cwd, { recursive: true, force: true })
		}
	})

	it.skipIf(process.platform === "win32").each([
		{ source: "dangling policy link", content: undefined, linkTarget: undefined, shouldRead: false },
		{
			source: "linked regular policy that allows the image",
			content: "private.jpg\n",
			linkTarget: undefined,
			shouldRead: true,
		},
		{
			source: "linked regular policy that denies the image",
			content: "photo.jpg\n",
			linkTarget: undefined,
			shouldRead: false,
		},
		{ source: "linked nonregular device", content: undefined, linkTarget: "/dev/null", shouldRead: false },
	])("handles a $source without changing other image policy", async ({ content, linkTarget, shouldRead }) => {
		const cwd = await fs.mkdtemp(path.join(tmpdir(), "image-policy-link-"))
		try {
			const target = linkTarget ?? path.join(cwd, "policy.txt")
			if (content !== undefined) {
				await fs.writeFile(target, content)
			}
			await fs.symlink(target, path.join(cwd, ".rooignore"))
			const dataUrl = "data:image/jpeg;base64,cGhvdG8="
			mockReadImageAsDataUrl.mockResolvedValue({ dataUrl, buffer: Buffer.from("photo") })

			const result = await resolveImageMentions({ text: "See @/photo.jpg", images: [], cwd })

			expect(mockValidateImage).toHaveBeenCalledTimes(shouldRead ? 1 : 0)
			expect(mockReadImageAsDataUrl).toHaveBeenCalledTimes(shouldRead ? 1 : 0)
			expect(result.images).toEqual(shouldRead ? [dataUrl] : [])
		} finally {
			await fs.rm(cwd, { recursive: true, force: true })
		}
	})

	it("loads policy again when it changes between image mentions", async () => {
		const cwd = await fs.mkdtemp(path.join(tmpdir(), "image-live-policy-"))
		try {
			mockValidateImage.mockImplementationOnce(async () => {
				await fs.writeFile(path.join(cwd, ".rooignore"), "second.jpg\n")
				return { isValid: true, sizeInMB: 0.1 }
			})
			const dataUrl = "data:image/jpeg;base64,Zmlyc3Q="
			mockReadImageAsDataUrl.mockResolvedValue({ dataUrl, buffer: Buffer.from("first") })

			const result = await resolveImageMentions({
				text: "See @/first.jpg and @/second.jpg",
				images: [],
				cwd,
			})

			expect(mockValidateImage).toHaveBeenCalledTimes(1)
			expect(mockReadImageAsDataUrl).toHaveBeenCalledTimes(1)
			expect(result.images).toEqual([dataUrl])
		} finally {
			await fs.rm(cwd, { recursive: true, force: true })
		}
	})

	it.skipIf(process.platform === "win32")("skips a later image when its policy becomes a broken link", async () => {
		const cwd = await fs.mkdtemp(path.join(tmpdir(), "image-broken-later-policy-"))
		try {
			mockValidateImage.mockImplementationOnce(async () => {
				await fs.symlink(path.join(cwd, "missing-rules"), path.join(cwd, ".rooignore"))
				return { isValid: true, sizeInMB: 0.1 }
			})
			mockReadImageAsDataUrl.mockResolvedValue({
				dataUrl: "data:image/jpeg;base64,Zmlyc3Q=",
				buffer: Buffer.from("first"),
			})

			const result = await resolveImageMentions({ text: "@/first.jpg @/second.jpg", cwd })

			expect(mockValidateImage).toHaveBeenCalledTimes(1)
			expect(mockReadImageAsDataUrl).toHaveBeenCalledTimes(1)
			expect(result.images).toHaveLength(1)
		} finally {
			await fs.rm(cwd, { recursive: true, force: true })
		}
	})

	it("should dedupe when mention repeats", async () => {
		const dataUrl = `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`
		mockReadImageAsDataUrl.mockResolvedValue({ dataUrl, buffer: Buffer.from("png-bytes") })

		const result = await resolveImageMentions({
			text: "@/a.png and again @/a.png",
			images: [],
			cwd: "/workspace",
		})

		expect(result.images).toHaveLength(1)
	})

	it("should not let a kept mention take the last slot from a new mention", async () => {
		const url = (name: string) => `data:image/png;base64,${Buffer.from(name).toString("base64")}`
		const existing = [url("a.png"), ...Array.from({ length: 18 }, (_, i) => url(`pasted-${i}`))]
		mockReadImageAsDataUrl.mockImplementation(async (file) => {
			const dataUrl = url(path.basename(file))
			return { dataUrl, buffer: Buffer.from(dataUrl) }
		})

		const result = await resolveImageMentions({
			text: "@/a.png and @/b.png",
			images: existing,
			cwd: "/workspace",
		})

		expect(result.images).toEqual([...existing, url("b.png")])
	})

	it("should validate and read a repeated mention path once", async () => {
		const dataUrl = `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`
		mockReadImageAsDataUrl.mockResolvedValue({ dataUrl, buffer: Buffer.from("png-bytes") })

		const result = await resolveImageMentions({
			text: Array.from({ length: 50 }, () => "@/a.png").join(" "),
			images: [],
			cwd: "/workspace",
		})

		expect(mockReadImageAsDataUrl).toHaveBeenCalledTimes(1)
		expect(mockValidateImage).toHaveBeenCalledTimes(1)
		expect(result.images).toEqual([dataUrl])
	})

	it("should skip images when supportsImages is false", async () => {
		const dataUrl = `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`
		mockReadImageAsDataUrl.mockResolvedValue({ dataUrl, buffer: Buffer.from("png-bytes") })

		const result = await resolveImageMentions({
			text: "See @/cat.png",
			images: [],
			cwd: "/workspace",
			supportsImages: false,
		})

		expect(mockReadImageAsDataUrl).not.toHaveBeenCalled()
		expect(result.images).toEqual([])
	})

	it("should skip images that exceed size limits", async () => {
		mockValidateImage.mockResolvedValue({
			isValid: false,
			reason: "size_limit",
			notice: "Image too large",
		})

		const result = await resolveImageMentions({
			text: "See @/huge.png",
			images: [],
			cwd: "/workspace",
		})

		expect(mockValidateImage).toHaveBeenCalled()
		expect(mockReadImageAsDataUrl).not.toHaveBeenCalled()
		expect(result.images).toEqual([])
	})

	it("should skip images that would exceed memory limit", async () => {
		mockValidateImage.mockResolvedValue({
			isValid: false,
			reason: "memory_limit",
			notice: "Would exceed memory limit",
		})

		const result = await resolveImageMentions({
			text: "See @/large.png",
			images: [],
			cwd: "/workspace",
		})

		expect(result.images).toEqual([])
	})

	it("should pass custom size limits to validation", async () => {
		const dataUrl = `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`
		mockReadImageAsDataUrl.mockResolvedValue({ dataUrl, buffer: Buffer.from("png-bytes") })

		await resolveImageMentions({
			text: "See @/cat.png",
			images: [],
			cwd: "/workspace",
			maxImageFileSize: 10,
			maxTotalImageSize: 50,
		})

		expect(mockValidateImage).toHaveBeenCalledWith(expect.any(String), true, 10, 50, 0)
	})
})
