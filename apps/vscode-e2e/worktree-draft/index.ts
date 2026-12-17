import * as assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import * as vscode from "vscode"
import { openWorktreeIncludeDraft } from "../../../src/core/webview/worktree/includeDraft"

async function runScenario(): Promise<void> {
	const root = process.env.ZOO_DRAFT_WORKSPACE!
	const include = path.join(root, ".worktreeinclude")
	const target = path.join(root, "target")
	const content = "# copied patterns\nnode_modules\n.env\n"
	const completed: string[] = []
	for (const kind of ["absent", "file", "directory", "link", "dangling"] as const) {
		await fs.rm(include, { recursive: true, force: true })
		await fs.rm(target, { force: true })
		if (kind === "file") await fs.writeFile(include, "old")
		if (kind === "directory") await fs.mkdir(include)
		if (kind === "link") await fs.writeFile(target, "private")
		if (kind === "link" || kind === "dangling") {
			try {
				await fs.symlink(target, include, "file")
			} catch (error) {
				if (
					process.platform === "win32" &&
					error instanceof Error &&
					"code" in error &&
					error.code === "EPERM"
				) {
					completed.push(`UNSUPPORTED: ${kind}: file symlink privilege unavailable`)
					continue
				}
				throw error
			}
		}
		await openWorktreeIncludeDraft(content)
		const document = vscode.window.activeTextEditor?.document
		assert.ok(document)
		assert.equal(document.isUntitled, true)
		assert.equal(document.uri.scheme, "untitled")
		assert.equal(document.getText(), content)
		assert.notEqual(path.normalize(document.uri.fsPath), path.normalize(include))
		// Discard the real untitled editor. No implicit or default save is allowed.
		await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor")
		if (kind === "absent") await assert.rejects(fs.lstat(include), { code: "ENOENT" })
		if (kind === "file") assert.equal(await fs.readFile(include, "utf8"), "old")
		if (kind === "directory") assert.equal((await fs.lstat(include)).isDirectory(), true)
		if (kind === "link" || kind === "dangling") assert.equal(await fs.readlink(include), target)
		if (kind === "link") assert.equal(await fs.readFile(target, "utf8"), "private")
		if (kind === "dangling") await assert.rejects(fs.lstat(target), { code: "ENOENT" })
		completed.push(`PASS: untitled draft/discard preserves ${kind}`)
	}
	// Exercise the real Save As dialog through the companion Electron driver.
	await fs.rm(include, { recursive: true, force: true })
	await fs.rm(target, { force: true })
	await vscode.workspace
		.getConfiguration("files")
		.update("simpleDialog.enable", true, vscode.ConfigurationTarget.Global)
	const ready = process.env.ZOO_DRAFT_READY!
	const signal = async (stage: string, destination?: string) => {
		await fs.writeFile(ready, JSON.stringify({ stage, destination, completed }))
	}
	await openWorktreeIncludeDraft(content)
	const draft = vscode.window.activeTextEditor!.document
	await signal("cancel")
	assert.equal(await vscode.workspace.saveAs(draft.uri), undefined)
	assert.equal(draft.isUntitled, true)
	assert.equal(draft.getText(), content)
	await assert.rejects(fs.lstat(include), { code: "ENOENT" })
	completed.push("PASS: cancelling Save As preserves the untitled draft and workspace")
	await signal("save", include)
	const saved = await vscode.workspace.saveAs(draft.uri)
	assert.equal(saved?.fsPath, include)
	assert.equal(await fs.readFile(include, "utf8"), content)
	completed.push("PASS: explicit Save As writes the chosen include path")
	await vscode.commands.executeCommand("workbench.action.closeActiveEditor")

	for (const kind of ["live", "dangling"] as const) {
		await fs.rm(include, { force: true })
		await fs.rm(target, { force: true })
		if (kind === "live") await fs.writeFile(target, "private")
		await fs.symlink(target, include, "file")
		await openWorktreeIncludeDraft(content)
		const linkedDraft = vscode.window.activeTextEditor!.document
		assert.equal(linkedDraft.isUntitled, true)
		assert.equal(await fs.readlink(include), target)
		if (kind === "live") assert.equal(await fs.readFile(target, "utf8"), "private")
		else await assert.rejects(fs.lstat(target), { code: "ENOENT" })
		await signal(`save-${kind}-link`, include)
		if (kind === "live") {
			const savedLink = await vscode.workspace.saveAs(linkedDraft.uri)
			assert.equal(savedLink?.fsPath, include)
			assert.equal(await fs.readlink(include), target)
			assert.equal(await fs.readFile(target, "utf8"), content)
			completed.push("PASS: confirmed Save As through a live link writes its target and preserves the link")
			await vscode.commands.executeCommand("workbench.action.closeActiveEditor")
		} else {
			await assert.rejects(
				Promise.resolve(vscode.workspace.saveAs(linkedDraft.uri)),
				/EntryNotFound|Unable to read file/,
			)
			assert.equal(linkedDraft.isUntitled, true)
			assert.equal(linkedDraft.getText(), content)
			assert.equal(await fs.readlink(include), target)
			await assert.rejects(fs.lstat(target), { code: "ENOENT" })
			completed.push("PASS: confirmed Save As through a dangling link fails and preserves the draft and link")
			await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor")
		}
	}

	const protectedDirectory = path.join(root, "read-only")
	await fs.mkdir(protectedDirectory)
	await fs.chmod(protectedDirectory, 0o555)
	try {
		await openWorktreeIncludeDraft(content)
		const unsaved = vscode.window.activeTextEditor!.document
		await signal("save-error", path.join(protectedDirectory, ".worktreeinclude"))
		await assert.rejects(
			Promise.resolve(vscode.workspace.saveAs(unsaved.uri)),
			/NoPermissions|EACCES|permission denied/i,
		)
		assert.equal(unsaved.isUntitled, true)
		assert.equal(unsaved.getText(), content)
		assert.deepEqual(await fs.readdir(protectedDirectory), [])
		completed.push("PASS: failed Save As preserves the draft contents")
		await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor")
	} finally {
		await fs.chmod(protectedDirectory, 0o755)
	}
	await signal("done")
	// Leave completion visible to the driver before the extension test host exits.
	const finished = ready + ".finished"
	const deadline = Date.now() + 30_000
	while (Date.now() < deadline) {
		try {
			await fs.access(finished)
			return
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 50))
		}
	}
	throw new Error("Electron driver did not acknowledge completion")
}

export async function run(): Promise<void> {
	try {
		await runScenario()
	} catch (error) {
		await fs.writeFile(
			process.env.ZOO_DRAFT_READY!,
			JSON.stringify({ stage: "failed", error: error instanceof Error ? error.stack : String(error) }),
		)
		await new Promise((resolve) => setTimeout(resolve, 30_000))
		throw error
	}
}
