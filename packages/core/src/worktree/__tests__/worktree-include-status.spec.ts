import * as fs from "fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { WorktreeIncludeService } from "../worktree-include.js"

vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs/promises")>()
	return { ...actual, access: vi.fn(actual.access), readFile: vi.fn(actual.readFile) }
})
const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises")

describe("worktree include metadata requests", () => {
	let root: string
	let service: WorktreeIncludeService
	beforeEach(async () => {
		vi.mocked(fs.access).mockReset().mockImplementation(actual.access)
		vi.mocked(fs.readFile).mockReset().mockImplementation(actual.readFile)
		root = await fs.mkdtemp(path.join(os.tmpdir(), "worktree-status-"))
		service = new WorktreeIncludeService()
	})
	afterEach(async () => fs.rm(root, { recursive: true, force: true }))

	it.each([false, true])("returns flags without reading patterns when include exists=%s", async (exists) => {
		await fs.writeFile(path.join(root, ".gitignore"), "node_modules\n.env")
		if (exists) await fs.writeFile(path.join(root, ".worktreeinclude"), "dist")
		expect(await service.getStatus(root, { includeGitignoreContent: false })).toEqual({
			exists,
			hasGitignore: true,
			gitignoreContent: undefined,
		})
		expect(fs.readFile).not.toHaveBeenCalled()
	})

	it("coalesces the same key and releases it after completion", async () => {
		await fs.writeFile(path.join(root, ".gitignore"), "dist")
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		vi.mocked(fs.access).mockImplementation(async (file, mode) => {
			await gate
			return actual.access(file, mode)
		})
		const first = service.getStatus(root, { includeGitignoreContent: false })
		const second = service.getStatus(root, { includeGitignoreContent: false })
		try {
			expect(fs.access).toHaveBeenCalledTimes(1)
		} finally {
			release()
		}
		const [a, b] = await Promise.all([first, second])
		expect(a).toEqual(b)
		expect(a).not.toBe(b)
		a.hasGitignore = false
		expect(b.hasGitignore).toBe(true)
		await fs.writeFile(path.join(root, ".worktreeinclude"), "dist")
		expect((await service.getStatus(root, { includeGitignoreContent: false })).exists).toBe(true)
		expect(fs.access).toHaveBeenCalledTimes(2)
	})

	it("keeps directories and content options in separate keys", async () => {
		await fs.writeFile(path.join(root, ".gitignore"), "dist")
		const other = path.join(root, "other")
		await fs.mkdir(other)
		await fs.writeFile(path.join(other, ".gitignore"), "different")
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		vi.mocked(fs.access).mockImplementation(async (file, mode) => {
			if (file === path.join(root, ".worktreeinclude")) await gate
			return actual.access(file, mode)
		})
		const metadata = service.getStatus(root, { includeGitignoreContent: false })
		const content = service.getStatus(root)
		try {
			expect(await service.getStatus(other, { includeGitignoreContent: false })).toEqual({
				exists: false,
				hasGitignore: true,
				gitignoreContent: undefined,
			})
		} finally {
			release()
		}
		expect((await metadata).gitignoreContent).toBeUndefined()
		expect((await content).gitignoreContent).toBe("dist")
		expect(fs.readFile).toHaveBeenCalledTimes(1)
	})

	it("refreshes after missing files and rejects a directory as a gitignore file", async () => {
		expect((await service.getStatus(root, { includeGitignoreContent: false })).hasGitignore).toBe(false)
		await fs.mkdir(path.join(root, ".gitignore"))
		expect((await service.getStatus(root, { includeGitignoreContent: false })).hasGitignore).toBe(false)
		await fs.rm(path.join(root, ".gitignore"), { recursive: true })
		await fs.writeFile(path.join(root, ".gitignore"), "")
		expect((await service.getStatus(root, { includeGitignoreContent: false })).hasGitignore).toBe(true)
		expect(fs.readFile).not.toHaveBeenCalled()
	})
})
