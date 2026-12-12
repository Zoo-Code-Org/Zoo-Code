// npx vitest run core/tools/__tests__/applyPatchTool.execute.spec.ts

import path from "path"

import type { MockedFunction } from "vitest"

import { fileExistsAtPath } from "../../../utils/fs"
import { isPathOutsideWorkspace } from "../../../utils/pathUtils"
import type { Task } from "../../task/Task"
import { ApplyPatchTool } from "../ApplyPatchTool"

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
}))

describe("ApplyPatchTool.execute - delete file success path", () => {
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

describe("ApplyPatchTool.execute - update file approval naming", () => {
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
		| "diffViewProvider"
		| "providerRef"
		| "fileContextTracker"
	>
	let mockAskApproval: MockedFunction<(...args: unknown[]) => Promise<boolean>>
	let mockHandleError: MockedFunction<(...args: unknown[]) => Promise<void>>
	let mockPushToolResult: MockedFunction<(...args: unknown[]) => void>

	beforeEach(() => {
		vi.clearAllMocks()

		mockedFileExistsAtPath.mockResolvedValue(true)
		mockedIsPathOutsideWorkspace.mockReturnValue(false)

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
				editType: undefined,
				originalContent: undefined,
				open: vi.fn().mockResolvedValue(undefined),
				update: vi.fn().mockResolvedValue(undefined),
				scrollToFirstDiff: vi.fn(),
				revertChanges: vi.fn().mockResolvedValue(undefined),
				reset: vi.fn().mockResolvedValue(undefined),
				saveChanges: vi.fn().mockResolvedValue(undefined),
				saveDirectly: vi.fn().mockResolvedValue(undefined),
				pushToolWriteResult: vi.fn().mockResolvedValue("write result"),
			} as unknown as Task["diffViewProvider"],
			providerRef: {
				deref: vi.fn().mockReturnValue(undefined),
			} as unknown as Task["providerRef"],
			fileContextTracker: {
				trackFileContext: vi.fn().mockResolvedValue(undefined),
			} as unknown as Task["fileContextTracker"],
		}

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockHandleError = vi.fn().mockResolvedValue(undefined)
		mockPushToolResult = vi.fn()

		tool = new ApplyPatchTool()
	})

	it("names the source and the destination in the approval message and targets both files", async () => {
		const patch = `*** Begin Patch
*** Update File: drafts/note.md
*** Move to: src/app.ts
@@
-original file content
+new file content
*** End Patch`

		await tool.execute({ patch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		expect(mockHandleError).not.toHaveBeenCalled()
		expect(mockAskApproval).toHaveBeenCalledTimes(1)

		const message = JSON.parse(mockAskApproval.mock.calls[0][1] as string)
		expect(message.path).toBe("drafts/note.md")
		expect(message.movePath).toBe("src/app.ts")

		const context = mockAskApproval.mock.calls[0][4] as
			{ fileTargets?: { absolutePath: string; isOutsideWorkspace: boolean }[] } | undefined
		expect(context?.fileTargets).toHaveLength(2)
		// Compute the expected paths with the same resolver, so the assertions hold on every platform.
		expect(context?.fileTargets?.[0]).toEqual({
			absolutePath: path.resolve("/workspace/project", "drafts/note.md"),
			isOutsideWorkspace: false,
		})
		expect(context?.fileTargets?.[1]).toEqual({
			absolutePath: path.resolve("/workspace/project", "src/app.ts"),
			isOutsideWorkspace: false,
		})
	})

	it("names one file and passes no targets when the update does not move the file", async () => {
		const patch = `*** Begin Patch
*** Update File: drafts/note.md
@@
-original file content
+new file content
*** End Patch`

		await tool.execute({ patch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		expect(mockHandleError).not.toHaveBeenCalled()
		expect(mockAskApproval).toHaveBeenCalledTimes(1)

		const message = JSON.parse(mockAskApproval.mock.calls[0][1] as string)
		expect(message.path).toBe("drafts/note.md")
		expect(message.movePath).toBeUndefined()

		const context = mockAskApproval.mock.calls[0][4]
		expect(context).toBeUndefined()
	})
})

describe("ApplyPatchTool.execute - move destination validation before prompt", () => {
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
		| "finalizePartialToolAsk"
		| "processQueuedMessages"
		| "didEditFile"
		| "diffViewProvider"
		| "providerRef"
		| "fileContextTracker"
	>
	let mockAskApproval: MockedFunction<(...args: unknown[]) => Promise<boolean>>
	let mockHandleError: MockedFunction<(...args: unknown[]) => Promise<void>>
	let mockPushToolResult: MockedFunction<(...args: unknown[]) => void>

	const movePatch = `*** Begin Patch
*** Update File: drafts/note.md
*** Move to: src/app.ts
@@
-original file content
+new file content
*** End Patch`

	beforeEach(() => {
		vi.clearAllMocks()

		mockedFileExistsAtPath.mockResolvedValue(true)
		mockedIsPathOutsideWorkspace.mockReturnValue(false)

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
			finalizePartialToolAsk: vi.fn().mockResolvedValue(undefined),
			processQueuedMessages: vi.fn(),
			didEditFile: false,
			diffViewProvider: {
				editType: undefined,
				originalContent: undefined,
				open: vi.fn().mockResolvedValue(undefined),
				update: vi.fn().mockResolvedValue(undefined),
				scrollToFirstDiff: vi.fn(),
				revertChanges: vi.fn().mockResolvedValue(undefined),
				reset: vi.fn().mockResolvedValue(undefined),
				saveChanges: vi.fn().mockResolvedValue(undefined),
				saveDirectly: vi.fn().mockResolvedValue(undefined),
				pushToolWriteResult: vi.fn().mockResolvedValue("write result"),
			} as unknown as Task["diffViewProvider"],
			providerRef: {
				deref: vi.fn().mockReturnValue(undefined),
			} as unknown as Task["providerRef"],
			fileContextTracker: {
				trackFileContext: vi.fn().mockResolvedValue(undefined),
			} as unknown as Task["fileContextTracker"],
		}

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockHandleError = vi.fn().mockResolvedValue(undefined)
		mockPushToolResult = vi.fn()

		tool = new ApplyPatchTool()
	})

	it("runs the prompt and the diff view for a valid move destination", async () => {
		await tool.execute({ patch: movePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		expect(mockHandleError).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.open).toHaveBeenCalledTimes(1)
		expect(mockTask.diffViewProvider.scrollToFirstDiff).toHaveBeenCalledTimes(1)
		expect(mockAskApproval).toHaveBeenCalledTimes(1)
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("write result"))
	})

	it("rejects an ignored destination before the diff view and the prompt", async () => {
		const mockedValidateAccess = (
			mockTask.rooIgnoreController as unknown as { validateAccess: MockedFunction<(p: string) => boolean> }
		).validateAccess
		mockedValidateAccess.mockImplementation((p) => p !== "src/app.ts")

		await tool.execute({ patch: movePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		expect(mockTask.diffViewProvider.open).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.scrollToFirstDiff).not.toHaveBeenCalled()
		expect(mockAskApproval).not.toHaveBeenCalled()
		expect(mockTask.say).toHaveBeenCalledWith("rooignore_error", "src/app.ts")
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("src/app.ts"))
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("rejects a write-protected destination before the diff view and the prompt", async () => {
		const mockedIsWriteProtected = (
			mockTask.rooProtectedController as unknown as { isWriteProtected: MockedFunction<(p: string) => boolean> }
		).isWriteProtected
		mockedIsWriteProtected.mockImplementation((p) => p === "src/app.ts")

		await tool.execute({ patch: movePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		expect(mockTask.diffViewProvider.open).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.scrollToFirstDiff).not.toHaveBeenCalled()
		expect(mockAskApproval).not.toHaveBeenCalled()
		expect(mockTask.say).toHaveBeenCalledWith("error", "Cannot move file to write-protected path: src/app.ts")
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("write-protected"))
		expect(mockTask.recordToolError).toHaveBeenCalledWith("apply_patch")
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("rejects an outside-workspace destination before the diff view and the prompt", async () => {
		const moveDestination = path.resolve(mockTask.cwd, "src/app.ts")
		mockedIsPathOutsideWorkspace.mockImplementation((p) => p === moveDestination)

		await tool.execute({ patch: movePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		expect(mockTask.diffViewProvider.open).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.scrollToFirstDiff).not.toHaveBeenCalled()
		expect(mockAskApproval).not.toHaveBeenCalled()
		expect(mockTask.say).toHaveBeenCalledWith("error", "Cannot move file to path outside workspace: src/app.ts")
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("outside workspace"))
		expect(mockTask.recordToolError).toHaveBeenCalledWith("apply_patch")
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("rejects a destination that becomes ignored while the prompt waits", async () => {
		const mockedValidateAccess = (
			mockTask.rooIgnoreController as unknown as { validateAccess: MockedFunction<(p: string) => boolean> }
		).validateAccess
		let validationCount = 0
		mockedValidateAccess.mockImplementation((p) => {
			if (p !== "src/app.ts") {
				return true
			}
			validationCount++
			// The first call is the pre-prompt check. The recheck after approval denies access.
			return validationCount === 1
		})

		await tool.execute({ patch: movePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		expect(mockAskApproval).toHaveBeenCalledTimes(1)
		expect(mockedValidateAccess).toHaveBeenCalledWith("src/app.ts")
		expect(validationCount).toBe(2)
		expect(mockTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.revertChanges).toHaveBeenCalledTimes(1)
		expect(mockTask.diffViewProvider.reset).toHaveBeenCalledTimes(1)
		expect(mockTask.say).toHaveBeenCalledWith("rooignore_error", "src/app.ts")
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("src/app.ts"))
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("rejects a destination that becomes write-protected while the prompt waits", async () => {
		const mockedIsWriteProtected = (
			mockTask.rooProtectedController as unknown as { isWriteProtected: MockedFunction<(p: string) => boolean> }
		).isWriteProtected
		let protectionCount = 0
		mockedIsWriteProtected.mockImplementation((p) => {
			if (p !== "src/app.ts") {
				return false
			}
			protectionCount++
			// The first call is the pre-prompt check. The recheck after approval denies the write.
			return protectionCount > 1
		})

		await tool.execute({ patch: movePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		expect(mockAskApproval).toHaveBeenCalledTimes(1)
		expect(protectionCount).toBe(2)
		expect(mockTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.revertChanges).toHaveBeenCalledTimes(1)
		expect(mockTask.diffViewProvider.reset).toHaveBeenCalledTimes(1)
		expect(mockTask.say).toHaveBeenCalledWith("error", "Cannot move file to write-protected path: src/app.ts")
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("write-protected"))
		expect(mockTask.recordToolError).toHaveBeenCalledWith("apply_patch")
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("rejects a destination that becomes outside the workspace while the prompt waits", async () => {
		const moveDestination = path.resolve(mockTask.cwd, "src/app.ts")
		let outsideCount = 0
		mockedIsPathOutsideWorkspace.mockImplementation((p) => {
			if (p === moveDestination) {
				outsideCount++
			}
			// The destination checks run before the prompt and again after
			// approval. Target building also checks the destination. The
			// recheck after approval denies the move.
			return p === moveDestination && outsideCount > 2
		})

		await tool.execute({ patch: movePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		expect(mockAskApproval).toHaveBeenCalledTimes(1)
		expect(outsideCount).toBeGreaterThanOrEqual(3)
		expect(mockTask.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.saveChanges).not.toHaveBeenCalled()
		expect(mockTask.diffViewProvider.revertChanges).toHaveBeenCalledTimes(1)
		expect(mockTask.diffViewProvider.reset).toHaveBeenCalledTimes(1)
		expect(mockTask.say).toHaveBeenCalledWith("error", "Cannot move file to path outside workspace: src/app.ts")
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("outside workspace"))
		expect(mockTask.recordToolError).toHaveBeenCalledWith("apply_patch")
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("finalizes the partial ask before a pre-prompt move rejection", async () => {
		const mockedValidateAccess = (
			mockTask.rooIgnoreController as unknown as { validateAccess: MockedFunction<(p: string) => boolean> }
		).validateAccess
		mockedValidateAccess.mockImplementation((p) => p !== "src/app.ts")

		await tool.execute({ patch: movePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		expect(mockAskApproval).not.toHaveBeenCalled()
		expect(mockTask.finalizePartialToolAsk).toHaveBeenCalledTimes(1)
		const finalizeOrder = (mockTask.finalizePartialToolAsk as MockedFunction<() => Promise<void>>).mock
			.invocationCallOrder[0]
		const sayOrder = (mockTask.say as MockedFunction<(...args: unknown[]) => Promise<void>>).mock
			.invocationCallOrder[0]
		expect(finalizeOrder).toBeLessThan(sayOrder)
	})
})
