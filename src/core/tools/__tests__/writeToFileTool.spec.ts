import * as vscode from "vscode"
import fs from "fs/promises"
import os from "os"
import * as path from "path"

import { RooCodeEventName } from "@roo-code/types"
import type { MockedFunction } from "vitest"

import { fileExistsAtPath, createDirectoriesForFile } from "../../../utils/fs"
import { isPathOutsideWorkspace } from "../../../utils/pathUtils"
import { getReadablePath } from "../../../utils/path"
import { unescapeHtmlEntities } from "../../../utils/text-normalization"
import { everyLineHasLineNumbers, stripLineNumbers } from "../../../integrations/misc/extract-text"
import { DiffViewProvider } from "../../../integrations/editor/DiffViewProvider"
import { ToolUse, ToolResponse, AskApproval, HandleError, PushToolResult } from "../../../shared/tools"
import { writeToFileTool } from "../WriteToFileTool"

vi.mock("path", async () => {
	const originalPath = await vi.importActual("path")
	return {
		...originalPath,
		resolve: vi.fn().mockImplementation((...args) => {
			// On Windows, use backslashes; on Unix, use forward slashes
			const separator = process.platform === "win32" ? "\\" : "/"
			return args.join(separator)
		}),
	}
})

vi.mock("delay", () => ({
	default: vi.fn(),
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockResolvedValue(false),
	createDirectoriesForFile: vi.fn().mockResolvedValue([]),
}))

vi.mock("../../prompts/responses", () => ({
	formatResponse: {
		toolError: vi.fn((msg) => `Error: ${msg}`),
		rooIgnoreError: vi.fn((path) => `Access denied: ${path}`),
		createPrettyPatch: vi.fn(() => "mock-diff"),
	},
}))

vi.mock("../../../utils/pathUtils", () => ({
	isPathOutsideWorkspace: vi.fn().mockReturnValue(false),
}))

vi.mock("../../../utils/path", () => ({
	getReadablePath: vi.fn().mockReturnValue("test/path.txt"),
	// The real DiffViewProvider compares file system paths while closing tabs; the late-open test
	// below is the only consumer, and a plain case-insensitive compare is all that path matching is
	// used for there.
	arePathsEqual: vi.fn((a: string, b: string) => String(a).toLowerCase() === String(b).toLowerCase()),
}))

vi.mock("../../../utils/text-normalization", () => ({
	unescapeHtmlEntities: vi.fn().mockImplementation((content) => {
		return content
	}),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	everyLineHasLineNumbers: vi.fn().mockReturnValue(false),
	stripLineNumbers: vi.fn().mockImplementation((content) => {
		return content
	}),
	addLineNumbers: vi.fn().mockImplementation((content: string) => {
		return content
			.split("\n")
			.map((line: string, i: number) => `${i + 1} | ${line}`)
			.join("\n")
	}),
}))

// The members beyond showWarningMessage/openExternal/Uri.parse exist for the one test below that
// drives the real DiffViewProvider through open(); no other test in this file reads them, and they
// are doubles, not a partial extension host.
vi.mock("vscode", () => ({
	window: {
		showWarningMessage: vi.fn().mockResolvedValue(undefined),
		showTextDocument: vi.fn().mockResolvedValue(undefined),
		createTextEditorDecorationType: vi.fn(() => ({ dispose: vi.fn() })),
		visibleTextEditors: [],
		tabGroups: {
			all: [],
			close: vi.fn().mockResolvedValue(true),
			activeTabGroup: { activeTab: undefined },
		},
		onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
		onDidChangeTextEditorSelection: vi.fn(() => ({ dispose: vi.fn() })),
		onDidChangeTextEditorVisibleRanges: vi.fn(() => ({ dispose: vi.fn() })),
		onDidChangeVisibleTextEditors: vi.fn(() => ({ dispose: vi.fn() })),
	},
	workspace: {
		textDocuments: [],
		applyEdit: vi.fn().mockResolvedValue(true),
		openTextDocument: vi.fn().mockResolvedValue({}),
		onDidOpenTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
	},
	commands: {
		executeCommand: vi.fn().mockResolvedValue(undefined),
	},
	languages: {
		getDiagnostics: vi.fn(() => []),
	},
	env: {
		openExternal: vi.fn(),
	},
	Position: class {
		constructor(
			public line: number,
			public character: number,
		) {}
	},
	Range: class {
		constructor(
			public start: unknown,
			public end: unknown,
		) {}
	},
	Selection: class {
		constructor(
			public anchor: unknown,
			public active: unknown,
		) {}
	},
	WorkspaceEdit: class {
		replace() {}
		delete() {}
	},
	TextEditorSelectionChangeKind: { Keyboard: 1, Mouse: 2, Command: 3 },
	TabInputText: class {},
	TabInputTextDiff: class {},
	ViewColumn: { One: 1 },
	Uri: {
		parse: vi.fn(),
		file: vi.fn((p: string) => ({ fsPath: p, scheme: "file" })),
	},
}))

vi.mock("../../ignore/RooIgnoreController", () => ({
	RooIgnoreController: class {
		initialize() {
			return Promise.resolve()
		}
		validateAccess() {
			return true
		}
	},
}))

describe("writeToFileTool", () => {
	// Test data
	const testFilePath = "test/file.txt"
	const absoluteFilePath = process.platform === "win32" ? "C:\\test\\file.txt" : "/test/file.txt"
	const testContent = "Line 1\nLine 2\nLine 3"
	const testContentWithMarkdown = "```javascript\nLine 1\nLine 2\n```"

	// The exact payload handlePartial() streams as the partial `tool` ask for the default
	// test scenario (new file, readable path, in-workspace, not write-protected).
	// finalizePartialToolAsk() no-ops on a text mismatch, so finalize assertions must
	// match this exactly: a weaker matcher (e.g. expect.any(String), which a relPath also
	// satisfies) would pass a mutant that passes the wrong text and leaves the spinner stuck.
	const expectedPartialToolMessage = JSON.stringify({
		tool: "newFileCreated",
		path: "test/path.txt",
		content: testContent,
		isOutsideWorkspace: false,
		isProtected: false,
	})

	// Mocked functions with correct types
	const mockedFileExistsAtPath = fileExistsAtPath as MockedFunction<typeof fileExistsAtPath>
	const mockedCreateDirectoriesForFile = createDirectoriesForFile as MockedFunction<typeof createDirectoriesForFile>
	const mockedIsPathOutsideWorkspace = isPathOutsideWorkspace as MockedFunction<typeof isPathOutsideWorkspace>
	const mockedGetReadablePath = getReadablePath as MockedFunction<typeof getReadablePath>
	const mockedUnescapeHtmlEntities = unescapeHtmlEntities as MockedFunction<typeof unescapeHtmlEntities>
	const mockedEveryLineHasLineNumbers = everyLineHasLineNumbers as MockedFunction<typeof everyLineHasLineNumbers>
	const mockedStripLineNumbers = stripLineNumbers as MockedFunction<typeof stripLineNumbers>
	const mockedPathResolve = path.resolve as MockedFunction<typeof path.resolve>

	const mockCline: any = {}
	let mockAskApproval: ReturnType<typeof vi.fn<AskApproval>>
	let mockHandleError: ReturnType<typeof vi.fn<HandleError>>
	let mockPushToolResult: ReturnType<typeof vi.fn<PushToolResult>>
	let toolResult: ToolResponse | undefined

	beforeEach(() => {
		vi.clearAllMocks()
		writeToFileTool.resetPartialState()

		mockedPathResolve.mockReturnValue(absoluteFilePath)
		mockedFileExistsAtPath.mockResolvedValue(false)
		// vi.clearAllMocks() keeps the last mock implementation; reset the factory default here
		// so no test depends on declaration order or an earlier test's rejection.
		mockedCreateDirectoriesForFile.mockResolvedValue([])
		mockedIsPathOutsideWorkspace.mockReturnValue(false)
		mockedGetReadablePath.mockReturnValue("test/path.txt")
		mockedUnescapeHtmlEntities.mockImplementation((content) => {
			return content
		})
		mockedEveryLineHasLineNumbers.mockReturnValue(false)
		mockedStripLineNumbers.mockImplementation((content) => {
			return content
		})

		mockCline.taskId = "task-1"
		mockCline.instanceId = "instance-1"
		mockCline.cwd = "/"
		mockCline.consecutiveMistakeCount = 0
		mockCline.didEditFile = false
		mockCline.diffStrategy = undefined
		mockCline.providerRef = {
			deref: vi.fn().mockReturnValue({
				getState: vi.fn().mockResolvedValue({
					diagnosticsEnabled: true,
					writeDelayMs: 1000,
				}),
			}),
		}
		mockCline.rooIgnoreController = {
			validateAccess: vi.fn().mockReturnValue(true),
		}
		mockCline.diffViewProvider = {
			editType: undefined,
			isEditing: false,
			originalContent: "",
			open: vi.fn().mockResolvedValue(undefined),
			update: vi.fn().mockResolvedValue(undefined),
			reset: vi.fn().mockResolvedValue(undefined),
			revertChanges: vi.fn().mockResolvedValue(undefined),
			discardUnapprovedStream: vi.fn().mockResolvedValue(undefined),
			saveDirectly: vi.fn().mockResolvedValue(undefined),
			saveChanges: vi.fn().mockResolvedValue({
				newProblemsMessage: "",
				userEdits: null,
				finalContent: "final content",
			}),
			scrollToFirstDiff: vi.fn(),
			updateDiagnosticSettings: vi.fn(),
			pushToolWriteResult: vi.fn().mockImplementation(async function (
				this: any,
				task: any,
				_cwd: string,
				isNewFile: boolean,
			) {
				// Simulate the behavior of pushToolWriteResult
				if (this.userEdits) {
					await task.say(
						"user_feedback_diff",
						JSON.stringify({
							tool: isNewFile ? "newFileCreated" : "editedExistingFile",
							path: "test/path.txt",
							diff: this.userEdits,
						}),
					)
				}
				return "Tool result message"
			}),
		}
		// The task owns the diff-view release: an abandoned stream joins the release the task already started
		// instead of running a second rollback over the same buffer. This double mirrors that owner - the
		// same memo and the same failure record - so the discard and reset order assertions below keep
		// observing the mechanism that actually ran.
		mockCline.diffReversionPromise = undefined
		mockCline.diffReversionFailed = false
		mockCline.claimDiscardOnlyDiffViewRelease = vi.fn(async (failureLogContext?: string) => {
			if (!mockCline.diffReversionPromise) {
				// Ungated, like the real claim: the discard guards itself when nothing is open, and the stream
				// contract is that it runs before the provider reset.
				mockCline.diffReversionPromise = mockCline.diffViewProvider
					.discardUnapprovedStream()
					.catch((error: unknown) => {
						mockCline.diffReversionFailed = true
						console.error(failureLogContext ?? "Error releasing the unapproved diff view:", error)
					})
			}
			await mockCline.diffReversionPromise
			return !mockCline.diffReversionFailed
		})
		mockCline.api = {
			getModel: vi.fn().mockReturnValue({ id: "claude-3" }),
		}
		mockCline.fileContextTracker = {
			trackFileContext: vi.fn().mockResolvedValue(undefined),
		}
		mockCline.say = vi.fn().mockResolvedValue(undefined)
		mockCline.ask = vi.fn().mockResolvedValue(undefined)
		mockCline.once = vi.fn()
		mockCline.off = vi.fn()
		mockCline.finalizePartialToolAsk = vi.fn().mockResolvedValue(undefined)
		mockCline.recordToolError = vi.fn()
		mockCline.sayAndCreateMissingParamError = vi.fn().mockResolvedValue("Missing param error")
		mockCline.processQueuedMessages = vi.fn()

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockHandleError = vi.fn().mockResolvedValue(undefined)

		toolResult = undefined
	})

	/**
	 * Helper function to execute the write file tool with different parameters
	 */
	async function executeWriteFileTool(
		params: Partial<ToolUse["params"]> = {},
		options: {
			fileExists?: boolean
			isPartial?: boolean
			accessAllowed?: boolean
		} = {},
	): Promise<ToolResponse | undefined> {
		// Configure mocks based on test scenario
		const fileExists = options.fileExists ?? false
		const isPartial = options.isPartial ?? false
		const accessAllowed = options.accessAllowed ?? true

		mockedFileExistsAtPath.mockResolvedValue(fileExists)
		mockCline.rooIgnoreController.validateAccess.mockReturnValue(accessAllowed)

		// Create a tool use object
		const toolUse: ToolUse = {
			type: "tool_use",
			name: "write_to_file",
			params: {
				path: testFilePath,
				content: testContent,
				...params,
			},
			nativeArgs: {
				// The missing-parameter tests inject `undefined` where
				// NativeToolArgs["write_to_file"] declares `string`, so one assertion through
				// unknown is what models the malformed payload - no `any` needed.
				path: Object.prototype.hasOwnProperty.call(params, "path") ? params.path : testFilePath,
				content: Object.prototype.hasOwnProperty.call(params, "content") ? params.content : testContent,
			} as unknown as ToolUse<"write_to_file">["nativeArgs"],
			partial: isPartial,
		}

		mockPushToolResult = vi.fn((result: ToolResponse) => {
			toolResult = result
		})

		await writeToFileTool.handle(mockCline, toolUse as ToolUse<"write_to_file">, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		return toolResult
	}

	describe("access control", () => {
		it("validates and allows access when rooIgnoreController permits", async () => {
			await executeWriteFileTool({}, { accessAllowed: true })

			expect(mockCline.rooIgnoreController.validateAccess).toHaveBeenCalledWith(testFilePath)
			expect(mockCline.diffViewProvider.open).toHaveBeenCalledWith(testFilePath)
		})

		it("finalizes the partial ask and clears per-task state when rooignore denies access", async () => {
			// handlePartial() has no rooignore guard, so streaming deltas for a denied path
			// still create a partial `tool` ask (partial: true) and open the diff view before
			// execute() reaches the access check. The denial must clean up all of that:
			// finalize the partial ask (spinner does not stick), revert the diff document so a
			// user save cannot persist the denied content, reset the diff view (reset failures
			// swallowed), and clear the per-task stream state (abort listener + entries).
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				let abortCleanup: (() => void) | undefined
				mockCline.once.mockImplementation((event: RooCodeEventName, listener: () => void) => {
					if (event === RooCodeEventName.TaskAborted) {
						abortCleanup = listener
					}
					return mockCline
				})
				// Record the relative order of discardUnapprovedStream() and reset(): vitest mocks expose
				// no invocationCallOrder, so the ordering assertion uses this sequence.
				const diffViewCallOrder: string[] = []
				mockCline.diffViewProvider.discardUnapprovedStream.mockImplementation(async () => {
					diffViewCallOrder.push("revert")
				})
				mockCline.diffViewProvider.reset.mockImplementation(async () => {
					diffViewCallOrder.push("reset")
					throw new Error("reset failed")
				})

				// Stream two deltas so the path stabilizes: handlePartial registers the abort
				// cleanup and opens the partial ask + diff view for the (soon denied) path.
				await executeWriteFileTool({}, { fileExists: false, isPartial: true })
				await executeWriteFileTool({}, { fileExists: false, isPartial: true })
				expect(mockCline.ask).toHaveBeenCalledTimes(1)
				expect(mockCline.diffViewProvider.open).toHaveBeenCalledTimes(1)
				expect(abortCleanup).toBeTypeOf("function")

				// The completed block now reaches the access check, which denies the path.
				await executeWriteFileTool({}, { fileExists: false, accessAllowed: false })

				expect(mockCline.say).toHaveBeenCalledWith("rooignore_error", testFilePath)
				// The denial finalizes without a text match: any open partial tool ask is closed.
				expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledWith(undefined)
				// The denied write's streamed content must be reverted from the diff document
				// BEFORE reset() clears the state discardUnapprovedStream() relies on.
				expect(diffViewCallOrder).toEqual(["revert", "reset"])
				expect(mockHandleError).not.toHaveBeenCalled()
				expect(consoleErrorSpy).toHaveBeenCalledWith(
					"Error resetting write_to_file diff view:",
					expect.any(Error),
				)
				expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, abortCleanup)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})
	})

	describe("missing-parameter early-return cleanup", () => {
		// handlePartial() has no missing-parameter guard: two partial streaming calls
		// stabilize the path and open the partial `tool` ask + diff view. This establishes
		// the "partial ask is open" precondition for the missing-parameter branches below.
		async function streamPartialAsk() {
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockCline.ask).toHaveBeenCalledTimes(1)
		}

		it("finalizes the partial ask when content is missing after partial streaming", async () => {
			// Streaming deltas create a partial `tool` ask (partial: true), then the completed
			// payload is missing `content`. The missing-parameter branch must finalize the ask
			// (the spinner must not stick) and still perform the same diff-view revert / reset
			// and per-task-state cleanup as the other early-return paths.
			// Record the relative order of discardUnapprovedStream() and reset(): vitest mocks expose
			// no invocationCallOrder, so the ordering assertion uses this sequence. The
			// revert mock awaits a deferred so the test proves the branch AWAITs
			// discardUnapprovedStream() before reset(): with the revert still pending, reset() must
			// not have run yet.
			const diffViewCallOrder: string[] = []
			let resolveRevert: () => void = () => {}
			const revertDeferred = new Promise<void>((resolve) => {
				resolveRevert = resolve
			})
			mockCline.diffViewProvider.discardUnapprovedStream.mockImplementation(async () => {
				diffViewCallOrder.push("revert")
				await revertDeferred
			})
			mockCline.diffViewProvider.reset.mockImplementation(async () => {
				diffViewCallOrder.push("reset")
			})
			let abortCleanup: (() => void) | undefined
			mockCline.once.mockImplementation((event: RooCodeEventName, listener: () => void) => {
				if (event === RooCodeEventName.TaskAborted) {
					abortCleanup = listener
				}
				return mockCline
			})
			await streamPartialAsk()

			// The missing-parameter branch awaits discardUnapprovedStream() before reset(): with the
			// deferred revert still pending, reset() must not have run yet.
			const executePromise = executeWriteFileTool({ content: undefined }, { fileExists: false })
			await new Promise<void>((resolve) => setTimeout(resolve, 0))

			expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.reset).not.toHaveBeenCalled()

			resolveRevert()
			await executePromise

			expect(mockCline.sayAndCreateMissingParamError).toHaveBeenCalledWith("write_to_file", "content")
			// The missing-parameter path finalizes without a text match: any open partial ask is closed.
			expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledWith(undefined)
			// The streamed content of the failed write must be reverted from the diff
			// document before reset() clears the state discardUnapprovedStream() relies on.
			expect(diffViewCallOrder).toEqual(["revert", "reset"])
			expect(mockHandleError).not.toHaveBeenCalled()
			// The per-task stream state must be gone, not just the diff view: the entry and its
			// TaskAborted listener would otherwise live for the rest of the task.
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
			expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, abortCleanup)
		})

		it("finalizes the partial ask when path is missing after partial streaming", async () => {
			// Same scenario with the `path` field missing: the missing-`path` branch must run
			// the identical partial-ask + diff-view + per-task-state cleanup. As in the
			// content-missing test above, the revert mock awaits a deferred so the test
			// proves the branch AWAITs discardUnapprovedStream() before reset(): with the revert
			// still pending, reset() must not have run yet.
			const diffViewCallOrder: string[] = []
			let resolveRevert: () => void = () => {}
			const revertDeferred = new Promise<void>((resolve) => {
				resolveRevert = resolve
			})
			mockCline.diffViewProvider.discardUnapprovedStream.mockImplementation(async () => {
				diffViewCallOrder.push("revert")
				await revertDeferred
			})
			mockCline.diffViewProvider.reset.mockImplementation(async () => {
				diffViewCallOrder.push("reset")
			})
			let abortCleanup: (() => void) | undefined
			mockCline.once.mockImplementation((event: RooCodeEventName, listener: () => void) => {
				if (event === RooCodeEventName.TaskAborted) {
					abortCleanup = listener
				}
				return mockCline
			})
			await streamPartialAsk()

			// The missing-parameter branch awaits discardUnapprovedStream() before reset(): with the
			// deferred revert still pending, reset() must not have run yet.
			const executePromise = executeWriteFileTool({ path: undefined }, { fileExists: false })
			await new Promise<void>((resolve) => setTimeout(resolve, 0))

			expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.reset).not.toHaveBeenCalled()

			resolveRevert()
			await executePromise

			expect(mockCline.sayAndCreateMissingParamError).toHaveBeenCalledWith("write_to_file", "path")
			expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledWith(undefined)
			// The diff document must be reverted before reset() clears the state
			// discardUnapprovedStream() relies on.
			expect(diffViewCallOrder).toEqual(["revert", "reset"])
			expect(mockHandleError).not.toHaveBeenCalled()
			// The per-task stream state must be gone, not just the diff view: the entry and its
			// TaskAborted listener would otherwise live for the rest of the task.
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
			expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, abortCleanup)
		})
	})

	describe("abandoned-stream teardown (presenter missing-nativeArgs guard)", () => {
		it("releases the per-task stream state when the finalized block never reaches handle()", async () => {
			// Streaming JSON that never parses: Task marks the block complete with nativeArgs
			// undefined, presentAssistantMessage pushes the error tool_result and breaks, so
			// neither execute()'s finally nor onParameterParseFailure() runs. The presenter
			// routes the abandoned block here instead; without it the entry, the TaskAborted
			// listener and the streamed diff view survive into the next API request.
			let abortCleanup: (() => void) | undefined
			mockCline.once.mockImplementation((event: RooCodeEventName, listener: () => void) => {
				if (event === RooCodeEventName.TaskAborted) {
					abortCleanup = listener
				}
				return mockCline
			})
			const diffViewCallOrder: string[] = []
			mockCline.diffViewProvider.discardUnapprovedStream = vi.fn(async () => {
				diffViewCallOrder.push("discard")
			})
			mockCline.diffViewProvider.revertChanges.mockImplementation(async () => {
				diffViewCallOrder.push("revert")
			})
			mockCline.diffViewProvider.reset.mockImplementation(async () => {
				diffViewCallOrder.push("reset")
			})

			// Two deltas stabilize the path: the entry, the listener, the partial ask and the
			// diff view all exist before the block is finalized.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(1)
			expect(abortCleanup).toBeTypeOf("function")

			await writeToFileTool.teardownAbandonedStream(mockCline)

			// The streamed content is reverted before the view is reset, and the state is gone.
			// A new-file stream was never approved: the buffer must be discarded rather than
			// reverted, because revertChanges() would SAVE the partial content before deleting
			// the file. The view is still reset and the state released.
			expect(diffViewCallOrder).toEqual(["discard", "reset"])
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
			expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, abortCleanup)
			// The partial `tool` ask the deltas opened is finalized: this exit bypasses
			// handle()/execute(), so nothing else closes it and the webview spinner would keep
			// running for a call already reported as failed.
			expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledTimes(1)
			// The malformed call itself is not re-reported (the guard already emitted the
			// tool_result), and a successful rollback has no hazard to surface.
			expect(mockHandleError).not.toHaveBeenCalled()
			expect(mockCline.sayAndCreateMissingParamError).not.toHaveBeenCalled()
			expect(mockCline.say).not.toHaveBeenCalledWith("error", expect.stringContaining("could not be restored"))
		})

		it("reports the rollback hazard when the streamed content cannot be reverted", async () => {
			// Same contract as cleanupFailedPartialStream: the state is still released, but the
			// user has to see that the editor may still hold unapproved content.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(1)
			mockCline.diffViewProvider.discardUnapprovedStream = vi.fn(async () => {
				throw new Error("discard failed")
			})

			await writeToFileTool.teardownAbandonedStream(mockCline)

			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalled()
			expect(mockCline.say).toHaveBeenCalledWith("error", expect.stringContaining("could not be restored"))
		})

		it("discards a modify teardown too, because revertChanges() would save it", async () => {
			// revertChanges() restores the original content and SAVES it. For a stream the user
			// never approved that is a write they never asked for - and for a rooignore-denied
			// path a write the policy forbids - so both edit types take the in-memory discard.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			mockCline.diffViewProvider.editType = "modify"
			mockCline.diffViewProvider.discardUnapprovedStream = vi.fn().mockResolvedValue(undefined)
			mockCline.diffViewProvider.revertChanges.mockClear()

			await writeToFileTool.teardownAbandonedStream(mockCline)

			expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		})

		it("stops before touching the diff view when the stream state is released during an in-flight await", async () => {
			// A cancellation while task.ask() is in flight runs the TaskAborted teardown. The
			// delta that was already in flight must not then re-open the diff view for a task
			// the user cancelled - that resurrects the state the teardown just released.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(1)
			mockCline.diffViewProvider.open.mockClear()
			mockCline.diffViewProvider.update.mockClear()
			mockCline.ask.mockImplementation(async () => {
				writeToFileTool.clearTaskState(mockCline)
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.update).not.toHaveBeenCalled()
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		})

		it("stops before updating the diff view when the task is cancelled while open() is in flight", async () => {
			// open() is the first provider await after the ask. If TaskAborted lands while
			// it is in flight, the teardown has already released this task's stream state
			// (and may have reverted or closed this very view), so the in-flight delta must
			// not stream partial content into a view for a task the user cancelled.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(1)
			expect(mockCline.diffViewProvider.open).toHaveBeenCalledTimes(1)
			mockCline.diffViewProvider.open.mockClear()
			mockCline.diffViewProvider.update.mockClear()
			mockCline.diffViewProvider.open.mockImplementationOnce(async () => {
				writeToFileTool.clearTaskState(mockCline)
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(mockCline.diffViewProvider.open).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.update).not.toHaveBeenCalled()
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		})

		it("waits for the task's own discard instead of starting a second one when the abort lands during update()", async () => {
			// The view update() streams into already existed when the TaskAborted teardown ran, so
			// that teardown owns it. Without a re-check after the await the continuation returns as
			// if it still owned a live stream; with an independent discard it would roll the same
			// buffer back twice and report the hazard twice.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(1)
			mockCline.diffViewProvider.isEditing = true
			mockCline.diffViewProvider.update.mockClear()
			mockCline.diffViewProvider.discardUnapprovedStream.mockClear()
			mockCline.diffViewProvider.revertChanges.mockClear()
			mockCline.diffViewProvider.reset.mockClear()
			mockCline.waitForDiffReversion = vi.fn().mockResolvedValue(undefined)
			// The cancellation lands inside update(), the last provider await of the delta.
			mockCline.diffViewProvider.update.mockImplementationOnce(async () => {
				writeToFileTool.clearTaskState(mockCline)
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(mockCline.diffViewProvider.update).toHaveBeenCalledTimes(1)
			// Single owner: the continuation waits for the discard the disposal already started.
			expect(mockCline.waitForDiffReversion).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.discardUnapprovedStream).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			// It still drops the provider references the released stream points at.
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalledTimes(1)
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		})
		it("discards the diff view that open() publishes after the stream state was released", async () => {
			// The TaskAborted teardown can only release the view that existed when it ran. When open()
			// completes AFTER the release it publishes a view nobody owns any more: for a create that
			// is the placeholder plus the directories open() wrote to disk, and execute() never runs
			// for a cancelled stream, so nothing else would ever remove them.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			mockCline.diffViewProvider.open.mockClear()
			mockCline.diffViewProvider.update.mockClear()
			mockCline.diffViewProvider.discardUnapprovedStream.mockClear()
			mockCline.diffViewProvider.revertChanges.mockClear()
			mockCline.diffViewProvider.reset.mockClear()
			// open() is only called when no view is open yet, so the flag starts clear and open()
			// itself publishes the view - the real ordering, where the cancellation lands inside the
			// window open() is in flight.
			mockCline.diffViewProvider.isEditing = false
			mockCline.diffViewProvider.open.mockImplementationOnce(async () => {
				// What a create's open() publishes before it ever assigns the editor: the directories it made
				// and the empty placeholder. The late cleanup below gates on these, not on the editing flag.
				mockCline.diffViewProvider["createdDirs"] = ["mock-dir"]
				mockCline.diffViewProvider["placeholderPath"] = "mock-file"
				mockCline.diffViewProvider.isEditing = true
				writeToFileTool.clearTaskState(mockCline)
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(mockCline.diffViewProvider.update).not.toHaveBeenCalled()
			// The delta that lost the race owns the view open() just published, and releasing it must
			// never go through revertChanges(): that saves.
			expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalledTimes(1)
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		})
		it("reclaims the placeholder and directories an in-flight open published with no editor and no editing flag", async () => {
			// The ask: the late cleanup must not skip what open() published. open() creates the directories and
			// the empty placeholder BEFORE it assigns the editor, so an open that lands after the cancellation
			// release can leave them behind with isEditing never set, and execute() never runs for a cancelled
			// stream, so nothing else would ever remove them.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			mockCline.diffViewProvider.open.mockClear()
			mockCline.diffViewProvider.discardUnapprovedStream.mockClear()
			mockCline.diffViewProvider.revertChanges.mockClear()
			mockCline.diffViewProvider.reset.mockClear()
			mockCline.say.mockClear()
			mockCline.diffViewProvider.isEditing = false
			// The artifacts the in-flight open published, with no editor and no editing flag.
			mockCline.diffViewProvider["createdDirs"] = ["mock-dir"]
			mockCline.diffViewProvider["placeholderPath"] = "mock-file"
			mockCline.diffViewProvider["activeDiffEditor"] = undefined
			mockCline.diffViewProvider.open.mockImplementationOnce(async () => {
				// The cancellation teardown ran inside the window open() was in flight, which is what clears
				// the stream state out from under the delta.
				writeToFileTool.clearTaskState(mockCline)
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			// The late cleanup read what open published instead of the editing flag, and reclaimed it once.
			expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalledTimes(1)
			// A clean release reports no hazard.
			expect(mockCline.say).not.toHaveBeenCalled()
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		})

		it("reclaims the diff view an in-flight open published as only the placeholder file", async () => {
			// Single-artifact case: the all-three test above passes even if two of the presence check's three operands
			// stop working, because any one truthy field is enough to run the cleanup. Each of the three artifacts needs
			// its own case so that the placeholder path alone is what the gate is actually reading.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			mockCline.diffViewProvider.open.mockClear()
			mockCline.diffViewProvider.discardUnapprovedStream.mockClear()
			mockCline.diffViewProvider.revertChanges.mockClear()
			mockCline.diffViewProvider.reset.mockClear()
			mockCline.say.mockClear()
			mockCline.diffViewProvider.isEditing = false
			mockCline.diffViewProvider["placeholderPath"] = "mock-file"
			mockCline.diffViewProvider["activeDiffEditor"] = undefined
			mockCline.diffViewProvider["createdDirs"] = []
			mockCline.diffViewProvider.open.mockImplementationOnce(async () => {
				// The cancellation teardown ran inside the window open() was in flight, which is what clears
				// the stream state out from under the delta.
				writeToFileTool.clearTaskState(mockCline)
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalledTimes(1)
			expect(mockCline.say).not.toHaveBeenCalled()
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		})

		it("reclaims the diff view an in-flight open published as only the diff editor", async () => {
			// Single-artifact case: the all-three test above passes even if two of the presence check's three operands
			// stop working, because any one truthy field is enough to run the cleanup. Each of the three artifacts needs
			// its own case so that the editor reference alone is what the gate is actually reading.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			mockCline.diffViewProvider.open.mockClear()
			mockCline.diffViewProvider.discardUnapprovedStream.mockClear()
			mockCline.diffViewProvider.revertChanges.mockClear()
			mockCline.diffViewProvider.reset.mockClear()
			mockCline.say.mockClear()
			mockCline.diffViewProvider.isEditing = false
			mockCline.diffViewProvider["placeholderPath"] = undefined
			mockCline.diffViewProvider["activeDiffEditor"] = { hide: vi.fn() }
			mockCline.diffViewProvider["createdDirs"] = []
			mockCline.diffViewProvider.open.mockImplementationOnce(async () => {
				// The cancellation teardown ran inside the window open() was in flight, which is what clears
				// the stream state out from under the delta.
				writeToFileTool.clearTaskState(mockCline)
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalledTimes(1)
			expect(mockCline.say).not.toHaveBeenCalled()
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		})

		it("reclaims the diff view an in-flight open published as only the directories it created", async () => {
			// Single-artifact case: the all-three test above passes even if two of the presence check's three operands
			// stop working, because any one truthy field is enough to run the cleanup. Each of the three artifacts needs
			// its own case so that the created-directories list alone is what the gate is actually reading.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			mockCline.diffViewProvider.open.mockClear()
			mockCline.diffViewProvider.discardUnapprovedStream.mockClear()
			mockCline.diffViewProvider.revertChanges.mockClear()
			mockCline.diffViewProvider.reset.mockClear()
			mockCline.say.mockClear()
			mockCline.diffViewProvider.isEditing = false
			mockCline.diffViewProvider["placeholderPath"] = undefined
			mockCline.diffViewProvider["activeDiffEditor"] = undefined
			mockCline.diffViewProvider["createdDirs"] = ["mock-dir"]
			mockCline.diffViewProvider.open.mockImplementationOnce(async () => {
				// The cancellation teardown ran inside the window open() was in flight, which is what clears
				// the stream state out from under the delta.
				writeToFileTool.clearTaskState(mockCline)
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalledTimes(1)
			expect(mockCline.say).not.toHaveBeenCalled()
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		})

		it("reclaims nothing when an in-flight open published no artifact at all", async () => {
			// Control on top of the three single-artifact cases: with nothing published the cleanup must stay out of the
			// way, and it must stay out of the way without reading a length off a field the provider double does not
			// carry. The three fields are deleted rather than set to undefined, because the real DiffViewProvider
			// declares them as fields that may hold nothing at all (placeholderPath is optional, and a double that
			// never went through open() has no such property), which is what the optional chain is there for.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			mockCline.diffViewProvider.open.mockClear()
			mockCline.diffViewProvider.discardUnapprovedStream.mockClear()
			mockCline.diffViewProvider.revertChanges.mockClear()
			mockCline.diffViewProvider.reset.mockClear()
			mockCline.say.mockClear()
			mockCline.diffViewProvider.isEditing = false
			Reflect.deleteProperty(mockCline.diffViewProvider, "placeholderPath")
			Reflect.deleteProperty(mockCline.diffViewProvider, "activeDiffEditor")
			Reflect.deleteProperty(mockCline.diffViewProvider, "createdDirs")
			mockCline.diffViewProvider.open.mockImplementationOnce(async () => {
				// The cancellation teardown ran inside the window open() was in flight, which is what clears
				// the stream state out from under the delta.
				writeToFileTool.clearTaskState(mockCline)
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(mockCline.diffViewProvider.discardUnapprovedStream).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.reset).not.toHaveBeenCalled()
			expect(mockCline.say).not.toHaveBeenCalled()
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		})

		it("leaves no listener, controller or editor behind when a cancelled stream races a real open()", async () => {
			// The second test the review asks for, at the tool layer. The provider is the real
			// DiffViewProvider over a real temporary directory, the tool calls the real open(), and the
			// placeholder is a real file. Only the innermost openDiffEditor() is deferred, because a real
			// diff document needs the extension host, and the editor handed back afterwards is a structural
			// double: this is a real call path over doubles, not a real extension host.
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-late-open-"))
			const relPath = "late-open.txt"
			const absolutePath = path.join(tempDir, relPath)
			try {
				// The shared setup pins path.resolve to one fixed path; the real provider needs the
				// temporary directory instead, so restore the plain join behaviour for this test.
				mockedPathResolve.mockImplementation((...args: string[]) => args.join(path.sep))
				const provider = new DiffViewProvider(tempDir, mockCline)
				mockCline.diffViewProvider = provider
				let editorCallStarted = false
				let handOverEditor: (editor: vscode.TextEditor) => void = () => {}
				const pendingEditorCall = new Promise<vscode.TextEditor>((resolve) => {
					handOverEditor = resolve
				})
				// Bracket access rather than a cast: openDiffEditor is private, and deferring it is the
				// only way to hold open() inside the await the cancellation is racing. The flag is set on
				// entry: open() has already written the placeholder by then, so the flag - not isEditing,
				// which open() sets eight lines earlier - is what proves the call is parked.
				provider["openDiffEditor"] = async () => {
					editorCallStarted = true
					return pendingEditorCall
				}

				const running = executeWriteFileTool({ path: relPath }, { fileExists: false })
				for (let tick = 0; tick < 200 && !editorCallStarted; tick++) {
					await new Promise((resolve) => setTimeout(resolve, 0))
				}
				expect(editorCallStarted).toBe(true)

				// The tool is inside open() and parked on the deferred editor call. The placeholder is a
				// real empty file in the real directory, and nothing has been published yet.
				expect(provider.isEditing).toBe(true)
				expect(await fs.readFile(absolutePath, "utf-8")).toBe("")
				expect(vscode.window.onDidChangeTextEditorSelection).not.toHaveBeenCalled()

				// The release the abort path performs while open() is still parked.
				await provider.discardUnapprovedStream()
				handOverEditor({
					document: { uri: { scheme: "file", fsPath: absolutePath }, isDirty: false, lineCount: 0 },
				} as unknown as vscode.TextEditor)
				await running

				// Nothing survived the late publish: no listener was registered, no decoration type was
				// created, the editor reference is gone, and the streaming session is closed.
				expect(vscode.window.onDidChangeActiveTextEditor).not.toHaveBeenCalled()
				expect(vscode.window.onDidChangeTextEditorSelection).not.toHaveBeenCalled()
				expect(vscode.window.onDidChangeTextEditorVisibleRanges).not.toHaveBeenCalled()
				expect(vscode.window.createTextEditorDecorationType).not.toHaveBeenCalled()
				expect(provider["activeDiffEditor"]).toBeUndefined()
				expect(provider["activeLineController"]).toBeUndefined()
				expect(provider["fadedOverlayController"]).toBeUndefined()
				expect(provider["deferredScrollTimer"]).toBeUndefined()
				expect(provider.isEditing).toBe(false)
				// The discard removed the real placeholder open() wrote, so nothing of this aborted
				// session is left on disk either.
				const placeholderState = await fs.readFile(absolutePath, "utf-8").then(
					() => "present",
					// The cast reads the error code off a rejected fs call, the same way the provider reads
					// it at the unlink site it replaces.
					(error: unknown) =>
						(error as NodeJS.ErrnoException)?.code === "ENOENT" ? "removed" : "other error",
				)
				expect(placeholderState).toBe("removed")
				expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
			} finally {
				await fs.rm(tempDir, { recursive: true, force: true })
			}
		})

		it("does not roll back twice when a released stream is observed a second time", async () => {
			// Idempotency: the discard is a no-op once reset() has cleared the provider, so a second
			// observation of the same release cannot roll back again or report a hazard that never
			// happened. reset() is what clears isEditing, which is the guard's only input.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			mockCline.diffViewProvider.open.mockClear()
			mockCline.diffViewProvider.discardUnapprovedStream.mockClear()
			// Bound to the real cleanup instead of to clearing this test performs by hand. The double keeps its
			// editor and filesystem boundaries - no editor is installed, so the discard never reaches the buffer
			// and tab work - and the field clearing a second observation depends on is the clearing
			// DiffViewProvider.discardUnapprovedStream() itself performs. Take a clear out of that method and
			// this row stops passing, which is what the double's own clearing could not do.
			mockCline.diffViewProvider.discardUnapprovedStream.mockImplementation(async () => {
				await DiffViewProvider.prototype.discardUnapprovedStream.call(mockCline.diffViewProvider)
			})
			mockCline.diffViewProvider.reset.mockClear()
			mockCline.say.mockClear()
			mockCline.diffViewProvider.isEditing = false
			mockCline.diffViewProvider.reset.mockImplementation(async () => {
				mockCline.diffViewProvider.isEditing = false
			})
			mockCline.diffViewProvider.open.mockImplementationOnce(async () => {
				// Same: what a create's open() publishes before the editor lands. The first cleanup reclaims these,
				// and reclaiming them is what leaves nothing for the second observation.
				mockCline.diffViewProvider["createdDirs"] = ["mock-dir"]
				mockCline.diffViewProvider["placeholderPath"] = "mock-file"
				// A real open() also knows which file it opened and in which workspace - the constructor and
				// open() publish both before any cleanup can run - and the production cleanup resolves the
				// path it is about to remove from them, so the double carries them for it.
				mockCline.diffViewProvider["relPath"] = "mock-file"
				mockCline.diffViewProvider["cwd"] = process.cwd()
				mockCline.diffViewProvider.isEditing = true
				writeToFileTool.clearTaskState(mockCline)
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			// A later settle observes the same release with nothing left to release.
			await writeToFileTool["discardDiffViewOpenedAfterRelease"](mockCline)

			expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
			expect(mockCline.say).not.toHaveBeenCalled()
		})
		it("does not finalize the ask or roll back twice when open() rejects after a cancellation", async () => {
			// A cancellation during open() releases the stream state through the TaskAborted
			// teardown (which also reverts or closes this diff view) AND rejects the call in
			// flight. The catch used to mark the released state failed, finalize the ask and run
			// the failed-stream cleanup again - a second rollback and a fresh ask row for a task
			// the user already cancelled.
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(1)
			mockCline.diffViewProvider.open.mockClear()
			mockCline.diffViewProvider.update.mockClear()
			mockCline.diffViewProvider.revertChanges.mockClear()
			mockCline.diffViewProvider.discardUnapprovedStream.mockClear()
			mockCline.ask.mockClear()
			mockCline.finalizePartialToolAsk.mockClear()
			mockCline.diffViewProvider.open.mockImplementationOnce(async () => {
				writeToFileTool.clearTaskState(mockCline)
				throw new Error("EACCES: permission denied, open mock-file")
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(mockCline.diffViewProvider.update).not.toHaveBeenCalled()
			// Only the partial ask this delta issued: no finalize on top of it. Asserted on the
			// finalize mock itself - finalizePartialToolAskAfterFailure() calls finalizePartialToolAsk,
			// not ask(), so the ask count alone cannot see a regression there.
			expect(mockCline.ask).toHaveBeenCalledTimes(1)
			expect(mockCline.finalizePartialToolAsk).not.toHaveBeenCalled()
			// The teardown that already ran owns the rollback: no second one from the catch.
			expect(mockCline.diffViewProvider.discardUnapprovedStream).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		})
		it("does nothing when the task has no stream state to release", async () => {
			await writeToFileTool.teardownAbandonedStream(mockCline)
			// The guard comes first: no delta registered state, so there is no ask it could have
			// opened either - finalizing here would close an unrelated partial ask.
			expect(mockCline.finalizePartialToolAsk).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.reset).not.toHaveBeenCalled()
			expect(mockCline.off).not.toHaveBeenCalled()
		})
	})

	describe("file existence detection", () => {
		it.skipIf(process.platform === "win32")("detects existing file and sets editType to modify", async () => {
			await executeWriteFileTool({}, { fileExists: true })

			expect(mockedFileExistsAtPath).toHaveBeenCalledWith(absoluteFilePath)
			expect(mockCline.diffViewProvider.editType).toBe("modify")
		})

		it.skipIf(process.platform === "win32")("detects new file and sets editType to create", async () => {
			await executeWriteFileTool({}, { fileExists: false })

			expect(mockedFileExistsAtPath).toHaveBeenCalledWith(absoluteFilePath)
			expect(mockCline.diffViewProvider.editType).toBe("create")
		})

		it("uses cached editType without filesystem check", async () => {
			mockCline.diffViewProvider.editType = "modify"

			await executeWriteFileTool({})

			expect(mockedFileExistsAtPath).not.toHaveBeenCalled()
		})
	})

	describe("directory creation for new files", () => {
		it.skipIf(process.platform === "win32")(
			"creates parent directories early when file does not exist (execute)",
			async () => {
				await executeWriteFileTool({}, { fileExists: false })

				expect(mockedCreateDirectoriesForFile).toHaveBeenCalledWith(absoluteFilePath)
			},
		)

		it.skipIf(process.platform === "win32")(
			"does not create directories in handlePartial -- only execute() creates them",
			async () => {
				// First call - path not yet stabilized, early return
				await executeWriteFileTool({}, { fileExists: false, isPartial: true })
				expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()

				// Second call with same path - path stabilized, handlePartial runs but
				// must NOT call createDirectoriesForFile (directory creation belongs in execute)
				await executeWriteFileTool({}, { fileExists: false, isPartial: true })
				expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
			},
		)

		it("does not create directories when file exists", async () => {
			await executeWriteFileTool({}, { fileExists: true })

			expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
		})

		it("does not create directories when editType is cached as modify", async () => {
			mockCline.diffViewProvider.editType = "modify"

			await executeWriteFileTool({})

			expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
		})

		it.skipIf(process.platform === "win32")("creates directories when editType is cached as create", async () => {
			mockCline.diffViewProvider.editType = "create"

			await executeWriteFileTool({})

			expect(mockedCreateDirectoriesForFile).toHaveBeenCalledWith(absoluteFilePath)
		})
	})

	describe("content preprocessing", () => {
		it("removes markdown code block markers from content", async () => {
			await executeWriteFileTool({ content: testContentWithMarkdown })

			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith("Line 1\nLine 2", true)
		})

		it("passes through empty content unchanged", async () => {
			await executeWriteFileTool({ content: "" })

			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith("", true)
		})

		it("unescapes HTML entities for non-Claude models", async () => {
			mockCline.api.getModel.mockReturnValue({ id: "gpt-4" })

			await executeWriteFileTool({ content: "&lt;test&gt;" })

			expect(mockedUnescapeHtmlEntities).toHaveBeenCalledWith("&lt;test&gt;")
		})

		it("skips HTML unescaping for Claude models", async () => {
			mockCline.api.getModel.mockReturnValue({ id: "claude-3" })

			await executeWriteFileTool({ content: "&lt;test&gt;" })

			expect(mockedUnescapeHtmlEntities).not.toHaveBeenCalled()
		})

		it("strips line numbers from numbered content", async () => {
			const contentWithLineNumbers = "1 | line one\n2 | line two"
			mockedEveryLineHasLineNumbers.mockReturnValue(true)
			mockedStripLineNumbers.mockReturnValue("line one\nline two")

			await executeWriteFileTool({ content: contentWithLineNumbers })

			expect(mockedEveryLineHasLineNumbers).toHaveBeenCalledWith(contentWithLineNumbers)
			expect(mockedStripLineNumbers).toHaveBeenCalledWith(contentWithLineNumbers)
			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith("line one\nline two", true)
		})
	})

	describe("file operations", () => {
		it("successfully creates new files with full workflow", async () => {
			await executeWriteFileTool({}, { fileExists: false })

			expect(mockCline.consecutiveMistakeCount).toBe(0)
			expect(mockCline.diffViewProvider.open).toHaveBeenCalledWith(testFilePath)
			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith(testContent, true)
			expect(mockAskApproval).toHaveBeenCalled()
			expect(mockCline.diffViewProvider.saveChanges).toHaveBeenCalled()
			expect(mockCline.fileContextTracker.trackFileContext).toHaveBeenCalledWith(testFilePath, "roo_edited")
			expect(mockCline.didEditFile).toBe(true)
		})

		it("processes files outside workspace boundary", async () => {
			mockedIsPathOutsideWorkspace.mockReturnValue(true)

			await executeWriteFileTool({})

			expect(mockedIsPathOutsideWorkspace).toHaveBeenCalled()
		})

		it("processes files with large content", async () => {
			const largeContent = "Line\n".repeat(10000)
			await executeWriteFileTool({ content: largeContent })

			// Should process normally without issues
			expect(mockCline.consecutiveMistakeCount).toBe(0)
		})

		it("does not report a successful write as failed when final diff reset rejects", async () => {
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				mockCline.diffViewProvider.reset.mockRejectedValue(new Error("reset failed"))

				await executeWriteFileTool({}, { fileExists: false })

				expect(mockHandleError).not.toHaveBeenCalled()
				expect(mockPushToolResult).toHaveBeenCalledWith("Tool result message")
				expect(mockCline.didEditFile).toBe(true)
				expect(consoleErrorSpy).toHaveBeenCalledWith(
					"Error resetting write_to_file diff view:",
					expect.any(Error),
				)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})
	})

	describe("partial block handling", () => {
		it("returns early when path is missing in partial block", async () => {
			await executeWriteFileTool({ path: undefined }, { isPartial: true })

			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
		})

		it("returns early when content is undefined in partial block", async () => {
			await executeWriteFileTool({ content: undefined }, { isPartial: true })

			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
		})

		it("streams content updates during partial execution after path stabilizes", async () => {
			// First call - path not yet stabilized, early return (no file operations)
			await executeWriteFileTool({}, { isPartial: true })
			expect(mockCline.ask).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()

			// Second call with same path - path is now stabilized, file operations proceed
			await executeWriteFileTool({}, { isPartial: true })
			expect(mockCline.ask).toHaveBeenCalled()
			expect(mockCline.diffViewProvider.open).toHaveBeenCalledWith(testFilePath)
			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith(testContent, false)
		})
		it("does not share path stabilization between tasks with the same path", async () => {
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockCline.ask).not.toHaveBeenCalled()

			mockCline.taskId = "task-2"
			mockCline.instanceId = "instance-2"
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockCline.ask).not.toHaveBeenCalled()

			mockCline.taskId = "task-1"
			mockCline.instanceId = "instance-1"
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockCline.ask).toHaveBeenCalledTimes(1)

			mockCline.taskId = "task-2"
			mockCline.instanceId = "instance-2"
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockCline.ask).toHaveBeenCalledTimes(2)
		})

		it("cleans per-task partial state when the task aborts before execute finalization", async () => {
			let abortCleanup: (() => void) | undefined
			mockCline.once.mockImplementation((event: RooCodeEventName, listener: () => void) => {
				if (event === RooCodeEventName.TaskAborted) {
					abortCleanup = listener
				}
				return mockCline
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockCline.ask).toHaveBeenCalledTimes(1)
			expect(mockCline.once).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, expect.any(Function))

			abortCleanup?.()
			expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, abortCleanup)

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockCline.ask).toHaveBeenCalledTimes(1)

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockCline.ask).toHaveBeenCalledTimes(2)
		})

		it("does not treat a changed path between deltas as stabilized", async () => {
			// Delta 1 streams "alpha.txt"; delta 2 streams "beta.txt" for the same task. The path changed
			// between deltas, so it must not count as stabilized and no partial `tool` ask may be issued for
			// the still-changing second path.
			await executeWriteFileTool({ path: "alpha.txt" }, { isPartial: true })
			await executeWriteFileTool({ path: "beta.txt" }, { isPartial: true })

			expect(mockCline.ask).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
		})

		it("does not issue a partial ask when content is undefined after path stabilization", async () => {
			// Delta 1 stabilizes the path. Delta 2 repeats it but carries no content yet: the
			// `newContent === undefined` clause must short-circuit the ask even though the path itself has
			// stabilized.
			await executeWriteFileTool({}, { isPartial: true })
			await executeWriteFileTool({ content: undefined }, { isPartial: true })

			expect(mockCline.ask).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.update).not.toHaveBeenCalled()
		})

		it("does not reopen an already open diff view during streaming", async () => {
			// The diff view is already open for this task (isEditing). A stabilized delta must still update
			// the streamed content but must not call open() again -- reopening would discard the view's
			// current state.
			mockCline.diffViewProvider.isEditing = true

			await executeWriteFileTool({}, { isPartial: true })
			await executeWriteFileTool({}, { isPartial: true })

			expect(mockCline.ask).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith(testContent, false)
		})

		it("logs the streaming diff view failure with the write_to_file context", async () => {
			// The catch arm logs a context-specific message before swallowing the error (execute() reports
			// the authoritative one). The message must keep the write_to_file context so the log is
			// actionable.
			mockCline.diffViewProvider.open.mockRejectedValue(new Error("EACCES: permission denied"))
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await executeWriteFileTool({}, { isPartial: true })
				await executeWriteFileTool({}, { isPartial: true })

				expect(consoleErrorSpy).toHaveBeenCalledWith(
					"Error streaming write_to_file diff view:",
					expect.anything(),
				)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("reports the captured streaming error instead of the parse error when the final block fails to parse, and clears the per-task state", async () => {
			// A streaming delta fails with a filesystem error (streamFailed + streamError are
			// captured). The final block then arrives without nativeArgs, so execute() never
			// runs: the parse-failure teardown boundary must report the original filesystem
			// error under the "writing file" context (not the incidental parse error) and tear
			// down the per-task state, so the next write_to_file stream in this task is not
			// blocked by the stale streamFailed guard and no abort listener leaks.
			const fsError = new Error("EACCES: permission denied")
			mockCline.diffViewProvider.open.mockRejectedValue(fsError)
			// Capture the abort listener of the state created by the first deltas: it is the
			// exact reference that the parse-failure teardown must detach.
			let abortListener: (() => void) | undefined
			mockCline.once.mockImplementation((event: RooCodeEventName, listener: () => void) => {
				if (event === RooCodeEventName.TaskAborted && abortListener === undefined) {
					abortListener = listener
				}
				return mockCline
			})
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await executeWriteFileTool({}, { isPartial: true })
				await executeWriteFileTool({}, { isPartial: true })

				const toolUse: ToolUse = {
					type: "tool_use",
					name: "write_to_file",
					params: { path: testFilePath, content: testContent },
					nativeArgs: undefined,
					partial: false,
				}
				await writeToFileTool.handle(mockCline, toolUse as ToolUse<"write_to_file">, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: vi.fn(),
					toolCallId: "toolu_handle_error",
				})

				expect(mockHandleError).toHaveBeenCalledTimes(1)
				expect(mockHandleError).toHaveBeenCalledWith("writing file", fsError)
				expect(mockHandleError).not.toHaveBeenCalledWith(
					expect.stringContaining("parsing write_to_file"),
					expect.anything(),
				)
				// The parse-failure teardown also restores the diff document, but it now joins the release the
				// streaming failure already started instead of rolling the same view back a second time: one
				// discard for the two cleanups, asserted below. Before the claim was routed through the task
				// this read 2 calls, which was the second-owner defect - and reset still runs for both
				// cleanups, because releasing the view and resetting the provider are separate steps.
				expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
				expect(mockCline.diffViewProvider.reset).toHaveBeenCalledTimes(2)
				// Per-task state torn down at this boundary: guard cleared, the exact
				// registered abort listener detached.
				expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
				expect(abortListener).toBeTypeOf("function")
				expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, abortListener)

				// The next stream for the same task must issue a partial ask again (the stale
				// streamFailed guard is gone).
				mockCline.diffViewProvider.open.mockResolvedValue(undefined)
				await executeWriteFileTool({}, { isPartial: true })
				await executeWriteFileTool({}, { isPartial: true })
				expect(mockCline.ask).toHaveBeenCalledTimes(2)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("restores the diff document when the final block fails to parse after successful streaming", async () => {
			// Streaming opened the diff view with unapproved partial content (open and
			// update both succeeded, so no streaming error was captured). The final block
			// then arrives without nativeArgs: execute() never runs, so its error cleanup
			// never fires. The parse-failure teardown must still restore the document
			// (revert before reset) or a user save could persist content the write never
			// completed, and must report the generic parse error (no streaming error to
			// surface instead).
			let abortListener: (() => void) | undefined
			mockCline.once.mockImplementation((event: RooCodeEventName, listener: () => void) => {
				if (event === RooCodeEventName.TaskAborted && abortListener === undefined) {
					abortListener = listener
				}
				return mockCline
			})
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				// Delta 1 - stabilize path; delta 2 - streams the partial content into the
				// diff view (open + update resolve).
				await executeWriteFileTool({}, { isPartial: true })
				await executeWriteFileTool({}, { isPartial: true })
				expect(mockCline.diffViewProvider.open).toHaveBeenCalledTimes(1)
				expect(mockCline.diffViewProvider.update).toHaveBeenCalledTimes(1)

				const toolUse: ToolUse = {
					type: "tool_use",
					name: "write_to_file",
					params: { path: testFilePath, content: testContent },
					nativeArgs: undefined,
					partial: false,
				}
				await writeToFileTool.handle(mockCline, toolUse as ToolUse<"write_to_file">, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: vi.fn(),
					toolCallId: "toolu_parse_error",
				})

				// No streaming error was captured: the generic parse error is reported.
				expect(mockHandleError).toHaveBeenCalledTimes(1)
				expect(mockHandleError).toHaveBeenCalledWith("parsing write_to_file args", expect.any(Error))
				// The diff document is restored by the parse path itself (no streaming
				// failure happened, so this is the only revert + reset in the test).
				expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
				expect(mockCline.diffViewProvider.reset).toHaveBeenCalledTimes(1)
				// Per-task state torn down: guard cleared, exact listener detached.
				expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
				expect(abortListener).toBeTypeOf("function")
				expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, abortListener)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("releases the per-task stream state when provider state rejects during a partial delta", async () => {
			// handlePartial() registers the entry and the TaskAborted listener, then awaits
			// provider.getState(). A rejection there never reaches the diff view or execute(), so
			// nothing else releases what the registration acquired: the entry and its listener would
			// survive for the task's lifetime. The error still has to surface (BaseTool reports it).
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(1)
			mockCline.providerRef.deref.mockReturnValue({
				getState: vi.fn().mockRejectedValue(new Error("provider state unavailable")),
			})

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
			const abortListener = mockCline.once.mock.calls.find(
				([event]: unknown[]) => event === RooCodeEventName.TaskAborted,
			)?.[1]
			expect(abortListener).toBeInstanceOf(Function)
			expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, abortListener)
			expect(mockHandleError).toHaveBeenCalledWith(
				"handling partial write_to_file",
				expect.objectContaining({ message: "provider state unavailable" }),
			)
		})
	})

	describe("path stabilization predicate", () => {
		// The predicate is exercised directly (it is private) because not all of its branches are
		// observable through handlePartial(): an undefined path reaches the same early return either
		// way, so the clause-by-clause behavior must be pinned at the predicate level.
		function makeState(lastSeenPartialPath: string | undefined) {
			return {
				lastSeenPartialPath,
				streamFailed: false,
				streamError: undefined,
				task: mockCline,
				abortCleanup: () => {},
			}
		}

		it("reports a first delta as not stabilized and records the seen path", () => {
			const state = makeState(undefined)

			expect(writeToFileTool["hasPathStabilizedForTask"](state, "a.txt")).toBe(false)
			expect(state.lastSeenPartialPath).toBe("a.txt")
		})

		it("reports a repeated path as stabilized", () => {
			const state = makeState("a.txt")

			expect(writeToFileTool["hasPathStabilizedForTask"](state, "a.txt")).toBe(true)
		})

		it("reports a changed path as not stabilized", () => {
			const state = makeState("a.txt")

			expect(writeToFileTool["hasPathStabilizedForTask"](state, "b.txt")).toBe(false)
			expect(state.lastSeenPartialPath).toBe("b.txt")
		})
	})

	describe("resetPartialState", () => {
		it("resets the base partial path and detaches every task's abort listener", async () => {
			let abortCleanup: (() => void) | undefined
			mockCline.once.mockImplementation((event: RooCodeEventName, listener: () => void) => {
				if (event === RooCodeEventName.TaskAborted) {
					abortCleanup = listener
				}
				return mockCline
			})

			// Seed one per-task state with an abort listener attached.
			await executeWriteFileTool({}, { isPartial: true })
			await executeWriteFileTool({}, { isPartial: true })
			expect(mockCline.ask).toHaveBeenCalledTimes(1)
			expect(abortCleanup).toBeTypeOf("function")

			// The base-class singleton field is reset by super.resetPartialState().
			writeToFileTool["lastSeenPartialPath"] = "stale-path"
			writeToFileTool.resetPartialState()

			expect(writeToFileTool["lastSeenPartialPath"]).toBeUndefined()
			expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, abortCleanup)

			// The per-task map was cleared too: a fresh delta sequence starts un-stabilized, so no
			// second partial ask is issued.
			await executeWriteFileTool({}, { isPartial: true })
			expect(mockCline.ask).toHaveBeenCalledTimes(1)
		})
	})

	describe("user interaction", () => {
		it("reverts changes when user rejects approval", async () => {
			mockAskApproval.mockResolvedValue(false)

			await executeWriteFileTool({})

			expect(mockCline.diffViewProvider.revertChanges).toHaveBeenCalled()
			expect(mockCline.diffViewProvider.saveChanges).not.toHaveBeenCalled()
		})

		it("reports user edits with diff feedback", async () => {
			const userEditsValue = "- old line\n+ new line"
			mockCline.diffViewProvider.saveChanges.mockResolvedValue({
				newProblemsMessage: " with warnings",
				userEdits: userEditsValue,
				finalContent: "modified content",
			})
			// Set the userEdits property on the diffViewProvider mock to simulate user edits
			mockCline.diffViewProvider.userEdits = userEditsValue

			await executeWriteFileTool({}, { fileExists: true })

			expect(mockCline.say).toHaveBeenCalledWith(
				"user_feedback_diff",
				expect.stringContaining("editedExistingFile"),
			)
		})
	})

	describe("error handling", () => {
		it("handles general file operation errors", async () => {
			mockCline.diffViewProvider.open.mockRejectedValue(new Error("General error"))

			await executeWriteFileTool({})

			expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalled()
		})

		it("uses safe reset and clears partial state when path is missing", async () => {
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				let abortCleanup: (() => void) | undefined
				mockCline.once.mockImplementation((event: RooCodeEventName, listener: () => void) => {
					if (event === RooCodeEventName.TaskAborted) {
						abortCleanup = listener
					}
					return mockCline
				})
				mockCline.diffViewProvider.reset.mockRejectedValue(new Error("reset failed"))

				await executeWriteFileTool({}, { isPartial: true })
				await executeWriteFileTool({ path: "" })

				expect(mockCline.recordToolError).toHaveBeenCalledWith("write_to_file")
				expect(mockPushToolResult).toHaveBeenCalledWith("Missing param error")
				expect(mockHandleError).not.toHaveBeenCalled()
				expect(consoleErrorSpy).toHaveBeenCalledWith(
					"Error resetting write_to_file diff view:",
					expect.any(Error),
				)
				expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, abortCleanup)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("uses safe reset and clears partial state when content is missing", async () => {
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				let abortCleanup: (() => void) | undefined
				mockCline.once.mockImplementation((event: RooCodeEventName, listener: () => void) => {
					if (event === RooCodeEventName.TaskAborted) {
						abortCleanup = listener
					}
					return mockCline
				})
				mockCline.diffViewProvider.reset.mockRejectedValue(new Error("reset failed"))

				await executeWriteFileTool({}, { isPartial: true })
				await executeWriteFileTool({ content: undefined })

				expect(mockCline.recordToolError).toHaveBeenCalledWith("write_to_file")
				expect(mockPushToolResult).toHaveBeenCalledWith("Missing param error")
				expect(mockHandleError).not.toHaveBeenCalled()
				expect(consoleErrorSpy).toHaveBeenCalledWith(
					"Error resetting write_to_file diff view:",
					expect.any(Error),
				)
				expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, abortCleanup)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("swallows partial streaming errors instead of surfacing a duplicate error bubble", async () => {
			// The same filesystem operation is retried in execute() once the block completes,
			// and that authoritative non-partial path reports the error to the user. Surfacing
			// it during streaming too would show the same error twice, so handlePartial must NOT
			// route streaming errors through handleError.
			mockCline.diffViewProvider.open.mockRejectedValue(new Error("Open failed"))

			// First call - path not yet stabilized, no error yet
			await executeWriteFileTool({}, { isPartial: true })
			expect(mockHandleError).not.toHaveBeenCalled()

			// Second call with same path - path is now stabilized, error occurs but is swallowed
			await executeWriteFileTool({}, { isPartial: true })
			expect(mockHandleError).not.toHaveBeenCalled()
		})

		it("finalizes partial tool message and resets diff view when handlePartial open() fails", async () => {
			// Regression test: when diffViewProvider.open() throws during streaming (e.g. EACCES/EROFS
			// on a read-only path), the partial tool ask created at the top of handlePartial leaves the
			// UI spinner stuck. handlePartial must finalize the partial message and reset the diff view,
			// and must NOT surface a duplicate error (execute() reports the authoritative one).
			mockCline.diffViewProvider.open.mockRejectedValue(
				Object.assign(new Error("EACCES: permission denied, open '/ro/test.py'"), { code: "EACCES" }),
			)
			// Record the relative order of discardUnapprovedStream() and reset() (vitest mocks expose
			// no invocationCallOrder).
			const diffViewCallOrder: string[] = []
			mockCline.diffViewProvider.discardUnapprovedStream.mockImplementation(async () => {
				diffViewCallOrder.push("revert")
			})
			mockCline.diffViewProvider.reset.mockImplementation(async () => {
				diffViewCallOrder.push("reset")
			})

			// First call - path not yet stabilized
			await executeWriteFileTool({}, { isPartial: true })
			expect(mockCline.finalizePartialToolAsk).not.toHaveBeenCalled()

			// Second call - path stabilized, open() rejects
			await executeWriteFileTool({}, { isPartial: true })

			// Exact streamed payload: finalizePartialToolAsk() no-ops on a text mismatch, so
			// a wrong argument (e.g. relPath) would leave the spinner stuck.
			expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledWith(expectedPartialToolMessage)
			// The failed write's streamed content must be reverted before reset() clears the
			// state discardUnapprovedStream() relies on.
			expect(diffViewCallOrder).toEqual(["revert", "reset"])
			expect(mockHandleError).not.toHaveBeenCalled()
		})

		it("finalizes partial tool message and resets diff view when handlePartial update() fails", async () => {
			// Same regression as above but for the streaming update() call failing after open() succeeds.
			mockCline.diffViewProvider.update.mockRejectedValue(
				Object.assign(new Error("EROFS: read-only file system, write '/ro/test.py'"), { code: "EROFS" }),
			)
			// Record the relative order of discardUnapprovedStream() and reset() (vitest mocks expose
			// no invocationCallOrder).
			const diffViewCallOrder: string[] = []
			mockCline.diffViewProvider.discardUnapprovedStream.mockImplementation(async () => {
				diffViewCallOrder.push("revert")
			})
			mockCline.diffViewProvider.reset.mockImplementation(async () => {
				diffViewCallOrder.push("reset")
			})

			// First call - path not yet stabilized
			await executeWriteFileTool({}, { isPartial: true })

			// Second call - path stabilized, update() rejects
			await executeWriteFileTool({}, { isPartial: true })

			// Exact streamed payload: finalizePartialToolAsk() no-ops on a text mismatch, so
			// a wrong argument (e.g. relPath) would leave the spinner stuck.
			expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledWith(expectedPartialToolMessage)
			// The failed write's streamed content must be reverted before reset() clears the
			// state discardUnapprovedStream() relies on.
			expect(diffViewCallOrder).toEqual(["revert", "reset"])
			expect(mockHandleError).not.toHaveBeenCalled()
		})

		it("does not spawn a new partial tool message on each streaming delta after a failure", async () => {
			// Regression test: after diffViewProvider.open() throws and the partial message is
			// finalized + diff view reset, the next streaming delta saw a non-partial last message
			// and created a brand new "Zoo wants to edit this file" message -- repeating once per
			// delta. After the fix, partialStreamFailed short-circuits subsequent deltas so only
			// the single initial partial ask is issued.
			mockCline.diffViewProvider.open.mockRejectedValue(
				Object.assign(new Error("EROFS: read-only file system, mkdir '/scratch'"), { code: "EROFS" }),
			)

			// Delta 1 - stabilize path (no ask yet)
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			// Delta 2 - path stabilized, ask issued once, open() fails, stream marked failed
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			// Deltas 3..5 - must be short-circuited, no further asks
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			// Only the single partial ask from delta 2 should have been issued
			expect(mockCline.ask).toHaveBeenCalledTimes(1)
			// open() must not be retried after the first failure
			expect(mockCline.diffViewProvider.open).toHaveBeenCalledTimes(1)
		})

		it("finalizes any open partial tool ask when final args cannot be parsed", async () => {
			// Regression test: a write_to_file block whose final args fail to parse (e.g. the
			// tool call was truncated mid-JSON by the output token limit) never reaches
			// execute(). A streaming delta for that block may already have opened a partial
			// `tool` ask (partial: true) -- BaseTool.handle must finalize it, otherwise the
			// UI spinner stays stuck even though the parse error bubble was shown.
			// Delta 1 - stabilize path (no ask yet)
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			// Delta 2 - path stabilized, partial ask issued once
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockCline.ask).toHaveBeenCalledTimes(1)
			expect(mockCline.finalizePartialToolAsk).not.toHaveBeenCalled()

			// Final block arrives but its native args cannot be parsed, so execute() is skipped.
			const toolUse: ToolUse = {
				type: "tool_use",
				name: "write_to_file",
				params: {
					path: testFilePath,
					content: testContent,
				},
				partial: false,
			}
			await writeToFileTool.handle(mockCline, toolUse as ToolUse<"write_to_file">, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "toolu_finalize_ask",
			})

			// The parse error is still reported, and the open partial ask is finalized first.
			// No argument: BaseTool.handle() calls finalizePartialToolAsk() with no text, so a
			// mutation passing wrong text would leave findLast() unmatched and the spinner
			// stuck. (toHaveBeenCalledWith(undefined) does not match a no-arg call under
			// vitest's matcher semantics: [] is not equal to [undefined].)
			expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledTimes(1)
			expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledWith()
			expect(mockHandleError).toHaveBeenCalledWith("parsing write_to_file args", expect.any(Error))
		})

		it("continues parse failure cleanup when finalizing the partial ask fails", async () => {
			// Pins the .catch arm on task.finalizePartialToolAsk() in BaseTool.handle(): when the
			// final args cannot be parsed and finalizing the open partial ask also fails, the
			// failure must only be logged so the parse error is still reported to the user.
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				mockCline.finalizePartialToolAsk.mockRejectedValue(new Error("finalize failed"))

				// Final block arrives but its native args cannot be parsed, so execute() is skipped.
				const toolUse: ToolUse = {
					type: "tool_use",
					name: "write_to_file",
					params: {
						path: testFilePath,
						content: testContent,
					},
					partial: false,
				}
				await writeToFileTool.handle(mockCline, toolUse as ToolUse<"write_to_file">, {
					askApproval: mockAskApproval,
					handleError: mockHandleError,
					pushToolResult: vi.fn(),
					toolCallId: "toolu_finalize_ask_rejects",
				})

				// Same no-argument contract as the sibling test above: the finalize call in
				// BaseTool.handle() carries no text.
				expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledTimes(1)
				expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledWith()
				expect(consoleErrorSpy).toHaveBeenCalledWith(
					"Error finalizing write_to_file partial tool ask:",
					expect.any(Error),
				)
				// The parse error is still reported despite the failed finalization.
				expect(mockHandleError).toHaveBeenCalledWith("parsing write_to_file args", expect.any(Error))
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("reports a filesystem error only once across the streaming and execute phases", async () => {
			// Regression test for the double-error UX defect: a single write_to_file call to a
			// read-only path failed twice -- once in handlePartial ("handling partial write_to_file")
			// and once in execute() ("writing file"). handlePartial now swallows its error so only
			// the authoritative execute() error is surfaced.
			const erofs = () =>
				Object.assign(new Error("EROFS: read-only file system, mkdir '/scratch'"), { code: "EROFS" })
			mockCline.diffViewProvider.open.mockRejectedValue(erofs())
			mockedCreateDirectoriesForFile.mockRejectedValue(erofs())

			// Streaming phase: stabilize path then fail (swallowed, no handleError)
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			// Final phase: execute() reports the single authoritative error
			await executeWriteFileTool({}, { fileExists: false })

			expect(mockHandleError).toHaveBeenCalledTimes(1)
			expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
		})

		it("does not reset consecutive mistake count when directory creation fails", async () => {
			mockCline.consecutiveMistakeCount = 3
			mockedCreateDirectoriesForFile.mockRejectedValue(
				Object.assign(new Error("EACCES: permission denied, mkdir '/ro'"), { code: "EACCES" }),
			)

			await executeWriteFileTool({}, { fileExists: false })

			expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
			expect(mockCline.consecutiveMistakeCount).toBe(3)
		})

		it("reverts the diff document when the write fails before approval", async () => {
			// Regression test for the dirty-diff leak: streaming already opened the diff view
			// with unapproved content, and the write then failed before the user could approve
			// it. reset() alone left the diff document dirty with the streamed content -- a
			// user save in the editor would persist a write the task never completed. The
			// error path must revert the document (like the approval-denied path does) before
			// resetting the provider state.
			mockedCreateDirectoriesForFile.mockRejectedValue(
				Object.assign(new Error("EACCES: permission denied, mkdir '/ro'"), { code: "EACCES" }),
			)
			// Record the relative order of discardUnapprovedStream() and reset() (vitest mocks expose
			// no invocationCallOrder).
			const diffViewCallOrder: string[] = []
			mockCline.diffViewProvider.discardUnapprovedStream.mockImplementation(async () => {
				diffViewCallOrder.push("revert")
			})
			mockCline.diffViewProvider.reset.mockImplementation(async () => {
				diffViewCallOrder.push("reset")
			})

			// Stream two deltas so the diff view is open with the unapproved content...
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			// ...then the completed block fails before approval
			await executeWriteFileTool({}, { fileExists: false })

			expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
			expect(diffViewCallOrder).toEqual(["revert", "reset"])
		})

		it("continues cleanup when reverting the diff document fails before approval", async () => {
			// Pins the .catch arm on discardUnapprovedStream() in revertDiffChangesBeforeReset(): a failed
			// revert (e.g. the diff view was already closed) must only be logged so the
			// remaining cleanup (diff view reset + per-task state teardown) always completes.
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				let abortCleanup: (() => void) | undefined
				mockCline.once.mockImplementation((event: RooCodeEventName, listener: () => void) => {
					if (event === RooCodeEventName.TaskAborted) {
						abortCleanup = listener
					}
					return mockCline
				})
				mockedCreateDirectoriesForFile.mockRejectedValue(
					Object.assign(new Error("EACCES: permission denied, mkdir '/ro'"), { code: "EACCES" }),
				)
				mockCline.diffViewProvider.discardUnapprovedStream.mockRejectedValue(new Error("revert failed"))

				// Stream two deltas so the diff view opens with the unapproved content...
				await executeWriteFileTool({}, { fileExists: false, isPartial: true })
				await executeWriteFileTool({}, { fileExists: false, isPartial: true })
				// ...then the completed block fails before approval and the revert fails too.
				await executeWriteFileTool({}, { fileExists: false })

				expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
				expect(consoleErrorSpy).toHaveBeenCalledWith(
					"Error releasing the abandoned write_to_file diff view:",
					expect.any(Error),
				)
				// The diff view is still reset and the per-task stream state still torn down.
				expect(mockCline.diffViewProvider.reset).toHaveBeenCalled()
				// The reference that was registered must be the one removed.
				expect(abortCleanup).toBeTypeOf("function")
				expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, abortCleanup)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("keeps approved diff content in the editor when saving fails after approval", async () => {
			// The reverse of the previous test: once the user approved the write, the diff
			// content is their accepted edit. A late failure (e.g. saveChanges rejecting)
			// must NOT revert it -- the document stays dirty so the user can save it manually.
			mockCline.diffViewProvider.saveChanges.mockRejectedValueOnce(new Error("save failed"))

			await executeWriteFileTool({}, { fileExists: false })

			expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
			expect(mockCline.diffViewProvider.saveChanges).toHaveBeenCalled()
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			// With fileExists false the rollback route is discardUnapprovedStream(), so asserting
			// only revertChanges here would pass even if the writeApproved guard were dropped and
			// the approved edit discarded. Assert the route that can actually fire.
			expect(mockCline.diffViewProvider.discardUnapprovedStream).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalled()
		})

		it("continues execute error cleanup when finalizing partial ask fails", async () => {
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				mockedCreateDirectoriesForFile.mockRejectedValue(
					Object.assign(new Error("EACCES: permission denied, mkdir '/ro'"), { code: "EACCES" }),
				)
				mockCline.finalizePartialToolAsk.mockRejectedValue(new Error("finalize failed"))

				await executeWriteFileTool({}, { fileExists: false })

				// The execute error path finalizes without a text match: any open partial
				// tool ask is closed.
				expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledWith(undefined)
				expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
				expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
				expect(mockCline.diffViewProvider.reset).toHaveBeenCalled()
				expect(consoleErrorSpy).toHaveBeenCalledWith(
					"Error finalizing write_to_file partial tool ask:",
					expect.any(Error),
				)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("keeps partial stream failures isolated per task", async () => {
			mockCline.diffViewProvider.open.mockRejectedValueOnce(
				Object.assign(new Error("EROFS: read-only file system, mkdir '/task-a'"), { code: "EROFS" }),
			)

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockCline.ask).toHaveBeenCalledTimes(1)

			mockCline.taskId = "task-2"
			mockCline.instanceId = "instance-2"
			mockCline.diffViewProvider.open.mockResolvedValue(undefined)
			mockCline.diffViewProvider.update.mockResolvedValue(undefined)
			mockCline.diffViewProvider.editType = undefined

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockCline.ask).toHaveBeenCalledTimes(1)

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(mockCline.ask).toHaveBeenCalledTimes(2)
			expect(mockCline.diffViewProvider.open).toHaveBeenCalledTimes(2)
		})

		it("swallows diff view reset errors during partial failure cleanup", async () => {
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				mockCline.diffViewProvider.open.mockRejectedValue(
					Object.assign(new Error("EROFS: read-only file system, mkdir '/scratch'"), { code: "EROFS" }),
				)
				mockCline.diffViewProvider.reset.mockRejectedValue(new Error("reset failed"))

				await executeWriteFileTool({}, { fileExists: false, isPartial: true })
				await executeWriteFileTool({}, { fileExists: false, isPartial: true })

				expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledWith(expectedPartialToolMessage)
				expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
				expect(mockCline.diffViewProvider.reset).toHaveBeenCalled()
				expect(mockHandleError).not.toHaveBeenCalled()
				expect(consoleErrorSpy).toHaveBeenCalledWith(
					"Error resetting write_to_file diff view:",
					expect.any(Error),
				)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("continues partial failure cleanup when finalizing partial ask fails", async () => {
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				mockCline.diffViewProvider.open.mockRejectedValue(
					Object.assign(new Error("EROFS: read-only file system, mkdir '/scratch'"), { code: "EROFS" }),
				)
				mockCline.finalizePartialToolAsk.mockRejectedValue(new Error("finalize failed"))

				await executeWriteFileTool({}, { fileExists: false, isPartial: true })
				await executeWriteFileTool({}, { fileExists: false, isPartial: true })

				expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledWith(expectedPartialToolMessage)
				expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
				expect(mockCline.diffViewProvider.reset).toHaveBeenCalled()
				expect(mockHandleError).not.toHaveBeenCalled()
				expect(consoleErrorSpy).toHaveBeenCalledWith(
					"Error finalizing write_to_file partial tool ask:",
					expect.any(Error),
				)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("EROFS in handlePartial does not stall agent loop -- createDirectoriesForFile is not called", async () => {
			// Regression test: before the fix, createDirectoriesForFile was called in handlePartial
			// with no .catch() guard. An EROFS throw escaped to BaseTool.handle(), which called
			// handleError but did not set didRejectTool/didAlreadyUseTool, so the advancement gate
			// in presentAssistantMessage was never reached and the agent loop stalled permanently.
			// After the fix the call is removed entirely -- handlePartial never touches the filesystem.
			mockedCreateDirectoriesForFile.mockRejectedValue(
				Object.assign(new Error("EROFS: read-only file system, mkdir '/scratch'"), { code: "EROFS" }),
			)

			// First call -- path not yet stabilized, returns early
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockHandleError).not.toHaveBeenCalled()

			// Second call -- path stabilized; createDirectoriesForFile must NOT be called from
			// handlePartial, so the mock rejection must not trigger and handleError must not be called
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
			expect(mockHandleError).not.toHaveBeenCalled()
		})

		it("EROFS in execute() routes through handleError with cleanup rather than escaping unhandled", async () => {
			// Regression test: before the fix, createDirectoriesForFile in execute() sat outside
			// the try block (lines 70-74), so an EROFS error escaped the catch at line 188 entirely.
			// After the fix the call is inside the try block, so filesystem errors are caught and
			// routed through handleError with proper diffViewProvider.reset() cleanup.
			mockedCreateDirectoriesForFile.mockRejectedValue(
				Object.assign(new Error("EROFS: read-only file system, mkdir '/scratch'"), { code: "EROFS" }),
			)

			await executeWriteFileTool({}, { fileExists: false })

			expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalled()
			// The tool must not have proceeded to open or save
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.saveChanges).not.toHaveBeenCalled()
		})

		it("finalizes partial tool message on error so the UI spinner does not get stuck", async () => {
			// Regression test: when a filesystem error is thrown in execute() the webview
			// message created during handlePartial (or the early ask in execute) is stuck in
			// partial: true state, showing an indefinite spinner alongside the error bubble.
			// The catch block must call finalizePartialToolAsk() to close the spinner without
			// blocking for user input.
			mockedCreateDirectoriesForFile.mockRejectedValue(
				Object.assign(new Error("EACCES: permission denied, mkdir '/ro'"), { code: "EACCES" }),
			)

			await executeWriteFileTool({}, { fileExists: false })

			// handleError must still be called
			expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))

			// finalizePartialToolAsk must have been called (no text: the execute error
			// path closes whichever partial tool ask is open) to dismiss the spinner
			expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledWith(undefined)
			// The write was never approved, so the diff document is reverted before reset
			expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
		})

		it("runs diff cleanup when handleError rejects", async () => {
			// The production handleError awaits Task.say(), which rejects when the task is
			// aborted. A rejected handleError must not skip the diff cleanup: the unapproved
			// streamed content has to be reverted and the diff view reset, or a user save
			// could persist the failed write. The handleError rejection itself propagates
			// (it is not swallowed by the cleanup). As in the missing-parameter tests
			// above, the revert mock awaits a deferred so the test proves the cleanup
			// AWAITs discardUnapprovedStream() before reset(): with the revert still pending,
			// reset() must not have run yet.
			mockHandleError.mockRejectedValue(new Error("handleError rejected (aborted task)"))
			mockedCreateDirectoriesForFile.mockRejectedValue(
				Object.assign(new Error("EACCES: permission denied, mkdir '/ro'"), { code: "EACCES" }),
			)
			const diffViewCallOrder: string[] = []
			let resolveRevert: () => void = () => {}
			const revertDeferred = new Promise<void>((resolve) => {
				resolveRevert = resolve
			})
			mockCline.diffViewProvider.discardUnapprovedStream.mockImplementation(async () => {
				diffViewCallOrder.push("revert")
				await revertDeferred
			})
			mockCline.diffViewProvider.reset.mockImplementation(async () => {
				diffViewCallOrder.push("reset")
			})

			const executePromise = executeWriteFileTool({}, { fileExists: false })
			await new Promise<void>((resolve) => setTimeout(resolve, 0))

			// handleError was attempted with the write context and the cleanup has reached
			// the deferred revert...
			expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
			expect(mockCline.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
			// ...and while the revert is still pending, reset() must not have run yet.
			expect(mockCline.diffViewProvider.reset).not.toHaveBeenCalled()

			resolveRevert()
			await expect(executePromise).rejects.toThrow("handleError rejected (aborted task)")

			// The unapproved content is reverted before the diff view reset.
			expect(diffViewCallOrder).toEqual(["revert", "reset"])
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.saveChanges).not.toHaveBeenCalled()
		})
	})

	describe("prevent focus disruption experiment", () => {
		/**
		 * Enable the PREVENT_FOCUS_DISRUPTION experiment for the current task: the experiment
		 * branches in execute()/handlePartial() read it from the provider state they fetch.
		 */
		function enablePreventFocusDisruption(): void {
			mockCline.providerRef = {
				deref: vi.fn().mockReturnValue({
					getState: vi.fn().mockResolvedValue({
						diagnosticsEnabled: true,
						writeDelayMs: 1000,
						experiments: { preventFocusDisruption: true },
					}),
				}),
			}
		}

		it("saves through saveDirectly without diff editor interaction when the experiment is enabled", async () => {
			enablePreventFocusDisruption()

			await executeWriteFileTool({}, { fileExists: false })

			expect(mockCline.diffViewProvider.saveDirectly).toHaveBeenCalledWith(
				testFilePath,
				testContent,
				false,
				true,
				1000,
			)
			expect(mockCline.diffViewProvider.saveChanges).not.toHaveBeenCalled()
			expect(mockCline.ask).not.toHaveBeenCalled()
			expect(mockCline.didEditFile).toBe(true)
			expect(toolResult).toBe("Tool result message")
		})

		it("keeps approved diff content when saveDirectly fails after approval", async () => {
			// The experiment branch stamps writeApproved before saveDirectly, so a late failure
			// must NOT revert the document (the user approved the edit and can save it
			// manually) but must still finalize the partial ask and reset the diff view.
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				enablePreventFocusDisruption()
				mockCline.diffViewProvider.saveDirectly.mockRejectedValue(new Error("save failed"))

				await executeWriteFileTool({}, { fileExists: false })

				expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
				expect(mockCline.finalizePartialToolAsk).toHaveBeenCalledWith(undefined)
				expect(mockCline.diffViewProvider.saveDirectly).toHaveBeenCalled()
				expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
				// Same reason as the saveChanges case: with fileExists false the rollback route is
				// discardUnapprovedStream(), so this is the assertion that can actually fail.
				expect(mockCline.diffViewProvider.discardUnapprovedStream).not.toHaveBeenCalled()
				expect(mockCline.diffViewProvider.reset).toHaveBeenCalled()
				expect(mockCline.didEditFile).toBe(false)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("skips streaming diff view work when the experiment is enabled", async () => {
			// With the experiment enabled the tool preview is embedded in the complete message
			// built in execute(), so handlePartial must not open or update the diff view while
			// streaming.
			enablePreventFocusDisruption()

			// Delta 1 - stabilize path; delta 2 - path stabilized but the experiment short-circuits
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(mockCline.ask).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.update).not.toHaveBeenCalled()
		})

		it("releases the per-task stream state when prevent-focus-disruption skips the partial preview", async () => {
			// Delta 1 only pins the path, so the entry is still live afterwards (the stream is in
			// flight). Delta 2 reaches the experiment check and returns without ever showing a
			// preview: nothing else would release the entry or detach the TaskAborted listener.
			enablePreventFocusDisruption()

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(1)

			await executeWriteFileTool({}, { fileExists: false, isPartial: true })

			expect(mockCline.ask).not.toHaveBeenCalled()
			expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
			expect(mockCline.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, expect.any(Function))
		})

		it("clears the provider state when prevent-focus approval is denied", async () => {
			// The prevent-focus branch stamps editType/originalContent on the provider before
			// asking. On denial nothing was approved and no diff document was opened, so the
			// provider state must be cleared (reset) to make a later write re-check the file
			// system instead of reusing the stale editType. The non-prevent-focus denial branch
			// resets through revertChanges(); this branch must not call it (no document to
			// revert).
			enablePreventFocusDisruption()
			mockAskApproval.mockResolvedValue(false)

			await executeWriteFileTool({}, { fileExists: false })

			expect(mockAskApproval).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.revertChanges).not.toHaveBeenCalled()
			expect(mockCline.didEditFile).toBe(false)
		})
	})
})
