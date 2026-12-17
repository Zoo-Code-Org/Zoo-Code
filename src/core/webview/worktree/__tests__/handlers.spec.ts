import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { makeTextDocument, makeTextEditor } from "../../../../test-utils/vscode"
import i18next from "../../../../i18n/setup"
import translations from "../../../../i18n/locales/en/worktrees.json"
import { handleCreateWorktreeInclude } from "../handlers"

vi.mock("@roo-code/core", () => ({ worktreeService: {}, worktreeIncludeService: {} }))
vi.mock("vscode", () => ({
	workspace: { openTextDocument: vi.fn() },
	window: { showTextDocument: vi.fn(), showInformationMessage: vi.fn(), showErrorMessage: vi.fn() },
}))

describe("handleCreateWorktreeInclude", () => {
	let cwd: string
	const log = vi.fn()
	beforeEach(async () => {
		vi.resetAllMocks()
		i18next.addResourceBundle("en", "worktrees", translations)
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-draft-handler-"))
	})
	afterEach(async () => {
		await fs.rm(cwd, { recursive: true, force: true })
	})

	it("waits for the editor, shows the save path, and leaves the workspace empty", async () => {
		const document = makeTextDocument({ isUntitled: true, getText: () => "node_modules\n.env" })
		const editor = makeTextEditor({ document })
		vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(document)
		let displayed!: (value: vscode.TextEditor) => void
		vi.mocked(vscode.window.showTextDocument).mockReturnValue(
			new Promise<vscode.TextEditor>((resolve) => {
				displayed = resolve
			}),
		)
		const pending = handleCreateWorktreeInclude({ cwd, log }, "node_modules\n.env")
		await vi.waitFor(() => expect(vscode.window.showTextDocument).toHaveBeenCalled())
		expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
		displayed(editor)
		const result = await pending
		expect(result.success).toBe(true)
		expect(result.message).toContain(path.join(cwd, ".worktreeinclude"))
		expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(result.message)
		expect(await fs.readdir(cwd)).toEqual([])
		expect(document.save).not.toHaveBeenCalled()
	})

	it.each(["open", "display"] as const)("reports %s failures and never writes a file", async (step) => {
		const document = makeTextDocument({ isUntitled: true })
		vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(document)
		if (step === "open") vi.mocked(vscode.workspace.openTextDocument).mockRejectedValue(new Error("cannot open"))
		else vi.mocked(vscode.window.showTextDocument).mockRejectedValue(new Error("cannot display"))
		const result = await handleCreateWorktreeInclude({ cwd, log }, "patterns")
		expect(result.success).toBe(false)
		expect(result.message).toContain(`cannot ${step}`)
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(result.message)
		expect(log).toHaveBeenCalledWith(result.message)
		expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
		expect(await fs.readdir(cwd)).toEqual([])
	})
})
