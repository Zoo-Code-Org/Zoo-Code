// npx vitest run core/subagents/__tests__/worktree.spec.ts

import { createSubagentWorktree, finalizeSubagentWorktree } from "../worktree"
import { execa } from "execa"

vi.mock("execa", () => ({
	execa: vi.fn(),
}))

const execaMock = vi.mocked(execa)

describe("createSubagentWorktree", () => {
	afterEach(() => {
		execaMock.mockReset()
	})

	const options = { repoPath: "/repo", worktreePath: "/worktrees/run-1" }

	it("returns the worktree path when the repo is a git worktree and the add succeeds", async () => {
		execaMock.mockResolvedValueOnce({ stdout: "true" } as never)
		execaMock.mockResolvedValueOnce({ stdout: "" } as never)

		await expect(createSubagentWorktree(options)).resolves.toBe("/worktrees/run-1")
		expect(execaMock).toHaveBeenCalledWith("git", ["-C", "/repo", "rev-parse", "--is-inside-work-tree"], {
			timeout: 10_000,
		})
		expect(execaMock).toHaveBeenCalledWith(
			"git",
			["-C", "/repo", "worktree", "add", "--detach", "/worktrees/run-1", "HEAD"],
			{ timeout: 60_000 },
		)
	})

	it("uses an explicit ref when provided", async () => {
		execaMock.mockResolvedValueOnce({ stdout: "true" } as never)
		execaMock.mockResolvedValueOnce({ stdout: "" } as never)

		await expect(createSubagentWorktree({ ...options, ref: "abc123" })).resolves.toBe("/worktrees/run-1")
		expect(execaMock).toHaveBeenLastCalledWith(
			"git",
			["-C", "/repo", "worktree", "add", "--detach", "/worktrees/run-1", "abc123"],
			{ timeout: 60_000 },
		)
	})

	it("returns undefined and logs when the repo is not a git worktree", async () => {
		execaMock.mockRejectedValueOnce(new Error("not a repo"))
		const log = vi.fn()

		await expect(createSubagentWorktree({ ...options, log })).resolves.toBeUndefined()
		expect(log).toHaveBeenCalledWith(expect.stringContaining("is not a git worktree"))
		expect(execaMock).toHaveBeenCalledTimes(1)
	})

	it("returns undefined and logs when worktree add fails", async () => {
		execaMock.mockResolvedValueOnce({ stdout: "true" } as never)
		execaMock.mockRejectedValueOnce(new Error("path exists"))
		const log = vi.fn()

		await expect(createSubagentWorktree({ ...options, log })).resolves.toBeUndefined()
		expect(log).toHaveBeenCalledWith(expect.stringContaining("failed to create worktree"))
	})
})

describe("finalizeSubagentWorktree", () => {
	afterEach(() => {
		execaMock.mockReset()
	})

	const options = { repoPath: "/repo", worktreePath: "/worktrees/run-1" }

	it("keeps a worktree with no changes and removes it", async () => {
		execaMock.mockResolvedValueOnce({ stdout: "" } as never)
		execaMock.mockResolvedValueOnce({ stdout: "" } as never)
		execaMock.mockResolvedValueOnce({ stdout: "" } as never)

		await expect(finalizeSubagentWorktree(options)).resolves.toEqual({
			path: "/worktrees/run-1",
			kept: false,
			filesChanged: 0,
		})
		expect(execaMock).toHaveBeenCalledWith(
			"git",
			["-C", "/repo", "worktree", "remove", "--force", "/worktrees/run-1"],
			{
				timeout: 30_000,
			},
		)
	})

	it("counts changed files and keeps a dirty worktree with a diff stat", async () => {
		execaMock.mockResolvedValueOnce({ stdout: " M a.ts\n M b.ts\n" } as never)
		execaMock.mockResolvedValueOnce({ stdout: " a.ts | 2 +-\n b.ts | 3 +-\n" } as never)

		await expect(finalizeSubagentWorktree(options)).resolves.toEqual({
			path: "/worktrees/run-1",
			kept: true,
			filesChanged: 2,
			diffStat: "a.ts | 2 +-\n b.ts | 3 +-",
		})
		expect(execaMock).toHaveBeenCalledTimes(2)
	})

	it("keeps the worktree when removal of a clean tree fails", async () => {
		execaMock.mockResolvedValueOnce({ stdout: "" } as never)
		execaMock.mockResolvedValueOnce({ stdout: "" } as never)
		execaMock.mockRejectedValueOnce(new Error("busy"))
		const log = vi.fn()

		await expect(finalizeSubagentWorktree({ ...options, log })).resolves.toEqual({
			path: "/worktrees/run-1",
			kept: true,
			filesChanged: 0,
		})
		expect(log).toHaveBeenCalledWith(expect.stringContaining("failed to remove clean worktree"))
	})

	it("logs and returns undefined diff stat when inspection fails", async () => {
		execaMock.mockRejectedValueOnce(new Error("not a repo"))
		execaMock.mockResolvedValueOnce({ stdout: "" } as never)
		const log = vi.fn()

		await expect(finalizeSubagentWorktree({ ...options, log })).resolves.toEqual({
			path: "/worktrees/run-1",
			kept: false,
			filesChanged: 0,
		})
		expect(log).toHaveBeenCalledWith(expect.stringContaining("failed to inspect worktree"))
	})
})
