import * as fs from "fs/promises"
import os from "os"
import path from "path"

import { resolveImageMentions } from "../resolveImageMentions"

let temp: string
let workspace: string
let canonicalImage: string

beforeEach(async () => {
	temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zoo-image-mention-")))
	workspace = path.join(temp, "workspace")
	const assets = path.join(workspace, "assets")
	const outside = path.join(temp, "outside")
	await fs.mkdir(assets, { recursive: true })
	await fs.mkdir(outside)
	canonicalImage = path.join(assets, "photo.png")
	const imageBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
	await fs.writeFile(canonicalImage, imageBytes)
	await fs.writeFile(path.join(outside, "photo.png"), imageBytes)
	await fs.symlink(assets, path.join(workspace, "alias"), "junction")
	await fs.symlink(outside, path.join(workspace, "escape"), "junction")
})

afterEach(async () => {
	await fs.rm(temp, { recursive: true, force: true })
})

it("attaches bytes from a permitted image through a linked workspace directory", async () => {
	const result = await resolveImageMentions({ text: "See @/alias/photo.png", cwd: workspace })

	expect(result.images).toHaveLength(1)
	expect(result.images[0]).toContain("data:image/png;base64,")
})

it("attaches an image when the working directory is a link to the workspace", async () => {
	const linkedWorkspace = path.join(temp, "linked-workspace")
	await fs.symlink(workspace, linkedWorkspace, "junction")

	const result = await resolveImageMentions({ text: "See @/assets/photo.png", cwd: linkedWorkspace })

	expect(result.images).toHaveLength(1)
	expect(result.images[0]).toContain("data:image/png;base64,")
})

it("rejects an image link outside the workspace", async () => {
	const result = await resolveImageMentions({ text: "See @/escape/photo.png", cwd: workspace })

	expect(result.images).toEqual([])
})

it.each([
	["requested alias", (filePath: string) => filePath !== "alias/photo.png"],
	["canonical target", (filePath: string) => filePath !== canonicalImage],
])("rejects an image blocked by the %s rule", async (_name, validateAccess) => {
	const result = await resolveImageMentions({
		text: "See @/alias/photo.png",
		cwd: workspace,
		rooIgnoreController: { validateAccess },
	})

	expect(result.images).toEqual([])
})
