import * as fs from "fs/promises"
import os from "os"
import path from "path"
import * as vscode from "vscode"

import type { ReadFileToolParams } from "@roo-code/types"

import type { ApprovalFileTarget } from "../../../shared/tools"
import { checkAutoApproval } from "../../auto-approval"
import { baseState, type State } from "../../auto-approval/__tests__/fixtures"
import type { Task } from "../../task/Task"
import type { ToolCallbacks } from "../BaseTool"
import { readFileTool } from "../ReadFileTool"

async function withWorkspace(run: (paths: { cwd: string; inside: string; outside: string }) => Promise<void>) {
	const temp = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-read-approval-"))
	const descriptor = Object.getOwnPropertyDescriptor(vscode.workspace, "workspaceFolders")
	try {
		const root = await fs.realpath(temp)
		const inside = path.join(root, "project")
		const outside = path.join(root, "project-other")
		const cwd = path.join(root, "workspace")
		await fs.mkdir(inside)
		await fs.mkdir(outside)
		await fs.symlink(inside, cwd, "junction")
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: { scheme: "file", fsPath: cwd } }],
		})
		await run({ cwd, inside, outside })
	} finally {
		if (descriptor) Object.defineProperty(vscode.workspace, "workspaceFolders", descriptor)
		else Reflect.deleteProperty(vscode.workspace, "workspaceFolders")
		await fs.rm(temp, { recursive: true, force: true })
	}
}

async function executeRead(
	cwd: string,
	params: ReadFileToolParams,
	state: Partial<State>,
	afterApproval?: () => Promise<void>,
	ignoreController?: { validateAccess: (file: string) => boolean; waitForInitialLoad: () => Promise<void> },
) {
	const ask = vi.fn(
		async (
			_type: string,
			text: string,
			_partial: boolean,
			_progress: undefined,
			_protected: undefined,
			context: { fileTargets: ApprovalFileTarget[] },
		) => {
			const { decision } = await checkAutoApproval({
				ask: "tool",
				text,
				cwd,
				fileTargets: context.fileTargets,
				state: { ...baseState, ...state },
			})
			if (decision === "approve") await afterApproval?.()
			return { response: decision === "approve" ? "yesButtonClicked" : "noButtonClicked" }
		},
	)
	const pushToolResult = vi.fn<ToolCallbacks["pushToolResult"]>()
	// This double supplies the approval, model, ignore, and context services used by read_file.
	const task = {
		cwd,
		api: { getModel: () => ({ info: { supportsImages: false } }) },
		ask,
		say: vi.fn().mockResolvedValue(undefined),
		rooIgnoreController: ignoreController ?? { validateAccess: () => true, waitForInitialLoad: async () => {} },
		fileContextTracker: { trackFileContext: vi.fn().mockResolvedValue(undefined) },
		providerRef: { deref: () => undefined },
		activeToolContexts: new Map(),
	} as unknown as Task
	await readFileTool.execute(params, task, {
		pushToolResult,
		toolCallId: "read",
		askApproval: vi.fn(),
		handleError: vi.fn(),
	})
	return { ask, pushToolResult }
}

const formats = [
	{ name: "native", params: (file: string): ReadFileToolParams => ({ path: file }) },
	{
		name: "legacy",
		params: (file: string): ReadFileToolParams => ({ files: [{ path: file }], _legacyFormat: true }),
	},
]

describe.each(formats)("$name read approval", ({ params }) => {
	it("asks for the requested path, then rejects a link outside the pinned root", async () => {
		await withWorkspace(async ({ cwd, inside, outside }) => {
			const externalFile = path.join(outside, "notes.txt")
			await fs.writeFile(externalFile, "outside fixture")
			await fs.writeFile(path.join(inside, "notes.txt"), "workspace fixture")
			await fs.symlink(outside, path.join(inside, "linked"), "junction")

			const requested = params("linked/notes.txt")
			const workspaceOnly = await executeRead(cwd, requested, { alwaysAllowReadOnly: true })
			expect(workspaceOnly.ask.mock.calls[0][5].fileTargets).toEqual([
				{ absolutePath: path.join(cwd, "linked", "notes.txt"), isOutsideWorkspace: false },
			])
			expect(workspaceOnly.pushToolResult).toHaveBeenCalledWith(
				expect.stringContaining("outside the approved workspace"),
			)

			const aliasOnly = await executeRead(cwd, requested, { allowedReadFiles: ["linked/**"] })
			expect(aliasOnly.pushToolResult).toHaveBeenCalledWith(
				expect.stringContaining("outside the approved workspace"),
			)

			const destinationAllowed = await executeRead(cwd, params(externalFile), {
				allowedReadFiles: [externalFile],
			})
			expect(destinationAllowed.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("outside fixture"))

			const insideAllowed = await executeRead(cwd, params("notes.txt"), { alwaysAllowReadOnly: true })
			expect(insideAllowed.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("workspace fixture"))
		})
	})

	it("reads the approved name after a same-scope replacement", async () => {
		await withWorkspace(async ({ cwd, inside }) => {
			const original = path.join(inside, "notes.txt")
			const replacement = path.join(inside, "replacement.txt")
			await fs.writeFile(original, "original fixture")
			await fs.writeFile(replacement, "replacement fixture")

			const { pushToolResult } = await executeRead(
				cwd,
				params("notes.txt"),
				{ alwaysAllowReadOnly: true },
				async () => {
					await fs.rename(replacement, original)
				},
			)
			expect(pushToolResult).toHaveBeenCalledWith(expect.stringContaining("replacement fixture"))
		})
	})

	it("does not inspect a missing target when approval is denied", async () => {
		await withWorkspace(async ({ cwd }) => {
			const result = await executeRead(cwd, params("missing.txt"), {})
			expect(result.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Denied by user"))
			expect(result.pushToolResult).not.toHaveBeenCalledWith(expect.stringContaining("ENOENT"))
		})
	})

	it("rejects a link introduced during approval", async () => {
		await withWorkspace(async ({ cwd, inside, outside }) => {
			await fs.writeFile(path.join(outside, "notes.txt"), "outside fixture")
			const result = await executeRead(
				cwd,
				params("new-link/notes.txt"),
				{ alwaysAllowReadOnly: true },
				async () => {
					await fs.symlink(outside, path.join(inside, "new-link"), "junction")
				},
			)
			expect(result.pushToolResult).toHaveBeenCalledWith(
				expect.stringContaining("outside the approved workspace"),
			)
			expect(result.pushToolResult).not.toHaveBeenCalledWith(expect.stringContaining("outside fixture"))
		})
	})

	it("rejects a direct outside link approved by a path pattern", async () => {
		await withWorkspace(async ({ cwd, outside }) => {
			const target = path.join(outside, "secret.txt")
			const link = path.join(outside, "allowed.txt")
			await fs.writeFile(target, "outside secret")
			await fs.symlink(target, link)
			const result = await executeRead(cwd, params(link), { allowedReadFiles: [link] })
			expect(result.pushToolResult).toHaveBeenCalledWith(
				expect.stringContaining(`Request ${target} for a new read`),
			)
			expect(result.pushToolResult).not.toHaveBeenCalledWith(expect.stringContaining("outside secret"))
		})
	})

	it("allows a link that resolves within the approved root", async () => {
		await withWorkspace(async ({ cwd, inside }) => {
			const source = path.join(inside, "notes.txt")
			await fs.writeFile(source, "inside fixture")
			await fs.symlink(source, path.join(inside, "alias.txt"))
			const result = await executeRead(cwd, params("alias.txt"), { alwaysAllowReadOnly: true })
			expect(result.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("inside fixture"))
		})
	})

	it("checks a linked workspace root through its physical spelling", async () => {
		await withWorkspace(async ({ cwd, inside, outside }) => {
			const secret = path.join(outside, "secret.txt")
			await fs.writeFile(secret, "outside secret")
			await fs.symlink(outside, path.join(inside, "docs"), "junction")
			const requested = path.join(inside, "docs", "secret.txt")
			const result = await executeRead(cwd, params(requested), { allowedReadFiles: [requested] })
			expect(result.pushToolResult).toHaveBeenCalledWith(
				expect.stringContaining("outside the approved workspace"),
			)
			expect(result.pushToolResult).not.toHaveBeenCalledWith(expect.stringContaining("outside secret"))
		})
	})

	it("waits for ignore rules before reading", async () => {
		await withWorkspace(async ({ cwd, inside }) => {
			await fs.writeFile(path.join(inside, "secret.txt"), "private content")
			let loaded = false
			const ignore = {
				validateAccess: vi.fn(() => !loaded),
				waitForInitialLoad: vi.fn(async () => {
					loaded = true
				}),
			}
			const result = await executeRead(
				cwd,
				params("secret.txt"),
				{ alwaysAllowReadOnly: true },
				undefined,
				ignore,
			)
			expect(result.ask).toHaveBeenCalledOnce()
			expect(ignore.waitForInitialLoad).toHaveBeenCalledOnce()
			expect(result.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("blocked"))
			expect(result.pushToolResult).not.toHaveBeenCalledWith(expect.stringContaining("private content"))
		})
	})

	it("checks ignore rules on the resolved name of an inside link", async () => {
		await withWorkspace(async ({ cwd, inside }) => {
			const target = path.join(inside, "private.txt")
			await fs.writeFile(target, "private content")
			await fs.symlink(target, path.join(inside, "alias.txt"))
			const ignore = {
				validateAccess: vi.fn((file: string) => file !== target),
				waitForInitialLoad: vi.fn(async () => {}),
			}
			const result = await executeRead(cwd, params("alias.txt"), { alwaysAllowReadOnly: true }, undefined, ignore)
			expect(ignore.validateAccess).toHaveBeenCalledWith(target)
			expect(result.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("blocked"))
			expect(result.pushToolResult).not.toHaveBeenCalledWith(expect.stringContaining("private content"))
		})
	})
})
