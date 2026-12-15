import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { inspectWriteTarget, writeUnredirectedFile } from "../writeTarget"

vi.mock("fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof fs>()),
	open: vi.fn(),
}))

describe("write targets", () => {
	let root: string

	beforeEach(async () => {
		vi.mocked(fs.open)
			.mockReset()
			.mockImplementation((await vi.importActual<typeof fs>("fs/promises")).open)
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zoo-write-target-")))
	})

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	it("creates and overwrites regular files, truncating leftover content", async () => {
		const file = path.join(root, "file.txt")
		await writeUnredirectedFile(file, "original")
		await writeUnredirectedFile(file, "new")
		expect(await fs.readFile(file, "utf8")).toBe("new")
	})

	it("keeps existing content when a preview expects a new file", async () => {
		const file = path.join(root, "file.txt")
		await fs.writeFile(file, "existing")
		await expect(writeUnredirectedFile(file, "", true)).rejects.toThrow("expected a new file")
		expect(await fs.readFile(file, "utf8")).toBe("existing")
	})

	it("leaves content intact when the file changes before the handle opens", async () => {
		const file = path.join(root, "file.txt")
		const previous = path.join(root, "previous.txt")
		const { open } = await vi.importActual<typeof fs>("fs/promises")
		await fs.writeFile(file, "original")
		vi.mocked(fs.open).mockImplementationOnce(async (filename, flags) => {
			await fs.rename(file, previous)
			await fs.writeFile(file, "replacement")
			return open(filename, flags)
		})

		await expect(writeUnredirectedFile(file, "new")).rejects.toThrow("Write destination changed")
		expect(await fs.readFile(file, "utf8")).toBe("replacement")
		expect(await fs.readFile(previous, "utf8")).toBe("original")
	})

	it.each(["present", "missing/nested.txt"])("rejects a linked directory for %s", async (relative) => {
		const directory = path.join(root, "directory")
		const link = path.join(root, "link")
		await fs.mkdir(directory)
		await fs.writeFile(path.join(directory, "present"), "")
		await fs.symlink(directory, link, process.platform === "win32" ? "junction" : "dir")
		await expect(inspectWriteTarget(path.join(link, relative))).rejects.toThrow("symbolic link")
	})

	it.skipIf(process.platform === "win32")("rejects a dangling file link", async () => {
		const link = path.join(root, "link")
		await fs.symlink("missing", link)
		await expect(inspectWriteTarget(link)).rejects.toThrow("symbolic link")
	})
})
