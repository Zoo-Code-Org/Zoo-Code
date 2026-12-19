import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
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
		temp = await mkdtemp(path.join(tmpdir(), "zoo-task-roots-"))
		first = path.join(temp, "first")
		second = path.join(temp, "second")
		await Promise.all([mkdir(first), mkdir(second)])
		host.roots = [first, second]
	})

	afterEach(async () => {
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

	it("uses both enclosing and nested rules for files in a nested workspace folder", async () => {
		const nested = path.join(first, "child")
		await mkdir(nested)
		await Promise.all([
			writeFile(path.join(first, ".rooignore"), "child/parent-only.txt\n"),
			writeFile(path.join(nested, ".rooignore"), "child-only.txt\n"),
		])
		host.roots = [first, nested]
		const task = new RooIgnoreController(nested, "workspace")
		try {
			await task.initialize()
			expect(task.validateAccess("parent-only.txt")).toBe(false)
			expect(task.validateAccess("child-only.txt")).toBe(false)
			expect(task.validateAccess("public.txt")).toBe(true)
		} finally {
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
		} finally {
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
