// npx vitest run core/tools/__tests__/applyPatchTool.execute.spec.ts

import fs from "fs/promises"

import type { MockedFunction } from "vitest"

import { fileExistsAtPath } from "../../../utils/fs"
import { isPathOutsideWorkspace } from "../../../utils/pathUtils"
import type { Task } from "../../task/Task"
import { ApplyPatchTool } from "../ApplyPatchTool"

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn().mockResolvedValue("original file content\n"),
		unlink: vi.fn().mockResolvedValue(undefined),
		writeFile: vi.fn(),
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
	> & {
		diffViewProvider: Pick<
			Task["diffViewProvider"],
			"open" | "update" | "scrollToFirstDiff" | "revertChanges" | "reset"
		>
		providerRef: Pick<Task["providerRef"], "deref">
	}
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
				open: vi.fn<() => Promise<void>>(),
				update: vi.fn<() => Promise<void>>(),
				scrollToFirstDiff: vi.fn(),
				revertChanges: vi.fn<() => Promise<void>>(),
				reset: vi.fn<() => Promise<void>>(),
			},
			providerRef: { deref: () => undefined },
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
		"discards the preview for a move with an %s destination",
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

			expect(steps).toEqual(["preview", "approve", "revert", "reset"])
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("other/new.ts"))
			expect(fs.writeFile).not.toHaveBeenCalled()
			expect(fs.unlink).not.toHaveBeenCalled()
			expect(mockTask.didEditFile).toBe(false)
			expect(mockHandleError).not.toHaveBeenCalled()
		},
	)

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
