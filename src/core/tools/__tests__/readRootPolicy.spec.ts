import path from "path"
import * as vscode from "vscode"

import { isOutsideLocalWorkspace } from "../readRootPolicy"

const originalFolders = vscode.workspace.workspaceFolders

describe("read root names", () => {
	afterEach(() => {
		Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: originalFolders })
	})

	it("keeps a case-variant sibling outside the approved workspace", () => {
		const root = path.resolve("case-parent", "Project")
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: { scheme: "file", fsPath: root } }],
		})

		expect(isOutsideLocalWorkspace(path.join(root, "notes"))).toBe(false)
		expect(isOutsideLocalWorkspace(root)).toBe(false)
		expect(isOutsideLocalWorkspace(`${root}-secrets`)).toBe(true)
		expect(isOutsideLocalWorkspace(path.join(path.dirname(root), "project", "notes"))).toBe(true)
	})
})
