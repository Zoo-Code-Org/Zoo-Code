import * as fs from "fs/promises"
import os from "os"
import path from "path"

import * as vscode from "vscode"
import type { ClineSayTool } from "@roo-code/types"

import type { ApprovalFileTarget, AutoApprovalContext } from "../../../shared/tools"
import { regexSearchFiles } from "../../../services/ripgrep"
import { listFiles } from "../../../services/glob/list-files"
import { baseState } from "../../auto-approval/__tests__/fixtures"
import { checkAutoApproval } from "../../auto-approval"
import type { Task } from "../../task/Task"
import type { ToolCallbacks } from "../BaseTool"
import { listFilesTool } from "../ListFilesTool"
import { searchFilesTool } from "../SearchFilesTool"

vi.mock("../../../services/glob/list-files", () => ({ listFiles: vi.fn() }))
vi.mock("../../../services/ripgrep", () => ({ regexSearchFiles: vi.fn() }))

const originalFolders = vscode.workspace.workspaceFolders

let temp: string
let cwd: string
let internal: string
let external: string
let task: Task
let callbacks: ToolCallbacks
let approve: (message: string, fileTargets?: readonly ApprovalFileTarget[]) => Promise<boolean>

beforeEach(async () => {
	vi.clearAllMocks()
	temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zoo-read-approval-")))
	internal = path.join(temp, "workspace")
	external = path.join(temp, "workspace-other")
	cwd = path.join(temp, "opened-workspace")
	await fs.mkdir(internal)
	await fs.mkdir(external)
	await fs.writeFile(path.join(internal, "notes.txt"), "workspace notes")
	await fs.writeFile(path.join(external, "notes.txt"), "outside notes")
	await fs.symlink(internal, cwd, "junction")
	await fs.symlink(external, path.join(internal, "linked"), "junction")
	Object.defineProperty(vscode.workspace, "workspaceFolders", {
		configurable: true,
		value: [{ uri: vscode.Uri.file(cwd) }],
	})

	const state = { ...baseState, alwaysAllowReadOnly: true, allowedReadFiles: ["linked/**"] }
	approve = async (message, fileTargets) =>
		(await checkAutoApproval({ state, cwd, ask: "tool", text: message, fileTargets })).decision === "approve"

	// Only the Task members used by these read tools are needed for this boundary test.
	task = {
		cwd,
		activeToolContexts: new Map(),
		api: { getModel: () => ({ info: {} }) },
		providerRef: { deref: () => undefined },
		rooIgnoreController: { validateAccess: () => true, waitForInitialLoad: async () => {} },
		fileContextTracker: { trackFileContext: vi.fn() },
		say: vi.fn(),
		ask: vi.fn(
			async (
				_ask: string,
				message: string,
				_partial: boolean,
				_progress: unknown,
				_protected: boolean,
				context?: AutoApprovalContext,
			) => ({
				response: (await approve(message, context?.fileTargets)) ? "yesButtonClicked" : "noButtonClicked",
			}),
		),
	} as unknown as Task

	callbacks = {
		toolCallId: "read-approval",
		askApproval: vi.fn((_ask, message) => approve(message ?? "")),
		pushToolResult: vi.fn(),
		handleError: vi.fn(),
	}
})

afterEach(async () => {
	Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: originalFolders })
	await fs.rm(temp, { recursive: true, force: true })
})

describe.each([
	{
		name: "listing",
		run: (input: string) => listFilesTool.execute({ path: input, recursive: true }, task, callbacks),
		service: listFiles,
	},
	{
		name: "searching",
		run: (input: string) => searchFilesTool.execute({ path: input, regex: "notes" }, task, callbacks),
		service: regexSearchFiles,
	},
])("$name", ({ run, service }) => {
	it("uses the requested name for approval and scans only after consent", async () => {
		vi.mocked(listFiles).mockResolvedValue([[], false])
		vi.mocked(regexSearchFiles).mockResolvedValue("search results")
		let release: (approved: boolean) => void = () => {}
		callbacks.askApproval = vi.fn(() => new Promise<boolean>((resolve) => (release = resolve)))

		const pending = run(".")
		await vi.waitFor(() => expect(callbacks.askApproval).toHaveBeenCalledOnce())
		const message: ClineSayTool = JSON.parse(vi.mocked(callbacks.askApproval).mock.calls[0][1] ?? "")
		expect(message).toMatchObject({ path: "opened-workspace", isOutsideWorkspace: false })
		expect(service).not.toHaveBeenCalled()
		release(true)
		await pending

		expect(service).toHaveBeenCalled()
		expect(vi.mocked(service).mock.calls[0]).toContain(cwd)
		expect(callbacks.pushToolResult).toHaveBeenCalled()
		expect(callbacks.handleError).not.toHaveBeenCalled()
	})

	it("does not scan after denied approval", async () => {
		approve = async () => false
		await run("missing")
		expect(service).not.toHaveBeenCalled()
		expect(callbacks.handleError).not.toHaveBeenCalled()
	})

	it("refuses an outside link below the workspace after approval", async () => {
		approve = async () => true
		await run("linked")
		expect(service).not.toHaveBeenCalled()
		expect(callbacks.handleError).toHaveBeenCalled()
		expect(callbacks.pushToolResult).not.toHaveBeenCalled()
	})

	it("allows an approved direct outside directory", async () => {
		approve = async () => true
		vi.mocked(listFiles).mockResolvedValue([[], false])
		vi.mocked(regexSearchFiles).mockResolvedValue("search results")
		await run(external)
		expect(service).toHaveBeenCalledOnce()
		expect(vi.mocked(service).mock.calls[0]).toContain(external)
		expect(callbacks.handleError).not.toHaveBeenCalled()
	})

	it("refuses a removed workspace root after approval", async () => {
		approve = async () => {
			Object.defineProperty(vscode.workspace, "workspaceFolders", { configurable: true, value: [] })
			return true
		}
		await run(".")
		expect(service).not.toHaveBeenCalled()
		expect(callbacks.handleError).toHaveBeenCalledOnce()
	})

	it("refuses a retargeted workspace root after it was pinned", async () => {
		vi.mocked(listFiles).mockResolvedValue([[], false])
		vi.mocked(regexSearchFiles).mockResolvedValue("search results")
		approve = async () => true
		await run(".")
		expect(service).toHaveBeenCalledOnce()
		vi.mocked(service).mockClear()
		await fs.rename(internal, path.join(temp, "moved"))
		await fs.symlink(external, internal, "junction")
		await run(".")
		expect(service).not.toHaveBeenCalled()
		expect(callbacks.handleError).toHaveBeenCalled()
	})
})
