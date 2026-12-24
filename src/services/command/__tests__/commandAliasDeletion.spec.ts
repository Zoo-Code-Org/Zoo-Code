import fs from "fs/promises"
import os from "os"
import path from "path"

import { getCommand } from "../commands"

describe("linked slash command deletion", () => {
	it.skipIf(process.platform === "win32")("deletes the selected alias and preserves its target", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "command-alias-delete-")))
		try {
			const cwd = path.join(root, "workspace")
			const commands = path.join(cwd, ".roo", "commands")
			const target = path.join(root, "external.md")
			const alias = path.join(commands, "linked.md")
			await fs.mkdir(commands, { recursive: true })
			await fs.writeFile(target, "External command")
			await fs.symlink(target, alias)

			const command = await getCommand(cwd, "linked")
			expect(command).toMatchObject({ content: "External command", source: "project" })
			if (!command) throw new Error("Expected the linked command")
			await fs.unlink(command.filePath)

			await expect(fs.lstat(alias)).rejects.toMatchObject({ code: "ENOENT" })
			await expect(fs.readFile(target, "utf8")).resolves.toBe("External command")
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})
})
