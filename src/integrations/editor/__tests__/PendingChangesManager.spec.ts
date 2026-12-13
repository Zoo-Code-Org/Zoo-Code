import * as os from "os"
import * as path from "path"
import * as fs from "fs/promises"
import * as vscode from "vscode"

import {
	PendingChangesManager,
	acceptHunkInContent,
	computePendingPatch,
	getMinimalEditSpan,
	rejectHunkInContent,
} from "../PendingChangesManager"

describe("PendingChangesManager", () => {
	let tempDir: string

	beforeEach(async () => {
		PendingChangesManager.resetInstance()
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pending-changes-test-"))
	})

	afterEach(async () => {
		PendingChangesManager.resetInstance()
		await fs.rm(tempDir, { recursive: true, force: true })
	})

	describe("pure hunk helpers", () => {
		it("accepts and rejects individual hunks independently", () => {
			const base = "line1\nline2\nline3\nline4\nline5\n"
			const curr = "line1\nline2_ai\nextra\nline3\nline4\nline5_ai\n"

			const initial = computePendingPatch(base, curr)
			expect(initial.hunks).toHaveLength(2)
			expect(initial.added).toBe(3)
			expect(initial.removed).toBe(2)

			const nextBase = acceptHunkInContent(base, curr, 0)
			expect(nextBase).toBe("line1\nline2_ai\nextra\nline3\nline4\nline5\n")

			const afterAccept = computePendingPatch(nextBase!, curr)
			expect(afterAccept.hunks).toHaveLength(1)
			expect(afterAccept.added).toBe(1)
			expect(afterAccept.removed).toBe(1)

			const nextCurr = rejectHunkInContent(nextBase!, curr, 0)
			expect(nextCurr).toBe(nextBase)
		})

		it("computes minimal edit span", () => {
			expect(getMinimalEditSpan("abc", "abc")).toBeNull()
			expect(getMinimalEditSpan("hello world!", "hello brave world!")).toEqual({
				start: 6,
				end: 6,
				replacement: "brave ",
			})
		})
	})

	describe("manager lifecycle and file operations", () => {
		it("preserves original baseline across consecutive AI edits", async () => {
			const filePath = path.join(tempDir, "sample.ts")
			const baseline = "const a = 1\nconst b = 2\n"
			const firstEdit = "const a = 10\nconst b = 2\n"
			const secondEdit = "const a = 10\nconst b = 20\n"
			await fs.writeFile(filePath, secondEdit, "utf8")

			const manager = PendingChangesManager.getInstance()
			manager.recordChange({
				absolutePath: filePath,
				relPath: "sample.ts",
				baselineContent: baseline,
				currentContent: firstEdit,
				isNewFile: false,
			})
			manager.recordChange({
				absolutePath: filePath,
				relPath: "sample.ts",
				baselineContent: firstEdit,
				currentContent: secondEdit,
				isNewFile: false,
			})

			const summaries = manager.getSummaries()
			expect(summaries).toHaveLength(1)
			expect(summaries[0]).toMatchObject({
				path: "sample.ts",
				added: 2,
				removed: 2,
				hunkCount: 1,
				isNewFile: false,
			})
		})

		it("provides Accept and Reject CodeLens commands for each hunk", () => {
			const filePath = path.join(tempDir, "lens.ts")
			const manager = PendingChangesManager.getInstance()
			const base = "top\nkeep1\nkeep2\nbottom\n"
			const curr = "top_ai\nkeep1\nkeep2\nbottom_ai\n"
			manager.recordChange({
				absolutePath: filePath,
				relPath: "lens.ts",
				baselineContent: base,
				currentContent: curr,
				isNewFile: false,
			})

			const lines = curr.split("\n")
			const mockDoc = {
				uri: vscode.Uri.file(filePath),
				lineCount: lines.length,
				getText: () => curr,
			} as unknown as vscode.TextDocument

			const lenses = manager.provideCodeLenses(mockDoc)
			expect(lenses).toHaveLength(4)
			expect(lenses[0].command?.command).toBe("zoo-code.acceptPendingHunk")
			expect(lenses[1].command?.command).toBe("zoo-code.rejectPendingHunk")
		})

		it("accepts and rejects hunks and files on disk", async () => {
			const modifiedPath = path.join(tempDir, "mod.ts")
			const createdPath = path.join(tempDir, "created.ts")
			const modBase = "a\nb\nc\nd\ne\n"
			const modCurr = "a_ai\nb\nc\nd\ne_ai\n"

			await fs.writeFile(modifiedPath, modCurr, "utf8")
			await fs.writeFile(createdPath, "export const x = 1\n", "utf8")

			const manager = PendingChangesManager.getInstance()
			manager.recordChange({
				absolutePath: modifiedPath,
				relPath: "mod.ts",
				baselineContent: modBase,
				currentContent: modCurr,
				isNewFile: false,
			})
			manager.recordChange({
				absolutePath: createdPath,
				relPath: "created.ts",
				baselineContent: "",
				currentContent: "export const x = 1\n",
				isNewFile: true,
			})

			expect(await manager.acceptHunk(modifiedPath, 0)).toBe(true)
			expect(manager.getSummaries().find((s) => s.path === "mod.ts")?.hunkCount).toBe(1)

			expect(await manager.rejectHunk(modifiedPath, 0)).toBe(true)
			expect(manager.getSummaries().find((s) => s.path === "mod.ts")).toBeUndefined()
			expect(await fs.readFile(modifiedPath, "utf8")).toBe("a_ai\nb\nc\nd\ne\n")

			expect(await manager.rejectFile(createdPath)).toBe(true)
			await expect(fs.access(createdPath)).rejects.toThrow()
			expect(manager.getSummaries()).toHaveLength(0)
		})
	})
})
