import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { WorktreeIncludeService } from "../worktree-include.js"

vi.mock("fs/promises", async (original) => ({ ...(await original<typeof import("fs/promises")>()) }))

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
		if (existing) {
			await fs.mkdir(path.join(target, "payload"))
			await fs.writeFile(path.join(target, "safe"), "old contents")
		}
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
	it("refuses lstat errors other than a missing destination", async () => {
		await fs.writeFile(path.join(source, "payload"), "copied")
		vi.spyOn(fs, "lstat").mockRejectedValue(Object.assign(new Error("Denied"), { code: "EACCES" }))
		expect(await service.copyWorktreeIncludeFiles(source, target)).toEqual([])
		expect(await fs.readdir(target)).toEqual([])
	})

	it("refuses a destination directory that cannot be read", async () => {
		await fs.mkdir(path.join(target, "payload"))
		const failure = Object.assign(new Error("Denied"), { code: "EACCES" })
		vi.spyOn(fs, "readdir").mockRejectedValueOnce(failure)
		await expect(service["assertCopyDestination"](target, path.join(target, "payload"))).rejects.toThrow(failure)
	})

	it.skipIf(process.platform === "win32")("refuses destination names that cannot be decoded", async () => {
		const payload = path.join(source, "payload")
		await fs.mkdir(payload)
		const effective = path.join(target, "payload", "payload")
		await fs.mkdir(effective, { recursive: true })
		const sentinel = path.join(outside, "sentinel")
		await fs.writeFile(sentinel, "unchanged")
		const rawName = Buffer.from([0xff])
		await fs.writeFile(Buffer.concat([Buffer.from(payload + path.sep), rawName]), "replacement")
		await fs.symlink(sentinel, Buffer.concat([Buffer.from(effective + path.sep), rawName]))
		// A real replacement-character name must not hide the undecodable entry.
		await fs.writeFile(path.join(effective, "\uFFFD"), "ordinary")
		const copied = await service.copyWorktreeIncludeFiles(source, target)
		expect(await fs.readFile(sentinel, "utf8")).toBe("unchanged")
		expect(copied).not.toContain("payload")
	})
})
