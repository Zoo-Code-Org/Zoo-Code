import path from "path"
import * as vscode from "vscode"
import { realpath } from "fs/promises"

import { isCanonicalPathOutsideWorkspace } from "../pathUtils"

vi.mock("fs/promises", () => ({ realpath: vi.fn() }))

const mockedRealpath = vi.mocked(realpath)
const originalFolders = vscode.workspace.workspaceFolders

describe("canonical workspace path", () => {
	afterEach(() => {
		Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: originalFolders })
		vi.clearAllMocks()
	})

	it("uses the actual case of resolved root and target names", async () => {
		const parent = path.resolve("workspace-parent")
		const root = path.join(parent, "Project")
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: { scheme: "file", fsPath: root } }],
		})
		mockedRealpath.mockResolvedValue(root)

		expect(await isCanonicalPathOutsideWorkspace(path.join(root, "notes.txt"))).toBe(false)
		expect(await isCanonicalPathOutsideWorkspace(path.join(parent, "project", "notes.txt"))).toBe(true)
	})
})
