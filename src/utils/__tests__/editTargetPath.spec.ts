import fs from "fs/promises"
import os from "os"
import path from "path"

import { resolveUntrustedFilePath } from "../pathUtils"

vi.mock("vscode", () => ({}))

describe("resolveUntrustedFilePath", () => {
	let root: string

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "edit-target-"))
	})

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	it("resolves a directory alias for both existing files and missing descendants", async () => {
		const target = path.join(root, "notes")
		const alias = path.join(root, "notes-alias")
		await fs.mkdir(target)
		await fs.writeFile(path.join(target, "existing.txt"), "sample")
		await fs.symlink(target, alias, "junction")
		const canonicalTarget = await fs.realpath(target)

		expect(await resolveUntrustedFilePath(path.join(alias, "existing.txt"))).toBe(
			path.join(canonicalTarget, "existing.txt"),
		)
		expect(await resolveUntrustedFilePath(path.join(alias, "drafts", "new.txt"))).toBe(
			path.join(canonicalTarget, "drafts", "new.txt"),
		)
	})
})
