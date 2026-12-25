import { mkdir, mkdtemp, realpath, rm, symlink } from "fs/promises"
import os from "os"
import path from "path"
import { workspace } from "vscode"

import { regexSearchFiles } from "../../../services/ripgrep"
import type { ToolUse } from "../../../shared/tools"
import { makeUri } from "../../../test-utils/vscode"
import type { RooIgnoreController } from "../../ignore/RooIgnoreController"
import { checkAutoApproval } from "../../auto-approval"
import { baseState } from "../../auto-approval/__tests__/fixtures"
import type { Task } from "../../task/Task"
import type { ToolCallbacks } from "../BaseTool"
import { SearchFilesTool } from "../SearchFilesTool"

vi.mock("vscode", () => ({ workspace: { workspaceFolders: undefined } }))
vi.mock("../../../services/ripgrep", () => ({ regexSearchFiles: vi.fn() }))

describe("SearchFilesTool workspace approval", () => {
	let temp: string
	let root: string
	let cwd: string
	let tool: SearchFilesTool
	let task: Task

	function callbacks(allowOutside = false) {
		return {
			askApproval: vi.fn<ToolCallbacks["askApproval"]>(async (ask, text) => {
				const { decision } = await checkAutoApproval({
					ask,
					text,
					cwd,
					state: {
						...baseState,
						alwaysAllowReadOnly: true,
						alwaysAllowReadOnlyOutsideWorkspace: allowOutside,
					},
				})
				return decision === "approve"
			}),
			handleError: vi.fn<ToolCallbacks["handleError"]>().mockResolvedValue(undefined),
			pushToolResult: vi.fn<ToolCallbacks["pushToolResult"]>(),
			toolCallId: "search-call",
		} satisfies ToolCallbacks
	}

	beforeEach(async () => {
		temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "zoo-search-approval-")))
		root = path.join(temp, "project")
		cwd = path.join(temp, "workspace")
		await mkdir(path.join(root, "src"), { recursive: true })
		await symlink(root, cwd, "junction")
		Object.defineProperty(workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: makeUri(cwd), name: "workspace", index: 0 }],
		})
		tool = new SearchFilesTool()
		// The double supplies only the policy methods used by this tool.
		const rooIgnoreController = {
			waitForInitialLoad: vi.fn().mockResolvedValue(undefined),
			validateAccess: vi.fn(() => true),
		} as unknown as RooIgnoreController
		const taskStub: Pick<Task, "cwd" | "consecutiveMistakeCount" | "rooIgnoreController" | "say"> = {
			cwd,
			consecutiveMistakeCount: 0,
			rooIgnoreController,
			say: vi.fn<Task["say"]>().mockResolvedValue(undefined),
		}
		task = taskStub as Task
		vi.mocked(regexSearchFiles).mockReset().mockResolvedValue("search preview")
	})

	afterEach(async () => {
		await rm(temp, { recursive: true, force: true })
	})

	it("allows a resolved directory inside a workspace opened through a link", async () => {
		const cb = callbacks()
		await tool.execute({ path: "src", regex: "needle", file_pattern: "*.ts" }, task, cb)

		expect(regexSearchFiles).toHaveBeenCalledExactlyOnceWith(
			cwd,
			path.join(cwd, "src"),
			"needle",
			"*.ts",
			task.rooIgnoreController,
		)
		expect(cb.pushToolResult).toHaveBeenCalledExactlyOnceWith("search preview")
		expect(task.say).toHaveBeenCalledWith("tool", expect.stringContaining('"content":"search preview"'))
	})

	it("does not inspect or scan the target before approval", async () => {
		let approve: (allowed: boolean) => void = () => {}
		const cb = callbacks()
		cb.askApproval.mockImplementation(() => new Promise<boolean>((resolve) => (approve = resolve)))
		const pending = tool.execute({ path: "missing", regex: "needle" }, task, cb)
		await vi.waitFor(() => expect(cb.askApproval).toHaveBeenCalledOnce())
		expect(JSON.parse(cb.askApproval.mock.calls[0][1] ?? "{}").content).toBeUndefined()
		expect(regexSearchFiles).not.toHaveBeenCalled()
		approve(false)
		await pending
		expect(cb.handleError).not.toHaveBeenCalled()
		expect(regexSearchFiles).not.toHaveBeenCalled()
		expect(task.say).not.toHaveBeenCalled()
		expect(cb.pushToolResult).not.toHaveBeenCalled()
	})

	it("sends a pending preview without result content", async () => {
		task.ask = vi.fn<Task["ask"]>().mockResolvedValue({ response: "noButtonClicked" })
		const block = {
			type: "tool_use",
			name: "search_files",
			params: { path: "src", regex: "needle" },
			partial: true,
		} satisfies ToolUse<"search_files">
		await tool.handlePartial(task, block)
		const message = JSON.parse(vi.mocked(task.ask).mock.calls[0][1] ?? "{}")
		expect(message.content).toBeUndefined()
	})

	it("waits for the first ignore-policy load before scanning", async () => {
		let finishLoad: () => void = () => {}
		const pendingLoad = new Promise<void>((resolve) => (finishLoad = resolve))
		// The double supplies only the policy methods used by this tool.
		task.rooIgnoreController = {
			waitForInitialLoad: vi.fn(async () => pendingLoad),
			validateAccess: vi.fn(() => true),
		} as unknown as RooIgnoreController
		const cb = callbacks()
		const pending = tool.execute({ path: "src", regex: "needle" }, task, cb)
		await vi.waitFor(() => expect(task.rooIgnoreController?.waitForInitialLoad).toHaveBeenCalledOnce())
		expect(regexSearchFiles).not.toHaveBeenCalled()
		finishLoad()
		await pending
		expect(regexSearchFiles).toHaveBeenCalledOnce()
	})

	it("does not scan without an ignore controller", async () => {
		task.rooIgnoreController = undefined
		const cb = callbacks()
		await tool.execute({ path: "src", regex: "needle" }, task, cb)
		expect(regexSearchFiles).not.toHaveBeenCalled()
		expect(cb.handleError).toHaveBeenCalledOnce()
	})

	it("does not scan if the first ignore-policy read failed", async () => {
		const controller = task.rooIgnoreController
		if (!controller) throw new Error("Test policy controller is missing")
		vi.mocked(controller.waitForInitialLoad).mockRejectedValueOnce(new Error("policy failed"))
		const cb = callbacks()
		await tool.execute({ path: "src", regex: "needle" }, task, cb)
		expect(regexSearchFiles).not.toHaveBeenCalled()
		expect(cb.handleError).toHaveBeenCalledOnce()
	})

	it("does not treat a removed workspace root as an approved direct path", async () => {
		const cb = callbacks()
		cb.askApproval.mockImplementation(async () => {
			Object.defineProperty(workspace, "workspaceFolders", { configurable: true, value: [] })
			return true
		})
		await tool.execute({ path: "src", regex: "needle" }, task, cb)
		expect(regexSearchFiles).not.toHaveBeenCalled()
		expect(cb.handleError).toHaveBeenCalledOnce()
	})

	it("rejects a workspace root that changes after the first search", async () => {
		const cb = callbacks()
		await tool.execute({ path: "src", regex: "needle" }, task, cb)
		const replacement = path.join(temp, "replacement")
		await mkdir(path.join(replacement, "src"), { recursive: true })
		await rm(cwd)
		await symlink(replacement, cwd, "junction")
		vi.mocked(regexSearchFiles).mockClear()
		await tool.execute({ path: "src", regex: "needle" }, task, cb)
		expect(regexSearchFiles).not.toHaveBeenCalled()
		expect(cb.handleError).toHaveBeenCalledOnce()
	})

	it("allows a direct outside path only after outside approval", async () => {
		const external = path.join(temp, "external")
		await mkdir(external)
		const cb = callbacks(true)
		await tool.execute({ path: external, regex: "needle" }, task, cb)
		expect(JSON.parse(cb.askApproval.mock.calls[0][1] ?? "{}")).toMatchObject({
			isOutsideWorkspace: true,
		})
		expect(regexSearchFiles).toHaveBeenCalledExactlyOnceWith(
			cwd,
			external,
			"needle",
			undefined,
			task.rooIgnoreController,
		)
	})

	it("requires outside approval for a case-variant root spelling", async () => {
		const cb = callbacks()
		const otherSpelling = path.join(temp, "WORKSPACE", "src")
		await tool.execute({ path: otherSpelling, regex: "needle" }, task, cb)
		expect(JSON.parse(cb.askApproval.mock.calls[0][1] ?? "{}")).toMatchObject({
			isOutsideWorkspace: true,
		})
		expect(regexSearchFiles).not.toHaveBeenCalled()
	})

	it("rejects an inside link and permits a manually approved outside link", async () => {
		await symlink(path.join(root, "src"), path.join(root, "alias"), "junction")
		const external = path.join(temp, "external")
		const outsideAlias = path.join(temp, "outside-alias")
		await mkdir(external)
		await symlink(external, outsideAlias, "junction")
		const cb = callbacks(true)
		await tool.execute({ path: "alias", regex: "needle" }, task, cb)
		await tool.execute({ path: outsideAlias, regex: "needle" }, task, cb)
		expect(regexSearchFiles).toHaveBeenCalledExactlyOnceWith(
			cwd,
			outsideAlias,
			"needle",
			undefined,
			task.rooIgnoreController,
		)
		expect(cb.handleError).toHaveBeenCalledOnce()
	})

	it("accepts a nested folder and rejects a link in that folder", async () => {
		const nested = path.join(root, "src", "deep")
		await mkdir(nested)
		await symlink(nested, path.join(root, "src", "alias"), "junction")
		const cb = callbacks()
		await tool.execute({ path: path.join("src", "deep"), regex: "needle" }, task, cb)
		await tool.execute({ path: path.join("src", "alias"), regex: "needle" }, task, cb)
		expect(regexSearchFiles).toHaveBeenCalledExactlyOnceWith(
			cwd,
			path.join(cwd, "src", "deep"),
			"needle",
			undefined,
			task.rooIgnoreController,
		)
		expect(cb.handleError).toHaveBeenCalledOnce()
	})

	it.each([false, true])(
		"rejects a linked external target without scanning (outside approval: %s)",
		async (allowOutside) => {
			const otherRoot = path.join(temp, "project-other")
			const target = path.join(otherRoot, "docs")
			await mkdir(target, { recursive: true })
			await symlink(otherRoot, path.join(root, "reference"), "junction")
			const cb = callbacks(allowOutside)

			await tool.execute({ path: path.join("reference", "docs"), regex: "needle" }, task, cb)

			expect(cb.askApproval).toHaveBeenCalledOnce()
			expect(JSON.parse(cb.askApproval.mock.calls[0][1] ?? "{}")).toMatchObject({
				path: "reference/docs",
				isOutsideWorkspace: false,
			})
			expect(regexSearchFiles).not.toHaveBeenCalled()
			expect(cb.handleError).toHaveBeenCalledOnce()
			expect(cb.pushToolResult).not.toHaveBeenCalled()
		},
	)

	it("does not search when the target cannot be resolved", async () => {
		const cb = callbacks(true)
		await tool.execute({ path: "missing", regex: "needle" }, task, cb)

		expect(cb.handleError).toHaveBeenCalledOnce()
		expect(cb.askApproval).toHaveBeenCalledOnce()
		expect(regexSearchFiles).not.toHaveBeenCalled()
		expect(cb.pushToolResult).not.toHaveBeenCalled()
	})

	it("offers outside approval when one local workspace root is unavailable", async () => {
		const otherRoot = path.join(temp, "other")
		await mkdir(otherRoot)
		Object.defineProperty(workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: makeUri(path.join(temp, "missing-root")), name: "missing", index: 0 }],
		})
		const cb = callbacks(true)
		await tool.execute({ path: otherRoot, regex: "needle" }, task, cb)

		expect(cb.handleError).not.toHaveBeenCalled()
		expect(JSON.parse(cb.askApproval.mock.calls[0][1] ?? "{}")).toMatchObject({ isOutsideWorkspace: true })
		expect(cb.pushToolResult).toHaveBeenCalledExactlyOnceWith("search preview")
	})

	it.each([0, 1, 2, 3, 4, 5, 6, 7])("classifies every local-root subset, mask %i", async (mask) => {
		const folders = [
			...(mask & 1
				? [{ uri: makeUri(path.parse(root).root, { scheme: "memfs" }), name: "virtual", index: 0 }]
				: []),
			...(mask & 2 ? [{ uri: makeUri(path.join(temp, "missing-root")), name: "missing", index: 1 }] : []),
			...(mask & 4 ? [{ uri: makeUri(cwd), name: "workspace", index: 2 }] : []),
		]
		Object.defineProperty(workspace, "workspaceFolders", {
			configurable: true,
			value: folders,
		})
		const cb = callbacks()
		await tool.execute({ path: "src", regex: "needle" }, task, cb)

		expect(cb.handleError).not.toHaveBeenCalled()
		const inside = Boolean(mask & 4)
		if (inside) {
			expect(regexSearchFiles).toHaveBeenCalledOnce()
		} else {
			expect(regexSearchFiles).not.toHaveBeenCalled()
		}
		expect(JSON.parse(cb.askApproval.mock.calls[0][1] ?? "{}")).toMatchObject({ isOutsideWorkspace: !inside })
		if (inside) {
			expect(cb.pushToolResult).toHaveBeenCalledExactlyOnceWith("search preview")
		} else {
			expect(cb.pushToolResult).not.toHaveBeenCalled()
		}
	})

	it("classifies the exact parent path as outside the workspace", async () => {
		const cb = callbacks()
		await tool.execute({ path: "..", regex: "needle" }, task, cb)

		expect(JSON.parse(cb.askApproval.mock.calls[0][1] ?? "{}")).toMatchObject({ isOutsideWorkspace: true })
		expect(cb.pushToolResult).not.toHaveBeenCalled()
	})
})
