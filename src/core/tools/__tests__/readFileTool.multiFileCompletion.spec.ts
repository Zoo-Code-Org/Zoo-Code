/**
 * Multi-file (legacy format) read completion contract.
 *
 * Failure sentence: a multi-file read sequence stalls instead of
 * completing, so the task appears hung with no completion callback.
 *
 * Invariant: a legacy multi-file read_file execution pushes its
 * pushToolResult completion callback exactly once - even when the task
 * layer rejects a mid-sequence await (AskIgnoredError "superseded", task
 * abort) - so the main loop's tool-result wait can always resolve.
 *
 * The new single-file path already honors this via its top-level catch
 * (ReadFileTool.executeNew). These tests pin the same contract on the
 * legacy path (executeLegacy), whose per-file ask/say awaits currently
 * escape without pushing any result.
 */

import path from "path"
import * as vscode from "vscode"

import type { Task } from "../../task/Task"

import { AskIgnoredError } from "../../task/AskIgnoredError"
import { readFileTool } from "../ReadFileTool"
import { readWithSlice } from "../../../integrations/misc/indentation-reader"

vi.mock("fs/promises", () => ({
	readFile: vi.fn(),
	stat: vi.fn(),
}))

vi.mock("isbinaryfile", () => ({
	isBinaryFile: vi.fn(),
}))

vi.mock("../../../integrations/misc/indentation-reader", () => ({
	readWithIndentation: vi.fn(),
	readWithSlice: vi.fn(),
}))

const fsPromises = await import("fs/promises")
const mockedFsReadFile = vi.mocked(fsPromises.readFile)
const mockedFsStat = vi.mocked(fsPromises.stat)
const mockedReadWithSlice = vi.mocked(readWithSlice)

interface AskResult {
	response: string
	text?: string
	images?: string[]
}

interface MockTask {
	cwd: string
	api: { getModel: () => { info: { supportsImages: boolean } } }
	consecutiveMistakeCount: number
	didToolFailInCurrentTurn: boolean
	didRejectTool: boolean
	activeToolContexts: Map<string, { toolCallId: string; didReject: boolean }>
	ask: ReturnType<typeof vi.fn>
	say: ReturnType<typeof vi.fn>
	sayAndCreateMissingParamError: ReturnType<typeof vi.fn>
	recordToolError: ReturnType<typeof vi.fn>
	rooIgnoreController: { validateAccess: () => boolean }
	fileContextTracker: { trackFileContext: () => Promise<void> }
	providerRef: { deref: () => { getState: () => Promise<Record<string, number>> } }
}

function createMockTask(askImplementations: ((callIndex: number) => Promise<AskResult>) | undefined): MockTask {
	let askCall = 0
	return {
		cwd: "/test/workspace",
		api: { getModel: () => ({ info: { supportsImages: false } }) },
		consecutiveMistakeCount: 0,
		didToolFailInCurrentTurn: false,
		didRejectTool: false,
		activeToolContexts: new Map([["test-tool-call-id", { toolCallId: "test-tool-call-id", didReject: false }]]),
		ask: vi.fn().mockImplementation(() => {
			const callIndex = askCall++
			if (!askImplementations) {
				return Promise.resolve({ response: "yesButtonClicked" } satisfies AskResult)
			}
			return askImplementations(callIndex)
		}),
		say: vi.fn().mockResolvedValue(undefined),
		sayAndCreateMissingParamError: vi.fn().mockResolvedValue("Missing required parameter: files"),
		recordToolError: vi.fn(),
		rooIgnoreController: { validateAccess: () => true },
		fileContextTracker: { trackFileContext: () => Promise.resolve() },
		providerRef: { deref: () => ({ getState: () => Promise.resolve({}) }) },
	}
}

function createMockCallbacks() {
	return {
		pushToolResult: vi.fn(),
		toolCallId: "test-tool-call-id",
		askApproval: vi.fn(),
		handleError: vi.fn(),
	}
}

const originalWorkspaceFolders = vscode.workspace.workspaceFolders

function setWorkspaceFolders(folders: readonly { uri: { fsPath: string } }[] | undefined) {
	Object.defineProperty(vscode.workspace, "workspaceFolders", { value: folders, configurable: true, writable: true })
}

describe("ReadFileTool legacy multi-file completion contract", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		setWorkspaceFolders([{ uri: { fsPath: path.resolve("/test/workspace") } }])
		mockedFsStat.mockResolvedValue({ isDirectory: () => false } as unknown as Awaited<
			ReturnType<typeof fsPromises.stat>
		>)
		mockedFsReadFile.mockResolvedValue(Buffer.from("file content"))
		mockedReadWithSlice.mockReturnValue({
			content: "1 | file content",
			returnedLines: 1,
			totalLines: 1,
			wasTruncated: false,
			includedRanges: [[1, 1]],
		})
	})

	afterEach(() => {
		setWorkspaceFolders(originalWorkspaceFolders)
	})

	it("all approvals: pushes the combined result exactly once", async () => {
		const mockTask = createMockTask(undefined)
		const callbacks = createMockCallbacks()

		await readFileTool.execute(
			{ files: [{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }] } as unknown as Parameters<
				typeof readFileTool.execute
			>[0],
			mockTask as unknown as Task,
			callbacks,
		)

		expect(mockTask.ask).toHaveBeenCalledTimes(3)
		expect(callbacks.pushToolResult).toHaveBeenCalledTimes(1)
		const result = callbacks.pushToolResult.mock.calls[0][0] as string
		expect(result).toContain("File: a.ts")
		expect(result).toContain("File: b.ts")
		expect(result).toContain("File: c.ts")
	})

	it("superseded ask on a later file: still pushes the completion callback exactly once", async () => {
		// File 1 approves; file 2's ask is superseded mid-sequence (the
		// in-tree trigger: Task.ask throws AskIgnoredError when a newer
		// message takes over lastMessageTs while the ask waits).
		const mockTask = createMockTask((callIndex) =>
			callIndex === 0
				? Promise.resolve({ response: "yesButtonClicked" } satisfies AskResult)
				: Promise.reject(new AskIgnoredError("superseded")),
		)
		const callbacks = createMockCallbacks()

		await readFileTool.execute(
			{ files: [{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }] } as unknown as Parameters<
				typeof readFileTool.execute
			>[0],
			mockTask as unknown as Task,
			callbacks,
		)

		expect(callbacks.pushToolResult).toHaveBeenCalledTimes(1)
		const result = callbacks.pushToolResult.mock.calls[0][0] as string
		expect(result).toContain("File: a.ts")
	})

	it.each([
		["superseded on the first file", new AskIgnoredError("superseded")],
		["aborted ask on the first file", new Error("[RooCode#ask] task 1.0 aborted")],
	])("%s: sequence still completes with an error result", async (_name, rejection) => {
		const mockTask = createMockTask(() => Promise.reject(rejection))
		const callbacks = createMockCallbacks()

		await readFileTool.execute(
			{ files: [{ path: "a.ts" }, { path: "b.ts" }] } as unknown as Parameters<typeof readFileTool.execute>[0],
			mockTask as unknown as Task,
			callbacks,
		)

		expect(callbacks.pushToolResult).toHaveBeenCalledTimes(1)
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Error"))
	})

	it("executes without rejecting for every ask outcome pattern", async () => {
		const patterns: AskResult[] = [
			{ response: "yesButtonClicked" },
			{ response: "noButtonClicked" },
			{ response: "objectResponse", text: "{}" },
		]
		const mockTask = createMockTask((callIndex) => Promise.resolve(patterns[callIndex % patterns.length]))
		const callbacks = createMockCallbacks()

		await expect(
			readFileTool.execute(
				{ files: [{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }] } as unknown as Parameters<
					typeof readFileTool.execute
				>[0],
				mockTask as unknown as Task,
				callbacks,
			),
		).resolves.toBeUndefined()

		expect(callbacks.pushToolResult).toHaveBeenCalledTimes(1)
	})
})
