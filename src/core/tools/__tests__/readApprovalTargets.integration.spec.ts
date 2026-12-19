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
import { readFileTool } from "../ReadFileTool"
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
		rooIgnoreController: { validateAccess: () => true },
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

describe.each(["single", "legacy"] as const)("%s file reads", (shape) => {
	function read(input: string) {
		return readFileTool.execute(
			shape === "single" ? { path: input } : { _legacyFormat: true, files: [{ path: input }] },
			task,
			callbacks,
		)
	}

	it("approves and reads a file under the resolved workspace root", async () => {
		await read("notes.txt")

		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("workspace notes"))
	})

	it("uses the outside target for approval and withholds its contents", async () => {
		await read("linked/notes.txt")

		expect(task.ask).toHaveBeenCalledWith("tool", expect.any(String), false, undefined, undefined, {
			fileTargets: [{ absolutePath: path.join(external, "notes.txt"), isOutsideWorkspace: true }],
		})
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Denied by user"))
	})

	it("reads the resolved target after explicit approval", async () => {
		const classify = approve
		approve = async (message, targets) => {
			expect(await classify(message, targets)).toBe(false)
			await fs.unlink(path.join(internal, "linked"))
			await fs.symlink(internal, path.join(internal, "linked"), "junction")
			return true
		}

		await read("linked/notes.txt")

		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("outside notes"))
	})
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
	it("does not access an outside directory before approval", async () => {
		await run("linked")

		const message: ClineSayTool = JSON.parse(vi.mocked(callbacks.askApproval).mock.calls[0][1] ?? "")
		expect(message).toMatchObject({ path: external.toPosix(), isOutsideWorkspace: true })
		expect(message.content).toBeUndefined()
		expect(service).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).not.toHaveBeenCalled()
	})

	it("runs the operation for an approved workspace directory", async () => {
		vi.mocked(listFiles).mockResolvedValue([[], false])
		vi.mocked(regexSearchFiles).mockResolvedValue("search results")

		await run(".")

		expect(service).toHaveBeenCalled()
		expect(vi.mocked(service).mock.calls[0]).toContain(internal)
		expect(callbacks.pushToolResult).toHaveBeenCalled()
		expect(callbacks.handleError).not.toHaveBeenCalled()
	})
})
