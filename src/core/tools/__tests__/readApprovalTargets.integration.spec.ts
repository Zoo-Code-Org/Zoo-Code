import * as fs from "fs/promises"
import os from "os"
import path from "path"

import * as vscode from "vscode"
import type { ClineSayTool } from "@roo-code/types"

import type { ApprovalFileTarget, AutoApprovalContext } from "../../../shared/tools"
import { regexSearchFiles } from "../../../services/ripgrep"
import { listFiles } from "../../../services/glob/list-files"
import { createRooIgnoreControllerForTest } from "../../../test-utils/ignore"
import { baseState } from "../../auto-approval/__tests__/fixtures"
import { checkAutoApproval } from "../../auto-approval"
import type { Task } from "../../task/Task"
import type { ToolCallbacks } from "../BaseTool"
import { listFilesTool } from "../ListFilesTool"
import { searchFilesTool } from "../SearchFilesTool"
import { normalizeVolumePath } from "../helpers/approvalFileTarget"

vi.mock("../../../services/glob/list-files", () => ({ listFiles: vi.fn() }))
vi.mock("../../../services/ripgrep", () => ({ regexSearchFiles: vi.fn() }))

const originalFolders = vscode.workspace.workspaceFolders

it("normalizes only the Windows drive letter", () => {
	expect(normalizeVolumePath("c:\\Case\\src", "win32")).toBe("C:\\Case\\src")
	expect(normalizeVolumePath("C:\\case\\src", "win32")).toBe("C:\\case\\src")
})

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
		expect(message).toMatchObject({ path: "linked", isOutsideWorkspace: true })
		expect(message.resolvedPath).toContain("workspace-other")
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
		if (service === regexSearchFiles) {
			expect(regexSearchFiles).toHaveBeenCalledWith(
				cwd,
				internal,
				"notes",
				undefined,
				task.rooIgnoreController,
				cwd,
			)
			const approvalMessage = JSON.parse(vi.mocked(callbacks.askApproval).mock.calls[0][1] ?? "") as ClineSayTool
			expect(task.say).toHaveBeenCalledWith(
				"tool",
				JSON.stringify({ ...approvalMessage, content: "search results" }),
			)
		}
	})

	it("does not scan when the approved target becomes a link", async () => {
		approve = async () => {
			await fs.rename(internal, path.join(temp, "moved"))
			await fs.symlink(external, internal, "junction")
			return true
		}

		await run(".")

		expect(service).not.toHaveBeenCalled()
		expect(callbacks.handleError).toHaveBeenCalled()
	})
})

describe("listing a linked directory", () => {
	it("filters the scanned target when the requested alias changes during approval", async () => {
		task.rooIgnoreController = {
			validateAccess: (file: string) => !file.startsWith(external),
		} as Task["rooIgnoreController"]
		approve = async () => {
			await fs.unlink(path.join(internal, "linked"))
			await fs.symlink(internal, path.join(internal, "linked"), "junction")
			return true
		}
		vi.mocked(listFiles).mockResolvedValue([[path.join(external, "notes.txt")], false])

		await listFilesTool.execute({ path: "linked", recursive: true }, task, callbacks)

		expect(vi.mocked(callbacks.pushToolResult).mock.calls[0]?.[0]).toBe("No files found.")
		expect(callbacks.handleError).not.toHaveBeenCalled()
	})

	it("keeps a directory marker when a linked result is shown", async () => {
		approve = async () => true
		vi.mocked(listFiles).mockResolvedValue([[path.join(external, "sub") + "/"], false])

		await listFilesTool.execute({ path: "linked", recursive: true }, task, callbacks)

		expect(listFiles).toHaveBeenCalledWith(external, true, 200, false, path.join(cwd, "linked"), {
			ignoreRipgrepConfig: true,
		})
		expect(vi.mocked(callbacks.pushToolResult).mock.calls[0]?.[0]).toContain("sub/")
	})

	it("passes the requested subdirectory to search", async () => {
		const requested = path.join(cwd, "nested")
		const resolved = path.join(internal, "nested")
		await fs.mkdir(resolved)
		vi.mocked(regexSearchFiles).mockResolvedValue("nested result")

		await searchFilesTool.execute({ path: "nested", regex: "notes" }, task, callbacks)

		expect(regexSearchFiles).toHaveBeenCalledWith(
			cwd,
			resolved,
			"notes",
			undefined,
			task.rooIgnoreController,
			requested,
		)
	})

	it.each(["linked/", "other/"])("applies the requested alias rule %s before showing results", async (rule) => {
		const controller = createRooIgnoreControllerForTest(cwd, rule)
		task.rooIgnoreController = controller
		approve = async () => true
		vi.mocked(listFiles).mockResolvedValue([[path.join(external, "notes.txt")], false])

		await listFilesTool.execute({ path: "linked", recursive: true }, task, callbacks)

		const result = vi.mocked(callbacks.pushToolResult).mock.calls[0]?.[0] as string
		expect(result.includes("notes.txt")).toBe(rule !== "linked/")
		expect(callbacks.handleError).not.toHaveBeenCalled()
	})
})
