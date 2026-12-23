import type * as vscode from "vscode"

import { API } from "../api"
import { ClineProvider } from "../../core/webview/ClineProvider"
import { makeClineProviderFactory } from "../../test-utils/provider"

vi.mock("vscode", () => ({ commands: { executeCommand: vi.fn().mockResolvedValue(undefined) } }))
vi.mock("@roo-code/ipc", () => ({ IpcServer: class {} }))
vi.mock("../../core/webview/ClineProvider", () => ({ ClineProvider: class {} }))

describe("API - resumeTask", () => {
	it("checks with the caller right before the open task closes, and reports a refusal", async () => {
		const historyItem = { id: "task-1", number: 1, ts: 1, task: "Task", tokensIn: 0, tokensOut: 0, totalCost: 0 }
		const sidebar = Object.assign(Object.create(ClineProvider.prototype) as ClineProvider, {
			on: vi.fn(),
			viewLaunched: true,
			getTaskWithId: vi.fn().mockResolvedValue({ historyItem }),
			postMessageToWebview: vi.fn().mockResolvedValue(undefined),
			createTaskWithHistoryItem: vi.fn(async (_item: unknown, options?: { beforeReplace?: () => void }) =>
				options?.beforeReplace?.(),
			),
		})
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, sidebar as unknown as ClineProvider, makeClineProviderFactory())
		const beforeReplace = vi.fn(() => {
			throw new Error("the session ended")
		})

		await expect(api.resumeTask("task-1", beforeReplace)).rejects.toThrow("the session ended")
		expect(sidebar.createTaskWithHistoryItem).toHaveBeenCalledExactlyOnceWith(historyItem, { beforeReplace })
		expect(sidebar.postMessageToWebview).not.toHaveBeenCalled()

		await api.resumeTask("task-1")
		expect(sidebar.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "action",
			action: "chatButtonClicked",
		})
	})
})
