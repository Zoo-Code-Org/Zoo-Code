import fs from "fs/promises"
import path from "path"

import { fileExistsAtPath } from "../../../utils/fs"
import { unescapeHtmlEntities } from "../../../utils/text-normalization"
import type { ToolUse } from "../../../shared/tools"
import type { Task } from "../../task/Task"
import type { ToolCallbacks } from "../BaseTool"
import { WriteToFileTool } from "../WriteToFileTool"

vi.mock("fs/promises", () => ({
	default: { readFile: vi.fn() },
}))
vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn(),
}))
vi.mock("../../../utils/pathUtils", () => ({
	isPathOutsideWorkspace: vi.fn().mockReturnValue(false),
}))
vi.mock("../../../utils/text-normalization", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../utils/text-normalization")>()),
	unescapeHtmlEntities: vi.fn((content: string) => content.replace("&lt;", "<")),
}))
vi.mock("../../prompts/responses", () => ({
	formatResponse: {
		rooIgnoreError: (name: string) => `Access denied: ${name}`,
		createPrettyPatch: (_name: string, before: string, after: string) => `-${before}\n+${after}`,
	},
}))

const cwd = path.resolve("workspace-fixture")
const original = "original contents"
const newFile = "new/file.txt"
const existingFile = "existing.txt"

function setup() {
	const tool = new WriteToFileTool()
	const diffViewProvider = {
		open: vi.fn(),
		update: vi.fn(),
		revertChanges: vi.fn(),
		reset: vi.fn().mockResolvedValue(undefined),
		saveDirectly: vi.fn().mockResolvedValue(undefined),
		pushToolWriteResult: vi.fn().mockResolvedValue("saved"),
	}
	const provider = {
		getState: vi.fn().mockResolvedValue({ diagnosticsEnabled: false, writeDelayMs: 0 }),
	}
	const mockTask = {
		api: { getModel: vi.fn().mockReturnValue({ id: "claude-3" }) },
		ask: vi.fn().mockResolvedValue(undefined),
		cwd,
		didEditFile: false,
		diffViewProvider,
		fileContextTracker: { trackFileContext: vi.fn() },
		providerRef: { deref: () => provider },
		rooIgnoreController: { validateAccess: vi.fn().mockReturnValue(true) },
		rooProtectedController: { isWriteProtected: vi.fn().mockReturnValue(false) },
		say: vi.fn(),
		processQueuedMessages: vi.fn(),
	}
	// This double supplies the Task members used by the full and partial write paths.
	const task = mockTask as unknown as Task
	const callbacks = {
		askApproval: vi.fn<ToolCallbacks["askApproval"]>().mockResolvedValue(true),
		handleError: vi.fn<ToolCallbacks["handleError"]>(),
		pushToolResult: vi.fn<ToolCallbacks["pushToolResult"]>(),
		toolCallId: "write-test",
	}
	const write = (destination: string, content = "proposed contents", partial = false) => {
		const params = { path: destination, content }
		const block: ToolUse<"write_to_file"> = {
			type: "tool_use",
			name: "write_to_file",
			params,
			nativeArgs: params,
			partial,
		}
		return tool.handle(task, block, callbacks)
	}
	return { mockTask, diffViewProvider, callbacks, write, provider }
}

describe("write_to_file", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(fileExistsAtPath).mockImplementation(
			async (destination) => destination === path.join(cwd, existingFile),
		)
		vi.mocked(fs.readFile).mockResolvedValue(original)
	})

	it("keeps streamed previews read-only and classifies each destination independently", async () => {
		const { mockTask, diffViewProvider, callbacks, write } = setup()

		await write(newFile, "first draft", true)
		expect(mockTask.ask).not.toHaveBeenCalled()
		await write(newFile, "first draft", true)
		expect(mockTask.ask).toHaveBeenLastCalledWith("tool", expect.stringContaining('"tool":"newFileCreated"'), true)

		await write(existingFile, "next draft", true)
		await write(existingFile, "next draft", true)
		expect(mockTask.ask).toHaveBeenLastCalledWith(
			"tool",
			expect.stringContaining('"tool":"editedExistingFile"'),
			true,
		)
		expect(diffViewProvider.open).not.toHaveBeenCalled()
		expect(diffViewProvider.update).not.toHaveBeenCalled()
		expect(diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		expect(callbacks.askApproval).not.toHaveBeenCalled()
	})

	it("asks about the final destination and leaves the filesystem alone when denied", async () => {
		const { mockTask, diffViewProvider, callbacks, write } = setup()
		mockTask.rooProtectedController.isWriteProtected.mockImplementation(
			(destination) => destination === existingFile,
		)
		callbacks.askApproval.mockResolvedValue(false)

		await write(newFile, "draft", true)
		await write(newFile, "draft", true)
		await write(existingFile, "final contents")

		expect(fs.readFile).toHaveBeenCalledWith(path.join(cwd, existingFile), "utf-8")
		expect(callbacks.askApproval).toHaveBeenCalledWith(
			"tool",
			expect.stringContaining('"tool":"editedExistingFile"'),
			undefined,
			true,
		)
		expect(diffViewProvider.open).not.toHaveBeenCalled()
		expect(diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		expect(diffViewProvider.revertChanges).not.toHaveBeenCalled()
		expect(mockTask.didEditFile).toBe(false)
	})

	it("does not inspect or preview an ignored destination", async () => {
		const { mockTask, callbacks, write } = setup()
		mockTask.rooIgnoreController.validateAccess.mockReturnValue(false)

		await write(newFile, "draft", true)
		await write(newFile, "draft", true)
		await write(newFile)

		expect(mockTask.ask).not.toHaveBeenCalled()
		expect(fileExistsAtPath).not.toHaveBeenCalled()
		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Access denied"))
	})

	it.each([
		[newFile, "create"],
		[existingFile, "modify"],
	])("writes %s only after approval", async (destination, operation) => {
		const { mockTask, diffViewProvider, callbacks, write } = setup()
		let respond!: (approval: boolean) => void
		callbacks.askApproval.mockReturnValue(new Promise((resolve) => (respond = resolve)))

		const pendingWrite = write(destination, "approved content")
		await vi.waitFor(() => expect(callbacks.askApproval).toHaveBeenCalledOnce())
		expect(diffViewProvider.open).not.toHaveBeenCalled()
		expect(diffViewProvider.saveDirectly).not.toHaveBeenCalled()

		respond(true)
		await pendingWrite

		expect(diffViewProvider.saveDirectly).toHaveBeenCalledWith(
			destination,
			"approved content",
			true,
			false,
			0,
			operation,
		)
		expect(mockTask.fileContextTracker.trackFileContext).toHaveBeenCalledWith(destination, "roo_edited")
		expect(mockTask.didEditFile).toBe(true)
		expect(callbacks.pushToolResult).toHaveBeenCalledWith("saved")
	})

	it.each([
		["```text\nfirst line\nsecond line\n```", "first line\nsecond line"],
		["1 | first line\n2 | second line", "first line\nsecond line"],
		["", ""],
	])("writes normalized content for %j", async (input, expected) => {
		const { diffViewProvider, write } = setup()

		await write(newFile, input)

		expect(diffViewProvider.saveDirectly).toHaveBeenCalledWith(newFile, expected, true, false, 0, "create")
	})

	it("unescapes content from non-Claude models", async () => {
		const { mockTask, diffViewProvider, write } = setup()
		mockTask.api.getModel.mockReturnValue({ id: "gpt-4" })

		await write(newFile, "&lt;test>")

		expect(unescapeHtmlEntities).toHaveBeenCalledWith("&lt;test>")
		expect(diffViewProvider.saveDirectly).toHaveBeenCalledWith(newFile, "<test>", true, false, 0, "create")
	})

	it("preserves background editing without opening an editor after approval", async () => {
		const { mockTask, diffViewProvider, callbacks, write, provider } = setup()
		provider.getState.mockResolvedValue({
			diagnosticsEnabled: false,
			writeDelayMs: 0,
			experiments: { preventFocusDisruption: true },
		})

		await write(newFile, "draft", true)
		await write(newFile, "draft", true)
		expect(mockTask.ask).not.toHaveBeenCalled()
		expect(diffViewProvider.saveDirectly).not.toHaveBeenCalled()

		await write(newFile, "final")

		expect(callbacks.askApproval).toHaveBeenCalledOnce()
		expect(diffViewProvider.saveDirectly).toHaveBeenCalledWith(newFile, "final", false, false, 0, "create")
	})

	it("reports a failed write without recording it as an edit", async () => {
		const { mockTask, diffViewProvider, callbacks, write } = setup()
		const error = Object.assign(new Error("Destination already exists"), { code: "EEXIST" })
		diffViewProvider.saveDirectly.mockRejectedValue(error)

		await write(newFile)

		expect(callbacks.handleError).toHaveBeenCalledWith("writing file", error)
		expect(mockTask.fileContextTracker.trackFileContext).not.toHaveBeenCalled()
		expect(mockTask.didEditFile).toBe(false)
	})
})
