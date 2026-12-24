import * as childProcess from "child_process"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "fs/promises"
import os from "os"
import path from "path"
import { Readable } from "stream"
import { workspace } from "vscode"

import { RooIgnoreController } from "../../ignore/RooIgnoreController"
import type { Task } from "../../task/Task"
import type { ToolCallbacks } from "../BaseTool"
import { SearchFilesTool } from "../SearchFilesTool"

vi.mock("vscode", () => {
	const disposable = { dispose: vi.fn() }
	return {
		env: { appRoot: "/fake/vscode" },
		workspace: {
			workspaceFolders: undefined,
			createFileSystemWatcher: vi.fn(() => ({
				onDidChange: vi.fn(() => disposable),
				onDidCreate: vi.fn(() => disposable),
				onDidDelete: vi.fn(() => disposable),
				dispose: vi.fn(),
			})),
		},
		RelativePattern: vi.fn().mockImplementation(function (base, pattern) {
			return { base, pattern }
		}),
	}
})

vi.mock("../../../utils/fs", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../utils/fs")>()),
	fileExistsAtPath: vi.fn(async (filePath: string) => {
		if (filePath.startsWith(path.join("/fake/vscode"))) return true
		try {
			await (await import("fs/promises")).stat(filePath)
			return true
		} catch {
			return false
		}
	}),
}))

vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("child_process")>()),
	spawn: vi.fn(),
}))

function mockRipgrepResult(fileName: string) {
	const spawn = vi.mocked(childProcess.spawn)
	spawn.mockReset().mockImplementation((_bin, args) => {
		const file = path.join(String(args.at(-1)), fileName)
		const lines = [
			{ type: "begin", data: { path: { text: file } } },
			{ type: "match", data: { line_number: 1, lines: { text: "secret needle" }, absolute_offset: 0 } },
			{ type: "end", data: {} },
		].map((entry) => JSON.stringify(entry) + "\n")
		// The process double supplies only streams and events used by execRipgrep.
		return {
			stdout: Readable.from(lines),
			stderr: Readable.from([]),
			on: vi.fn(),
			kill: vi.fn(),
		} as unknown as childProcess.ChildProcess
	})
	return spawn
}

describe("SearchFilesTool ignore boundary", () => {
	it.each([
		{ rule: "private/", allowed: true },
		{ rule: "data/", allowed: false },
		{ rule: "other/", allowed: true },
	])("applies a $rule rule to a physical result", async ({ rule, allowed }) => {
		const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "zoo-search-ignore-")))
		const root = path.join(temp, "workspace")
		const alias = path.join(root, "private")
		const realDir = path.join(root, "data")
		let controller: RooIgnoreController | undefined
		try {
			await mkdir(realDir, { recursive: true })
			await writeFile(path.join(root, ".rooignore"), `${rule}\n`)
			await writeFile(path.join(realDir, "secret.txt"), "secret needle")
			await symlink(realDir, alias, "junction")
			Object.defineProperty(workspace, "workspaceFolders", {
				configurable: true,
				value: [{ uri: { scheme: "file", fsPath: root }, name: "workspace", index: 0 }],
			})
			controller = new RooIgnoreController(root)
			await controller.initialize()
			const spawn = mockRipgrepResult("secret.txt")
			const taskStub: Pick<Task, "cwd" | "rooIgnoreController" | "consecutiveMistakeCount" | "say"> = {
				cwd: root,
				rooIgnoreController: controller,
				consecutiveMistakeCount: 0,
				say: vi.fn<Task["say"]>().mockResolvedValue(undefined),
			}
			const task = taskStub as Task
			const cb = {
				askApproval: vi.fn<ToolCallbacks["askApproval"]>().mockResolvedValue(true),
				handleError: vi.fn<ToolCallbacks["handleError"]>().mockResolvedValue(undefined),
				pushToolResult: vi.fn<ToolCallbacks["pushToolResult"]>(),
				toolCallId: "search-ignore",
			} satisfies ToolCallbacks

			await new SearchFilesTool().execute({ path: "data", regex: "needle" }, task, cb)

			if (allowed) {
				expect(cb.handleError).not.toHaveBeenCalled()
				expect(spawn.mock.calls[0][1]?.at(-1)).toBe(realDir)
				expect(cb.pushToolResult.mock.calls[0]?.[0]).toContain("secret needle")
			} else {
				expect(cb.handleError).not.toHaveBeenCalled()
				expect(spawn.mock.calls[0][1]?.at(-1)).toBe(realDir)
				expect(cb.pushToolResult).toHaveBeenCalledExactlyOnceWith("Found 0 results.")
			}
			await new SearchFilesTool().execute({ path: "private", regex: "needle" }, task, cb)
			expect(cb.handleError).toHaveBeenCalledWith(
				"searching files",
				expect.objectContaining({ message: "Search cannot use a linked path below the workspace root." }),
			)
		} finally {
			controller?.dispose()
			await rm(temp, { recursive: true, force: true })
		}
	})

	it.each([
		{ rule: "link/secret.txt", allowed: false },
		{ rule: "data/secret.txt", allowed: false },
		{ rule: "other/", allowed: true },
	])("checks the $rule rule through a linked workspace root", async ({ rule, allowed }) => {
		const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "zoo-search-workspace-link-")))
		const root = path.join(temp, "workspace")
		const physical = path.join(root, "data")
		const alias = path.join(root, "link")
		let controller: RooIgnoreController | undefined
		try {
			await mkdir(physical, { recursive: true })
			await writeFile(path.join(root, ".rooignore"), `${rule}\n`)
			await writeFile(path.join(physical, "secret.txt"), "secret needle")
			await symlink(physical, alias, "junction")
			Object.defineProperty(workspace, "workspaceFolders", {
				configurable: true,
				value: [{ uri: { scheme: "file", fsPath: alias }, name: "linked", index: 0 }],
			})
			controller = new RooIgnoreController(root)
			await controller.initialize()
			const spawn = mockRipgrepResult("secret.txt")
			const taskStub: Pick<Task, "cwd" | "rooIgnoreController" | "consecutiveMistakeCount" | "say"> = {
				cwd: root,
				rooIgnoreController: controller,
				consecutiveMistakeCount: 0,
				say: vi.fn<Task["say"]>().mockResolvedValue(undefined),
			}
			const cb = {
				askApproval: vi.fn<ToolCallbacks["askApproval"]>().mockResolvedValue(true),
				handleError: vi.fn<ToolCallbacks["handleError"]>().mockResolvedValue(undefined),
				pushToolResult: vi.fn<ToolCallbacks["pushToolResult"]>(),
				toolCallId: "search-workspace-link",
			} satisfies ToolCallbacks
			await new SearchFilesTool().execute({ path: "link", regex: "needle" }, taskStub as Task, cb)
			expect(cb.handleError).not.toHaveBeenCalled()
			expect(spawn.mock.calls[0][1]?.at(-1)).toBe(alias)
			if (allowed) {
				expect(cb.pushToolResult.mock.calls[0]?.[0]).toContain("secret needle")
			} else {
				expect(cb.pushToolResult).toHaveBeenCalledExactlyOnceWith("Found 0 results.")
			}
		} finally {
			controller?.dispose()
			await rm(temp, { recursive: true, force: true })
		}
	})

	it("searches allowed files inside a folder ignored by a broad rule", async () => {
		const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "zoo-search-negation-")))
		let controller: RooIgnoreController | undefined
		try {
			await mkdir(path.join(temp, "src"))
			await writeFile(path.join(temp, ".rooignore"), "*\n!*/\n!*.ts\n")
			await writeFile(path.join(temp, "src", "a.ts"), "secret needle")
			Object.defineProperty(workspace, "workspaceFolders", {
				configurable: true,
				value: [{ uri: { scheme: "file", fsPath: temp }, name: "workspace", index: 0 }],
			})
			controller = new RooIgnoreController(temp)
			await controller.initialize()
			expect(controller.validateAccess("src")).toBe(false)
			expect(controller.validateAccess("src/a.ts")).toBe(true)
			const spawn = mockRipgrepResult("a.ts")
			const taskStub: Pick<Task, "cwd" | "rooIgnoreController" | "consecutiveMistakeCount" | "say"> = {
				cwd: temp,
				rooIgnoreController: controller,
				consecutiveMistakeCount: 0,
				say: vi.fn<Task["say"]>().mockResolvedValue(undefined),
			}
			const cb = {
				askApproval: vi.fn<ToolCallbacks["askApproval"]>().mockResolvedValue(true),
				handleError: vi.fn<ToolCallbacks["handleError"]>().mockResolvedValue(undefined),
				pushToolResult: vi.fn<ToolCallbacks["pushToolResult"]>(),
				toolCallId: "search-negation",
			} satisfies ToolCallbacks
			await new SearchFilesTool().execute({ path: "src", regex: "needle" }, taskStub as Task, cb)
			expect(cb.handleError).not.toHaveBeenCalled()
			expect(spawn.mock.calls[0][1]?.at(-1)).toBe(path.join(temp, "src"))
			expect(cb.pushToolResult.mock.calls[0]?.[0]).toContain("secret needle")
		} finally {
			controller?.dispose()
			await rm(temp, { recursive: true, force: true })
		}
	})
})
