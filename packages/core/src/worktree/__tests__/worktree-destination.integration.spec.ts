import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { WorktreeIncludeService } from "../worktree-include.js"

describe("worktree copy destination boundary", () => {
	let root: string
	let source: string
	let target: string
	let outside: string
	const service = new WorktreeIncludeService()

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "worktree-destination-"))
		source = path.join(root, "source")
		target = path.join(root, "target")
		outside = path.join(root, "outside")
		for (const dir of [source, target, outside]) await fs.mkdir(dir)
		await fs.writeFile(path.join(source, ".gitignore"), "payload\nsafe")
		await fs.writeFile(path.join(source, ".worktreeinclude"), "payload\nsafe")
		await fs.writeFile(path.join(source, "safe"), "safe copy")
		vi.spyOn(console, "error").mockImplementation(() => {})
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		await fs.rm(root, { recursive: true, force: true })
	})

	it.each(["file link", "dangling link", "hard link", "directory link", "nested link", "root link"])(
		"refuses a %s before writing outside the destination",
		async (kind) => {
			const sentinel = path.join(outside, "sentinel")
			await fs.writeFile(sentinel, "unchanged")
			const payload = path.join(source, "payload")
			const destination = path.join(target, "payload")
			if (kind === "file link" || kind === "dangling link" || kind === "hard link") {
				await fs.writeFile(payload, "replacement")
				if (kind === "hard link") await fs.link(sentinel, destination)
				else
					await fs.symlink(
						kind === "dangling link" ? path.join(outside, "new") : sentinel,
						destination,
						"file",
					)
			} else {
				await fs.mkdir(payload)
				await fs.writeFile(path.join(payload, "sentinel"), "replacement")
				if (kind === "root link") {
					await fs.rm(target, { recursive: true })
					await fs.symlink(outside, target, "junction")
				} else if (kind === "directory link") {
					await fs.symlink(outside, destination, "junction")
				} else {
					// cp nests an existing directory; robocopy merges into it.
					const effective = process.platform === "win32" ? destination : path.join(destination, "payload")
					await fs.mkdir(effective, { recursive: true })
					await fs.symlink(sentinel, path.join(effective, "sentinel"), "file")
				}
			}
			const copied = await service.copyWorktreeIncludeFiles(source, target)
			expect(copied).not.toContain("payload")
			expect(await fs.readFile(sentinel, "utf8")).toBe("unchanged")
			expect(await fs.readdir(outside)).toEqual(["sentinel"])
			if (kind !== "root link") expect(copied).toContain("safe")
		},
	)

	it.each([false, true])("copies ordinary destinations (existing=%s)", async (existing) => {
		await fs.mkdir(path.join(source, "payload"))
		await fs.writeFile(path.join(source, "payload", "file"), "copied")
		if (existing) await fs.mkdir(path.join(target, "payload"))
		expect(await service.copyWorktreeIncludeFiles(source, target)).toEqual(
			expect.arrayContaining(["payload", "safe"]),
		)
		const folder =
			existing && process.platform !== "win32"
				? path.join(target, "payload", "payload")
				: path.join(target, "payload")
		expect(await fs.readFile(path.join(folder, "file"), "utf8")).toBe("copied")
		expect(await fs.readFile(path.join(target, "safe"), "utf8")).toBe("safe copy")
	})
})
