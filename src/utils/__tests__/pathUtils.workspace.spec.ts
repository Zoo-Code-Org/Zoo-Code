import path from "path"
import os from "os"
import * as vscode from "vscode"

import { isPathOutsideWorkspace } from "../pathUtils"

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

	it("accepts a child of a workspace folder at the filesystem root", () => {
		const root = path.parse(second).root
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: { fsPath: root } }],
		})
		expect(isPathOutsideWorkspace(path.join(root, "child.ts"))).toBe(false)
	})
})
