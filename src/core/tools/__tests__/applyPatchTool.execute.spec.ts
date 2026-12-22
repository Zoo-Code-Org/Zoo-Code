// npx vitest run core/tools/__tests__/applyPatchTool.execute.spec.ts

import fs from "fs/promises"
import path from "path"

import type { MockedFunction } from "vitest"

import type { AskApproval } from "../../../shared/tools"
import { checkAutoApproval } from "../../auto-approval"
import { baseState } from "../../auto-approval/__tests__/fixtures"
import { fileExistsAtPath } from "../../../utils/fs"
import { isPathOutsideWorkspace } from "../../../utils/pathUtils"
import type { Task } from "../../task/Task"
import { ApplyPatchTool } from "../ApplyPatchTool"

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn().mockResolvedValue("original file content\n"),
		unlink: vi.fn().mockResolvedValue(undefined),
		writeFile: vi.fn().mockResolvedValue(undefined),
	},
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockResolvedValue(true),
}))

vi.mock("../../../utils/pathUtils", () => ({
	isPathOutsideWorkspace: vi.fn().mockReturnValue(false),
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

	it("names both move paths and requires both to match the write allowlist", async () => {
		const patch = [
			"*** Begin Patch",
			"*** Update File: docs/old.md",
			"*** Move to: docs/new.md",
			"@@",
			"-original file content",
			"+updated file content",
			"*** End Patch",
		].join("\n")
		const diffViewProvider = {
			open: vi.fn(),
			update: vi.fn(),
			scrollToFirstDiff: vi.fn(),
			revertChanges: vi.fn(),
			reset: vi.fn(),
		}
		// The move stops at approval; only these Task and diff view members are used.
		const task = { ...mockTask, providerRef: { deref: () => undefined }, diffViewProvider } as unknown as Task
		const askApproval = vi.fn<AskApproval>().mockResolvedValue(false)

		await tool.execute({ patch }, task, {
			askApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-move",
		})

		expect(mockHandleError).not.toHaveBeenCalled()
		expect(askApproval).toHaveBeenCalledOnce()
		const [ask, text, , isProtected, context] = askApproval.mock.calls[0]
		expect(text && JSON.parse(text)).toMatchObject({
			batchDiffs: [{ path: "docs/old.md" }, { path: "docs/new.md" }],
		})
		expect(context?.fileTargets).toEqual([
			{ absolutePath: path.resolve(task.cwd, "docs/old.md"), isOutsideWorkspace: false },
			{ absolutePath: path.resolve(task.cwd, "docs/new.md"), isOutsideWorkspace: false },
		])
		const evaluate = (allowedWriteFiles: string[]) =>
			checkAutoApproval({
				state: { ...baseState, allowedWriteFiles },
				cwd: task.cwd,
				ask,
				text,
				isProtected,
				fileTargets: context?.fileTargets,
			})
		expect(await evaluate(["docs/old.md"])).toEqual({ decision: "ask" })
		expect(await evaluate(["docs/new.md"])).toEqual({ decision: "ask" })
		expect(await evaluate(["docs/**"])).toEqual({ decision: "approve" })
		expect(fs.writeFile).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
	})
})
