// npx vitest core/webview/__tests__/webviewMessageHandler.readFileContent.spec.ts

import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../../api/providers/fetchers/modelCache")

vi.mock("vscode", () => ({
	window: {
		showInformationMessage: vi.fn(),
		showErrorMessage: vi.fn(),
		showTextDocument: vi.fn(),
	},
	workspace: {
		workspaceFolders: [{ uri: { fsPath: require("path").resolve("/mock/workspace") } }],
		openTextDocument: vi.fn().mockResolvedValue({}),
	},
}))

vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string) => key),
}))

const previewHandle = vi.hoisted(() => ({ stat: vi.fn(), readFile: vi.fn(), close: vi.fn() }))
vi.mock("fs/promises", () => {
	const realpath = vi.fn((file: string) => Promise.resolve(file))
	const readFile = previewHandle.readFile
	const lstat = vi.fn().mockResolvedValue({ ino: 12n, dev: 1n, isFile: () => true })
	const open = vi.fn().mockResolvedValue(previewHandle)
	return {
		default: {
			rm: vi.fn(),
			mkdir: vi.fn(),
			realpath,
			lstat,
			open,
			readFile,
			writeFile: vi.fn(),
		},
		rm: vi.fn(),
		mkdir: vi.fn(),
		realpath,
		lstat,
		open,
		readFile,
		writeFile: vi.fn(),
	}
})

vi.mock("../../../utils/fs")
vi.mock("../../../utils/path")
vi.mock("../../../utils/globalContext")

vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs")>()
	return { ...actual, promises: { ...actual.promises, realpath: async (p: string) => p } }
})

vi.mock("../../mentions/resolveImageMentions", () => ({
	resolveImageMentions: vi.fn(async ({ text, images }: { text: string; images?: string[] }) => ({
		text,
		images: [...(images ?? [])],
	})),
}))

import { webviewMessageHandler } from "../webviewMessageHandler"
import type { ClineProvider } from "../ClineProvider"
import * as fs from "fs/promises"
import { resolve } from "node:path"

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
		previewHandle.stat.mockResolvedValue({ ino: 12n, dev: 1n, isFile: () => true })
		vi.mocked(fs.readFile).mockResolvedValue("file content here")
		vi.mocked(mockProvider.getCurrentTask).mockReturnValue({ cwd: MOCK_CWD } as any)
	})

	it("allows reading a file within the workspace using a relative path", async () => {
		await webviewMessageHandler(mockProvider, {
			type: "readFileContent",
			requestId: "preview-1",
			text: "src/index.ts",
		})

		expect(fs.readFile).toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "fileContent",
				requestId: "preview-1",
				fileContent: expect.objectContaining({
					path: "src/index.ts",
					content: "file content here",
				}),
			}),
		)
	})

	it("rejects a directory before attempting to open it", async () => {
		vi.mocked(fs.lstat).mockResolvedValueOnce({ isFile: () => false } as Awaited<ReturnType<typeof fs.lstat>>)
		await webviewMessageHandler(mockProvider, { type: "readFileContent", text: "src", requestId: "folder" })
		expect(fs.open).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "fileContent",
			requestId: "folder",
			fileContent: { path: "src", content: null, error: "Path is outside workspace" },
		})
	})
	it.each(["directory", ...(process.platform === "win32" ? [] : ["device"]), "redirected parent"])(
		"refuses an opened file after replacement by a %s",
		async (kind) => {
			previewHandle.stat.mockResolvedValueOnce({
				ino: 12n,
				dev: kind === "device" ? 2n : 1n,
				isFile: () => kind !== "directory",
			})
			if (kind === "redirected parent")
				vi.mocked(fs.realpath)
					.mockResolvedValueOnce(resolve(MOCK_CWD, "src/file.ts"))
					.mockResolvedValueOnce("/outside/other")
			await webviewMessageHandler(mockProvider, {
				type: "readFileContent",
				text: "src/file.ts",
				requestId: "changed",
			})
			expect(previewHandle.close).toHaveBeenCalledOnce()
			expect(previewHandle.readFile).not.toHaveBeenCalled()
			expect(mockProvider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
				type: "fileContent",
				requestId: "changed",
				fileContent: { path: "src/file.ts", content: null, error: "Preview target changed" },
			})
		},
	)
	it("closes a replaced file without reading from the swapped handle", async () => {
		const { close, readFile } = previewHandle
		previewHandle.stat.mockResolvedValueOnce({ ino: 99n, dev: 1n, isFile: () => true })
		let release!: () => void
		const closing = new Promise<void>((resolve) => {
			release = resolve
		})
		close.mockReturnValueOnce(closing)
		const response = webviewMessageHandler(mockProvider, {
			type: "readFileContent",
			text: "src/file.ts",
			requestId: "swap",
		})
		try {
			await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
			expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
		} finally {
			release()
			await response
		}
		expect(close).toHaveBeenCalledOnce()
		expect(readFile).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				requestId: "swap",
				fileContent: expect.objectContaining({ content: null, error: "Preview target changed" }),
			}),
		)
	})
	it("rechecks the target after an in-workspace file becomes an external symlink", async () => {
		const req = { type: "readFileContent" as const, text: "src/foo.ts" }
		await webviewMessageHandler(mockProvider, { ...req, requestId: "first" })
		expect(fs.readFile).toHaveBeenCalledOnce()
		vi.mocked(fs.realpath).mockResolvedValueOnce("/outside/secret")
		await webviewMessageHandler(mockProvider, { ...req, requestId: "second" })
		expect(fs.readFile).toHaveBeenCalledOnce()
		expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "fileContent",
			requestId: "second",
			fileContent: { path: "src/foo.ts", content: null, error: "Path is outside workspace" },
		})
	})
	it("blocks path traversal with ../", async () => {
		await webviewMessageHandler(mockProvider, {
			type: "readFileContent",
			requestId: "denied-read",
			text: "../../../etc/passwd",
		})

		expect(fs.readFile).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "fileContent",
				requestId: "denied-read",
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
			requestId: "denied-read",
			text: "/etc/shadow",
		})

		expect(fs.readFile).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "fileContent",
				requestId: "denied-read",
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
			requestId: "denied-read",
			text: "src/../../../../etc/passwd",
		})

		expect(fs.readFile).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "fileContent",
				requestId: "denied-read",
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
			requestId: "denied-read",
			text: "",
		})

		expect(fs.readFile).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "fileContent",
				requestId: "denied-read",
				fileContent: expect.objectContaining({
					content: null,
					error: "No path provided",
				}),
			}),
		)
	})

	it.each(["no workspace", "read failure"])("returns a correlated error for %s", async (reason) => {
		// Exercise the missing-directory fallback with neither a task nor a provider cwd.
		const provider = Object.create(mockProvider, {
			cwd: { value: "" },
			getCurrentTask: { value: () => undefined },
		}) as ClineProvider
		if (reason === "read failure") vi.mocked(fs.readFile).mockRejectedValueOnce(new Error("unavailable"))
		await webviewMessageHandler(reason === "no workspace" ? provider : mockProvider, {
			type: "readFileContent",
			text: "a.ts",
			requestId: "error-read",
		})
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "fileContent",
				requestId: "error-read",
				fileContent: expect.objectContaining({
					path: "a.ts",
					content: null,
					error: expect.stringContaining(reason === "no workspace" ? "No workspace path" : "unavailable"),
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
