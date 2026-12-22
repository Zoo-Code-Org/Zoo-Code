import path from "path"
import fs from "fs"
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "fs/promises"
import os from "os"
import * as vscode from "vscode"

import {
	canUseExternalFileGrant,
	isPathInsideExactWorkspace,
	isPathOutsideWorkspace,
	resolveWorkspaceTarget,
} from "../pathUtils"

vi.mock("vscode", () => ({ workspace: { workspaceFolders: [] } }))

describe("isPathOutsideWorkspace with multiple roots", () => {
	const parent = path.join(os.tmpdir(), "zoo-multi-root")
	const first = path.join(parent, "first")
	const second = path.join(parent, "second")

	beforeEach(() => {
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: { fsPath: first } }, { uri: { fsPath: second } }],
		})
	})

	it("accepts a file in either root and rejects a similarly named sibling", () => {
		expect(isPathOutsideWorkspace(path.join(first, "src", "one.ts"))).toBe(false)
		expect(isPathOutsideWorkspace(path.join(second, "src", "two.ts"))).toBe(false)
		expect(isPathOutsideWorkspace(second)).toBe(false)
		expect(isPathOutsideWorkspace(parent)).toBe(true)
		expect(isPathOutsideWorkspace(path.join(parent, "second-copy", "two.ts"))).toBe(true)
	})

	it.runIf(process.platform === "win32")("accepts either casing of a Windows drive letter", () => {
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: { fsPath: String.raw`c:\primary` } }, { uri: { fsPath: String.raw`c:\secondary` } }],
		})
		expect(isPathOutsideWorkspace(String.raw`C:\secondary\file.ts`)).toBe(false)
		expect(isPathOutsideWorkspace(String.raw`C:\SECONDARY\file.ts`)).toBe(true)
		expect(isPathOutsideWorkspace(String.raw`D:\secondary\file.ts`)).toBe(true)
	})

	it("requires the workspace path's casing for approval", () => {
		expect(isPathOutsideWorkspace(path.join(parent, "SECOND", "two.ts"))).toBe(true)
		expect(isPathOutsideWorkspace(path.join(second, "SRC", "two.ts"))).toBe(false)
	})

	it("keeps filesystem roots outside blanket workspace approval while accepting nested open projects", () => {
		const root = path.parse(second).root
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: { fsPath: root } }, { uri: { fsPath: second } }],
		})
		expect(isPathOutsideWorkspace(path.join(root, "child.ts"))).toBe(true)
		expect(isPathOutsideWorkspace(path.join(second, "child.ts"))).toBe(false)
	})
})

describe("workspace paths on disk", () => {
	let temp: string
	let parent: string
	let nested: string
	let third: string
	let outside: string

	beforeEach(async () => {
		temp = await mkdtemp(path.join(os.tmpdir(), "zoo-workspace-targets-"))
		parent = path.join(temp, "parent")
		nested = path.join(parent, "projectA")
		third = path.join(temp, "third")
		outside = path.join(temp, "external")
		await Promise.all([mkdir(nested, { recursive: true }), mkdir(third), mkdir(outside)])
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			configurable: true,
			value: [parent, nested, third].map((fsPath) => ({ uri: { fsPath } })),
		})
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		await rm(temp, { recursive: true, force: true })
	})

	it("resolves existing links and missing descendants, and rejects external targets for approval", async () => {
		const externalLink = path.join(nested, "external-link")
		const internalLink = path.join(parent, "third-link")
		const linkType = process.platform === "win32" ? "junction" : "dir"
		await Promise.all([symlink(outside, externalLink, linkType), symlink(third, internalLink, linkType)])
		await writeFile(path.join(outside, "existing.txt"), "existing")

		const externalReal = await realpath(outside)
		expect(resolveWorkspaceTarget(path.join(externalLink, "existing.txt"))).toBe(
			path.join(externalReal, "existing.txt"),
		)
		expect(resolveWorkspaceTarget(path.join(externalLink, "missing", "new.txt"))).toBe(
			path.join(externalReal, "missing", "new.txt"),
		)
		expect(isPathOutsideWorkspace(path.join(externalLink, "existing.txt"))).toBe(true)
		expect(isPathOutsideWorkspace(path.join(externalLink, "missing", "new.txt"))).toBe(true)
		expect(isPathOutsideWorkspace(path.join(internalLink, "new.txt"))).toBe(false)
		expect(isPathOutsideWorkspace(path.join(nested, "new.txt"))).toBe(false)
		expect(isPathOutsideWorkspace(path.join(third, "new.txt"))).toBe(false)
	})

	it.runIf(process.platform === "win32")(
		"uses the filesystem spelling even through a differently cased junction",
		async () => {
			const destination = path.join(outside, "DestinationFolder")
			const junction = path.join(nested, "junction")
			await mkdir(destination)
			await symlink(path.join(outside, "destinationfolder"), junction, "junction")

			const canonicalDirectory = await realpath(destination)
			expect(resolveWorkspaceTarget(path.join(junction, "new.txt"))).toBe(
				path.join(canonicalDirectory, "new.txt"),
			)
		},
	)

	it.runIf(process.platform === "win32")(
		"uses actual directory casing while keeping distinct siblings outside",
		async () => {
			expect(isPathOutsideWorkspace(path.join(parent, "PROJECTA", "new.txt"))).toBe(false)
			const native = fs.realpathSync.native
			const otherFile = path.join(temp, "THIRD", "existing.txt")
			const realpath = vi
				.spyOn(fs.realpathSync, "native")
				.mockImplementation((filePath, options) =>
					String(filePath).toLowerCase() === otherFile.toLowerCase() ? otherFile : native(filePath, options),
				)
			expect(isPathOutsideWorkspace(otherFile)).toBe(true)
			expect(realpath.mock.calls.some(([file]) => String(file).toLowerCase() === third.toLowerCase())).toBe(true)
		},
	)

	it.runIf(process.platform === "win32")(
		"checks the resolved parent of a removed entry as well as its target",
		async () => {
			const canonical = fs.realpathSync.native(third)
			// Use the same parent spelling for the workspace and requested entry.
			// The temporary directory can itself have a Windows alias.
			Object.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				value: [{ uri: { fsPath: canonical } }],
			})
			const sibling = path.join(path.dirname(canonical), "THIRD")
			const entry = path.join(sibling, "link.txt")
			const target = path.join(canonical, "target.txt")
			const normal = path.join(canonical, "normal.txt")
			await writeFile(target, "target")
			const native = fs.realpathSync.native
			// Model the native spellings of distinct case-sensitive directories.
			vi.spyOn(fs.realpathSync, "native").mockImplementation((filePath, options) => {
				const normalizeDrive = (value: string) => value.replace(/^[A-Z]:/, (drive) => drive.toLowerCase())
				if (
					[entry, path.join(sibling, "redirect", "link.txt")].some(
						(file) => normalizeDrive(String(filePath)) === normalizeDrive(file),
					)
				)
					return target
				if (normalizeDrive(String(filePath)) === normalizeDrive(sibling)) return sibling
				if (normalizeDrive(String(filePath)) === normalizeDrive(path.join(sibling, "redirect")))
					return canonical
				return native(filePath, options)
			})
			const lookup = fs.lstatSync
			vi.spyOn(fs, "lstatSync").mockImplementation((filePath, options) => {
				const stat = lookup(filePath, options)
				if (String(filePath).endsWith("\\THIRD") && typeof stat?.ino === "bigint") {
					return { ...stat, ino: stat.ino + 1n }
				}
				return stat
			})
			expect(isPathOutsideWorkspace(path.join(sibling, "redirect", "link.txt"))).toBe(true)
			expect(isPathOutsideWorkspace(entry)).toBe(true)
			expect(isPathOutsideWorkspace(entry, "remove-entry")).toBe(true)
			expect(isPathOutsideWorkspace(normal, "remove-entry")).toBe(false)
		},
	)

	it.runIf(process.platform === "win32")("allows different casing for a directly named volume file", async () => {
		const canonical = await realpath(temp)
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: { fsPath: path.parse(canonical).root } }],
		})
		const exact = path.join(canonical, "external", "notes.md")
		await writeFile(exact, "notes")

		expect(canUseExternalFileGrant(path.join(canonical, "EXTERNAL", "NOTES.md"))).toBe(true)
		expect(canUseExternalFileGrant(path.join(canonical, "EXTERNAL", "not-yet-created", "new.md"))).toBe(true)

		vi.spyOn(fs, "lstatSync").mockImplementationOnce(() => {
			throw Object.assign(new Error("denied"), { code: "EACCES" })
		})
		expect(canUseExternalFileGrant(path.join(canonical, "EXTERNAL", "NOTES.md"))).toBe(false)
	})

	it.runIf(process.platform === "win32")(
		"refuses a volume junction when native resolution differs only by case",
		async () => {
			const canonical = await realpath(temp)
			Object.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				value: [{ uri: { fsPath: path.parse(canonical).root } }],
			})
			const junction = path.join(canonical, "LINK")
			await symlink(outside, junction, "junction")
			await writeFile(path.join(outside, "notes.md"), "notes")

			const requested = path.join(junction, "notes.md")
			const nativeRealpath = fs.realpathSync.native
			// Simulate native resolution to a case-sensitive sibling. The named
			// junction is real, so the no-follow check uses the native filesystem.
			vi.spyOn(fs.realpathSync, "native").mockImplementation((filePath, options) =>
				String(filePath).toLowerCase() === requested.toLowerCase()
					? path.join(canonical, "link", "notes.md")
					: nativeRealpath(filePath, options),
			)

			expect(canUseExternalFileGrant(requested)).toBe(false)
		},
	)

	it.runIf(process.platform === "win32")("keeps move admission on the original workspace spelling", async () => {
		const exact = path.join(nested, "notes.md")
		const alternate = path.join(parent, "PROJECTA", "notes.md")

		expect(isPathOutsideWorkspace(alternate)).toBe(false)
		expect(isPathInsideExactWorkspace(exact)).toBe(true)

		// In a workspace with just the nested root open, the parent root must
		// not mask the difference in spelling at the nested root boundary.
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: { fsPath: nested } }],
		})
		expect(isPathOutsideWorkspace(alternate)).toBe(false)
		expect(isPathInsideExactWorkspace(alternate)).toBe(false)
		expect(isPathInsideExactWorkspace(exact)).toBe(true)
	})

	it("fails closed for a dangling directory link", async () => {
		const link = path.join(third, "missing-link")
		await symlink(path.join(temp, "missing"), link, process.platform === "win32" ? "junction" : "dir")
		const target = path.join(link, "child.txt")
		expect(() => resolveWorkspaceTarget(target)).toThrow("dangling link")
		expect(isPathOutsideWorkspace(target)).toBe(true)
	})

	it("propagates non-ENOENT resolution errors without blocking unrelated roots", () => {
		const realpathSync = fs.realpathSync.native
		const error = Object.assign(new Error("denied"), { code: "EACCES" })
		const nestedTarget = path.join(nested, "blocked.txt")
		vi.spyOn(fs.realpathSync, "native").mockImplementation((filePath, options) => {
			if ([parent, nestedTarget].some((blocked) => blocked.toLowerCase() === String(filePath).toLowerCase())) {
				throw error
			}
			return realpathSync(filePath, options)
		})
		expect(() => resolveWorkspaceTarget(nestedTarget)).toThrow(error)
		expect(isPathOutsideWorkspace(nestedTarget)).toBe(true)
		expect(isPathOutsideWorkspace(path.join(third, "new.txt"))).toBe(false)
	})
})
