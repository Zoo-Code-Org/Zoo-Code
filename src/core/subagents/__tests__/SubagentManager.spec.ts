import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../../services/destructive-command-guard", () => ({
	ensureDcgInstalled: vi.fn().mockResolvedValue("/usr/local/bin/dcg"),
	runDcg: vi.fn().mockResolvedValue({ decision: "allow" }),
}))

import {
	continueSubagentSession,
	discardSubagentWorktree,
	isToolAllowedInSubagent,
	mergeSubagentWorktree,
	normalizeSubagentAccess,
	normalizeSubagentWorkspace,
	runParallelSubagents,
} from "../SubagentManager"
import { checkAutoApproval } from "../../auto-approval"
import { RunSubagentsTool } from "../../tools/RunSubagentsTool"
import { ManageSubagentWorktreeTool } from "../../tools/ManageSubagentWorktreeTool"
import type { Task } from "../../task/Task"
import type { ClineProvider } from "../../webview/ClineProvider"
import type { ToolCallbacks } from "../../tools/BaseTool"

describe("SubagentManager safety, isolation, and parallel runner", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("normalizes access defaults safely to read_only and worktree for write", () => {
		expect(normalizeSubagentAccess(undefined)).toBe("read_only")
		expect(normalizeSubagentAccess("unknown")).toBe("read_only")
		expect(normalizeSubagentAccess("write")).toBe("write")

		expect(normalizeSubagentWorkspace("read_only", "worktree")).toBe("inherit")
		expect(normalizeSubagentWorkspace("write", undefined)).toBe("worktree")
		expect(normalizeSubagentWorkspace("write", "inherit")).toBe("inherit")
	})

	it("enforces read_only restrictions and prevents recursive subagent spawning", () => {
		expect(isToolAllowedInSubagent("read_file", "read_only")).toBe(true)
		expect(isToolAllowedInSubagent("search_files", "read_only")).toBe(true)
		expect(isToolAllowedInSubagent("write_to_file", "read_only")).toBe(false)
		expect(isToolAllowedInSubagent("execute_command", "read_only")).toBe(false)
		expect(isToolAllowedInSubagent("run_subagents", "read_only")).toBe(false)
		expect(isToolAllowedInSubagent("new_task", "read_only")).toBe(false)

		expect(isToolAllowedInSubagent("write_to_file", "write")).toBe(true)
		expect(isToolAllowedInSubagent("execute_command", "write")).toBe(true)
		// Anti-fork-bomb: write subagents also cannot spawn subagents or new tasks
		expect(isToolAllowedInSubagent("run_subagents", "write")).toBe(false)
		expect(isToolAllowedInSubagent("new_task", "write")).toBe(false)
		expect(isToolAllowedInSubagent("browser_action", "write")).toBe(false)
	})

	it("gates runSubagents auto-approval on alwaysAllowSubtasks and alwaysAllowWrite for write agents", async () => {
		const readOnlyPayload = JSON.stringify({
			tool: "runSubagents",
			subagents: [{ id: "1", role: "Researcher", access: "read_only", workspace: "inherit" }],
		})
		const writePayload = JSON.stringify({
			tool: "runSubagents",
			subagents: [{ id: "1", role: "Author", access: "write", workspace: "worktree" }],
		})

		expect(
			await checkAutoApproval({
				state: { autoApprovalEnabled: true, alwaysAllowSubtasks: false },
				cwd: "/repo",
				ask: "tool",
				text: readOnlyPayload,
			}),
		).toEqual({ decision: "ask" })

		expect(
			await checkAutoApproval({
				state: { autoApprovalEnabled: true, alwaysAllowSubtasks: true },
				cwd: "/repo",
				ask: "tool",
				text: readOnlyPayload,
			}),
		).toEqual({ decision: "approve" })

		expect(
			await checkAutoApproval({
				state: { autoApprovalEnabled: true, alwaysAllowSubtasks: true, alwaysAllowWrite: false },
				cwd: "/repo",
				ask: "tool",
				text: writePayload,
			}),
		).toEqual({ decision: "ask" })

		expect(
			await checkAutoApproval({
				state: { autoApprovalEnabled: true, alwaysAllowSubtasks: true, alwaysAllowWrite: true },
				cwd: "/repo",
				ask: "tool",
				text: writePayload,
			}),
		).toEqual({ decision: "approve" })
	})

	it("rejects exceeding MAX_PARALLEL_SUBAGENTS cleanly in RunSubagentsTool", async () => {
		const tool = new RunSubagentsTool()
		const mockTask = {
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			didToolFailInCurrentTurn: false,
			say: vi.fn().mockResolvedValue(undefined),
			sayAndCreateMissingParamError: vi.fn(),
		} as unknown as Task
		const mockCallbacks: ToolCallbacks = {
			askApproval: vi.fn().mockResolvedValue(true),
			handleError: vi.fn(),
			pushToolResult: vi.fn(),
			toolCallId: "tc-1",
		}

		const tooMany = Array.from({ length: 6 }, (_, i) => ({
			role: `Worker ${i + 1}`,
			prompt: "Check code",
		}))

		await tool.execute({ tasks: tooMany }, mockTask, mockCallbacks)

		expect(mockTask.didToolFailInCurrentTurn).toBe(true)
		expect(mockCallbacks.askApproval).not.toHaveBeenCalled()
		expect(mockCallbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Maximum allowed is 5"))
	})

	it("marks subagents cancelled immediately when parent task is already aborted", async () => {
		const abortedParent = {
			taskId: "parent-1",
			cwd: "/tmp",
			abort: true,
			abandoned: false,
			registerSubagentAbortController: vi.fn((c: AbortController) => c.abort()),
			unregisterSubagentAbortController: vi.fn(),
			providerRef: new WeakRef({} as ClineProvider),
			userInputContent: vi.fn(),
		} as unknown as Task

		const states = await runParallelSubagents({
			briefs: [{ role: "Inspector", prompt: "Inspect files" }],
			parentTask: abortedParent,
		})

		expect(states).toHaveLength(1)
		expect(states[0].status).toBe("cancelled")
	})

	it("reports clean errors for unknown subagent follow-up and invalid worktree action", async () => {
		const abortedParent = {
			taskId: "parent-missing",
			cwd: "/tmp",
			abort: true,
			abandoned: false,
		} as unknown as Task

		await expect(
			continueSubagentSession({
				parentTask: abortedParent,
				subagentId: "sa-missing",
				message: "follow up",
			}),
		).rejects.toThrow(/not found/i)

		const mergeRes = await mergeSubagentWorktree({ parentTaskId: "parent-missing", subagentId: "sa-missing" })
		expect(mergeRes.ok).toBe(false)
		expect(mergeRes.message).toMatch(/not found/i)

		const discardRes = await discardSubagentWorktree({ parentTaskId: "parent-missing", subagentId: "sa-missing" })
		expect(discardRes.ok).toBe(false)

		const wtTool = new ManageSubagentWorktreeTool()
		const mockTask = {
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			didToolFailInCurrentTurn: false,
		} as unknown as Task
		const mockCallbacks: ToolCallbacks = {
			askApproval: vi.fn(),
			handleError: vi.fn(),
			pushToolResult: vi.fn(),
			toolCallId: "wt-1",
		}
		await wtTool.execute({ subagent_id: "sa-1", action: "bad" as "merge" }, mockTask, mockCallbacks)
		expect(mockTask.didToolFailInCurrentTurn).toBe(true)
		expect(mockCallbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Invalid action"))
	})
})
