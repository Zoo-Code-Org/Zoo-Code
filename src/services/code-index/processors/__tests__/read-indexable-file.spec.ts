import { mkdir, mkdtemp, rename, rm, symlink, truncate, writeFile } from "fs/promises"
import os from "os"
import path from "path"
import { MAX_FILE_SIZE_BYTES } from "../../constants"
import { readIndexableFile } from "../read-indexable-file"

describe("readIndexableFile", () => {
	let temp: string
	let workspace: string
	let file: string

	beforeEach(async () => {
		temp = await mkdtemp(path.join(os.tmpdir(), "code-index-reader-"))
		workspace = path.join(temp, "workspace")
		await mkdir(workspace)
		file = path.join(workspace, "source.ts")
		await writeFile(file, "export const fixture = true")
	})

	afterEach(async () => {
		await rm(temp, { recursive: true, force: true })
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
