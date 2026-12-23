import { mkdir, mkdtemp, rename, rm, symlink, truncate, writeFile } from "fs/promises"
import * as fs from "fs/promises"
import os from "os"
import path from "path"
import { MAX_FILE_SIZE_BYTES } from "../../constants"
import { readIndexableFile } from "../read-indexable-file"

vi.mock("fs/promises", { spy: true })

describe("readIndexableFile", () => {
	let temp: string
	let workspace: string
	let file: string

	beforeEach(async () => {
		const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		vi.mocked(fs.lstat).mockImplementation(actual.lstat)
		vi.mocked(fs.realpath).mockImplementation(actual.realpath)
		temp = await fs.realpath(await mkdtemp(path.join(os.tmpdir(), "code-index-reader-")))
		workspace = path.join(temp, "workspace")
		await mkdir(workspace)
		file = path.join(workspace, "source.ts")
		await writeFile(file, "export const fixture = true")
	})

	afterEach(async () => {
		await rm(temp, { recursive: true, force: true })
	})

	it("keeps a Windows file when path and handle device IDs differ", async () => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")
		const { lstat } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" })
			let matched = false
			vi.mocked(fs.lstat).mockImplementation(async (...args) => {
				const stats = await lstat(...args)
				if (args[0] !== file) return stats
				matched = true
				const dev = typeof stats.dev === "bigint" ? stats.dev + 1n : stats.dev + 1
				return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { dev })
			})
			expect(await readIndexableFile(workspace, file)).toHaveProperty("content")
			expect(matched).toBe(true)
		} finally {
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform)
		}
	})

	it.skipIf(process.platform === "win32")("rejects a non-Windows path and handle device mismatch", async () => {
		const { lstat } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		vi.mocked(fs.lstat).mockImplementation(async (...args) => {
			const stats = await lstat(...args)
			if (args[0] !== file) return stats
			const dev = typeof stats.dev === "bigint" ? stats.dev + 1n : stats.dev + 1
			return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { dev })
		})
		expect(await readIndexableFile(workspace, file)).toHaveProperty("reason")
	})

	it("rejects a different opened inode", async () => {
		const { lstat } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		vi.mocked(fs.lstat).mockImplementation(async (...args) => {
			const stats = await lstat(...args)
			if (args[0] !== file) return stats
			const ino = typeof stats.ino === "bigint" ? stats.ino + 1n : stats.ino + 1
			return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { ino })
		})
		expect(await readIndexableFile(workspace, file)).toHaveProperty("reason")
	})

	it("rejects a changed second canonical path", async () => {
		const { realpath } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		let candidateChecks = 0
		vi.mocked(fs.realpath).mockImplementation(async (...args) => {
			const resolved = await realpath(...args)
			if (args[0] !== file || ++candidateChecks !== 2) return resolved
			return path.join(workspace, "other.ts")
		})
		expect(await readIndexableFile(workspace, file)).toHaveProperty("reason")
		expect(candidateChecks).toBe(2)
	})

	it("rejects a nonregular opened handle and closes it", async () => {
		const { open } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		let openedHandle: Awaited<ReturnType<typeof fs.open>> | undefined
		vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
			const handle = await open(...args)
			openedHandle = handle
			const stat = handle.stat.bind(handle)
			vi.spyOn(handle, "stat").mockImplementation(async (...statArgs) => {
				const stats = await stat(...statArgs)
				return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { isFile: () => false })
			})
			return handle
		})
		expect(await readIndexableFile(workspace, file)).toHaveProperty("reason")
		await expect(openedHandle?.stat()).rejects.toThrow()
	})

	it("rejects a directory path", async () => {
		const directory = path.join(workspace, "nested")
		await mkdir(directory)
		expect(await readIndexableFile(workspace, directory)).toHaveProperty("reason")
	})

	it("reads a regular workspace file but rejects an oversized one", async () => {
		expect(await readIndexableFile(workspace, file)).toEqual({
			content: Buffer.from("export const fixture = true"),
		})
		await truncate(file, MAX_FILE_SIZE_BYTES + 1)
		expect(await readIndexableFile(workspace, file)).toEqual({ reason: "File is too large" })
	})

	it("skips paths that disappear or belong to a sibling directory", async () => {
		const sibling = path.join(temp, "workspace-sibling")
		await mkdir(sibling)
		const moved = path.join(sibling, "source.ts")
		await rename(file, moved)
		expect(await readIndexableFile(workspace, file)).toHaveProperty("reason")
		expect(await readIndexableFile(workspace, moved)).toHaveProperty("reason")
	})

	it("accepts a linked workspace root but rejects linked directories beneath it", async () => {
		const rootAlias = path.join(temp, "root-alias")
		await symlink(workspace, rootAlias, "junction")
		expect(await readIndexableFile(rootAlias, path.join(rootAlias, "source.ts"))).toHaveProperty("content")

		const nestedAlias = path.join(workspace, "nested")
		await symlink(workspace, nestedAlias, "junction")
		expect(await readIndexableFile(workspace, path.join(nestedAlias, "source.ts"))).toHaveProperty("reason")
	})

	it("skips a linked directory whose target is outside the workspace", async () => {
		const sibling = path.join(temp, "workspace-sibling")
		await mkdir(sibling)
		await writeFile(path.join(sibling, "source.ts"), "export const siblingFixture = true")
		const alias = path.join(workspace, "nested")
		await symlink(sibling, alias, "junction")
		expect(await readIndexableFile(workspace, path.join(alias, "source.ts"))).toHaveProperty("reason")
	})

	it.skipIf(process.platform === "win32")("skips a file alias even when the target is in the workspace", async () => {
		const alias = path.join(workspace, "alias.ts")
		await symlink(file, alias)
		expect(await readIndexableFile(workspace, alias)).toHaveProperty("reason")
	})
})
