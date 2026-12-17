import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { WorktreeIncludeService } from "../worktree-include.js"

describe("WorktreeIncludeService", () => {
	let service: WorktreeIncludeService
	let tempDir: string

	beforeEach(async () => {
		service = new WorktreeIncludeService()
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "worktree-test-"))
	})

	afterEach(async () => {
		try {
			await fs.rm(tempDir, { recursive: true })
		} catch {
			// Ignore cleanup errors
		}
	})

	describe("hasWorktreeInclude", () => {
		it("should return true when .worktreeinclude exists", async () => {
			await fs.writeFile(path.join(tempDir, ".worktreeinclude"), "node_modules")

			const result = await service.hasWorktreeInclude(tempDir)

			expect(result).toBe(true)
		})

		it("should return false when .worktreeinclude does not exist", async () => {
			const result = await service.hasWorktreeInclude(tempDir)

			expect(result).toBe(false)
		})

		it("should return false for non-existent directory", async () => {
			const result = await service.hasWorktreeInclude("/non/existent/path")

			expect(result).toBe(false)
		})
	})

	describe("getStatus", () => {
		it("should return correct status when both files exist", async () => {
			const gitignoreContent = "node_modules\n.env\ndist"
			await fs.writeFile(path.join(tempDir, ".worktreeinclude"), "node_modules")
			await fs.writeFile(path.join(tempDir, ".gitignore"), gitignoreContent)

			const result = await service.getStatus(tempDir)

			expect(result.exists).toBe(true)
			expect(result.hasGitignore).toBe(true)
			expect(result.gitignoreContent).toBe(gitignoreContent)
		})

		it("should return correct status when only .gitignore exists", async () => {
			const gitignoreContent = "node_modules\n.env"
			await fs.writeFile(path.join(tempDir, ".gitignore"), gitignoreContent)

			const result = await service.getStatus(tempDir)

			expect(result.exists).toBe(false)
			expect(result.hasGitignore).toBe(true)
			expect(result.gitignoreContent).toBe(gitignoreContent)
		})

		it("should return correct status when only .worktreeinclude exists", async () => {
			await fs.writeFile(path.join(tempDir, ".worktreeinclude"), "node_modules")

			const result = await service.getStatus(tempDir)

			expect(result.exists).toBe(true)
			expect(result.hasGitignore).toBe(false)
			expect(result.gitignoreContent).toBeUndefined()
		})

		it("should return correct status when neither file exists", async () => {
			const result = await service.getStatus(tempDir)

			expect(result.exists).toBe(false)
			expect(result.hasGitignore).toBe(false)
			expect(result.gitignoreContent).toBeUndefined()
		})
	})

	describe("createWorktreeInclude", () => {
		it("should create .worktreeinclude file with specified content", async () => {
			const content = "node_modules\n.env\ndist"

			await service.createWorktreeInclude(tempDir, content)

			const fileContent = await fs.readFile(path.join(tempDir, ".worktreeinclude"), "utf-8")
			expect(fileContent).toBe(content)
		})

		it.each(["file", "directory", "hardlink"] as const)("preserves an existing %s", async (kind) => {
			const includePath = path.join(tempDir, ".worktreeinclude")
			if (kind === "directory") await fs.mkdir(includePath)
			else await fs.writeFile(includePath, "old")
			if (kind === "hardlink") await fs.link(includePath, path.join(tempDir, "other"))
			const before = await fs.lstat(includePath)
			const entries = await fs.readdir(tempDir)

			await expect(service.createWorktreeInclude(tempDir, "new")).rejects.toThrow(
				".worktreeinclude already exists",
			)

			expect(await fs.lstat(includePath)).toMatchObject({ ino: before.ino, mode: before.mode })
			expect(await fs.readdir(tempDir)).toEqual(entries)
			if (kind !== "directory") expect(await fs.readFile(includePath, "utf8")).toBe("old")
			if (kind === "hardlink") expect(await fs.readFile(path.join(tempDir, "other"), "utf8")).toBe("old")
		})

		it("allows only one concurrent creator", async () => {
			const values = ["first", "second"]
			const results = await Promise.allSettled(
				values.map((value) => service.createWorktreeInclude(tempDir, value)),
			)
			expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
			expect(results.filter((result) => result.status === "rejected")).toHaveLength(1)
			const winner = results.findIndex((result) => result.status === "fulfilled")
			expect(await fs.readFile(path.join(tempDir, ".worktreeinclude"), "utf8")).toBe(values[winner])
			expect(await fs.readdir(tempDir)).toEqual([".worktreeinclude"])
		})

		it.skipIf(process.platform === "win32")("preserves an existing symlink and its target", async () => {
			const includePath = path.join(tempDir, ".worktreeinclude")
			const target = path.join(tempDir, "target")
			await fs.writeFile(target, "private")
			await fs.symlink(target, includePath, "file")
			await expect(service.createWorktreeInclude(tempDir, "new")).rejects.toThrow(
				".worktreeinclude already exists",
			)
			expect(await fs.readlink(includePath)).toBe(target)
			expect(await fs.readFile(target, "utf8")).toBe("private")
		})

		it.skipIf(process.platform === "win32")("stops on an unexpected entry-check error", async () => {
			const parent = path.join(tempDir, "parent")
			await fs.writeFile(parent, "old")
			await expect(service.createWorktreeInclude(parent, "new")).rejects.toMatchObject({
				code: "ENOTDIR",
				syscall: "lstat",
			})
			expect(await fs.readFile(parent, "utf8")).toBe("old")
		})

		// Creating file symlinks can require extra privileges on Windows.
		it.skipIf(process.platform === "win32")("should reject a dangling .worktreeinclude symlink", async () => {
			const includePath = path.join(tempDir, ".worktreeinclude")
			const target = path.join(tempDir, "missing")
			await fs.symlink(target, includePath, "file")

			await expect(service.createWorktreeInclude(tempDir, "node_modules")).rejects.toThrow(
				".worktreeinclude already exists",
			)
			expect(await fs.readlink(includePath)).toBe(target)
			await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" })
		})
	})

	describe("copyWorktreeIncludeFiles", () => {
		let sourceDir: string
		let targetDir: string

		beforeEach(async () => {
			sourceDir = path.join(tempDir, "source")
			targetDir = path.join(tempDir, "target")
			await fs.mkdir(sourceDir, { recursive: true })
			await fs.mkdir(targetDir, { recursive: true })
		})

		it("should return empty array when no .worktreeinclude exists", async () => {
			await fs.writeFile(path.join(sourceDir, ".gitignore"), "node_modules")

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir)

			expect(result).toEqual([])
		})

		it("should return empty array when no .gitignore exists", async () => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "node_modules")

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir)

			expect(result).toEqual([])
		})

		it("should return empty array when patterns do not match", async () => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), "node_modules")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), ".env")
			await fs.mkdir(path.join(sourceDir, "node_modules"), { recursive: true })

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir)

			expect(result).toEqual([])
		})

		it("should copy single files", async () => {
			await fs.writeFile(path.join(sourceDir, ".worktreeinclude"), ".env.local")
			await fs.writeFile(path.join(sourceDir, ".gitignore"), ".env.local")
			await fs.writeFile(path.join(sourceDir, ".env.local"), "LOCAL_VAR=value")

			const result = await service.copyWorktreeIncludeFiles(sourceDir, targetDir)

			expect(result).toContain(".env.local")
			const copiedContent = await fs.readFile(path.join(targetDir, ".env.local"), "utf-8")
			expect(copiedContent).toBe("LOCAL_VAR=value")
		})
	})
})
