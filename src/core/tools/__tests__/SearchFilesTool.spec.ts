import { mkdir, mkdtemp, realpath, rm, symlink } from "fs/promises"
import os from "os"
import path from "path"
import { workspace } from "vscode"

import { regexSearchFiles } from "../../../services/ripgrep"
import { makeUri } from "../../../test-utils/vscode"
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
		const taskStub: Pick<Task, "cwd" | "consecutiveMistakeCount"> = { cwd, consecutiveMistakeCount: 0 }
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
			undefined,
		)
		expect(cb.pushToolResult).toHaveBeenCalledExactlyOnceWith("search preview")
	})

	it.each([false, true])(
		"uses the outside-workspace permission for an external target (enabled: %s)",
		async (allowOutside) => {
			const otherRoot = path.join(temp, "project-other")
			const target = path.join(otherRoot, "docs")
			await mkdir(target, { recursive: true })
			await symlink(otherRoot, path.join(root, "reference"), "junction")
			const cb = callbacks(allowOutside)

			await tool.execute({ path: path.join("reference", "docs"), regex: "needle" }, task, cb)

			expect(regexSearchFiles).toHaveBeenCalledExactlyOnceWith(
				cwd,
				path.join(cwd, "reference", "docs"),
				"needle",
				undefined,
				undefined,
			)
			expect(cb.askApproval).toHaveBeenCalledOnce()
			expect(JSON.parse(cb.askApproval.mock.calls[0][1] ?? "{}")).toMatchObject({
				path: target.toPosix(),
				isOutsideWorkspace: true,
			})
			if (allowOutside) {
				expect(cb.pushToolResult).toHaveBeenCalledExactlyOnceWith("search preview")
			} else {
				expect(cb.pushToolResult).not.toHaveBeenCalled()
			}
		},
	)

	it("does not search when the target cannot be resolved", async () => {
		const cb = callbacks(true)
		await tool.execute({ path: "missing", regex: "needle" }, task, cb)

		expect(cb.handleError).toHaveBeenCalledOnce()
		expect(cb.askApproval).not.toHaveBeenCalled()
		expect(regexSearchFiles).not.toHaveBeenCalled()
		expect(cb.pushToolResult).not.toHaveBeenCalled()
	})

	it("treats a virtual workspace folder as outside local file approval", async () => {
		Object.defineProperty(workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: makeUri(path.parse(root).root, { scheme: "memfs" }), name: "virtual", index: 0 }],
		})
		const cb = callbacks()
		await tool.execute({ path: "src", regex: "needle" }, task, cb)

		expect(regexSearchFiles).toHaveBeenCalledOnce()
		expect(JSON.parse(cb.askApproval.mock.calls[0][1] ?? "{}")).toMatchObject({ isOutsideWorkspace: true })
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

	it("allows a target under a second valid local root after an unavailable root", async () => {
		Object.defineProperty(workspace, "workspaceFolders", {
			configurable: true,
			value: [
				{ uri: makeUri(path.join(temp, "missing-root")), name: "missing", index: 0 },
				{ uri: makeUri(cwd), name: "workspace", index: 1 },
			],
		})
		const cb = callbacks()
		await tool.execute({ path: "src", regex: "needle" }, task, cb)

		expect(cb.handleError).not.toHaveBeenCalled()
		expect(JSON.parse(cb.askApproval.mock.calls[0][1] ?? "{}")).toMatchObject({ isOutsideWorkspace: false })
		expect(cb.pushToolResult).toHaveBeenCalledExactlyOnceWith("search preview")
	})

	it("classifies the exact parent path as outside the workspace", async () => {
		const cb = callbacks()
		await tool.execute({ path: "..", regex: "needle" }, task, cb)

		expect(JSON.parse(cb.askApproval.mock.calls[0][1] ?? "{}")).toMatchObject({ isOutsideWorkspace: true })
		expect(cb.pushToolResult).not.toHaveBeenCalled()
	})
})
