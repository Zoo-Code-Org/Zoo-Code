import * as fs from "fs/promises"
import * as fsSync from "fs"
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

	it.each(["@/..assets/fixture.png", "@/alias/fixture.png"])(
		"keeps an image under a workspace directory whose name starts with two dots: %s",
		async (text) => {
			const assets = path.join(cwd, "..assets")
			await fs.mkdir(assets)
			await fs.writeFile(path.join(assets, "fixture.png"), bytes)
			await fs.symlink(assets, path.join(cwd, "alias"), "junction")
			expect((await resolveImageMentions({ cwd, text })).images).toEqual([png])
		},
	)

	it.skipIf(process.platform === "win32")("keeps a POSIX filename with a literal leading backslash", async () => {
		const literal = path.join(cwd, "\\assets")
		await fs.mkdir(literal)
		await fs.writeFile(path.join(literal, "fixture.png"), bytes)
		await fs.symlink(literal, path.join(cwd, "alias"), "junction")
		await fs.writeFile(path.join(cwd, ".rooignore"), "ignored.png\n")
		const rooIgnoreController = new RooIgnoreController(cwd)
		try {
			await rooIgnoreController.initialize()
			expect(
				(await resolveImageMentions({ cwd, text: "@/alias/fixture.png", rooIgnoreController })).images,
			).toEqual([png])
		} finally {
			rooIgnoreController.dispose()
		}
	})

	it.skipIf(process.platform === "win32")("keeps a POSIX filename with an interior literal backslash", async () => {
		const literal = path.join(cwd, "a\\b")
		await fs.mkdir(literal)
		await fs.writeFile(path.join(literal, "fixture.png"), bytes)
		await fs.symlink(literal, path.join(cwd, "alias"), "junction")
		await fs.writeFile(path.join(cwd, ".rooignore"), "a/b/fixture.png\n")
		const rooIgnoreController = new RooIgnoreController(cwd)
		try {
			await rooIgnoreController.initialize()
			expect(
				(await resolveImageMentions({ cwd, text: "@/alias/fixture.png", rooIgnoreController })).images,
			).toEqual([png])
		} finally {
			rooIgnoreController.dispose()
		}
	})

	it("checks ignore rules against the target inside a workspace reached through a link", async () => {
		await fs.mkdir(path.join(cwd, "images"))
		await fs.writeFile(path.join(cwd, "images", "fixture.png"), bytes)
		await fs.writeFile(path.join(cwd, "images", "allowed.png"), bytes)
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
			expect(
				(await resolveImageMentions({ cwd: linkedCwd, text: "@/alias/allowed.png", rooIgnoreController }))
					.images,
			).toEqual([png])
		} finally {
			rooIgnoreController.dispose()
		}
	})

	it("checks the resolved ignore rule after a directory link changes", async () => {
		const allowed = path.join(cwd, "allowed")
		const ignored = path.join(cwd, "ignored")
		const alias = path.join(cwd, "alias")
		await fs.mkdir(allowed)
		await fs.mkdir(ignored)
		await fs.writeFile(path.join(allowed, "fixture.png"), bytes)
		await fs.writeFile(path.join(ignored, "fixture.png"), bytes)
		await fs.writeFile(path.join(cwd, ".rooignore"), "ignored/fixture.png\n")
		await fs.symlink(allowed, alias, "junction")
		const rooIgnoreController = new RooIgnoreController(cwd)
		try {
			await rooIgnoreController.initialize()
			const options = { cwd, text: "@/alias/fixture.png", rooIgnoreController }
			expect((await resolveImageMentions(options)).images).toEqual([png])

			const validateAccess = rooIgnoreController.validateAccess.bind(rooIgnoreController)
			let swapped = false
			const check = vi
				.spyOn(rooIgnoreController, "validateAccess")
				.mockImplementation((filePath, checkOptions) => {
					const permitted = validateAccess(filePath, checkOptions)
					if (!swapped) {
						fsSync.rmSync(alias)
						fsSync.symlinkSync(ignored, alias, "junction")
						swapped = true
					}
					return permitted
				})
			expect((await resolveImageMentions(options)).images).toEqual([])
			expect(swapped).toBe(true)
			expect(check).toHaveBeenCalledTimes(2)
		} finally {
			rooIgnoreController.dispose()
		}
	})

	it("skips a file replaced during open", async () => {
		const open = fs.open
		let openedHandle: Awaited<ReturnType<typeof fs.open>> | undefined
		const target = path.join(cwd, "visible.png")
		const { lstat } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		const rootStats = await lstat(cwd, { bigint: true })
		vi.mocked(fs.lstat).mockImplementation(async (...args) => (args[0] === cwd ? rootStats : lstat(...args)))
		let swapped = false
		vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
			await fs.rename(target, path.join(cwd, "original.png"))
			await fs.writeFile(target, bytes)
			swapped = true
			openedHandle = await open(...args)
			return openedHandle
		})
		expect((await resolveImageMentions({ cwd, text: "@/visible.png" })).images).toEqual([])
		expect(swapped).toBe(true)
		await expect(openedHandle?.stat()).rejects.toThrow()
	})

	it("rejects a changed second leaf sample and closes the handle", async () => {
		const target = path.join(cwd, "visible.png")
		const { lstat, open } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		let targetChecks = 0
		let openedHandle: Awaited<ReturnType<typeof fs.open>> | undefined
		vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
			openedHandle = await open(...args)
			return openedHandle
		})
		vi.mocked(fs.lstat).mockImplementation(async (...args) => {
			const stats = await lstat(...args)
			if (args[0] !== target || ++targetChecks !== 2) return stats
			const ino = typeof stats.ino === "bigint" ? stats.ino + 1n : stats.ino + 1
			return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { ino })
		})
		expect((await resolveImageMentions({ cwd, text: "@/visible.png" })).images).toEqual([])
		expect(targetChecks).toBe(2)
		await expect(openedHandle?.stat()).rejects.toThrow()
	})

	it("keeps a valid Windows image when path and handle device IDs differ", async () => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")
		const { lstat } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		const target = path.join(cwd, "visible.png")
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" })
			vi.mocked(fs.lstat).mockImplementation(async (...args) => {
				const stats = await lstat(...args)
				if (args[0] !== target) return stats
				const dev = typeof stats.dev === "bigint" ? stats.dev + 1n : stats.dev + 1
				return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { dev })
			})
			expect((await resolveImageMentions({ cwd, text: "@/visible.png" })).images).toEqual([png])
		} finally {
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform)
		}
	})

	it.skipIf(process.platform === "win32")("rejects a non-Windows path and handle device mismatch", async () => {
		const target = path.join(cwd, "visible.png")
		const { lstat } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		vi.mocked(fs.lstat).mockImplementation(async (...args) => {
			const stats = await lstat(...args)
			if (args[0] !== target) return stats
			const dev = typeof stats.dev === "bigint" ? stats.dev + 1n : stats.dev + 1
			return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { dev })
		})
		expect((await resolveImageMentions({ cwd, text: "@/visible.png" })).images).toEqual([])
	})

	it("skips an image when a parent becomes a link before its first check", async () => {
		const inside = path.join(cwd, "inside")
		const outside = path.join(temp, "outside")
		await fs.mkdir(inside)
		await fs.mkdir(outside)
		await fs.writeFile(path.join(inside, "fixture.png"), bytes)
		await fs.writeFile(path.join(outside, "fixture.png"), bytes)
		const { lstat } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		let swapped = false
		vi.mocked(fs.lstat).mockImplementation(async (...args) => {
			if (args[0] === cwd && !swapped) {
				await fs.rename(inside, path.join(cwd, "moved"))
				await fs.symlink(outside, inside, "junction")
				swapped = true
				vi.mocked(fs.lstat).mockImplementation(lstat)
			}
			return lstat(...args)
		})
		expect((await resolveImageMentions({ cwd, text: "@/inside/fixture.png" })).images).toEqual([])
		expect(swapped).toBe(true)
	})

	it.each(["dev", "ino", "ctimeNs", "mtimeNs"] as const)(
		"skips an image when a parent's %s changes after its first check",
		async (field) => {
			const inside = path.join(cwd, "inside")
			await fs.mkdir(inside)
			await fs.writeFile(path.join(inside, "fixture.png"), bytes)
			const { lstat } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
			let parentChecks = 0
			vi.mocked(fs.lstat).mockImplementation(async (...args) => {
				const stats = await lstat(args[0], { bigint: true })
				if (args[0] !== inside || ++parentChecks !== 2) return stats
				return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { [field]: stats[field] + 1n })
			})
			expect((await resolveImageMentions({ cwd, text: "@/inside/fixture.png" })).images).toEqual([])
			expect(parentChecks).toBe(2)
		},
	)

	it("rechecks a higher parent after a nested path changes", async () => {
		const outer = path.join(cwd, "outer")
		const inner = path.join(outer, "inner")
		const outside = path.join(temp, "outside")
		await fs.mkdir(inner, { recursive: true })
		await fs.mkdir(path.join(outside, "inner"), { recursive: true })
		await fs.writeFile(path.join(inner, "fixture.png"), bytes)
		await fs.writeFile(path.join(outside, "inner", "fixture.png"), bytes)
		const { lstat } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		const rootStats = await lstat(cwd, { bigint: true })
		let swapped = false
		vi.mocked(fs.lstat).mockImplementation(async (...args) => {
			if (args[0] === cwd) return rootStats
			if (args[0] === inner && !swapped) {
				await fs.rename(outer, path.join(cwd, "moved"))
				await fs.symlink(outside, outer, "junction")
				swapped = true
			}
			return lstat(...args)
		})
		expect((await resolveImageMentions({ cwd, text: "@/outer/inner/fixture.png" })).images).toEqual([])
		expect(swapped).toBe(true)
	})

	it.each([Buffer.from("replacement"), Buffer.from("second replacement with more bytes")])(
		"reads bytes from the verified handle after the pathname changes",
		async (replacement) => {
			const target = path.join(cwd, "visible.png")
			const { lstat } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
			let rootChecks = 0
			vi.mocked(fs.lstat).mockImplementation(async (...args) => {
				const stats = await lstat(...args)
				if (args[0] === cwd && ++rootChecks === 2) {
					await fs.rename(target, path.join(cwd, "original.png"))
					await fs.writeFile(target, replacement)
				}
				return stats
			})
			expect((await resolveImageMentions({ cwd, text: "@/visible.png" })).images).toEqual([png])
			expect(rootChecks).toBe(2)
		},
	)

	it.each([
		{ opened: bytes, replacement: Buffer.alloc(256), accepts: true },
		{ opened: Buffer.alloc(256), replacement: bytes, accepts: false },
	])(
		"checks the opened image size after pathname replacement: accepts=$accepts",
		async ({ opened, replacement, accepts }) => {
			const target = path.join(cwd, "visible.png")
			const open = fs.open
			let openedHandle: Awaited<ReturnType<typeof fs.open>> | undefined
			vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
				openedHandle = await open(...args)
				return openedHandle
			})
			await fs.writeFile(target, opened)
			const { lstat } = await vi.importActual<typeof import("fs/promises")>("fs/promises")
			let rootChecks = 0
			vi.mocked(fs.lstat).mockImplementation(async (...args) => {
				const stats = await lstat(...args)
				if (args[0] === cwd && ++rootChecks === 2) {
					await fs.rename(target, path.join(cwd, "original.png"))
					await fs.writeFile(target, replacement)
				}
				return stats
			})
			const result = await resolveImageMentions({ cwd, text: "@/visible.png", maxImageFileSize: 0.0001 })
			expect(result.images).toEqual(accepts ? [png] : [])
			expect(rootChecks).toBe(2)
			await expect(openedHandle?.stat()).rejects.toThrow()
		},
	)
})
