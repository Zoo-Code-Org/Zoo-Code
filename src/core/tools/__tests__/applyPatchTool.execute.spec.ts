// npx vitest run core/tools/__tests__/applyPatchTool.execute.spec.ts

import fs from "fs/promises"

import type { MockedFunction } from "vitest"

import { fileExistsAtPath } from "../../../utils/fs"
import { isPathOutsideWorkspace } from "../../../utils/pathUtils"
import type { Task } from "../../task/Task"
import { ApplyPatchTool } from "../ApplyPatchTool"
import { checkAutoApproval } from "../../auto-approval"
import { baseState } from "../../auto-approval/__tests__/fixtures"
import { EXPERIMENT_IDS } from "../../../shared/experiments"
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
	it.each([
		{ direct: false, destination: "existing content\n", action: "Overwrite existing destination file." },
		{ direct: true, destination: undefined, action: "Create destination file." },
	])("requests approval for both move paths (direct: $direct)", async ({ direct, destination, action }) => {
		vi.mocked(fs.readFile).mockResolvedValueOnce("original file content\n")
		if (destination === undefined) {
			vi.mocked(fs.readFile).mockRejectedValueOnce(Object.assign(new Error("Missing file"), { code: "ENOENT" }))
		} else {
			vi.mocked(fs.readFile).mockResolvedValueOnce(destination)
		}

		const diffViewProvider = { reset: vi.fn(), saveDirectly: vi.fn() }
		// Only task members used before writing are present in this fixture.
		const task = {
			...mockTask,
			diffViewProvider,
			providerRef: {
				deref: () => ({
					getState: async () => ({ experiments: { [EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION]: direct } }),
				}),
			},
		} as unknown as Task
		const askApproval = vi.fn<ToolCallbacks["askApproval"]>(async (ask, text, _, isProtected, context) => {
			const input = { ask, text, cwd: task.cwd, isProtected, fileTargets: context?.fileTargets }
			const state = { ...baseState, allowedWriteFiles: ["old.md"] }
			expect(await checkAutoApproval({ ...input, state })).toEqual({ decision: "ask" })
			expect(
				await checkAutoApproval({ ...input, state: { ...state, allowedWriteFiles: ["old.md", "new.md"] } }),
			).toEqual({ decision: "approve" })
			expect(JSON.parse(text ?? "{}")).toMatchObject({
				batchDiffs: [
					{ path: "old.md", content: expect.stringContaining("Delete source file.") },
					{ path: "new.md", content: expect.stringContaining(action) },
				],
			})
			return false
		})
		const patch =
			"*** Begin Patch\n*** Update File: old.md\n*** Move to: new.md\n@@\n-original file content\n+updated\n*** End Patch"

		await tool.execute({ patch }, task, {
			askApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "move-tool-call",
		})

		expect(askApproval).toHaveBeenCalledOnce()
		expect(mockHandleError).not.toHaveBeenCalled()
		expect(fs.writeFile).not.toHaveBeenCalled()
		expect(diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		expect(fs.unlink).not.toHaveBeenCalled()
	})
})
