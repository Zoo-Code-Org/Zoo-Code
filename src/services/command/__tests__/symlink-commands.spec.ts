import fs from "fs/promises"
import type { FileHandle } from "fs/promises"
import type { BigIntStats } from "fs"
import path from "path"

import { getCommand, getCommands } from "../commands"

// Mock fs and path modules
vi.mock("fs/promises")
vi.mock("../../roo-config", () => ({
	getGlobalRooDirectory: vi.fn(() => "/mock/global/.roo"),
	getProjectRooDirectoryForCwd: vi.fn(() => "/mock/project/.roo"),
}))
vi.mock("../built-in-commands", () => ({
	getBuiltInCommands: vi.fn(() => Promise.resolve([])),
	getBuiltInCommand: vi.fn(() => Promise.resolve(undefined)),
	getBuiltInCommandNames: vi.fn(() => Promise.resolve([])),
}))

const mockFs = vi.mocked(fs)
// The command reader uses only these fields of BigIntStats.
const commandStats = {
	isFile: () => true,
	dev: 1n,
	ino: 42n,
	size: 12n,
	mtimeNs: 1n,
	ctimeNs: 1n,
} as BigIntStats

// Adapt the existing directory fixtures to the streaming discovery API.
beforeEach(() => {
	mockFs.realpath = vi.fn().mockImplementation(async (dirPath: string) => dirPath)
	mockFs.opendir = vi.fn().mockImplementation(async (dirPath: string) => {
		if (!(await mockFs.stat(dirPath)).isDirectory()) {
			throw new Error("Not a directory")
		}
		const entries = await mockFs.readdir(dirPath, { withFileTypes: true })
		return (async function* () {
			yield* entries
		})()
	})
})

describe("Symlink command support", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	describe("getCommand with symlinks", () => {
		it("does not select another source when the project command cannot be read", async () => {
			mockFs.realpath = vi.fn().mockImplementation(async (filePath: string) => filePath)
			mockFs.stat = vi.fn().mockResolvedValue({ isFile: () => true })
			mockFs.readFile = vi.fn().mockRejectedValue(new Error("File is unreadable"))

			await expect(getCommand("/test/cwd", "setup")).rejects.toThrow("could not be read")
			expect(mockFs.readFile).toHaveBeenCalledExactlyOnceWith(
				path.join("/mock/project", ".roo", "commands", "setup.md"),
				"utf-8",
			)
		})

		it.each(["unchanged", "changed before read", "changed during read", "changed path after read"] as const)(
			"binds an approved command to its %s file version",
			async (stage) => {
				const target = "/library/setup.md"
				const changed = { ...commandStats, ctimeNs: 2n }
				mockFs.realpath = vi.fn().mockResolvedValue(target)
				mockFs.stat = vi.fn().mockResolvedValue(commandStats)
				const handle = {
					stat: vi.fn().mockResolvedValue(commandStats),
					readFile: vi.fn().mockResolvedValue("Setup command"),
					close: vi.fn().mockResolvedValue(undefined),
				}
				// The double provides the three FileHandle methods used by this reader.
				mockFs.open = vi.fn().mockResolvedValue(handle as unknown as FileHandle)
				if (stage === "changed before read") {
					handle.stat.mockResolvedValue(changed)
				} else if (stage === "changed during read") {
					handle.stat.mockResolvedValueOnce(commandStats).mockResolvedValueOnce(changed)
				} else if (stage === "changed path after read") {
					let statCalls = 0
					mockFs.stat = vi.fn().mockImplementation(async () => (++statCalls === 4 ? changed : commandStats))
				}
				const load = getCommand("/test/cwd", "setup", async () => true)
				if (stage === "unchanged") {
					await expect(load).resolves.toMatchObject({ content: "Setup command", source: "project" })
					expect(handle.readFile).toHaveBeenCalledOnce()
				} else {
					await expect(load).rejects.toThrow("changed during approval")
				}
				expect(handle.close).toHaveBeenCalledOnce()
			},
		)

		it("should load command from a symlinked file", async () => {
			const commandContent = `---
description: Symlinked command
---

# Symlinked Command Content`

			const target = "/test/cwd/.roo/shared/symlinked-command.md"
			mockFs.realpath = vi.fn().mockResolvedValue(target)
			mockFs.stat = vi.fn().mockResolvedValue({ isFile: () => true })
			mockFs.readFile = vi.fn().mockResolvedValue(commandContent)

			const result = await getCommand("/test/cwd", "setup")

			expect(result?.content).toContain("Symlinked Command Content")
			expect(result?.description).toBe("Symlinked command")
			expect(result?.filePath).toBe(path.join("/mock/project", ".roo", "commands", "setup.md"))
			expect(mockFs.readFile).toHaveBeenCalledExactlyOnceWith(target, "utf-8")
		})

		it("should use symlink name for command name, not target name", async () => {
			const commandContent = `# Target Command`

			// Setup mocks for a symlink scenario where symlink name differs from target
			mockFs.realpath = vi.fn().mockResolvedValue("/test/cwd/.roo/shared/target.md")
			mockFs.stat = vi.fn().mockResolvedValue({ isFile: () => true })
			mockFs.readFile = vi.fn().mockResolvedValue(commandContent)

			const result = await getCommand("/test/cwd", "my-alias")

			// Command name should be from the requested name (symlink name)
			expect(result?.name).toBe("my-alias")
		})
		it("does not read a command redirected while approval is pending", async () => {
			mockFs.realpath = vi.fn().mockResolvedValue("/library/original.md")
			mockFs.stat = vi.fn().mockResolvedValue({ isFile: () => true })
			mockFs.readFile = vi.fn().mockResolvedValue("")
			const authorize = vi.fn(async () => {
				mockFs.realpath.mockResolvedValue("/library/replacement.md")
				return true
			})

			await expect(getCommand("/test/cwd", "my-alias", authorize)).rejects.toThrow("changed during approval")
			expect(authorize).toHaveBeenCalledExactlyOnceWith({
				entryPath: path.join("/mock/project", ".roo", "commands", "my-alias.md"),
				filePath: "/library/original.md",
				source: "project",
			})
			expect(mockFs.readFile).not.toHaveBeenCalled()
		})

		it("does not fall through to a global command when a project entry cannot be read", async () => {
			mockFs.realpath = vi.fn().mockImplementation((candidate: string) => Promise.resolve(candidate))
			mockFs.stat = vi.fn().mockResolvedValue({ isFile: () => true })
			mockFs.readFile = vi.fn().mockRejectedValueOnce(new Error("EACCES")).mockResolvedValue("Global content")

			await expect(getCommand("/test/cwd", "shared")).rejects.toThrow("could not be read")
			expect(mockFs.readFile).toHaveBeenCalledTimes(1)
		})

		it("stops when the approved project file cannot be opened", async () => {
			mockFs.realpath = vi.fn().mockImplementation(async (candidate: string) => candidate)
			mockFs.stat = vi.fn().mockResolvedValue({ isFile: () => true })
			mockFs.open = vi.fn().mockRejectedValue(new Error("EACCES"))
			mockFs.readFile = vi.fn().mockResolvedValue("Global content")

			await expect(getCommand("/test/cwd", "shared", async () => true)).rejects.toThrow("EACCES")
			expect(mockFs.open).toHaveBeenCalledOnce()
			expect(mockFs.readFile).not.toHaveBeenCalled()
		})
	})

	describe("getCommands with symlinks", () => {
		it("lists commands in name order within a directory", async () => {
			mockFs.opendir = vi.fn().mockImplementation(async function* (dirPath: string) {
				if (dirPath.includes("project")) {
					for (const name of ["zeta.md", "alpha.md"]) {
						yield { name, isFile: () => true, isSymbolicLink: () => false }
					}
				}
			})
			mockFs.readFile = vi.fn().mockResolvedValue("# Command")
			expect((await getCommands("/test/cwd")).map((command) => command.name)).toEqual(["alpha", "zeta"])
		})

		it("enumerates a shared directory once even when its parent has aliases", async () => {
			const link = (name: string) => ({ name, isFile: () => false, isSymbolicLink: () => true })
			mockFs.realpath = vi.fn().mockImplementation(async (dirPath: string) =>
				dirPath
					.replace(/\\/g, "/")
					.replace(/^.*\/mock\//, "/mock/")
					.replace("/alias/", "/shared/"),
			)
			mockFs.opendir = vi.fn().mockImplementation(async function* (dirPath: string) {
				if (dirPath.includes("project")) {
					yield link("first")
					yield link("second")
				} else if (!dirPath.includes("global")) {
					yield { name: "shared.md", isFile: () => true, isSymbolicLink: () => false }
				}
			})
			mockFs.readlink = vi
				.fn()
				.mockImplementation(async (linkPath: string) =>
					linkPath.endsWith("first") ? "/mock/shared/commands" : "/mock/alias/commands",
				)
			mockFs.lstat = vi.fn().mockResolvedValue({ isFile: () => false, isDirectory: () => true })
			mockFs.readFile = vi.fn().mockResolvedValue("# Shared command")

			expect(await getCommands("/test/cwd")).toEqual([expect.objectContaining({ name: "shared" })])
			expect(mockFs.opendir).toHaveBeenCalledTimes(3) // Global, project, and one shared directory.
			expect(mockFs.readFile).toHaveBeenCalledTimes(1)
		})

		it("accepts a file at the symlink depth limit and rejects one beyond it", async () => {
			const link = (name: string) => ({ name, isFile: () => false, isSymbolicLink: () => true })
			mockFs.opendir = vi.fn().mockImplementation(async function* (dirPath: string) {
				if (dirPath.includes("project")) {
					yield link("allowed.md")
					yield link("too-deep.md")
				}
			})
			mockFs.readlink = vi.fn().mockImplementation(async (linkPath: string) => {
				const name = path.basename(linkPath)
				const match = /^(allowed|too-deep)(?:-(\d+))?\.md$/.exec(name)
				if (!match) throw new Error("Unexpected link")
				const step = Number(match[2] ?? 0) + 1
				return `/mock/${match[1]}-${step}.md`
			})
			mockFs.lstat = vi.fn().mockImplementation(async (target: string) => {
				const isFinalFile = target.endsWith("allowed-5.md") || target.endsWith("too-deep-6.md")
				return { isFile: () => isFinalFile, isSymbolicLink: () => !isFinalFile, isDirectory: () => false }
			})
			mockFs.readFile = vi.fn().mockResolvedValue("# Command")

			const names = (await getCommands("/test/cwd")).map((command) => command.name)
			expect(names).toContain("allowed-4")
			expect(names).not.toContain("too-deep-5")
		})

		it("uses the shallow path to a shared directory before a longer alias", async () => {
			const link = (name: string) => ({ name, isFile: () => false, isSymbolicLink: () => true })
			const normalized = (filePath: string) => filePath.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "")
			mockFs.opendir = vi.fn().mockImplementation(async function* (dirPath: string) {
				const directory = normalized(dirPath)
				if (directory.includes("project")) {
					yield link("a-long")
					yield link("z-short")
				} else if (directory === "/mock/shared") {
					yield link("deep")
				} else if (directory === "/mock/deep") {
					yield { name: "leaf.md", isFile: () => true, isSymbolicLink: () => false }
				}
			})
			mockFs.readlink = vi.fn().mockImplementation(async (linkPath: string) => {
				const targets: Record<string, string> = {
					"a-long": "/mock/hop1",
					hop1: "/mock/hop2",
					hop2: "/mock/shared",
					"z-short": "/mock/shared",
					deep: "/mock/deep",
				}
				return targets[path.basename(linkPath)]
			})
			mockFs.lstat = vi.fn().mockImplementation(async (target: string) => ({
				isFile: () => false,
				isDirectory: () => normalized(target) === "/mock/shared" || normalized(target) === "/mock/deep",
				isSymbolicLink: () => normalized(target) === "/mock/hop1" || normalized(target) === "/mock/hop2",
			}))
			mockFs.readFile = vi.fn().mockResolvedValue("# Leaf")

			expect((await getCommands("/test/cwd")).map((command) => command.name)).toContain("leaf")
			expect(
				mockFs.opendir.mock.calls.some(([directory]) => normalized(String(directory)) === "/mock/shared"),
			).toBe(true)
		})

		it("stops streaming entries once the shared source budget runs out", async () => {
			let visited = 0
			let openDirectories = 0
			let peakOpenDirectories = 0
			mockFs.opendir = vi.fn().mockImplementation(async function* (dirPath: string) {
				peakOpenDirectories = Math.max(peakOpenDirectories, ++openDirectories)
				try {
					if (dirPath.includes("project")) {
						yield { name: "direct.md", isFile: () => true, isSymbolicLink: () => false }
						for (const name of ["first", "second", "third"]) {
							yield { name, isFile: () => false, isSymbolicLink: () => true }
						}
					} else if (!dirPath.includes("global")) {
						for (let i = 0; i < 3000; i++) {
							visited++
							yield { name: `ignored-${i}.txt`, isFile: () => true, isSymbolicLink: () => false }
						}
					}
				} finally {
					openDirectories--
				}
			})
			mockFs.readlink = vi
				.fn()
				.mockImplementation(async (linkPath: string) => `/mock/${linkPath.split(/[\\/]/).pop()}-dir`)
			mockFs.lstat = vi.fn().mockResolvedValue({ isFile: () => false, isDirectory: () => true })
			mockFs.readFile = vi.fn().mockResolvedValue("# Direct command")

			expect(await getCommands("/test/cwd")).toEqual([expect.objectContaining({ name: "direct" })])
			expect(visited).toBe(4096 - 4)
			expect(mockFs.opendir).not.toHaveBeenCalledWith(expect.stringContaining("third-dir"))
			expect(peakOpenDirectories).toBe(1)
			expect(openDirectories).toBe(0)
		})

		it("scans project commands after the global source reaches its entry limit", async () => {
			let globalEntriesRead = 0
			let globalClosed = false
			mockFs.opendir = vi.fn().mockImplementation(async function* (dirPath: string) {
				const directory = dirPath.replace(/\\/g, "/")
				if (directory.includes("/global/")) {
					try {
						for (let index = 0; index < 5000; index++) {
							globalEntriesRead++
							yield { name: `ignored-${index}.txt`, isFile: () => true, isSymbolicLink: () => false }
						}
					} finally {
						globalClosed = true
					}
				} else if (directory.includes("/project/")) {
					yield { name: "project.md", isFile: () => true, isSymbolicLink: () => false }
				}
			})
			mockFs.readFile = vi.fn().mockResolvedValue("# Project command")

			expect((await getCommands("/test/cwd")).map(({ name, source }) => ({ name, source }))).toEqual([
				{ name: "project", source: "project" },
			])
			expect(globalEntriesRead).toBe(4096)
			expect(globalClosed).toBe(true)
		})

		it("should discover commands from symlinked files", async () => {
			const regularContent = `# Regular Command`
			const symlinkedContent = `# Symlinked Command`

			mockFs.stat = vi.fn().mockResolvedValue({ isDirectory: () => true })

			// Mock readdir to return both regular file and symlink
			mockFs.readdir = vi.fn().mockResolvedValue([
				{
					name: "regular.md",
					isFile: () => true,
					isSymbolicLink: () => false,
					parentPath: "/mock/project/.roo/commands",
				},
				{
					name: "symlink.md",
					isFile: () => false,
					isSymbolicLink: () => true,
					parentPath: "/mock/project/.roo/commands",
				},
			])

			// Mock readlink for symlink resolution
			mockFs.readlink = vi.fn().mockResolvedValue("../shared/actual-command.md")

			// Mock lstat for symlink target type checking (lstat doesn't follow symlinks)
			mockFs.lstat = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.replace(/\\/g, "/")
				if (normalizedPath.includes("commands")) {
					return Promise.resolve({ isDirectory: () => true })
				}
				// Return file stats for the resolved symlink target
				return Promise.resolve({
					isFile: () => true,
					isDirectory: () => false,
					isSymbolicLink: () => false,
				})
			})

			// Mock stat for directory checking
			mockFs.stat = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.replace(/\\/g, "/")
				if (normalizedPath.includes("commands")) {
					return Promise.resolve({ isDirectory: () => true })
				}
				return Promise.resolve({
					isFile: () => true,
					isDirectory: () => false,
					isSymbolicLink: () => false,
				})
			})

			// Mock readFile for content
			mockFs.readFile = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.toString().replace(/\\/g, "/")
				if (normalizedPath.includes("regular.md")) {
					return Promise.resolve(regularContent)
				}
				if (normalizedPath.includes("actual-command.md")) {
					return Promise.resolve(symlinkedContent)
				}
				return Promise.reject(new Error("File not found"))
			})

			const result = await getCommands("/test/cwd")

			expect(result.length).toBe(2)

			const regularCmd = result.find((c) => c.name === "regular")
			const symlinkCmd = result.find((c) => c.name === "symlink")

			expect(regularCmd?.content).toContain("Regular Command")
			expect(symlinkCmd?.content).toContain("Symlinked Command")
		})

		it.skipIf(process.platform === "win32")("should discover commands from symlinked directories", async () => {
			const nestedContent = `# Nested Command from Symlinked Dir`

			// Mock lstat for symlink target type checking (lstat doesn't follow symlinks)
			mockFs.lstat = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.replace(/\\/g, "/")
				if (normalizedPath.includes("commands") || normalizedPath.includes("shared-commands")) {
					return Promise.resolve({
						isDirectory: () => true,
						isFile: () => false,
						isSymbolicLink: () => false,
					})
				}
				return Promise.resolve({
					isFile: () => true,
					isDirectory: () => false,
					isSymbolicLink: () => false,
				})
			})

			// First stat check for directory
			mockFs.stat = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.replace(/\\/g, "/")
				if (normalizedPath.includes("commands") || normalizedPath.includes("shared-commands")) {
					return Promise.resolve({
						isDirectory: () => true,
						isFile: () => false,
						isSymbolicLink: () => false,
					})
				}
				return Promise.resolve({
					isFile: () => true,
					isDirectory: () => false,
					isSymbolicLink: () => false,
				})
			})

			// First readdir returns a symlink to directory
			mockFs.readdir = vi.fn().mockImplementation((dirPath: string) => {
				const normalizedPath = dirPath.replace(/\\/g, "/")
				if (normalizedPath.includes("commands") && !normalizedPath.includes("shared")) {
					return Promise.resolve([
						{
							name: "linked-dir",
							isFile: () => false,
							isSymbolicLink: () => true,
							parentPath: "/mock/project/.roo/commands",
						},
					])
				}
				// Return files from the resolved symlink directory
				return Promise.resolve([
					{
						name: "nested.md",
						isFile: () => true,
						isSymbolicLink: () => false,
						parentPath: normalizedPath,
					},
				])
			})

			// Mock readlink for symlink to directory
			mockFs.readlink = vi.fn().mockResolvedValue("/mock/shared-commands")

			// Mock readFile for content
			mockFs.readFile = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.toString().replace(/\\/g, "/")
				if (normalizedPath.includes("nested.md")) {
					return Promise.resolve(nestedContent)
				}
				return Promise.reject(new Error("File not found"))
			})

			const result = await getCommands("/test/cwd")

			// Find a command that was discovered from the symlinked directory
			const nestedCmd = result.find((c) => c.name === "nested")
			expect(nestedCmd).toBeDefined()
			expect(nestedCmd?.content).toContain("Nested Command from Symlinked Dir")
		})

		// Note: Nested symlinks (symlink -> symlink -> file) are automatically followed by fs.stat,
		// so they work transparently. The MAX_DEPTH protection prevents infinite loops.

		it("should handle cyclic symlinks gracefully (MAX_DEPTH protection)", async () => {
			// Create a cyclic symlink scenario
			// Mock lstat to return symlink for all targets (creating infinite loop)
			mockFs.lstat = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.replace(/\\/g, "/")
				if (normalizedPath.includes("commands")) {
					return Promise.resolve({
						isDirectory: () => true,
						isFile: () => false,
						isSymbolicLink: () => false,
					})
				}
				// All symlink targets are symlinks (infinite loop)
				return Promise.resolve({
					isFile: () => false,
					isDirectory: () => false,
					isSymbolicLink: () => true,
				})
			})

			mockFs.stat = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.replace(/\\/g, "/")
				if (normalizedPath.includes("commands")) {
					return Promise.resolve({
						isDirectory: () => true,
						isFile: () => false,
						isSymbolicLink: () => false,
					})
				}
				// All symlink targets are symlinks (infinite loop)
				return Promise.resolve({
					isFile: () => false,
					isDirectory: () => false,
					isSymbolicLink: () => true,
				})
			})

			mockFs.readdir = vi.fn().mockResolvedValue([
				{
					name: "cyclic.md",
					isFile: () => false,
					isSymbolicLink: () => true,
					parentPath: "/mock/project/.roo/commands",
				},
			])

			// Cyclic symlink - always points to another symlink
			mockFs.readlink = vi.fn().mockResolvedValue("../another-link.md")

			mockFs.readFile = vi.fn().mockRejectedValue(new Error("File not found"))

			// Should not throw, just gracefully handle the cyclic symlink
			const result = await getCommands("/test/cwd")

			// The cyclic command should not be included (it can't be resolved)
			expect(result.find((c) => c.name === "cyclic")).toBeUndefined()
		})

		it("should handle broken symlinks gracefully", async () => {
			const regularContent = `# Regular Command`

			// Mock lstat for symlink target type checking
			mockFs.lstat = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.replace(/\\/g, "/")
				if (normalizedPath.includes("commands")) {
					return Promise.resolve({
						isDirectory: () => true,
						isFile: () => false,
						isSymbolicLink: () => false,
					})
				}
				if (normalizedPath.includes("nonexistent")) {
					return Promise.reject(new Error("ENOENT: no such file or directory"))
				}
				return Promise.resolve({
					isFile: () => true,
					isDirectory: () => false,
					isSymbolicLink: () => false,
				})
			})

			mockFs.stat = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.replace(/\\/g, "/")
				if (normalizedPath.includes("commands")) {
					return Promise.resolve({
						isDirectory: () => true,
						isFile: () => false,
						isSymbolicLink: () => false,
					})
				}
				if (normalizedPath.includes("nonexistent")) {
					return Promise.reject(new Error("ENOENT: no such file or directory"))
				}
				return Promise.resolve({
					isFile: () => true,
					isDirectory: () => false,
					isSymbolicLink: () => false,
				})
			})

			mockFs.readdir = vi.fn().mockResolvedValue([
				{
					name: "regular.md",
					isFile: () => true,
					isSymbolicLink: () => false,
					parentPath: "/mock/project/.roo/commands",
				},
				{
					name: "broken.md",
					isFile: () => false,
					isSymbolicLink: () => true,
					parentPath: "/mock/project/.roo/commands",
				},
				{
					name: "valid.md",
					isFile: () => false,
					isSymbolicLink: () => true,
					parentPath: "/mock/project/.roo/commands",
				},
			])

			// Broken symlink points to nonexistent file
			mockFs.readlink = vi
				.fn()
				.mockImplementation(async (linkPath: string) =>
					linkPath.endsWith("broken.md") ? "../nonexistent.md" : "../valid-target.md",
				)

			mockFs.readFile = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.toString().replace(/\\/g, "/")
				if (normalizedPath.includes("regular.md")) {
					return Promise.resolve(regularContent)
				}
				if (normalizedPath.includes("valid-target.md")) {
					return Promise.resolve("# Valid Command")
				}
				return Promise.reject(new Error("ENOENT: no such file or directory"))
			})

			// Should not throw, just skip the broken symlink
			const result = await getCommands("/test/cwd")

			expect(result.map((command) => command.name)).toEqual(["regular", "valid"])
		})

		it("should use symlink name for command name when symlink points to file", async () => {
			const targetContent = `# Target File Content`

			// Mock lstat for symlink target type checking (lstat doesn't follow symlinks)
			mockFs.lstat = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.replace(/\\/g, "/")
				if (normalizedPath.includes("commands")) {
					return Promise.resolve({
						isDirectory: () => true,
						isFile: () => false,
						isSymbolicLink: () => false,
					})
				}
				// Return file stats for the resolved symlink target
				return Promise.resolve({
					isFile: () => true,
					isDirectory: () => false,
					isSymbolicLink: () => false,
				})
			})

			mockFs.stat = vi.fn().mockImplementation((filePath: string) => {
				const normalizedPath = filePath.replace(/\\/g, "/")
				if (normalizedPath.includes("commands")) {
					return Promise.resolve({
						isDirectory: () => true,
						isFile: () => false,
						isSymbolicLink: () => false,
					})
				}
				return Promise.resolve({
					isFile: () => true,
					isDirectory: () => false,
					isSymbolicLink: () => false,
				})
			})

			mockFs.readdir = vi.fn().mockResolvedValue([
				{
					name: "my-alias.md", // Symlink name
					isFile: () => false,
					isSymbolicLink: () => true,
					parentPath: "/mock/project/.roo/commands",
				},
			])

			// Symlink points to file with different name
			mockFs.readlink = vi.fn().mockResolvedValue("../shared/actual-target-name.md")

			mockFs.readFile = vi.fn().mockResolvedValue(targetContent)

			const result = await getCommands("/test/cwd")

			expect(result.length).toBe(1)
			// Command name should be from symlink, not target
			expect(result[0].name).toBe("my-alias")
			expect(result[0].content).toContain("Target File Content")
		})
	})
})
