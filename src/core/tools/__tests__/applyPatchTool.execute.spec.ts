import fs from "fs/promises"
import os from "os"
import path from "path"
import type { MockedFunction } from "vitest"

import { checkAutoApproval } from "../../auto-approval"
import { baseState } from "../../auto-approval/__tests__/fixtures"
import { RooProtectedController } from "../../protect/RooProtectedController"
import type { Task } from "../../task/Task"
import { ApplyPatchTool } from "../ApplyPatchTool"
import type { ToolCallbacks } from "../BaseTool"
import { EXPERIMENT_IDS } from "../../../shared/experiments"

let workspaceRoot: string

vi.mock("vscode", async (importOriginal) => ({
	...(await importOriginal<typeof import("vscode")>()),
	workspace: {
		get workspaceFolders() {
			return workspaceRoot ? [{ uri: { fsPath: workspaceRoot } }] : []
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

	function useAutoApproval(state: typeof baseState) {
		mockAskApproval.mockImplementation(async (ask, text, _progress, isProtected, context) => {
			const result = await checkAutoApproval({
				state,
				cwd: mockTask.cwd,
				ask,
				text,
				isProtected,
				fileTargets: context?.fileTargets,
			})
			return result.decision === "approve"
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
		const state = { ...baseState, allowedWriteFiles: ["alias/**"] }
		const input = { cwd: workspaceRoot, ask, text, isProtected, fileTargets: context?.fileTargets }
		expect(JSON.parse(text ?? "{}")).toMatchObject({ path: file, isOutsideWorkspace: true })
		expect(context?.fileTargets).toEqual([
			{
				absolutePath: file,
				requestedAbsolutePath: path.join(workspaceRoot, "alias", "notes.txt"),
				isOutsideWorkspace: true,
			},
		])
		await expect(checkAutoApproval({ ...input, state })).resolves.toEqual({ decision: "ask" })
		await expect(
			checkAutoApproval({
				...input,
				state: { ...state, allowedWriteFiles: ["alias/**", "../workspace-other/**"] },
			}),
		).resolves.toEqual({ decision: "approve" })
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
	})

	it("asks when a requested link is excluded from the write allowlist", async () => {
		const real = path.join(workspaceRoot, "real")
		await fs.mkdir(real)
		const file = path.join(real, "notes.txt")
		await fs.writeFile(file, "keep")
		await fs.symlink(real, path.join(workspaceRoot, "alias"), "junction")
		useAutoApproval({ ...baseState, allowedWriteFiles: ["**", "!alias/**"] })

		await requestDeletion("alias/notes.txt")

		expect(mockAskApproval).toHaveBeenCalled()
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
		expect(mockTask.didEditFile).toBe(false)
	})

	it("asks for a requested protected path even when its link points elsewhere", async () => {
		const rules = path.join(fixture, "external-rules")
		await fs.mkdir(rules)
		const file = path.join(rules, "policy.md")
		await fs.writeFile(file, "keep")
		await fs.symlink(rules, path.join(workspaceRoot, ".roo"), "junction")
		mockTask.rooProtectedController = new RooProtectedController(workspaceRoot)
		useAutoApproval({ ...baseState, alwaysAllowWrite: true, alwaysAllowWriteOutsideWorkspace: true })

		await requestDeletion(".roo/policy.md")

		expect(mockAskApproval.mock.calls[0][3]).toBe(true)
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
	})

	it("asks for a resolved protected path reached through a plain alias", async () => {
		const rules = path.join(workspaceRoot, ".roo", "rules")
		await fs.mkdir(rules, { recursive: true })
		const file = path.join(rules, "policy.md")
		await fs.writeFile(file, "keep")
		await fs.symlink(rules, path.join(workspaceRoot, "alias"), "junction")
		mockTask.rooProtectedController = new RooProtectedController(workspaceRoot)
		useAutoApproval({ ...baseState, alwaysAllowWrite: true })

		await requestDeletion("alias/policy.md")

		expect(mockAskApproval.mock.calls[0][3]).toBe(true)
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
	})

	it("asks before deleting a protected path under a linked workspace root", async () => {
		const linkedRoot = path.join(fixture, "linked-workspace")
		await fs.symlink(workspaceRoot, linkedRoot, "junction")
		mockTask = { ...mockTask, cwd: linkedRoot }
		workspaceRoot = linkedRoot
		mockTask.rooProtectedController = new RooProtectedController(linkedRoot)
		const file = path.join(fixture, "workspace", ".roo", "rules", "policy.md")
		await fs.mkdir(path.dirname(file), { recursive: true })
		await fs.writeFile(file, "keep")
		useAutoApproval({ ...baseState, alwaysAllowWrite: true })

		await requestDeletion(file)

		expect(mockAskApproval.mock.calls[0][3]).toBe(true)
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
	})

	it("allows a relative write rule under a linked workspace root", async () => {
		const linkedRoot = path.join(fixture, "linked-workspace")
		await fs.symlink(workspaceRoot, linkedRoot, "junction")
		mockTask = { ...mockTask, cwd: linkedRoot }
		workspaceRoot = linkedRoot
		const file = path.join(fixture, "workspace", "src", "obsolete.ts")
		await fs.writeFile(file, "remove")
		useAutoApproval({ ...baseState, allowedWriteFiles: ["src/**"] })

		await requestDeletion(file)

		expect(JSON.parse(mockAskApproval.mock.calls[0][1] ?? "{}")).toMatchObject({ path: "src/obsolete.ts" })
		await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" })
	})

	it.each(["missing", "unresolved"])("marks a deletion as outside when the workspace root is %s", async (kind) => {
		const file = path.join(workspaceRoot, "src", "obsolete.ts")
		await fs.writeFile(file, "keep")
		workspaceRoot = kind === "missing" ? "" : path.join(fixture, "removed-workspace")
		mockAskApproval.mockResolvedValue(false)

		await requestDeletion(file)

		expect(JSON.parse(mockAskApproval.mock.calls[0][1] ?? "{}")).toMatchObject({ isOutsideWorkspace: true })
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
	})

	it("shows the relative path when an alias resolves inside the workspace", async () => {
		const real = path.join(workspaceRoot, "src")
		const file = path.join(real, "obsolete.ts")
		await fs.writeFile(file, "keep")
		await fs.symlink(real, path.join(workspaceRoot, "alias"), "junction")
		mockAskApproval.mockResolvedValue(false)

		await requestDeletion("alias/obsolete.ts")

		expect(JSON.parse(mockAskApproval.mock.calls[0][1] ?? "{}")).toMatchObject({
			path: "src/obsolete.ts",
			isOutsideWorkspace: false,
		})
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
	})

	it("rechecks the workspace boundary after approval", async () => {
		const file = path.join(workspaceRoot, "src", "obsolete.ts")
		await fs.writeFile(file, "keep")
		mockAskApproval.mockImplementation(async () => {
			workspaceRoot = path.join(fixture, "another-workspace")
			await fs.mkdir(workspaceRoot)
			return true
		})

		await requestDeletion(file)

		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("parent changed during approval"))
	})

	it("deletes an outside entry after explicit approval", async () => {
		const outside = path.join(fixture, "outside")
		await fs.mkdir(outside)
		const file = path.join(outside, "obsolete.txt")
		await fs.writeFile(file, "remove")
		await fs.symlink(outside, path.join(workspaceRoot, "alias"), "junction")

		await requestDeletion("alias/obsolete.txt")

		expect(mockAskApproval).toHaveBeenCalled()
		await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" })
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

	it("rejects Move to before changing either file", async () => {
		const source = path.join(workspaceRoot, "old.md")
		const destination = path.join(workspaceRoot, "new.md")
		await fs.writeFile(source, "old\n")
		const patch = "*** Begin Patch\n*** Update File: old.md\n*** Move to: new.md\n@@\n-old\n+new\n*** End Patch"

		await tool.execute({ patch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "move-tool-call",
		})

		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Move to is not supported"))
		expect(mockAskApproval).not.toHaveBeenCalled()
		await expect(fs.readFile(source, "utf8")).resolves.toBe("old\n")
		await expect(fs.lstat(destination)).rejects.toMatchObject({ code: "ENOENT" })
	})

	it.each(["existing", "rejected"])("keeps the source when an Add is %s before Delete", async (outcome) => {
		const source = path.join(workspaceRoot, "old.md")
		const destination = path.join(workspaceRoot, "new.md")
		await fs.writeFile(source, "source\n")
		if (outcome === "existing") await fs.writeFile(destination, "existing\n")
		else mockAskApproval.mockResolvedValueOnce(false)

		const diffViewProvider = {
			reset: vi.fn(),
			saveDirectly: vi.fn(),
		}
		// The double supplies the provider and diff writer used before Add approval.
		const task = {
			...mockTask,
			diffViewProvider,
			providerRef: {
				deref: () => ({
					getState: async () => ({
						experiments: { [EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION]: true },
					}),
				}),
			},
		} as unknown as Task
		const patch = "*** Begin Patch\n*** Add File: new.md\n+new\n*** Delete File: old.md\n*** End Patch"

		await tool.execute({ patch }, task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "sequence-tool-call",
		})

		await expect(fs.readFile(source, "utf8")).resolves.toBe("source\n")
		if (outcome === "existing") await expect(fs.readFile(destination, "utf8")).resolves.toBe("existing\n")
		else await expect(fs.lstat(destination)).rejects.toMatchObject({ code: "ENOENT" })
		expect(mockAskApproval).toHaveBeenCalledTimes(outcome === "existing" ? 0 : 1)
		expect(mockPushToolResult).not.toHaveBeenCalledWith(expect.stringContaining("Successfully deleted"))
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("1 later file changes were skipped"))
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("continues from a successful Add to a Delete", async () => {
		const source = path.join(workspaceRoot, "old.md")
		const destination = path.join(workspaceRoot, "new.md")
		await fs.writeFile(source, "source\n")
		const diffViewProvider = {
			reset: vi.fn(),
			saveDirectly: vi.fn(async (relativePath: string, content: string) => {
				await fs.writeFile(path.join(workspaceRoot, relativePath), content)
			}),
			pushToolWriteResult: vi.fn().mockResolvedValue("saved new.md"),
		}
		// The double supplies the provider, diff writer, and tracker used by Add.
		const task = {
			...mockTask,
			diffViewProvider,
			providerRef: {
				deref: () => ({
					getState: async () => ({ experiments: { [EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION]: true } }),
				}),
			},
			fileContextTracker: { trackFileContext: vi.fn() },
		} as unknown as Task
		const patch = "*** Begin Patch\n*** Add File: new.md\n+new\n*** Delete File: old.md\n*** End Patch"

		await tool.execute({ patch }, task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "sequence-success-tool-call",
		})

		await expect(fs.readFile(destination, "utf8")).resolves.toBe("new\n")
		await expect(fs.lstat(source)).rejects.toMatchObject({ code: "ENOENT" })
		expect(mockAskApproval).toHaveBeenCalledTimes(2)
		expect(mockPushToolResult).toHaveBeenCalledWith("saved new.md")
		expect(mockPushToolResult).toHaveBeenCalledWith("Successfully deleted old.md")
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("does not delete a later file after a rejected Update", async () => {
		const source = path.join(workspaceRoot, "old.md")
		const toDelete = path.join(workspaceRoot, "src", "keep.md")
		await fs.writeFile(source, "old\n")
		await fs.writeFile(toDelete, "keep\n")
		mockAskApproval.mockResolvedValueOnce(false)
		const diffViewProvider = { reset: vi.fn() }
		// The double supplies the provider and diff writer used before Update approval.
		const task = {
			...mockTask,
			diffViewProvider,
			providerRef: {
				deref: () => ({
					getState: async () => ({ experiments: { [EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION]: true } }),
				}),
			},
		} as unknown as Task
		const patch =
			"*** Begin Patch\n*** Update File: old.md\n@@\n-old\n+new\n*** Delete File: src/keep.md\n*** End Patch"

		await tool.execute({ patch }, task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "rejected-update-sequence",
		})

		await expect(fs.readFile(source, "utf8")).resolves.toBe("old\n")
		await expect(fs.readFile(toDelete, "utf8")).resolves.toBe("keep\n")
		expect(mockAskApproval).toHaveBeenCalledOnce()
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("1 later file changes were skipped"))
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("approves and writes an ordinary update", async () => {
		const source = path.join(workspaceRoot, "old.md")
		await fs.writeFile(source, "old\n")
		const diffViewProvider = {
			saveDirectly: vi.fn(async (relativePath: string, content: string) => {
				await fs.writeFile(path.join(workspaceRoot, relativePath), content)
			}),
			pushToolWriteResult: vi.fn().mockResolvedValue("saved"),
			reset: vi.fn(),
		}
		// The double supplies the provider, diff writer, and tracker used by the update path.
		const task = {
			...mockTask,
			diffViewProvider,
			providerRef: {
				deref: () => ({
					getState: async () => ({
						diagnosticsEnabled: false,
						writeDelayMs: 0,
						experiments: { [EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION]: true },
					}),
				}),
			},
			fileContextTracker: { trackFileContext: vi.fn() },
		} as unknown as Task
		const patch = "*** Begin Patch\n*** Update File: old.md\n@@\n-old\n+new\n*** End Patch"

		await tool.execute({ patch }, task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "update-tool-call",
		})

		expect(mockAskApproval).toHaveBeenCalledOnce()
		expect(diffViewProvider.saveDirectly).toHaveBeenCalledWith("old.md", "new\n", false, false, 0)
		await expect(fs.readFile(source, "utf8")).resolves.toBe("new\n")
		expect(mockPushToolResult).toHaveBeenCalledWith("saved")
	})

	it("saves an ordinary update through the editor", async () => {
		const source = path.join(workspaceRoot, "old.md")
		await fs.writeFile(source, "old\n")
		const diffViewProvider = {
			open: vi.fn(),
			update: vi.fn(async (content: string) => {
				await fs.writeFile(source, content)
			}),
			scrollToFirstDiff: vi.fn(),
			saveChanges: vi.fn(),
			pushToolWriteResult: vi.fn().mockResolvedValue("saved"),
			reset: vi.fn(),
		}
		// The double supplies the editor and tracker used by the update path.
		const task = {
			...mockTask,
			diffViewProvider,
			providerRef: {
				deref: () => ({
					getState: async () => ({ diagnosticsEnabled: false, writeDelayMs: 0, experiments: {} }),
				}),
			},
			fileContextTracker: { trackFileContext: vi.fn() },
		} as unknown as Task
		const patch = "*** Begin Patch\n*** Update File: old.md\n@@\n-old\n+new\n*** End Patch"

		await tool.execute({ patch }, task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "editor-update-tool-call",
		})

		expect(mockAskApproval).toHaveBeenCalledOnce()
		expect(diffViewProvider.open).toHaveBeenCalledWith("old.md")
		expect(diffViewProvider.update).toHaveBeenCalledWith("new\n", true)
		expect(diffViewProvider.saveChanges).toHaveBeenCalledWith(false, 0)
		await expect(fs.readFile(source, "utf8")).resolves.toBe("new\n")
		expect(mockPushToolResult).toHaveBeenCalledWith("saved")
	})
})
