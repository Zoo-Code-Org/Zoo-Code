import * as fs from "fs/promises"
import os from "os"
import path from "path"

import { readImageAsDataUrlWithBuffer } from "../imageHelpers"
import { isWithinImageRoot, openImageFile, sameImageFileIdentity } from "../openImageFile"

vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs/promises")>()
	return { ...actual, realpath: vi.fn(actual.realpath), open: vi.fn(actual.open) }
})

it("reads the checked file when the pathname is replaced after opening", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "image-read-"))
	const filename = path.join(directory, "photo.png")
	const original = Buffer.from([0x89, 0x50, 0x4e, 0x47])

	try {
		await fs.writeFile(filename, original)
		const image = await openImageFile(filename)
		try {
			await fs.rename(filename, path.join(directory, "original.png"))
			await fs.writeFile(filename, "replacement")
			const result = await readImageAsDataUrlWithBuffer(filename, image.handle, original.length)
			expect(result.buffer).toEqual(original)
		} finally {
			await image.handle.close()
		}
	} finally {
		await fs.rm(directory, { recursive: true, force: true })
	}
})

it("stops reading when an opened image grows beyond the byte limit", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "image-read-"))
	const filename = path.join(directory, "photo.png")
	try {
		await fs.writeFile(filename, "small")
		const image = await openImageFile(filename)
		try {
			await fs.appendFile(filename, "more bytes")
			await expect(readImageAsDataUrlWithBuffer(filename, image.handle, 5)).rejects.toThrow("byte limit")
		} finally {
			await image.handle.close()
		}
	} finally {
		await fs.rm(directory, { recursive: true, force: true })
	}
})

it("rejects a directory before opening an image handle", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "image-read-"))
	try {
		await expect(openImageFile(directory)).rejects.toThrow("regular file")
	} finally {
		await fs.rm(directory, { recursive: true, force: true })
	}
})

it("accepts only paths under the image root", () => {
	const root = path.join(os.tmpdir(), "workspace")
	expect(isWithinImageRoot(root, root)).toBe(true)
	expect(isWithinImageRoot(root, path.join(root, "photo.png"))).toBe(true)
	expect(isWithinImageRoot(root, path.join(os.tmpdir(), "workspace-evil", "photo.png"))).toBe(false)
})

it("rejects a changed path and closes its opened handle", async () => {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "image-read-")))
	const filename = path.join(directory, "photo.png")
	try {
		await fs.writeFile(filename, "image")
		const realpath = vi.mocked(fs.realpath)
		const open = vi.mocked(fs.open)
		open.mockClear()
		realpath.mockResolvedValueOnce(filename).mockResolvedValueOnce(path.join(directory, "other.png"))
		await expect(openImageFile(filename)).rejects.toThrow("Image path changed while opening the file.")
		const handle = await open.mock.results[0]?.value
		expect(handle).toBeDefined()
		await expect(handle.stat()).rejects.toThrow()
		await fs.rm(filename)
	} finally {
		vi.mocked(fs.realpath).mockRestore()
		vi.mocked(fs.open).mockRestore()
		await fs.rm(directory, { recursive: true, force: true })
	}
})

it("rejects a different file opened after the identity check and closes its handle", async () => {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "image-read-")))
	const filename = path.join(directory, "photo.png")
	const replacement = path.join(directory, "replacement.png")
	try {
		await fs.writeFile(filename, "original")
		await fs.writeFile(replacement, "replacement")
		const open = vi.mocked(fs.open)
		open.mockClear()
		open.mockImplementationOnce((_filePath, flags) => fs.open(replacement, flags))

		await expect(openImageFile(filename)).rejects.toThrow("Image path changed while opening the file.")
		const handle = await open.mock.results[0]?.value
		expect(handle).toBeDefined()
		await expect(handle.stat()).rejects.toThrow()
	} finally {
		vi.mocked(fs.open).mockRestore()
		await fs.rm(directory, { recursive: true, force: true })
	}
})

it("reads every chunk from an image larger than 64 KiB", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "image-read-"))
	const filename = path.join(directory, "photo.png")
	const bytes = Buffer.from(Array.from({ length: 200 * 1024 }, (_, index) => index % 251))
	try {
		await fs.writeFile(filename, bytes)
		const image = await openImageFile(filename)
		try {
			const result = await readImageAsDataUrlWithBuffer(filename, image.handle, bytes.length)
			expect(result.buffer).toEqual(bytes)
		} finally {
			await image.handle.close()
		}
	} finally {
		await fs.rm(directory, { recursive: true, force: true })
	}
})

it.each([undefined, -1, 1.5])("rejects an invalid handle byte limit %s", async (limit) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "image-read-"))
	const filename = path.join(directory, "photo.png")
	try {
		await fs.writeFile(filename, "image")
		const image = await openImageFile(filename)
		try {
			await expect(readImageAsDataUrlWithBuffer(filename, image.handle, limit)).rejects.toThrow(
				"Image byte limit is invalid.",
			)
		} finally {
			await image.handle.close()
		}
	} finally {
		await fs.rm(directory, { recursive: true, force: true })
	}
})

it("accepts a Windows zero device only when the inode matches", () => {
	expect(sameImageFileIdentity({ dev: 0n, ino: 42n }, { dev: 7n, ino: 42n }, "win32")).toBe(true)
	expect(sameImageFileIdentity({ dev: 0n, ino: 42n }, { dev: 7n, ino: 43n }, "win32")).toBe(false)
	expect(sameImageFileIdentity({ dev: 0n, ino: 0n }, { dev: 7n, ino: 0n }, "win32")).toBe(false)
	expect(sameImageFileIdentity({ dev: 0n, ino: 42n }, { dev: 7n, ino: 42n }, "linux")).toBe(false)
})
