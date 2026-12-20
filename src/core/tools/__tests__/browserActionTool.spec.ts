import { describe, it, expect, vi, beforeEach } from "vitest"
import { browserActionTool } from "../BrowserActionTool"
import { Task } from "../../task/Task"
import type { ToolUse } from "../../../shared/tools"
import type { ToolCallbacks } from "../BaseTool"

interface MockBrowserSession {
	launchBrowser: ReturnType<typeof vi.fn>
	navigateToUrl: ReturnType<typeof vi.fn>
	click: ReturnType<typeof vi.fn>
	hover: ReturnType<typeof vi.fn>
	type: ReturnType<typeof vi.fn>
	fill: ReturnType<typeof vi.fn>
	pressKey: ReturnType<typeof vi.fn>
	wait: ReturnType<typeof vi.fn>
	scrollDown: ReturnType<typeof vi.fn>
	scrollUp: ReturnType<typeof vi.fn>
	closeBrowser: ReturnType<typeof vi.fn>
}

interface MockBrowserState {
	browserToolEnabled: boolean
	browserHeadless: boolean
	browserUseSystemChrome: boolean
	browserViewportSize: string
}

interface MockTask {
	consecutiveMistakeCount: number
	recordToolError: ReturnType<typeof vi.fn>
	didToolFailInCurrentTurn: boolean
	sayAndCreateMissingParamError: ReturnType<typeof vi.fn>
	say: ReturnType<typeof vi.fn>
	getBrowserSession: ReturnType<typeof vi.fn>
	api: {
		getModel: ReturnType<typeof vi.fn>
	}
	providerRef: {
		deref: ReturnType<typeof vi.fn>
	}
}

describe("browserActionTool", () => {
	let mockTask: MockTask
	let mockCallbacks: ToolCallbacks & {
		askApproval: ReturnType<typeof vi.fn>
		handleError: ReturnType<typeof vi.fn>
		pushToolResult: ReturnType<typeof vi.fn>
	}
	let mockSession: MockBrowserSession
	let mockState: MockBrowserState

	beforeEach(() => {
		vi.clearAllMocks()

		mockState = {
			browserToolEnabled: true,
			browserHeadless: false,
			browserUseSystemChrome: true,
			browserViewportSize: "1280x800",
		}

		mockSession = {
			launchBrowser: vi.fn().mockResolvedValue(undefined),
			navigateToUrl: vi.fn().mockResolvedValue({
				screenshot: "data:image/jpeg;base64,ZmFrZQ==",
				logs: "[log] page ready",
				currentUrl: "https://example.com?token=secret123&tab=1",
				currentMousePosition: "0,0",
			}),
			click: vi.fn().mockResolvedValue({
				screenshot: "data:image/jpeg;base64,Y2xpY2s=",
				logs: "",
				currentUrl: "https://example.com/clicked",
				currentMousePosition: "120,240",
			}),
			hover: vi.fn(),
			type: vi.fn().mockResolvedValue({
				screenshot: "data:image/jpeg;base64,dHlwZQ==",
				logs: "",
				currentUrl: "https://example.com/login",
			}),
			fill: vi.fn().mockResolvedValue({
				screenshot: "data:image/jpeg;base64,ZmlsbA==",
				logs: "",
				currentUrl: "https://example.com/login",
			}),
			pressKey: vi.fn().mockResolvedValue({
				screenshot: "data:image/jpeg;base64,a2V5",
				logs: "",
				currentUrl: "https://example.com/login",
			}),
			wait: vi.fn().mockResolvedValue({
				screenshot: "data:image/jpeg;base64,d2FpdA==",
				logs: "",
				currentUrl: "https://example.com/login",
			}),
			scrollDown: vi.fn(),
			scrollUp: vi.fn(),
			closeBrowser: vi.fn().mockResolvedValue({
				logs: "",
			}),
		}

		mockTask = {
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			didToolFailInCurrentTurn: false,
			sayAndCreateMissingParamError: vi.fn().mockResolvedValue("Missing parameter error"),
			say: vi.fn().mockResolvedValue(undefined),
			getBrowserSession: vi.fn().mockReturnValue(mockSession),
			api: {
				getModel: vi.fn().mockReturnValue({ info: { supportsImages: true } }),
			},
			providerRef: {
				deref: vi.fn().mockReturnValue({
					getState: vi.fn().mockImplementation(async () => mockState),
				}),
			},
		}

		mockCallbacks = {
			askApproval: vi.fn().mockResolvedValue(true),
			handleError: vi.fn(),
			pushToolResult: vi.fn(),
		} as unknown as ToolCallbacks & {
			askApproval: ReturnType<typeof vi.fn>
			handleError: ReturnType<typeof vi.fn>
			pushToolResult: ReturnType<typeof vi.fn>
		}
	})

	it("rejects execution when browserToolEnabled is false", async () => {
		mockState.browserToolEnabled = false

		const block: ToolUse<"browser_action"> = {
			type: "tool_use",
			name: "browser_action",
			params: {},
			partial: false,
			nativeArgs: { action: "launch", url: "https://example.com", coordinate: null, text: null },
		}

		await browserActionTool.handle(mockTask as unknown as Task, block, mockCallbacks)

		expect(mockCallbacks.askApproval).not.toHaveBeenCalled()
		expect(mockSession.launchBrowser).not.toHaveBeenCalled()
		expect(mockCallbacks.pushToolResult).toHaveBeenCalledTimes(1)
	})

	it("launches browser, navigates, redacts query tokens in say payload, and returns screenshot + logs", async () => {
		const block: ToolUse<"browser_action"> = {
			type: "tool_use",
			name: "browser_action",
			params: {},
			partial: false,
			nativeArgs: {
				action: "launch",
				url: "https://example.com?token=secret123&tab=1",
				coordinate: null,
				text: null,
			},
		}

		await browserActionTool.handle(mockTask as unknown as Task, block, mockCallbacks)

		expect(mockCallbacks.askApproval).toHaveBeenCalledWith(
			"tool",
			expect.stringContaining('"tool":"browserAction"'),
		)
		const askPayload = JSON.parse(mockCallbacks.askApproval.mock.calls[0][1])
		expect(askPayload.url).not.toContain("secret123")
		expect(askPayload.url).toContain("tab=1")

		expect(mockSession.launchBrowser).toHaveBeenCalledWith({
			headless: false,
			useSystemChrome: true,
			viewportSize: "1280x800",
		})
		expect(mockSession.navigateToUrl).toHaveBeenCalledWith("https://example.com?token=secret123&tab=1")
		const sayPayload = JSON.parse(mockTask.say.mock.calls[0][1])
		expect(sayPayload.url).not.toContain("secret123")
		expect(mockTask.say).toHaveBeenCalledWith("tool", expect.any(String), ["data:image/jpeg;base64,ZmFrZQ=="])

		const resultArg = mockCallbacks.pushToolResult.mock.calls[0][0]
		expect(Array.isArray(resultArg)).toBe(true)
		expect(resultArg[0].text).toContain("https://example.com")
		expect(resultArg[0].text).toContain("[log] page ready")
		expect(resultArg[1].type).toBe("image")
	})

	it("masks typed and filled text in ask/say history payloads while forwarding full text to session", async () => {
		const block: ToolUse<"browser_action"> = {
			type: "tool_use",
			name: "browser_action",
			params: {},
			partial: false,
			nativeArgs: {
				action: "fill",
				url: null,
				coordinate: "200,300",
				text: "super-secret-value",
			},
		}

		await browserActionTool.handle(mockTask as unknown as Task, block, mockCallbacks)

		expect(mockSession.fill).toHaveBeenCalledWith("super-secret-value", "200,300")
		const askPayload = JSON.parse(mockCallbacks.askApproval.mock.calls[0][1])
		const sayPayload = JSON.parse(mockTask.say.mock.calls[0][1])
		expect(askPayload.text).toBe("••• (18 chars)")
		expect(sayPayload.text).toBe("••• (18 chars)")
	})

	it("validates press_key names before requesting approval", async () => {
		const block: ToolUse<"browser_action"> = {
			type: "tool_use",
			name: "browser_action",
			params: {},
			partial: false,
			nativeArgs: {
				action: "press_key",
				url: null,
				coordinate: null,
				text: "BogusKey",
			},
		}

		await browserActionTool.handle(mockTask as unknown as Task, block, mockCallbacks)

		expect(mockCallbacks.askApproval).not.toHaveBeenCalled()
		expect(mockTask.consecutiveMistakeCount).toBe(1)
		expect(mockTask.recordToolError).toHaveBeenCalledWith("browser_action")
		expect(mockCallbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Unsupported key"))
	})

	it("executes wait action and forwards duration", async () => {
		const block: ToolUse<"browser_action"> = {
			type: "tool_use",
			name: "browser_action",
			params: {},
			partial: false,
			nativeArgs: {
				action: "wait",
				url: null,
				coordinate: null,
				text: "500",
			},
		}

		await browserActionTool.handle(mockTask as unknown as Task, block, mockCallbacks)

		expect(mockSession.wait).toHaveBeenCalledWith("500")
		expect(mockTask.say).toHaveBeenCalled()
	})

	it("validates required url for launch action", async () => {
		const block: ToolUse<"browser_action"> = {
			type: "tool_use",
			name: "browser_action",
			params: {},
			partial: false,
			nativeArgs: { action: "launch", url: null, coordinate: null, text: null },
		}

		await browserActionTool.handle(mockTask as unknown as Task, block, mockCallbacks)

		expect(mockTask.consecutiveMistakeCount).toBe(1)
		expect(mockTask.sayAndCreateMissingParamError).toHaveBeenCalledWith("browser_action", "url")
	})

	it("stops cleanly when user denies approval", async () => {
		mockCallbacks.askApproval.mockResolvedValueOnce(false)

		const block: ToolUse<"browser_action"> = {
			type: "tool_use",
			name: "browser_action",
			params: {},
			partial: false,
			nativeArgs: { action: "click", url: null, coordinate: "100,200", text: null },
		}

		await browserActionTool.handle(mockTask as unknown as Task, block, mockCallbacks)

		expect(mockSession.click).not.toHaveBeenCalled()
		expect(mockTask.say).not.toHaveBeenCalled()
	})
})
