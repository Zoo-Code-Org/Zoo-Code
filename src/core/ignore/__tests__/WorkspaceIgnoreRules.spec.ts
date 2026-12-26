import fs from "fs/promises"
import fsSync from "fs"
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import * as vscode from "vscode"
import { RooIgnoreController } from "../RooIgnoreController"

const host = vi.hoisted(() => {
	const rootChanged = vi.fn()
	const disposables = vi.fn()
	const onCreate = new Map<string, () => void>()
	return { roots: [] as string[], rootChanged, disposables, onCreate }
})

vi.mock("vscode", () => ({
	RelativePattern: class {
		constructor(
			readonly base: string,
			readonly pattern: string,
		) {}
	},
	workspace: {
		get workspaceFolders() {
			return host.roots.map((fsPath) => ({ uri: { fsPath } }))
		},
		onDidChangeWorkspaceFolders: host.rootChanged.mockReturnValue({ dispose: host.disposables }),
		createFileSystemWatcher: vi.fn(({ base }: { base: string }) => ({
			onDidChange: () => ({ dispose: host.disposables }),
			onDidDelete: () => ({ dispose: host.disposables }),
			onDidCreate: (listener: () => void) => {
				host.onCreate.set(base, listener)
				return { dispose: host.disposables }
			},
			dispose: host.disposables,
		})),
	},
	window: { showWarningMessage: vi.fn() },
}))

describe("task workspace ignore policy", () => {
	let temp: string
	let first: string
	let second: string

	beforeEach(async () => {
		vi.clearAllMocks()
		host.onCreate.clear()
		vi.spyOn(console, "error").mockImplementation(() => {})
		temp = await fs.realpath(await mkdtemp(path.join(tmpdir(), "zoo-task-roots-")))
		first = path.join(temp, "first")
		second = path.join(temp, "second")
		await Promise.all([mkdir(first), mkdir(second)])
		host.roots = [first, second]
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		await rm(temp, { recursive: true, force: true })
	})

	it("applies separate rules to direct file paths while leaving directory consumers scoped", async () => {
		await writeFile(path.join(second, ".rooignore"), "private.txt\n")
		const task = new RooIgnoreController(first, "workspace")
		const directory = new RooIgnoreController(first)
		const privateFile = path.join(second, "private.txt")
		try {
			expect(task.validateAccess(privateFile)).toBe(false)
			await Promise.all([task.initialize(), directory.initialize()])
			expect(task.validateAccess(privateFile)).toBe(false)
			expect(task.validateCommand("cat " + privateFile)).toBe(privateFile)
			expect(task.validateCommand("cat " + path.join(second, "public.txt"))).toBeUndefined()
			expect(task.validateCommand("cat ../second/private.txt")).toBe("../second/private.txt")
			expect(task.validateCommand("cat ../second/public.txt")).toBeUndefined()
			expect(task.validateAccess("private.txt")).toBe(true)
			expect(task.validateAccess(path.join(second, "public.txt"))).toBe(true)
			expect(directory.validateAccess(privateFile)).toBe(true)
			expect(vscode.workspace.onDidChangeWorkspaceFolders).toHaveBeenCalledOnce()
		} finally {
			task.dispose()
			directory.dispose()
		}
		expect(task.validateAccess(privateFile)).toBe(false)
	})

	it("applies workspace rules to relative arguments without widening directory controllers", async () => {
		await writeFile(path.join(first, ".rooignore"), "local-private.txt\n")
		await writeFile(path.join(second, ".rooignore"), "secondary-private.txt\n")
		const task = new RooIgnoreController(first, "workspace")
		const directory = new RooIgnoreController(first)
		try {
			await Promise.all([task.initialize(), directory.initialize()])
			const commands = ["cat local-private.txt", "cat public.txt; cat local-private.txt"]
			for (const command of commands)
				expect(task.validateCommand(command)).toBe(directory.validateCommand(command))
			expect(task.validateCommand("cat ../second/secondary-private.txt")).toBe("../second/secondary-private.txt")
			expect(task.validateCommand(commands[1])).toBe("local-private.txt")
			expect(task.validateAccess(path.join(second, "secondary-private.txt"))).toBe(false)
		} finally {
			task.dispose()
			directory.dispose()
		}
	})

	it("blocks checked command paths while task rules are missing and retries from command use", async () => {
		const rulesPath = path.join(first, ".rooignore")
		const otherFile = path.join(second, "public.txt")
		await writeFile(otherFile, "public")
		await writeFile(rulesPath, "private.txt\n")
		const readFile = fs.readFile
		let cannotRead = true
		const denied = Object.assign(new Error("denied"), { code: "EACCES" })
		const clock = vi.spyOn(Date, "now").mockReturnValue(10_000)
		vi.spyOn(fs, "readFile").mockImplementation((file, options) => {
			if (file === rulesPath && cannotRead) return Promise.reject(denied)
			return readFile(file, options)
		})

		const task = new RooIgnoreController(first, "workspace")
		try {
			expect(task.validateCommand("cat public.txt")).toBe("public.txt")
			expect(task.validateCommand("echo ready")).toBeUndefined()
			await task.initialize()
			expect(task.validateCommand("cat public.txt")).toBe("public.txt")
			expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce()
			expect(task.validateAccess(otherFile)).toBe(true)
			expect(task.validateCommand("cat " + otherFile)).toBe(otherFile)
			expect(task.validateCommand("cat ../second/public.txt")).toBe("../second/public.txt")

			cannotRead = false
			clock.mockReturnValue(12_000)
			expect(task.validateCommand("cat public.txt")).toBe("public.txt")
			await vi.waitFor(() => expect(task.validateCommand("cat " + otherFile)).toBeUndefined())
			expect(task.validateCommand("cat public.txt")).toBeUndefined()
			expect(task.validateCommand("cat private.txt")).toBe("private.txt")
		} finally {
			task.dispose()
		}
	})

	it.each([false, true])(
		"allows a checked command when the task rule file is absent or empty (present=%s)",
		async (present) => {
			if (present) await writeFile(path.join(first, ".rooignore"), "")
			const task = new RooIgnoreController(first, "workspace")
			try {
				await task.initialize()
				expect(task.validateCommand("cat public.txt")).toBeUndefined()
			} finally {
				task.dispose()
			}
		},
	)

	it("uses both enclosing and nested rules for files in a nested workspace folder", async () => {
		const nested = path.join(first, "child")
		await mkdir(nested)
		await Promise.all([
			writeFile(path.join(first, ".rooignore"), "child/parent-only.txt\n"),
			writeFile(path.join(nested, ".rooignore"), "child-only.txt\n"),
		])
		await writeFile(path.join(second, ".rooignore"), "third-only.txt\n")
		host.roots = [first, nested, second]
		const task = new RooIgnoreController(nested, "workspace")
		try {
			await task.initialize()
			expect(task.validateAccess("parent-only.txt")).toBe(false)
			expect(task.validateAccess("child-only.txt")).toBe(false)
			expect(task.validateAccess("public.txt")).toBe(true)
			expect(task.validateAccess(path.join(second, "third-only.txt"))).toBe(false)
			expect(task.validateAccess(path.join(second, "child-only.txt"))).toBe(true)
			expect(task.validateAccess(path.join(first, "third-only.txt"))).toBe(true)
			expect(task.getInstructions()).toContain("each applicable workspace root")
			expect(task.validateCommand("cat child-only.txt")).toBe("child-only.txt")
			expect(task.validateCommand("cat public.txt")).toBeUndefined()
		} finally {
			task.dispose()
		}
	})

	it.skipIf(process.platform !== "win32")("keeps distinct case-sensitive sibling rules isolated", async () => {
		const other = path.join(temp, "FIRST")
		const healthyFile = path.join(first, "shared.txt")
		const otherFile = path.join(other, "shared.txt")
		await writeFile(healthyFile, "healthy")
		const nativeRealpath = fsSync.realpathSync.native
		const asyncRealpath = fs.realpath
		const readFile = fs.readFile
		host.roots = [first, other]
		// Simulate native spelling on a Windows tree with case-sensitive siblings.
		vi.spyOn(fsSync.realpathSync, "native").mockImplementation((candidate, options) =>
			candidate === other || candidate === otherFile ? candidate : nativeRealpath(candidate, options),
		)
		vi.spyOn(fs, "realpath").mockImplementation((candidate, options) =>
			candidate === other ? Promise.resolve(other) : asyncRealpath(candidate, options),
		)
		let finishOther!: (content: string) => void
		const otherRules = new Promise<string>((resolve) => {
			finishOther = resolve
		})
		vi.spyOn(fs, "readFile").mockImplementation((candidate, options) =>
			candidate === path.join(other, ".rooignore") ? otherRules : readFile(candidate, options),
		)
		const task = new RooIgnoreController(first, "workspace")
		const loading = task.initialize()
		try {
			await vi.waitFor(() => expect(task.validateAccess(healthyFile)).toBe(true))
			expect(task.validateAccess(otherFile)).toBe(false)
			finishOther("shared.txt\n")
			await loading
			expect(task.validateAccess(healthyFile)).toBe(true)
			expect(task.validateAccess(otherFile)).toBe(false)
		} finally {
			finishOther("")
			await loading
			task.dispose()
		}
	})

	it("blocks a new root until its rules load and disposes removed roots", async () => {
		host.roots = [first]
		await writeFile(path.join(second, ".rooignore"), "private.txt\n")
		const task = new RooIgnoreController(first, "workspace")
		try {
			await task.initialize()
			const [workspaceChanged] = host.rootChanged.mock.calls[0] as [() => void]
			host.roots = [first, second]
			workspaceChanged()
			expect(task.validateAccess(path.join(second, "public.txt"))).toBe(false)
			await vi.waitFor(() => expect(task.validateAccess(path.join(second, "public.txt"))).toBe(true))
			expect(task.validateAccess(path.join(second, "private.txt"))).toBe(false)
			host.roots = [first]
			workspaceChanged()
			expect(host.disposables).toHaveBeenCalledTimes(4)
			expect(task.validateAccess(path.join(second, "private.txt"))).toBe(true)
			expect(task.getInstructions()).toBeUndefined()
		} finally {
			task.dispose()
		}
	})

	it("isolates an unreadable root and denies its named files", async () => {
		const readFile = fs.readFile
		const inaccessible = Object.assign(new Error("denied"), { code: "EACCES" })
		vi.spyOn(fs, "readFile").mockImplementation((file, options) => {
			if (file === path.join(second, ".rooignore")) return Promise.reject(inaccessible)
			return readFile(file, options)
		})

		const task = new RooIgnoreController(first, "workspace")
		try {
			await task.initialize()
			expect(task.validateAccess(path.join(second, "private.txt"))).toBe(false)
			expect(task.validateAccess("public.txt")).toBe(true)
			expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce()
			const anotherTask = new RooIgnoreController(first, "workspace")
			try {
				await anotherTask.initialize()
				expect(anotherTask.validateAccess(path.join(second, "private.txt"))).toBe(false)
				expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce()
			} finally {
				anotherTask.dispose()
			}

			const realpath = fsSync.realpathSync.native
			vi.spyOn(fsSync.realpathSync, "native").mockImplementation((file, options) => {
				if (file === second) throw inaccessible
				return realpath(file, options)
			})
			expect(task.validateAccess(path.join(second, "private.txt"))).toBe(false)
			expect(task.validateAccess("public.txt")).toBe(true)
		} finally {
			task.dispose()
		}
		expect(task.validateAccess("public.txt")).toBe(false)
	})

	it("checks the supplied backing name before following a link out of a linked task root", async () => {
		const alias = path.join(second, "workspace")
		const type = process.platform === "win32" ? "junction" : "dir"
		await symlink(first, alias, type)
		const external = path.join(path.dirname(first), "external-target")
		await mkdir(external, { recursive: true })
		await writeFile(path.join(external, "readme"), "outside")
		await writeFile(path.join(first, ".rooignore"), "hidden/\n")
		await symlink(external, path.join(first, "hidden"), type)
		await symlink(external, path.join(first, "visible"), type)
		host.roots = [alias]
		const task = new RooIgnoreController(alias, "workspace")
		try {
			await task.initialize()
			expect(task.validateAccess(path.join(first, "visible", "readme"))).toBe(true)
			expect(task.validateAccess(path.join(first, "hidden", "readme"))).toBe(false)
			expect(task.validateAccess(path.join(alias, "hidden", "readme"))).toBe(false)
		} finally {
			task.dispose()
		}
	})

	it("keeps last good rules when a reload fails and denies known aliases while a root is unresolvable", async () => {
		await writeFile(path.join(second, ".rooignore"), "private.txt\n")
		await writeFile(path.join(second, "private.txt"), "private")
		await writeFile(path.join(second, "public.txt"), "public")
		const alias = path.join(first, "alias")
		await symlink(second, alias, process.platform === "win32" ? "junction" : "dir")
		const task = new RooIgnoreController(first, "workspace")
		try {
			await task.initialize()
			expect(task.validateAccess(path.join(alias, "private.txt"))).toBe(false)
			expect(task.validateAccess(path.join(alias, "public.txt"))).toBe(true)

			const error = Object.assign(new Error("denied"), { code: "EACCES" })
			vi.spyOn(fs, "readFile").mockRejectedValueOnce(error)
			host.onCreate.get(second)?.()
			await vi.waitFor(() => expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce())
			expect(task.validateAccess(path.join(alias, "private.txt"))).toBe(false)
			expect(task.validateAccess(path.join(alias, "public.txt"))).toBe(true)

			const realpath = fsSync.realpathSync.native
			vi.spyOn(fsSync.realpathSync, "native").mockImplementation((file, options) => {
				if (file === second) throw error
				return realpath(file, options)
			})
			expect(task.validateAccess(path.join(alias, "public.txt"))).toBe(false)
			expect(task.validateAccess("unrelated.txt")).toBe(true)
		} finally {
			task.dispose()
		}
	})

	it("recovers a transient read without blocking an independent root", async () => {
		const readFile = fs.readFile
		const entered = vi.fn()
		let finish = () => {}
		const stalled = new Promise<void>((resolve) => {
			finish = resolve
		})
		let firstAttempt = true
		await writeFile(path.join(second, ".rooignore"), "private.txt\n")
		vi.spyOn(fs, "readFile").mockImplementation(async (file, options) => {
			if (file === path.join(second, ".rooignore")) {
				entered()
				if (firstAttempt) {
					firstAttempt = false
					throw Object.assign(new Error("busy"), { code: "EBUSY" })
				}
				await stalled
			}
			return readFile(file, options)
		})

		const task = new RooIgnoreController(first, "workspace")
		const ready = task.initialize()
		try {
			await vi.waitFor(() => {
				expect(entered).toHaveBeenCalledTimes(2)
				expect(task.validateAccess("public.txt")).toBe(true)
			})
			expect(task.validateAccess(path.join(second, "public.txt"))).toBe(false)
			expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()
			finish()
			await ready
			expect(task.validateAccess(path.join(second, "public.txt"))).toBe(true)
			expect(task.validateAccess(path.join(second, "private.txt"))).toBe(false)
		} finally {
			finish()
			task.dispose()
			await ready
		}
	})

	it("loads rules from a retargeted root before allowing access and ignores late reads from the old directory", async () => {
		const link = path.join(temp, "linked")
		const replacement = path.join(temp, "replacement")
		const type = process.platform === "win32" ? "junction" : "dir"
		await mkdir(replacement)
		await symlink(second, link, type)
		await writeFile(path.join(second, ".rooignore"), "old.txt\n")
		await writeFile(path.join(replacement, ".rooignore"), "new.txt\n")
		host.roots = [first, link]
		const task = new RooIgnoreController(first, "workspace")
		const readFile = fs.readFile
		let releaseOld!: (content: string) => void
		let releaseNew!: (content: string) => void
		const oldRead = new Promise<string>((resolve) => {
			releaseOld = resolve
		})
		const newRead = new Promise<string>((resolve) => {
			releaseNew = resolve
		})
		try {
			await task.initialize()
			expect(task.validateAccess(path.join(link, "new.txt"))).toBe(true)
			const reads = vi.spyOn(fs, "readFile").mockImplementation((file, options) => {
				if (file === path.join(second, ".rooignore")) return oldRead
				if (file === path.join(replacement, ".rooignore")) return newRead
				return readFile(file, options)
			})
			host.onCreate.get(link)?.()
			await vi.waitFor(() =>
				expect(reads.mock.calls.some(([file]) => file === path.join(second, ".rooignore"))).toBe(true),
			)

			await rm(link)
			await symlink(replacement, link, type)
			expect(task.validateAccess(path.join(link, "new.txt"))).toBe(false)
			expect(task.validateAccess(path.join(replacement, "public.txt"))).toBe(false)
			expect(task.validateAccess("healthy.txt")).toBe(true)
			await vi.waitFor(() =>
				expect(reads.mock.calls.some(([file]) => file === path.join(replacement, ".rooignore"))).toBe(true),
			)

			releaseNew("new.txt\n")
			await task.initialize()
			releaseOld("old.txt\n")
			await oldRead
			expect(task.validateAccess(path.join(link, "new.txt"))).toBe(false)
			expect(task.validateAccess(path.join(link, "old.txt"))).toBe(true)
		} finally {
			releaseOld("old.txt\n")
			releaseNew("new.txt\n")
			task.dispose()
		}
	})

	it("honors a newly created ignore file after a previous read found no rules", async () => {
		const task = new RooIgnoreController(first, "workspace")
		try {
			await task.initialize()
			const target = path.join(second, "private.txt")
			expect(task.validateAccess(target)).toBe(true)
			await writeFile(path.join(second, ".rooignore"), "private.txt\n")
			const reload = host.onCreate.get(second)
			expect(reload).toBeTypeOf("function")
			reload?.()
			expect(task.validateAccess(path.join(second, "public.txt"))).toBe(false)
			await vi.waitFor(() => expect(task.validateAccess(path.join(second, "public.txt"))).toBe(true))
			expect(task.validateAccess(target)).toBe(false)
		} finally {
			task.dispose()
		}
	})
})
