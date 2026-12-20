// npx vitest run core/auto-approval/__tests__/allowedWriteFiles.spec.ts

import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import * as vscode from "vscode"
import { checkAutoApproval } from ".."
import { RooProtectedController } from "../../protect/RooProtectedController"
import { resolveApprovalFileTarget } from "../../tools/helpers/approvalFileTarget"
import { CWD, baseState, type State } from "./fixtures"

const askToWrite = async ({
	path,
	state,
	tool = "newFileCreated",
	isProtected,
	isOutsideWorkspace,
	cwd = CWD,
	batchDiffs,
}: {
	path?: string
	state: Partial<State>
	tool?: string
	isProtected?: boolean
	isOutsideWorkspace?: boolean
	cwd?: string
	batchDiffs?: { path: string }[]
}) =>
	checkAutoApproval({
		state: { ...baseState, ...state },
		cwd,
		ask: "tool",
		text: JSON.stringify({ tool, path, isOutsideWorkspace, isProtected, batchDiffs }),
		isProtected,
	})

describe("allowedWriteFiles auto-approval", () => {
	it("approves ordinary writes in a secondary root while retaining protected and external confirmations", async () => {
		const temp = await mkdtemp(path.join(tmpdir(), "zoo-workspace-approval-"))
		const cwd = path.join(temp, "main")
		const secondary = path.join(temp, "secondary")
		const outside = path.join(temp, "secondary-other")
		const protectedDirectory = path.join(secondary, ".vscode")
		const original = vscode.workspace.workspaceFolders
		try {
			await Promise.all([mkdir(cwd), mkdir(protectedDirectory, { recursive: true }), mkdir(outside)])
			await symlink(protectedDirectory, path.join(cwd, "config-alias"), "junction")
			await symlink(outside, path.join(cwd, "outside-alias"), "junction")
			await symlink(path.join(protectedDirectory, "missing"), path.join(cwd, "dangling"), "junction")
			Object.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				value: [cwd, secondary].map((fsPath) => ({ uri: { fsPath } })),
			})
			const policy = new RooProtectedController(cwd)
			const decide = (target: string) => {
				const { absolutePath, isOutsideWorkspace } = resolveApprovalFileTarget(cwd, target)
				return askToWrite({
					cwd,
					path: absolutePath,
					isOutsideWorkspace,
					isProtected: policy.isWriteProtected(absolutePath),
					state: { alwaysAllowWrite: true },
				})
			}
			expect(await decide(path.join(secondary, "notes.md"))).toEqual({ decision: "approve" })
			expect(await decide(path.join(protectedDirectory, "settings.json"))).toEqual({ decision: "ask" })
			expect(await decide(path.join(cwd, "config-alias", "settings.json"))).toEqual({ decision: "ask" })
			expect(await decide(path.join(cwd, "dangling", "settings.json"))).toEqual({ decision: "ask" })
			expect(await decide(path.join(cwd, "new-dir", "notes.md"))).toEqual({ decision: "approve" })
			expect(await decide(path.join(outside, "notes.md"))).toEqual({ decision: "ask" })

			const alias = path.join("outside-alias", "notes.md")
			const target = path.join(await realpath(outside), "notes.md")
			const aliasTarget = resolveApprovalFileTarget(cwd, alias)
			const { isOutsideWorkspace } = aliasTarget
			expect(isOutsideWorkspace).toBe(true)
			expect(
				await askToWrite({ cwd, path: alias, isOutsideWorkspace, state: { allowedWriteFiles: ["**/*.md"] } }),
			).toEqual({ decision: "ask" })
			expect(
				await askToWrite({ cwd, path: alias, isOutsideWorkspace, state: { allowedWriteFiles: [target] } }),
			).toEqual({ decision: "ask" })
			expect(
				await askToWrite({ cwd, path: target, isOutsideWorkspace, state: { allowedWriteFiles: [target] } }),
			).toEqual({ decision: "approve" })
			const decideRead = (allowedReadFiles: string[]) =>
				checkAutoApproval({
					cwd,
					ask: "tool",
					text: JSON.stringify({ tool: "readFile", path: alias, isOutsideWorkspace }),
					fileTargets: [aliasTarget],
					state: { ...baseState, allowedReadFiles },
				})
			expect(await decideRead(["**/*.md"])).toEqual({ decision: "ask" })
			expect(await decideRead([target])).toEqual({ decision: "ask" })
		} finally {
			Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: original })
			await rm(temp, { recursive: true, force: true })
		}
	})

	it("requires approval for volume-root files while recognizing an open project on that volume", async () => {
		const temp = await mkdtemp(path.join(tmpdir(), "zoo-volume-approval-"))
		const cwd = path.join(temp, "project")
		const original = vscode.workspace.workspaceFolders
		try {
			await mkdir(cwd)
			Object.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				value: [path.parse(cwd).root, cwd].map((fsPath) => ({ uri: { fsPath } })),
			})
			for (const [file, decision] of [
				[path.join(temp, "outside.txt"), "ask"],
				[path.join(cwd, "project.txt"), "approve"],
			]) {
				const target = resolveApprovalFileTarget(cwd, file)
				const state = { ...baseState, alwaysAllowReadOnly: true, alwaysAllowWrite: true }
				expect(
					await askToWrite({ cwd, path: file, isOutsideWorkspace: target.isOutsideWorkspace, state }),
				).toEqual({ decision })
				expect(
					await checkAutoApproval({
						cwd,
						ask: "tool",
						text: JSON.stringify({ tool: "readFile", path: file }),
						fileTargets: [target],
						state,
					}),
				).toEqual({ decision })
			}
			const explicitlyGranted = path.join(await realpath(temp), "outside.txt")
			expect(
				await askToWrite({
					cwd,
					path: explicitlyGranted,
					isOutsideWorkspace: resolveApprovalFileTarget(cwd, explicitlyGranted).isOutsideWorkspace,
					state: { allowedWriteFiles: [explicitlyGranted] },
				}),
			).toEqual({ decision: "approve" })
		} finally {
			Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: original })
			await rm(temp, { recursive: true, force: true })
		}
	})

	it("requires confirmation for redirected file grants when only a whole volume is open", async () => {
		const temp = await mkdtemp(path.join(tmpdir(), "zoo-volume-link-"))
		const cwd = await realpath(temp)
		const original = vscode.workspace.workspaceFolders
		try {
			const destination = path.join(cwd, "destination")
			await mkdir(destination)
			await symlink(destination, path.join(cwd, "linked"), "junction")
			await symlink(path.join(cwd, "missing"), path.join(cwd, "dangling"), "junction")
			Object.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				value: [{ uri: { fsPath: path.parse(cwd).root } }],
			})

			const decide = (tool: "readFile" | "newFileCreated", file: string, grant: string) => {
				const target = resolveApprovalFileTarget(cwd, file)
				expect(target.isOutsideWorkspace).toBe(true)
				return checkAutoApproval({
					cwd,
					ask: "tool",
					text: JSON.stringify({ tool, path: file, isOutsideWorkspace: true }),
					fileTargets: tool === "readFile" ? [target] : undefined,
					state: {
						...baseState,
						...(tool === "readFile" ? { allowedReadFiles: [grant] } : { allowedWriteFiles: [grant] }),
					},
				})
			}
			const direct = path.join("destination", "notes.md")
			const linked = path.join("linked", "notes.md")
			const dangling = path.join("dangling", "notes.md")
			const absoluteGrant = path.join(cwd, direct)

			for (const tool of ["readFile", "newFileCreated"] as const) {
				expect(await decide(tool, linked, linked)).toEqual({ decision: "ask" })
				expect(await decide(tool, linked, absoluteGrant)).toEqual({ decision: "ask" })
				expect(await decide(tool, dangling, dangling)).toEqual({ decision: "ask" })
				expect(await decide(tool, direct, direct)).toEqual({ decision: "approve" })
				expect(await decide(tool, absoluteGrant, absoluteGrant)).toEqual({ decision: "approve" })
			}
		} finally {
			Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: original })
			await rm(temp, { recursive: true, force: true })
		}
	})

	it("asks when the file is not listed", async () => {
		expect(await askToWrite({ path: "src/index.ts", state: { allowedWriteFiles: ["notes.md"] } })).toEqual({
			decision: "ask",
		})
	})

	it("approves a listed file even though alwaysAllowWrite is off", async () => {
		expect(await askToWrite({ path: "notes.md", state: { allowedWriteFiles: ["notes.md"] } })).toEqual({
			decision: "approve",
		})
	})

	it("approves each write tool action for a listed file", async () => {
		for (const tool of ["editedExistingFile", "appliedDiff", "newFileCreated", "generateImage"]) {
			expect(await askToWrite({ path: "notes.md", state: { allowedWriteFiles: ["notes.md"] }, tool })).toEqual({
				decision: "approve",
			})
		}
	})

	it("approves a listed file outside the workspace without the outside-workspace toggle", async () => {
		expect(
			await askToWrite({
				path: "/tmp/notes.md",
				isOutsideWorkspace: true,
				state: { allowedWriteFiles: ["/tmp/notes.md"] },
			}),
		).toEqual({ decision: "approve" })
	})

	it("still asks for a protected file, even when listed", async () => {
		expect(
			await askToWrite({
				path: "AGENTS.md",
				isProtected: true,
				state: { allowedWriteFiles: ["*.md"] },
			}),
		).toEqual({ decision: "ask" })
	})

	it("approves a listed protected file once protected writes are allowed", async () => {
		expect(
			await askToWrite({
				path: "AGENTS.md",
				isProtected: true,
				state: { allowedWriteFiles: ["*.md"], alwaysAllowWriteProtected: true },
			}),
		).toEqual({ decision: "approve" })
	})

	// Write permission implies read permission.
	it("grants read permission for a listed file", async () => {
		expect(
			await checkAutoApproval({
				state: { ...baseState, allowedWriteFiles: ["notes.md"] },
				cwd: CWD,
				ask: "tool",
				text: JSON.stringify({ tool: "readFile", path: "notes.md" }),
			}),
		).toEqual({ decision: "approve" })
	})

	it("does not grant read permission for an unlisted file", async () => {
		expect(
			await checkAutoApproval({
				state: { ...baseState, allowedWriteFiles: ["notes.md"] },
				cwd: CWD,
				ask: "tool",
				text: JSON.stringify({ tool: "readFile", path: "src/index.ts" }),
			}),
		).toEqual({ decision: "ask" })
	})

	it("asks when auto-approval is disabled entirely", async () => {
		expect(
			await askToWrite({
				path: "notes.md",
				state: { allowedWriteFiles: ["notes.md"], autoApprovalEnabled: false },
			}),
		).toEqual({ decision: "ask" })
	})

	it("leaves the alwaysAllowWrite behaviour unchanged when nothing is listed", async () => {
		expect(await askToWrite({ path: "src/index.ts", state: { alwaysAllowWrite: true } })).toEqual({
			decision: "approve",
		})

		expect(
			await askToWrite({
				path: "/tmp/notes.md",
				isOutsideWorkspace: true,
				state: { alwaysAllowWrite: true },
			}),
		).toEqual({ decision: "ask" })
	})

	// A workspace-relative pattern and a workspace-relative path are only about the
	// same file if both are resolved against the root the task actually runs in. A
	// resumed or child task can run in a different one than the window shows, so the
	// caller passes the task's own `cwd` rather than the provider's.
	it("resolves the patterns against the cwd it is given", async () => {
		const state = { allowedWriteFiles: ["/path/to/repo/notes.md"] }

		expect(await askToWrite({ path: "notes.md", cwd: "/path/to/repo", state })).toEqual({
			decision: "approve",
		})

		// The same relative path, in another workspace, is another file.
		expect(await askToWrite({ path: "notes.md", cwd: "/path/to/other-repo", state })).toEqual({
			decision: "ask",
		})
	})

	describe("a write naming several files", () => {
		// One approval covers the whole action, so a pattern has to cover all of it.
		it("approves only when every file in the batch is listed", async () => {
			expect(
				await askToWrite({
					state: { allowedWriteFiles: ["docs/**"] },
					tool: "appliedDiff",
					batchDiffs: [{ path: "docs/a.md" }, { path: "docs/b.md" }],
				}),
			).toEqual({ decision: "approve" })

			expect(
				await askToWrite({
					state: { allowedWriteFiles: ["docs/**"] },
					tool: "appliedDiff",
					batchDiffs: [{ path: "docs/a.md" }, { path: "src/index.ts" }],
				}),
			).toEqual({ decision: "ask" })
		})

		it("does not let a listed batch carry an unlisted path", async () => {
			expect(
				await askToWrite({
					path: "src/index.ts",
					state: { allowedWriteFiles: ["docs/**"] },
					tool: "appliedDiff",
					batchDiffs: [{ path: "docs/a.md" }],
				}),
			).toEqual({ decision: "ask" })
		})

		it("asks when the action names no file at all", async () => {
			expect(
				await askToWrite({ state: { allowedWriteFiles: ["docs/**", "*", "**"] }, tool: "appliedDiff" }),
			).toEqual({ decision: "ask" })
		})
	})
})
