import { describe, it, expect, vi, beforeEach } from "vitest"
import * as vscode from "vscode"

import { API } from "../api"
import { userSegments } from "../../shared/mentionSegments"
import { ClineProvider } from "../../core/webview/ClineProvider"
import { makeClineProviderFactory } from "../../test-utils/provider"

vi.mock("vscode")
vi.mock("../../core/webview/ClineProvider")

describe("API - SendMessage Command", () => {
	let api: API
	let mockOutputChannel: vscode.OutputChannel
	let mockProvider: ClineProvider
	let mockPostMessageToWebview: ReturnType<typeof vi.fn<(message: unknown) => Promise<void>>>
	let mockLog: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>

	beforeEach(() => {
		// Setup mocks
		mockOutputChannel = {
			appendLine: vi.fn(),
		} as unknown as vscode.OutputChannel

		mockPostMessageToWebview = vi.fn<(message: unknown) => Promise<void>>().mockResolvedValue(undefined)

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
			expect(task.messageQueueService.addMessage).toHaveBeenCalledWith("next", [], userSegments("next"))
			expect(mockPostMessageToWebview).not.toHaveBeenCalled()
		})

		it("leaves routing to ChatView once it confirms the initialized run", async () => {
			const task = registerTask(true)
			mockProvider.webviewTask = { taskId: task.taskId, taskInstanceId: task.instanceId }
			await api.sendMessage("answer")
			expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
			expect(mockPostMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({ invoke: "sendMessage", text: "answer", ...mockProvider.webviewTask }),
			)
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
