// npx vitest core/webview/__tests__/webviewMessageHandler.readFileContent.spec.ts

import path from "path"
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../../api/providers/fetchers/modelCache")

vi.mock("vscode", () => ({
	window: {
		showInformationMessage: vi.fn(),
		showErrorMessage: vi.fn(),
		showTextDocument: vi.fn(),
	},
	workspace: {
		workspaceFolders: [{ uri: { fsPath: "/mock/workspace" } }],
		openTextDocument: vi.fn().mockResolvedValue({}),
	},
}))

vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string) => key),
}))

vi.mock("fs/promises", () => {
	const readFile = vi.fn().mockResolvedValue("file content here")
	return {
		default: {
			rm: vi.fn(),
			mkdir: vi.fn(),
			readFile,
			writeFile: vi.fn(),
		},
		rm: vi.fn(),
		mkdir: vi.fn(),
		readFile,
		writeFile: vi.fn(),
	}
})

vi.mock("../../../utils/fs")
vi.mock("../../../utils/path")
vi.mock("../../../utils/globalContext")

vi.mock("../../../utils/pathUtils", () => ({
	isPathOutsideWorkspace: vi.fn((filePath: string) => {
		const nodePath = require("path")
		const normalized = nodePath.resolve(filePath)
		const workspaceRoot = nodePath.resolve("/mock/workspace")
		// Path is inside workspace if it equals or is under workspace root
		if (normalized === workspaceRoot) return false
		if (normalized.startsWith(workspaceRoot + nodePath.sep)) return false
		return true
	}),
}))

vi.mock("../../mentions/resolveImageMentions", () => ({
	resolveImageMentions: vi.fn(async ({ text, images }: { text: string; images?: string[] }) => ({
		text,
		images: [...(images ?? [])],
	})),
}))

import { webviewMessageHandler } from "../webviewMessageHandler"
import type { ClineProvider } from "../ClineProvider"
import type { Task } from "../../task/Task"
import * as fs from "fs/promises"

const MOCK_CWD = "/mock/workspace/project"

const mockProvider = {
	getState: vi.fn(),
	postMessageToWebview: vi.fn(),
	customModesManager: {
		getCustomModes: vi.fn(),
		deleteCustomMode: vi.fn(),
	},
	context: {
		extensionPath: "/mock/extension/path",
		globalStorageUri: { fsPath: "/mock/global/storage" },
	},
	contextProxy: {
		context: {
			extensionPath: "/mock/extension/path",
			globalStorageUri: { fsPath: "/mock/global/storage" },
		},
		setValue: vi.fn(),
		getValue: vi.fn(),
	},
	log: vi.fn(),
	postStateToWebview: vi.fn(),
	getCurrentTask: vi.fn().mockReturnValue({ cwd: MOCK_CWD }),
	getTaskWithId: vi.fn(),
	createTaskWithHistoryItem: vi.fn(),
	cwd: MOCK_CWD,
} as unknown as ClineProvider

describe("webviewMessageHandler - readFileContent path traversal prevention", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(fs.readFile).mockResolvedValue("file content here")
		vi.mocked(mockProvider.getCurrentTask).mockReturnValue({ cwd: MOCK_CWD, taskId: "active-task" } as Task)
	})

	it.each(["active-task", undefined])("reads a relative workspace path (requested task=%s)", async (taskId) => {
		await webviewMessageHandler(mockProvider, {
			type: "readFileContent",
			text: "src/index.ts",
			taskId,
		})

		expect(fs.readFile).toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "fileContent",
			fileContent: { path: "src/index.ts", content: "file content here" },
		})
	})

	it("reads a scoped request relative to the task's workspace", async () => {
		const taskCwd = path.join(MOCK_CWD, "worktree")
		vi.mocked(mockProvider.getCurrentTask).mockReturnValue({ cwd: taskCwd, taskId: "active-task" } as Task)
		await webviewMessageHandler(mockProvider, {
			type: "readFileContent",
			text: "src/index.ts",
			taskId: "active-task",
		})
		expect(fs.readFile).toHaveBeenCalledExactlyOnceWith(path.resolve(taskCwd, "src/index.ts"), "utf-8")
	})

	it.each([true, false])("rejects a previous task's read even when no task is active (active=%s)", async (active) => {
		if (!active) vi.mocked(mockProvider.getCurrentTask).mockReturnValue(undefined)
		await webviewMessageHandler(mockProvider, {
			type: "readFileContent",
			text: "src/index.ts",
			taskId: "previous-task",
		})

		expect(fs.readFile).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "fileContent",
			fileContent: { path: "src/index.ts", content: null, error: "Task is no longer current" },
		})
	})

	it.each([false, true])("returns the matching request ID after the read (task replaced=%s)", async (replaced) => {
		let finish!: (text: string) => void
		const contents = new Promise<string>((resolve) => {
			finish = resolve
		})
		vi.mocked(fs.readFile).mockReturnValueOnce(contents)
		const request = webviewMessageHandler(mockProvider, {
			type: "readFileContent",
			text: "src/index.ts",
			taskId: "active-task",
			requestId: "read-1",
		})
		try {
			await vi.waitFor(() => expect(fs.readFile).toHaveBeenCalledOnce())
			expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
			if (replaced)
				vi.mocked(mockProvider.getCurrentTask).mockReturnValue({ cwd: MOCK_CWD, taskId: "active-task" } as Task)
		} finally {
			finish("version one")
			await request
		}
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "fileContent",
			requestId: "read-1",
			fileContent: replaced
				? { path: "src/index.ts", content: null, error: "Task is no longer current" }
				: { path: "src/index.ts", content: "version one" },
		})
	})

	it("correlates a filesystem error and a subsequent scoped read", async () => {
		vi.mocked(fs.readFile).mockRejectedValueOnce(new Error("read failed"))
		const request = { type: "readFileContent" as const, taskId: "active-task", text: "src/file.ts" }
		await webviewMessageHandler(mockProvider, { ...request, requestId: "failure" })
		await webviewMessageHandler(mockProvider, { ...request, requestId: "success" })
		expect(mockProvider.postMessageToWebview).toHaveBeenNthCalledWith(1, {
			type: "fileContent",
			requestId: "failure",
			fileContent: { path: request.text, content: null, error: "read failed" },
		})
		expect(mockProvider.postMessageToWebview).toHaveBeenNthCalledWith(2, {
			type: "fileContent",
			requestId: "success",
			fileContent: { path: request.text, content: "file content here" },
		})
	})

	it("blocks path traversal with ../", async () => {
		await webviewMessageHandler(mockProvider, {
			type: "readFileContent",
			text: "../../../etc/passwd",
		})

		expect(fs.readFile).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "fileContent",
				fileContent: expect.objectContaining({
					path: "../../../etc/passwd",
					content: null,
					error: "Path is outside workspace",
				}),
			}),
		)
	})

	it("blocks absolute paths outside the workspace", async () => {
		await webviewMessageHandler(mockProvider, {
			type: "readFileContent",
			text: "/etc/shadow",
		})

		expect(fs.readFile).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "fileContent",
				fileContent: expect.objectContaining({
					path: "/etc/shadow",
					content: null,
					error: "Path is outside workspace",
				}),
			}),
		)
	})

	it("blocks traversal disguised in the middle of a path", async () => {
		await webviewMessageHandler(mockProvider, {
			type: "readFileContent",
			text: "src/../../../../etc/passwd",
		})

		expect(fs.readFile).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "fileContent",
				fileContent: expect.objectContaining({
					content: null,
					error: "Path is outside workspace",
				}),
			}),
		)
	})

	it("returns error when no path is provided", async () => {
		await webviewMessageHandler(mockProvider, {
			type: "readFileContent",
			text: "",
		})

		expect(fs.readFile).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "fileContent",
				fileContent: expect.objectContaining({
					content: null,
					error: "No path provided",
				}),
			}),
		)
	})

	it("allows reading a file using an absolute path within the workspace", async () => {
		await webviewMessageHandler(mockProvider, {
			type: "readFileContent",
			text: `${MOCK_CWD}/src/index.ts`,
		})

		expect(fs.readFile).toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "fileContent",
				fileContent: expect.objectContaining({
					content: "file content here",
				}),
			}),
		)
	})
})
