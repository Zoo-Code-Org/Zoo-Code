import fs from "fs/promises"
import os from "os"
import path from "path"

import { getCommand } from "../commands"

const roots = vi.hoisted(() => ({ global: "" }))
vi.mock("../../roo-config", async () => {
	const path = await import("node:path")
	return {
		getGlobalRooDirectory: () => roots.global,
		getProjectRooDirectoryForCwd: (cwd: string) => path.join(cwd, ".roo"),
	}
})

it("selects an empty project command for deletion and preserves a same-named global command", async () => {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "command-source-")))
	try {
		const cwd = path.join(root, "workspace")
		roots.global = path.join(root, "global", ".roo")
		const projectEntry = path.join(cwd, ".roo", "commands", "shared.md")
		const globalEntry = path.join(roots.global, "commands", "shared.md")
		await fs.mkdir(path.dirname(projectEntry), { recursive: true })
		await fs.mkdir(path.dirname(globalEntry), { recursive: true })
		await fs.writeFile(projectEntry, "")
		await fs.writeFile(globalEntry, "Global content")

		const selected = await getCommand(cwd, "shared")
		expect(selected).toMatchObject({ source: "project", filePath: projectEntry, content: "" })
		await expect(getCommand(cwd, "shared", async () => true)).resolves.toMatchObject({
			source: "project",
			content: "",
		})
		if (!selected) throw new Error("Expected the project command")
		await fs.unlink(selected.filePath)
		await expect(fs.readFile(globalEntry, "utf8")).resolves.toBe("Global content")
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("rejects an in-place command change while approval is pending", async () => {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "command-approval-")))
	try {
		const cwd = path.join(root, "workspace")
		roots.global = path.join(root, "global", ".roo")
		const projectEntry = path.join(cwd, ".roo", "commands", "shared.md")
		await fs.mkdir(path.dirname(projectEntry), { recursive: true })
		await fs.writeFile(projectEntry, "Original")

		await expect(
			getCommand(cwd, "shared", async () => {
				await fs.writeFile(projectEntry, "Modified")
				await fs.utimes(projectEntry, new Date(0), new Date(0))
				return true
			}),
		).rejects.toThrow("changed during approval")
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

it("stops at a denied project command without reading a same-name global command", async () => {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "command-denial-")))
	try {
		const cwd = path.join(root, "workspace")
		roots.global = path.join(root, "global", ".roo")
		const projectEntry = path.join(cwd, ".roo", "commands", "shared.md")
		const globalEntry = path.join(roots.global, "commands", "shared.md")
		await fs.mkdir(path.dirname(projectEntry), { recursive: true })
		await fs.mkdir(path.dirname(globalEntry), { recursive: true })
		await fs.writeFile(projectEntry, "Project content")
		await fs.writeFile(globalEntry, "Global content")
		const authorize = vi.fn(async () => false)
		const read = vi.spyOn(fs, "readFile")
		const open = vi.spyOn(fs, "open")

		await expect(getCommand(cwd, "shared", authorize)).resolves.toBeUndefined()

		expect(authorize).toHaveBeenCalledExactlyOnceWith({
			filePath: projectEntry,
			entryPath: projectEntry,
			source: "project",
		})
		expect(read).not.toHaveBeenCalled()
		expect(open).not.toHaveBeenCalled()
	} finally {
		vi.restoreAllMocks()
		await fs.rm(root, { recursive: true, force: true })
	}
})
