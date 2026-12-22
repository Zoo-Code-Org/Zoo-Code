// npx vitest run core/tools/__tests__/applyPatchTool.execute.spec.ts

import { constants, type BigIntStats } from "fs"
import fs, { type FileHandle } from "fs/promises"
import path from "path"
import { tmpdir } from "node:os"

import type { MockedFunction } from "vitest"

import { DiffViewProvider } from "../../../integrations/editor/DiffViewProvider"
import { fileExistsAtPath } from "../../../utils/fs"
import { isPathInsideExactWorkspace, isPathOutsideWorkspace } from "../../../utils/pathUtils"
import type { Task } from "../../task/Task"
import { ApplyPatchTool } from "../ApplyPatchTool"

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn().mockResolvedValue("original file content\n"),
		unlink: vi.fn().mockResolvedValue(undefined),
		open: vi.fn(),
		lstat: vi.fn(),
		mkdir: vi.fn(),
		stat: vi.fn(),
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

	const destinationStat = { dev: 1n, ino: 2n, isFile: () => true } as BigIntStats
	const missing = Object.assign(new Error("missing"), { code: "ENOENT" })
	const destinationHandle = {
		stat: vi.fn().mockResolvedValue(destinationStat),
		writeFile: vi.fn(),
		truncate: vi.fn(),
		close: vi.fn(),
	} satisfies Pick<FileHandle, "stat" | "writeFile" | "truncate" | "close">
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
	> & {
		diffViewProvider: Pick<
			Task["diffViewProvider"],
			| "open"
			| "update"
			| "scrollToFirstDiff"
			| "revertChanges"
			| "reset"
			| "pushToolWriteResult"
			| "userEdits"
			| "newProblemsMessage"
		>
		providerRef: Pick<Task["providerRef"], "deref">
		fileContextTracker: Pick<Task["fileContextTracker"], "trackFileContext">
	}
	let mockAskApproval: MockedFunction<(...args: unknown[]) => Promise<boolean>>
	let mockHandleError: MockedFunction<(...args: unknown[]) => Promise<void>>
	let mockPushToolResult: MockedFunction<(...args: unknown[]) => void>

	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(fs.open)
			.mockReset()
			.mockResolvedValue(
				// The double supplies the file handle operations used by the patch writer.
				destinationHandle as unknown as FileHandle,
			)
		vi.mocked(fs.lstat).mockReset().mockRejectedValueOnce(missing).mockResolvedValue(destinationStat)
		destinationHandle.stat.mockReset().mockResolvedValue(destinationStat)
		vi.mocked(fs.unlink).mockReset().mockResolvedValue(undefined)
		vi.mocked(fs.stat)
			.mockReset()
			.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }))

		mockedFileExistsAtPath.mockResolvedValue(true)
		mockedIsPathOutsideWorkspace.mockReturnValue(false)
		vi.mocked(isPathInsideExactWorkspace).mockReturnValue(true)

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
			diffViewProvider: {
				open: vi.fn<() => Promise<void>>(),
				update: vi.fn<() => Promise<void>>(),
				scrollToFirstDiff: vi.fn(),
				revertChanges: vi.fn<() => Promise<void>>(),
				reset: vi.fn<() => Promise<void>>(),
				pushToolWriteResult: DiffViewProvider.prototype.pushToolWriteResult,
			},
			providerRef: { deref: () => undefined },
			fileContextTracker: { trackFileContext: vi.fn<Task["fileContextTracker"]["trackFileContext"]>() },
		}

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockHandleError = vi.fn().mockResolvedValue(undefined)
		mockPushToolResult = vi.fn()

		tool = new ApplyPatchTool()
	})

	const patchMove = `*** Begin Patch
*** Update File: src/old.ts
*** Move to: other/new.ts
@@
-original file content
+updated file content
*** End Patch`

	async function runPatch(patch: string) {
		await tool.execute({ patch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})
	}

	it("rejects an ignored source before reading it to prepare the patch", async () => {
		vi.mocked(mockTask.rooIgnoreController!.validateAccess).mockImplementation((file) => file !== "src/old.ts")
		await runPatch(patchMove)

		expect(mockTask.say).toHaveBeenCalledWith("rooignore_error", "src/old.ts")
		expect(fs.readFile).not.toHaveBeenCalled()
		expect(mockAskApproval).not.toHaveBeenCalled()
	})

	it.each(["ignored", "protected", "outside"] as const)(
		"leaves the source editor alone when a move has an %s destination",
		async (reason) => {
			const steps: string[] = []
			const preview = mockTask.diffViewProvider
			vi.mocked(preview.update).mockImplementation(async () => {
				steps.push("preview")
			})
			vi.mocked(preview.revertChanges).mockImplementation(async () => {
				steps.push("revert")
			})
			vi.mocked(preview.reset).mockImplementation(async () => {
				steps.push("reset")
			})
			mockAskApproval.mockImplementation(async () => {
				steps.push("approve")
				if (reason === "ignored") {
					vi.mocked(mockTask.rooIgnoreController!.validateAccess).mockReturnValue(false)
				} else if (reason === "protected") {
					vi.mocked(mockTask.rooProtectedController!.isWriteProtected).mockReturnValue(true)
				} else {
					mockedIsPathOutsideWorkspace.mockReturnValue(true)
				}
				return true
			})

			await runPatch(patchMove)

			expect(steps).toEqual(["approve", "reset"])
			expect(preview.open).not.toHaveBeenCalled()
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("other/new.ts"))
			expect(fs.open).not.toHaveBeenCalled()
			expect(fs.unlink).not.toHaveBeenCalled()
			expect(mockTask.didEditFile).toBe(false)
			expect(mockHandleError).not.toHaveBeenCalled()
		},
	)

	it("does not preview or write a move while waiting for approval or after rejection", async () => {
		let resolveApproval!: (approved: boolean) => void
		mockAskApproval.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveApproval = resolve
			}),
		)
		const execution = runPatch(patchMove)
		try {
			await vi.waitFor(() => expect(mockAskApproval).toHaveBeenCalledOnce())
			expect(mockTask.diffViewProvider.open).not.toHaveBeenCalled()
			expect(fs.open).not.toHaveBeenCalled()
			expect(fs.unlink).not.toHaveBeenCalled()
			expect(mockPushToolResult).not.toHaveBeenCalled()
		} finally {
			resolveApproval(false)
			await execution
		}
		expect(mockTask.diffViewProvider.reset).toHaveBeenCalledOnce()
		expect(mockPushToolResult).toHaveBeenCalledWith("Changes were rejected by the user.")
		expect(fs.open).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
	})

	it("keeps move paths on the exact workspace boundary when native resolution would allow them", async () => {
		vi.mocked(isPathInsideExactWorkspace).mockReturnValue(false)
		await runPatch(patchMove)

		const approval = mockAskApproval.mock.calls[0][1]
		expect(JSON.parse(String(approval))).toMatchObject({ isOutsideWorkspace: true })
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("path outside workspace"))
		expect(fs.stat).not.toHaveBeenCalled()
		expect(fs.open).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
	})

	it.each([true, false])("checks filesystem identity for an existing move destination (alias: %s)", async (alias) => {
		const disk = await vi.importActual<typeof fs>("fs/promises")
		const fixture = await disk.mkdtemp(path.join(tmpdir(), "zoo-apply-patch-move-"))
		try {
			mockTask = { ...mockTask, cwd: fixture }
			const source = path.join(fixture, "src", "old.ts")
			const target = path.join(fixture, "other", "new.ts")
			await Promise.all([disk.mkdir(path.dirname(source)), disk.mkdir(path.dirname(target))])
			await disk.writeFile(source, "original file content\n")
			if (alias) {
				await disk.link(source, target)
			} else {
				await disk.writeFile(target, "previous contents that are longer than the new content\n")
			}
			vi.mocked(fs.stat).mockImplementation(disk.stat)
			vi.mocked(fs.lstat).mockReset().mockImplementation(disk.lstat)
			vi.mocked(fs.open).mockImplementationOnce(disk.open)
			vi.mocked(fs.unlink).mockImplementationOnce(disk.unlink)
			await runPatch(patchMove)

			expect(mockAskApproval).toHaveBeenCalledOnce()
			if (alias) {
				expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("same file"))
				expect(fs.mkdir).not.toHaveBeenCalled()
				expect(fs.open).not.toHaveBeenCalled()
				expect(fs.unlink).not.toHaveBeenCalled()
				expect(await disk.readFile(source, "utf8")).toBe("original file content\n")
				expect(mockTask.didEditFile).toBe(false)
			} else {
				expect(await disk.readFile(target, "utf8")).toBe("updated file content\n")
				await expect(disk.stat(source)).rejects.toMatchObject({ code: "ENOENT" })
				expect(JSON.parse(String(mockPushToolResult.mock.calls[0][0]))).toMatchObject({
					path: "other/new.ts",
					operation: "modified",
				})
			}
		} finally {
			await disk.rm(fixture, { recursive: true, force: true })
		}
	})

	it("leaves both paths unchanged if destination identity cannot be read", async () => {
		const error = Object.assign(new Error("Cannot stat destination"), { code: "EACCES" })
		vi.mocked(fs.lstat).mockReset().mockRejectedValueOnce(error)
		await runPatch(patchMove)

		expect(mockHandleError).toHaveBeenCalledWith("apply patch", error)
		expect(fs.open).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
		expect(mockTask.didEditFile).toBe(false)
	})

	it("writes an approved move without editing the source preview", async () => {
		const source = path.resolve(mockTask.cwd, "src/old.ts")
		const target = path.resolve(mockTask.cwd, "other/new.ts")
		mockTask.diffViewProvider.userEdits = "previous user edits"
		mockTask.diffViewProvider.newProblemsMessage = "previous diagnostics"
		await runPatch(patchMove)

		expect(mockTask.diffViewProvider.open).not.toHaveBeenCalled()
		expect(fs.open).toHaveBeenCalledExactlyOnceWith(target, "wx")
		expect(destinationHandle.writeFile).toHaveBeenCalledExactlyOnceWith("updated file content\n", "utf8")
		expect(fs.unlink).toHaveBeenCalledWith(source)
		expect(destinationHandle.writeFile.mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(fs.unlink).mock.invocationCallOrder[0],
		)
		expect(mockTask.didEditFile).toBe(true)
		expect(mockHandleError).not.toHaveBeenCalled()
		const result = JSON.parse(mockPushToolResult.mock.calls[0][0] as string)
		expect(result).toMatchObject({ path: "other/new.ts", operation: "modified" })
		expect(result).not.toHaveProperty("user_edits")
		expect(result).not.toHaveProperty("problems")
	})

	it("preserves the source when exclusive creation finds a new destination", async () => {
		const collision = Object.assign(new Error("destination exists"), { code: "EEXIST" })
		vi.mocked(fs.open).mockRejectedValueOnce(collision)
		await runPatch(patchMove)

		expect(fs.open).toHaveBeenCalledExactlyOnceWith(path.resolve(mockTask.cwd, "other/new.ts"), "wx")
		expect(destinationHandle.writeFile).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
		expect(mockHandleError).toHaveBeenCalledExactlyOnceWith("apply patch", collision)
	})

	it("does not open a non-regular destination", async () => {
		vi.mocked(fs.lstat)
			.mockReset()
			.mockResolvedValueOnce({ ...destinationStat, isFile: () => false })
		await runPatch(patchMove)

		expect(fs.open).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
		expect(mockHandleError).toHaveBeenCalledWith(
			"apply patch",
			expect.objectContaining({
				message: expect.stringContaining("regular file"),
			}),
		)
	})

	it("does not modify a different file opened after destination validation", async () => {
		vi.mocked(fs.lstat).mockReset().mockResolvedValueOnce(destinationStat)
		vi.mocked(fs.stat)
			.mockReset()
			.mockResolvedValueOnce({ ...destinationStat, ino: 1n })
		destinationHandle.stat.mockResolvedValueOnce({ ...destinationStat, ino: 3n })
		await runPatch(patchMove)

		expect(fs.open).toHaveBeenCalledExactlyOnceWith(path.resolve(mockTask.cwd, "other/new.ts"), constants.O_WRONLY)
		expect(destinationHandle.writeFile).not.toHaveBeenCalled()
		expect(destinationHandle.truncate).not.toHaveBeenCalled()
		expect(destinationHandle.close).toHaveBeenCalledOnce()
		expect(fs.unlink).not.toHaveBeenCalled()
		expect(mockHandleError).toHaveBeenCalledWith(
			"apply patch",
			expect.objectContaining({
				message: expect.stringContaining("changed before writing"),
			}),
		)
	})

	it("truncates only the verified destination before writing and reports write failure", async () => {
		const failure = new Error("disk full")
		vi.mocked(fs.lstat).mockReset().mockResolvedValueOnce(destinationStat)
		vi.mocked(fs.stat)
			.mockReset()
			.mockResolvedValueOnce({ ...destinationStat, ino: 1n })
		destinationHandle.writeFile.mockRejectedValueOnce(failure)
		await runPatch(patchMove)

		expect(fs.open).toHaveBeenCalledExactlyOnceWith(path.resolve(mockTask.cwd, "other/new.ts"), constants.O_WRONLY)
		expect(destinationHandle.truncate).toHaveBeenCalledExactlyOnceWith(0)
		expect(destinationHandle.truncate.mock.invocationCallOrder[0]).toBeLessThan(
			destinationHandle.writeFile.mock.invocationCallOrder[0],
		)
		expect(destinationHandle.close).toHaveBeenCalledOnce()
		expect(fs.unlink).not.toHaveBeenCalled()
		expect(mockHandleError).toHaveBeenCalledWith(
			"apply patch",
			expect.objectContaining({ message: expect.stringContaining("The source was kept"), cause: failure }),
		)
	})

	it("keeps the source when the written destination is replaced", async () => {
		vi.mocked(fs.lstat)
			.mockReset()
			.mockRejectedValueOnce(missing)
			.mockResolvedValueOnce({
				...destinationStat,
				ino: 3n,
			})
		await runPatch(patchMove)

		expect(destinationHandle.writeFile).toHaveBeenCalledOnce()
		expect(fs.unlink).not.toHaveBeenCalled()
		expect(mockPushToolResult).not.toHaveBeenCalled()
		expect(mockHandleError).toHaveBeenCalledWith(
			"apply patch",
			expect.objectContaining({
				cause: expect.objectContaining({ message: expect.stringContaining("changed after writing") }),
			}),
		)
	})

	it("reports a partial move and stops the patch if source deletion fails", async () => {
		const source = path.resolve(mockTask.cwd, "src/old.ts")
		const target = path.resolve(mockTask.cwd, "other/new.ts")
		const deletionError = Object.assign(new Error("access denied"), { code: "EACCES" })
		vi.mocked(fs.unlink).mockRejectedValueOnce(deletionError)
		const patch = patchMove.replace("*** End Patch", "*** Delete File: src/later.ts\n*** End Patch")

		await runPatch(patch)

		expect(fs.open).toHaveBeenCalledExactlyOnceWith(target, "wx")
		expect(destinationHandle.writeFile).toHaveBeenCalledExactlyOnceWith("updated file content\n", "utf8")
		expect(fs.unlink).toHaveBeenCalledExactlyOnceWith(source)
		expect(mockTask.didEditFile).toBe(true)
		expect(mockTask.fileContextTracker.trackFileContext).toHaveBeenCalledExactlyOnceWith(
			"other/new.ts",
			"roo_edited",
		)
		expect(mockHandleError).toHaveBeenCalledExactlyOnceWith(
			"apply patch",
			expect.objectContaining({
				message: "Wrote 'other/new.ts' but could not delete the source 'src/old.ts'. The move is incomplete.",
				cause: deletionError,
			}),
		)
		expect(mockPushToolResult).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.reset).toHaveBeenCalledOnce()
	})

	it("requests outside-workspace approval for an outside directory entry", async () => {
		const file = path.resolve(mockTask.cwd, "src/obsolete.ts")
		mockedIsPathOutsideWorkspace.mockImplementation(
			(candidate, operation) => candidate === file && operation === "remove-entry",
		)
		mockAskApproval.mockResolvedValueOnce(false)
		await runPatch(`*** Begin Patch
*** Delete File: src/obsolete.ts
*** End Patch`)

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
