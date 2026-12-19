import os from "os"
import path from "path"
import * as fs from "fs/promises"
import * as vscode from "vscode"

import { assertApprovalFileTargetUnchanged, resolveApprovalFileTarget } from "../approvalFileTarget"

vi.mock("vscode", () => ({ workspace: { workspaceFolders: [] } }))

describe("filesystem approval targets", () => {
	let temp: string
	let workspace: string
	let outside: string

	beforeEach(async () => {
		temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "file-approval-")))
		workspace = path.join(temp, "workspace")
		outside = path.join(temp, "outside")
		await fs.mkdir(workspace)
		await fs.mkdir(outside)
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			value: [{ uri: { fsPath: workspace } }],
			configurable: true,
		})
	})

	afterEach(async () => {
		await fs.rm(temp, { recursive: true, force: true })
	})

	it("accepts regular workspace targets", async () => {
		const absolutePath = path.join(workspace, "new.txt")
		await expect(resolveApprovalFileTarget(workspace, "new.txt")).resolves.toEqual({
			absolutePath,
			isOutsideWorkspace: false,
		})
		await expect(assertApprovalFileTargetUnchanged(absolutePath)).resolves.toBeUndefined()
	})

	it("classifies a new file using its physical parent", async () => {
		await fs.symlink(outside, path.join(workspace, "linked"), "junction")
		await expect(resolveApprovalFileTarget(workspace, "linked/new.txt")).resolves.toEqual({
			absolutePath: path.join(outside, "new.txt"),
			isOutsideWorkspace: true,
		})
	})

	it("rejects a canonical path that acquires a symlink after approval", async () => {
		const directory = path.join(workspace, "directory")
		await fs.mkdir(directory)
		const { absolutePath } = await resolveApprovalFileTarget(workspace, "directory/new.txt")
		await fs.rmdir(directory)
		await fs.symlink(outside, directory, "junction")
		await expect(assertApprovalFileTargetUnchanged(absolutePath)).rejects.toThrow("File target changed")
	})

	it.skipIf(process.platform === "win32")("rejects a dangling link", async () => {
		await fs.symlink(path.join(outside, "missing.txt"), path.join(workspace, "linked.txt"))
		await expect(resolveApprovalFileTarget(workspace, "linked.txt")).rejects.toThrow("Cannot resolve")
	})
})
