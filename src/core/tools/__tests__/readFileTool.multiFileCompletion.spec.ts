/**
 * Multi-file (legacy format) read completion contract.
 *
 * Failure sentence: a multi-file read sequence stalls instead of
 * completing, so the task appears hung with no completion callback.
 *
 * Invariant: a legacy multi-file read_file execution pushes its
 * pushToolResult completion callback exactly once - even when the task
 * layer rejects a mid-sequence await (AskIgnoredError "superseded", task
 * abort) - so the main loop's tool-result wait can always resolve. The
 * outer catch's error say is non-interactive, so it never supersedes a
 * newer pending approval (PR 2878 round 2, thread 4815431138).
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

vi.mock("fs/promises", () => ({
	readFile: vi.fn(),
	stat: vi.fn(),
}))

vi.mock("isbinaryfile", () => ({
	// Resolves false: an undefined return would make .catch throw before the
	// text-read branch and silently route every file through the inner catch.
	isBinaryFile: vi.fn().mockResolvedValue(false),
}))

const fsPromises = await import("fs/promises")
const mockedFsReadFile = vi.mocked(fsPromises.readFile)
const mockedFsStat = vi.mocked(fsPromises.stat)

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

/**
 * Single cast site for the partial Task double (thread 4815431131). The
 * legacy read path touches cwd, api, consecutiveMistakeCount,
 * didToolFailInCurrentTurn, didRejectTool, activeToolContexts, ask, say,
 * sayAndCreateMissingParamError, recordToolError, rooIgnoreController,
 * fileContextTracker and providerRef - exactly the MockTask members.
 */
function asTask(mock: MockTask): Task {
	return mock as unknown as Task
}

/**
 * Single cast site for the legacy `files` array form (thread 4815431131):
 * the array form predates the typed per-mode parameter union, so the
 * compiler cannot name it. All tests here exercise the legacy path.
 */
function legacyArgs(files: { path: string }[]): Parameters<typeof readFileTool.execute>[0] {
	return { files } as unknown as Parameters<typeof readFileTool.execute>[0]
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
		// fs.Stats members beyond isDirectory are not modeled; the read path
		// only asks isDirectory, hence this one commented double assertion.
		mockedFsStat.mockResolvedValue({ isDirectory: () => false } as unknown as Awaited<
			ReturnType<typeof fsPromises.stat>
		>)
		// executeLegacy reads with utf8, so the fixture is the string the
		// real reader splits on - the real readWithSlice runs unmocked
		// (thread 4815431127).
		mockedFsReadFile.mockResolvedValue("file content")
	})

	afterEach(() => {
		setWorkspaceFolders(originalWorkspaceFolders)
	})

	it("all approvals: pushes the combined result exactly once with real reader content", async () => {
		const mockTask = createMockTask(undefined)
		const callbacks = createMockCallbacks()

		await readFileTool.execute(
			legacyArgs([{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }]),
			asTask(mockTask),
			callbacks,
		)

		expect(mockTask.ask).toHaveBeenCalledTimes(3)
		expect(callbacks.pushToolResult).toHaveBeenCalledTimes(1)
		const result = callbacks.pushToolResult.mock.calls[0][0] as string
		expect(result).toContain("File: a.ts")
		expect(result).toContain("File: b.ts")
		expect(result).toContain("File: c.ts")
		// The real readWithSlice line-numbers the fixture text.
		expect(result).toContain("file content")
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
			legacyArgs([{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }]),
			asTask(mockTask),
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

		await readFileTool.execute(legacyArgs([{ path: "a.ts" }, { path: "b.ts" }]), asTask(mockTask), callbacks)

		expect(callbacks.pushToolResult).toHaveBeenCalledTimes(1)
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Error"))
	})

	it("does not complete while the second ask is pending, then pushes the full error contract", async () => {
		let releaseSecondAsk: (reason: AskIgnoredError) => void = () => {}
		const mockTask = createMockTask((callIndex) => {
			if (callIndex === 0) {
				return Promise.resolve({ response: "yesButtonClicked" } satisfies AskResult)
			}
			return new Promise<AskResult>((_resolve, reject) => {
				releaseSecondAsk = reject
			})
		})
		const callbacks = createMockCallbacks()

		const execution = readFileTool.execute(
			legacyArgs([{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }]),
			asTask(mockTask),
			callbacks,
		)

		// The second ask is issued and waits: no completion yet, and the
		// third file is never reached (thread 4815431133).
		await vi.waitFor(() => expect(mockTask.ask).toHaveBeenCalledTimes(2))
		expect(callbacks.pushToolResult).not.toHaveBeenCalled()
		expect(mockedFsReadFile).toHaveBeenCalledTimes(1)

		releaseSecondAsk(new AskIgnoredError("superseded"))
		await expect(execution).resolves.toBeUndefined()

		expect(callbacks.pushToolResult).toHaveBeenCalledTimes(1)
		const result = callbacks.pushToolResult.mock.calls[0][0] as string
		expect(result).toContain("File: a.ts")
		expect(result).toContain("file content")
		expect(result).toContain("Error reading remaining files")
		expect(mockTask.didToolFailInCurrentTurn).toBe(true)
		expect(mockTask.ask).toHaveBeenCalledTimes(2)
	})

	it.each([
		["superseded ask", new AskIgnoredError("superseded") as Error],
		["aborted ask", new Error("[RooCode#ask] task 1.0 aborted")],
	])(
		"outer catch error say is non-interactive so it cannot supersede a pending approval (%s)",
		async (_name, rejection) => {
			const mockTask = createMockTask(() => Promise.reject(rejection))
			const callbacks = createMockCallbacks()

			await readFileTool.execute(legacyArgs([{ path: "a.ts" }, { path: "b.ts" }]), asTask(mockTask), callbacks)

			expect(callbacks.pushToolResult).toHaveBeenCalledTimes(1)
			expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Error"))
			expect(mockTask.say).toHaveBeenCalledWith(
				"error",
				expect.stringContaining("Error reading files:"),
				undefined,
				undefined,
				undefined,
				undefined,
				{ isNonInteractive: true },
			)
		},
	)

	it("still completes when the outer error notification itself is rejected", async () => {
		const mockTask = createMockTask(() => Promise.reject(new AskIgnoredError("superseded")))
		mockTask.say.mockImplementation((type: string) =>
			type === "error" ? Promise.reject(new AskIgnoredError("superseded")) : Promise.resolve(undefined),
		)
		const callbacks = createMockCallbacks()

		await readFileTool.execute(legacyArgs([{ path: "a.ts" }, { path: "b.ts" }]), asTask(mockTask), callbacks)

		// The .catch on the error say absorbs its rejection; the sequence
		// still pushes its one completion (thread 4815431133, error case).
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
				legacyArgs([{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }]),
				asTask(mockTask),
				callbacks,
			),
		).resolves.toBeUndefined()

		expect(callbacks.pushToolResult).toHaveBeenCalledTimes(1)
		// Assert the entries themselves: the approved file carries the real
		// reader content, both denied files carry the denial status (thread
		// 4815431133 follow-up on the response matrix).
		const result = callbacks.pushToolResult.mock.calls[0][0] as string
		expect(result).toContain("File: a.ts")
		expect(result).toContain("file content")
		expect(result.match(/Status: Denied by user/g)).toStrictEqual([
			"Status: Denied by user",
			"Status: Denied by user",
		])
		expect(mockTask.say).toHaveBeenCalledWith("user_feedback", "{}", undefined)
	})
})
