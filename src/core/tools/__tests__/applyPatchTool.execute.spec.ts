// npx vitest run core/tools/__tests__/applyPatchTool.execute.spec.ts

import type { MockedFunction } from "vitest"
import fs from "fs/promises"
import path from "node:path"

import { fileExistsAtPath } from "../../../utils/fs"
import { isPathInsideExactWorkspace, isPathOutsideWorkspace } from "../../../utils/pathUtils"
import type { Task } from "../../task/Task"
import { ApplyPatchTool } from "../ApplyPatchTool"
import type { ToolCallbacks } from "../BaseTool"

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn().mockResolvedValue("original file content\n"),
		unlink: vi.fn().mockResolvedValue(undefined),
		mkdir: vi.fn().mockResolvedValue(undefined),
		writeFile: vi.fn().mockResolvedValue(undefined),
	},
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockResolvedValue(true),
}))

vi.mock("../../../utils/pathUtils", () => ({
	isPathOutsideWorkspace: vi.fn().mockReturnValue(false),
	isPathInsideExactWorkspace: vi.fn().mockReturnValue(true),
}))

describe("ApplyPatchTool.execute", () => {
	const mockedFileExistsAtPath = fileExistsAtPath as MockedFunction<typeof fileExistsAtPath>
	const mockedIsPathOutsideWorkspace = isPathOutsideWorkspace as MockedFunction<typeof isPathOutsideWorkspace>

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
	let mockAskApproval: MockedFunction<(...args: unknown[]) => Promise<boolean>>
	let mockHandleError: MockedFunction<(...args: unknown[]) => Promise<void>>
	let mockPushToolResult: MockedFunction<(...args: unknown[]) => void>

	beforeEach(() => {
		vi.clearAllMocks()

		mockedFileExistsAtPath.mockResolvedValue(true)
		mockedIsPathOutsideWorkspace.mockReturnValue(false)
		vi.mocked(isPathInsideExactWorkspace).mockReset().mockReturnValue(true)

		mockTask = {
			cwd: "/workspace/project",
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

	const moveHunk =
		"*** Update File: source.txt\n*** Move to: other-root/target.txt\n@@\n-original file content\n+replacement"
	const deleteHunk = "*** Delete File: removed.txt"
	const destination = "other-root/target.txt"
	const executeMove = (...hunks: string[]) => {
		const editor = {
			open: vi.fn(),
			update: vi.fn(),
			scrollToFirstDiff: vi.fn(),
			revertChanges: vi.fn(),
			saveDirectly: vi.fn(),
			pushToolWriteResult: vi.fn().mockResolvedValue("move result"),
			reset: vi.fn(),
		}
		const files = { trackFileContext: vi.fn() }
		// The tool only uses these provider, editor and file-tracking members.
		const task = Object.assign(mockTask, {
			providerRef: { deref: () => undefined },
			diffViewProvider: editor,
			fileContextTracker: files,
		}) as unknown as Task
		const callbacks: ToolCallbacks = {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		}
		const result = tool.execute(
			{ patch: ["*** Begin Patch", ...hunks, "*** End Patch"].join("\n") },
			task,
			callbacks,
		)
		return { result, task, editor, files }
	}

	it.each(["ignored", "protected", "outside"])(
		"rejects a move before an earlier deletion when the destination is %s",
		async (policy) => {
			vi.mocked(mockTask.rooIgnoreController!.validateAccess).mockImplementation(
				(file) => policy !== "ignored" || file !== destination,
			)
			vi.mocked(mockTask.rooProtectedController!.isWriteProtected).mockImplementation(
				(file) => policy === "protected" && file === destination,
			)
			mockedIsPathOutsideWorkspace.mockImplementation(
				(file) => policy === "outside" && file === path.resolve(mockTask.cwd, destination),
			)

			const { result, editor } = executeMove(deleteHunk, moveHunk)
			await result

			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining(destination))
			expect(mockAskApproval).not.toHaveBeenCalled()
			expect(editor.open).not.toHaveBeenCalled()
			expect(fs.unlink).not.toHaveBeenCalled()
			expect(fs.writeFile).not.toHaveBeenCalled()
		},
	)

	it("keeps the source editor untouched and stops if move policy changes while approval is pending", async () => {
		let enterApproval!: () => void
		const entered = new Promise<void>((resolve) => {
			enterApproval = resolve
		})
		let resolveApproval!: (approved: boolean) => void
		const approval = new Promise<boolean>((resolve) => {
			resolveApproval = resolve
		})
		mockAskApproval.mockImplementationOnce(() => {
			enterApproval()
			return approval
		})
		const { result, editor } = executeMove(moveHunk, deleteHunk)
		await Promise.race([
			entered,
			result.then(() => {
				throw new Error("Move finished before approval")
			}),
		])
		expect(editor.open).not.toHaveBeenCalled()
		expect(editor.update).not.toHaveBeenCalled()
		expect(fs.writeFile).not.toHaveBeenCalled()
		vi.mocked(isPathInsideExactWorkspace).mockReturnValueOnce(false)
		resolveApproval(true)
		await result
		expect(mockPushToolResult).toHaveBeenCalledWith(
			expect.stringContaining("outside workspace: other-root/target.txt"),
		)
		expect(editor.reset).toHaveBeenCalledOnce()
		expect(fs.unlink).not.toHaveBeenCalled()
		expect(fs.writeFile).not.toHaveBeenCalled()
	})

	it.each(["outside entry", "different root spelling"])(
		"asks for outside approval for a move source with %s",
		async (reason) => {
			const source = path.resolve(mockTask.cwd, "source.txt")
			if (reason === "outside entry") {
				mockedIsPathOutsideWorkspace.mockImplementation(
					(file, operation) => file === source && operation === "remove-entry",
				)
			} else {
				vi.mocked(isPathInsideExactWorkspace).mockImplementation((file) => file !== source)
			}
			mockAskApproval.mockResolvedValueOnce(false)

			const { result, editor } = executeMove(moveHunk)
			await result
			expect(mockAskApproval).toHaveBeenCalledOnce()
			expect(JSON.parse(String(mockAskApproval.mock.calls[0][1]))).toMatchObject({ isOutsideWorkspace: true })
			expect(fs.writeFile).not.toHaveBeenCalled()
			expect(fs.unlink).not.toHaveBeenCalled()
			expect(editor.open).not.toHaveBeenCalled()
		},
	)

	it("writes an eligible move and reports its destination", async () => {
		const { result, task, editor } = executeMove(moveHunk)
		await result
		expect(fs.writeFile).toHaveBeenCalledWith(
			path.resolve(task.cwd, "other-root/target.txt"),
			"replacement\n",
			"utf8",
		)
		expect(fs.unlink).toHaveBeenCalledWith(path.resolve(task.cwd, "source.txt"))
		expect(editor.pushToolWriteResult).toHaveBeenCalledWith(task, task.cwd, false, "other-root/target.txt")
		expect(mockPushToolResult).toHaveBeenCalledWith("move result")
		expect(editor.open).not.toHaveBeenCalled()
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("reports an incomplete move and leaves later patch entries alone", async () => {
		vi.mocked(fs.unlink).mockRejectedValueOnce(new Error("source still in use"))
		const { result, task, editor, files } = executeMove(moveHunk, deleteHunk)
		await result
		expect(fs.writeFile).toHaveBeenCalledWith(
			path.resolve(task.cwd, "other-root/target.txt"),
			"replacement\n",
			"utf8",
		)
		expect(fs.unlink).toHaveBeenCalledExactlyOnceWith(path.resolve(task.cwd, "source.txt"))
		expect(files.trackFileContext).toHaveBeenCalledExactlyOnceWith("other-root/target.txt", "roo_edited")
		expect(task.didEditFile).toBe(true)
		expect(mockHandleError).toHaveBeenCalledWith(
			"apply patch",
			expect.objectContaining({
				message:
					"Wrote 'other-root/target.txt' but could not delete the source 'source.txt'. The move is incomplete.",
			}),
		)
		expect(editor.pushToolWriteResult).not.toHaveBeenCalled()
		expect(editor.reset).toHaveBeenCalledOnce()
	})

	it("checks ignore rules before reading a patch source", async () => {
		vi.mocked(mockTask.rooIgnoreController!.validateAccess).mockReturnValueOnce(false)
		await tool.execute(
			{ patch: "*** Begin Patch\n*** Update File: src/old.ts\n@@\n-old\n+new\n*** End Patch" },
			mockTask as Task,
			{
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			},
		)
		expect(fs.readFile).not.toHaveBeenCalled()
		expect(mockAskApproval).not.toHaveBeenCalled()
		expect(mockTask.say).toHaveBeenCalledWith("rooignore_error", "src/old.ts")
	})

	it("requests outside approval for deletion of an outside entry", async () => {
		mockedIsPathOutsideWorkspace.mockImplementation((_file, operation) => operation === "remove-entry")
		mockAskApproval.mockResolvedValueOnce(false)
		await tool.execute(
			{ patch: "*** Begin Patch\n*** Delete File: src/obsolete.ts\n*** End Patch" },
			mockTask as Task,
			{
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-tool-call-id",
			},
		)
		expect(JSON.parse(String(mockAskApproval.mock.calls[0][1]))).toMatchObject({ isOutsideWorkspace: true })
		expect(fs.unlink).not.toHaveBeenCalled()
	})

	it("deletes the file and records no local tool usage on success", async () => {
		const patch = `*** Begin Patch
*** Delete File: src/obsolete.ts
*** End Patch`

		await tool.execute({ patch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		expect(mockAskApproval).toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Successfully deleted"))
		expect(mockTask.didEditFile).toBe(true)
		expect(mockHandleError).not.toHaveBeenCalled()

		// Usage is recorded once at the central presentAssistantMessage
		// attribution point, not locally by the handler.
		expect(mockTask.recordToolUsage).not.toHaveBeenCalled()
		expect(mockTask.recordToolError).not.toHaveBeenCalled()
	})
})
