import * as fs from "fs/promises"
import os from "os"
import path from "path"

import { readImageAsDataUrlWithBuffer } from "../imageHelpers"
import { openImageFile } from "../openImageFile"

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
			const result = await readImageAsDataUrlWithBuffer(filename, image.handle)
			expect(result.buffer).toEqual(original)
		} finally {
			await image.handle.close()
		}
	} finally {
		await fs.rm(directory, { recursive: true, force: true })
	}
})
