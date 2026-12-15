import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { RooIgnoreController } from "../../ignore/RooIgnoreController"
import { resolveImageMentions } from "../resolveImageMentions"

vi.mock("fs/promises", { spy: true })

vi.mock("vscode", () => {
	const disposable = { dispose: vi.fn() }
	return {
		RelativePattern: class {},
		workspace: {
			createFileSystemWatcher: () => ({
				...disposable,
				onDidChange: () => disposable,
				onDidCreate: () => disposable,
				onDidDelete: () => disposable,
			}),
		},
	}
})

const png =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5ZkAAAAASUVORK5CYII="
const bytes = Buffer.from(png.split(",")[1], "base64")

describe("image mention filesystem boundaries", () => {
	let temp: string
	let cwd: string

	beforeEach(async () => {
		temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zoo-image-boundary-")))
		cwd = path.join(temp, "workspace")
		await fs.mkdir(cwd)
		await fs.writeFile(path.join(cwd, "visible.png"), bytes)
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		await fs.rm(temp, { recursive: true, force: true })
	})

	it("attaches a regular image inside the workspace", async () => {
		expect((await resolveImageMentions({ cwd, text: "@/visible.png" })).images).toEqual([png])
	})

	async function expectOutsideLinkSkipped(type: "file" | "directory") {
		const sibling = path.join(temp, "workspace-sibling")
		await fs.mkdir(sibling)
		const fixture = path.join(sibling, "fixture.png")
		await fs.writeFile(fixture, bytes)
		if (type === "directory") {
			await fs.symlink(sibling, path.join(cwd, "alias"), "junction")
		} else {
			await fs.symlink(fixture, path.join(cwd, "alias.png"))
		}
		const text = type === "file" ? "@/alias.png" : "@/alias/fixture.png"
		expect(await resolveImageMentions({ cwd, text })).toEqual({ text, images: [] })
	}

	// Creating file symlinks on Windows can require an elevated process.
	it.skipIf(process.platform === "win32")("skips a file link outside the workspace", () =>
		expectOutsideLinkSkipped("file"),
	)
	it("skips a directory link outside the workspace", () => expectOutsideLinkSkipped("directory"))

	it("checks ignore rules against the target inside a workspace reached through a link", async () => {
		await fs.mkdir(path.join(cwd, "images"))
		await fs.writeFile(path.join(cwd, "images", "fixture.png"), bytes)
		await fs.symlink(path.join(cwd, "images"), path.join(cwd, "alias"), "junction")
		const linkedCwd = path.join(temp, "linked-workspace")
		await fs.symlink(cwd, linkedCwd, "junction")
		await fs.writeFile(path.join(cwd, ".rooignore"), "images/fixture.png\n")
		const rooIgnoreController = new RooIgnoreController(linkedCwd)
		try {
			await rooIgnoreController.initialize()
			const options = { cwd: linkedCwd, text: "@/alias/fixture.png" }
			expect((await resolveImageMentions(options)).images).toEqual([png])
			expect((await resolveImageMentions({ ...options, rooIgnoreController })).images).toEqual([])
		} finally {
			rooIgnoreController.dispose()
		}
	})

	it("skips a file replaced during open", async () => {
		const open = fs.open
		const target = path.join(cwd, "visible.png")
		vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
			await fs.rename(target, path.join(cwd, "original.png"))
			await fs.writeFile(target, bytes)
			return open(...args)
		})
		expect((await resolveImageMentions({ cwd, text: "@/visible.png" })).images).toEqual([])
	})
})
