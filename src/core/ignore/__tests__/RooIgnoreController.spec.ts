import { deferred } from "../../../test-utils/deferred"
// npx vitest core/ignore/__tests__/RooIgnoreController.spec.ts

import type { Mock } from "vitest"

import { RooIgnoreController, LOCK_TEXT_SYMBOL } from "../RooIgnoreController"
import * as vscode from "vscode"
import * as path from "path"
import * as fs from "fs/promises"
import * as fsSync from "fs"

// Mock dependencies
vi.mock("fs/promises")
vi.mock("fs")

// Mock vscode
vi.mock("vscode", () => {
	const mockDisposable = { dispose: vi.fn() }
	const mockEventEmitter = {
		event: vi.fn(),
		fire: vi.fn(),
	}

	return {
		window: { showWarningMessage: vi.fn() },
		workspace: {
			onDidChangeWorkspaceFolders: vi.fn(() => mockDisposable),
			createFileSystemWatcher: vi.fn(() => ({
				onDidCreate: vi.fn(() => mockDisposable),
				onDidChange: vi.fn(() => mockDisposable),
				onDidDelete: vi.fn(() => mockDisposable),
				dispose: vi.fn(),
			})),
		},
		RelativePattern: vi.fn().mockImplementation(function (base, pattern) {
			return {
				base,
				pattern,
			}
		}),
		EventEmitter: vi.fn().mockImplementation(function () {
			return mockEventEmitter
		}),
		Disposable: {
			from: vi.fn(),
		},
	}
})

describe("RooIgnoreController", () => {
	const TEST_CWD = "/test/path"
	let controller: RooIgnoreController
	let mockReadFile: Mock<typeof fs.readFile>
	const missingIgnore = Object.assign(new Error("Missing .rooignore"), { code: "ENOENT" })
	let mockWatcher: any

	beforeEach(() => {
		// Reset mocks
		vi.clearAllMocks()

		// Setup mock file watcher
		mockWatcher = {
			onDidCreate: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			onDidChange: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			onDidDelete: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			dispose: vi.fn(),
		}

		// @ts-expect-error - Mocking
		vscode.workspace.createFileSystemWatcher.mockReturnValue(mockWatcher)

		// Setup fs mocks
		mockReadFile = fs.readFile as Mock<typeof fs.readFile>
		mockReadFile.mockReset().mockRejectedValue(missingIgnore)

		// Setup fsSync mocks with default behavior (return path as-is, like regular files)
		const mockRealpathSync = vi.mocked(fsSync.realpathSync)
		mockRealpathSync.mockImplementation((filePath) => filePath.toString())
		vi.mocked(fsSync.lstatSync).mockImplementation(() => {
			throw missingIgnore
		})

		// Create controller
		controller = new RooIgnoreController(TEST_CWD)
	})

	describe("initialization", () => {
		it("keeps a symlinked sibling root's ignore rules for both root spellings", async () => {
			const alias = path.resolve("/other/project")
			const canonical = path.resolve("/real/project")
			Object.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				value: [{ uri: { fsPath: alias } }],
			})
			vi.mocked(fsSync.realpathSync).mockImplementation((input) => {
				const absolute = path.resolve(input.toString())
				if (absolute.endsWith(`${path.sep}new.txt`))
					throw Object.assign(new Error("File does not exist"), { code: "ENOENT" })
				return absolute === alias || absolute.startsWith(alias + path.sep)
					? canonical + absolute.slice(alias.length)
					: absolute
			})
			mockReadFile.mockResolvedValue("private/")
			const multiRoot = new RooIgnoreController(TEST_CWD)
			try {
				await multiRoot.initialize()
				for (const root of [alias, canonical]) {
					expect(multiRoot.validateAccess(path.join(root, "private/key.txt"))).toBe(false)
					expect(multiRoot.validateAccess(path.join(root, "private/new.txt"))).toBe(false)
					expect(multiRoot.validateAccess(path.join(root, "public/readme.txt"))).toBe(true)
				}
			} finally {
				multiRoot.dispose()
				Reflect.deleteProperty(vscode.workspace, "workspaceFolders")
			}
		})

		it("loads new workspace roots and releases removed roots during a task", async () => {
			mockReadFile.mockRejectedValue(missingIgnore)
			await controller.initialize()
			mockReadFile.mockClear()
			const [notify] = vi.mocked(vscode.workspace.onDidChangeWorkspaceFolders).mock.calls[0]
			const root = path.resolve("/other/project")
			const protectedPath = path.join(root, "private", "key.txt")
			let resolveRead!: (content: string) => void
			const read = new Promise<string>((resolve) => {
				resolveRead = resolve
			})
			mockReadFile.mockReturnValueOnce(read)
			Object.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				writable: true,
				value: [{ uri: { fsPath: root } }],
			})
			try {
				notify({ added: [], removed: [] })
				expect(controller.validateAccess(protectedPath)).toBe(false)
				expect(controller.validateAccess(path.join(root, "readme.md"))).toBe(false)
				resolveRead("private/")
				await vi.waitFor(() => expect(controller.validateAccess(path.join(root, "readme.md"))).toBe(true))
				expect(controller.validateAccess(protectedPath)).toBe(false)

				Object.defineProperty(vscode.workspace, "workspaceFolders", { value: [] })
				notify({ added: [], removed: [] })
				expect(mockWatcher.dispose).toHaveBeenCalledOnce()
				expect(controller.validateAccess(protectedPath)).toBe(true)
				expect(controller.getInstructions()).toBeUndefined()
			} finally {
				controller.dispose()
				Reflect.deleteProperty(vscode.workspace, "workspaceFolders")
			}
		})

		it("ignores a read that finishes after its workspace root is removed", async () => {
			mockReadFile.mockRejectedValue(missingIgnore)
			await controller.initialize()
			mockReadFile.mockClear()
			const [notify] = vi.mocked(vscode.workspace.onDidChangeWorkspaceFolders).mock.calls[0]
			const root = path.resolve("/other/project")
			let finish!: (content: string) => void
			mockReadFile.mockReturnValueOnce(
				new Promise<string>((resolve) => {
					finish = resolve
				}),
			)
			Object.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				value: [{ uri: { fsPath: root } }],
			})
			try {
				notify({ added: [], removed: [] })
				await vi.waitFor(() => expect(mockReadFile).toHaveBeenCalledOnce())
				Object.defineProperty(vscode.workspace, "workspaceFolders", { value: [] })
				notify({ added: [], removed: [] })
				finish("private/")
				await Promise.resolve()
				expect(controller.getInstructions()).toBeUndefined()
				expect(controller.validateAccess(path.join(root, "private/key.txt"))).toBe(true)
			} finally {
				controller.dispose()
				Reflect.deleteProperty(vscode.workspace, "workspaceFolders")
			}
		})

		it("keeps ignore rules for an in-root path that resolves into another root", async () => {
			const root = path.resolve(TEST_CWD)
			const alias = path.join(root, "private", "linked.txt")
			const destination = path.resolve("/elsewhere/public.txt")
			vi.mocked(fsSync.realpathSync).mockImplementation((input) =>
				input.toString() === alias ? destination : input.toString(),
			)
			mockReadFile.mockResolvedValue("private/")
			await controller.initialize()
			expect(controller.validateAccess(alias)).toBe(false)
			expect(controller.validateAccess(destination)).toBe(true)
		})

		it("does not retain a no-rules decision while reading a newly created ignore file", async () => {
			await controller.initialize()
			expect(controller.validateAccess("private.txt")).toBe(true)
			let finish!: (rules: string) => void
			mockReadFile.mockReturnValueOnce(
				new Promise<string>((resolve) => {
					finish = resolve
				}),
			)
			const reload = controller.initialize()
			try {
				expect(controller.validateAccess("private.txt")).toBe(false)
				expect(controller.hasUnloadedRulesForDirectory("private.txt")).toBe(true)
			} finally {
				finish("private.txt")
				await reload
			}
			expect(controller.validateAccess("private.txt")).toBe(false)
			expect(controller.validateAccess("public.txt")).toBe(true)
		})

		it("resolves only the target and roots with active or pending ignore rules", async () => {
			const root = path.resolve("/workspace/secondary")
			Object.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				value: [{ uri: { fsPath: root } }],
			})
			mockReadFile.mockImplementation(async (file) => {
				if (String(file) === path.join(root, ".rooignore")) return "private/"
				throw missingIgnore
			})
			const multiRoot = new RooIgnoreController(TEST_CWD)
			try {
				await multiRoot.initialize()
				const realpath = vi.mocked(fsSync.realpathSync)
				realpath.mockClear()
				const target = path.join(root, "private", "notes.txt")
				expect(multiRoot.validateAccess(target)).toBe(false)
				expect(realpath.mock.calls.map(([file]) => file)).toEqual([target, root])
			} finally {
				multiRoot.dispose()
				Reflect.deleteProperty(vscode.workspace, "workspaceFolders")
			}
		})

		it("checks a secondary root for absolute terminal paths while pending and after rules load", async () => {
			const root = path.resolve("/workspace/secondary")
			Object.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				value: [{ uri: { fsPath: root } }],
			})
			mockReadFile.mockImplementation(async (file) => {
				if (String(file).startsWith(root)) return "private/"
				throw missingIgnore
			})
			const multiRoot = new RooIgnoreController(TEST_CWD)
			try {
				const publicFile = path.join(root, "public.txt")
				const privateFile = path.join(root, "private", "key.txt")
				expect(multiRoot.validateCommand(`cat ${publicFile}`)).toBe(publicFile)
				await multiRoot.initialize()
				expect(multiRoot.validateCommand(`cat ${privateFile}`)).toBe(privateFile)
				expect(multiRoot.validateCommand(`cat ${publicFile}`)).toBeUndefined()
				const relative = path.join("private", "notes.txt")
				expect(multiRoot.validateCommand(`cat ${relative}`)).toBeUndefined()
				expect(multiRoot.validateCommand(`cat ${relative}`, root)).toBe(relative)
				expect(multiRoot.validateCommand("cat public.txt", root)).toBeUndefined()
			} finally {
				multiRoot.dispose()
				Reflect.deleteProperty(vscode.workspace, "workspaceFolders")
			}
		})

		it("enforces an enclosing root's rules for a nested workspace", async () => {
			const root = path.resolve(TEST_CWD)
			const nested = path.join(root, "nested")
			Object.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				value: [{ uri: { fsPath: nested } }],
			})
			mockReadFile.mockImplementation(async (file) => {
				if (path.resolve(String(file)) === path.join(root, ".rooignore")) return "nested/private/"
				throw missingIgnore
			})
			const multiRoot = new RooIgnoreController(TEST_CWD)
			try {
				await multiRoot.initialize()
				expect(multiRoot.validateAccess(path.join(nested, "private", "key.txt"))).toBe(false)
				expect(multiRoot.validateAccess(path.join(nested, "public.txt"))).toBe(true)
			} finally {
				multiRoot.dispose()
				Reflect.deleteProperty(vscode.workspace, "workspaceFolders")
			}
		})

		it("applies each open root's .rooignore to that root", async () => {
			Object.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				value: [{ uri: { fsPath: "/other/project" } }],
			})
			const multiRoot = new RooIgnoreController(TEST_CWD)
			mockReadFile.mockImplementation(async (filePath) =>
				String(filePath).includes("other") ? "private/\n# raw rule comment" : "secrets/",
			)
			try {
				await multiRoot.initialize()
				expect(multiRoot.validateAccess("/other/project/private/key.txt")).toBe(false)
				expect(multiRoot.validateAccess("/other/project/secrets/key.txt")).toBe(true)
				expect(multiRoot.validateAccess("/test/path/secrets/key.txt")).toBe(false)
				expect(multiRoot.getInstructions()).toContain("each applicable workspace root")
				expect(multiRoot.getInstructions()).not.toMatch(/raw rule comment|private\/|secrets\//)
			} finally {
				multiRoot.dispose()
				Reflect.deleteProperty(vscode.workspace, "workspaceFolders")
			}
		})
		/**
		 * Tests the controller initialization when .rooignore exists
		 */
		it("should load .rooignore patterns on initialization when file exists", async () => {
			// Setup mocks to simulate existing .rooignore file
			mockReadFile.mockResolvedValue("node_modules\n.git\nsecrets.json")

			// Initialize controller
			await controller.initialize()

			// Verify file was checked and read
			expect(mockReadFile).toHaveBeenCalledWith(path.join(TEST_CWD, ".rooignore"), "utf8")

			// Test that ignore patterns were applied
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)
			expect(controller.validateAccess("src/app.ts")).toBe(true)
			expect(controller.validateAccess(".git/config")).toBe(false)
			expect(controller.validateAccess("secrets.json")).toBe(false)
		})

		/**
		 * Tests the controller behavior when .rooignore doesn't exist
		 */
		it("should allow all access when .rooignore doesn't exist", async () => {
			// Setup mocks to simulate missing .rooignore file
			mockReadFile.mockRejectedValue(missingIgnore)

			// Initialize controller
			await controller.initialize()

			// All files should be accessible
			expect(controller.validateAccess("node_modules/package.json")).toBe(true)
			expect(controller.validateAccess("secrets.json")).toBe(true)
		})

		/**
		 * Tests the file watcher setup
		 */
		it("should set up file watcher for .rooignore changes", async () => {
			// Check that watcher was created with correct pattern
			expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledWith(
				expect.objectContaining({
					base: TEST_CWD,
					pattern: ".rooignore",
				}),
			)

			// Verify event handlers were registered
			expect(mockWatcher.onDidCreate).toHaveBeenCalled()
			expect(mockWatcher.onDidChange).toHaveBeenCalled()
			expect(mockWatcher.onDidDelete).toHaveBeenCalled()
		})

		/**
		 * Tests error handling during initialization
		 */
		it("holds a root closed while retrying a failed initial ignore read", async () => {
			let completeRead!: (data: string) => void
			const retryRead = new Promise<string>((resolve) => {
				completeRead = resolve
			})
			mockReadFile.mockRejectedValueOnce(new Error("Temporarily unavailable")).mockReturnValueOnce(retryRead)
			const initialization = controller.initialize()

			await vi.waitFor(() => expect(mockReadFile).toHaveBeenCalledTimes(2))
			expect(controller.validateAccess("public.txt")).toBe(false)
			completeRead("private/")
			await initialization

			expect(mockReadFile).toHaveBeenCalledTimes(2)
			expect(controller.validateAccess("public.txt")).toBe(true)
			expect(controller.validateAccess("private/file.txt")).toBe(false)
		})

		it("allows access if the ignore file disappears before the retry", async () => {
			mockReadFile
				.mockRejectedValueOnce(new Error("Temporarily unavailable"))
				.mockRejectedValueOnce(Object.assign(new Error("Missing"), { code: "ENOENT" }))
			const log = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await controller.initialize()
				expect(controller.validateAccess("public.txt")).toBe(true)
				expect(log).not.toHaveBeenCalled()
			} finally {
				log.mockRestore()
			}
		})

		it.each([false, true])("recovers after an exhausted retry window (index retry: %s)", async (indexRetry) => {
			controller.dispose()
			controller = new RooIgnoreController(path.resolve(TEST_CWD, indexRetry ? "index-retry" : "tool-retry"))
			vi.useFakeTimers()
			mockReadFile.mockRejectedValue(new Error("Test file read error"))
			const log = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				const initialization = controller.initialize()
				await vi.advanceTimersByTimeAsync(900)
				await initialization
				expect(mockReadFile).toHaveBeenCalledTimes(4)
				expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce()
				expect(controller.validateAccess("public.txt")).toBe(false)
				mockReadFile.mockResolvedValue("private/")
				await vi.advanceTimersByTimeAsync(1500)
				if (indexRetry) expect(controller.hasUnloadedRulesForDirectory("public.txt")).toBe(true)
				else expect(controller.validateAccess("public.txt")).toBe(false)
				await vi.advanceTimersByTimeAsync(0)
				expect(controller.hasUnloadedRulesForDirectory("public.txt")).toBe(false)
				expect(controller.validateAccess("public.txt")).toBe(true)
				expect(controller.validateAccess("private/file.txt")).toBe(false)
			} finally {
				log.mockRestore()
				vi.useRealTimers()
			}
		})

		it("warns once across controllers for the same unreadable root", async () => {
			vi.useFakeTimers()
			const root = path.resolve("/shared-warning/project")
			const first = new RooIgnoreController(root)
			const second = new RooIgnoreController(root)
			const log = vi.spyOn(console, "error").mockImplementation(() => {})
			mockReadFile.mockRejectedValue(Object.assign(new Error("Permission denied"), { code: "EACCES" }))
			try {
				const initialization = Promise.all([first.initialize(), second.initialize()])
				await vi.advanceTimersByTimeAsync(900)
				await initialization
				expect(first.validateAccess("file.ts")).toBe(false)
				expect(second.validateAccess("file.ts")).toBe(false)
				expect(vscode.window.showWarningMessage).toHaveBeenCalledExactlyOnceWith("errors.rooignore_unavailable")
			} finally {
				first.dispose()
				second.dispose()
				log.mockRestore()
				vi.useRealTimers()
			}
		})

		it("should handle errors when loading .rooignore", async () => {
			// Setup mocks to simulate error
			mockReadFile.mockRejectedValue(new Error("Test file read error"))

			// Spy on console.error
			const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			// Initialize controller - shouldn't throw
			await controller.initialize()

			// Verify error was logged
			expect(consoleSpy).toHaveBeenCalledWith("Unexpected error loading .rooignore:", expect.any(Error))
			expect(controller.validateAccess("public.txt")).toBe(false)

			// Cleanup
			consoleSpy.mockRestore()
		})
	})

	describe("validateAccess", () => {
		it("denies access once the controller is disposed", () => {
			controller.dispose()

			expect(controller.validateAccess("public.txt")).toBe(false)
		})

		beforeEach(async () => {
			// Setup .rooignore content
			mockReadFile.mockResolvedValue("node_modules\n.git\nsecrets/**\n*.log")
			await controller.initialize()
		})

		/**
		 * Tests basic path validation
		 */
		it("should correctly validate file access based on ignore patterns", () => {
			// Test different path patterns
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)
			expect(controller.validateAccess("node_modules")).toBe(false)
			expect(controller.validateAccess("src/node_modules/file.js")).toBe(false)
			expect(controller.validateAccess(".git/HEAD")).toBe(false)
			expect(controller.validateAccess("secrets/api-keys.json")).toBe(false)
			expect(controller.validateAccess("logs/app.log")).toBe(false)

			// These should be allowed
			expect(controller.validateAccess("src/app.ts")).toBe(true)
			expect(controller.validateAccess("package.json")).toBe(true)
			expect(controller.validateAccess("secret-file.json")).toBe(true)
		})

		/**
		 * Tests handling of absolute paths
		 */
		it("should handle absolute paths correctly", () => {
			// Test with absolute paths
			const absolutePath = path.join(TEST_CWD, "node_modules/package.json")
			expect(controller.validateAccess(absolutePath)).toBe(false)

			const allowedAbsolutePath = path.join(TEST_CWD, "src/app.ts")
			expect(controller.validateAccess(allowedAbsolutePath)).toBe(true)
		})

		/**
		 * Tests handling of paths outside cwd
		 */
		it("should allow access to paths outside cwd", () => {
			// Path traversal outside cwd
			expect(controller.validateAccess("../outside-project/file.txt")).toBe(true)

			// Completely different path
			expect(controller.validateAccess("/etc/hosts")).toBe(true)
		})

		/**
		 * Tests the default behavior when no .rooignore exists
		 */
		it("should allow all access when no .rooignore content", async () => {
			// Create a new controller with no .rooignore
			mockReadFile.mockRejectedValue(missingIgnore)
			const emptyController = new RooIgnoreController(TEST_CWD)
			await emptyController.initialize()

			// All paths should be allowed
			expect(emptyController.validateAccess("node_modules/package.json")).toBe(true)
			expect(emptyController.validateAccess("secrets/api-keys.json")).toBe(true)
			expect(emptyController.validateAccess(".git/HEAD")).toBe(true)
		})

		/**
		 * Tests symlink resolution
		 */
		it("should block symlinks pointing to ignored files", () => {
			// Mock fsSync.realpathSync to simulate symlink resolution
			const mockRealpathSync = vi.mocked(fsSync.realpathSync)
			mockRealpathSync.mockImplementation((filePath) => {
				// Simulate "config.json" being a symlink to "node_modules/package.json"
				if (filePath.toString().endsWith("config.json")) {
					return path.join(TEST_CWD, "node_modules/package.json")
				}
				return filePath.toString()
			})

			// Direct access to ignored file should be blocked
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)

			// Symlink to ignored file should also be blocked
			expect(controller.validateAccess("config.json")).toBe(false)
		})
	})

	describe("validateCommand", () => {
		beforeEach(async () => {
			// Setup .rooignore content
			mockReadFile.mockResolvedValue("node_modules\n.git\nsecrets/**\n*.log")
			await controller.initialize()
		})

		/**
		 * Tests validation of file reading commands
		 */
		it("should block file reading commands accessing ignored files", () => {
			// Cat command accessing ignored file
			expect(controller.validateCommand("cat node_modules/package.json")).toBe("node_modules/package.json")

			// Grep command accessing ignored file
			expect(controller.validateCommand("grep pattern .git/config")).toBe(".git/config")

			// Commands accessing allowed files should return undefined
			expect(controller.validateCommand("cat src/app.ts")).toBeUndefined()
			expect(controller.validateCommand("less README.md")).toBeUndefined()
		})

		/**
		 * Tests commands with various arguments and flags
		 */
		it("should handle command arguments and flags correctly", () => {
			// Command with flags
			expect(controller.validateCommand("cat -n node_modules/package.json")).toBe("node_modules/package.json")

			// Command with multiple files (only first ignored file is returned)
			expect(controller.validateCommand("grep pattern src/app.ts node_modules/index.js")).toBe(
				"node_modules/index.js",
			)

			// Command with PowerShell parameter style
			expect(controller.validateCommand("Get-Content -Path secrets/api-keys.json")).toBe("secrets/api-keys.json")

			expect(controller.validateCommand("Select-String -Path secrets/api-keys.json -Pattern key")).toBe(
				"secrets/api-keys.json",
			)
		})

		/**
		 * Tests validation of non-file-reading commands
		 */
		it("checks ignored relative and absolute paths that contain a colon", () => {
			const relative = "secrets/with:colon.txt"
			const absolute = path.resolve(TEST_CWD, relative)
			expect(controller.validateCommand(`cat ${relative}`)).toBe(relative)
			expect(controller.validateCommand(`cat ${absolute}`)).toBe(absolute)
			expect(controller.validateCommand("grep match:rule src/app.ts")).toBeUndefined()
		})

		it("should allow non-file-reading commands", () => {
			// Commands that don't access files directly
			expect(controller.validateCommand("ls -la")).toBeUndefined()
			expect(controller.validateCommand("echo 'Hello'")).toBeUndefined()
			expect(controller.validateCommand("cd node_modules")).toBeUndefined()
			expect(controller.validateCommand("npm install")).toBeUndefined()
		})

		/**
		 * Tests behavior when no .rooignore exists
		 */
		it("should allow all commands when no .rooignore exists", async () => {
			// Create a new controller with no .rooignore
			mockReadFile.mockRejectedValue(missingIgnore)
			const emptyController = new RooIgnoreController(TEST_CWD)
			await emptyController.initialize()

			// All commands should be allowed
			expect(emptyController.validateCommand("cat node_modules/package.json")).toBeUndefined()
			expect(emptyController.validateCommand("grep pattern .git/config")).toBeUndefined()
		})
	})

	describe("filterPaths", () => {
		beforeEach(async () => {
			// Setup .rooignore content
			mockReadFile.mockResolvedValue("node_modules\n.git\nsecrets/**\n*.log")
			await controller.initialize()
		})

		/**
		 * Tests filtering an array of paths
		 */
		it("should filter out ignored paths from an array", () => {
			const paths = [
				"src/app.ts",
				"node_modules/package.json",
				"README.md",
				".git/HEAD",
				"secrets/keys.json",
				"build/app.js",
				"logs/error.log",
			]

			const filtered = controller.filterPaths(paths)

			// Expected filtered result
			expect(filtered).toEqual(["src/app.ts", "README.md", "build/app.js"])

			// Length should be reduced
			expect(filtered.length).toBe(3)
		})

		/**
		 * Tests error handling in filterPaths
		 */
		it("should handle errors in filterPaths and fail closed", () => {
			// Mock validateAccess to throw an error
			vi.spyOn(controller, "validateAccess").mockImplementation(() => {
				throw new Error("Test error")
			})

			// Spy on console.error
			const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			// Should return empty array on error (fail closed)
			const result = controller.filterPaths(["file1.txt", "file2.txt"])
			expect(result).toEqual([])

			// Verify error was logged
			expect(consoleSpy).toHaveBeenCalledWith("Error filtering paths:", expect.any(Error))

			// Cleanup
			consoleSpy.mockRestore()
		})

		/**
		 * Tests empty array handling
		 */
		it("should handle empty arrays", () => {
			const result = controller.filterPaths([])
			expect(result).toEqual([])
		})
	})

	describe("getInstructions", () => {
		/**
		 * Tests instructions generation with .rooignore
		 */
		it("should generate formatted instructions when .rooignore exists", async () => {
			// Setup .rooignore content
			mockReadFile.mockResolvedValue("node_modules\n.git\nsecrets/**")
			await controller.initialize()

			const instructions = controller.getInstructions()

			// Verify instruction format
			expect(instructions).toContain("# .rooignore")
			expect(instructions).toContain(LOCK_TEXT_SYMBOL)
			expect(instructions).not.toMatch(/node_modules|secrets/)
		})

		/**
		 * Tests behavior when no .rooignore exists
		 */
		it("should return undefined when no .rooignore exists", async () => {
			// Setup no .rooignore
			mockReadFile.mockRejectedValue(missingIgnore)
			await controller.initialize()

			const instructions = controller.getInstructions()
			expect(instructions).toBeUndefined()
		})
	})

	describe("dispose", () => {
		it("disposes the workspace listener and root watcher", () => {
			const listener = vi.mocked(vscode.workspace.onDidChangeWorkspaceFolders).mock.results[0].value
			controller.dispose()
			expect(listener.dispose).toHaveBeenCalledOnce()
			expect(mockWatcher.dispose).toHaveBeenCalledOnce()
		})
		/**
		 * Tests proper cleanup of resources
		 */
		it("disposes each watch event subscription once", () => {
			const subscriptions = [mockWatcher.onDidCreate, mockWatcher.onDidChange, mockWatcher.onDidDelete].map(
				(event) => event.mock.results[0].value,
			)
			controller.dispose()
			controller.dispose()
			for (const subscription of subscriptions) expect(subscription.dispose).toHaveBeenCalledOnce()
		})
	})

	describe("file watcher", () => {
		/**
		 * Tests behavior when .rooignore is created
		 */
		it("should reload .rooignore when file is created", async () => {
			// Setup initial state without .rooignore
			mockReadFile.mockRejectedValue(missingIgnore)
			await controller.initialize()

			// Verify initial state
			expect(controller.validateAccess("node_modules/package.json")).toBe(true)

			mockReadFile.mockResolvedValue("node_modules")
			mockWatcher.onDidCreate.mock.calls[0][0]()
			await controller.initialize()

			// Verify access validation changed
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)
		})

		/**
		 * Tests behavior when .rooignore is changed
		 */
		it("should reload .rooignore when file is changed", async () => {
			// Setup initial state with .rooignore
			mockReadFile.mockResolvedValue("node_modules")
			await controller.initialize()

			// Verify initial state
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)
			expect(controller.validateAccess(".git/config")).toBe(true)

			// Simulate file change
			mockReadFile.mockResolvedValue("node_modules\n.git")

			// Instead of relying on the onChange handler, manually reload
			// This is because the mock watcher doesn't actually trigger the reload in tests
			await controller.initialize()

			// Verify access validation changed
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)
			expect(controller.validateAccess(".git/config")).toBe(false)
		})

		/**
		 * Tests behavior when .rooignore is deleted
		 */
		it("keeps the last known rules when a reload fails and ignores an older read that finishes last", async () => {
			mockReadFile.mockResolvedValueOnce("original/")
			await controller.initialize()
			const [changed] = mockWatcher.onDidChange.mock.calls[0]
			mockReadFile.mockRejectedValueOnce(Object.assign(new Error("Access denied"), { code: "EACCES" }))
			await changed()
			expect(controller.validateAccess("original/item.txt")).toBe(false)
			expect(controller.validateAccess("public/item.txt")).toBe(true)

			let finishOlder!: (text: string) => void
			mockReadFile.mockReturnValueOnce(
				new Promise((resolve) => {
					finishOlder = resolve
				}),
			)
			await changed()
			mockReadFile.mockResolvedValueOnce("newest/")
			await changed()
			await vi.waitFor(() => expect(controller.validateAccess("newest/item.txt")).toBe(false))
			finishOlder("older/")
			await Promise.resolve()
			expect(controller.validateAccess("newest/item.txt")).toBe(false)
			expect(controller.validateAccess("older/item.txt")).toBe(true)
		})

		it.each([true, false])(
			"initialization follows a replacement read (initial read finishes first: %s)",
			async (initialFirst) => {
				const initial = deferred<string>()
				const replacement = deferred<string>()
				mockReadFile.mockReturnValueOnce(initial.promise).mockReturnValueOnce(replacement.promise)
				const initialized = vi.fn()
				const ready = controller.initialize().then(initialized)
				const [changed] = mockWatcher.onDidChange.mock.calls[0]
				await changed()
				expect(mockReadFile).toHaveBeenCalledTimes(2)
				if (initialFirst) initial.resolve("old/")
				await new Promise<void>((resolve) => setImmediate(resolve))
				expect(initialized).not.toHaveBeenCalled()
				expect(controller.hasUnloadedRulesForDirectory(TEST_CWD)).toBe(true)
				replacement.resolve("new/")
				await ready
				initial.resolve("old/")
				await Promise.resolve()
				expect(controller.hasUnloadedRulesForDirectory(TEST_CWD)).toBe(false)
				expect(controller.validateAccess("new/file.txt")).toBe(false)
				expect(controller.validateAccess("old/file.txt")).toBe(true)
			},
		)

		it("should reset when .rooignore is deleted", async () => {
			// Setup initial state with .rooignore
			mockReadFile.mockResolvedValue("node_modules")
			await controller.initialize()

			// Verify initial state
			expect(controller.validateAccess("node_modules/package.json")).toBe(false)

			// Simulate file deletion
			mockReadFile.mockRejectedValue(missingIgnore)

			// Find and trigger the onDelete handler
			const onDeleteHandler = mockWatcher.onDidDelete.mock.calls[0][0]
			await onDeleteHandler()

			// Verify access validation changed
			expect(controller.validateAccess("node_modules/package.json")).toBe(true)
		})
	})
})
