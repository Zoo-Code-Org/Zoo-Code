// npx vitest run core/tools/__tests__/applyPatchTool.move.spec.ts

import type { MockedFunction } from "vitest"
import fs from "fs/promises"
import path from "node:path"

import { fileExistsAtPath } from "../../../utils/fs"
import { isPathInsideExactWorkspace, isPathOutsideWorkspace } from "../../../utils/pathUtils"
import type { Task } from "../../task/Task"
import { AskIgnoredError } from "../../task/AskIgnoredError"
import { ApplyPatchTool } from "../ApplyPatchTool"
import type { ToolCallbacks } from "../BaseTool"

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn().mockResolvedValue("original file content\n"),
		unlink: vi.fn().mockResolvedValue(undefined),
		mkdir: vi.fn().mockResolvedValue(undefined),
		writeFile: vi.fn().mockResolvedValue(undefined),
		stat: vi.fn().mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" })),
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
			// Task exposes concrete controllers. These doubles implement only validateAccess and isWriteProtected.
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
	const addHunk = "*** Add File: created.txt\n+first"
	const destination = "other-root/target.txt"
	const executeMove = (...hunks: string[]) => {
		const editor = {
			isEditing: false,
			open: vi.fn(async (_path: string, _owner: symbol) => {
				editor.isEditing = true
			}),
			update: vi.fn(),
			scrollToFirstDiff: vi.fn(),
			revertChanges: vi.fn(),
			saveDirectly: vi.fn(),
			saveChanges: vi.fn(),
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

	it.each(["source.txt", "other-root/../source.txt", "other-root/target.txt"])(
		"stops before a move to the same file via %s",
		async (target) => {
			const identity = { dev: 2n, ino: 12n }
			// Move validation reads only the device and inode from bigint stats.
			vi.mocked(fs.stat).mockResolvedValue(identity as Awaited<ReturnType<typeof fs.stat>>)
			try {
				const { result } = executeMove(moveHunk.replace(destination, target))
				await result
				expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("same file as the source"))
				expect(mockAskApproval).not.toHaveBeenCalled()
				expect(fs.writeFile).not.toHaveBeenCalled()
				expect(fs.unlink).not.toHaveBeenCalled()
			} finally {
				vi.mocked(fs.stat).mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }))
			}
		},
	)
	it("rejects a destination that becomes a source alias during approval", async () => {
		mockAskApproval.mockImplementationOnce(async () => {
			const stats = { dev: 7n, ino: 15n }
			// Delivery checks only the two bigint file identifiers.
			vi.mocked(fs.stat)
				.mockResolvedValueOnce(stats as Awaited<ReturnType<typeof fs.stat>>)
				.mockResolvedValueOnce(stats as Awaited<ReturnType<typeof fs.stat>>)
			return true
		})
		const { result, editor } = executeMove(moveHunk)
		await result
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("same file as the source"))
		expect(editor.saveDirectly).not.toHaveBeenCalled()
		expect(fs.writeFile).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
	})
	it.each(["create", "update"] as const)("cleans up a superseded %s preview without saving", async (kind) => {
		const update = moveHunk.replace("*** Move to: " + destination + "\n", "")
		const creation = kind === "create"
		mockedFileExistsAtPath.mockResolvedValueOnce(!creation)
		mockAskApproval.mockRejectedValueOnce(new AskIgnoredError("replaced"))
		const { result, editor } = executeMove(creation ? addHunk : update, deleteHunk)
		await result
		expect(mockAskApproval).toHaveBeenCalledOnce()
		expect(editor.open).toHaveBeenCalledExactlyOnceWith(creation ? "created.txt" : "source.txt", expect.any(Symbol))
		expect(editor.update).toHaveBeenCalledOnce()
		expect(editor.revertChanges).toHaveBeenCalledExactlyOnceWith(editor.open.mock.calls[0][1])
		expect(editor.reset).not.toHaveBeenCalled()
		expect(editor.saveChanges).not.toHaveBeenCalled()
		expect(editor.saveDirectly).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
		expect(mockPushToolResult).not.toHaveBeenCalled()
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("reports only completed paths when a later approval is superseded", async () => {
		mockedFileExistsAtPath.mockResolvedValueOnce(false)
		mockAskApproval.mockResolvedValueOnce(true).mockRejectedValueOnce(new AskIgnoredError("superseded"))
		const { result } = executeMove(addHunk, moveHunk, deleteHunk)
		await result
		expect(mockHandleError).not.toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledTimes(1)
		expect(mockPushToolResult).toHaveBeenCalledWith('Earlier changes already applied: ["created.txt"]')
		expect(fs.writeFile).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
	})

	it("keeps supersession silent if the first approval is replaced", async () => {
		mockAskApproval.mockRejectedValueOnce(new AskIgnoredError())
		const { result, editor } = executeMove(moveHunk)
		await result
		expect(editor.open).not.toHaveBeenCalled()
		expect(editor.reset).not.toHaveBeenCalled()
		expect(mockHandleError).not.toHaveBeenCalled()
		expect(mockPushToolResult).not.toHaveBeenCalled()
		expect(fs.writeFile).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
	})

	it("records an incomplete move if the source becomes ignored during the destination write", async () => {
		vi.mocked(fs.writeFile).mockImplementationOnce(async () => {
			vi.mocked(mockTask.rooIgnoreController!.validateAccess).mockImplementation((file) => file !== "source.txt")
		})
		const { result, task, files, editor } = executeMove(moveHunk, deleteHunk)
		await result
		expect(fs.writeFile).toHaveBeenCalledOnce()
		expect(fs.unlink).not.toHaveBeenCalled()
		expect(task.didEditFile).toBe(true)
		expect(files.trackFileContext).toHaveBeenCalledExactlyOnceWith(destination, "roo_edited")
		expect(task.say).toHaveBeenCalledWith("rooignore_error", "source.txt")
		expect(mockPushToolResult).toHaveBeenCalledTimes(1)
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("The move is incomplete."))
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining('["other-root/target.txt"]'))
		expect(mockHandleError).not.toHaveBeenCalled()
		expect(editor.reset).toHaveBeenCalledOnce()
	})

	it("stops before writing when approval changes source ignore rules", async () => {
		mockAskApproval.mockImplementationOnce(async () => {
			vi.mocked(mockTask.rooIgnoreController!.validateAccess).mockImplementation((file) => file !== "source.txt")
			return true
		})
		const { result, editor } = executeMove(moveHunk, deleteHunk)
		await result
		expect(mockTask.say).toHaveBeenCalledWith("rooignore_error", "source.txt")
		expect(mockPushToolResult).toHaveBeenCalledTimes(1)
		expect(editor.reset).toHaveBeenCalledOnce()
		expect(editor.saveDirectly).not.toHaveBeenCalled()
		expect(fs.writeFile).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
	})

	it("reports an edit even if tracking fails immediately after saving", async () => {
		mockedFileExistsAtPath.mockResolvedValueOnce(false)
		const { result, editor, files } = executeMove(addHunk, moveHunk)
		files.trackFileContext.mockRejectedValueOnce(new Error("tracking failed"))
		await result
		expect(editor.saveChanges).toHaveBeenCalledOnce()
		expect(mockTask.didEditFile).toBe(true)
		expect(mockPushToolResult).not.toHaveBeenCalled()
		expect(mockHandleError).toHaveBeenCalledWith(
			"apply patch",
			expect.objectContaining({ message: 'tracking failed\nEarlier changes already applied: ["created.txt"]' }),
		)
		expect(fs.writeFile).not.toHaveBeenCalled()
	})

	it("preserves approval feedback and committed files when the next move is declined", async () => {
		mockedFileExistsAtPath.mockResolvedValueOnce(false)
		mockAskApproval.mockResolvedValueOnce(true).mockImplementationOnce(async (...args) => {
			const deliver = args[5]
			if (typeof deliver !== "function") throw new Error("missing denial handler")
			deliver([
				{ type: "text", text: "declined with feedback" },
				{ type: "image", source: "fixture" },
			])
			return false
		})
		const { result } = executeMove(addHunk, moveHunk, deleteHunk)
		await result
		expect(mockPushToolResult).toHaveBeenCalledExactlyOnceWith([
			{ type: "text", text: "declined with feedback" },
			{ type: "image", source: "fixture" },
			{ type: "text", text: 'Earlier changes already applied: ["created.txt"]' },
		])
		expect(mockHandleError).not.toHaveBeenCalled()
		expect(fs.writeFile).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
	})

	it("delivers both successful writes in patch order as one tool result", async () => {
		mockedFileExistsAtPath.mockResolvedValueOnce(false)
		const { result, editor } = executeMove(addHunk, moveHunk)
		editor.pushToolWriteResult.mockResolvedValueOnce("created").mockResolvedValueOnce("moved")
		await result
		expect(mockPushToolResult).toHaveBeenCalledExactlyOnceWith("created\nmoved")
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("includes earlier changes when rules begin ignoring a later source", async () => {
		mockedFileExistsAtPath.mockResolvedValueOnce(false)
		mockAskApproval.mockImplementationOnce(async () => {
			vi.mocked(mockTask.rooIgnoreController!.validateAccess).mockImplementation((file) => file !== "source.txt")
			return true
		})
		const { result, editor } = executeMove(addHunk, moveHunk, deleteHunk)
		await result
		expect(editor.saveChanges).toHaveBeenCalledOnce()
		expect(mockAskApproval).toHaveBeenCalledOnce()
		expect(mockTask.say).toHaveBeenCalledWith("rooignore_error", "source.txt")
		expect(mockTask.say).toHaveBeenCalledWith("error", 'Earlier changes already applied: ["created.txt"]')
		expect(mockPushToolResult).toHaveBeenCalledTimes(1)
		expect(mockPushToolResult).toHaveBeenCalledWith(
			expect.stringContaining('Earlier changes already applied: ["created.txt"]'),
		)
		expect(fs.writeFile).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
	})
	it("lists committed paths when move policy changes after an earlier edit", async () => {
		mockedFileExistsAtPath.mockResolvedValueOnce(false)
		mockAskApproval.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
			vi.mocked(mockTask.rooProtectedController!.isWriteProtected).mockReturnValue(true)
			return true
		})
		const { result, editor } = executeMove(addHunk, moveHunk, deleteHunk)
		await result
		expect(editor.saveChanges).toHaveBeenCalledOnce()
		expect(mockPushToolResult).toHaveBeenCalledTimes(1)
		expect(JSON.parse(String(mockPushToolResult.mock.calls[0][0])).error).toContain(
			'Earlier changes already applied: ["created.txt"]',
		)
		expect(fs.unlink).not.toHaveBeenCalled()
		expect(fs.writeFile).not.toHaveBeenCalled()
	})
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

	it("includes earlier committed edits in the only terminal error when source removal fails", async () => {
		mockedFileExistsAtPath.mockResolvedValueOnce(false)
		vi.mocked(fs.unlink).mockRejectedValueOnce(new Error("source still in use"))
		const { result } = executeMove(addHunk, moveHunk, deleteHunk)
		await result
		expect(mockPushToolResult).not.toHaveBeenCalled()
		expect(mockHandleError).toHaveBeenCalledExactlyOnceWith(
			"apply patch",
			expect.objectContaining({
				message:
					"Wrote 'other-root/target.txt' but could not delete the source 'source.txt'. The move is incomplete." +
					'\nEarlier changes already applied: ["created.txt","other-root/target.txt"]',
			}),
		)
		expect(fs.unlink).toHaveBeenCalledOnce()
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
					"Wrote 'other-root/target.txt' but could not delete the source 'source.txt'. The move is incomplete.\nEarlier changes already applied: [\"other-root/target.txt\"]",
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
})
