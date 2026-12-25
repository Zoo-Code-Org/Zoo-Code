import * as path from "path"
import fs from "fs/promises"
import * as vscode from "vscode"

import type { MockedFunction } from "vitest"

import { fileExistsAtPath } from "../../../utils/fs"
import { isPathOutsideWorkspace } from "../../../utils/pathUtils"
import { getReadablePath } from "../../../utils/path"
import { unescapeHtmlEntities } from "../../../utils/text-normalization"
import { everyLineHasLineNumbers, stripLineNumbers } from "../../../integrations/misc/extract-text"
import { ToolUse, ToolResponse, AskApproval, HandleError, PushToolResult } from "../../../shared/tools"
import { writeToFileTool } from "../WriteToFileTool"
import { formatResponse } from "../../prompts/responses"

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

vi.mock("fs/promises", () => ({
	default: { readFile: vi.fn().mockResolvedValue("original content") },
}))

vi.mock("delay", () => ({
	default: vi.fn(),
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockResolvedValue(false),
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

vi.mock("../../../utils/path", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../utils/path")>()),
	getReadablePath: vi.fn().mockReturnValue("test/path.txt"),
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

vi.mock("vscode", () => ({
	workspace: { textDocuments: [] },
	window: {
		showWarningMessage: vi.fn().mockResolvedValue(undefined),
	},
	env: {
		openExternal: vi.fn(),
	},
	Uri: {
		parse: vi.fn(),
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

	// Mocked functions with correct types
	const mockedFileExistsAtPath = fileExistsAtPath as MockedFunction<typeof fileExistsAtPath>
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
		vi.mocked(fs.readFile).mockResolvedValue("original content")
		;(vscode.workspace.textDocuments as vscode.TextDocument[]).length = 0

		mockedPathResolve.mockReturnValue(absoluteFilePath)
		mockedFileExistsAtPath.mockResolvedValue(false)
		mockedIsPathOutsideWorkspace.mockReturnValue(false)
		mockedGetReadablePath.mockReturnValue("test/path.txt")
		mockedUnescapeHtmlEntities.mockImplementation((content) => {
			return content
		})
		mockedEveryLineHasLineNumbers.mockReturnValue(false)
		mockedStripLineNumbers.mockImplementation((content) => {
			return content
		})

		mockCline.cwd = process.platform === "win32" ? "C:\\" : "/"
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
			originalContent: "",
			open: vi.fn().mockResolvedValue(undefined),
			update: vi.fn().mockResolvedValue(undefined),
			reset: vi.fn().mockResolvedValue(undefined),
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
		mockCline.api = {
			getModel: vi.fn().mockReturnValue({ id: "claude-3" }),
		}
		mockCline.fileContextTracker = {
			trackFileContext: vi.fn().mockResolvedValue(undefined),
		}
		mockCline.say = vi.fn().mockResolvedValue(undefined)
		mockCline.processQueuedMessages = vi.fn()
		mockCline.recordToolError = vi.fn()
		mockCline.sayAndCreateMissingParamError = vi.fn().mockResolvedValue("Missing param error")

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
				path: (params.path ?? testFilePath) as any,
				content: (params.content ?? testContent) as any,
			},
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
	})

	describe("approval boundary", () => {
		it("ignores incomplete updates without touching the destination or reporting a result", async () => {
			await executeWriteFileTool({}, { isPartial: true })
			await executeWriteFileTool({}, { isPartial: true })

			expect(mockedFileExistsAtPath).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.editType).toBeUndefined()
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.update).not.toHaveBeenCalled()
			expect(mockAskApproval).not.toHaveBeenCalled()
			expect(mockPushToolResult).not.toHaveBeenCalled()
			expect(mockHandleError).not.toHaveBeenCalled()
		})

		it.each([false, true])(
			"does not open, edit, or save a destination when denied (exists: %s)",
			async (fileExists) => {
				mockAskApproval.mockResolvedValue(false)

				await executeWriteFileTool({}, { fileExists })

				expect(mockAskApproval).toHaveBeenCalled()
				expect(mockCline.diffViewProvider.editType).toBeUndefined()
				expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
				expect(mockCline.diffViewProvider.update).not.toHaveBeenCalled()
				expect(mockCline.diffViewProvider.saveChanges).not.toHaveBeenCalled()
				expect(mockCline.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
			},
		)

		it.each([false, true])("asks before applying the reviewed write (direct: %s)", async (direct) => {
			mockCline.providerRef.deref().getState.mockResolvedValue({
				experiments: { preventFocusDisruption: direct },
			})
			mockAskApproval.mockImplementation(async (_type, message) => {
				expect(message).toContain("+Line 1")
				expect(mockCline.diffViewProvider.editType).toBeUndefined()
				expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
				expect(mockCline.diffViewProvider.update).not.toHaveBeenCalled()
				expect(mockCline.diffViewProvider.saveChanges).not.toHaveBeenCalled()
				expect(mockCline.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
				return true
			})

			await executeWriteFileTool()

			expect(mockAskApproval).toHaveBeenCalledOnce()
			expect(
				direct ? mockCline.diffViewProvider.saveDirectly : mockCline.diffViewProvider.saveChanges,
			).toHaveBeenCalledOnce()
		})

		it("does not create a destination that appeared while approval was pending", async () => {
			mockAskApproval.mockImplementation(async () => {
				mockedFileExistsAtPath.mockResolvedValue(true)
				return true
			})

			await executeWriteFileTool()

			expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
		})

		it.each([false, true])("rejects an existing file changed during approval (direct: %s)", async (direct) => {
			mockCline.providerRef
				.deref()
				.getState.mockResolvedValue({ experiments: { preventFocusDisruption: direct } })
			mockAskApproval.mockImplementation(async () => {
				vi.mocked(fs.readFile).mockResolvedValue("changed by user")
				return true
			})

			await executeWriteFileTool({}, { fileExists: true })

			expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error))
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		})

		it("rejects a direct write when the document has unsaved edits", async () => {
			mockCline.providerRef.deref().getState.mockResolvedValue({
				experiments: { preventFocusDisruption: true },
			})
			// The path and dirty-text members are the ones read by this guard.
			;(vscode.workspace.textDocuments as vscode.TextDocument[]).push({
				uri: { scheme: "file", fsPath: absoluteFilePath },
				isDirty: true,
				getText: () => "unsaved edit",
			} as vscode.TextDocument)

			await executeWriteFileTool({}, { fileExists: true })

			expect(mockHandleError).toHaveBeenCalledWith(
				"writing file",
				new Error("Document changed while awaiting approval"),
			)
			expect(mockCline.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		})

		it.each([false, true])("checks the dirty editor snapshot after approval (changed: %s)", async (changed) => {
			let editorText = "unsaved edit"
			// The path and dirty-text members are the ones read by this guard.
			;(vscode.workspace.textDocuments as vscode.TextDocument[]).push({
				uri: { scheme: "file", fsPath: absoluteFilePath },
				isDirty: true,
				getText: () => editorText,
			} as vscode.TextDocument)
			mockAskApproval.mockImplementation(async () => {
				if (changed) editorText = "later user edit"
				return true
			})

			await executeWriteFileTool({}, { fileExists: true })

			if (changed) {
				expect(mockHandleError).toHaveBeenCalledWith(
					"writing file",
					new Error("Document changed while awaiting approval"),
				)
				expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
			} else {
				expect(mockHandleError).not.toHaveBeenCalled()
				expect(mockCline.diffViewProvider.saveChanges).toHaveBeenCalledOnce()
			}
		})

		it.each(["discarded", "closed"])("rejects an editor baseline %s during approval", async (state) => {
			// The path and dirty-text members are the ones read by this guard.
			const document = {
				uri: { scheme: "file", fsPath: absoluteFilePath },
				isDirty: true,
				getText: () => "unsaved edit",
			}
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.push(document as vscode.TextDocument)
			mockAskApproval.mockImplementation(async () => {
				if (state === "closed") documents.length = 0
				else document.isDirty = false
				return true
			})

			await executeWriteFileTool({}, { fileExists: true })

			expect(mockHandleError).toHaveBeenCalledWith(
				"writing file",
				new Error("Document changed while awaiting approval"),
			)
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.saveChanges).not.toHaveBeenCalled()
		})

		it.each([false, true])("rejects a document made dirty during approval (direct: %s)", async (direct) => {
			mockCline.providerRef
				.deref()
				.getState.mockResolvedValue({ experiments: { preventFocusDisruption: direct } })
			mockAskApproval.mockImplementation(async () => {
				// The path and dirty-text members are the ones read by this guard.
				;(vscode.workspace.textDocuments as vscode.TextDocument[]).push({
					uri: { scheme: "file", fsPath: absoluteFilePath },
					isDirty: true,
					getText: () => "new user edit",
				} as vscode.TextDocument)
				return true
			})

			await executeWriteFileTool({}, { fileExists: true })

			expect(mockHandleError).toHaveBeenCalledWith(
				"writing file",
				new Error("Document changed while awaiting approval"),
			)
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		})

		it("shows a CRLF preview with the target file's line endings", async () => {
			vi.mocked(fs.readFile).mockResolvedValue("old\r\ncontent\r\n")
			await executeWriteFileTool({ content: "new\ncontent\n" }, { fileExists: true })
			expect(formatResponse.createPrettyPatch).toHaveBeenCalledWith(
				testFilePath,
				"old\r\ncontent\r\n",
				"new\r\ncontent\r\n",
			)
			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith("new\r\ncontent\r\n", true)
		})
	})

	describe("user interaction", () => {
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
	})
})
