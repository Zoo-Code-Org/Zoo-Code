import * as path from "path"
import * as childProcess from "child_process"
import { listFiles } from "../list-files"
import { directoryExists } from "../../../services/roo-config"

vi.mock("child_process")
vi.mock("fs")
vi.mock("../../../services/roo-config", () => ({
	directoryExists: vi.fn().mockResolvedValue(true),
}))
vi.mock("vscode", () => ({
	env: {
		appRoot: "/mock/vscode/app/root",
	},
}))

vi.mock("../../ripgrep", () => ({
	getBinPath: vi.fn().mockResolvedValue("/mock/path/to/rg"),
}))

vi.mock("../list-files", async () => {
	const actual = await vi.importActual("../list-files")
	return {
		...actual,
		handleSpecialDirectories: vi.fn(),
	}
})

describe("listFiles", () => {
	it("should return empty array immediately when limit is 0", async () => {
		const result = await listFiles("/test/path", true, 0)

		expect(result).toEqual([[], false])
	})
})

// Mock ripgrep to avoid filesystem dependencies
vi.mock("../../ripgrep", () => ({
	getBinPath: vi.fn().mockResolvedValue("/mock/path/to/rg"),
}))

// Mock vscode
vi.mock("vscode", () => ({
	env: {
		appRoot: "/mock/app/root",
	},
}))

// Mock filesystem operations
vi.mock("fs", () => ({
	promises: {
		lstat: vi.fn().mockRejectedValue(new Error("Not found")),
		readFile: vi.fn().mockResolvedValue(""),
		readdir: vi.fn().mockResolvedValue([]),
		stat: vi.fn().mockResolvedValue({ isDirectory: () => true }),
	},
}))

// Import fs to set up mocks
import * as fs from "fs"

vi.mock("child_process", () => ({
	spawn: vi.fn(),
}))

vi.mock("../../path", () => ({
	arePathsEqual: vi.fn().mockReturnValue(false),
}))

const createMockRipgrepProcess = (chunks: string[] = [], exitCode = 0) => ({
	stdout: {
		on: vi.fn((event, callback) => {
			if (event === "data") {
				for (const chunk of chunks) {
					callback(chunk)
				}
			}
		}),
	},
	stderr: {
		on: vi.fn(),
	},
	on: vi.fn((event, callback) => {
		if (event === "close") {
			callback(exitCode)
		}
		if (event === "error") {
			// No error simulation
		}
	}),
	kill: vi.fn(),
})

function resetFsPromiseMocks() {
	vi.mocked(fs.promises.lstat).mockReset()
	vi.mocked(fs.promises.lstat).mockRejectedValue(new Error("Not found"))
	vi.mocked(fs.promises.readFile).mockReset()
	vi.mocked(fs.promises.readFile).mockResolvedValue("")
	vi.mocked(fs.promises.readdir).mockReset()
	vi.mocked(fs.promises.readdir).mockResolvedValue([])
	vi.mocked(fs.promises.stat).mockReset()
	vi.mocked(fs.promises.stat).mockResolvedValue({ isDirectory: () => true } as any)
	vi.mocked(directoryExists).mockReset()
	vi.mocked(directoryExists).mockResolvedValue(true)
}

describe("list-files symlink support", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		resetFsPromiseMocks()
	})

	it.each([false, true])("blocks ripgrep link traversal with recursive=%s", async (recursive) => {
		const mockSpawn = vi.mocked(childProcess.spawn)
		mockSpawn.mockReturnValue(createMockRipgrepProcess(["test-file.txt\n"]) as any)

		const testDir = "/test/dir"
		await listFiles(testDir, recursive, 100, false)

		const [rgPath, args, options] = mockSpawn.mock.calls[0]
		expect(rgPath).toBe("/mock/path/to/rg")
		expect(args).toEqual(expect.arrayContaining(["--files", "--hidden", "--no-follow"]))
		expect(args).not.toContain("--no-config")
		expect(args).not.toContain("--follow")
		expect(args.at(-1)).toBe(".")
		expect(options).toMatchObject({ cwd: path.resolve(testDir) })
	})

	it("preserves link names without following their targets in a tool listing", async () => {
		// The process double provides the events used by execRipgrep.
		vi.mocked(childProcess.spawn).mockReturnValue(
			createMockRipgrepProcess(["plain.txt\n"]) as unknown as ReturnType<typeof childProcess.spawn>,
		)
		vi.mocked(fs.promises.readdir).mockResolvedValue([
			// readdir's other Dirent methods are not used by this listing.
			{ name: "linked.txt", isDirectory: () => false, isSymbolicLink: () => true } as unknown as fs.Dirent<
				Buffer<ArrayBuffer>
			>,
		])

		const [files] = await listFiles("/test/dir", true, 100, false)

		expect(files).toContain(path.resolve("/test/dir/linked.txt"))
		expect(files).toContain(path.resolve("/test/dir/plain.txt"))
		expect(vi.mocked(fs.promises.readdir)).toHaveBeenCalledWith(path.resolve("/test/dir"), {
			withFileTypes: true,
		})
	})

	it.each([false, true])("keeps a top-level link name when a %s listing reaches its cap", async (recursive) => {
		vi.mocked(childProcess.spawn).mockReturnValue(
			createMockRipgrepProcess(["a.txt\nb.txt\n"]) as unknown as ReturnType<typeof childProcess.spawn>,
		)
		vi.mocked(fs.promises.readdir).mockResolvedValue([
			{ name: "linked.txt", isDirectory: () => false, isSymbolicLink: () => true } as unknown as fs.Dirent<
				Buffer<ArrayBuffer>
			>,
		])

		const [files, didHitLimit] = await listFiles("/test/dir", recursive, 2, false)

		expect(didHitLimit).toBe(true)
		expect(files).toHaveLength(2)
		expect(files).toContain(path.resolve("/test/dir/linked.txt"))
		expect(vi.mocked(childProcess.spawn).mock.calls[0][1]).toContain("--no-follow")
	})

	it.each([false, true])("hides an ignored top-level link at the %s listing cap", async (recursive) => {
		vi.mocked(childProcess.spawn).mockReturnValue(
			createMockRipgrepProcess(["a.txt\nb.txt\n"]) as unknown as ReturnType<typeof childProcess.spawn>,
		)
		vi.mocked(fs.promises.readdir).mockResolvedValue([
			{ name: "linked.txt", isDirectory: () => false, isSymbolicLink: () => true } as unknown as fs.Dirent<
				Buffer<ArrayBuffer>
			>,
		])
		// The ignore-file probe only needs the isFile member of Stats.
		vi.mocked(fs.promises.lstat).mockImplementation(async (filePath) => {
			if (String(filePath) === path.resolve("/test/dir/.gitignore")) {
				return { isFile: () => true } as unknown as fs.Stats
			}
			throw new Error("Not found")
		})
		vi.mocked(fs.promises.readFile).mockResolvedValue("linked.txt")

		const [files] = await listFiles("/test/dir", recursive, 2, false)

		expect(files).toEqual([path.resolve("/test/dir/a.txt"), path.resolve("/test/dir/b.txt")])
		expect(files).not.toContain(path.resolve("/test/dir/linked.txt"))
	})

	it("hides a root-ignored link when the listing is below its cap", async () => {
		vi.mocked(childProcess.spawn).mockReturnValue(
			createMockRipgrepProcess(["plain.txt\n"]) as unknown as ReturnType<typeof childProcess.spawn>,
		)
		vi.mocked(fs.promises.readdir).mockResolvedValue([
			{ name: "linked.txt", isDirectory: () => false, isSymbolicLink: () => true } as unknown as fs.Dirent<
				Buffer<ArrayBuffer>
			>,
		])
		vi.mocked(fs.promises.lstat).mockImplementation(async (filePath) => {
			if (String(filePath) === path.resolve("/test/dir/.gitignore")) {
				return { isFile: () => true } as unknown as fs.Stats
			}
			throw new Error("Not found")
		})
		vi.mocked(fs.promises.readFile).mockResolvedValue("linked.txt")

		const [files, didHitLimit] = await listFiles("/test/dir", false, 10, false)

		expect(files).toEqual([path.resolve("/test/dir/plain.txt")])
		expect(didHitLimit).toBe(false)
	})

	it("does not mark a nonrecursive listing as capped below the limit", async () => {
		vi.mocked(childProcess.spawn).mockReturnValue(
			createMockRipgrepProcess(["plain.txt\n"]) as unknown as ReturnType<typeof childProcess.spawn>,
		)

		const [files, didHitLimit] = await listFiles("/test/dir", false, 10, false)

		expect(files).toEqual([path.resolve("/test/dir/plain.txt")])
		expect(didHitLimit).toBe(false)
	})

	it.each([false, true])("deduplicates a top-level link already in a capped %s listing", async (recursive) => {
		vi.mocked(childProcess.spawn).mockReturnValue(
			createMockRipgrepProcess(["linked.txt\nplain.txt\n"]) as unknown as ReturnType<typeof childProcess.spawn>,
		)
		vi.mocked(fs.promises.readdir).mockResolvedValue([
			{ name: "linked.txt", isDirectory: () => false, isSymbolicLink: () => true } as unknown as fs.Dirent<
				Buffer<ArrayBuffer>
			>,
		])

		const [files, didHitLimit] = await listFiles("/test/dir", recursive, 2, false)

		expect(didHitLimit).toBe(true)
		expect(files).toEqual([path.resolve("/test/dir/linked.txt"), path.resolve("/test/dir/plain.txt")])
	})

	it.each([false, true])("keeps a link and a directory before files at a %s listing cap", async (recursive) => {
		vi.mocked(childProcess.spawn).mockReturnValue(
			createMockRipgrepProcess(["a.txt\nb.txt\n"]) as unknown as ReturnType<typeof childProcess.spawn>,
		)
		vi.mocked(fs.promises.readdir).mockResolvedValue([
			{ name: "folder", isDirectory: () => true, isSymbolicLink: () => false } as unknown as fs.Dirent<
				Buffer<ArrayBuffer>
			>,
			{ name: "linked.txt", isDirectory: () => false, isSymbolicLink: () => true } as unknown as fs.Dirent<
				Buffer<ArrayBuffer>
			>,
		])

		const [files, didHitLimit] = await listFiles("/test/dir", recursive, 2, false)

		expect(didHitLimit).toBe(true)
		expect(files).toEqual([path.resolve("/test/dir/linked.txt"), `${path.resolve("/test/dir/folder")}/`])
	})

	it("does not add link names to a capped listing that follows links", async () => {
		vi.mocked(childProcess.spawn).mockReturnValue(
			createMockRipgrepProcess(["a.txt\nb.txt\n"]) as unknown as ReturnType<typeof childProcess.spawn>,
		)
		vi.mocked(fs.promises.readdir).mockResolvedValue([
			{ name: "linked.txt", isDirectory: () => false, isSymbolicLink: () => true } as unknown as fs.Dirent<
				Buffer<ArrayBuffer>
			>,
		])

		const [files] = await listFiles("/test/dir", true, 2)

		expect(files).toEqual([path.resolve("/test/dir/a.txt"), path.resolve("/test/dir/b.txt")])
	})

	it("preserves link traversal for existing non-tool callers", async () => {
		const mockSpawn = vi.mocked(childProcess.spawn)
		// The process double provides the events used by execRipgrep.
		mockSpawn.mockReturnValue(
			createMockRipgrepProcess(["plain.txt\n"]) as unknown as ReturnType<typeof childProcess.spawn>,
		)

		await listFiles("/test/dir", true, 100)

		expect(mockSpawn.mock.calls[0][1]).toContain("--follow")
		expect(mockSpawn.mock.calls[0][1]).not.toContain("--no-config")
	})

	it.each([false, true])(
		"isolates approved tool listing from inherited ripgrep config, recursive=%s",
		async (recursive) => {
			vi.mocked(childProcess.spawn).mockReturnValue(
				createMockRipgrepProcess(["plain.txt\n"]) as unknown as ReturnType<typeof childProcess.spawn>,
			)

			await listFiles("/test/dir", recursive, 100, false, { ignoreRipgrepConfig: true })

			expect(vi.mocked(childProcess.spawn).mock.calls[0][1]).toContain("--no-config")
		},
	)

	it("should keep ignored ancestor directories like /tmp from excluding recursive file results", async () => {
		const mockSpawn = vi.mocked(childProcess.spawn)
		mockSpawn.mockReturnValue(createMockRipgrepProcess(["nested/deep/deep-nested-file.ts\n"]) as any)

		const testDir = "/tmp/roo-test-workspace/list-files-tool-fixture"

		const [files] = await listFiles(testDir, true, 100)

		const [, args, options] = mockSpawn.mock.calls[0]
		expect(args).toContain("!**/tmp/**")
		expect(args[args.length - 1]).toBe(".")
		expect(options).toMatchObject({ cwd: path.resolve(testDir) })
		expect(files).toContain(path.resolve(testDir, "nested", "deep", "deep-nested-file.ts"))
	})

	it("should ensure first-level directories are included when limit is reached", async () => {
		// Mock fs.promises.readdir to simulate a directory structure
		const mockReaddir = vi.mocked(fs.promises.readdir)

		// Root directory with first-level directories
		mockReaddir.mockResolvedValueOnce([
			{ name: "a_dir", isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false } as any,
			{ name: "b_dir", isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false } as any,
			{ name: "c_dir", isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false } as any,
			{ name: "file1.txt", isDirectory: () => false, isSymbolicLink: () => false, isFile: () => true } as any,
			{ name: "file2.txt", isDirectory: () => false, isSymbolicLink: () => false, isFile: () => true } as any,
		])

		// Mock ripgrep to return many files (simulating hitting the limit)
		const mockSpawn = vi.mocked(childProcess.spawn)
		const paths =
			[
				"a_dir/",
				"a_dir/subdir1/",
				"a_dir/subdir1/file1.txt",
				"a_dir/subdir1/file2.txt",
				"a_dir/subdir2/",
				"a_dir/subdir2/file3.txt",
				"a_dir/file4.txt",
				"a_dir/file5.txt",
				"file1.txt",
				"file2.txt",
				// Note: b_dir and c_dir are missing from ripgrep output
			].join("\n") + "\n"
		mockSpawn.mockReturnValue(createMockRipgrepProcess([paths]) as any)

		// Mock fs.promises.lstat to simulate .gitignore doesn't exist
		vi.mocked(fs.promises.lstat).mockRejectedValue(new Error("File not found"))

		// Call listFiles with recursive=true and a small limit
		const [results, limitReached] = await listFiles("/test/dir", true, 10)

		// Verify that we got results and hit the limit
		expect(results.length).toBe(10)
		expect(limitReached).toBe(true)

		// Count directories in results
		const directories = results.filter((r) => r.endsWith("/"))

		// We should have at least the 3 first-level directories
		// even if ripgrep didn't return all of them
		expect(directories.length).toBeGreaterThanOrEqual(3)

		// Verify all first-level directories are included
		const hasADir = results.some((r) => r.endsWith("a_dir/"))
		const hasBDir = results.some((r) => r.endsWith("b_dir/"))
		const hasCDir = results.some((r) => r.endsWith("c_dir/"))

		expect(hasADir).toBe(true)
		expect(hasBDir).toBe(true)
		expect(hasCDir).toBe(true)
	})
})

describe("hidden directory exclusion", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		resetFsPromiseMocks()
	})

	it("should exclude .git subdirectories from recursive directory listing", async () => {
		// Mock filesystem structure with .git subdirectories
		const mockReaddir = vi.mocked(fs.promises.readdir)

		// Mock the directory structure:
		// /test/
		//   .git/
		//     hooks/
		//     objects/
		//   src/
		//     components/
		mockReaddir
			.mockResolvedValueOnce([
				{ name: ".git", isDirectory: () => true, isSymbolicLink: () => false },
				{ name: "src", isDirectory: () => true, isSymbolicLink: () => false },
			] as any)
			.mockResolvedValueOnce([
				// src subdirectories (should be included)
				{ name: "components", isDirectory: () => true, isSymbolicLink: () => false },
			] as any)
			.mockResolvedValueOnce([] as any) // components/ is empty

		// Mock ripgrep to return no files
		const mockSpawn = vi.mocked(childProcess.spawn)
		mockSpawn.mockReturnValue(createMockRipgrepProcess() as any)

		// Call listFiles with recursive=true
		const [result] = await listFiles("/test", true, 100)

		// Verify that .git subdirectories are NOT included
		const directories = result.filter((item) => item.endsWith("/"))

		// More specific checks - look for exact paths
		const hasSrcDir = directories.some((dir) => dir.endsWith("/test/src/") || dir.endsWith("src/"))
		const hasComponentsDir = directories.some(
			(dir) =>
				dir.endsWith("/test/src/components/") || dir.endsWith("src/components/") || dir.includes("components/"),
		)
		const hasGitDir = directories.some((dir) => dir.includes(".git/"))

		// Should include src/ and src/components/ but NOT .git/ or its subdirectories
		expect(hasSrcDir).toBe(true)
		expect(hasComponentsDir).toBe(true)

		// Should NOT include .git (hidden directories are excluded)
		expect(hasGitDir).toBe(false)
	})

	it("should allow explicit targeting of hidden directories", async () => {
		// Mock filesystem structure for explicit .roo-memory targeting
		const mockReaddir = vi.mocked(fs.promises.readdir)

		// Mock .roo-memory directory contents
		mockReaddir.mockResolvedValueOnce([
			{ name: "tasks", isDirectory: () => true, isSymbolicLink: () => false },
			{ name: "context", isDirectory: () => true, isSymbolicLink: () => false },
		] as any)

		// Mock ripgrep to return no files
		const mockSpawn = vi.mocked(childProcess.spawn)
		mockSpawn.mockReturnValue(createMockRipgrepProcess() as any)

		// Call listFiles explicitly targeting .roo-memory directory
		const [result] = await listFiles("/test/.roo-memory", true, 100)

		// When explicitly targeting a hidden directory, its subdirectories should be included
		const directories = result.filter((item) => item.endsWith("/"))

		const hasTasksDir = directories.some((dir) => dir.includes(".roo-memory/tasks/") || dir.includes("tasks/"))
		const hasContextDir = directories.some(
			(dir) => dir.includes(".roo-memory/context/") || dir.includes("context/"),
		)

		expect(hasTasksDir).toBe(true)
		expect(hasContextDir).toBe(true)
	})

	it("should include top-level files when recursively listing a hidden directory that's also in DIRS_TO_IGNORE", async () => {
		// This test specifically addresses the bug where files at the root level of .roo/temp
		// were being excluded when using recursive listing
		const mockSpawn = vi.mocked(childProcess.spawn)
		mockSpawn.mockReturnValue(createMockRipgrepProcess(["teste1.md\n", "22/test2.md\n"]) as any)

		// Mock directory listing for .roo/temp
		const mockReaddir = vi.mocked(fs.promises.readdir)
		mockReaddir.mockResolvedValueOnce([{ name: "22", isDirectory: () => true, isSymbolicLink: () => false }] as any)

		// Call listFiles targeting .roo/temp (which is both hidden and in DIRS_TO_IGNORE)
		const [files] = await listFiles("/test/.roo/temp", true, 100)

		// Verify ripgrep was called with correct arguments
		const [, args] = mockSpawn.mock.calls[0]
		expect(args).toContain("--no-ignore-vcs")
		expect(args).toContain("--no-ignore")

		// Check for the inclusion patterns that should be added
		expect(args).toContain("-g")
		const gIndex = args.indexOf("-g")
		expect(args[gIndex + 1]).toBe("*")

		// Verify that both top-level and nested files are included
		const fileNames = files.map((f) => path.basename(f))
		expect(fileNames).toContain("teste1.md")
		expect(fileNames).toContain("test2.md")

		// Ensure the top-level file is actually included
		const topLevelFile = files.find((f) => f.endsWith("teste1.md"))
		expect(topLevelFile).toBeTruthy()
	})
})

describe("buildRecursiveArgs edge cases", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		resetFsPromiseMocks()
	})

	it("should correctly detect hidden directories with trailing slashes", async () => {
		const mockSpawn = vi.mocked(childProcess.spawn)
		mockSpawn.mockReturnValue(createMockRipgrepProcess(["file.txt\n"]) as any)

		// Test with trailing slash on hidden directory
		await listFiles("/test/.hidden/", true, 100)

		const [, args] = mockSpawn.mock.calls[0]
		// When targeting a hidden directory, these flags should be present
		expect(args).toContain("--no-ignore-vcs")
		expect(args).toContain("--no-ignore")
		expect(args).toContain("-g")
		const gIndex = args.indexOf("-g")
		expect(args[gIndex + 1]).toBe("*")
	})

	it("should correctly detect hidden directories with redundant separators", async () => {
		const mockSpawn = vi.mocked(childProcess.spawn)
		mockSpawn.mockReturnValue(createMockRipgrepProcess(["file.txt\n"]) as any)

		// Test with redundant separators before hidden directory
		await listFiles("/test//.hidden", true, 100)

		const [, args] = mockSpawn.mock.calls[0]
		// When targeting a hidden directory, these flags should be present
		expect(args).toContain("--no-ignore-vcs")
		expect(args).toContain("--no-ignore")
		expect(args).toContain("-g")
		const gIndex = args.indexOf("-g")
		expect(args[gIndex + 1]).toBe("*")
	})

	it("should correctly detect nested hidden directories with mixed separators", async () => {
		const mockSpawn = vi.mocked(childProcess.spawn)
		mockSpawn.mockReturnValue(createMockRipgrepProcess(["file.txt\n"]) as any)

		// Test with complex path including hidden directory
		await listFiles("/test//normal/.hidden//subdir/", true, 100)

		const [, args] = mockSpawn.mock.calls[0]
		// When targeting a path containing a hidden directory, these flags should be present
		expect(args).toContain("--no-ignore-vcs")
		expect(args).toContain("--no-ignore")
		expect(args).toContain("-g")
		const gIndex = args.indexOf("-g")
		expect(args[gIndex + 1]).toBe("*")
	})

	it("should not detect hidden directories when path only has dots in filenames", async () => {
		const mockSpawn = vi.mocked(childProcess.spawn)
		mockSpawn.mockReturnValue(createMockRipgrepProcess(["file.txt\n"]) as any)

		// Test with a path that has dots but no hidden directories
		await listFiles("/test/file.with.dots/normal", true, 100)

		const [, args] = mockSpawn.mock.calls[0]
		// Should NOT have the special flags for hidden directories
		expect(args).not.toContain("--no-ignore-vcs")
		expect(args).not.toContain("--no-ignore")
	})
})

describe("listFiles nonexistent directory", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		resetFsPromiseMocks()
	})

	it("should throw a clear error instead of a misleading ENOENT naming the executable", async () => {
		vi.mocked(directoryExists).mockResolvedValue(false)

		await expect(listFiles("/nonexistent/path", true, 100)).rejects.toThrow(
			"Cannot list files: directory does not exist:",
		)

		// spawn should never be called when the directory doesn't exist
		expect(vi.mocked(childProcess.spawn)).not.toHaveBeenCalled()
	})

	it("should report the missing directory even when ripgrep binary is also unavailable", async () => {
		vi.mocked(directoryExists).mockResolvedValue(false)
		const { getBinPath } = await import("../../ripgrep")
		vi.mocked(getBinPath).mockRejectedValue(new Error("Could not find ripgrep binary"))

		await expect(listFiles("/nonexistent/path", true, 100)).rejects.toThrow(
			"Cannot list files: directory does not exist:",
		)
	})
})
