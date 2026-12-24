import path from "path"
import { constants, type BigIntStats } from "fs"
import fs from "fs/promises"
import * as vscode from "vscode"
import {
	type ClineSayTool,
	GenerateImageParams,
	IMAGE_GENERATION_MODEL_IDS,
	IMAGE_GENERATION_MODELS,
	getImageGenerationProvider,
	providerIdentifiers,
} from "@roo-code/types"
import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { fileExistsAtPath } from "../../utils/fs"
import { getReadablePath } from "../../utils/path"
import { isPathOutsideWorkspace, isRealPathOutsideWorkspace } from "../../utils/pathUtils"
import { EXPERIMENT_IDS, experiments } from "../../shared/experiments"
import { OpenRouterHandler } from "../../api/providers/openrouter"
import { BaseTool, ToolCallbacks } from "./BaseTool"
import type { ApprovalFileTarget, ToolUse } from "../../shared/tools"
import { t } from "../../i18n"

export function isSameImageVersion(expected: BigIntStats, actual: BigIntStats, platform = process.platform): boolean {
	return (
		expected.isFile() &&
		actual.isFile() &&
		expected.ino !== 0n &&
		expected.ino === actual.ino &&
		(platform === "win32" || expected.dev === actual.dev) &&
		expected.size === actual.size &&
		expected.mtimeNs === actual.mtimeNs &&
		expected.ctimeNs === actual.ctimeNs
	)
}

export class GenerateImageTool extends BaseTool<"generate_image"> {
	readonly name = "generate_image" as const

	async execute(params: GenerateImageParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { prompt, path: relPath, image: inputImagePath } = params
		const { handleError, pushToolResult, askApproval } = callbacks

		const provider = task.providerRef.deref()
		const state = await provider?.getState()
		const isImageGenerationEnabled = experiments.isEnabled(
			state?.experiments ?? {},
			EXPERIMENT_IDS.IMAGE_GENERATION,
		)

		if (!isImageGenerationEnabled) {
			pushToolResult(
				formatResponse.toolError(
					"Image generation is an experimental feature that must be enabled in settings. Please enable 'Image Generation' in the Experimental Settings section.",
				),
			)
			return
		}

		if (!prompt) {
			task.consecutiveMistakeCount++
			task.recordToolError("generate_image")
			pushToolResult(await task.sayAndCreateMissingParamError("generate_image", "prompt"))
			return
		}

		if (!relPath) {
			task.consecutiveMistakeCount++
			task.recordToolError("generate_image")
			pushToolResult(await task.sayAndCreateMissingParamError("generate_image", "path"))
			return
		}

		const accessAllowed = task.rooIgnoreController?.validateAccess(relPath)
		if (!accessAllowed) {
			await task.say("rooignore_error", relPath)
			pushToolResult(formatResponse.rooIgnoreError(relPath))
			return
		}

		let inputTarget: ApprovalFileTarget | undefined
		let inputVersion: BigIntStats | undefined
		let inputMimeType: string | undefined
		if (inputImagePath) {
			const inputImageFullPath = path.resolve(task.cwd, inputImagePath)

			const inputImageExists = await fileExistsAtPath(inputImageFullPath)
			if (!inputImageExists) {
				await task.say("error", `Input image not found: ${getReadablePath(task.cwd, inputImagePath)}`)
				task.didToolFailInCurrentTurn = true
				pushToolResult(
					formatResponse.toolError(`Input image not found: ${getReadablePath(task.cwd, inputImagePath)}`),
				)
				return
			}

			const inputImageAccessAllowed = task.rooIgnoreController?.validateAccess(inputImagePath)
			if (!inputImageAccessAllowed) {
				await task.say("rooignore_error", inputImagePath)
				pushToolResult(formatResponse.rooIgnoreError(inputImagePath))
				return
			}

			const imageExtension = path.extname(inputImageFullPath).toLowerCase().slice(1)
			const supportedFormats = ["png", "jpg", "jpeg", "gif", "webp"]
			if (!supportedFormats.includes(imageExtension)) {
				const message = `Unsupported image format: ${imageExtension}. Supported formats: ${supportedFormats.join(", ")}`
				await task.say("error", message)
				task.didToolFailInCurrentTurn = true
				pushToolResult(formatResponse.toolError(message))
				return
			}

			try {
				const absolutePath = await fs.realpath(inputImageFullPath)
				if (!task.rooIgnoreController?.validateAccess(absolutePath)) {
					await task.say("rooignore_error", absolutePath)
					pushToolResult(formatResponse.rooIgnoreError(absolutePath))
					return
				}
				inputTarget = { absolutePath, isOutsideWorkspace: await isRealPathOutsideWorkspace(absolutePath) }
				inputVersion = await fs.stat(absolutePath, { bigint: true })
				if (!inputVersion.isFile()) {
					throw new Error("The input image must be a regular file.")
				}
				inputMimeType = imageExtension === "jpg" ? "jpeg" : imageExtension
			} catch (error) {
				task.didToolFailInCurrentTurn = true
				await handleError("resolving input image", error as Error)
				return
			}
		}

		const isWriteProtected = task.rooProtectedController?.isWriteProtected(relPath) || false

		// Use shared utility for backwards compatibility logic
		const imageProvider = getImageGenerationProvider(
			state?.imageGenerationProvider,
			!!state?.openRouterImageGenerationSelectedModel,
		)

		// Get the selected model
		let selectedModel = state?.openRouterImageGenerationSelectedModel
		let modelInfo = undefined

		// Find the model info matching both value AND provider
		// (since the same model value can exist for multiple providers)
		if (selectedModel) {
			modelInfo = IMAGE_GENERATION_MODELS.find((m) => m.value === selectedModel && m.provider === imageProvider)
			if (!modelInfo) {
				// Model doesn't exist for this provider, use first model for selected provider
				const providerModels = IMAGE_GENERATION_MODELS.filter((m) => m.provider === imageProvider)
				modelInfo = providerModels[0]
				selectedModel = modelInfo?.value || IMAGE_GENERATION_MODEL_IDS[0]
			}
		} else {
			// No model selected, use first model for selected provider
			const providerModels = IMAGE_GENERATION_MODELS.filter((m) => m.provider === imageProvider)
			modelInfo = providerModels[0]
			selectedModel = modelInfo?.value || IMAGE_GENERATION_MODEL_IDS[0]
		}

		// Validate API key for OpenRouter
		const openRouterApiKey = state?.openRouterImageApiKey

		if (imageProvider === providerIdentifiers.openrouter && !openRouterApiKey) {
			const errorMessage = t("tools:generateImage.openRouterApiKeyRequired")
			await task.say("error", errorMessage)
			pushToolResult(formatResponse.toolError(errorMessage))
			return
		}

		const fullPath = path.resolve(task.cwd, relPath)
		const isOutsideWorkspace = isPathOutsideWorkspace(fullPath)

		const approvalMessage: ClineSayTool = {
			tool: "generateImage",
			path: getReadablePath(task.cwd, relPath),
			content: prompt,
			isOutsideWorkspace,
			isProtected: isWriteProtected,
			inputImage: inputTarget?.absolutePath,
		}

		try {
			task.consecutiveMistakeCount = 0

			const didApprove = await askApproval(
				"tool",
				JSON.stringify(approvalMessage),
				undefined,
				isWriteProtected,
				inputTarget
					? {
							fileTargets: [{ absolutePath: fullPath, isOutsideWorkspace }, inputTarget],
							disallowQueuedApproval: true,
						}
					: undefined,
			)

			if (!didApprove) {
				return
			}

			const cancellationGeneration = task.cancellationGeneration
			let inputImageData: string | undefined
			if (inputTarget && inputVersion) {
				// Refuse a target that changed while approval was pending.
				if ((await fs.realpath(inputTarget.absolutePath)) !== inputTarget.absolutePath) {
					throw new Error("The input image path changed before it could be read.")
				}
				const handle = await fs.open(
					inputTarget.absolutePath,
					constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
				)
				let imageBuffer: Buffer
				try {
					if (!isSameImageVersion(inputVersion, await handle.stat({ bigint: true }))) {
						throw new Error("The input image changed before it could be sent.")
					}
					imageBuffer = await handle.readFile()
					if (
						!isSameImageVersion(inputVersion, await handle.stat({ bigint: true })) ||
						!isSameImageVersion(inputVersion, await fs.stat(inputTarget.absolutePath, { bigint: true }))
					) {
						throw new Error("The input image changed before it could be sent.")
					}
				} finally {
					await handle.close()
				}
				inputImageData = `data:image/${inputMimeType};base64,${imageBuffer.toString("base64")}`
			}
			if (task.abort || task.abandoned || task.cancellationGeneration !== cancellationGeneration) {
				return
			}

			const openRouterHandler = new OpenRouterHandler({})
			const result = await openRouterHandler.generateImage(
				prompt,
				selectedModel,
				openRouterApiKey!,
				inputImageData,
			)

			if (!result.success) {
				await task.say("error", result.error || "Failed to generate image")
				task.didToolFailInCurrentTurn = true
				pushToolResult(formatResponse.toolError(result.error || "Failed to generate image"))
				return
			}

			if (!result.imageData) {
				const errorMessage = "No image data received"
				await task.say("error", errorMessage)
				task.didToolFailInCurrentTurn = true
				pushToolResult(formatResponse.toolError(errorMessage))
				return
			}

			const base64Match = result.imageData.match(/^data:image\/(png|jpeg|jpg);base64,(.+)$/)
			if (!base64Match) {
				const errorMessage = "Invalid image format received"
				await task.say("error", errorMessage)
				task.didToolFailInCurrentTurn = true
				pushToolResult(formatResponse.toolError(errorMessage))
				return
			}

			const imageFormat = base64Match[1]
			const base64Data = base64Match[2]

			let finalPath = relPath
			if (!finalPath.match(/\.(png|jpg|jpeg)$/i)) {
				finalPath = `${finalPath}.${imageFormat === "jpeg" ? "jpg" : imageFormat}`
			}

			const imageBuffer = Buffer.from(base64Data, "base64")

			const absolutePath = path.resolve(task.cwd, finalPath)
			const directory = path.dirname(absolutePath)
			await fs.mkdir(directory, { recursive: true })

			await fs.writeFile(absolutePath, imageBuffer)

			if (finalPath) {
				await task.fileContextTracker.trackFileContext(finalPath, "roo_edited")
			}

			task.didEditFile = true

			const fullImagePath = path.join(task.cwd, finalPath)

			let imageUri = provider?.convertToWebviewUri?.(fullImagePath) ?? vscode.Uri.file(fullImagePath).toString()

			const cacheBuster = Date.now()
			imageUri = imageUri.includes("?") ? `${imageUri}&t=${cacheBuster}` : `${imageUri}?t=${cacheBuster}`

			await task.say("image", JSON.stringify({ imageUri, imagePath: fullImagePath }))
			pushToolResult(formatResponse.toolResult(getReadablePath(task.cwd, finalPath)))
		} catch (error) {
			task.didToolFailInCurrentTurn = true
			await handleError("generating image", error as Error)
		}
	}

	override async handlePartial(_task: Task, _block: ToolUse<"generate_image">): Promise<void> {
		return
	}
}

export const generateImageTool = new GenerateImageTool()
