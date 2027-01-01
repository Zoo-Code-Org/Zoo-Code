import { describe, it, expect, vi, beforeEach } from "vitest"
import * as vscode from "vscode"

import type { ExtensionMessage, WebviewMessage } from "@roo-code/types"

import { API } from "../api"
import { webviewMessageHandler } from "../../core/webview/webviewMessageHandler"
import { userSegments } from "../../shared/mentionSegments"
import { ClineProvider } from "../../core/webview/ClineProvider"
import { makeClineProviderFactory } from "../../test-utils/provider"

vi.mock("vscode")
vi.mock("../../core/webview/ClineProvider")

describe("API - SendMessage Command", () => {
	let api: API
	let mockOutputChannel: vscode.OutputChannel
	let mockProvider: ClineProvider
	let mockPostMessageToWebview: ReturnType<typeof vi.fn<(message: ExtensionMessage) => Promise<void>>>
	let mockLog: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>

	beforeEach(() => {
		// Setup mocks
		mockOutputChannel = {
			appendLine: vi.fn(),
		} as unknown as vscode.OutputChannel

		mockPostMessageToWebview = vi.fn<(message: ExtensionMessage) => Promise<void>>().mockResolvedValue(undefined)

		mockProvider = {
			context: {} as vscode.ExtensionContext,
			postMessageToWebview: mockPostMessageToWebview,
			on: vi.fn(),
			getCurrentTaskStack: vi.fn().mockReturnValue([]),
			getCurrentTask: vi.fn().mockReturnValue(undefined),
			viewLaunched: true,
		} as unknown as ClineProvider

		mockLog = vi.fn<(...args: unknown[]) => void>()

		// Create API instance with logging enabled for testing
		api = new API(mockOutputChannel, mockProvider, makeClineProviderFactory(), undefined, true)
		// Override the log method to use our mock
		Object.assign(api, { log: mockLog })
	})

	it("should handle SendMessage command with text only", async () => {
		// Arrange
		const messageText = "Hello, this is a test message"

		// Act
		await api.sendMessage(messageText)

		// Assert
		expect(mockPostMessageToWebview).toHaveBeenCalledWith({
			type: "invoke",
			invoke: "sendMessage",
			text: messageText,
			images: undefined,
			segments: userSegments(messageText ?? ""),
		})
	})

	it("should handle SendMessage command with text and images", async () => {
		// Arrange
		const messageText = "Analyze this image"
		const images = [
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
		]

		// Act
		await api.sendMessage(messageText, images)

		// Assert
		expect(mockPostMessageToWebview).toHaveBeenCalledWith({
			type: "invoke",
			invoke: "sendMessage",
			text: messageText,
			images,
			segments: userSegments(messageText ?? ""),
		})
	})

	it("should handle SendMessage command with images only", async () => {
		// Arrange
		const images = [
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
		]

		// Act
		await api.sendMessage(undefined, images)

		// Assert
		expect(mockPostMessageToWebview).toHaveBeenCalledWith({
			type: "invoke",
			invoke: "sendMessage",
			text: undefined,
			images,
			segments: userSegments(""),
		})
	})

	it("should handle SendMessage command with empty parameters", async () => {
		// Act
		await api.sendMessage()

		// Assert
		expect(mockPostMessageToWebview).toHaveBeenCalledWith({
			type: "invoke",
			invoke: "sendMessage",
			text: undefined,
			images: undefined,
			segments: userSegments(""),
		})
	})

	describe("with a registered task and a launched webview", () => {
		function registerTask(isInitialized: boolean) {
			const task = {
				taskId: "task-1",
				instanceId: "run-1",
				isInitialized,
				isTaskLoopActive: isInitialized,
				handleWebviewAskResponse: vi.fn(),
				messageQueueService: { addMessage: vi.fn().mockReturnValue({ id: "queued" }) },
			}
			Object.assign(mockProvider, {
				getCurrentTask: vi.fn(() => task),
				getState: vi.fn().mockResolvedValue({}),
			})
			return task
		}

		it.each(["  next  ", "", undefined])("queues '%s' and its attachments during task startup", async (text) => {
			const task = registerTask(false)
			await api.sendMessage(text, ["image"])
			const expected = text?.trim() ?? ""
			expect(task.messageQueueService.addMessage).toHaveBeenCalledWith(
				expected,
				["image"],
				userSegments(expected),
				"feedback",
			)
			expect(mockPostMessageToWebview).not.toHaveBeenCalled()
		})

		it.each([
			{ text: undefined, images: undefined },
			{ text: "  ", images: [] },
		])("ignores an empty startup message with text=$text and images=$images", async ({ text, images }) => {
			const task = registerTask(false)
			await api.sendMessage(text, images)
			expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
			expect(mockPostMessageToWebview).not.toHaveBeenCalled()
		})

		it("rejects a send when the run changes while resolving images", async () => {
			const task = registerTask(false)
			const send = api.sendMessage("next")
			Object.assign(mockProvider, { getCurrentTask: () => ({ ...task, instanceId: "run-2" }) })
			await expect(send).rejects.toThrow("did not accept")
			expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
			expect(mockPostMessageToWebview).not.toHaveBeenCalled()
		})

		it.each([
			undefined,
			{ taskId: "task-1", taskInstanceId: "previous" },
			{ taskId: "other", taskInstanceId: "run-1" },
		])("queues after initialization until ChatView confirms this run (displayed: %o)", async (displayed) => {
			const task = registerTask(true)
			mockProvider.webviewTask = displayed
			await api.sendMessage("next")
			expect(task.messageQueueService.addMessage).toHaveBeenCalledWith(
				"next",
				[],
				userSegments("next"),
				"feedback",
			)
			expect(mockPostMessageToWebview).not.toHaveBeenCalled()
		})

		const target = { taskId: "task-1", taskInstanceId: "run-1" }

		function respond(apiMessageRoute: WebviewMessage["apiMessageRoute"], index = 0, run = target) {
			const request = mockPostMessageToWebview.mock.calls[index]?.[0]
			expect(request).toEqual({ type: "apiMessageRouteRequest", requestId: expect.any(String), ...target })
			return webviewMessageHandler(mockProvider, {
				type: "apiMessageRoute",
				requestId: request.requestId,
				...run,
				apiMessageRoute,
			})
		}

		it("matches concurrent submissions to their routes and delivers each only once", async () => {
			const task = registerTask(true)
			mockProvider.webviewTask = target
			const feedback = api.sendMessage("answer")
			const image = api.sendMessage(undefined, ["image"])
			await respond("queue", 1)
			await image
			expect(task.messageQueueService.addMessage).toHaveBeenCalledWith("", ["image"], [], "feedback")
			expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
			await respond("feedback")
			await feedback
			expect(mockPostMessageToWebview).toHaveBeenLastCalledWith({
				type: "askResponseResult",
				...target,
				requestId: mockPostMessageToWebview.mock.calls[0][0].requestId,
				success: true,
			})
			await respond("queue")
			expect(task.handleWebviewAskResponse).toHaveBeenCalledWith(
				"messageResponse",
				"answer",
				[],
				userSegments("answer"),
			)
			expect(task.messageQueueService.addMessage).toHaveBeenCalledTimes(1)
		})

		it.each(["queue", "feedback"] as const)(
			"rejects %s if the task restarts during image resolution",
			async (route) => {
				const task = registerTask(true)
				mockProvider.webviewTask = target
				const successor = { ...task, instanceId: "run-2" }
				Object.assign(mockProvider, {
					getState: async () => {
						Object.assign(mockProvider, { getCurrentTask: () => successor })
						return {}
					},
				})
				const send = api.sendMessage("next", ["image"])
				await respond(route)
				await expect(send).rejects.toThrow("did not accept")
				expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
				expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
			},
		)

		it("rejects a confirmed send when the queue refuses it", async () => {
			const task = registerTask(true)
			task.messageQueueService.addMessage.mockReturnValue(undefined)
			mockProvider.webviewTask = target
			const send = api.sendMessage("next")
			await respond("queue")
			await expect(send).rejects.toThrow("did not accept")
		})

		it.each([
			{ route: "refuse", run: target },
			{ route: "feedback", run: { ...target, taskInstanceId: "other" } },
		] as const)("rejects a refused or mismatched route: %o", async ({ route, run }) => {
			const task = registerTask(true)
			mockProvider.webviewTask = target
			const send = api.sendMessage("next")
			await respond(route, 0, run)
			await expect(send).rejects.toThrow("did not accept")
			expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
			expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
		})

		it("ignores a route received after timeout", async () => {
			vi.useFakeTimers()
			try {
				const task = registerTask(true)
				mockProvider.webviewTask = target
				const refused = expect(api.sendMessage("next")).rejects.toThrow("did not accept")
				await vi.advanceTimersByTimeAsync(5_000)
				await refused
				await respond("queue")
				expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		it.each(["abort", "abandoned"])("rejects a send after a confirmed run sets %s", async (flag) => {
			const task = registerTask(true)
			mockProvider.webviewTask = { taskId: task.taskId, taskInstanceId: task.instanceId }
			Object.assign(task, { [flag]: true })
			await expect(api.sendMessage("next")).rejects.toThrow("did not accept")
			expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
			expect(mockPostMessageToWebview).not.toHaveBeenCalled()
		})
	})

	it("should handle SendMessage with multiple images", async () => {
		// Arrange
		const messageText = "Compare these images"
		const images = [
			"data:image/png;base64,image1data",
			"data:image/png;base64,image2data",
			"data:image/png;base64,image3data",
		]

		// Act
		await api.sendMessage(messageText, images)

		// Assert
		expect(mockPostMessageToWebview).toHaveBeenCalledWith({
			type: "invoke",
			invoke: "sendMessage",
			text: messageText,
			images,
			segments: userSegments(messageText ?? ""),
		})
		expect(mockPostMessageToWebview).toHaveBeenCalledTimes(1)
	})

	describe("when the webview is not launched", () => {
		const user = (text: string) => ({ text, source: "user" as const })

		it.each([
			{ label: "text and images", text: "see @/file.ts", images: ["img"], expected: [user("see @/file.ts")] },
			{ label: "empty text", text: "", images: undefined, expected: [] },
			{ label: "missing text", text: undefined, images: undefined, expected: [] },
		])("submits the user text directly with $label", async ({ text, images, expected }) => {
			const submitUserMessage = vi.fn().mockResolvedValue(undefined)
			Object.assign(mockProvider, {
				viewLaunched: false,
				getCurrentTask: vi.fn().mockReturnValue({ submitUserMessage }),
			})

			await api.sendMessage(text, images)

			expect(submitUserMessage).toHaveBeenCalledWith(text ?? "", images, undefined, undefined, expected)
			expect(mockPostMessageToWebview).not.toHaveBeenCalled()
		})

		it("logs and drops the message when there is no current task", async () => {
			Object.assign(mockProvider, { viewLaunched: false })

			await api.sendMessage("see @/file.ts")

			expect(mockLog).toHaveBeenCalledWith(expect.stringContaining("no current task"))
			expect(mockPostMessageToWebview).not.toHaveBeenCalled()
		})
	})
})
