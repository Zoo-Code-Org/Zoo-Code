// npx vitest run core/auto-approval/__tests__/workspaceContainment.spec.ts

import * as fs from "fs/promises"
import os from "os"
import path from "path"

import { getReadablePath } from "../../../utils/path"
import { isPathOutsideWorkspace } from "../../../utils/pathUtils"
import { checkAutoApproval } from ".."
import { imageWriteTargets } from "../../tools/helpers/approvalFileTarget"
import { baseState, setWorkspaceFolders, type State } from "./fixtures"

/**
 * A workspace with three directory links in its root: one to a folder outside
 * the workspace, one to a folder inside it, and one dangling.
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

/**
 * The ask a write tool sends for `relPath`: the display path, the lexical
 * flag, and the native target every write tool passes through the approval
 * context. `nativeTarget: false` sends the shape the tools sent before, which
 * names the file by display path alone.
 */
const askToWrite = async (
	workspace: string,
	relPath: string,
	tool: string,
	state: Partial<State>,
	nativeTarget = true,
) => {
	const absolutePath = path.resolve(workspace, relPath)
	const isOutsideWorkspace = isPathOutsideWorkspace(absolutePath)

	return checkAutoApproval({
		state: { ...baseState, alwaysAllowWrite: true, ...state },
		cwd: workspace,
		ask: "tool",
		text: JSON.stringify({
			tool,
			path: getReadablePath(workspace, relPath),
			isOutsideWorkspace,
			isProtected: false,
		}),
		...(nativeTarget ? { fileTargets: [{ absolutePath, isOutsideWorkspace }] } : {}),
	})
}

/** The ask `generate_image` sends for `relPath`, with every file the tool may write. */
const askToGenerate = async (workspace: string, relPath: string, state: Partial<State>, nativeTarget = true) => {
	const [requested, ...suffixed] = imageWriteTargets(workspace, relPath)

	return checkAutoApproval({
		state: { ...baseState, alwaysAllowWrite: true, ...state },
		cwd: workspace,
		ask: "tool",
		text: JSON.stringify({
			tool: "generateImage",
			path: getReadablePath(workspace, relPath),
			isOutsideWorkspace: requested.isOutsideWorkspace,
			isProtected: false,
		}),
		...(nativeTarget ? { fileTargets: [requested, ...suffixed] } : {}),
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

	describe("a payload that names no native target", () => {
		// The write tools sent this shape before round 1 of PR 2816. The gate
		// resolved the display path against the cwd, and a display path is not
		// always the file written, so the containment check cannot vouch for
		// the write. It fails closed: the write counts as leaving the workspace.
		it("asks for a write inside the workspace", async () =>
			withWorkspace(async ({ workspace }) => {
				expect(await askToWrite(workspace, "src/new.json", "newFileCreated", {}, false)).toEqual({
					decision: "ask",
				})
			}))

		it("asks for a write through a link that stays inside the workspace", async () =>
			withWorkspace(async ({ workspace }) => {
				expect(await askToWrite(workspace, "linked-inside/new.json", "newFileCreated", {}, false)).toEqual({
					decision: "ask",
				})
			}))

		it("approves it when alwaysAllowWriteOutsideWorkspace is on", async () =>
			withWorkspace(async ({ workspace }) => {
				expect(
					await askToWrite(
						workspace,
						"src/new.json",
						"newFileCreated",
						{ alwaysAllowWriteOutsideWorkspace: true },
						false,
					),
				).toEqual({ decision: "approve" })
			}))
	})

	describe.skipIf(process.platform === "win32")("a directory whose name holds a backslash", () => {
		// On POSIX a backslash is an ordinary filename character, and
		// `getReadablePath` rewrites it into a separator for the chat. A write to
		// `a\b/file.json` therefore displays as `a/b/file.json`, a different
		// directory. Windows has no such filename: there `a\b` is the directory
		// `b` inside `a`, and the display path names the file written.

		/** A workspace where `a\b` links outside and `c\d` links to the inside `src`. */
		async function withBackslashWorkspace(
			test: (tree: Tree & { backslash: string; inside: string }) => Promise<void>,
		) {
			await withWorkspace(async (tree) => {
				const backslash = "a\\b"
				const inside = "c\\d"
				// `a/b` exists inside the workspace, so the display path resolves to an inside file.
				await fs.mkdir(path.join(tree.workspace, "a", "b"), { recursive: true })
				await fs.symlink(tree.outside, path.join(tree.workspace, backslash), "junction")
				await fs.symlink(path.join(tree.workspace, "src"), path.join(tree.workspace, inside), "junction")
				await test({ ...tree, backslash, inside })
			})
		}

		it("asks before a write through a backslash-named link that leaves the workspace", async () =>
			withBackslashWorkspace(async ({ workspace, backslash }) => {
				const relPath = `${backslash}/file.json`
				// The display path names the inside directory `a/b`, so the lexical
				// check and the realpath of the display path both say inside. Only the
				// native target tells the gate which file the tool writes.
				expect(getReadablePath(workspace, relPath)).toBe("a/b/file.json")
				expect(isPathOutsideWorkspace(path.resolve(workspace, getReadablePath(workspace, relPath)))).toBe(false)
				expect(await askToWrite(workspace, relPath, "appliedDiff", {})).toEqual({ decision: "ask" })
			}))

		it("approves it when alwaysAllowWriteOutsideWorkspace is on", async () =>
			withBackslashWorkspace(async ({ workspace, backslash }) => {
				expect(
					await askToWrite(workspace, `${backslash}/file.json`, "appliedDiff", {
						alwaysAllowWriteOutsideWorkspace: true,
					}),
				).toEqual({ decision: "approve" })
			}))

		it("approves a write through a backslash-named link that stays inside the workspace", async () =>
			withBackslashWorkspace(async ({ workspace, inside }) => {
				expect(await askToWrite(workspace, `${inside}/new.json`, "newFileCreated", {})).toEqual({
					decision: "approve",
				})
			}))

		it("asks for the same write when the payload names the display path alone", async () =>
			withBackslashWorkspace(async ({ workspace, backslash }) => {
				// Resolving `a/b/file.json` against the cwd finds the inside directory
				// while the tool writes `a\b/file.json`. Nothing in the payload can
				// tell the two apart, so the gate fails closed.
				expect(await askToWrite(workspace, `${backslash}/file.json`, "appliedDiff", {}, false)).toEqual({
					decision: "ask",
				})
			}))
	})

	describe("generate_image", () => {
		// The provider picks the format after the approval, and the tool appends
		// `.png` or `.jpg` to a path without an image extension. The approval
		// carries every candidate, so a link at one of them is resolved too.
		it.each(["preview.png", "preview.jpg"])(
			"asks before writing %s when it is a link that leaves the workspace",
			async (linked) =>
				withWorkspace(async ({ workspace, outside }) => {
					// A directory link also works on Windows without symlink privileges;
					// the gate resolves it through to the outside folder as for a file.
					await fs.symlink(outside, path.join(workspace, linked), "junction")
					expect(await askToGenerate(workspace, "preview", {})).toEqual({ decision: "ask" })
				}),
		)

		it("asks before writing preview.png when it is a dangling link", async () =>
			withWorkspace(async ({ workspace, temp }) => {
				await fs.symlink(path.join(temp, "missing.png"), path.join(workspace, "preview.png"), "junction")
				expect(await askToGenerate(workspace, "preview", {})).toEqual({ decision: "ask" })
			}))

		it("approves when every file it may write is inside the workspace", async () =>
			withWorkspace(async ({ workspace }) => {
				expect(await askToGenerate(workspace, "preview", {})).toEqual({ decision: "approve" })
			}))

		it("approves a suffixed path through a link that stays inside the workspace", async () =>
			withWorkspace(async ({ workspace }) => {
				expect(await askToGenerate(workspace, "linked-inside/preview.png", {})).toEqual({ decision: "approve" })
			}))

		it("approves when the suffixed file leaves the workspace and alwaysAllowWriteOutsideWorkspace is on", async () =>
			withWorkspace(async ({ workspace, outside }) => {
				await fs.symlink(outside, path.join(workspace, "preview.png"), "junction")
				expect(await askToGenerate(workspace, "preview", { alwaysAllowWriteOutsideWorkspace: true })).toEqual({
					decision: "approve",
				})
			}))

		it("asks for the same write when the payload names the display path alone", async () =>
			withWorkspace(async ({ workspace }) => {
				expect(await askToGenerate(workspace, "preview", {}, false)).toEqual({ decision: "ask" })
			}))
	})
})
