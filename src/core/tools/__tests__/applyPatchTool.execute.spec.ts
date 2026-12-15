import fs from "fs/promises"
import os from "os"
import path from "path"

import type { MockedFunction } from "vitest"

import { checkAutoApproval } from "../../auto-approval"
import { baseState } from "../../auto-approval/__tests__/fixtures"
import type { Task } from "../../task/Task"
import { ApplyPatchTool } from "../ApplyPatchTool"
import type { ToolCallbacks } from "../BaseTool"

let workspaceRoot: string

vi.mock("vscode", async (importOriginal) => ({
	...(await importOriginal<typeof import("vscode")>()),
	workspace: {
		get workspaceFolders() {
			return [{ uri: { fsPath: workspaceRoot } }]
		},
	},
}))

describe("ApplyPatchTool.execute deletion", () => {
	let fixture: string

	let tool: ApplyPatchTool
	let mockTask: Pick<
		Task,
		| "cwd"
		| "consecutiveMistakeCount"
		| "recordToolUsage"
		| "recordToolError"
		| "rooIgnoreController"
		| "rooProtectedController"
		| "say"
		| "processQueuedMessages"
		| "didEditFile"
	>
	let mockAskApproval: MockedFunction<ToolCallbacks["askApproval"]>
	let mockHandleError: MockedFunction<(...args: unknown[]) => Promise<void>>
	let mockPushToolResult: MockedFunction<(...args: unknown[]) => void>

	beforeEach(async () => {
		vi.clearAllMocks()

		fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "patch-delete-")))
		workspaceRoot = path.join(fixture, "workspace")
		await fs.mkdir(path.join(workspaceRoot, "src"), { recursive: true })

		mockTask = {
			cwd: workspaceRoot,
			consecutiveMistakeCount: 0,
			recordToolUsage: vi.fn(),
			recordToolError: vi.fn(),
			rooIgnoreController: {
				validateAccess: vi.fn().mockReturnValue(true),
			} as unknown as Task["rooIgnoreController"],
			rooProtectedController: {
				isWriteProtected: vi.fn().mockReturnValue(false),
			} as unknown as Task["rooProtectedController"],
			say: vi.fn().mockResolvedValue(undefined),
			processQueuedMessages: vi.fn(),
			didEditFile: false,
		}

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockHandleError = vi.fn().mockResolvedValue(undefined)
		mockPushToolResult = vi.fn()

		tool = new ApplyPatchTool()
	})

	afterEach(async () => {
		await fs.rm(fixture, { recursive: true, force: true })
	})

	async function requestDeletion(relativePath: string) {
		const patch = `*** Begin Patch
*** Delete File: ${relativePath}
*** End Patch`

		// The deletion path uses only the task members declared in the fixture.
		await tool.execute({ patch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})
	}

	it("deletes the file and records no local tool usage on success", async () => {
		const file = path.join(workspaceRoot, "src", "obsolete.ts")
		await fs.writeFile(file, "old file")
		await requestDeletion("src/obsolete.ts")
		await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" })

		expect(mockAskApproval).toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Successfully deleted"))
		expect(mockTask.didEditFile).toBe(true)
		expect(mockHandleError).not.toHaveBeenCalled()

		// Usage is recorded once at the central presentAssistantMessage
		// attribution point, not locally by the handler.
		expect(mockTask.recordToolUsage).not.toHaveBeenCalled()
		expect(mockTask.recordToolError).not.toHaveBeenCalled()
	})

	it("uses the resolved entry for outside approval and write allowlists", async () => {
		const otherDirectory = path.join(fixture, "workspace-other")
		await fs.mkdir(otherDirectory)
		const file = path.join(otherDirectory, "notes.txt")
		await fs.writeFile(file, "keep")
		await fs.symlink(otherDirectory, path.join(workspaceRoot, "alias"), "junction")
		mockAskApproval.mockResolvedValue(false)

		await requestDeletion("alias/notes.txt")

		const [ask, text, , isProtected, context] = mockAskApproval.mock.calls[0]
		const state = { ...baseState, alwaysAllowWrite: true, allowedWriteFiles: ["alias/**"] }
		const input = { cwd: workspaceRoot, ask, text, isProtected, fileTargets: context?.fileTargets }
		expect(JSON.parse(text ?? "{}")).toMatchObject({ path: file, isOutsideWorkspace: true })
		expect(context?.fileTargets).toEqual([{ absolutePath: file, isOutsideWorkspace: true }])
		await expect(checkAutoApproval({ ...input, state })).resolves.toEqual({ decision: "ask" })
		await expect(
			checkAutoApproval({ ...input, state: { ...state, alwaysAllowWriteOutsideWorkspace: true } }),
		).resolves.toEqual({ decision: "approve" })
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
	})

	it("stops when the approved parent directory is replaced", async () => {
		const parent = path.join(workspaceRoot, "src")
		const file = path.join(parent, "notes.txt")
		await fs.writeFile(file, "original")
		mockAskApproval.mockImplementation(async () => {
			await fs.rename(parent, path.join(workspaceRoot, "previous-src"))
			await fs.mkdir(parent)
			await fs.writeFile(file, "replacement")
			return true
		})

		await requestDeletion("src/notes.txt")

		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("parent changed during approval"))
		await expect(fs.readFile(file, "utf8")).resolves.toBe("replacement")
		expect(mockTask.didEditFile).toBe(false)
	})

	it.skipIf(process.platform === "win32")("removes a final symlink without removing its referent", async () => {
		const file = path.join(fixture, "notes.txt")
		const link = path.join(workspaceRoot, "notes.txt")
		await fs.writeFile(file, "keep")
		await fs.symlink(file, link)
		await requestDeletion("notes.txt")
		expect(mockAskApproval.mock.calls[0][4]?.fileTargets).toEqual([
			{ absolutePath: link, isOutsideWorkspace: false },
		])
		await expect(fs.lstat(link)).rejects.toMatchObject({ code: "ENOENT" })
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
	})
})
