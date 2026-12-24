import { describe, it, expect, vi, beforeEach } from "vitest"
import { generateImageTool, isSameImageVersion } from "../GenerateImageTool"
import { ToolUse } from "../../../shared/tools"
import { Task } from "../../task/Task"
import * as fs from "fs/promises"
import type { BigIntStats } from "fs"
import type { FileHandle } from "fs/promises"
import path from "path"
import os from "os"
import * as pathUtils from "../../../utils/pathUtils"
import * as fileUtils from "../../../utils/fs"
import { formatResponse } from "../../prompts/responses"
import { t } from "../../../i18n"
import { EXPERIMENT_IDS } from "../../../shared/experiments"
import { OpenRouterHandler } from "../../../api/providers/openrouter"

// Mock dependencies
vi.mock("fs/promises", () => {
	const mocks = {
		mkdir: vi.fn(),
		readFile: vi.fn(),
		realpath: vi.fn(),
		writeFile: vi.fn(),
		stat: vi.fn(),
		open: vi.fn(),
	}
	return { ...mocks, default: mocks }
})
vi.mock("../../../utils/pathUtils")
vi.mock("../../../utils/fs")
vi.mock("../../../utils/safeWriteJson")
vi.mock("../../../api/providers/openrouter")

// These are the file identity and revision fields used by GenerateImageTool.
const inputImageStats = {
	isFile: () => true,
	dev: 1n,
	ino: 42n,
	size: 15n,
	mtimeNs: 1n,
	ctimeNs: 1n,
} as BigIntStats

function makeInputImageHandle() {
	return {
		stat: vi.fn().mockResolvedValue(inputImageStats),
		readFile: vi.fn().mockResolvedValue(Buffer.from("fake-image-data")),
		close: vi.fn().mockResolvedValue(undefined),
	}
}

it("allows a Windows path and handle device mismatch for the same image", () => {
	expect(isSameImageVersion(inputImageStats, { ...inputImageStats, dev: 9n }, "win32")).toBe(true)
	expect(isSameImageVersion({ ...inputImageStats, ino: 0n }, { ...inputImageStats, dev: 9n, ino: 0n }, "win32")).toBe(
		false,
	)
	expect(isSameImageVersion(inputImageStats, { ...inputImageStats, dev: 9n }, "linux")).toBe(false)
})

it.each([
	["inode", { ino: 43n }],
	["size", { size: 16n }],
	["modified time", { mtimeNs: 2n }],
	["change time", { ctimeNs: 2n }],
])("rejects an image with a changed %s", (_field, changes) => {
	expect(isSameImageVersion(inputImageStats, { ...inputImageStats, ...changes })).toBe(false)
})

describe("generateImageTool", () => {
	let mockCline: any
	let mockAskApproval: any
	let mockHandleError: any
	let mockPushToolResult: any
	let inputImageHandle: ReturnType<typeof makeInputImageHandle>

	beforeEach(() => {
		vi.clearAllMocks()

		// Setup mock Cline instance
		mockCline = {
			cwd: "/test/workspace",
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			recordToolUsage: vi.fn(),
			sayAndCreateMissingParamError: vi.fn().mockResolvedValue("Missing parameter error"),
			say: vi.fn(),
			rooIgnoreController: {
				validateAccess: vi.fn().mockReturnValue(true),
			},
			rooProtectedController: {
				isWriteProtected: vi.fn().mockReturnValue(false),
			},
			providerRef: {
				deref: vi.fn().mockReturnValue({
					getState: vi.fn().mockResolvedValue({
						experiments: {
							[EXPERIMENT_IDS.IMAGE_GENERATION]: true,
						},
						openRouterImageApiKey: "test-api-key",
						openRouterImageGenerationSelectedModel: "google/gemini-2.5-flash-image",
					}),
				}),
			},
			fileContextTracker: {
				trackFileContext: vi.fn(),
			},
			didEditFile: false,
			abort: false,
			abandoned: false,
			cancellationGeneration: 0,
		}

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockHandleError = vi.fn()
		mockPushToolResult = vi.fn()

		// Mock file system operations
		vi.mocked(fileUtils.fileExistsAtPath).mockResolvedValue(true)
		vi.mocked(fs.readFile).mockResolvedValue(Buffer.from("fake-image-data"))
		vi.mocked(fs.stat).mockResolvedValue(inputImageStats)
		inputImageHandle = makeInputImageHandle()
		// The tool uses stat, readFile, and close on this structural handle.
		vi.mocked(fs.open).mockResolvedValue(inputImageHandle as unknown as FileHandle)
		vi.mocked(fs.mkdir).mockResolvedValue(undefined)
		vi.mocked(fs.writeFile).mockResolvedValue(undefined)
		vi.mocked(pathUtils.isPathOutsideWorkspace).mockReturnValue(false)
	})

	describe("partial block handling", () => {
		it("should return early when block is partial", async () => {
			const partialBlock: ToolUse = {
				type: "tool_use",
				name: "generate_image",
				params: {
					prompt: "Generate a test image",
					path: "test-image.png",
				},
				nativeArgs: {
					prompt: "Generate a test image",
					path: "test-image.png",
				},
				partial: true,
			}

			await generateImageTool.handle(mockCline as Task, partialBlock as ToolUse<"generate_image">, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			// Should not process anything when partial
			expect(mockAskApproval).not.toHaveBeenCalled()
			expect(mockPushToolResult).not.toHaveBeenCalled()
			expect(mockCline.say).not.toHaveBeenCalled()
		})

		it("should return early when block is partial even with image parameter", async () => {
			const partialBlock: ToolUse = {
				type: "tool_use",
				name: "generate_image",
				params: {
					prompt: "Upscale this image",
					path: "upscaled-image.png",
					image: "source-image.png",
				},
				nativeArgs: {
					prompt: "Upscale this image",
					path: "upscaled-image.png",
					image: "source-image.png",
				},
				partial: true,
			}

			await generateImageTool.handle(mockCline as Task, partialBlock as ToolUse<"generate_image">, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			// Should not process anything when partial
			expect(mockAskApproval).not.toHaveBeenCalled()
			expect(mockPushToolResult).not.toHaveBeenCalled()
			expect(mockCline.say).not.toHaveBeenCalled()
			expect(fs.readFile).not.toHaveBeenCalled()
		})

		it("should process when block is not partial", async () => {
			const completeBlock: ToolUse = {
				type: "tool_use",
				name: "generate_image",
				params: {
					prompt: "Generate a test image",
					path: "test-image.png",
				},
				nativeArgs: {
					prompt: "Generate a test image",
					path: "test-image.png",
				},
				partial: false,
			}

			// Mock the OpenRouterHandler generateImage method
			const mockGenerateImage = vi.fn().mockResolvedValue({
				success: true,
				imageData: "data:image/png;base64,fakebase64data",
			})

			vi.mocked(OpenRouterHandler).mockImplementation(function () {
				return {
					generateImage: mockGenerateImage,
				} as any
			})

			await generateImageTool.handle(mockCline as Task, completeBlock as ToolUse<"generate_image">, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			// Should process the complete block
			expect(mockAskApproval).toHaveBeenCalled()
			expect(mockGenerateImage).toHaveBeenCalled()
			expect(mockPushToolResult).toHaveBeenCalled()
			// Usage is recorded once at the central presentAssistantMessage
			// attribution point, not locally by the handler.
			expect(mockCline.recordToolUsage).not.toHaveBeenCalled()
		})

		it("should add cache-busting parameter to image URI", async () => {
			const completeBlock: ToolUse = {
				type: "tool_use",
				name: "generate_image",
				params: {
					prompt: "Generate a test image",
					path: "test-image.png",
				},
				nativeArgs: {
					prompt: "Generate a test image",
					path: "test-image.png",
				},
				partial: false,
			}

			// Mock convertToWebviewUri to return a test URI
			const mockWebviewUri = "https://file+.vscode-resource.vscode-cdn.net/test/workspace/test-image.png"
			mockCline.providerRef.deref().convertToWebviewUri = vi.fn().mockReturnValue(mockWebviewUri)

			// Mock the OpenRouterHandler generateImage method
			const mockGenerateImage = vi.fn().mockResolvedValue({
				success: true,
				imageData: "data:image/png;base64,fakebase64data",
			})

			vi.mocked(OpenRouterHandler).mockImplementation(function () {
				return {
					generateImage: mockGenerateImage,
				} as any
			})

			await generateImageTool.handle(mockCline as Task, completeBlock as ToolUse<"generate_image">, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			// Check that cline.say was called with image data containing cache-busting parameter
			expect(mockCline.say).toHaveBeenCalledWith("image", expect.stringMatching(/"imageUri":"[^"]+\?t=\d+"/))

			// Verify the imageUri contains the cache-busting parameter
			const sayCall = mockCline.say.mock.calls.find((call: any[]) => call[0] === "image")
			if (sayCall) {
				const imageData = JSON.parse(sayCall[1])
				expect(imageData.imageUri).toMatch(/\?t=\d+$/)
				// Handle both Unix and Windows path separators
				const expectedPath =
					process.platform === "win32"
						? "\\test\\workspace\\test-image.png"
						: "/test/workspace/test-image.png"
				expect(imageData.imagePath).toBe(expectedPath)
			}
		})
	})

	describe("missing parameters", () => {
		it("should handle missing prompt parameter", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "generate_image",
				params: {
					path: "test-image.png",
				},
				nativeArgs: {
					path: "test-image.png",
				} as any,
				partial: false,
			}

			await generateImageTool.handle(mockCline as Task, block as ToolUse<"generate_image">, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockCline.consecutiveMistakeCount).toBe(1)
			expect(mockCline.recordToolError).toHaveBeenCalledWith("generate_image")
			expect(mockCline.sayAndCreateMissingParamError).toHaveBeenCalledWith("generate_image", "prompt")
			expect(mockPushToolResult).toHaveBeenCalledWith("Missing parameter error")
		})

		it("should handle missing path parameter", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "generate_image",
				params: {
					prompt: "Generate a test image",
				},
				nativeArgs: {
					prompt: "Generate a test image",
				} as any,
				partial: false,
			}

			await generateImageTool.handle(mockCline as Task, block as ToolUse<"generate_image">, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockCline.consecutiveMistakeCount).toBe(1)
			expect(mockCline.recordToolError).toHaveBeenCalledWith("generate_image")
			expect(mockCline.sayAndCreateMissingParamError).toHaveBeenCalledWith("generate_image", "path")
			expect(mockPushToolResult).toHaveBeenCalledWith("Missing parameter error")
		})
	})

	describe("experiment validation", () => {
		it("should error when image generation experiment is disabled", async () => {
			// Disable the experiment
			mockCline.providerRef.deref().getState.mockResolvedValue({
				experiments: {
					[EXPERIMENT_IDS.IMAGE_GENERATION]: false,
				},
			})

			const block: ToolUse = {
				type: "tool_use",
				name: "generate_image",
				params: {
					prompt: "Generate a test image",
					path: "test-image.png",
				},
				nativeArgs: {
					prompt: "Generate a test image",
					path: "test-image.png",
				},
				partial: false,
			}

			await generateImageTool.handle(mockCline as Task, block as ToolUse<"generate_image">, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockPushToolResult).toHaveBeenCalledWith(
				formatResponse.toolError(
					"Image generation is an experimental feature that must be enabled in settings. Please enable 'Image Generation' in the Experimental Settings section.",
				),
			)
		})
	})

	describe("input image validation", () => {
		it.each([false, true])("reads and sends only the approved input (approval: %s)", async (approved) => {
			const input = path.resolve(mockCline.cwd, "../fixtures/reference.png")
			const output = path.resolve(mockCline.cwd, "result.png")
			vi.mocked(fs.realpath).mockResolvedValue(input)
			vi.mocked(pathUtils.isRealPathOutsideWorkspace).mockResolvedValue(true)
			const generateImage = vi.fn<OpenRouterHandler["generateImage"]>().mockResolvedValue({
				success: true,
				imageData: "data:image/png;base64,AA==",
			})
			vi.mocked(OpenRouterHandler).mockImplementation(function (this: OpenRouterHandler) {
				this.generateImage = generateImage
				return this
			})
			mockAskApproval.mockImplementation(async () => {
				expect(inputImageHandle.readFile).not.toHaveBeenCalled()
				expect(generateImage).not.toHaveBeenCalled()
				return approved
			})

			await generateImageTool.execute(
				{ prompt: "Resize", path: "result.png", image: "reference.png" },
				mockCline as Task,
				{
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "test-tool-call-id",
				},
			)

			expect(mockAskApproval).toHaveBeenCalledWith("tool", expect.any(String), undefined, false, {
				fileTargets: [
					{ absolutePath: output, isOutsideWorkspace: false },
					{ absolutePath: input, isOutsideWorkspace: true },
				],
				disallowQueuedApproval: true,
			})
			expect(JSON.parse(mockAskApproval.mock.calls[0][1])).toMatchObject({ inputImage: input })
			if (approved) {
				expect(inputImageHandle.readFile).toHaveBeenCalledOnce()
				expect(inputImageHandle.close).toHaveBeenCalledOnce()
				expect(generateImage).toHaveBeenCalledWith(
					"Resize",
					expect.any(String),
					"test-api-key",
					`data:image/png;base64,${Buffer.from("fake-image-data").toString("base64")}`,
				)
			} else {
				expect(inputImageHandle.readFile).not.toHaveBeenCalled()
				expect(fs.open).not.toHaveBeenCalled()
				expect(generateImage).not.toHaveBeenCalled()
			}
		})

		it("rejects an in-place image change while approval is pending", async () => {
			const input = path.resolve(mockCline.cwd, "reference.png")
			vi.mocked(fs.realpath).mockResolvedValue(input)
			vi.mocked(pathUtils.isRealPathOutsideWorkspace).mockResolvedValue(false)
			const generateImage = vi.fn<OpenRouterHandler["generateImage"]>()
			vi.mocked(OpenRouterHandler).mockImplementation(function (this: OpenRouterHandler) {
				this.generateImage = generateImage
				return this
			})
			mockAskApproval.mockImplementation(async () => {
				inputImageHandle.stat.mockResolvedValue({ ...inputImageStats, ctimeNs: 2n })
				return true
			})

			await generateImageTool.execute(
				{ prompt: "Resize", path: "result.png", image: "reference.png" },
				mockCline as Task,
				{
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "test-tool-call-id",
				},
			)

			expect(mockAskApproval).toHaveBeenCalledOnce()
			expect(inputImageHandle.readFile).not.toHaveBeenCalled()
			expect(inputImageHandle.close).toHaveBeenCalledOnce()
			expect(generateImage).not.toHaveBeenCalled()
			expect(mockHandleError).toHaveBeenCalledWith(
				"generating image",
				expect.objectContaining({ message: expect.stringContaining("changed") }),
			)
			expect(mockCline.didToolFailInCurrentTurn).toBe(true)
		})

		it("does not upload if the task is cancelled during the approved read", async () => {
			const input = path.resolve(mockCline.cwd, "reference.png")
			vi.mocked(fs.realpath).mockResolvedValue(input)
			vi.mocked(pathUtils.isRealPathOutsideWorkspace).mockResolvedValue(false)
			const generateImage = vi.fn<OpenRouterHandler["generateImage"]>()
			vi.mocked(OpenRouterHandler).mockImplementation(function (this: OpenRouterHandler) {
				this.generateImage = generateImage
				return this
			})
			let finishRead!: (bytes: Buffer) => void
			const pendingRead = new Promise<Buffer>((resolve) => {
				finishRead = resolve
			})
			inputImageHandle.readFile.mockReturnValue(pendingRead)

			const execution = generateImageTool.execute(
				{ prompt: "Resize", path: "result.png", image: "reference.png" },
				mockCline as Task,
				{
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "test-tool-call-id",
				},
			)
			await vi.waitFor(() => expect(inputImageHandle.readFile).toHaveBeenCalledOnce())
			mockCline.abort = true
			mockCline.cancellationGeneration++
			finishRead(Buffer.from("fake-image-data"))
			await execution

			expect(inputImageHandle.close).toHaveBeenCalledOnce()
			expect(generateImage).not.toHaveBeenCalled()
			expect(mockHandleError).not.toHaveBeenCalled()
		})

		it.each(["ignored resolved path", "changed path after approval"] as const)(
			"does not upload an image with an %s",
			async (reason) => {
				const input = path.resolve(mockCline.cwd, "reference.png")
				if (reason === "ignored resolved path") {
					vi.mocked(fs.realpath).mockResolvedValue(input)
					mockCline.rooIgnoreController.validateAccess.mockImplementation(
						(filePath: string) => filePath !== input,
					)
				} else {
					vi.mocked(fs.realpath)
						.mockResolvedValueOnce(input)
						.mockResolvedValueOnce(path.resolve(mockCline.cwd, "other.png"))
				}
				vi.mocked(pathUtils.isRealPathOutsideWorkspace).mockResolvedValue(false)
				const generateImage = vi.fn<OpenRouterHandler["generateImage"]>()
				vi.mocked(OpenRouterHandler).mockImplementation(function (this: OpenRouterHandler) {
					this.generateImage = generateImage
					return this
				})

				await generateImageTool.execute(
					{ prompt: "Resize", path: "result.png", image: "reference.png" },
					mockCline as Task,
					{
						askApproval: mockAskApproval,
						handleError: mockHandleError,
						pushToolResult: mockPushToolResult,
						toolCallId: "test-tool-call-id",
					},
				)

				expect(generateImage).not.toHaveBeenCalled()
				expect(fs.open).not.toHaveBeenCalled()
				if (reason === "ignored resolved path") {
					expect(mockAskApproval).not.toHaveBeenCalled()
					expect(mockCline.say).toHaveBeenCalledWith("rooignore_error", input)
				} else {
					expect(mockAskApproval).toHaveBeenCalledOnce()
					expect(mockHandleError).toHaveBeenCalledWith(
						"generating image",
						expect.objectContaining({ message: expect.stringContaining("path changed") }),
					)
				}
			},
		)

		it("rejects a non-regular input image before approval", async () => {
			const input = path.resolve(mockCline.cwd, "reference.png")
			vi.mocked(fs.realpath).mockResolvedValue(input)
			vi.mocked(fs.stat).mockResolvedValue({ ...inputImageStats, isFile: () => false })
			vi.mocked(pathUtils.isRealPathOutsideWorkspace).mockResolvedValue(false)
			const generateImage = vi.fn<OpenRouterHandler["generateImage"]>()
			vi.mocked(OpenRouterHandler).mockImplementation(function (this: OpenRouterHandler) {
				this.generateImage = generateImage
				return this
			})

			await generateImageTool.execute(
				{ prompt: "Resize", path: "result.png", image: "reference.png" },
				mockCline as Task,
				{
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: mockPushToolResult,
					toolCallId: "test-tool-call-id",
				},
			)

			expect(mockAskApproval).not.toHaveBeenCalled()
			expect(fs.open).not.toHaveBeenCalled()
			expect(generateImage).not.toHaveBeenCalled()
			expect(mockHandleError).toHaveBeenCalledWith(
				"resolving input image",
				expect.objectContaining({ message: expect.stringContaining("regular file") }),
			)
			expect(mockCline.didToolFailInCurrentTurn).toBe(true)
		})

		it.each(["opened file during read", "path before upload"] as const)(
			"rejects a changed input image at %s",
			async (stage) => {
				const input = path.resolve(mockCline.cwd, "reference.png")
				const changed = { ...inputImageStats, ctimeNs: 2n }
				vi.mocked(fs.realpath).mockResolvedValue(input)
				vi.mocked(pathUtils.isRealPathOutsideWorkspace).mockResolvedValue(false)
				if (stage === "opened file during read") {
					inputImageHandle.stat.mockResolvedValueOnce(inputImageStats).mockResolvedValueOnce(changed)
				} else {
					vi.mocked(fs.stat).mockResolvedValueOnce(inputImageStats).mockResolvedValueOnce(changed)
				}
				const generateImage = vi.fn<OpenRouterHandler["generateImage"]>()
				vi.mocked(OpenRouterHandler).mockImplementation(function (this: OpenRouterHandler) {
					this.generateImage = generateImage
					return this
				})

				await generateImageTool.execute(
					{ prompt: "Resize", path: "result.png", image: "reference.png" },
					mockCline as Task,
					{
						askApproval: mockAskApproval,
						handleError: mockHandleError,
						pushToolResult: mockPushToolResult,
						toolCallId: "test-tool-call-id",
					},
				)

				expect(inputImageHandle.readFile).toHaveBeenCalledOnce()
				expect(inputImageHandle.close).toHaveBeenCalledOnce()
				expect(generateImage).not.toHaveBeenCalled()
				expect(mockHandleError).toHaveBeenCalledWith(
					"generating image",
					expect.objectContaining({ message: expect.stringContaining("changed") }),
				)
			},
		)

		it.each([false, true])("checks a real image file after approval (changed: %s)", async (changed) => {
			const realFs = await vi.importActual<typeof import("fs/promises")>("fs/promises")
			const directory = await realFs.realpath(await realFs.mkdtemp(path.join(os.tmpdir(), "zoo-image-upload-")))
			const input = path.join(directory, "reference.png")
			try {
				await realFs.writeFile(input, "AAAA")
				mockCline.cwd = directory
				vi.mocked(fs.realpath).mockImplementation(realFs.realpath)
				vi.mocked(fs.stat).mockImplementation(realFs.stat)
				vi.mocked(fs.open).mockImplementation(realFs.open)
				vi.mocked(pathUtils.isRealPathOutsideWorkspace).mockResolvedValue(false)
				const generateImage = vi.fn<OpenRouterHandler["generateImage"]>().mockResolvedValue({
					success: true,
					imageData: "data:image/png;base64,AA==",
				})
				vi.mocked(OpenRouterHandler).mockImplementation(function (this: OpenRouterHandler) {
					this.generateImage = generateImage
					return this
				})
				mockAskApproval.mockImplementation(async () => {
					if (changed) {
						await realFs.writeFile(input, "BBBB")
						await realFs.utimes(input, new Date(0), new Date(0))
					}
					return true
				})

				await generateImageTool.execute(
					{ prompt: "Resize", path: "result.png", image: "reference.png" },
					mockCline as Task,
					{
						askApproval: mockAskApproval,
						handleError: mockHandleError,
						pushToolResult: mockPushToolResult,
						toolCallId: "test-tool-call-id",
					},
				)

				if (changed) {
					expect(generateImage).not.toHaveBeenCalled()
					expect(mockHandleError).toHaveBeenCalledWith(
						"generating image",
						expect.objectContaining({ message: expect.stringContaining("changed") }),
					)
				} else {
					expect(generateImage).toHaveBeenCalledWith(
						"Resize",
						expect.any(String),
						"test-api-key",
						`data:image/png;base64,${Buffer.from("AAAA").toString("base64")}`,
					)
				}
			} finally {
				await realFs.rm(directory, { recursive: true, force: true })
			}
		})

		it("should handle non-existent input image", async () => {
			vi.mocked(fileUtils.fileExistsAtPath).mockResolvedValue(false)

			const block: ToolUse = {
				type: "tool_use",
				name: "generate_image",
				params: {
					prompt: "Upscale this image",
					path: "upscaled.png",
					image: "non-existent.png",
				},
				nativeArgs: {
					prompt: "Upscale this image",
					path: "upscaled.png",
					image: "non-existent.png",
				},
				partial: false,
			}

			await generateImageTool.handle(mockCline as Task, block as ToolUse<"generate_image">, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockCline.say).toHaveBeenCalledWith("error", expect.stringContaining("Input image not found"))
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Input image not found"))
		})

		it("should handle unsupported image format", async () => {
			const block: ToolUse = {
				type: "tool_use",
				name: "generate_image",
				params: {
					prompt: "Upscale this image",
					path: "upscaled.png",
					image: "test.bmp", // Unsupported format
				},
				nativeArgs: {
					prompt: "Upscale this image",
					path: "upscaled.png",
					image: "test.bmp",
				},
				partial: false,
			}

			await generateImageTool.handle(mockCline as Task, block as ToolUse<"generate_image">, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			expect(mockCline.say).toHaveBeenCalledWith("error", expect.stringContaining("Unsupported image format"))
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Unsupported image format"))
		})
	})

	describe("openrouter api key validation", () => {
		it("should error when the OpenRouter API key is not configured", async () => {
			// An OpenRouter image model is selected but no API key is configured
			mockCline.providerRef.deref().getState.mockResolvedValue({
				experiments: {
					[EXPERIMENT_IDS.IMAGE_GENERATION]: true,
				},
				openRouterImageGenerationSelectedModel: "google/gemini-2.5-flash-image",
			})

			const block: ToolUse = {
				type: "tool_use",
				name: "generate_image",
				params: {
					prompt: "Generate a test image",
					path: "test-image.png",
				},
				nativeArgs: {
					prompt: "Generate a test image",
					path: "test-image.png",
				},
				partial: false,
			}

			await generateImageTool.handle(mockCline as Task, block as ToolUse<"generate_image">, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			})

			const expectedMessage = t("tools:generateImage.openRouterApiKeyRequired")
			expect(mockCline.say).toHaveBeenCalledWith("error", expectedMessage)
			expect(mockPushToolResult).toHaveBeenCalledWith(formatResponse.toolError(expectedMessage))
			// The tool must stop before asking for approval or generating anything
			expect(mockAskApproval).not.toHaveBeenCalled()
			expect(OpenRouterHandler).not.toHaveBeenCalled()
		})
	})
})
