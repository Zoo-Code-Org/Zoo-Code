import fs from "fs/promises"
import os from "os"
import path from "path"
import * as vscode from "vscode"

import { checkAutoApproval } from "../../auto-approval"
import { baseState } from "../../auto-approval/__tests__/fixtures"
import { RooIgnoreController } from "../../ignore/RooIgnoreController"
import type { Task } from "../../task/Task"
import type { ToolCallbacks } from "../BaseTool"
import { runSlashCommandTool } from "../RunSlashCommandTool"

vi.mock("vscode", async (importOriginal) => ({
	...(await importOriginal<typeof import("vscode")>()),
	RelativePattern: class {},
}))

const config = vi.hoisted(() => ({ global: "" }))
vi.mock("../../../services/roo-config", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../services/roo-config")>()),
	getGlobalRooDirectory: () => config.global,
}))

describe("file-backed slash command authorization", () => {
	let root: string
	let cwd: string
	let commands: string
	let ignore: RooIgnoreController
	let previousFolders: typeof vscode.workspace.workspaceFolders

	beforeEach(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "slash-commands-")))
		cwd = path.join(root, "workspace")
		commands = path.join(cwd, ".roo", "commands")
		config.global = path.join(root, "global", ".roo")
		await fs.mkdir(commands, { recursive: true })
		await fs.writeFile(path.join(cwd, ".rooignore"), "private.md\n")
		previousFolders = vscode.workspace.workspaceFolders
		Object.assign(vscode.workspace, {
			workspaceFolders: [{ uri: vscode.Uri.file(cwd), name: "workspace", index: 0 }],
		})
		ignore = new RooIgnoreController(cwd)
		await ignore.initialize()
	})

	afterEach(async () => {
		Object.assign(vscode.workspace, { workspaceFolders: previousFolders })
		ignore.dispose()
		vi.restoreAllMocks()
		await fs.rm(root, { recursive: true, force: true })
	})

	function invoke(outsideAllowed = false) {
		// execute uses the provider's experiment setting, cwd, ignore controller and error hooks.
		const task = {
			providerRef: { deref: () => ({ getState: async () => ({ experiments: { runSlashCommand: true } }) }) },
			cwd,
			rooIgnoreController: ignore,
			recordToolError: vi.fn(),
			say: vi.fn(),
		} as unknown as Task
		const callbacks = {
			toolCallId: "slash-command-test",
			askApproval: vi.fn<ToolCallbacks["askApproval"]>(async (ask, text) => {
				const result = await checkAutoApproval({
					ask,
					text,
					cwd,
					state: {
						...baseState,
						alwaysAllowReadOnly: true,
						alwaysAllowReadOnlyOutsideWorkspace: outsideAllowed,
					},
				})
				return result.decision === "approve"
			}),
			handleError: vi.fn<ToolCallbacks["handleError"]>(),
			pushToolResult: vi.fn<ToolCallbacks["pushToolResult"]>(),
		}
		return { callbacks, run: () => runSlashCommandTool.execute({ command: "build" }, task, callbacks) }
	}

	it("allows a workspace command under workspace read approval", async () => {
		await fs.writeFile(path.join(commands, "build.md"), "Workspace instructions")
		const { callbacks, run } = invoke()
		await run()

		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Workspace instructions"))
	})

	it.each([false, true])("uses outside read permission (%s) for a global command", async (outsideAllowed) => {
		const dir = path.join(config.global, "commands")
		const target = path.join(dir, "build.md")
		await fs.mkdir(dir, { recursive: true })
		await fs.writeFile(target, "Global instructions")
		const open = vi.spyOn(fs, "open")
		const { callbacks, run } = invoke(outsideAllowed)
		await run()

		expect(callbacks.askApproval).toHaveBeenCalledWith(
			"tool",
			expect.stringContaining('"isOutsideWorkspace":true'),
			undefined,
			true,
		)
		if (outsideAllowed) {
			expect(open).toHaveBeenCalledWith(target, expect.any(Number))
			expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Global instructions"))
		} else {
			expect(open).not.toHaveBeenCalledWith(target, expect.any(Number))
			expect(callbacks.pushToolResult).not.toHaveBeenCalled()
		}
	})

	it.skipIf(process.platform === "win32")("checks RooIgnore on a symlink's target before reading", async () => {
		const target = path.join(cwd, "private.md")
		await fs.writeFile(target, "Ignored instructions")
		await fs.symlink(target, path.join(commands, "build.md"))
		const open = vi.spyOn(fs, "open")
		const { callbacks, run } = invoke()
		await run()

		expect(open).not.toHaveBeenCalledWith(target, expect.any(Number))
		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining(".rooignore"))
	})

	it.skipIf(process.platform === "win32")(
		"checks RooIgnore on a symlink's command entry before reading",
		async () => {
			const target = path.join(cwd, "allowed.md")
			await fs.writeFile(target, "Allowed instructions")
			await fs.symlink(target, path.join(commands, "build.md"))
			await fs.writeFile(path.join(cwd, ".rooignore"), ".roo/commands/build.md\n")
			await ignore.initialize()
			const open = vi.spyOn(fs, "open")
			const { callbacks, run } = invoke()

			await run()

			expect(open).not.toHaveBeenCalledWith(target, expect.any(Number))
			expect(callbacks.askApproval).not.toHaveBeenCalled()
			expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining(".rooignore"))
		},
	)

	it.skipIf(process.platform === "win32")("shows the resolved target in a linked command approval", async () => {
		const target = path.join(cwd, "allowed.md")
		await fs.writeFile(target, "Allowed instructions")
		await fs.symlink(target, path.join(commands, "build.md"))
		const { callbacks, run } = invoke()

		await run()

		const message = JSON.parse(vi.mocked(callbacks.askApproval).mock.calls[0]?.[1] ?? "") as { path?: string }
		expect(message.path).toBe(target)
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Allowed instructions"))
	})

	it("rechecks RooIgnore after approval before reading the selected file", async () => {
		const target = path.join(commands, "build.md")
		await fs.writeFile(target, "New instructions")
		const open = vi.spyOn(fs, "open")
		const { callbacks, run } = invoke()
		vi.mocked(callbacks.askApproval).mockImplementationOnce(async () => {
			await fs.writeFile(path.join(cwd, ".rooignore"), ".roo/commands/build.md\n")
			await ignore.initialize()
			return true
		})

		await run()

		expect(callbacks.askApproval).toHaveBeenCalledTimes(1)
		expect(open).not.toHaveBeenCalledWith(target, expect.any(Number))
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining(".rooignore"))
	})
})
