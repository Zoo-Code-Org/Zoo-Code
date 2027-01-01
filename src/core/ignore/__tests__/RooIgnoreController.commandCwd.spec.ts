import fs from "fs/promises"
import os from "os"
import path from "path"

import { RooIgnoreController } from "../RooIgnoreController"

vi.mock("vscode", () => {
	const disposable = { dispose: vi.fn() }
	return {
		RelativePattern: vi.fn().mockImplementation(function (base, pattern) {
			return { base, pattern }
		}),
		workspace: {
			createFileSystemWatcher: vi.fn(() => ({
				onDidChange: vi.fn(() => disposable),
				onDidCreate: vi.fn(() => disposable),
				onDidDelete: vi.fn(() => disposable),
				dispose: vi.fn(),
			})),
		},
	}
})

describe("RooIgnoreController command directory", () => {
	it("checks the physical directory behind a linked command cwd", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "command-ignore-"))
		let controller: RooIgnoreController | undefined
		try {
			const privateDirectory = path.join(root, "private")
			const innerDirectory = path.join(privateDirectory, "inner")
			await fs.mkdir(innerDirectory, { recursive: true })
			await fs.writeFile(path.join(root, ".rooignore"), "private/**\n")
			await fs.writeFile(path.join(privateDirectory, "notes.txt"), "secret")
			const alias = path.join(root, "alias")
			await fs.symlink(innerDirectory, alias, "junction")
			controller = new RooIgnoreController(root)
			await controller.initialize()

			const physicalDirectory = await fs.realpath(alias)
			expect(controller.validateCommand("cat ../notes.txt", physicalDirectory)).toBe("../notes.txt")
			expect(controller.validateCommand("cat ../notes.txt", alias)).toBeUndefined()
		} finally {
			controller?.dispose()
			await fs.rm(root, { recursive: true, force: true })
		}
	})
})
