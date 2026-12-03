// npx vitest run core/auto-approval/__tests__/workspaceContainment.spec.ts

import * as fs from "fs/promises"
import os from "os"
import path from "path"

import { getReadablePath } from "../../../utils/path"
import { isPathOutsideWorkspace } from "../../../utils/pathUtils"
import { checkAutoApproval } from ".."
import { baseState, setWorkspaceFolders, type State } from "./fixtures"

/**
 * A workspace with three directory links in its root: one to a folder outside
 * the workspace, one to a folder inside it, and a dangling one.
 */
async function makeWorkspace() {
	const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zoo-workspace-containment-")))
	const workspace = path.join(temp, "workspace")
	const outside = path.join(temp, "outside")
	await fs.mkdir(path.join(workspace, "src"), { recursive: true })
	await fs.mkdir(path.join(outside, "config"), { recursive: true })
	// A directory junction also works on Windows without symlink privileges.
	await fs.symlink(outside, path.join(workspace, "linked-outside"), "junction")
	await fs.symlink(path.join(workspace, "src"), path.join(workspace, "linked-inside"), "junction")
	await fs.symlink(path.join(temp, "missing"), path.join(workspace, "dangling"), "junction")
	setWorkspaceFolders(workspace)
	return { temp, workspace, outside }
}

type Tree = Awaited<ReturnType<typeof makeWorkspace>>

/** Run `test` against a fresh workspace, then remove it and the folder list. */
async function withWorkspace(test: (tree: Tree) => Promise<void>) {
	const tree = await makeWorkspace()
	try {
		await test(tree)
	} finally {
		setWorkspaceFolders()
		await fs.rm(tree.temp, { recursive: true, force: true })
	}
}

/** The ask a write tool sends for `relPath`: the display path and the lexical flag. */
const askToWrite = async (workspace: string, relPath: string, tool: string, state: Partial<State>) => {
	const absolutePath = path.resolve(workspace, relPath)
	return checkAutoApproval({
		state: { ...baseState, alwaysAllowWrite: true, ...state },
		cwd: workspace,
		ask: "tool",
		text: JSON.stringify({
			tool,
			path: getReadablePath(workspace, relPath),
			isOutsideWorkspace: isPathOutsideWorkspace(absolutePath),
			isProtected: false,
		}),
	})
}

describe("workspace containment for write auto-approval", () => {
	it.each(["newFileCreated", "editedExistingFile", "appliedDiff", "generateImage"])(
		"asks before a %s to a new file through a link that leaves the workspace",
		async (tool) =>
			withWorkspace(async ({ workspace }) => {
				// The lexical check classifies the path as inside the workspace,
				// so `alwaysAllowWrite` alone approved the write before the fix.
				expect(isPathOutsideWorkspace(path.resolve(workspace, "linked-outside/config/new.json"))).toBe(false)
				expect(await askToWrite(workspace, "linked-outside/config/new.json", tool, {})).toEqual({
					decision: "ask",
				})
			}),
	)

	it("asks before a write to an existing file through a link that leaves the workspace", async () =>
		withWorkspace(async ({ workspace, outside }) => {
			await fs.writeFile(path.join(outside, "config", "existing.json"), "{}")
			expect(await askToWrite(workspace, "linked-outside/config/existing.json", "newFileCreated", {})).toEqual({
				decision: "ask",
			})
		}))

	it("asks before a write through a dangling link in the workspace", async () =>
		withWorkspace(async ({ workspace }) => {
			// Nothing resolves the target, so containment fails closed.
			expect(await askToWrite(workspace, "dangling/new.json", "newFileCreated", {})).toEqual({
				decision: "ask",
			})
		}))

	it("still approves a write inside the workspace", async () =>
		withWorkspace(async ({ workspace }) => {
			expect(await askToWrite(workspace, "src/new.json", "newFileCreated", {})).toEqual({
				decision: "approve",
			})
		}))

	it("still approves a write through a link that stays inside the workspace", async () =>
		withWorkspace(async ({ workspace }) => {
			expect(await askToWrite(workspace, "linked-inside/new.json", "newFileCreated", {})).toEqual({
				decision: "approve",
			})
		}))

	it("approves the write through the link when alwaysAllowWriteOutsideWorkspace is on", async () =>
		withWorkspace(async ({ workspace }) => {
			expect(
				await askToWrite(workspace, "linked-outside/config/new.json", "newFileCreated", {
					alwaysAllowWriteOutsideWorkspace: true,
				}),
			).toEqual({ decision: "approve" })
		}))

	it("approves the write through the link when an allowedWriteFiles pattern names it", async () =>
		withWorkspace(async ({ workspace }) => {
			// A pattern names its location, so it also stands in for the outside-workspace toggle.
			expect(
				await askToWrite(workspace, "linked-outside/config/new.json", "newFileCreated", {
					allowedWriteFiles: ["linked-outside/**"],
				}),
			).toEqual({ decision: "approve" })
		}))

	it("keeps asking for a write that the lexical check already reports outside", async () =>
		withWorkspace(async ({ workspace }) => {
			expect(await askToWrite(workspace, "../outside/config/new.json", "newFileCreated", {})).toEqual({
				decision: "ask",
			})
		}))
})
