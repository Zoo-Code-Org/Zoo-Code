import type * as vscode from "vscode"

import { OpenedTaskStoppedError } from "@roo-code/core"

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
			createTaskWithHistoryItem: vi.fn(async (_item: unknown, options?: { beforeReplace?: () => void }) => {
				options?.beforeReplace?.()
				return { abort: false, abandoned: false }
			}),
		})
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, sidebar as unknown as ClineProvider, makeClineProviderFactory())
		const beforeReplace = vi.fn(() => {
			throw new Error("the session ended")
		})

		await expect(api.resumeTask("task-1", { beforeReplace })).rejects.toThrow("the session ended")
		expect(sidebar.createTaskWithHistoryItem).toHaveBeenCalledExactlyOnceWith(historyItem, { beforeReplace })
		expect(sidebar.postMessageToWebview).not.toHaveBeenCalled()

		await api.resumeTask("task-1")
		expect(sidebar.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "action",
			action: "chatButtonClicked",
		})

		beforeReplace.mockClear().mockReturnValue(undefined as never)
		sidebar.postMessageToWebview.mockClear()
		await api.resumeTask("task-1", { beforeReplace })
		expect(beforeReplace).toHaveBeenCalledOnce()
		expect(sidebar.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "action",
			action: "chatButtonClicked",
		})
	})
})

describe("API - resumeTask of a task that never runs", () => {
	it.each([{ abort: true }, { abandoned: true }])("reports it to a remote session only (%o)", async (stopped) => {
		const sidebar = Object.assign(Object.create(ClineProvider.prototype) as ClineProvider, {
			on: vi.fn(),
			viewLaunched: true,
			getTaskWithId: vi.fn().mockResolvedValue({ historyItem: { id: "task-1" } }),
			postMessageToWebview: vi.fn().mockResolvedValue(undefined),
			createTaskWithHistoryItem: vi.fn().mockResolvedValue({ abort: false, abandoned: false, ...stopped }),
		})
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, sidebar as unknown as ClineProvider, makeClineProviderFactory())
		const error = await api.resumeTask("task-1", { beforeReplace: vi.fn() }).catch((e: unknown) => e)
		expect(error).toBeInstanceOf(OpenedTaskStoppedError)
		expect(error).toMatchObject({ openedTaskId: "task-1", message: "The task was stopped before it ran" })
		await expect(api.resumeTask("task-1")).resolves.toBeUndefined()
	})
})

describe("API - cancelCurrentTask", () => {
	it("hands the caller's check to the sidebar, and lets its refusal through", async () => {
		const cancelTask = vi.fn(async (beforeStop?: () => void) => beforeStop?.())
		const sidebar = Object.assign(Object.create(ClineProvider.prototype) as ClineProvider, {
			on: vi.fn(),
			cancelTask,
		})
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, sidebar as unknown as ClineProvider, makeClineProviderFactory())
		const beforeStop = vi.fn(() => {
			throw new Error("the session ended")
		})

		await expect(api.cancelCurrentTask(beforeStop)).rejects.toThrow("the session ended")
		expect(cancelTask).toHaveBeenLastCalledWith(beforeStop)

		await api.cancelCurrentTask()
		expect(cancelTask).toHaveBeenLastCalledWith(undefined)
	})
})
