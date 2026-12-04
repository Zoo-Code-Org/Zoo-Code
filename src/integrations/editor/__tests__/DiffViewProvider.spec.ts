import {
	CommittedWriteBufferConflictError,
	DiffViewProvider,
	DIFF_VIEW_URI_SCHEME,
	DIFF_VIEW_LABEL_CHANGES,
} from "../DiffViewProvider"
import { DecorationController } from "../DecorationController"
import type { Mock } from "vitest"
import * as vscode from "vscode"
import * as path from "path"
import delay from "delay"
import { DEFAULT_WRITE_DELAY_MS } from "@roo-code/types"

import { makePosition, makeRange, makeTextDocument, makeTextEditor, makeUri } from "../../../test-utils/vscode"

import * as fs from "fs/promises"

import { computeVersionToken, versionTokenOfStat } from "../../../utils/versionToken"
import type { BigIntStats } from "fs"
import { safeWriteText } from "../../../services/file-safety/safeWriteText"
import { withFileLock } from "../../../utils/fileLock"
import { createDirectoriesForFile } from "../../../utils/fs"
import { ObservationRegistry } from "../../../core/task/observationRegistry"
import { arePathsEqual } from "../../../utils/path"
import type { Task } from "../../../core/task/Task"

// Mock delay
vi.mock("delay", () => ({
	default: vi.fn().mockResolvedValue(undefined),
}))

// Mock fs/promises
vi.mock("fs/promises", () => ({
	readFile: vi.fn().mockResolvedValue("file content"),
	writeFile: vi.fn().mockResolvedValue(undefined),
	access: vi.fn().mockResolvedValue(undefined),
	// The S4b follow-up (#44) preview observation stats the target before and
	// after reading it; undefined stats leave the target unobserved (fail closed).
	stat: vi.fn().mockResolvedValue(undefined),
	mkdir: vi.fn().mockResolvedValue(undefined),
	rename: vi.fn().mockResolvedValue(undefined),
	unlink: vi.fn().mockResolvedValue(undefined),
	rmdir: vi.fn().mockResolvedValue(undefined),
	// guardedWrite resolves the workspace root (and the nearest existing ancestor of the
	// target) before publishing. The double returns the path unchanged so the containment
	// check sees the same spelling the rest of the test uses.
	open: vi.fn(async (targetPath: string) => {
		const mocked = await import("fs/promises")
		return {
			stat: (options?: Parameters<typeof mocked.stat>[1]) => mocked.stat(targetPath, options),
			close: () => Promise.resolve(),
		}
	}),
	realpath: vi.fn(async (p: string) => p),
}))

// Mock safeWriteText (used by saveDirectly)
vi.mock("../../../services/file-safety/safeWriteText", async (importOriginal) => {
	// guardedWrite matches the durability branch by name, so the class has to come from
	// the real module: a stand-in would let rows pass against a shape production does not
	// build. The publish primitive stays a stub. resolveLockKey is NOT stubbed here any
	// more: the stub returned the caller's spelling, while the helper keys a lock on the
	// resolved target and canonicalizes it through the nearest existing ancestor, so
	// every row below was running against a key production never builds.
	const actual = await importOriginal<typeof import("../../../services/file-safety/safeWriteText")>()
	return {
		...actual,
		safeWriteText: vi.fn(),
	}
})

// Mock the S1 version token (used by the S4 guarded write); the real
// computeVersionToken needs fs.stat, which is not part of the fs/promises mock above.
// Keep the real versionTokenOfStat: DiffViewProvider.open() (S4b follow-up #44)
// derives the preview token from its synthetic stat mock with that pure function.
vi.mock("../../../utils/versionToken", async () => {
	const actual = await vi.importActual<typeof import("../../../utils/versionToken")>("../../../utils/versionToken")
	return {
		computeVersionToken: vi.fn(),
		versionTokenOfStat: actual.versionTokenOfStat,
	}
})

// Mock utils
// Mock the shared advisory lock that the guarded-write path uses; the real
// proper-lockfile would try to create a lock directory on the mocked fs.
vi.mock("../../../utils/fileLock", () => ({
	withFileLock: vi.fn(async (filePath: string, operation: (p: string) => Promise<void>) => operation(filePath)),
}))

vi.mock("../../../utils/fs", () => ({
	createDirectoriesForFile: vi.fn().mockResolvedValue([]),
}))

// Mock path
vi.mock("path", () => ({
	resolve: vi.fn((cwd: string, relPath?: string) => (relPath === undefined ? cwd : `${cwd}/${relPath}`)),
	isAbsolute: vi.fn((p: string) => p.startsWith("/")),
	basename: vi.fn((path) => path.split("/").pop()),
	dirname: vi.fn((path) => path.split("/").slice(0, -1).join("/") || "/"),
	join: (...args: string[]) => args.join("/"),
	sep: "/",
	// guardedWrite's workspace containment compares paths lexically, so the double needs
	// a POSIX relative() that matches the resolve()/join() doubles above.
	relative: (from: string, to: string) => {
		const f = from.split("/").filter(Boolean)
		const t = to.split("/").filter(Boolean)
		let i = 0
		while (i < f.length && i < t.length && f[i] === t[i]) i++
		return [...Array.from({ length: f.length - i }, () => ".."), ...t.slice(i)].join("/")
	},
}))

// Mock vscode
vi.mock("vscode", () => ({
	workspace: {
		applyEdit: vi.fn(),
		// VS Code's own codec. The double returns bytes that differ from the plain
		// UTF-8 encoding of the same text, so an assertion can prove the publish
		// writes the codec's output rather than re-encoding the string itself.
		encode: vi.fn((content: string, options: { encoding: string }) =>
			Promise.resolve(
				options.encoding === "utf8bom"
					? Buffer.concat([Buffer.from("\uFEFF"), Buffer.from(content)])
					: Buffer.from(content),
			),
		),
		onDidOpenTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		openTextDocument: vi.fn().mockResolvedValue({
			isDirty: false,
			save: vi.fn().mockResolvedValue(undefined),
		}),
		textDocuments: [],
		fs: {
			stat: vi.fn(),
		},
	},
	window: {
		createTextEditorDecorationType: vi.fn(),
		activeTextEditor: undefined as unknown,
		showTextDocument: vi.fn(),
		onDidChangeVisibleTextEditors: vi.fn(() => ({ dispose: vi.fn() })),
		onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
		onDidChangeTextEditorSelection: vi.fn(() => ({ dispose: vi.fn() })),
		onDidChangeTextEditorVisibleRanges: vi.fn(() => ({ dispose: vi.fn() })),
		tabGroups: {
			all: [],
			close: vi.fn(),
			activeTabGroup: { activeTab: undefined },
		},
		visibleTextEditors: [],
	},
	commands: {
		executeCommand: vi.fn(),
	},
	languages: {
		getDiagnostics: vi.fn(() => []),
	},
	DiagnosticSeverity: {
		Error: 0,
		Warning: 1,
		Information: 2,
		Hint: 3,
	},
	WorkspaceEdit: vi.fn().mockImplementation(function () {
		return {
			replace: vi.fn(),
			delete: vi.fn(),
		}
	}),
	ViewColumn: {
		Active: 1,
		Beside: 2,
		One: 1,
		Two: 2,
		Three: 3,
		Four: 4,
		Five: 5,
		Six: 6,
		Seven: 7,
		Eight: 8,
		Nine: 9,
	},
	// Use regular functions (not arrows) so these mocks can be invoked with `new`.
	// vitest v4 / tinyspy invokes the implementation as a constructor for `new mock()`,
	// and arrow functions throw "is not a constructor".
	Range: vi.fn().mockImplementation(function (startLine, startChar, endLine, endChar) {
		return {
			start: { line: startLine, character: startChar },
			end: { line: endLine, character: endChar },
		}
	}),
	Position: vi.fn().mockImplementation(function (line, character) {
		return { line, character }
	}),
	Selection: vi.fn().mockImplementation(function (anchor, active) {
		return { anchor, active }
	}),
	TextEditorRevealType: {
		Default: 0,
		InCenter: 2,
		InCenterIfOutsideViewport: 3,
		AtTop: 4,
	},
	TextEditorSelectionChangeKind: {
		Keyboard: 1,
		Mouse: 2,
		Command: 3,
	},
	TabInputText: class TabInputText {},
	TabInputTextDiff: class TabInputTextDiff {},
	Uri: {
		file: vi.fn((path) => ({ fsPath: path })),
		parse: vi.fn((_uri) => ({ with: vi.fn(() => ({})) })),
	},
}))

// Mock DecorationController
vi.mock("../DecorationController", () => ({
	DecorationController: vi.fn().mockImplementation(function () {
		return {
			setActiveLine: vi.fn(),
			updateOverlayAfterLine: vi.fn(),
			addLines: vi.fn(),
			clear: vi.fn(),
		}
	}),
}))

describe("DiffViewProvider", () => {
	let diffViewProvider: DiffViewProvider
	const mockCwd = "/mock/cwd"
	let mockWorkspaceEdit: { replace: Mock; delete: Mock }
	let mockTask: Task

	// Tab doubles: the mocked vscode classes ignore constructor arguments, so the
	// uri/original/modified members the source reads after `instanceof` checks are
	// assigned directly onto real mocked-class instances.
	const makeTextTab = (fsPath: string): vscode.TabInputText =>
		Object.assign(new vscode.TabInputText(makeUri(fsPath)), { uri: makeUri(fsPath) })

	const makeDiffTabInput = (originalScheme: string, modifiedFsPath: string): vscode.TabInputTextDiff =>
		Object.assign(new vscode.TabInputTextDiff(makeUri(modifiedFsPath), makeUri(modifiedFsPath)), {
			original: { scheme: originalScheme },
			modified: { fsPath: modifiedFsPath },
		})

	const makeTab = (input: vscode.Tab["input"], label: string, overrides: Partial<vscode.Tab> = {}): vscode.Tab => ({
		input,
		label,
		isDirty: false,
		isPinned: false,
		isPreview: false,
		isActive: false,
		group: { isActive: false, viewColumn: vscode.ViewColumn.One, activeTab: undefined, tabs: [] },
		...overrides,
	})

	const makePreviewTab = (fsPath: string, isPreview = true): vscode.Tab =>
		makeTab(makeTextTab(fsPath), fsPath, { isPreview })

	// Minimal Uri double: provides only the fsPath/scheme members the restore
	// snapshot path reads, so toEqual assertions stay exact.
	const makeSnapshotUri = (fsPath: string): vscode.Uri => ({ fsPath, scheme: "file" }) as unknown as vscode.Uri

	// Task double provides providerRef.deref() -> getState() with provider settings.
	const makeTaskDouble = (stateOverrides: Record<string, unknown> = {}): Task =>
		({
			providerRef: {
				deref: vi.fn().mockReturnValue({
					getState: vi.fn().mockResolvedValue({
						includeDiagnosticMessages: true,
						maxDiagnosticMessages: 50,
						...stateOverrides,
					}),
				}),
			},
		}) as unknown as Task

	beforeEach(() => {
		vi.clearAllMocks()
		// Clearing call history does not undo an implementation a row installs, and the
		// guarded-write rows leave fs.access rejecting with ENOENT: a suite that never touches
		// access would then run with every target looking absent and publish an existing file
		// as a create. Restore the default where every suite in the file passes through.
		vi.mocked(fs.access).mockResolvedValue(undefined)
		mockWorkspaceEdit = {
			replace: vi.fn(),
			delete: vi.fn(),
		}
		vi.mocked(vscode.WorkspaceEdit).mockImplementation(function () {
			// WorkspaceEdit double provides replace() and delete(), the only members
			// update()/revertChanges() call.
			return mockWorkspaceEdit as unknown as vscode.WorkspaceEdit
		})

		// Create a mock Task instance; the double provides providerRef.deref() ->
		// getState() with provider settings (see makeTaskDouble below).
		mockTask = {
			...makeTaskDouble({
				// Auto-closing edited tabs is opt-in by default; the legacy
				// "close/keep behavior" suite below asserts the close path, so
				// enable it here. The opt-in default itself is covered by the
				// dedicated "auto-close settings decision table" suite.
				autoCloseZooOpenedFiles: true,
			}),
			cwd: mockCwd,
			observationRegistry: new ObservationRegistry(),
		} as unknown as Task // the double is partial; cast matches makeTaskDouble's own

		diffViewProvider = new DiffViewProvider(mockCwd, mockTask)
		// Mock the necessary properties and methods
		diffViewProvider["relPath"] = "test.txt"
		diffViewProvider["activeDiffEditor"] = makeTextEditor({
			document: makeTextDocument({ uri: makeUri(`${mockCwd}/test.txt`), lineCount: 10 }),
		})
		// Decoration doubles provide setActiveLine/clear and
		// updateOverlayAfterLine/addLines/clear respectively.
		diffViewProvider["activeLineController"] = {
			setActiveLine: vi.fn(),
			clear: vi.fn(),
		} as unknown as DecorationController
		diffViewProvider["fadedOverlayController"] = {
			updateOverlayAfterLine: vi.fn(),
			addLines: vi.fn(),
			clear: vi.fn(),
		} as unknown as DecorationController
	})

	describe("update method", () => {
		it("should preserve empty last line when original content has one", async () => {
			diffViewProvider.originalContent = "Original content\n"
			await diffViewProvider.update("New content", true)

			expect(mockWorkspaceEdit.replace).toHaveBeenCalledWith(
				expect.anything(),
				expect.anything(),
				"New content\n",
			)
		})

		it("should not add extra newline when accumulated content already ends with one", async () => {
			diffViewProvider.originalContent = "Original content\n"
			await diffViewProvider.update("New content\n", true)

			expect(mockWorkspaceEdit.replace).toHaveBeenCalledWith(
				expect.anything(),
				expect.anything(),
				"New content\n",
			)
		})

		it("should not add newline when original content does not end with one", async () => {
			diffViewProvider.originalContent = "Original content"
			await diffViewProvider.update("New content", true)

			expect(mockWorkspaceEdit.replace).toHaveBeenCalledWith(expect.anything(), expect.anything(), "New content")
		})
	})

	describe("open method", () => {
		it("should pre-open file as text document before executing diff command", async () => {
			// Setup
			const mockEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri(`${mockCwd}/test.md`) }),
			})

			// Track the order of calls
			const callOrder: string[] = []

			// Mock showTextDocument to track when it's called
			vi.mocked(vscode.window.showTextDocument).mockImplementation(async (_uri, options) => {
				callOrder.push("showTextDocument")
				expect(options).toEqual({ preview: false, viewColumn: vscode.ViewColumn.Active, preserveFocus: true })
				return mockEditor
			})

			// Mock executeCommand to track when it's called
			vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
				callOrder.push("executeCommand")
				expect(command).toBe("vscode.diff")
				return undefined
			})

			// Mock workspace.onDidOpenTextDocument to trigger immediately
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				// Trigger the callback immediately with the document
				setTimeout(() => {
					callback(makeTextDocument({ uri: makeUri(`${mockCwd}/test.md`) }))
				}, 0)
				return { dispose: vi.fn() }
			})

			// Mock window.visibleTextEditors to return our editor
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]

			// Set up for file
			diffViewProvider.editType = "modify"

			// Execute open
			await diffViewProvider.open("test.md")

			// Verify that showTextDocument was called before executeCommand
			expect(callOrder).toEqual(["showTextDocument", "executeCommand"])

			// Verify that showTextDocument was called with preview: false and preserveFocus: true
			expect(vscode.window.showTextDocument).toHaveBeenCalledWith(
				expect.objectContaining({ fsPath: `${mockCwd}/test.md` }),
				{ preview: false, viewColumn: vscode.ViewColumn.Active, preserveFocus: true },
			)

			// Verify that the diff command was executed
			expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
				"vscode.diff",
				expect.any(Object),
				expect.any(Object),
				`test.md: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
				{ preserveFocus: true },
			)
		})

		it.each([new Error("Cannot open file"), "Cannot open file"])(
			"should handle showTextDocument failure: %s",
			async (reason) => {
				// Mock showTextDocument to fail
				vi.mocked(vscode.window.showTextDocument).mockRejectedValue(reason)

				// Mock workspace.onDidOpenTextDocument
				const disposeOpenDocument = vi.fn()
				vi.mocked(vscode.workspace.onDidOpenTextDocument).mockReturnValue({ dispose: disposeOpenDocument })

				// Mock window.onDidChangeVisibleTextEditors
				const disposeVisibleEditors = vi.fn()
				vi.mocked(vscode.window.onDidChangeVisibleTextEditors).mockReturnValue({
					dispose: disposeVisibleEditors,
				})

				// Set up for file
				diffViewProvider.editType = "modify"

				// Try to open and expect rejection
				await expect(diffViewProvider.open("test.md")).rejects.toThrow(
					"Failed to execute diff command for /mock/cwd/test.md: Cannot open file",
				)
				expect(disposeOpenDocument).toHaveBeenCalledOnce()
				expect(disposeVisibleEditors).toHaveBeenCalledOnce()
			},
		)

		it("records the pin state of an already-open pinned tab", async () => {
			const mockEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri(`${mockCwd}/test.md`) }),
			})

			// An open, pinned, non-dirty tab for the target file.
			const pinnedTab = makeTab(makeTextTab(`${mockCwd}/test.md`), "test.md", { isPinned: true })
			Object.defineProperty(vscode.window.tabGroups, "all", {
				get: () => [{ tabs: [pinnedTab] }],
				configurable: true,
			})

			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => {
					callback(makeTextDocument({ uri: makeUri(`${mockCwd}/test.md`) }))
				}, 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			diffViewProvider.editType = "modify"

			await diffViewProvider.open("test.md")

			expect(diffViewProvider["documentWasPinned"]).toBe(true)
			expect(diffViewProvider["documentWasOpen"]).toBe(true)
		})
	})

	describe("scrollToFirstDiff method", () => {
		const setupEditor = (currentContent: string) => {
			const revealRange = vi.fn()
			const document = makeTextDocument({
				uri: makeUri(`${mockCwd}/mock-file-target.txt`),
				getText: vi.fn().mockReturnValue(currentContent),
			})
			const editor = makeTextEditor({
				document,
				visibleRanges: [makeRange()],
				revealRange,
			})
			diffViewProvider["activeDiffEditor"] = editor
			// Register the editor as the live modified-side editor so resolveLiveEditor
			// finds it by document identity, mirroring the runtime path.
			vi.mocked(vscode.window).visibleTextEditors = [editor]
			return revealRange
		}

		it("reveals the first changed line for an addition-only diff", () => {
			diffViewProvider.originalContent = "a\nb\nc\n"
			// Insert a new line between b and c (first change is at line index 2).
			const revealRange = setupEditor("a\nb\nNEW\nc\n")

			diffViewProvider.scrollToFirstDiff()

			expect(revealRange).toHaveBeenCalledTimes(1)
			const range = revealRange.mock.calls[0][0]
			expect(range.start.line).toBe(2)
		})

		it("reveals the first changed line for a deletion-only diff", () => {
			diffViewProvider.originalContent = "a\nb\nc\nd\n"
			// Remove line c; the first change is the removed block at line index 2.
			const revealRange = setupEditor("a\nb\nd\n")

			diffViewProvider.scrollToFirstDiff()

			expect(revealRange).toHaveBeenCalledTimes(1)
			const range = revealRange.mock.calls[0][0]
			expect(range.start.line).toBe(2)
		})

		it("clamps to the last line for a removal at the end of the file", () => {
			// Long file; remove the final lines. The first-change index lands past the
			// end of the shortened modified document, so it must be clamped to a real
			// line or the diff widget will not scroll.
			diffViewProvider.originalContent = "a\nb\nc\nd\ne\nf\n"
			const revealRange = setupEditor("a\nb\nc\n")

			diffViewProvider.scrollToFirstDiff()

			expect(revealRange).toHaveBeenCalledTimes(1)
			const range = revealRange.mock.calls[0][0]
			// Modified document has lines a,b,c (+ trailing empty) => lastLine index 3.
			// The removed block begins at index 3, which is within bounds here.
			expect(range.start.line).toBeLessThanOrEqual(3)
			expect(range.start.line).toBeGreaterThanOrEqual(0)
		})

		it("reveals the first changed line for a mixed diff", () => {
			diffViewProvider.originalContent = "a\nb\nc\nd\n"
			// Change line b (index 1) -- first divergence from the original.
			const revealRange = setupEditor("a\nCHANGED\nc\nd\n")

			diffViewProvider.scrollToFirstDiff()

			expect(revealRange).toHaveBeenCalledTimes(1)
			const range = revealRange.mock.calls[0][0]
			expect(range.start.line).toBe(1)
		})

		it("anchors the selection on the target line so an in-viewport diff still scrolls", () => {
			// Regression for the case where the file is already scrolled to the middle
			// and the diff target is inside the current viewport: a bare revealRange is
			// a no-op, leaving the viewport pinned at the top. Moving the selection to
			// the target first forces the diff widget to scroll to the change.
			diffViewProvider.originalContent = "a\nb\nc\nd\n"
			const revealRange = setupEditor("a\nCHANGED\nc\nd\n")

			diffViewProvider.scrollToFirstDiff()

			const editor = diffViewProvider["activeDiffEditor"]
			if (!editor) {
				throw new Error("activeDiffEditor was not set")
			}
			expect(editor.selection.active.line).toBe(1)
			expect(editor.selection.anchor.line).toBe(1)
			expect(revealRange).toHaveBeenCalledTimes(1)
			expect(revealRange.mock.calls[0][0].start.line).toBe(1)
		})

		it("re-reveals the target line after layout settles", () => {
			// The diff editor can snap the viewport back to the top during its late
			// layout pass when the file was already scrolled. A deferred re-reveal
			// makes the scroll stick. Verify the second reveal fires on a timer.
			vi.useFakeTimers()
			try {
				diffViewProvider.originalContent = "a\nb\nc\nd\n"
				const revealRange = setupEditor("a\nCHANGED\nc\nd\n")

				diffViewProvider.scrollToFirstDiff()

				expect(revealRange).toHaveBeenCalledTimes(1)
				// Mock timer - no wall clock time elapses here
				vi.advanceTimersByTime(100)
				expect(revealRange).toHaveBeenCalledTimes(2)
				for (const call of revealRange.mock.calls) {
					expect(call[0].start.line).toBe(1)
				}
			} finally {
				vi.useRealTimers()
			}
		})

		it("reveals on the live modified-side editor, not a stale captured reference", () => {
			// Regression for "scrolls to top": the captured activeDiffEditor can be a
			// detached editor whose visibleRanges no longer match the on-screen diff,
			// making revealRange a no-op. The reveal must target the live editor found
			// in visibleTextEditors for the same document.
			diffViewProvider.originalContent = "a\nb\nc\nd\n"
			const staleReveal = setupEditor("a\nCHANGED\nc\nd\n")
			const staleEditor = diffViewProvider["activeDiffEditor"]
			if (!staleEditor) {
				throw new Error("activeDiffEditor was not set")
			}

			// A live editor for the SAME document, distinct from the stale capture.
			const liveReveal = vi.fn()
			const liveEditor = makeTextEditor({
				document: staleEditor.document,
				visibleRanges: [makeRange()],
				revealRange: liveReveal,
			})
			vi.mocked(vscode.window).visibleTextEditors = [liveEditor]

			diffViewProvider.scrollToFirstDiff()

			expect(liveReveal).toHaveBeenCalledTimes(1)
			expect(staleReveal).not.toHaveBeenCalled()
			expect(liveReveal.mock.calls[0][0].start.line).toBe(1)
		})

		it("does not re-reveal a stale line on a diff editor opened by a later edit", () => {
			// Regression for the "stuck at line 0" bug: a deferred reveal must not act
			// after a subsequent edit swapped in a different active diff editor.
			vi.useFakeTimers()
			try {
				diffViewProvider.originalContent = "a\nb\nc\nd\n"
				const firstReveal = setupEditor("a\nCHANGED\nc\nd\n")
				const firstEditor = diffViewProvider["activeDiffEditor"]

				diffViewProvider.scrollToFirstDiff()
				expect(firstReveal).toHaveBeenCalledTimes(1)

				// A later edit swaps in a brand new diff editor before the timer fires.
				const secondReveal = setupEditor("a\nb\nc\nd\n")
				expect(diffViewProvider["activeDiffEditor"]).not.toBe(firstEditor)

				vi.advanceTimersByTime(100)

				// The stale timer saw a different active editor and did nothing more.
				expect(firstReveal).toHaveBeenCalledTimes(1)
				expect(secondReveal).not.toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		it("does nothing when there is no diff editor", () => {
			diffViewProvider["activeDiffEditor"] = undefined
			expect(() => diffViewProvider.scrollToFirstDiff()).not.toThrow()
		})
	})

	describe("preview tab snapshot and restore", () => {
		const setTabs = (tabs: vscode.Tab[], viewColumn: vscode.ViewColumn = vscode.ViewColumn.One) => {
			Object.defineProperty(vscode.window.tabGroups, "all", {
				get: (): vscode.TabGroup[] => [{ isActive: true, viewColumn, activeTab: tabs[0], tabs }],
				configurable: true,
			})
		}

		it("captures unrelated preview tabs with their scroll position and group, excluding the diff target", () => {
			setTabs(
				[
					makePreviewTab("/mock/cwd/file-1.txt"),
					makePreviewTab("/mock/cwd/file-2.txt"), // diff target -- excluded
					makePreviewTab("/mock/cwd/file-3.txt", false), // not a preview -- excluded
				],
				vscode.ViewColumn.Two,
			)
			vi.mocked(vscode.window).visibleTextEditors = [
				makeTextEditor({
					document: makeTextDocument({ uri: makeUri("/mock/cwd/file-1.txt") }),
					visibleRanges: [makeRange(12)],
				}),
			]

			const snapshot = diffViewProvider["captureUnrelatedPreviewTabs"]("/mock/cwd/file-2.txt")

			expect(snapshot).toHaveLength(1)
			expect(snapshot[0].uri.fsPath).toBe("/mock/cwd/file-1.txt")
			expect(snapshot[0].scrollLine).toBe(12)
			expect(snapshot[0].viewColumn).toBe(vscode.ViewColumn.Two)
		})

		it("restores an evicted preview tab in its original group and reapplies its scroll position", async () => {
			const revealRange = vi.fn()
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor({ revealRange }))
			// The captured file is no longer open (evicted by the diff).
			setTabs([])
			diffViewProvider["snapshotPreviewTabs"] = [
				{
					uri: makeSnapshotUri("/mock/cwd/file-1.txt"),
					scrollLine: 12,
					viewColumn: vscode.ViewColumn.Two,
				},
			]

			await diffViewProvider["restorePreviewTabs"]()

			expect(vscode.window.showTextDocument).toHaveBeenCalledWith(
				{ fsPath: "/mock/cwd/file-1.txt", scheme: "file" },
				{ preview: true, preserveFocus: true, viewColumn: vscode.ViewColumn.Two },
			)
			expect(revealRange).toHaveBeenCalledWith(
				expect.objectContaining({ start: { line: 12, character: 0 } }),
				vscode.TextEditorRevealType.AtTop,
			)
			expect(diffViewProvider["snapshotPreviewTabs"]).toEqual([])
		})

		it("does not restore a preview tab that is still open", async () => {
			setTabs([makePreviewTab("/mock/cwd/file-1.txt")])
			diffViewProvider["snapshotPreviewTabs"] = [
				{
					uri: makeSnapshotUri("/mock/cwd/file-1.txt"),
					scrollLine: 0,
					viewColumn: vscode.ViewColumn.One,
				},
			]

			await diffViewProvider["restorePreviewTabs"]()

			expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
		})

		it("skips restoring a preview tab whose file no longer exists", async () => {
			setTabs([])
			const fs = await import("fs/promises")
			vi.mocked(fs.access).mockRejectedValueOnce(new Error("ENOENT"))
			diffViewProvider["snapshotPreviewTabs"] = [
				{
					uri: makeSnapshotUri("/mock/cwd/deleted.txt"),
					scrollLine: 0,
					viewColumn: vscode.ViewColumn.One,
				},
			]

			await diffViewProvider["restorePreviewTabs"]()

			expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
			expect(diffViewProvider["snapshotPreviewTabs"]).toEqual([])
		})
	})

	describe("showEditedFileWithoutDisruptingFocus", () => {
		it("re-activates the user's editor when they navigated to a different file", async () => {
			// User is viewing file-1 while the edited file is file-2. Keeping file-2
			// open must not yank focus/foreground onto it.
			const userActiveEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri("/mock/cwd/file-1.txt") }),
			})
			vscode.window.activeTextEditor = userActiveEditor
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())
			diffViewProvider["preEditScrollLine"] = 5

			await diffViewProvider["showEditedFileWithoutDisruptingFocus"]("/mock/cwd/file-2.txt")

			// First call re-shows the edited file (preserveFocus); last call restores
			// the user's editor with focus.
			const calls = vi.mocked(vscode.window.showTextDocument).mock.calls
			expect(calls[0][1]).toMatchObject({ preview: false, preserveFocus: true })
			const restoreCall = calls[calls.length - 1]
			expect(restoreCall[0]).toBe(userActiveEditor.document)
			expect(restoreCall[1]).toMatchObject({ viewColumn: 1, preserveFocus: false })
		})

		it("does not re-activate when the user is already on the edited file", async () => {
			const userActiveEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri("/mock/cwd/file-2.txt") }),
			})
			vscode.window.activeTextEditor = userActiveEditor
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())

			await diffViewProvider["showEditedFileWithoutDisruptingFocus"]("/mock/cwd/file-2.txt")

			// Only the single re-show of the edited file; no focus-restore round trip.
			expect(vscode.window.showTextDocument).toHaveBeenCalledTimes(1)
		})

		it("re-pins the edited file when it was pinned before the diff", async () => {
			const userActiveEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri("/mock/cwd/file-2.txt") }),
			})
			vscode.window.activeTextEditor = userActiveEditor
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())
			diffViewProvider["documentWasPinned"] = true

			await diffViewProvider["showEditedFileWithoutDisruptingFocus"]("/mock/cwd/file-2.txt")

			// The edited file must be focused (preserveFocus false) so pinEditor
			// targets the correct tab, then the pin command is issued.
			const calls = vi.mocked(vscode.window.showTextDocument).mock.calls
			expect(calls[0][1]).toMatchObject({ preview: false, preserveFocus: false })
			expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.pinEditor")
		})

		it("does not pin the edited file when it was not pinned before the diff", async () => {
			const userActiveEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri("/mock/cwd/file-2.txt") }),
			})
			vscode.window.activeTextEditor = userActiveEditor
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())
			diffViewProvider["documentWasPinned"] = false

			await diffViewProvider["showEditedFileWithoutDisruptingFocus"]("/mock/cwd/file-2.txt")

			expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.pinEditor")
		})
	})
	// Installs one of this provider's Zoo diff tabs in the mocked workbench and spies the
	// real tab-close call, optionally holding that close open on a gate. Tests use it to
	// wait for, and count, a teardown pass by the effect that matters - the tab actually
	// going away - rather than by the name of the private helper that closes it.
	const installDiffTabSpy = (absolutePath: string, hold?: Promise<void>) => {
		const tab = {
			input: {
				constructor: { name: "TabInputTextDiff" },
				original: { scheme: DIFF_VIEW_URI_SCHEME },
				modified: { fsPath: absolutePath },
			},
			label: absolutePath + ": changes (Editable)",
			isDirty: false,
		}
		Object.setPrototypeOf(tab.input, vscode.TabInputTextDiff.prototype)
		// A second, foreign diff view sits in the same workbench so a teardown that sweeps every
		// clean diff view is visible to the caller rather than invisible.
		const otherTab = {
			input: {
				constructor: { name: "TabInputTextDiff" },
				original: { scheme: DIFF_VIEW_URI_SCHEME },
				modified: { fsPath: absolutePath.replace(/([^/]+)$/, "other-task.ts") },
			},
			label: "other-task.ts: changes (Editable)",
			isDirty: false,
		}
		Object.setPrototypeOf(otherTab.input, vscode.TabInputTextDiff.prototype)
		Object.defineProperty(vscode.window.tabGroups, "all", {
			get: () => [{ tabs: [tab, otherTab] }],
			configurable: true,
		})
		const closedTabs: unknown[] = []
		vi.mocked(vscode.window.tabGroups.close).mockImplementation(async (closed) => {
			closedTabs.push(closed)
			if (hold) {
				await hold
			}
			return true
		})
		return { tab, otherTab, closedTabs }
	}

	describe("closeAllDiffViews method", () => {
		it("should close diff views including those identified by label", async () => {
			// Mock tab groups with various types of tabs
			const mockTabs: vscode.Tab[] = [
				// Normal diff view
				makeTab(
					makeDiffTabInput(DIFF_VIEW_URI_SCHEME, "/test/file1.ts"),
					`file1.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
				),
				// Diff view identified by label (for pre-opened files)
				makeTab(
					// Different scheme due to pre-opening
					makeDiffTabInput("file", "/test/file2.md"),
					`file2.md: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
				),
				// Regular file tab (should not be closed)
				makeTab(makeTextTab("/test/file3.js"), "file3.js"),
				// Dirty diff view (should not be closed)
				makeTab(
					makeDiffTabInput(DIFF_VIEW_URI_SCHEME, "/test/file4.ts"),
					`file4.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
					{ isDirty: true },
				),
			]

			// Mock the tabGroups getter
			Object.defineProperty(vscode.window.tabGroups, "all", {
				get: (): vscode.TabGroup[] => [
					{ isActive: true, viewColumn: vscode.ViewColumn.One, activeTab: undefined, tabs: mockTabs },
				],
				configurable: true,
			})

			const closedTabs: vscode.Tab[] = []
			vi.mocked(vscode.window.tabGroups.close).mockImplementation((tab) => {
				// The close API also accepts whole groups; this suite only closes tabs.
				if ("length" in tab || "tabs" in tab) {
					throw new Error("unexpected tab group close")
				}
				closedTabs.push(tab)
				return Promise.resolve(true)
			})

			// Execute closeAllDiffViews
			await diffViewProvider["closeAllDiffViews"]()

			// Verify that only the appropriate tabs were closed
			expect(closedTabs).toHaveLength(2)
			expect(closedTabs[0].label).toBe(`file1.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`)
			expect(closedTabs[1].label).toBe(`file2.md: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`)

			// Verify that the regular file and dirty diff were not closed
			expect(closedTabs.find((t) => t.label === "file3.js")).toBeUndefined()
			expect(
				closedTabs.find((t) => t.label === `file4.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)` && t.isDirty),
			).toBeUndefined()
		})
	})

	// A rejected save belongs to one task. closeAllDiffViews() closes every clean
	// diff tab in the workbench, so it would close another task's diff view while
	// that task's provider still holds its activation listener and deferred scroll
	// timer against a tab that is gone.
	describe("closeOwnDiffView method", () => {
		it("closes only this provider's tab and leaves another task's diff view open", async () => {
			const ownTab = {
				input: {
					constructor: { name: "TabInputTextDiff" },
					original: { scheme: DIFF_VIEW_URI_SCHEME },
					modified: { fsPath: `${mockCwd}/test.ts` },
				},
				isDirty: false,
			}
			const otherTaskTab = {
				input: {
					constructor: { name: "TabInputTextDiff" },
					original: { scheme: DIFF_VIEW_URI_SCHEME },
					modified: { fsPath: `${mockCwd}/other-task.ts` },
				},
				isDirty: false,
			}
			for (const tab of [ownTab, otherTaskTab]) {
				Object.setPrototypeOf(tab.input, vscode.TabInputTextDiff.prototype)
			}
			Object.defineProperty(vscode.window.tabGroups, "all", {
				get: () => [{ tabs: [ownTab, otherTaskTab] }],
				configurable: true,
			})
			const closedTabs: unknown[] = []
			vi.mocked(vscode.window.tabGroups.close).mockImplementation((tab) => {
				closedTabs.push(tab)
				return Promise.resolve(true)
			})

			await diffViewProvider["closeOwnDiffView"](path.join(mockCwd, "test.ts"))

			expect(closedTabs).toEqual([ownTab])
		})

		it("leaves another task's tab when the same basename sits in another directory", async () => {
			// Two tasks can edit files with the same name. Matching by basename alone
			// would close the other task's clean tab, so the tab's own URI has to decide.
			const ownTab = {
				input: {
					constructor: { name: "TabInputTextDiff" },
					original: { scheme: DIFF_VIEW_URI_SCHEME },
					modified: { fsPath: `${mockCwd}/test.ts` },
				},
				label: `test.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
				isDirty: false,
			}
			const sameNameOtherDir = {
				input: {
					constructor: { name: "TabInputTextDiff" },
					original: { scheme: DIFF_VIEW_URI_SCHEME },
					modified: { fsPath: "/other-cwd/test.ts" },
				},
				label: `test.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
				isDirty: false,
			}
			// A pre-opened file's tab is identified by its label, so the URI check is the
			// only thing that can tell the two apart here.
			const labelOnlyOtherDir = {
				input: { uri: { fsPath: "/other-cwd/test.ts" } },
				label: `test.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
				isDirty: false,
			}
			const labelOnlyOwn = {
				input: { uri: { fsPath: `${mockCwd}/test.ts` } },
				label: `test.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
				isDirty: false,
			}
			for (const tab of [ownTab, sameNameOtherDir]) {
				Object.setPrototypeOf(tab.input, vscode.TabInputTextDiff.prototype)
			}
			Object.defineProperty(vscode.window.tabGroups, "all", {
				get: () => [{ tabs: [ownTab, sameNameOtherDir, labelOnlyOtherDir, labelOnlyOwn] }],
				configurable: true,
			})
			const closedTabs: unknown[] = []
			vi.mocked(vscode.window.tabGroups.close).mockImplementation((tab) => {
				closedTabs.push(tab)
				return Promise.resolve(true)
			})

			await diffViewProvider["closeOwnDiffView"](path.join(mockCwd, "test.ts"))

			expect(closedTabs).toEqual([ownTab, labelOnlyOwn])
		})

		it("leaves a Source Control diff the user has open for the same file", async () => {
			// A git diff of the same file is the user's tab, not this task's, so a reset
			// must not close it.
			const ownTab = {
				input: {
					constructor: { name: "TabInputTextDiff" },
					original: { scheme: DIFF_VIEW_URI_SCHEME },
					modified: { fsPath: `${mockCwd}/test.ts` },
				},
				isDirty: false,
			}
			const gitDiffTab = {
				input: {
					constructor: { name: "TabInputTextDiff" },
					original: { scheme: "git" },
					modified: { fsPath: `${mockCwd}/test.ts` },
				},
				isDirty: false,
			}
			for (const tab of [ownTab, gitDiffTab]) {
				Object.setPrototypeOf(tab.input, vscode.TabInputTextDiff.prototype)
			}
			Object.defineProperty(vscode.window.tabGroups, "all", {
				get: () => [{ tabs: [ownTab, gitDiffTab] }],
				configurable: true,
			})
			const closedTabs: unknown[] = []
			vi.mocked(vscode.window.tabGroups.close).mockImplementation((tab) => {
				closedTabs.push(tab)
				return Promise.resolve(true)
			})

			await diffViewProvider["closeOwnDiffView"](path.join(mockCwd, "test.ts"))

			expect(closedTabs).toEqual([ownTab])
		})

		// The closer has to recognise the tab the opener handed it. openDiffEditor() reuses a diff tab
		// through arePathsEqual while closeOwnDiffView() compared spellings, so on Windows the opener
		// could pick up a tab the closure then missed, leaving it open after reset() cleared the
		// provider state. Which two spellings count as one file is a property of the platform's path
		// comparison, so the expectation states agreement with that comparison rather than hard-coding
		// what Windows does: the Windows lane requires the fold, a case-sensitive lane requires the
		// closer not to be more eager than the opener.
		const targetOf = (): string => path.resolve(path.join(mockCwd, "test.ts"))
		const otherCasingOf = (p: string): string => p.replace(/([^\\/]+)$/, (last) => last.toUpperCase())
		const makeOwnDiffTabForClosure = (modifiedFsPath: string) => {
			const tab = {
				input: {
					constructor: { name: "TabInputTextDiff" },
					original: { scheme: DIFF_VIEW_URI_SCHEME },
					modified: { fsPath: modifiedFsPath },
				},
				isDirty: false,
			}
			Object.setPrototypeOf(tab.input, vscode.TabInputTextDiff.prototype)
			return tab
		}

		it("closes its own tab whichever casing of the target that tab carries", async () => {
			const target = targetOf()
			const sameSpellingTab = makeOwnDiffTabForClosure(target)
			const otherSpellingTab = makeOwnDiffTabForClosure(otherCasingOf(target))
			const otherTaskTab = makeOwnDiffTabForClosure(path.join(path.dirname(target), "other-task.ts"))
			Object.defineProperty(vscode.window.tabGroups, "all", {
				get: () => [{ tabs: [sameSpellingTab, otherSpellingTab, otherTaskTab] }],
				configurable: true,
			})
			const closedTabs: unknown[] = []
			vi.mocked(vscode.window.tabGroups.close).mockImplementation((closed) => {
				closedTabs.push(closed)
				return Promise.resolve(true)
			})

			await diffViewProvider["closeOwnDiffView"](path.join(mockCwd, "test.ts"))

			expect(closedTabs).toContain(sameSpellingTab)
			// Another task's file is still another task's file, casing or no casing.
			expect(closedTabs).not.toContain(otherTaskTab)
			expect(closedTabs.includes(otherSpellingTab)).toBe(
				arePathsEqual(otherSpellingTab.input.modified.fsPath, target),
			)
		})

		it("recognises the label-identified tab through the same comparison it uses for scheme tabs", async () => {
			const target = targetOf()
			const ownLabel = `${path.basename(target)}: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`
			const labelTab = {
				input: { uri: { fsPath: path.join(otherCasingOf(path.dirname(target)), path.basename(target)) } },
				label: ownLabel,
				isDirty: false,
			}
			const otherTaskLabelTab = {
				input: { uri: { fsPath: target } },
				label: `other-task.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
				isDirty: false,
			}
			Object.defineProperty(vscode.window.tabGroups, "all", {
				get: () => [{ tabs: [labelTab, otherTaskLabelTab] }],
				configurable: true,
			})
			const closedTabs: unknown[] = []
			vi.mocked(vscode.window.tabGroups.close).mockImplementation((closed) => {
				closedTabs.push(closed)
				return Promise.resolve(true)
			})

			await diffViewProvider["closeOwnDiffView"](path.join(mockCwd, "test.ts"))

			expect(closedTabs.includes(labelTab)).toBe(arePathsEqual(labelTab.input.uri.fsPath, target))
			// The label still gates: sharing the comparison does not turn every tab that points at the
			// target into this provider's tab.
			expect(closedTabs).not.toContain(otherTaskLabelTab)
		})
	})

	it("reset() closes only this provider's tab, not another task's", async () => {
		// A guard rejection belongs to one task, and every tool caller resets that
		// task's provider in its catch block, so the teardown must stay inside this
		// provider's view.
		const ownTab = {
			input: {
				constructor: { name: "TabInputTextDiff" },
				original: { scheme: DIFF_VIEW_URI_SCHEME },
				modified: { fsPath: `${mockCwd}/test.ts` },
			},
			label: `test.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
			isDirty: false,
		}
		const otherTaskTab = {
			input: {
				constructor: { name: "TabInputTextDiff" },
				original: { scheme: DIFF_VIEW_URI_SCHEME },
				modified: { fsPath: `${mockCwd}/other-task.ts` },
			},
			label: `other-task.ts: ${DIFF_VIEW_LABEL_CHANGES} (Editable)`,
			isDirty: false,
		}
		for (const tab of [ownTab, otherTaskTab]) {
			Object.setPrototypeOf(tab.input, vscode.TabInputTextDiff.prototype)
		}
		Object.defineProperty(vscode.window.tabGroups, "all", {
			get: () => [{ tabs: [ownTab, otherTaskTab] }],
			configurable: true,
		})
		const closedTabs: unknown[] = []
		vi.mocked(vscode.window.tabGroups.close).mockImplementation((tab) => {
			closedTabs.push(tab)
			return Promise.resolve(true)
		})

		diffViewProvider["relPath"] = "test.ts"
		await diffViewProvider.reset()

		expect(closedTabs).toEqual([ownTab])
	})

	// The flow-level version of the tab-scoping check above: a rejected edit is one task's
	// business, so its teardown must not reach into another task's diff view. Asserted
	// through revertChanges() and the tabs themselves rather than through the private
	// helper the teardown now calls, so it stays true whichever helper is used.
	it("revertChanges() leaves another task's diff view open", async () => {
		const ownTab = {
			input: {
				constructor: { name: "TabInputTextDiff" },
				original: { scheme: DIFF_VIEW_URI_SCHEME },
				modified: { fsPath: `${mockCwd}/test.ts` },
			},
			label: `test.ts: changes (Editable)`,
			isDirty: false,
		}
		const otherTaskTab = {
			input: {
				constructor: { name: "TabInputTextDiff" },
				original: { scheme: DIFF_VIEW_URI_SCHEME },
				modified: { fsPath: `${mockCwd}/other-task.ts` },
			},
			label: `other-task.ts: changes (Editable)`,
			isDirty: false,
		}
		for (const tab of [ownTab, otherTaskTab]) {
			Object.setPrototypeOf(tab.input, vscode.TabInputTextDiff.prototype)
		}
		Object.defineProperty(vscode.window.tabGroups, "all", {
			get: () => [{ tabs: [ownTab, otherTaskTab] }],
			configurable: true,
		})
		const closedTabs: unknown[] = []
		vi.mocked(vscode.window.tabGroups.close).mockImplementation((tab) => {
			closedTabs.push(tab)
			return Promise.resolve(true)
		})
		vi.mocked(vscode.workspace.applyEdit).mockResolvedValue(true)
		diffViewProvider["relPath"] = "test.ts"
		diffViewProvider["editType"] = "modify"
		diffViewProvider["originalContent"] = "original"
		diffViewProvider["activeDiffEditor"] = {
			document: {
				uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
				getText: vi.fn().mockReturnValue("content"),
				positionAt: vi.fn().mockReturnValue({ line: 0, character: 0 }),
				isDirty: false,
				save: vi.fn().mockResolvedValue(undefined),
			},
		} as unknown as vscode.TextEditor
		// The tail steps are not what this assertion is about: stub them so the spy counts
		// only the revert pass's own tab work.
		diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
		diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
		diffViewProvider["reset"] = vi.fn().mockResolvedValue(undefined)

		await diffViewProvider.revertChanges()

		expect(closedTabs).toEqual([ownTab])
	})

	// The one closeAllDiffViews() call site that survives is reset()'s fallback for when
	// the provider no longer knows which file it was editing. That site is chosen, not
	// overlooked: with no path to scope to, sweeping every clean diff view is all that is
	// left, and this test is what says so out loud.
	it("reset() without a relPath still closes every clean diff view", async () => {
		const ownTab = {
			input: {
				constructor: { name: "TabInputTextDiff" },
				original: { scheme: DIFF_VIEW_URI_SCHEME },
				modified: { fsPath: `${mockCwd}/test.ts` },
			},
			isDirty: false,
		}
		const otherTab = {
			input: {
				constructor: { name: "TabInputTextDiff" },
				original: { scheme: DIFF_VIEW_URI_SCHEME },
				modified: { fsPath: `${mockCwd}/other-task.ts` },
			},
			isDirty: false,
		}
		for (const tab of [ownTab, otherTab]) {
			Object.setPrototypeOf(tab.input, vscode.TabInputTextDiff.prototype)
		}
		Object.defineProperty(vscode.window.tabGroups, "all", {
			get: () => [{ tabs: [ownTab, otherTab] }],
			configurable: true,
		})
		const closedTabs: unknown[] = []
		vi.mocked(vscode.window.tabGroups.close).mockImplementation((tab) => {
			closedTabs.push(tab)
			return Promise.resolve(true)
		})
		diffViewProvider["relPath"] = undefined

		await diffViewProvider["reset"]()

		expect(closedTabs).toEqual([ownTab, otherTab])
	})

	describe("saveDirectly method", () => {
		beforeEach(() => {
			// Mock vscode functions
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())
			vi.mocked(vscode.languages.getDiagnostics).mockReturnValue([])

			// Baseline for the single-writer flow these tests encode: the file was read
			// before the write, so the observation registry holds the version token the
			// guarded write recomputes and compares, and the target exists on disk.
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, "v1")
			vi.mocked(computeVersionToken).mockResolvedValue("v1")
			vi.mocked(fs.access).mockResolvedValue(undefined)
		})

		it("should write content directly to file without opening diff view", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()

			const result = await diffViewProvider.saveDirectly("test.ts", "new content", true, true, 2000)

			// Verify file was written via safeWriteText
			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")
			expect(safeWriteText).toHaveBeenCalledWith(`${mockCwd}/test.ts`, "new content", {
				isCancelled: expect.any(Function),
			})

			// Verify file was opened without focus
			expect(vscode.window.showTextDocument).toHaveBeenCalledWith(
				expect.objectContaining({ fsPath: `${mockCwd}/test.ts` }),
				{ preview: false, preserveFocus: true },
			)

			// Verify diagnostics were checked after delay
			expect(mockDelay).toHaveBeenCalledWith(2000)
			expect(vscode.languages.getDiagnostics).toHaveBeenCalled()

			// Verify result
			expect(result.newProblemsMessage).toBe("")
			expect(result.userEdits).toBeUndefined()
			expect(result.finalContent).toBe("new content")
		})

		it("should not open file when openWithoutFocus is false", async () => {
			await diffViewProvider.saveDirectly("test.ts", "new content", false, true, 1000)

			// Verify file was written via safeWriteText
			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")
			expect(safeWriteText).toHaveBeenCalledWith(`${mockCwd}/test.ts`, "new content", {
				isCancelled: expect.any(Function),
			})

			// Verify file was NOT opened
			expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
		})

		it("publishes an approved outside-workspace target", async () => {
			// The tool layer classified this path as outside every workspace folder, put it in
			// front of the user, and the user approved. The guard must not then reject the
			// write it was told about.
			vi.mocked(fs.access).mockRejectedValue({ code: "ENOENT" })
			vi.mocked(computeVersionToken).mockResolvedValue("v1")

			await diffViewProvider.saveDirectly(
				"../outside.ts",
				"new content",
				false,
				true,
				1000,
				"create",
				undefined,
				true,
				path.resolve(mockCwd, "../outside.ts"),
			)

			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")
			expect(safeWriteText).toHaveBeenCalledWith(`${mockCwd}/../outside.ts`, "new content", {
				isCancelled: expect.any(Function),
			})
		})

		it("rejects the same escape when no approval was obtained", async () => {
			// The flag is what carries the approval; without it the containment line inside the
			// publish helper still holds.
			vi.mocked(fs.access).mockRejectedValue({ code: "ENOENT" })
			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")

			await expect(
				diffViewProvider.saveDirectly("../outside.ts", "new content", false, true, 1000, "create"),
			).rejects.toThrow("Path resolves outside the workspace")

			expect(safeWriteText).not.toHaveBeenCalled()
		})

		it("does not save a dirty buffer in the memory-only diagnostics path", async () => {
			// The guarded publish already committed the accepted content. Saving a dirty
			// buffer here would republish its stale bytes through VS Code's unguarded save
			// path, over what the guard wrote.
			const dirtyDoc = {
				isDirty: true,
				save: vi.fn().mockResolvedValue(undefined),
			} as unknown as vscode.TextDocument
			vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(dirtyDoc)

			await diffViewProvider.saveDirectly("test.ts", "new content", false, true, 0)

			expect(vscode.workspace.openTextDocument).toHaveBeenCalledWith(
				expect.objectContaining({ fsPath: `${mockCwd}/test.ts` }),
			)
			expect(dirtyDoc.save).not.toHaveBeenCalled()
		})

		it("reconciles an already-open target document after the guarded publish", async () => {
			// guardedWrite wrote the published bytes to disk directly; the open
			// buffer still holds the pre-publish text, and its dirty state means
			// VS Code's ordinary save path would republish those stale bytes over
			// what the guard committed. saveDirectly must reconcile the buffer
			// before returning: reverting reloads the published bytes and clears
			// the dirty flag.
			const openDirtyDoc = {
				uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
				isDirty: true,
				// The buffer already holds the published content, so reloading it loses no edits.
				getText: () => "new content",
				save: vi.fn().mockResolvedValue(undefined),
			}
			const docDouble = openDirtyDoc as unknown as vscode.TextDocument // Structural double: the revert path only reads uri and dirty state.
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.push(docDouble)
			try {
				// The revert command reloads the published bytes: the double's
				// dirty flag clears when the revert runs, as it does in the editor.
				vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command: string) => {
					if (command === "workbench.action.files.revert") {
						openDirtyDoc.isDirty = false
					}
				})

				await diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0)

				expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.files.revert")
				// The reconcile is a revert, not a save: saving would republish the
				// stale buffer bytes over the publish.
				expect(openDirtyDoc.save).not.toHaveBeenCalled()
			} finally {
				documents.splice(documents.indexOf(docDouble), 1)
				vi.mocked(vscode.commands.executeCommand).mockReset()
			}
		})

		it("reconciles the file document when a virtual document with the same fsPath is listed first", async () => {
			// A diff editor lists its virtual side under the fsPath of the file it is
			// comparing, and textDocuments can report that document before the real
			// buffer. The reconciliation has to pick the file document: aimed at the
			// virtual side it reverts a document that was never stale, leaves the dirty
			// buffer holding the pre-publish bytes, and reports success - and the buffer's
			// next save republishes those stale bytes over what the guard committed.
			const virtualDoc = {
				uri: { fsPath: `${mockCwd}/test.ts`, scheme: "diff" },
				isDirty: false,
				getText: () => "virtual side of the diff",
				save: vi.fn().mockResolvedValue(undefined),
			}
			const openDirtyDoc = {
				uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
				isDirty: true,
				getText: () => "new content",
				save: vi.fn().mockResolvedValue(undefined),
			}
			const virtualDouble = virtualDoc as unknown as vscode.TextDocument // Structural double
			const fileDouble = openDirtyDoc as unknown as vscode.TextDocument // Structural double
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.push(virtualDouble, fileDouble)
			try {
				// The revert command has no resource argument, so the document the
				// reconciliation activates is the document that gets reverted. Clearing the
				// dirty flag only for the document that was activated is what makes an aimed
				// -at-the-virtual-side reconciliation visible in the assertions below.
				const activated: unknown[] = []
				vi.mocked(vscode.window.showTextDocument).mockImplementation(async (document) => {
					activated.push(document)
					// Structural double: saveDirectly awaits the activation and never reads the
					// returned editor, so the object carries only the document it activated.
					return { document } as unknown as vscode.TextEditor
				})
				vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command: unknown) => {
					if (command === "workbench.action.files.revert" && activated[activated.length - 1] === fileDouble) {
						openDirtyDoc.isDirty = false
					}
				})

				await diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0)

				expect(vscode.window.showTextDocument).toHaveBeenCalledWith(
					fileDouble,
					expect.objectContaining({ preserveFocus: false }),
				)
				expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.files.revert")
				// The stale buffer is the one that was reconciled.
				expect(openDirtyDoc.isDirty).toBe(false)
				expect(virtualDoc.isDirty).toBe(false)
				expect(virtualDoc.save).not.toHaveBeenCalled()
				expect(openDirtyDoc.save).not.toHaveBeenCalled()
			} finally {
				documents.splice(documents.indexOf(virtualDouble), 1)
				documents.splice(documents.indexOf(fileDouble), 1)
				vi.mocked(vscode.window.showTextDocument).mockReset()
				vi.mocked(vscode.commands.executeCommand).mockReset()
			}
		})
		it("keeps a dirty buffer with different unsaved edits and reports the conflict", async () => {
			// The user has unsaved edits in the open target that differ from what the guard
			// published. Reverting would discard them, so the buffer is retained and the
			// conflict is reported instead; the published content stays on disk.
			const userEditedDoc = {
				uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
				isDirty: true,
				getText: () => "user unsaved edit",
				save: vi.fn().mockResolvedValue(undefined),
			}
			const docDouble = userEditedDoc as unknown as vscode.TextDocument
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.push(docDouble)
			try {
				const conflict = await diffViewProvider
					.saveDirectly("test.ts", "new content", false, false, 0)
					.catch((error: unknown) => error)
				expect(conflict).toBeInstanceOf(CommittedWriteBufferConflictError)
				expect((conflict as Error).name).toBe("CommittedWriteBufferConflictError")
				// The model must be told the write is committed and must not retry the edit.
				expect((conflict as Error).message).toContain("write is already committed")
				expect((conflict as Error).message).toContain("do not retry")
				expect((conflict as Error).message).not.toContain("then retry")

				// No revert ran: the user's edits are still in the buffer.
				expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.files.revert")
				expect(documents).toContain(docDouble)
				expect(userEditedDoc.save).not.toHaveBeenCalled()
			} finally {
				documents.splice(documents.indexOf(docDouble), 1)
			}
		})

		it("fails the write when the reconcile leaves the target dirty", async () => {
			// The revert command rejects and the buffer stays dirty: reporting
			// success would leave VS Code's ordinary save path free to republish
			// the stale buffer over the guarded bytes. saveDirectly must close the
			// tab and reopen the document from disk, and when the reopened buffer
			// is still dirty it must fail instead of reporting success - the
			// diagnostics/open path must not run over a dirty target.
			const staleDoc = {
				uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
				isDirty: true,
				getText: () => "new content",
				save: vi.fn().mockResolvedValue(undefined),
			}
			const docDouble = staleDoc as unknown as vscode.TextDocument // Structural double: the reconcile path only reads uri and dirty state.
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.push(docDouble)
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = closeFileTab
			try {
				vi.mocked(vscode.commands.executeCommand).mockRejectedValue(new Error("revert command failed"))

				await expect(diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0)).rejects.toThrow(
					"still dirty after the guarded publish",
				)

				// The stale buffer is taken out of the save path: the tab was closed
				// and the document reopened from disk before the failure surfaced,
				// so a later save reads the published bytes, not the stale ones.
				expect(closeFileTab).toHaveBeenCalledWith(`${mockCwd}/test.ts`)
				expect(vscode.workspace.openTextDocument).toHaveBeenCalledWith(
					expect.objectContaining({ fsPath: `${mockCwd}/test.ts` }),
				)
				expect(staleDoc.save).not.toHaveBeenCalled()
			} finally {
				documents.splice(documents.indexOf(docDouble), 1)
				vi.mocked(vscode.commands.executeCommand).mockReset()
			}
		})

		it("reports the buffer conflict when the publish committed but was not durable", async () => {
			// Row 4733310129: the rename landed and only the parent-directory fsync failed, so the bytes
			// at the target path are this save's. An open buffer holding different unsaved edits is
			// then a committed-write conflict, not a failed write: the model must not re-apply the
			// publish, and the durability fact has to travel inside that report rather than replace it.
			const userEditedDoc = {
				uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
				isDirty: true,
				getText: () => "user unsaved edit",
				save: vi.fn().mockResolvedValue(undefined),
			}
			const docDouble = userEditedDoc as unknown as vscode.TextDocument // Structural double: the reconcile path reads uri, isDirty and getText only.
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.push(docDouble)
			const { PostCommitDurabilityError, safeWriteText } =
				await import("../../../services/file-safety/safeWriteText")
			vi.mocked(safeWriteText).mockRejectedValueOnce(
				new PostCommitDurabilityError(`${mockCwd}/test.ts`, new Error("directory fsync failed"), null, "v2"),
			)
			try {
				const failure = await diffViewProvider
					.saveDirectly("test.ts", "new content", false, false, 0)
					.catch((error: unknown) => error)
				expect(failure).toBeInstanceOf(CommittedWriteBufferConflictError)
				expect((failure as Error).message).toContain("the buffer held unsaved edits")
				expect((failure as Error).message).toContain("directory entry may not be durable")
				expect((failure as Error).cause).toBeInstanceOf(PostCommitDurabilityError)
				// The session records the committed publish: that is the state revertChanges reads at
				// DiffViewProvider.ts:1102 to refuse a rollback and to report the conflict at :1269.
				expect(diffViewProvider["committedPublish"]).toEqual({
					path: `${mockCwd}/test.ts`,
					content: "new content",
				})
				// The user's edits survive: no revert command ran, and the buffer was never saved.
				expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.files.revert")
				expect(userEditedDoc.save).not.toHaveBeenCalled()
			} finally {
				documents.splice(documents.indexOf(docDouble), 1)
			}
		})

		it("reconciles the open buffer and still hands the durability failure to the caller", async () => {
			// The same committed-but-not-durable outcome with no buffer conflict: the published bytes
			// are on disk, so the open document is reconciled to them - an ordinary VS Code save of
			// its stale text would otherwise republish over them - and only then does the typed
			// durability error reach the caller, whose guidance says do not re-issue the write.
			const openDoc = {
				uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
				isDirty: true,
				getText: () => "new content",
				save: vi.fn().mockResolvedValue(undefined),
			}
			const docDouble = openDoc as unknown as vscode.TextDocument // Structural double: revertDocument drives the revert command and reads isDirty.
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.push(docDouble)
			vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command: string) => {
				if (command === "workbench.action.files.revert") {
					openDoc.isDirty = false
				}
				return undefined
			})
			const { PostCommitDurabilityError, safeWriteText } =
				await import("../../../services/file-safety/safeWriteText")
			vi.mocked(safeWriteText).mockRejectedValueOnce(
				new PostCommitDurabilityError(`${mockCwd}/test.ts`, new Error("directory fsync failed"), null, "v2"),
			)
			try {
				await expect(diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0)).rejects.toThrow(
					PostCommitDurabilityError,
				)
				// The buffer was reconciled before the error surfaced, and never saved through VS Code.
				expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.files.revert")
				expect(openDoc.save).not.toHaveBeenCalled()
				expect(diffViewProvider["committedPublish"]).toEqual({
					path: `${mockCwd}/test.ts`,
					content: "new content",
				})
			} finally {
				documents.splice(documents.indexOf(docDouble), 1)
				vi.mocked(vscode.commands.executeCommand).mockReset()
			}
		})

		it("keeps the committed state when the durability failure cannot name the version", async () => {
			// The commit stands whether or not the post-commit stat could name the version: the failure
			// is the directory entry, not the rename (safeWriteText.ts:120-126). So the committed
			// publish is recorded for this shape of the error too, and the caller still receives the
			// error whose guidance is to read the file again rather than re-issue the write.
			const { PostCommitDurabilityError, safeWriteText } =
				await import("../../../services/file-safety/safeWriteText")
			vi.mocked(safeWriteText).mockRejectedValueOnce(
				new PostCommitDurabilityError(`${mockCwd}/test.ts`, new Error("directory fsync failed")),
			)
			await expect(diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0)).rejects.toThrow(
				PostCommitDurabilityError,
			)
			expect(diffViewProvider["committedPublish"], "a commit with no nameable version is still a commit").toEqual(
				{
					path: `${mockCwd}/test.ts`,
					content: "new content",
				},
			)
		})

		it("reconciles a buffer the host lists under the path the guard resolved", async () => {
			// Row 4733304860. The caller named test.ts; the guard published through the identity it
			// resolved, and the host lists this file's open buffer under THAT spelling. A lookup
			// restricted to the requested name finds nothing, reports a clean save, and leaves a buffer
			// holding pre-publish text free to republish it over what committed on the next save.
			const aliasDoc = {
				uri: { fsPath: "/real/cwd/real.ts", scheme: "file" },
				isDirty: false,
				getText: () => "content from before the publish",
				save: vi.fn().mockResolvedValue(undefined),
			}
			const docDouble = aliasDoc as unknown as vscode.TextDocument // Structural double: the reconcile path reads uri, getText and isDirty.
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.push(docDouble)
			// The workspace root is the link: the guard resolves the target to a different spelling
			// and the host lists the file's buffer under the resolved one.
			vi.mocked(fs.realpath).mockImplementation(async (target) => {
				const key = String(target)
				if (key === `${mockCwd}/test.ts`) {
					return "/real/cwd/real.ts"
				}
				return key === mockCwd ? "/real/cwd" : key
			})
			try {
				await diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0)
				// Reconciled by reloading the published bytes, not by saving the buffer's own stale text.
				expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.files.revert")
				expect(aliasDoc.save).not.toHaveBeenCalled()
			} finally {
				documents.splice(documents.indexOf(docDouble), 1)
				// The module-level double resolves a path to itself; put that back for later rows.
				vi.mocked(fs.realpath).mockImplementation(async (target) => String(target))
			}
		})

		it("reports the committed-write conflict for a buffer listed under the resolved path", async () => {
			// The same identity, the other verdict: the buffer holds edits the user never saved and
			// they differ from what landed, so reverting would throw the user's typing away. The
			// publish committed, so what the caller must not do is re-apply the write - which is what
			// the shared committed-write conflict tells it, with the durability clause absent because
			// nothing about durability failed here.
			const aliasDoc = {
				uri: { fsPath: "/real/cwd/real.ts", scheme: "file" },
				isDirty: true,
				getText: () => "user unsaved edit",
				save: vi.fn().mockResolvedValue(undefined),
			}
			const docDouble = aliasDoc as unknown as vscode.TextDocument // Structural double: the conflict branch reads uri, isDirty and getText.
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.push(docDouble)
			// The workspace root is the link: the guard resolves the target to a different spelling
			// and the host lists the file's buffer under the resolved one.
			vi.mocked(fs.realpath).mockImplementation(async (target) => {
				const key = String(target)
				if (key === `${mockCwd}/test.ts`) {
					return "/real/cwd/real.ts"
				}
				return key === mockCwd ? "/real/cwd" : key
			})
			try {
				const failure = await diffViewProvider
					.saveDirectly("test.ts", "new content", false, false, 0)
					.catch((error: unknown) => error)
				expect(failure).toBeInstanceOf(CommittedWriteBufferConflictError)
				expect((failure as Error).message).toContain("the buffer held unsaved edits")
				expect((failure as Error).cause).toBeUndefined()
				// The buffer is the caller's next step, so it was not silently reverted away.
				expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.files.revert")
				expect(aliasDoc.save).not.toHaveBeenCalled()
			} finally {
				documents.splice(documents.indexOf(docDouble), 1)
				// The module-level double resolves a path to itself; put that back for later rows.
				vi.mocked(fs.realpath).mockImplementation(async (target) => String(target))
			}
		})

		it("keeps reconciling the requested buffer when the identity lookup fails", async () => {
			// Row 4733304860, the failure shape. The guard REFUSES a write when the target cannot be
			// canonicalized - a symlink loop included. This lookup runs after the publish committed:
			// inheriting that refusal would report a committed save as a failure and still leave the
			// stale buffer open, so a resolution error here falls back to the lexical match. The guard
			// resolves the target five times - before the chain, twice while naming the lock (the
			// authorization and the key that authorization returns), and twice again under the
			// lock - so the sixth attempt is this lookup and only it fails.
			const aliasDoc = {
				uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
				isDirty: false,
				getText: () => "content from before the publish",
				save: vi.fn().mockResolvedValue(undefined),
			}
			const docDouble = aliasDoc as unknown as vscode.TextDocument // Structural double: the reconcile path reads uri, getText and isDirty.
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.push(docDouble)
			let targetLookups = 0
			vi.mocked(fs.realpath).mockImplementation(async (target) => {
				const key = String(target)
				if (key === `${mockCwd}/test.ts`) {
					targetLookups += 1
					if (targetLookups > 5) {
						throw Object.assign(new Error("too many symbolic links encountered"), { code: "ELOOP" })
					}
				}
				return key
			})
			try {
				await diffViewProvider.saveDirectly("test.ts", "new content", false, false, 0)
				expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.files.revert")
				expect(aliasDoc.save).not.toHaveBeenCalled()
				expect(targetLookups, "the guard resolves the target five times; this lookup is the sixth").toBe(6)
			} finally {
				documents.splice(documents.indexOf(docDouble), 1)
				// The module-level double resolves a path to itself; put that back for later rows.
				vi.mocked(fs.realpath).mockImplementation(async (target) => String(target))
			}
		})
		it("should skip diagnostics when diagnosticsEnabled is false", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()
			vi.mocked(vscode.languages.getDiagnostics).mockClear()

			await diffViewProvider.saveDirectly("test.ts", "new content", true, false, 1000)

			// Verify file was written via safeWriteText
			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")
			expect(safeWriteText).toHaveBeenCalledWith(`${mockCwd}/test.ts`, "new content", {
				isCancelled: expect.any(Function),
			})

			// Verify delay was NOT called
			expect(mockDelay).not.toHaveBeenCalled()
			// getDiagnostics is called once for pre-diagnostics, but not for post-diagnostics
			expect(vscode.languages.getDiagnostics).toHaveBeenCalledTimes(1)
		})

		it("should handle negative delay values", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()

			await diffViewProvider.saveDirectly("test.ts", "new content", true, true, -500)

			// Verify delay was called with 0 (safe minimum)
			expect(mockDelay).toHaveBeenCalledWith(0)
		})

		it("should store results for formatFileWriteResponse", async () => {
			await diffViewProvider.saveDirectly("test.ts", "new content", true, true, 1000)

			// Verify internal state was updated
			expect(diffViewProvider.newProblemsMessage).toBe("")
			expect(diffViewProvider.userEdits).toBeUndefined()
			expect(diffViewProvider["relPath"]).toBe("test.ts")
			expect(diffViewProvider["newContent"]).toBe("new content")
		})

		describe("guarded write (S4b, epic #1375)", () => {
			const enoent = () => Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })

			it("rejects an unobserved write to an existing file with the read-first remediation", async () => {
				mockTask.observationRegistry.clear()

				await expect(diffViewProvider.saveDirectly("test.ts", "new content", true, false, 0)).rejects.toThrow(
					"File already exists at test.ts and was not read before this write -- read the file first, then retry.",
				)
				expect(safeWriteText).not.toHaveBeenCalled()
			})

			it("creates an unobserved file when the target is absent", async () => {
				mockTask.observationRegistry.clear()
				vi.mocked(fs.access).mockRejectedValue(enoent())

				await diffViewProvider.saveDirectly("test.ts", "new content", true, false, 0)

				expect(safeWriteText).toHaveBeenCalledWith(`${mockCwd}/test.ts`, "new content", {
					isCancelled: expect.any(Function),
				})
			})

			it("leaves no directories behind when the guard rejects the write", async () => {
				// A rejected guard must not touch the filesystem at all. Creating the parent
				// directories before the guard runs would leave empty directories behind - and
				// for an outside-workspace target, outside the workspace. safeWriteText creates
				// missing parents itself at publish time.
				mockTask.observationRegistry.clear()
				vi.mocked(createDirectoriesForFile).mockClear()

				await expect(
					diffViewProvider.saveDirectly("nested/dir/test.ts", "new content", true, false, 0),
				).rejects.toThrow("File already exists at nested/dir/test.ts")

				expect(createDirectoriesForFile).not.toHaveBeenCalled()
				expect(safeWriteText).not.toHaveBeenCalled()
			})

			it("rejects an observed write whose version token is stale", async () => {
				// The file changed on disk after the read that recorded "v1".
				vi.mocked(computeVersionToken).mockResolvedValue("v2")

				const result = diffViewProvider.saveDirectly("test.ts", "new content", true, false, 0)

				await expect(result).rejects.toThrow("Stale version")
				await expect(result).rejects.toThrow("re-read the file, then retry.")
				expect(safeWriteText).not.toHaveBeenCalled()
			})

			it("rejects an unobserved edit-kind write before any I/O", async () => {
				mockTask.observationRegistry.clear()

				await expect(
					diffViewProvider.saveDirectly("test.ts", "new content", true, false, 0, "edit"),
				).rejects.toThrow("File not read yet -- read the file, then retry.")
				expect(safeWriteText).not.toHaveBeenCalled()
				expect(fs.access).not.toHaveBeenCalled()
			})

			it("recreates an observed file that vanished after the read", async () => {
				vi.mocked(fs.access).mockRejectedValue(enoent())

				await diffViewProvider.saveDirectly("test.ts", "new content", true, false, 0)

				expect(safeWriteText).toHaveBeenCalledWith(`${mockCwd}/test.ts`, "new content", {
					isCancelled: expect.any(Function),
				})
			})

			it("fails closed when the owning task has been collected", async () => {
				// A real WeakRef cannot be forced to deref to undefined deterministically
				// (GC timing), so a structural stub stands in for the collected reference.
				diffViewProvider["taskRef"] = { deref: () => undefined } as unknown as WeakRef<Task>

				await expect(diffViewProvider.saveDirectly("test.ts", "new content", true, false, 0)).rejects.toThrow(
					"Cannot guard the write: the owning task is no longer available",
				)
				expect(safeWriteText).not.toHaveBeenCalled()
			})
		})
	})

	describe("saveChanges guarded publish (S4b follow-up #44)", () => {
		// Synthetic stat the preview observation tokenizes with the real (unmocked)
		// versionTokenOfStat. Cast: the mock only implements the members the tool
		// and versionToken read.
		const previewStats = {
			isDirectory: () => false,
			dev: BigInt(1),
			ino: BigInt(2),
			size: BigInt(300),
			mtimeNs: BigInt(4_000_000_000n),
			ctimeNs: BigInt(5_000_000_000n),
		} as unknown as BigIntStats

		// A second disk identity, one size away: distinct tokens on the two sides of an adoption
		// are what turn "the entry names this token" into "the entry moved".
		const priorStats = { ...previewStats, size: BigInt(299) } as unknown as BigIntStats
		const priorToken = versionTokenOfStat(priorStats)

		// Structural TextEditor double for the open()/saveChanges flow: only the
		// members they touch. One documented unknown cast stands in for the full
		// vscode.TextEditor type (avoids any casts; see AGENTS.md).
		const mockTextEditor = (fsPath: string, text = ""): vscode.TextEditor =>
			({
				document: {
					uri: { fsPath, scheme: "file" },
					getText: vi.fn().mockReturnValue(text),
					lineCount: 0,
					encoding: "utf8",
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			}) as unknown as vscode.TextEditor

		// Structural TextDocument double for the onDidOpenTextDocument callback.
		const mockTextDocument = (fsPath: string): vscode.TextDocument =>
			({ uri: { fsPath, scheme: "file" } }) as unknown as vscode.TextDocument
		// The workbench revert clears the model's dirty flag; the double must model
		// that so the cleanup can tell a completed discard from a failed one.
		const revertClearsDirty = (document: { isDirty: boolean }, onRevert?: () => void): void => {
			vi.mocked(vscode.commands.executeCommand).mockImplementation((command: string) => {
				if (command === "workbench.action.files.revert") {
					document.isDirty = false
					onRevert?.()
				}
				return Promise.resolve(undefined)
			})
		}

		beforeEach(() => {
			// The guarded publish these rows run through looks the target up in the task's
			// observation registry before writing it, so the fixture has to record the read and
			// the version token the guard recomputes. These rows are about the decisions around
			// the publish - tabs, focus, scroll, finalization - not about the guard refusing it.
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, "v1")
			vi.mocked(computeVersionToken).mockResolvedValue("v1")
			// Private members are set via bracket notation (spec convention).
			// Reset the focus the revert helper reads: a test that sets it must not leak
			// into the next one, where cleanup could restore a stale editor.
			vi.mocked(vscode.window).activeTextEditor = undefined
			diffViewProvider["relPath"] = "test.ts"
			diffViewProvider["newContent"] = "new content"
			diffViewProvider["activeDiffEditor"] = mockTextEditor(`${mockCwd}/test.ts`, "new content")
			diffViewProvider["preDiagnostics"] = []
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeOwnDiffView"] = vi.fn().mockResolvedValue(undefined)
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockTextEditor(`${mockCwd}/test.ts`))
			vi.mocked(vscode.languages.getDiagnostics).mockReturnValue([])
		})

		it("inherits a present-file fs.access from the suite boundary, not the previous suite's mock", async () => {
			// Row 4753503117: the guarded-write rows above leave fs.access rejecting with ENOENT, and
			// clearing call history does not undo an implementation. A row that restores the default is
			// safe either way; a sibling suite that never touches access is not, because its
			// unobserved-existing-file row would then publish through createIfAbsent instead of
			// refusing. This is the boundary itself: the target exists unless a row says otherwise,
			// and the leak is only visible if somebody asks at the boundary.
			await expect(fs.access(`${mockCwd}/test.ts`)).resolves.toBeUndefined()
			expect(fs.access).toHaveBeenCalledTimes(1)
		})

		it("open() observes the previewed version of an existing file as a partial read, not a model read", async () => {
			const mockEditor = mockTextEditor(`${mockCwd}/observed.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/observed.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.clear()

			await diffViewProvider.open("observed.ts")

			const obs = mockTask.observationRegistry.get(`${mockCwd}/observed.ts`)
			expect(obs).toBeDefined()
			expect(obs!.version).toBe(versionTokenOfStat(previewStats))
			// The preview is the tool's own read, not a read the model made, so it must
			// not claim completeness for content the model never saw.
			expect(obs!.complete).toBe(false)
			expect(vi.mocked(fs.stat)).toHaveBeenNthCalledWith(1, `${mockCwd}/observed.ts`, { bigint: true })
			expect(vi.mocked(fs.stat)).toHaveBeenNthCalledWith(2, `${mockCwd}/observed.ts`, { bigint: true })
		})

		it("open() records no observation when the post-read stat rejects", async () => {
			const mockEditor = mockTextEditor(`${mockCwd}/observed.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/observed.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat)
				.mockResolvedValueOnce(previewStats)
				.mockRejectedValueOnce(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }))
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.clear()

			await diffViewProvider.open("observed.ts")

			expect(mockTask.observationRegistry.has(`${mockCwd}/observed.ts`)).toBe(false)
			// The accepted save is a full-file replacement, so an unobserved target still
			// fails closed instead of publishing content built on a preview that could not
			// be tied to a version token.
			await expect(
				diffViewProvider.saveDirectly("observed.ts", "new content", false, false, 0, "update"),
			).rejects.toThrow(
				"File already exists at observed.ts and was not read before this write -- read the file first, then retry.",
			)
		})
		it("open() observes the empty placeholder of a new file so the accepted save can be guarded", async () => {
			const mockEditor = mockTextEditor(`${mockCwd}/brand-new.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/brand-new.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("")
			diffViewProvider.editType = "create"
			mockTask.observationRegistry.clear()

			await diffViewProvider.open("brand-new.ts")

			const obs = mockTask.observationRegistry.get(`${mockCwd}/brand-new.ts`)
			expect(obs).toBeDefined()
			expect(obs!.version).toBe(versionTokenOfStat(previewStats))
			expect(obs!.complete).toBe(true)
			// The create path stat-matches the placeholder (pre + post read), so
			// both calls carry the bigint requirement, and the verification read
			// uses utf-8.
			expect(vi.mocked(fs.stat)).toHaveBeenNthCalledWith(1, `${mockCwd}/brand-new.ts`, { bigint: true })
			expect(vi.mocked(fs.stat)).toHaveBeenNthCalledWith(2, `${mockCwd}/brand-new.ts`, { bigint: true })
			expect(vi.mocked(fs.stat)).toHaveBeenCalledTimes(2)
			expect(vi.mocked(fs.readFile)).toHaveBeenCalledWith(`${mockCwd}/brand-new.ts`, "utf-8")
		})

		it("open() leaves the target unobserved when the pre/post stat mismatch (mid-preview mutation)", async () => {
			const mutatedStats = {
				isDirectory: () => false,
				dev: BigInt(1),
				ino: BigInt(2),
				size: BigInt(301),
				mtimeNs: BigInt(4_000_000_001n),
				ctimeNs: BigInt(5_000_000_000n),
			} as unknown as BigIntStats
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/mutated.ts`)), 0)
				return { dispose: vi.fn() }
			})
			const mockEditor = mockTextEditor(`${mockCwd}/mutated.ts`)
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValueOnce(previewStats).mockResolvedValueOnce(mutatedStats)
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.clear()

			await diffViewProvider.open("mutated.ts")

			expect(mockTask.observationRegistry.get(`${mockCwd}/mutated.ts`)).toBeUndefined()
			expect(vi.mocked(fs.stat)).toHaveBeenNthCalledWith(1, `${mockCwd}/mutated.ts`, { bigint: true })
			expect(vi.mocked(fs.stat)).toHaveBeenNthCalledWith(2, `${mockCwd}/mutated.ts`, { bigint: true })
		})

		it("open() leaves the target unobserved when the pre-read stat fails (stat gap)", async () => {
			const mockEditor = mockTextEditor(`${mockCwd}/gap.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/gap.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			// The pre-read stat fails and only the post-read stat resolves: the
			// on-disk version the preview is built on is unproven, so open() must
			// leave the target unobserved even though a post stat is available.
			vi.mocked(fs.stat)
				.mockRejectedValueOnce(new Error("EPERM: operation not permitted"))
				.mockResolvedValueOnce(previewStats)
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.clear()

			await diffViewProvider.open("gap.ts")

			expect(mockTask.observationRegistry.get(`${mockCwd}/gap.ts`)).toBeUndefined()
		})

		it("open() leaves a new file unobserved when the placeholder stat fails", async () => {
			const mockEditor = mockTextEditor(`${mockCwd}/gap-create.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/gap-create.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockRejectedValue(new Error("EPERM: operation not permitted"))
			diffViewProvider.editType = "create"
			mockTask.observationRegistry.clear()

			await diffViewProvider.open("gap-create.ts")

			expect(mockTask.observationRegistry.get(`${mockCwd}/gap-create.ts`)).toBeUndefined()
		})

		it("publishes the accepted content through the guarded write (safeWriteText)", async () => {
			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")

			const result = await diffViewProvider.saveChanges(false)

			expect(safeWriteText).toHaveBeenCalledWith(`${mockCwd}/test.ts`, Buffer.from("new content"), {
				isCancelled: expect.any(Function),
			})
			expect(result.newProblemsMessage).toBe("")
		})

		// The stat fixture openPreview() hands fs/promises, named so a row can record the same
		// version the preview observes: an unchanged file has to carry one version through
		// preview and acceptance, and a fixture no row can name is a version no row can compare.
		const previewDiskStats = {
			dev: 1n,
			ino: 2n,
			size: 5n,
			mtimeNs: 100n,
			ctimeNs: 100n,
		} as unknown as BigIntStats

		const openPreview = async () => {
			// Enough of the editor double for open() to find the diff editor again.
			const editor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.txt`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 1,
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			}
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(editor as unknown as vscode.TextEditor)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.window).visibleTextEditors = [editor as unknown as vscode.TextEditor]
			// openDiffEditor resolves from the document-open event, so fire it.
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => {
					callback({
						uri: { fsPath: `${mockCwd}/test.txt`, scheme: "file" },
					} as unknown as vscode.TextDocument)
				}, 0)
				return { dispose: vi.fn() }
			})
			// fs/promises is mocked; open() only reads these BigIntStats fields when it
			// stat-matches the preview read.
			vi.mocked(fs.stat).mockResolvedValue(previewDiskStats)
			;(diffViewProvider as unknown as { editType: string }).editType = "modify"
			await diffViewProvider.open("test.txt")
			;(diffViewProvider as unknown as { newContent?: string }).newContent = "new content"
		}

		it("does not let the preview's own observation authorize a targeted edit", async () => {
			// The tool read never observed this path, so the only entry the save could
			// point at is the one open() records for the preview. Authorizing from that
			// entry publishes the tool's content over anything that changed between the
			// read and the preview, so the save must fall back to the unobserved-edit
			// guard and be rejected with the re-read remediation.
			mockTask.observationRegistry.clear()
			await openPreview()
			// The preview did record an observation - that is the entry under test.
			expect(mockTask.observationRegistry.has(`${mockCwd}/test.txt`)).toBe(true)

			await expect(diffViewProvider.saveChanges(false, 0, "edit")).rejects.toThrow(/File not read yet/)
			expect(safeWriteText).not.toHaveBeenCalled()
			// The preview's authorization was withdrawn rather than left behind.
			expect(mockTask.observationRegistry.has(`${mockCwd}/test.txt`)).toBe(false)
		})

		it("withdraws the preview observation on a rejected update save once reset runs", async () => {
			// The full trigger the review row spells out: the model never read the
			// file, open() records the preview entry (complete: false), and
			// saveChanges(..., "update") is rejected as only-partially-read. The
			// discard cleanup reloads the buffer; nothing wrote, so the token is
			// unchanged and nothing forgets the entry. reset() - reached by every
			// tool catch and by revertChanges through finalizeSession - must
			// withdraw it, or a later apply_diff is authorized by a look the model
			// never made (the edit-path test above covers only the first attempt).
			mockTask.observationRegistry.clear()
			await openPreview()
			expect(mockTask.observationRegistry.has(`${mockCwd}/test.txt`)).toBe(true)

			await expect(diffViewProvider.saveChanges(false, 0, "update")).rejects.toThrow(/only partially read/)
			// Step 2 of the trigger: the rejected update leaves the preview entry in
			// place - this is the leftover the fix must catch.
			expect(mockTask.observationRegistry.has(`${mockCwd}/test.txt`)).toBe(true)

			await diffViewProvider.reset()
			expect(mockTask.observationRegistry.has(`${mockCwd}/test.txt`)).toBe(false)
		})

		it("keeps an observation the model earned at the same token after the preview", async () => {
			// A read_file after the preview records complete: true at the same
			// version token (nothing wrote in between). The withdrawal must not
			// touch it: the model did read the file, and its earned authorization
			// outlives the preview.
			mockTask.observationRegistry.clear()
			await openPreview()
			const previewEntry = mockTask.observationRegistry.get(`${mockCwd}/test.txt`)
			expect(previewEntry).toBeDefined()
			mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, previewEntry!.version, true)

			await diffViewProvider.reset()
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.txt`)?.complete).toBe(true)
		})

		it("keeps a model partial read that replaced the preview entry at the same token", async () => {
			// A partial read_file while the diff is open replaces the preview
			// observation with a fresh entry at the SAME token and the SAME
			// incomplete flag - indistinguishable by content, but a different
			// owner. The withdrawal is by entry identity, so the model's earned
			// partial authorization survives the reset and a later targeted edit
			// stays authorized.
			mockTask.observationRegistry.clear()
			await openPreview()
			const previewEntry = mockTask.observationRegistry.get(`${mockCwd}/test.txt`)
			expect(previewEntry).toBeDefined()
			mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, previewEntry!.version, false)

			await diffViewProvider.reset()
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.txt`)).toBeDefined()
		})

		it("keeps an entry whose token moved on - the preview no longer owns it", async () => {
			// A landed publish (or a later session) replaced the entry: the version
			// no longer names the preview's token, so the withdrawal leaves it
			// alone even though the flag still reads incomplete.
			mockTask.observationRegistry.clear()
			await openPreview()
			mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, "landed-token", false)

			await diffViewProvider.reset()
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.txt`)?.version).toBe("landed-token")
		})

		it("still publishes a targeted edit authorized by a pre-preview observation", async () => {
			// The same preview must not break the legitimate case: the model read the
			// file (partially) and nothing changed before the preview, so the restored
			// pre-open observation authorizes the targeted edit. One version, not three: the
			// token below is the one the stat fixture under openPreview() produces, so the prior
			// observation, the preview's own observation and the guard's recomputation all name
			// the same unchanged file. With an unrelated token in the fixture the row would
			// still publish and would say nothing about the version surviving the preview.
			const diskVersion = versionTokenOfStat(previewDiskStats)
			vi.mocked(computeVersionToken).mockResolvedValue(diskVersion)
			mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, diskVersion, false)
			await openPreview()
			// The preview re-verified this exact version, and open() keeps the observation the
			// model earned instead of replacing it with its own token.
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.txt`)?.version).toBe(diskVersion)
			// The preview did not claim the completeness the model's read earned.
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.txt`)?.complete).toBe(false)
			// The preview recorded nothing of its own for this path: the entry the save runs on
			// is the one the model earned, not an object open() installed for the preview.
			expect(diffViewProvider["previewRecordedObservation"]).toBeUndefined()

			await diffViewProvider.saveChanges(false, 0, "edit")
			// The acceptance ran against that same entry and left the authorization where the model
			// put it: one version, still partial, on both sides of the publish.
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.txt`)?.version).toBe(diskVersion)
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.txt`)?.complete).toBe(false)
			expect(safeWriteText).toHaveBeenCalledWith(`${mockCwd}/test.txt`, Buffer.from("new content"), {
				isCancelled: expect.any(Function),
			})
		})

		it("keeps the caller's own entry withdrawable when the restore re-states values that are already current", async () => {
			// Row 4477041831. The tool's hunk read earned this entry and open() snapshotted exactly
			// its values. The save used to call observe() unconditionally, and observe() mints a new
			// object: the read's entry was replaced by a lookalike, so a withdrawal keyed to the exact
			// stored object - what ApplyPatchTool does for every observation its call recorded - no
			// longer matched anything, and the partial observation survived a save that published
			// nothing. A later targeted edit then passes the compare-and-swap on a file the model
			// never read.
			const diskVersion = versionTokenOfStat(previewDiskStats)
			vi.mocked(computeVersionToken).mockResolvedValue(diskVersion)
			mockTask.observationRegistry.clear()
			mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, diskVersion, false)
			const callerEntry = mockTask.observationRegistry.get(`${mockCwd}/test.txt`)
			expect(callerEntry).toBeDefined()
			await openPreview()
			// The preview recorded nothing of its own: the entry the save runs on is the one the
			// tool's read stored, and the snapshot names this same unchanged file.
			expect(diffViewProvider["previewRecordedObservation"]).toBeUndefined()
			expect(diffViewProvider["preOpenObservation"]).toEqual({ version: diskVersion, complete: false })

			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")
			vi.mocked(safeWriteText).mockRejectedValueOnce(new Error("ENOSPC: no space left on device"))
			await expect(diffViewProvider.saveChanges(false, 0, "edit")).rejects.toThrow(/no space left/)

			// The guard accepted the restored token and the write failed before committing, so the
			// registry is exactly where the restore left it: the object the read stored, not a copy
			// of it.
			expect(safeWriteText).toHaveBeenCalledTimes(1)
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.txt`)).toBe(callerEntry)
			// The withdrawal the caller's finally performs is keyed to that stored object, so it
			// fires here: the partial authorization is withdrawn rather than left to authorize a
			// later targeted edit.
			expect(mockTask.observationRegistry.forget(`${mockCwd}/test.txt`)).toBe(true)
			expect(mockTask.observationRegistry.has(`${mockCwd}/test.txt`)).toBe(false)
		})

		it("restores the pre-open observation when a later read moved the entry on", async () => {
			// The fix must not become "never restore": once another read replaced the entry, the save
			// has to restore over it or the compare-and-swap would run against a token the saved
			// content was never built on. The mocked version token is the pre-open one, so the guard
			// accepts the restored entry and the failure below is the write's, not the guard's.
			mockTask.observationRegistry.clear()
			mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, "prior-token", true)
			await openPreview()
			expect(diffViewProvider["preOpenObservation"]).toEqual({ version: "prior-token", complete: true })
			// A read after the preview moved the entry on: the registry now names another version.
			mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, "later-token", true)
			vi.mocked(computeVersionToken).mockResolvedValue("prior-token")

			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")
			vi.mocked(safeWriteText).mockRejectedValueOnce(new Error("ENOSPC: no space left on device"))
			await expect(diffViewProvider.saveChanges(false, 0, "edit")).rejects.toThrow(/no space left/)

			expect(safeWriteText).toHaveBeenCalledTimes(1)
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.txt`)?.version).toBe("prior-token")
		})

		it("restores the completeness the caller earned when the current entry claims more", async () => {
			// Same version, different completeness. Completeness is part of what the restore brings
			// back, because it is what gates a full-file replacement: leaving a later complete claim
			// in place would let a later replacement publish content only partially read.
			const diskVersion = versionTokenOfStat(previewDiskStats)
			mockTask.observationRegistry.clear()
			mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, diskVersion, false)
			await openPreview()
			mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, diskVersion, true)
			vi.mocked(computeVersionToken).mockResolvedValue(diskVersion)

			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")
			vi.mocked(safeWriteText).mockRejectedValueOnce(new Error("ENOSPC: no space left on device"))
			await expect(diffViewProvider.saveChanges(false, 0, "edit")).rejects.toThrow(/no space left/)

			expect(safeWriteText).toHaveBeenCalledTimes(1)
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.txt`)?.complete).toBe(false)
		})

		it("restores the snapshot exactly, whatever the current entry carried", async () => {
			// The same invariant as the three rows above, as a table over the shapes that decide
			// whether a restore has anything to bring back. Every row runs the real save against a
			// write that fails before committing, so the registry is left exactly where the restore
			// put it. Two things have to hold in every shape: the entry names the snapshot's values,
			// and the entry is a new object only when its values were not already those values -
			// which is what keeps a withdrawal keyed to the stored object reachable.
			const diskVersion = versionTokenOfStat(previewDiskStats)
			const shapes = [
				{
					name: "entry already names the snapshot",
					prior: [diskVersion, false],
					now: [diskVersion, false],
					fresh: false,
				},
				{
					name: "entry names another version",
					prior: [diskVersion, false],
					now: ["later-token", false],
					fresh: true,
				},
				{
					name: "entry claims more completeness",
					prior: [diskVersion, false],
					now: [diskVersion, true],
					fresh: true,
				},
				{ name: "entry differs in both", prior: [diskVersion, false], now: ["later-token", true], fresh: true },
			] as const
			for (const shape of shapes) {
				const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")
				vi.mocked(safeWriteText).mockClear()
				mockTask.observationRegistry.clear()
				mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, shape.prior[0], shape.prior[1])
				const snapshot = mockTask.observationRegistry.get(`${mockCwd}/test.txt`)
				expect(snapshot).toBeDefined()
				await openPreview()
				expect(diffViewProvider["preOpenObservation"]).toEqual({
					version: shape.prior[0],
					complete: shape.prior[1],
				})
				// What the registry holds when the save starts - a later read, a landed publish, or
				// nothing at all, depending on the shape.
				if (shape.now[0] !== shape.prior[0] || shape.now[1] !== shape.prior[1]) {
					mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, shape.now[0], shape.now[1])
				}
				vi.mocked(computeVersionToken).mockResolvedValue(shape.prior[0])
				vi.mocked(safeWriteText).mockRejectedValueOnce(new Error("ENOSPC: no space left on device"))
				await expect(diffViewProvider.saveChanges(false, 0, "edit")).rejects.toThrow(/no space left/)
				const settled = mockTask.observationRegistry.get(`${mockCwd}/test.txt`)
				expect(settled?.version, shape.name).toBe(shape.prior[0])
				expect(settled?.complete, shape.name).toBe(shape.prior[1])
				expect(settled === snapshot, shape.name).toBe(!shape.fresh)
				expect(safeWriteText).toHaveBeenCalledTimes(1)
			}
		})

		it("publishes the accepted content in the document's own encoding", async () => {
			// A utf8bom document: getText() returns the text without the BOM, so the
			// publish must go through VS Code's codec for the document's own
			// encoding rather than re-encoding the text as plain UTF-8.
			const bomEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8bom",
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = bomEditor

			await diffViewProvider.saveChanges(false)

			expect(vi.mocked(vscode.workspace.encode)).toHaveBeenCalledWith("new content", {
				encoding: "utf8bom",
			})
			expect(safeWriteText).toHaveBeenCalledWith(
				`${mockCwd}/test.ts`,
				Buffer.concat([Buffer.from("\uFEFF"), Buffer.from("new content")]),
				{ isCancelled: expect.any(Function) },
			)
		})

		it("rejects the accepted save when the file changed after the preview (stale version)", async () => {
			vi.mocked(computeVersionToken).mockResolvedValue("v2")
			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow(
				"Stale version -- the file changed since you read it (expected v1, current v2); re-read the file, then retry.",
			)
			expect(safeWriteText).not.toHaveBeenCalled()
		})

		it("rejects the accepted save when the target was never observed (fail closed)", async () => {
			mockTask.observationRegistry.clear()
			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow(
				"File already exists at test.ts and was not read before this write -- read the file first, then retry.",
			)
			expect(safeWriteText).not.toHaveBeenCalled()
		})

		it("rejects the accepted save when the observation was only a partial read", async () => {
			// A partial observation (slice/range/truncated/indentation read) must not
			// authorize the full-file replacement the accept path performs, even when
			// the version is current.
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, "v1", false)
			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow(
				"File was only partially read (line slice, range, truncated view, or indentation block) -- " +
					"a full-file replacement needs the complete content; re-read the whole file, then retry.",
			)
			expect(safeWriteText).not.toHaveBeenCalled()
		})
		it("publishes a targeted edit that a partial observation authorizes", async () => {
			// The same partial observation rejects a full-file replacement but
			// authorizes the targeted edit the tool performed, so the write kind
			// the tool passed must reach the guard.
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, "v1", false)
			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")

			await diffViewProvider.saveChanges(false, 0, "edit")

			expect(safeWriteText).toHaveBeenCalledWith(`${mockCwd}/test.ts`, Buffer.from("new content"), {
				isCancelled: expect.any(Function),
			})
		})

		it("keeps the observation at the version the durability error carries", async () => {
			// Thread 4507764645: a rename that committed with a parent-directory fsync that
			// failed leaves this write's bytes on disk, so the guard's refresh at the token
			// the error carries has to survive saveChanges' discard cleanup, and the
			// durability failure still has to reach the caller.
			const cleanEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = cleanEditor
			diffViewProvider.editType = "modify"
			const { PostCommitDurabilityError, safeWriteText } =
				await import("../../../services/file-safety/safeWriteText")
			vi.mocked(safeWriteText).mockRejectedValueOnce(
				new PostCommitDurabilityError(`${mockCwd}/test.ts`, new Error("directory fsync failed"), null, "v2"),
			)
			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow(PostCommitDurabilityError)

			const entry = mockTask.observationRegistry.get(`${mockCwd}/test.ts`)
			expect(entry?.version, "the version this write committed, not the read's v1").toBe("v2")
			expect(entry?.complete).toBe(true)
			expect(diffViewProvider["closeOwnDiffView"]).toHaveBeenCalled()
		})

		it("keeps a targeted edit partial when it commits without durability", async () => {
			// The same committed-but-not-durable outcome reached through the targeted-edit
			// kind: the refresh moves the entry to the committed token but must not upgrade
			// a partial read into authority for a full-file replacement.
			const cleanEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = cleanEditor
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, "v1", false)
			const { PostCommitDurabilityError, safeWriteText } =
				await import("../../../services/file-safety/safeWriteText")
			vi.mocked(safeWriteText).mockRejectedValueOnce(
				new PostCommitDurabilityError(`${mockCwd}/test.ts`, new Error("directory fsync failed"), null, "v2"),
			)
			await expect(diffViewProvider.saveChanges(false, 0, "edit")).rejects.toThrow(PostCommitDurabilityError)

			const entry = mockTask.observationRegistry.get(`${mockCwd}/test.ts`)
			expect(entry?.version).toBe("v2")
			expect(entry?.complete, "a slice read must not become full-file authority").toBe(false)
		})

		it("fails closed when the owning task has been collected", async () => {
			// A real WeakRef cannot be forced to deref to undefined deterministically
			// (GC timing), so a structural stub stands in for the collected reference.
			diffViewProvider["taskRef"] = { deref: () => undefined } as unknown as WeakRef<Task>

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow(
				"Cannot guard the write: the owning task is no longer available",
			)

			// Nothing may be published for a collected task, and the discard-only
			// cleanup still runs before the error is rethrown.
			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")
			expect(safeWriteText).not.toHaveBeenCalled()
			expect(diffViewProvider["closeOwnDiffView"]).toHaveBeenCalledTimes(1)
		})

		it("open() keeps the model's existing observation instead of replacing it with the preview token", async () => {
			const mockEditor = mockTextEditor(`${mockCwd}/t3-modify.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/t3-modify.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.clear()
			// The model read the file before the preview: its observation must
			// survive so the accept-time guard compares against the version the
			// model's content was built on, not the on-disk version at preview
			// time.
			mockTask.observationRegistry.observe(`${mockCwd}/t3-modify.ts`, "model-token", true)

			await diffViewProvider.open("t3-modify.ts")

			const obs = mockTask.observationRegistry.get(`${mockCwd}/t3-modify.ts`)
			expect(obs?.version).toBe("model-token")
			expect(obs?.version).not.toBe(versionTokenOfStat(previewStats))
			// the stat-matched pair is still taken; only the observation is kept
			expect(vi.mocked(fs.stat)).toHaveBeenCalledTimes(2)
		})

		it("open() records the placeholder token for a create even when the model read the file before it vanished", async () => {
			// The vanished file's old observation must NOT win here: it describes
			// a file that no longer exists, and keeping it would make the
			// accept-time CAS (placeholder token on disk vs. the vanished file's
			// token) fail every time, so recreating the file would always fail
			// and the placeholder would leak. The placeholder token is the
			// correct baseline for the new file.
			const mockEditor = mockTextEditor(`${mockCwd}/t3-create.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/t3-create.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("")
			diffViewProvider.editType = "create"
			mockTask.observationRegistry.clear()
			mockTask.observationRegistry.observe(`${mockCwd}/t3-create.ts`, "model-token", true)

			await diffViewProvider.open("t3-create.ts")

			const placeholderToken = versionTokenOfStat(previewStats)
			// the placeholder is written, stat-matched, observed (replacing the
			// vanished file's stale token), and remembered for cleanup
			// Created exclusively (#new row 4507851689): a plain write would truncate a file another
			// process created after the absence was classified.
			expect(vi.mocked(fs.open)).toHaveBeenCalledWith(`${mockCwd}/t3-create.ts`, "wx")
			expect(vi.mocked(fs.stat)).toHaveBeenCalledTimes(2)
			expect(mockTask.observationRegistry.get(`${mockCwd}/t3-create.ts`)?.version).toBe(placeholderToken)
			expect(diffViewProvider["placeholderVersion"]).toBe(placeholderToken)
		})

		it("open() on a create with a collected task writes the placeholder but tracks nothing", async () => {
			// The task has been collected (dead WeakRef): the placeholder is still
			// written (the file must exist to open the diff), but there is no live
			// task to observe - the later save fails closed through the taskRef
			// fail-closed path.
			const mockEditor = mockTextEditor(`${mockCwd}/t3-dead-task.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/t3-dead-task.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("")
			diffViewProvider.editType = "create"
			mockTask.observationRegistry.clear()
			diffViewProvider["taskRef"] = { deref: () => undefined } as unknown as WeakRef<Task>

			await diffViewProvider.open("t3-dead-task.ts")

			// Created exclusively (#new row 4507851689): a plain write would truncate a file another
			// process created after the absence was classified.
			expect(vi.mocked(fs.open)).toHaveBeenCalledWith(`${mockCwd}/t3-dead-task.ts`, "wx")
			// no live task: nothing observed, but the cleanup token is still
			// captured (provider state) so the fail-closed save rejection can
			// remove the placeholder instead of leaking it
			expect(mockTask.observationRegistry.get(`${mockCwd}/t3-dead-task.ts`)).toBeUndefined()
			expect(diffViewProvider["placeholderVersion"]).toBe(versionTokenOfStat(previewStats))
		})

		it("open() does not record a placeholder another writer touched after the write", async () => {
			// CR d037753 finding: a writer that touched the placeholder between
			// open()'s fs.writeFile() and the observation would have its token
			// recorded as a complete observation of content open() never read.
			// The stat-matched verification must reject it: no observation (the
			// prior observation stays untouched), no cleanup token (so a rejected
			// save cannot unlink the writer's file), and the save fails closed.
			const mockEditor = mockTextEditor(`${mockCwd}/contested.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/contested.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("external content")
			diffViewProvider.editType = "create"
			mockTask.observationRegistry.clear()
			mockTask.observationRegistry.observe(`${mockCwd}/contested.ts`, "model-token", true)

			await diffViewProvider.open("contested.ts")

			// Created exclusively (#new row 4507851689): a plain write would truncate a file another
			// process created after the absence was classified.
			expect(vi.mocked(fs.open)).toHaveBeenCalledWith(`${mockCwd}/contested.ts`, "wx")
			// nothing recorded, and the vanished file's prior observation was
			// not replaced with the writer's token
			expect(mockTask.observationRegistry.get(`${mockCwd}/contested.ts`)?.version).toBe("model-token")
			expect(diffViewProvider["placeholderVersion"]).toBeUndefined()
		})

		// Row 4507851689 (measured): the placeholder is a create, and the absence above is a
		// classification, not a reservation. A plain write would truncate a file that won the race,
		// and the stat-matched observation below would then describe content open() never wrote.
		it("open() creates the placeholder exclusively and reports a lost create race", async () => {
			const mockEditor = mockTextEditor(`${mockCwd}/race.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/race.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("")
			const create = vi.mocked(fs.open)
			create.mockRejectedValueOnce(
				Object.assign(new Error(`EEXIST: file already exists, open '${mockCwd}/race.ts'`), { code: "EEXIST" }),
			)
			diffViewProvider.editType = "create"
			mockTask.observationRegistry.clear()

			const failure = await diffViewProvider.open("race.ts").catch((error: unknown) => error)
			expect(create).toHaveBeenCalledWith(`${mockCwd}/race.ts`, "wx")
			expect(failure).toBeInstanceOf(Error)
			expect((failure as Error).message).toContain("another create won the race")
			// Nothing was observed and no cleanup token was taken, so a later rejected save cannot
			// unlink the winner's file.
			expect(mockTask.observationRegistry.get(`${mockCwd}/race.ts`)).toBeUndefined()
			expect(diffViewProvider["placeholderVersion"]).toBeUndefined()
		})

		it("open() does not record the placeholder when the post-stat fails after the write", async () => {
			// The bracketing stats must both succeed: a failed post-stat means
			// the read is not trustworthy, so nothing is recorded.
			const mockEditor = mockTextEditor(`${mockCwd}/statfail.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/statfail.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat)
				.mockResolvedValueOnce(previewStats)
				.mockRejectedValueOnce(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }))
			vi.mocked(fs.readFile).mockResolvedValue("")
			diffViewProvider.editType = "create"
			mockTask.observationRegistry.clear()

			await diffViewProvider.open("statfail.ts")

			expect(mockTask.observationRegistry.get(`${mockCwd}/statfail.ts`)).toBeUndefined()
			expect(diffViewProvider["placeholderVersion"]).toBeUndefined()
		})

		it("open() does not record the placeholder when the bracketing stats disagree (mid-preview mutation)", async () => {
			// A token change between the bracketing stats means the placeholder
			// was replaced or rewritten while open() was reading it - same S2
			// rule as the modify branch: nothing is recorded.
			const mutatedStats = {
				isDirectory: () => false,
				dev: BigInt(1),
				ino: BigInt(2),
				size: BigInt(301),
				mtimeNs: BigInt(4_000_000_001n),
				ctimeNs: BigInt(5_000_000_000n),
			} as unknown as BigIntStats
			const mockEditor = mockTextEditor(`${mockCwd}/mutated-new.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/mutated-new.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValueOnce(previewStats).mockResolvedValueOnce(mutatedStats)
			vi.mocked(fs.readFile).mockResolvedValue("")
			diffViewProvider.editType = "create"
			mockTask.observationRegistry.clear()

			await diffViewProvider.open("mutated-new.ts")

			expect(mockTask.observationRegistry.get(`${mockCwd}/mutated-new.ts`)).toBeUndefined()
			expect(diffViewProvider["placeholderVersion"]).toBeUndefined()
		})

		it("open() records the placeholder token from the handle it created, not from the path it stats", async () => {
			// Where the identity comes from, pinned. The doubles make the two sources disagree: the handle
			// reports the identity of the file the exclusive create opened, and a path stat reports another file
			// - which is the state a rename landing between the create and the identity read produces on a real
			// filesystem. The token formula is unchanged (versionTokenOfStat over dev:ino:size:mtimeNs:ctimeNs);
			// only its source moves. Nothing here compares a path spelling, because this path hands canonical
			// paths to the lock, so a spelling pin would be a pin on the mock rather than on the file.
			const handleStats = {
				isDirectory: () => false,
				dev: BigInt(1),
				ino: BigInt(77),
				size: BigInt(0),
				mtimeNs: BigInt(4_000_000_000n),
				ctimeNs: BigInt(5_000_000_000n),
			} as unknown as BigIntStats
			const mockEditor = mockTextEditor(`${mockCwd}/handle-identity.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/handle-identity.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("")
			vi.mocked(fs.open).mockResolvedValue({
				stat: vi.fn().mockResolvedValue(handleStats),
				close: vi.fn().mockResolvedValue(undefined),
				// structural double; the cast matches the placeholder rows above it
			} as unknown as Awaited<ReturnType<typeof fs.open>>)
			diffViewProvider.editType = "create"
			mockTask.observationRegistry.clear()
			await diffViewProvider.open("handle-identity.ts")
			expect(diffViewProvider["placeholderVersion"]).toBe(versionTokenOfStat(handleStats))
			expect(diffViewProvider["placeholderVersion"]).not.toBe(versionTokenOfStat(previewStats))
			expect(vi.mocked(fs.open)).toHaveBeenCalledWith(`${mockCwd}/handle-identity.ts`, "wx")
		})

		// The control: with the handle and the path naming the same file, the token is the same one the
		// placeholder rows above already pin, so the row above is sensitive to the source of the identity and
		// not to an unrelated property of the double.
		it("the placeholder token is unchanged when the handle and the path name the same file", async () => {
			const mockEditor = mockTextEditor(`${mockCwd}/same-file.ts`)
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/same-file.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("")
			vi.mocked(fs.open).mockResolvedValue({
				stat: vi.fn().mockResolvedValue(previewStats),
				close: vi.fn().mockResolvedValue(undefined),
				// structural double; the cast matches the placeholder rows above it
			} as unknown as Awaited<ReturnType<typeof fs.open>>)
			diffViewProvider.editType = "create"
			mockTask.observationRegistry.clear()
			await diffViewProvider.open("same-file.ts")
			expect(diffViewProvider["placeholderVersion"]).toBe(versionTokenOfStat(previewStats))
			expect(vi.mocked(fs.open)).toHaveBeenCalledWith(`${mockCwd}/same-file.ts`, "wx")
		})

		it("saveChanges() accepts a recreate after a prior read - the accept-time CAS checks the placeholder token", async () => {
			// The exact recreate-always-failed trace: the model read the file
			// (observed "v1" by the outer beforeEach), the file then vanished,
			// open() wrote the placeholder, and the accept must succeed against
			// the placeholder token (not the vanished file's stale token).
			const mockEditor = mockTextEditor(`${mockCwd}/test.ts`, "new content")
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/test.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("")
			diffViewProvider.editType = "create"
			// prior read observation (the file has since vanished)
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.ts`)?.version).toBe("v1")

			await diffViewProvider.open("test.ts")

			// the placeholder is untouched on disk: the accept-time token matches
			// the placeholder token open() recorded
			vi.mocked(computeVersionToken).mockResolvedValue(versionTokenOfStat(previewStats))

			const result = await diffViewProvider.saveChanges(false)

			expect(safeWriteText).toHaveBeenCalledWith(`${mockCwd}/test.ts`, Buffer.from("new content"), {
				isCancelled: expect.any(Function),
			})
			expect(result.newProblemsMessage).toBe("")
		})

		it("saveChanges() checks the placeholder token and unlinks inside the same lock", async () => {
			// A peer writer that commits between the token check and the unlink would lose
			// its write, so the cleanup runs under the same resolved-path advisory lock every
			// other writer to this file uses. A token that moved inside the lock window means
			// the file is no longer the placeholder and must be left in place.
			const mockEditor = mockTextEditor(`${mockCwd}/test.ts`, "new content")
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/test.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("")
			diffViewProvider.editType = "create"

			await diffViewProvider.open("test.ts")

			const lockKeys: string[] = []
			vi.mocked(withFileLock).mockImplementation(async (lockKey, operation) => {
				lockKeys.push(lockKey)
				if (lockKeys.length === 2) {
					// the peer committed while the cleanup waited for the lock
					vi.mocked(fs.stat).mockResolvedValue({ ...previewStats, size: 9999n, mtimeNs: 5n, ctimeNs: 6n })
				}
				return operation(lockKey)
			})

			// The publish is rejected against the peer's token, so the discard cleanup runs.
			vi.mocked(computeVersionToken).mockResolvedValue("peer-token")
			// Deterministic: open() observed the placeholder token and
			// computeVersionToken answers the peer's token, so the guard takes the
			// stale-version branch - pin it, not the unobserved-create alternative.
			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow(/^Stale version -- the file changed/)

			// One acquisition for the guarded publish, one for the cleanup.
			expect(lockKeys).toEqual([`${mockCwd}/test.ts`, `${mockCwd}/test.ts`])
			expect(vi.mocked(fs.unlink)).not.toHaveBeenCalled()
		})

		it("saveChanges() checks the placeholder token and unlinks inside the same acquisition", async () => {
			// The matching-token half of the row above. There the token moved inside the lock
			// window, so the cleanup left the file in place and fs.unlink never ran - which is
			// to say that row never exercised the claim in its own name. Here the placeholder
			// is still exactly what open() wrote, so the cleanup does unlink, and the token
			// check and the unlink have to sit in one acquisition: a peer that commits between
			// a check that already passed and the unlink loses its write behind that check.
			const mockEditor = mockTextEditor(`${mockCwd}/test.ts`, "new content")
			vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(mockTextDocument(`${mockCwd}/test.ts`)), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("")
			diffViewProvider.editType = "create"

			await diffViewProvider.open("test.ts")

			// Counted from inside each acquisition: a token check taken before the lock, or an
			// unlink after it was dropped, moves those calls outside the window and shows up here
			// as counts that do not line up.
			const acquisitions: { lockKey: string; statsInside: number; unlinksInside: number }[] = []
			vi.mocked(withFileLock).mockImplementation(async (lockKey, operation) => {
				const statsBefore = vi.mocked(fs.stat).mock.calls.length
				const unlinksBefore = vi.mocked(fs.unlink).mock.calls.length
				const entry = { lockKey, statsInside: 0, unlinksInside: 0 }
				// Registered before the operation runs and filled in when it leaves - by returning or
				// by throwing, which is how the rejected publish still shows up as an acquisition.
				acquisitions.push(entry)
				try {
					return await operation(lockKey)
				} finally {
					entry.statsInside = vi.mocked(fs.stat).mock.calls.length - statsBefore
					entry.unlinksInside = vi.mocked(fs.unlink).mock.calls.length - unlinksBefore
				}
			})

			// The publish is rejected against a peer's token, so the discard cleanup runs; the
			// placeholder on disk is still the file open() wrote.
			vi.mocked(computeVersionToken).mockResolvedValue("peer-token")
			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow(/^Stale version -- the file changed/)

			expect(acquisitions.map((entry) => entry.lockKey)).toEqual([`${mockCwd}/test.ts`, `${mockCwd}/test.ts`])
			// Both halves of the cleanup are inside the second acquisition: the stat is what
			// proved the file was still the placeholder, and the unlink is the action that claim
			// authorized.
			expect(acquisitions[1].statsInside).toBeGreaterThanOrEqual(1)
			expect(acquisitions[1].unlinksInside).toBe(1)
			// Nothing outside that window removed the file, and the publish's own acquisition
			// unlinked nothing.
			expect(fs.unlink).toHaveBeenCalledTimes(1)
			expect(acquisitions[0].unlinksInside).toBe(0)
		})

		it("clears the dirty buffer via a disk revert after a successful guarded publish", async () => {
			// The user edited the buffer before accepting, so the document is
			// dirty: the publish wrote the exact buffer content, and the dirty
			// flag must be cleared by reverting from disk rather than saving the
			// buffer (which would republish through the unguarded file service).
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)

			const result = await diffViewProvider.saveChanges(false)

			expect(safeWriteText).toHaveBeenCalledWith(`${mockCwd}/test.ts`, Buffer.from("new content"), {
				isCancelled: expect.any(Function),
			})
			// the revert activates the exact document with the exact options:
			// preserveFocus keeps the user's focus, preview: false pins the tab
			// the target is activated so the revert command is scoped to this document
			// (no active editor to restore in this case)
			expect(vi.mocked(vscode.window.showTextDocument)).toHaveBeenCalledWith(dirtyEditor.document, {
				preserveFocus: false,
				preview: false,
			})
			expect(vi.mocked(vscode.commands.executeCommand)).toHaveBeenCalledWith("workbench.action.files.revert")
			expect(dirtyEditor.document.save).not.toHaveBeenCalled()
			expect(result.newProblemsMessage).toBe("")
		})

		it("discards the dirty buffer and removes the new-file placeholder after a guarded rejection, then rethrows", async () => {
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)
			diffViewProvider.editType = "create"
			// open() wrote and observed the empty placeholder; the on-disk token
			// then moved past it, so the guard rejects the publish.
			const placeholderToken = versionTokenOfStat(previewStats)
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, placeholderToken, true)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(computeVersionToken).mockResolvedValue("moved-past-placeholder")
			diffViewProvider["placeholderVersion"] = placeholderToken

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")

			expect(safeWriteText).not.toHaveBeenCalled()
			// discard-only cleanup: the newer disk content is reloaded into the
			// buffer (never re-saved from originalContent), and the placeholder
			// is unlinked while it is still exactly the file open() wrote
			expect(vi.mocked(vscode.window.showTextDocument)).toHaveBeenCalledWith(dirtyEditor.document, {
				preserveFocus: false,
				preview: false,
			})
			expect(vi.mocked(vscode.commands.executeCommand)).toHaveBeenCalledWith("workbench.action.files.revert")
			// the placeholder stat uses the bigint stat options (the version
			// token requires the full-precision fields)
			// The read must be attributed to the bigint stat that produced the token:
			expect(vi.mocked(fs.stat).mock.calls[0][1]).toEqual({ bigint: true })
			expect(fs.unlink).toHaveBeenCalledWith(`${mockCwd}/test.ts`)
			expect(diffViewProvider["closeOwnDiffView"]).toHaveBeenCalled()
		})

		it("disposes the active-editor listener before the programmatic revert", async () => {
			// showTextDocument can change the active editor even with
			// preserveFocus, so the listener must be gone before the revert
			// activates the document: otherwise this programmatic activation is
			// recorded as a user touch and the auto-close preference is overridden.
			const order: string[] = []
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			diffViewProvider["disposeActiveEditorListener"] = vi.fn(() => {
				order.push("dispose")
			})
			revertClearsDirty(dirtyEditor.document, () => order.push("revert"))

			await diffViewProvider.saveChanges(false)

			expect(order).toEqual(["dispose", "revert"])
		})

		it("disposes the listener before the discard revert and closes the deleted file's tab after a successful unlink", async () => {
			const order: string[] = []
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)
			diffViewProvider.editType = "create"
			const placeholderToken = versionTokenOfStat(previewStats)
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, placeholderToken, true)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(computeVersionToken).mockResolvedValue("moved-past-placeholder")
			diffViewProvider["placeholderVersion"] = placeholderToken
			diffViewProvider["disposeActiveEditorListener"] = vi.fn(() => {
				order.push("dispose")
			})
			diffViewProvider["cancelDeferredScroll"] = vi.fn(() => {
				order.push("cancel")
			})
			diffViewProvider["closeFileTab"] = vi.fn().mockImplementation(() => {
				order.push("closeTab")
				return Promise.resolve()
			})
			revertClearsDirty(dirtyEditor.document, () => order.push("revert"))

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")

			// The tab for the file that was just unlinked is closed, and only
			// after the revert; closing only the diff views would leave a clean
			// plain-text tab for a deleted file behind.
			expect(order).toEqual(["dispose", "cancel", "revert", "closeTab"])
		})

		it("does not close the file tab when the placeholder unlink fails", async () => {
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)
			diffViewProvider.editType = "create"
			const placeholderToken = versionTokenOfStat(previewStats)
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, placeholderToken, true)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(computeVersionToken).mockResolvedValue("moved-past-placeholder")
			diffViewProvider["placeholderVersion"] = placeholderToken
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = closeFileTab
			vi.mocked(fs.unlink).mockRejectedValueOnce(new Error("EACCES: permission denied, unlink"))

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")

			// Nothing was deleted, so there is no deleted-file tab to close.
			expect(closeFileTab).not.toHaveBeenCalled()
		})

		it("removes the directories open() created, innermost first, after the placeholder unlink", async () => {
			const order: string[] = []
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)
			diffViewProvider.editType = "create"
			const placeholderToken = versionTokenOfStat(previewStats)
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, placeholderToken, true)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(computeVersionToken).mockResolvedValue("moved-past-placeholder")
			diffViewProvider["placeholderVersion"] = placeholderToken
			diffViewProvider["createdDirs"] = [`${mockCwd}/new`, `${mockCwd}/new/dir`]
			diffViewProvider["closeFileTab"] = vi.fn().mockImplementation(() => {
				order.push("closeTab")
				return Promise.resolve()
			})
			vi.mocked(fs.rmdir).mockImplementation(async (p) => {
				order.push("rmdir:" + p)
			})

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")

			// The empty directories open() made for the rejected new file go with the
			// placeholder, innermost first, and only after the unlink succeeded.
			expect(order).toEqual(["closeTab", "rmdir:" + `${mockCwd}/new/dir`, "rmdir:" + `${mockCwd}/new`])
		})

		it("stops removing created directories when one cannot be removed", async () => {
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)
			diffViewProvider.editType = "create"
			const placeholderToken = versionTokenOfStat(previewStats)
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, placeholderToken, true)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(computeVersionToken).mockResolvedValue("moved-past-placeholder")
			diffViewProvider["placeholderVersion"] = placeholderToken
			diffViewProvider["createdDirs"] = [`${mockCwd}/a`, `${mockCwd}/a/b`, `${mockCwd}/a/b/c`]
			vi.mocked(fs.rmdir).mockRejectedValueOnce(new Error("ENOTEMPTY: directory not empty"))

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")

			// A directory another writer populated in the meantime must not be removed,
			// and the best-effort cleanup must still finish so the guard verdict stays
			// the outcome.
			expect(fs.rmdir).toHaveBeenCalledTimes(1)
			expect(fs.rmdir).toHaveBeenCalledWith(`${mockCwd}/a/b/c`)
			expect(diffViewProvider["closeOwnDiffView"]).toHaveBeenCalled()
		})

		it("does not revert a buffer the user changed during the publish", async () => {
			// The publish captured the buffer text before awaiting the write; a keystroke
			// typed during that wait is newer than the published bytes, so the buffer must
			// stay dirty instead of being reverted to disk.
			// The text the guard publishes is captured before the write is awaited, so the
			// window this row names only exists while safeWriteText is still running: the keystroke
			// has to land inside the publish, not merely between two reads of one double. Hold
			// the publisher on a gate.
			const getText = vi.fn().mockReturnValue("new content")
			let textDuringPublish = ""
			let releasePublish: () => void = () => {}
			const publishGate = new Promise<void>((resolve) => {
				releasePublish = resolve
			})
			const publisher = vi.mocked(safeWriteText)
			publisher.mockImplementationOnce(async () => {
				textDuringPublish = getText()
				await publishGate
			})
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText,
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)

			const saving = diffViewProvider.saveChanges(false)
			// Only now is the publish in flight: the buffer still holds the bytes being written,
			// and the post-publish decision has not read the document again yet.
			while (publisher.mock.calls.length === 0) {
				await new Promise((resolve) => setImmediate(resolve))
			}
			expect(textDuringPublish).toBe("new content")
			// The user types while the write is in flight.
			getText.mockReturnValue("new content typed during the publish")
			releasePublish()
			await saving

			// What reached disk is the text captured before the publish, not the keystroke.
			expect(safeWriteText).toHaveBeenCalledWith(`${mockCwd}/test.ts`, Buffer.from("new content"), {
				isCancelled: expect.any(Function),
			})
			// And the buffer kept the newer text: the decision after the publish re-read the
			// document, saw the keystroke, and left the tab dirty instead of reverting over it.
			expect(vi.mocked(vscode.commands.executeCommand)).not.toHaveBeenCalledWith("workbench.action.files.revert")
			expect(vi.mocked(vscode.window.showTextDocument)).not.toHaveBeenCalled()
		})

		it("keeps edits typed during a rejected publish instead of reverting over them", async () => {
			// The failure cleanup after a rejected guarded publish reverts the buffer so the
			// newer disk content shows again, and it never re-saves the rejected edit. That is
			// right for the content this save submitted, and wrong for anything typed after that
			// content was read: the guard takes several awaits to reach its verdict, so a keystroke
			// can land while the save is still in flight, and a blind force-revert discards it.
			// The rows that did commit already revert only while the buffer still matches (see the
			// post-save reconcile); this path has to apply the same rule and report the conflict.
			let bufferText = "new content"
			let releaseEncode: () => void = () => {}
			const encodeGate = new Promise<void>((resolve) => {
				releaseEncode = resolve
			})
			const encoder = vi.mocked(vscode.workspace.encode)
			encoder.mockImplementationOnce(async () => {
				// Hold the save open inside its own awaits so the keystroke below is not an
				// artifact of two reads of one double: it lands while the save is in flight.
				await encodeGate
				return Buffer.from(bufferText)
			})
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: () => bufferText,
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)
			// The version moved after the preview, so the guard refuses the publish and the
			// discard-only cleanup runs.
			vi.mocked(computeVersionToken).mockResolvedValue("v2")
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			// Earlier rows in this file spy on console without restoring it, and clearing call
			// records is what makes "reported" and "silent" mean this save and nothing else.
			errorSpy.mockClear()

			const saving = diffViewProvider.saveChanges(false)
			while (encoder.mock.calls.length === 0) {
				await new Promise((resolve) => setImmediate(resolve))
			}
			// The user types while the save is still awaiting its verdict.
			bufferText = "new content typed while the save was in flight"
			releaseEncode()

			await expect(saving).rejects.toThrow("Stale version")

			// The buffer was not reverted: the text the user typed is still what the buffer
			// holds, so the dirty flag is still set and no revert command was issued.
			expect(vi.mocked(vscode.commands.executeCommand)).not.toHaveBeenCalledWith("workbench.action.files.revert")
			expect(vi.mocked(vscode.window.showTextDocument)).not.toHaveBeenCalled()
			expect(dirtyEditor.document.isDirty).toBe(true)
			expect(dirtyEditor.document.getText()).toBe("new content typed while the save was in flight")
			// And the conflict is reported rather than swallowed: the save rethrew the guard
			// verdict, and the discarded-discard is the part the caller never sees.
			expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("the guard rejected the publish for test.ts"))
			expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("the buffer is left dirty with those edits"))
			errorSpy.mockRestore()
		})

		it("still reverts a dirty buffer whose text is the rejected content", async () => {
			// The pair the row above needs: refusing to revert on a text mismatch must not turn
			// into refusing to revert at all, or every rejected save would leave a dirty tab and
			// a placeholder nobody cleans. Nothing was typed during this save, so the buffer still
			// holds exactly what was submitted and the discard runs as before.
			const bufferText = "new content"
			let releaseEncode: () => void = () => {}
			const encodeGate = new Promise<void>((resolve) => {
				releaseEncode = resolve
			})
			const encoder = vi.mocked(vscode.workspace.encode)
			encoder.mockImplementationOnce(async () => {
				await encodeGate
				return Buffer.from(bufferText)
			})
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: () => bufferText,
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)
			vi.mocked(computeVersionToken).mockResolvedValue("v2")
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			errorSpy.mockClear()

			const saving = diffViewProvider.saveChanges(false)
			while (encoder.mock.calls.length === 0) {
				await new Promise((resolve) => setImmediate(resolve))
			}
			releaseEncode()

			await expect(saving).rejects.toThrow("Stale version")

			expect(vi.mocked(vscode.commands.executeCommand)).toHaveBeenCalledWith("workbench.action.files.revert")
			expect(dirtyEditor.document.isDirty).toBe(false)
			expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining("the buffer is left dirty"))
			errorSpy.mockRestore()
		})

		it("activates the document before the revert so the command is scoped to it, then restores the focus", async () => {
			// workbench.action.files.revert takes no resource argument: with the Open
			// Editors view focused it force-reverts every selected editor, otherwise the
			// active editor. Activating the target keeps the revert scoped to this
			// document, and the user's previous focus is given back afterwards.
			const previousEditor = mockTextEditor(`${mockCwd}/other.ts`, "other")
			vi.mocked(vscode.window).activeTextEditor = previousEditor
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)

			await diffViewProvider.saveChanges(false)

			const calls = vi.mocked(vscode.window.showTextDocument).mock.calls
			expect(calls[0]).toEqual([dirtyEditor.document, { preserveFocus: false, preview: false }])
			expect(vi.mocked(vscode.commands.executeCommand)).toHaveBeenCalledWith("workbench.action.files.revert")
			expect(calls[1]).toEqual([previousEditor.document, { preserveFocus: false, preview: false }])
		})

		it("does not restore focus when the user had no active editor", async () => {
			vi.mocked(vscode.window).activeTextEditor = undefined
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)

			await diffViewProvider.saveChanges(false)

			// Only the activation happened; there was no focus to give back.
			expect(vi.mocked(vscode.window.showTextDocument).mock.calls).toEqual([
				[dirtyEditor.document, { preserveFocus: false, preview: false }],
			])
			expect(vi.mocked(vscode.commands.executeCommand)).toHaveBeenCalledWith("workbench.action.files.revert")
		})

		it("does not restore focus when the active editor is already the target document", async () => {
			// The user was already looking at this document, so there is nothing to give
			// back: re-showing it would be a redundant activation.
			const editor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			vi.mocked(vscode.window).activeTextEditor = editor
			diffViewProvider["activeDiffEditor"] = editor
			revertClearsDirty(editor.document)

			await diffViewProvider.saveChanges(false)

			// Only the activation happened: the focus was already on the target, so there
			// was nothing to give back.
			expect(vi.mocked(vscode.window.showTextDocument).mock.calls).toEqual([
				[editor.document, { preserveFocus: false, preview: false }],
			])
			expect(vi.mocked(vscode.commands.executeCommand)).toHaveBeenCalledWith("workbench.action.files.revert")
		})
		it("keeps the placeholder when the discard fails, so a later save cannot recreate the rejected content", async () => {
			// The revert command can fail (a locked or orphaned model). While the buffer
			// is still dirty, VS Code's ordinary file service can save it back to the path,
			// so the placeholder open() wrote must survive and the tab must stay open.
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			vi.mocked(vscode.commands.executeCommand).mockRejectedValue(new Error("revert failed"))
			diffViewProvider.editType = "create"
			const placeholderToken = versionTokenOfStat(previewStats)
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, placeholderToken, true)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(computeVersionToken).mockResolvedValue("moved-past-placeholder")
			diffViewProvider["placeholderVersion"] = placeholderToken
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = closeFileTab

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")

			expect(vi.mocked(vscode.commands.executeCommand)).toHaveBeenCalledWith("workbench.action.files.revert")
			expect(fs.unlink).not.toHaveBeenCalled()
			expect(closeFileTab).not.toHaveBeenCalled()
		})

		it("does not reload a clean buffer when the guard rejects - only dirty buffers are discarded", async () => {
			// The buffer was never touched (isDirty is falsy): there is nothing
			// to discard, so the failure cleanup must not activate the document
			// or run the revert command.
			const cleanEditor = mockTextEditor(`${mockCwd}/test.ts`, "new content")
			diffViewProvider["activeDiffEditor"] = cleanEditor
			vi.mocked(computeVersionToken).mockResolvedValue("v2")
			// The placeholder on disk is still exactly what open() wrote, so the cleanup
			// can still remove it.
			diffViewProvider.editType = "create"
			const placeholderToken = versionTokenOfStat(previewStats)
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, placeholderToken, true)
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			diffViewProvider["placeholderVersion"] = placeholderToken

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")

			expect(safeWriteText).not.toHaveBeenCalled()
			expect(vi.mocked(vscode.window.showTextDocument)).not.toHaveBeenCalled()
			expect(vi.mocked(vscode.commands.executeCommand)).not.toHaveBeenCalled()
			// A clean buffer has nothing that can be saved back, so the placeholder
			// cleanup still runs even though no revert was needed.
			expect(fs.unlink).toHaveBeenCalledWith(`${mockCwd}/test.ts`)
			expect(diffViewProvider["closeOwnDiffView"]).toHaveBeenCalled()
		})

		it("does not unlink the placeholder when the edit type is not create - the outer gate short-circuits", async () => {
			// placeholderVersion is remembered (open() took the placeholder path)
			// but the edit type is not create: the outer gate must short-circuit
			// before statting or unlinking, so the placeholder on disk is left
			// untouched.
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)
			diffViewProvider.editType = "modify"
			const placeholderToken = versionTokenOfStat(previewStats)
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, placeholderToken, true)
			vi.mocked(fs.stat).mockResolvedValue(previewStats) // placeholder still on disk
			vi.mocked(computeVersionToken).mockResolvedValue("moved") // stale rejection
			diffViewProvider["placeholderVersion"] = placeholderToken

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")

			expect(fs.stat).not.toHaveBeenCalled()
			expect(fs.unlink).not.toHaveBeenCalled()
			// the dirty discard and the view close still ran
			expect(vi.mocked(vscode.commands.executeCommand)).toHaveBeenCalledWith("workbench.action.files.revert")
			expect(diffViewProvider["closeOwnDiffView"]).toHaveBeenCalled()
		})

		it("adopts content autosave already published instead of reporting a stale rejection", async () => {
			// Autosave wrote the buffer before acceptance: the document is clean and the
			// disk already holds exactly the bytes this save intended, but the version
			// token moved, so the compare-and-swap still rejects.
			const cleanEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = cleanEditor
			// Run the real close helpers and watch the tab itself, so the claim below does
			// not depend on which private helper the post-save cleanup happens to call. The
			// plain-file close and the preview restore are not this test's subject, so they
			// stay stubbed.
			Reflect.deleteProperty(diffViewProvider, "closeAllDiffViews")
			Reflect.deleteProperty(diffViewProvider, "closeOwnDiffView")
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			const { tab: diffTab, closedTabs } = installDiffTabSpy(`${mockCwd}/test.ts`)
			diffViewProvider.editType = "modify"
			// A partial observation must stay partial: adopting content that is already on
			// disk cannot upgrade it into authority for a full-file replacement. The entry is
			// seeded with a DIFFERENT token from the one the bigint stat beside the adoption
			// read produces, so the version assertion below says the entry moved rather than
			// merely still naming what this row wrote into it.
			//
			// Kind "edit" is what makes the moved token the rejection reason at all: on the
			// default "update" kind the guard stops on the partial read (guardedWrite.ts:646,
			// "File was only partially read") before it ever compares versions, so an
			// update-kind row never reaches the compare-and-swap this adoption exists for.
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, priorToken, false)
			diffViewProvider["preOpenObservation"] = { version: priorToken, complete: false }
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("new content")

			await expect(diffViewProvider.saveChanges(false, 0, "edit")).resolves.toMatchObject({
				newProblemsMessage: "",
			})

			// The observation now points at the state that already matches - a token this row
			// never seeded - while keeping the completeness of the original read.
			const observation = mockTask.observationRegistry.get(`${mockCwd}/test.ts`)
			expect(observation?.version).toBe(versionTokenOfStat(previewStats))
			expect(observation?.version).not.toBe(priorToken)
			expect(observation?.complete).toBe(false)
			// Nothing was published: the bytes were already on disk, so the publisher never
			// ran, nothing was clobbered, the buffer is not reloaded and no placeholder is
			// unlinked; the normal post-save close flow still ran.
			expect(safeWriteText).not.toHaveBeenCalled()
			expect(fs.unlink).not.toHaveBeenCalled()
			expect(vi.mocked(vscode.window.showTextDocument)).not.toHaveBeenCalled()
			// Proven on the tab itself: the diff tab this save had is gone. Asserting on the
			// close call rather than on the private helper keeps the claim true whichever
			// helper the post-save cleanup uses.
			expect(closedTabs).toEqual([diffTab])
		})

		// Row 4507851696 (measured): the adoption branch fell through without recording the
		// committed publish, so revertChanges() still treated the session as uncommitted - the
		// create branch below was free to unlink the file this save had just published through
		// autosave, and the modify branch was free to write originalContent back over it.
		it("revertChanges() after an adopted create does not unlink the published file", async () => {
			// The autosave shape: a clean buffer whose bytes are already exactly what this save
			// intended, with the version token moved, so the compare-and-swap rejects and the
			// adoption branch is what satisfies the publish.
			const cleanEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = cleanEditor
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider.editType = "create"
			diffViewProvider["originalContent"] = ""
			// The placeholder token open() recorded for the empty file it wrote; autosave then moved
			// the file, which is why the guard refuses even though the bytes are right.
			diffViewProvider["placeholderVersion"] = priorToken
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, priorToken, false)
			diffViewProvider["preOpenObservation"] = { version: priorToken, complete: false }
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("new content")

			await expect(diffViewProvider.saveChanges(false, 0, "edit")).resolves.toMatchObject({
				newProblemsMessage: "",
			})
			// Nothing was published by the guard: the bytes were already on disk.
			expect(safeWriteText).not.toHaveBeenCalled()
			vi.mocked(fs.unlink).mockClear()

			const outcome = await diffViewProvider.revertChanges().catch((error: unknown) => error)
			expect(outcome).toBeInstanceOf(CommittedWriteBufferConflictError)
			expect(fs.unlink).not.toHaveBeenCalledWith(`${mockCwd}/test.ts`)
			expect(diffViewProvider.isEditing).toBe(false)
		})
		it("revertChanges() after an adopted modify does not write originalContent back", async () => {
			const buffer = {
				uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
				getText: vi.fn().mockReturnValue("new content"),
				positionAt: vi.fn().mockReturnValue(makePosition()),
				lineCount: 0,
				encoding: "utf8",
				isDirty: false,
				save: vi.fn().mockResolvedValue(undefined),
			}
			const cleanEditor = {
				document: buffer,
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = cleanEditor
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["revertDocument"] = vi.fn().mockResolvedValue(true)
			diffViewProvider.editType = "modify"
			diffViewProvider["originalContent"] = "original"
			// The buffer gained the user's text after the preview landed, so the published bytes are
			// not what newContent holds: the rollback has to use what this save actually committed.
			diffViewProvider["newContent"] = "preview content"
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, priorToken, false)
			diffViewProvider["preOpenObservation"] = { version: priorToken, complete: false }
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("new content")
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)

			await expect(diffViewProvider.saveChanges(false, 0, "edit")).resolves.toMatchObject({
				newProblemsMessage: "",
			})
			expect(safeWriteText).not.toHaveBeenCalled()
			// The published bytes now sit in a dirty buffer, which is the state the committed branch
			// is entered with.
			buffer.isDirty = true
			applyEdit.mockClear()

			const outcome = await diffViewProvider.revertChanges().catch((error: unknown) => error)
			expect(outcome).toBeInstanceOf(CommittedWriteBufferConflictError)
			// The rollback never ran: originalContent was not written back, the buffer was not saved
			// over the published bytes, and the committed branch cleared the dirty flag instead.
			expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
			expect(applyEdit).not.toHaveBeenCalled()
			expect(buffer.save).not.toHaveBeenCalled()
			expect(diffViewProvider["revertDocument"]).toHaveBeenCalledTimes(1)
			expect(diffViewProvider.isEditing).toBe(false)
		})

		it("does not adopt an autosaved match for an edit that was never authorized", async () => {
			// Same autosave shape, different verdict: with no observation from before open()
			// the guard rejects for AUTHORIZATION. Adopting the byte match would report a
			// modified result and record a partial observation for a file the model never
			// read, which would then authorize a later targeted publish.
			const cleanEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = cleanEditor
			diffViewProvider.editType = "modify"
			diffViewProvider["preOpenObservation"] = null
			mockTask.observationRegistry.clear()
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("new content")

			await expect(diffViewProvider.saveChanges(false, 0, "edit")).rejects.toThrow(/File not read yet/)

			// No adoption read, and no observation granted.
			expect(fs.readFile).not.toHaveBeenCalled()
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.ts`)).toBeUndefined()
		})

		it("still rejects when the disk content does not match what the save intended", async () => {
			// Same autosave shape, different bytes: the guard verdict stands.
			const cleanEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = cleanEditor
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, versionTokenOfStat(previewStats), true)
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("someone else")

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")
			// The observation is left at the state the read saw, not upgraded to the
			// autosaved content the save did not author.
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.ts`)?.version).toBe(
				versionTokenOfStat(previewStats),
			)
			// The rejection still stands: the buffer is discarded and the views close,
			// so the caller sees the guard verdict, not a silent success.
			expect(diffViewProvider["closeOwnDiffView"]).toHaveBeenCalled()
		})
		it("keeps the rejection when the buffer is still dirty even though the disk matches", async () => {
			// A dirty buffer means the disk content came from someone else, so the
			// discard cleanup is still the outcome even when the bytes happen to match.
			// Without the clean-document gate this test would adopt the match and skip
			// the discard.
			const editor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = editor
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, versionTokenOfStat(previewStats), true)
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("new content")

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")
			expect(vi.mocked(vscode.commands.executeCommand)).toHaveBeenCalledWith("workbench.action.files.revert")
			// The clean-document gate short-circuits before the adoption check, so the
			// rejection path never stats or reads the file.
			expect(fs.stat).not.toHaveBeenCalled()
			expect(fs.readFile).not.toHaveBeenCalled()
		})

		it("keeps the rejection when the file moved between the stat and the read", async () => {
			// Same bytes, but the second stat differs: the read is not attributable to
			// the state the token describes, so a match cannot be adopted.
			const movedStats = {
				isDirectory: () => false,
				dev: BigInt(1),
				ino: BigInt(9),
				size: BigInt(300),
				mtimeNs: BigInt(4_000_000_001n),
				ctimeNs: BigInt(5_000_000_000n),
			} as unknown as BigIntStats
			const editor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = editor
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, versionTokenOfStat(previewStats), true)
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockResolvedValueOnce(previewStats).mockResolvedValueOnce(movedStats)
			vi.mocked(fs.readFile).mockResolvedValue("new content")

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.ts`)?.version).toBe(
				versionTokenOfStat(previewStats),
			)
		})

		it("keeps a complete observation complete when adopting an autosaved match", async () => {
			// The completeness of the original read must survive the adoption unchanged:
			// a complete read stays complete, so the fallback default must not silently
			// downgrade it.
			const editor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = editor
			diffViewProvider.editType = "modify"
			// Same shape as the partial row, one step up: the entry starts on a token the disk
			// no longer names, so an adoption that left the entry where it was would be
			// visible here too, and only the completeness claim would be left untested.
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, priorToken, true)
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("new content")

			await expect(diffViewProvider.saveChanges(false)).resolves.toMatchObject({ newProblemsMessage: "" })
			const observation = mockTask.observationRegistry.get(`${mockCwd}/test.ts`)
			expect(observation?.version).toBe(versionTokenOfStat(previewStats))
			expect(observation?.version).not.toBe(priorToken)
			expect(observation?.complete).toBe(true)
			// Adopted, not published: the bytes were already there, so the publisher never ran.
			expect(safeWriteText).not.toHaveBeenCalled()
			// The stat that pairs with the read must be the bigint form, otherwise the
			// token is built from truncated fields.
			expect(fs.stat).toHaveBeenCalledWith(`${mockCwd}/test.ts`, { bigint: true })
		})

		it("keeps the rejection when the stat paired with the read is unavailable", async () => {
			// There is no version to attribute the read to, so a match cannot be adopted.
			const editor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = editor
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, versionTokenOfStat(previewStats), true)
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockRejectedValueOnce(new Error("stat failed"))
			vi.mocked(fs.readFile).mockResolvedValue("new content")

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")
			expect(mockTask.observationRegistry.get(`${mockCwd}/test.ts`)?.version).toBe(
				versionTokenOfStat(previewStats),
			)
		})

		it("keeps the rejection when the paired read fails", async () => {
			// The bytes cannot be compared, so a match cannot be assumed.
			const editor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = editor
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, versionTokenOfStat(previewStats), true)
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockRejectedValueOnce(new Error("read failed"))

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")
		})

		it("records an incomplete observation when the path was never observed", async () => {
			// Nothing was read in full, so the adopted state must be recorded as an
			// incomplete observation rather than dereferencing a missing entry. A path the
			// registry has never seen keeps the case independent of earlier tests.
			const editor = {
				document: {
					uri: { fsPath: `${mockCwd}/never-observed.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = editor
			diffViewProvider.editType = "modify"
			diffViewProvider["relPath"] = "never-observed.ts"
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("new content")

			await expect(diffViewProvider.saveChanges(false)).resolves.toMatchObject({ newProblemsMessage: "" })
			const freshObservation = mockTask.observationRegistry.get(`${mockCwd}/never-observed.ts`)
			expect(freshObservation?.version).toBe(versionTokenOfStat(previewStats))
			expect(freshObservation?.complete).toBe(false)
		})
		it("keeps a non-guard write failure a failure even when the disk already matches", async () => {
			// The guard passed and the write itself failed. The disk happens to hold the
			// same bytes, but this save did not publish them, so the failure must not be
			// reinterpreted as a success.
			const cleanEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = cleanEditor
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, versionTokenOfStat(previewStats), true)
			vi.mocked(computeVersionToken).mockResolvedValue(versionTokenOfStat(previewStats))
			const { safeWriteText } = await import("../../../services/file-safety/safeWriteText")
			vi.mocked(safeWriteText).mockRejectedValueOnce(new Error("EACCES: permission denied"))
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("new content")

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("EACCES: permission denied")
			// No adoption read, so the guard verdict is the outcome.
			expect(fs.readFile).not.toHaveBeenCalled()
			expect(diffViewProvider["closeOwnDiffView"]).toHaveBeenCalled()
		})
		it("does not adopt content when the failure is not a guard verdict", async () => {
			// The bytes match and the buffer is clean, but the failure is the dead-task
			// error, not a guard rejection: adoption must not turn an unrelated failure
			// into a success.
			const editor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = editor
			diffViewProvider.editType = "modify"
			diffViewProvider["taskRef"] = { deref: () => undefined } as unknown as WeakRef<Task>
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, versionTokenOfStat(previewStats), true)
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("new content")

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow(
				"Cannot guard the write: the owning task is no longer available",
			)
			// The adoption check never runs, so the file is neither stat-ed nor read.
			expect(fs.stat).not.toHaveBeenCalled()
			expect(fs.readFile).not.toHaveBeenCalled()
		})

		it("pairs the read with the bigint form on both sides of the comparison", async () => {
			// A non-bigint stat truncates the fields the version token is built from, so
			// both stats around the read must request the bigint form.
			const editor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = editor
			diffViewProvider.editType = "modify"
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, versionTokenOfStat(previewStats), true)
			vi.mocked(computeVersionToken).mockResolvedValue("moved")
			vi.mocked(fs.stat).mockResolvedValue(previewStats)
			vi.mocked(fs.readFile).mockResolvedValue("new content")

			await expect(diffViewProvider.saveChanges(false)).resolves.toMatchObject({ newProblemsMessage: "" })
			expect(vi.mocked(fs.stat).mock.calls.map((call) => call[1])).toEqual([{ bigint: true }, { bigint: true }])
		})
		it("does not unlink when the placeholder stat is unavailable and still closes the diff views", async () => {
			// The placeholder vanished between open() and the rejected save: the
			// stat guard must short-circuit BEFORE the token comparison (no
			// unlink) and the best-effort cleanup must not skip the view close.
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)
			diffViewProvider.editType = "create"
			const placeholderToken = versionTokenOfStat(previewStats)
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, placeholderToken, true)
			// the placeholder vanished: stat rejects and the guard's .catch
			// normalizes it to undefined stats
			vi.mocked(fs.stat).mockRejectedValue(new Error("ENOENT: no such file or directory"))
			vi.mocked(computeVersionToken).mockResolvedValue("moved") // stale rejection
			diffViewProvider["placeholderVersion"] = placeholderToken

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")

			expect(fs.unlink).not.toHaveBeenCalled()
			expect(diffViewProvider["closeOwnDiffView"]).toHaveBeenCalled()
		})

		it("does not unlink a placeholder whose content changed after open() - the token gate refuses", async () => {
			// The placeholder is still on disk, but its stats no longer match the
			// token open() recorded: another writer touched the file, so the
			// cleanup must refuse to unlink (it would destroy the other
			// writer's content).
			const dirtyEditor = {
				document: {
					uri: { fsPath: `${mockCwd}/test.ts`, scheme: "file" },
					getText: vi.fn().mockReturnValue("new content"),
					lineCount: 0,
					encoding: "utf8",
					isDirty: true,
					save: vi.fn().mockResolvedValue(undefined),
				},
				selection: { active: { line: 0, character: 0 }, anchor: { line: 0, character: 0 } },
				edit: vi.fn().mockResolvedValue(true),
				revealRange: vi.fn(),
			} as unknown as vscode.TextEditor
			diffViewProvider["activeDiffEditor"] = dirtyEditor
			revertClearsDirty(dirtyEditor.document)
			diffViewProvider.editType = "create"
			const placeholderToken = versionTokenOfStat(previewStats)
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, placeholderToken, true)
			// the on-disk placeholder moved on since open(): same identity, new
			// size -> a different token than the one open() recorded
			const movedStats = { ...previewStats, size: BigInt(301) } as unknown as BigIntStats
			vi.mocked(fs.stat).mockResolvedValue(movedStats)
			vi.mocked(computeVersionToken).mockResolvedValue("moved") // stale rejection
			diffViewProvider["placeholderVersion"] = placeholderToken

			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("Stale version")

			expect(fs.stat).toHaveBeenCalledWith(`${mockCwd}/test.ts`, { bigint: true })
			// token mismatch -> the placeholder is NOT ours anymore: no unlink
			expect(fs.unlink).not.toHaveBeenCalled()
			expect(diffViewProvider["closeOwnDiffView"]).toHaveBeenCalled()
		})
	})

	describe("saveChanges method with diagnostic settings", () => {
		beforeEach(() => {
			// Setup common mocks for saveChanges tests
			diffViewProvider["relPath"] = "test.ts"
			diffViewProvider["newContent"] = "new content"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({ getText: vi.fn().mockReturnValue("new content") }),
			})
			diffViewProvider["preDiagnostics"] = []

			// Mock vscode functions
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())
			vi.mocked(vscode.languages.getDiagnostics).mockReturnValue([])

			// The guarded publish these rows run through needs the fixture it asks the target about:
			// an entry for test.ts, and the token the guard recomputes at publish time. Left unset,
			// a full-file update with no observation goes to createIfAbsent (guardedWrite.ts:654-662),
			// the mocked fs/promises access default (line 36) says the file exists, and the autosave
			// fallback cannot rescue it because the hook never arms fs.stat, so
			// adoptAlreadyPublishedContent returns false on the missing stat
			// (DiffViewProvider.ts:582-585). Each row then dies in the guard - "File already exists
			// at test.ts and was not read before this write" - before reaching the delay or the
			// diagnostics it names, and it only ever looked green because an earlier row's leftover
			// mocks happened to satisfy the guard. A token of its own, not the "v1" other suites
			// use, so a leak cannot be what makes these rows pass.
			mockTask.observationRegistry.observe(`${mockCwd}/test.ts`, "diag-v1", true)
			vi.mocked(computeVersionToken).mockResolvedValue("diag-v1")
		})

		it("should apply diagnostic delay when diagnosticsEnabled is true", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()

			// Mock closeAllDiffViews
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)

			const result = await diffViewProvider.saveChanges(true, 3000)

			// Verify delay was called with correct duration
			expect(mockDelay).toHaveBeenCalledWith(3000)
			expect(vscode.languages.getDiagnostics).toHaveBeenCalled()
			expect(result.newProblemsMessage).toBe("")
		})

		it("should skip diagnostics when diagnosticsEnabled is false", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()

			// Mock closeAllDiffViews
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)

			const result = await diffViewProvider.saveChanges(false, 2000)

			// Verify delay was NOT called and diagnostics were NOT checked
			expect(mockDelay).not.toHaveBeenCalled()
			expect(vscode.languages.getDiagnostics).not.toHaveBeenCalled()
			expect(result.newProblemsMessage).toBe("")
		})

		it("should use default values when no parameters provided", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()

			// Mock closeAllDiffViews
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)

			const result = await diffViewProvider.saveChanges()

			// Verify default behavior (enabled=true, delay falls back to DEFAULT_WRITE_DELAY_MS)
			expect(mockDelay).toHaveBeenCalledWith(0)
			expect(vscode.languages.getDiagnostics).toHaveBeenCalled()
			expect(result.newProblemsMessage).toBe("")
		})

		it("pins the default write delay to zero", () => {
			// The tests above compare against the constant, so they would still pass if the
			// default were changed back to 1000. Pin the value the write path actually uses.
			expect(DEFAULT_WRITE_DELAY_MS).toBe(0)
		})

		it("should handle custom delay values", async () => {
			const mockDelay = vi.mocked(delay)
			mockDelay.mockClear()

			// Mock closeAllDiffViews
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)

			await diffViewProvider.saveChanges(true, 5000)

			// Verify custom delay was used
			expect(mockDelay).toHaveBeenCalledWith(5000)
			expect(vscode.languages.getDiagnostics).toHaveBeenCalled()
		})
	})

	describe("preEditScrollLine capture and restore", () => {
		beforeEach(() => {
			// The guarded publish these rows run through looks the target up in the task's
			// observation registry before writing it, so the fixture has to record the read and
			// the version token the guard recomputes. These rows are about the decisions around
			// the publish - tabs, focus, scroll, finalization - not about the guard refusing it.
			mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, "v1")
			vi.mocked(computeVersionToken).mockResolvedValue("v1")
		})

		it("should capture scroll line from visible editor at open() time", async () => {
			const mockEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri(`${mockCwd}/scroll.ts`) }),
				visibleRanges: [makeRange(42)],
			})

			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(makeTextDocument({ uri: makeUri(`${mockCwd}/scroll.ts`) })), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window.onDidChangeVisibleTextEditors).mockReturnValue({ dispose: vi.fn() })
			diffViewProvider.editType = "modify"

			await diffViewProvider.open("scroll.ts")

			expect(diffViewProvider["preEditScrollLine"]).toBe(42)
		})

		it("should set preEditScrollLine to undefined when the visible editor has no visibleRanges", async () => {
			const mockEditorNoRanges = makeTextEditor({
				document: makeTextDocument({ uri: makeUri(`${mockCwd}/new.ts`) }),
				// No visibleRanges, so the capture in open() yields undefined.
				visibleRanges: [],
			})

			vi.mocked(vscode.window).visibleTextEditors = [mockEditorNoRanges]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditorNoRanges)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(makeTextDocument({ uri: makeUri(`${mockCwd}/new.ts`) })), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window.onDidChangeVisibleTextEditors).mockReturnValue({ dispose: vi.fn() })
			diffViewProvider.editType = "modify"

			await diffViewProvider.open("new.ts")

			expect(diffViewProvider["preEditScrollLine"]).toBeUndefined()
		})

		it("saveChanges() calls revealRange(AtTop) when documentWasOpen and preEditScrollLine is set", async () => {
			const mockRevealRange = vi.fn()
			const mockSavedEditor = makeTextEditor({ revealRange: mockRevealRange })

			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockSavedEditor)
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["documentWasOpen"] = true
			diffViewProvider["preEditScrollLine"] = 30
			// saveChanges early-exits without relPath, newContent, activeDiffEditor
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({ getText: vi.fn().mockReturnValue("content") }),
			})

			await diffViewProvider.saveChanges(false)

			expect(mockRevealRange).toHaveBeenCalledWith(
				expect.objectContaining({ start: { line: 30, character: 0 } }),
				vscode.TextEditorRevealType.AtTop,
			)
		})

		it("saveChanges() does NOT call revealRange when preEditScrollLine is undefined", async () => {
			const mockRevealRange = vi.fn()
			const mockSavedEditor = makeTextEditor({ revealRange: mockRevealRange })

			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockSavedEditor)
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["documentWasOpen"] = true
			diffViewProvider["preEditScrollLine"] = undefined
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({ getText: vi.fn().mockReturnValue("content") }),
			})

			await diffViewProvider.saveChanges(false)

			expect(mockRevealRange).not.toHaveBeenCalled()
		})

		it("saveChanges() cancels a pending deferred scroll so it cannot fight scroll-restore", async () => {
			// With auto-approve, saveChanges runs immediately after scrollToFirstDiff.
			// A late deferred reveal must not fire after the viewport is restored.
			vi.useFakeTimers()
			try {
				const deferredReveal = vi.fn()
				const liveEditor = makeTextEditor({
					document: makeTextDocument({
						// One target: the bytes this save publishes come from this document and go to the
						// path the provider is saving (relPath test.ts, observed in the hook above). A
						// second file here would let the save take bytes from one document and publish
						// them to another path while the timer assertions still passed.
						uri: makeUri(`${mockCwd}/test.txt`),
						getText: vi.fn().mockReturnValue("a\nCHANGED\nc\nd\n"),
						lineCount: 5,
					}),
					visibleRanges: [makeRange()],
					revealRange: deferredReveal,
				})
				diffViewProvider.originalContent = "a\nb\nc\nd\n"
				diffViewProvider["activeDiffEditor"] = liveEditor
				vi.mocked(vscode.window).visibleTextEditors = [liveEditor]

				// Schedule the deferred reveal, then accept the edit before it fires.
				diffViewProvider.scrollToFirstDiff()
				expect(deferredReveal).toHaveBeenCalledTimes(1)

				// The scroll restore reveals on the editor showTextDocument hands back
				// (DiffViewProvider.ts:1523-1542), so that is the editor the restore has to be seen
				// on. An anonymous double cannot show whether the restore ran for this file at all.
				const restoreReveal = vi.fn()
				vi.mocked(vscode.window.showTextDocument).mockResolvedValue(
					makeTextEditor({ revealRange: restoreReveal }),
				)
				diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
				diffViewProvider["documentWasOpen"] = true
				diffViewProvider["preEditScrollLine"] = 0
				diffViewProvider["newContent"] = "a\nCHANGED\nc\nd\n"

				await diffViewProvider.saveChanges(false)

				// The restore for the intended file already ran, before any timer was advanced:
				// line 0 is the position the fixture says the file had before the edit.
				expect(restoreReveal).toHaveBeenCalledWith(
					expect.objectContaining({ start: { line: 0, character: 0 } }),
					vscode.TextEditorRevealType.AtTop,
				)
				// The timer was cancelled; advancing past it produces no extra reveal.
				vi.advanceTimersByTime(100)
				expect(deferredReveal).toHaveBeenCalledTimes(1)
				expect(diffViewProvider["deferredScrollTimer"]).toBeUndefined()
			} finally {
				vi.useRealTimers()
			}
		})

		it("revertChanges() calls revealRange(AtTop) when documentWasOpen and preEditScrollLine is set", async () => {
			const mockRevealRange = vi.fn()
			const mockSavedEditor = makeTextEditor({ revealRange: mockRevealRange })

			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockSavedEditor)
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["documentWasOpen"] = true
			diffViewProvider["preEditScrollLine"] = 15
			diffViewProvider.editType = "modify"
			diffViewProvider.originalContent = "original"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(`${mockCwd}/test.txt`),
					getText: vi.fn().mockReturnValue("modified"),
					positionAt: vi.fn().mockReturnValue(makePosition()),
				}),
			})

			vi.mocked(vscode.workspace.applyEdit).mockResolvedValue(true)

			await diffViewProvider.revertChanges()

			expect(mockRevealRange).toHaveBeenCalledWith(
				expect.objectContaining({ start: { line: 15, character: 0 } }),
				vscode.TextEditorRevealType.AtTop,
			)
		})
	})

	describe("userTouchedDocument close/keep behavior", () => {
		const mockTargetPath = `${mockCwd}/mock-target-file.ts`

		beforeEach(() => {
			// The guarded publish these rows run through looks the target up in the task's
			// observation registry before writing it, so the fixture has to record the read and
			// the version token the guard recomputes. These rows are about the decisions around
			// the publish - tabs, focus, scroll, finalization - not about the guard refusing it.
			mockTask.observationRegistry.observe(`${mockCwd}/mock-target-file.ts`, "v1")
			mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, "v1")
			vi.mocked(computeVersionToken).mockResolvedValue("v1")
		})

		const buildActiveDiffEditor = () =>
			makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					positionAt: vi.fn().mockReturnValue(makePosition()),
				}),
			})

		it("saveChanges() closes the file tab when the file was not open and untouched", async () => {
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = closeFileTab
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["documentWasOpen"] = false
			diffViewProvider["userTouchedDocument"] = false
			diffViewProvider["preEditScrollLine"] = undefined
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = buildActiveDiffEditor()

			await diffViewProvider.saveChanges(false)

			expect(closeFileTab).toHaveBeenCalledWith(mockTargetPath)
			expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
		})

		it("revertChanges() holds the teardown through its finalization steps, not just the cleanup callback", async () => {
			// The guard has to stay held until the owner's finalization - the preview-tab restore
			// and reset() - settles as well. A cancellation that lands after the cleanup callback
			// but before those steps finished sees no teardown in flight and runs the whole pass a
			// second time: the document is reverted again, the same tabs are closed again, and the
			// tabs are restored and the provider reset twice.
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			const { closedTabs } = installDiffTabSpy(mockTargetPath)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			const editor = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})
			diffViewProvider["activeDiffEditor"] = editor
			// The finalization is held open on a gate: that is exactly the window a real
			// cancellation lands in - the cleanup callback has settled, the tabs are not back yet.
			let releaseFinalization!: () => void
			const finalizationGate = new Promise<void>((resolve) => {
				releaseFinalization = resolve
			})
			const restorePreviewTabs = vi.fn().mockImplementation(async () => {
				await finalizationGate
			})
			const reset = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = restorePreviewTabs
			diffViewProvider["reset"] = reset

			const first = diffViewProvider.revertChanges()
			// Join only once the owner is INSIDE its finalization, so the second caller is
			// testing the window the guard used to release early on.
			for (let i = 0; i < 100 && restorePreviewTabs.mock.calls.length === 0; i++) {
				await new Promise((resolve) => setImmediate(resolve))
			}
			expect(restorePreviewTabs).toHaveBeenCalledTimes(1)
			const second = diffViewProvider.revertChanges()
			releaseFinalization()
			await Promise.all([first, second])

			expect(applyEdit).toHaveBeenCalledTimes(1)
			// One pass over the tabs across both callers: counted on the tab actually
			// closing, not on the helper the pass happens to call.
			expect(closedTabs).toHaveLength(1)
			expect(restorePreviewTabs).toHaveBeenCalledTimes(1)
			expect(reset).toHaveBeenCalledTimes(1)
		})

		it("revertChanges() does not run a second teardown while one is already in flight", async () => {
			// Cancellation can reach revertChanges() while a rejected save is still
			// discarding the same buffer. Both paths acting on the document and the same
			// tabs is duplicate cleanup, so the second caller waits for the first.
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			const { closedTabs } = installDiffTabSpy(mockTargetPath)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			const editor = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})
			diffViewProvider["activeDiffEditor"] = editor

			const first = diffViewProvider.revertChanges()
			const second = diffViewProvider.revertChanges()
			await Promise.all([first, second])

			// Only this provider's tab is touched, whichever caller ran the pass.
			expect(new Set(closedTabs).size).toBe(1)
			expect(applyEdit).toHaveBeenCalledTimes(1)
		})
		// The save's post-publish cleanup touches the same buffers and tabs a cancellation's
		// teardown does, so it has to be one serialized pass - and a save whose session was torn
		// down while the guarded publish was still awaiting must not run a cleanup of its own.
		it("saveChanges() skips its post-publish cleanup when a teardown began during the publish", async () => {
			// A cancellation can reach revertChanges() while the publish is awaiting. That teardown
			// already closed the diff views and applied the auto-close preferences; a second pass
			// would close the same tabs and re-run the same document revert.
			const restorePreviewTabs = vi.fn().mockResolvedValue(undefined)
			const { closedTabs } = installDiffTabSpy(mockTargetPath)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = restorePreviewTabs
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})

			// The cancellation lands inside the guarded publish. Teardown now waits for that publish
			// to settle, so the row starts the cancellation instead of awaiting it: awaiting a teardown
			// that is itself waiting on this publish would hang here. The implementation has to be
			// restored afterwards: clearAllMocks() drops call records but keeps queued
			// implementations, and a leaked publish would cancel every later save in this file.
			let cancellation: Promise<void> | undefined
			vi.mocked(safeWriteText).mockImplementation(async () => {
				cancellation = diffViewProvider.revertChanges()
			})

			let result: Awaited<ReturnType<DiffViewProvider["saveChanges"]>> | undefined
			try {
				result = await diffViewProvider.saveChanges(false)
				// The cancellation waited for the publish, found it committed, and left the published
				// bytes alone: nothing rolled originalContent back into the buffer.
				await expect(cancellation ?? Promise.resolve()).rejects.toThrow(
					"revertChanges: a cancellation arrived after the guarded publish had committed.",
				)
			} finally {
				vi.mocked(safeWriteText).mockReset()
				vi.mocked(safeWriteText).mockResolvedValue(undefined)
			}

			expect(result).toEqual({
				newProblemsMessage: undefined,
				userEdits: undefined,
				finalContent: undefined,
			})
			// Exactly one teardown ran - the save's post-publish pass, which the cancellation joined -
			// and only that pass touched the document.
			expect(applyEdit).not.toHaveBeenCalled()
			// Only this provider's tab is touched, by either caller.
			expect(new Set(closedTabs).size).toBe(1)
			expect(restorePreviewTabs).toHaveBeenCalledTimes(1)
		})

		// The commit is the rename inside the guarded publish, but the save only records it once the
		// publish has returned. A cancellation that reached teardown in between saw an unrecorded
		// committedPublish, and the create branch deleted the file the publish had already put on
		// disk without ever telling the caller the write had landed.
		it("revertChanges() waits for a guarded publish that is still in flight instead of unlinking its file", async () => {
			const { closedTabs } = installDiffTabSpy(mockTargetPath)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "create"
			diffViewProvider["originalContent"] = ""
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})
			const unlink = vi.mocked(fs.unlink)
			unlink.mockClear()
			let release!: () => void
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			let cancellation: Promise<void> | undefined

			// The cancellation arrives while the publish is still awaiting: the guard has run its
			// checks and the publish is held here, so the save has not returned from it yet. The
			// teardown is started rather than awaited - it waits for this publish to settle, and
			// awaiting it from inside the publish it waits on would hang the row.
			vi.mocked(safeWriteText).mockImplementation(() => {
				cancellation = diffViewProvider.revertChanges()
				return gate
			})

			let result: Awaited<ReturnType<DiffViewProvider["saveChanges"]>> | undefined
			try {
				const save = diffViewProvider.saveChanges(false, 0, "create")
				while (vi.mocked(safeWriteText).mock.calls.length === 0) {
					await new Promise((resolve) => setImmediate(resolve))
				}
				await new Promise((resolve) => setImmediate(resolve))
				// The publish has not settled, so a teardown that had already decided for itself would
				// have run the unlink by now: every await between it and the unlink is mocked as an
				// already-resolved promise, and those drain before the next turn.
				expect(unlink).not.toHaveBeenCalled()

				// The publish commits.
				release()
				result = await save
				// Nothing removed the published file: not while the publish was in flight, not after it.
				expect(unlink).not.toHaveBeenCalled()
				await expect(cancellation ?? Promise.resolve()).rejects.toThrow(
					"revertChanges: a cancellation arrived after the guarded publish had committed.",
				)
			} finally {
				// Restore the publish mock: a queued gate would hang every later save in this file.
				release()
				vi.mocked(safeWriteText).mockReset()
				vi.mocked(safeWriteText).mockResolvedValue(undefined)
			}

			expect(result).toEqual({
				newProblemsMessage: undefined,
				userEdits: undefined,
				finalContent: undefined,
			})
			// The publish's own tail did the tab work once; the cancellation added no second pass
			// over the same session.
			expect(new Set(closedTabs).size).toBe(1)
		})

		it("saveChanges() serializes its post-publish cleanup with a revertChanges() that lands during it", async () => {
			// The cleanup closes the same tabs a cancellation would close. Going through the shared
			// teardown state means the cancellation waits for the save instead of racing it.
			let release: () => void = () => {}
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			const { closedTabs } = installDiffTabSpy(mockTargetPath, gate)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})

			const save = diffViewProvider.saveChanges(false)
			while (closedTabs.length === 0) {
				await new Promise((resolve) => setImmediate(resolve))
			}

			const revert = diffViewProvider.revertChanges()
			await new Promise((resolve) => setImmediate(resolve))

			// The revert has not touched the document: it is waiting for the save's cleanup.
			expect(applyEdit).not.toHaveBeenCalled()

			release()
			// The publish had already committed when this cancellation arrived, so the revert now
			// reports the committed-write conflict instead of restoring originalContent. Held rather
			// than swallowed: the serialization property below is about who touched the tabs.
			const settled = await Promise.allSettled([save, revert])
			expect(settled[0].status).toBe("fulfilled")
			expect(settled[1].status).toBe("rejected")
			const rejection = (settled[1] as PromiseRejectedResult).reason as CommittedWriteBufferConflictError
			expect(rejection).toBeInstanceOf(CommittedWriteBufferConflictError)
			// Not merely that something rejected: this is the window the row describes - a
			// cancellation that arrived after the guarded publish had committed.
			expect(rejection.message).toContain(
				"revertChanges: a cancellation arrived after the guarded publish had committed.",
			)

			// One pass over the tabs, and the cancellation did not repeat the document revert.
			// Only this provider's tab is touched, by either caller.
			expect(new Set(closedTabs).size).toBe(1)
			expect(applyEdit).not.toHaveBeenCalled()
		})

		// The pass that started the teardown owns the tab work, so a waiting caller must not
		// restore the preview tabs twice. It still has to leave the session closed: the owning
		// pass here is a save's post-publish cleanup, which has no finalize step of its own.
		it("revertChanges() restores no preview tabs twice but finalizes the session the owning pass left open", async () => {
			let release: () => void = () => {}
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			const { closedTabs } = installDiffTabSpy(mockTargetPath, gate)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			const restorePreviewTabs = vi.fn().mockResolvedValue(undefined)
			const reset = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = restorePreviewTabs
			diffViewProvider["reset"] = reset
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})

			const save = diffViewProvider.saveChanges(false)
			while (closedTabs.length === 0) {
				await new Promise((resolve) => setImmediate(resolve))
			}

			// The revert waits for the save's pass instead of starting one of its own.
			const revert = diffViewProvider.revertChanges()
			await new Promise((resolve) => setImmediate(resolve))
			release()
			// Same post-commit cancellation as the row above: the conflict report is awaited, not
			// swallowed, so this row keeps testing tab and reset counts on its own.
			const settled = await Promise.allSettled([save, revert])
			expect(settled[0].status).toBe("fulfilled")
			const rejection = (settled[1] as PromiseRejectedResult).reason as CommittedWriteBufferConflictError
			expect(rejection).toBeInstanceOf(CommittedWriteBufferConflictError)
			// Not merely that something rejected: this is the window the row describes - a
			// cancellation that arrived after the guarded publish had committed.
			expect(rejection.message).toContain(
				"revertChanges: a cancellation arrived after the guarded publish had committed.",
			)

			// The owning pass restored the preview tabs exactly once, and the waiting caller
			// finalized the session exactly once - the pass that ran the tabs does not reset, so
			// the cancellation that waited on it closes the session instead of leaving it active.
			expect(restorePreviewTabs).toHaveBeenCalledTimes(1)
			expect(reset).toHaveBeenCalledTimes(1)
			expect(applyEdit).not.toHaveBeenCalled()
		})

		// The pre-merge row this covers: a cancellation or disposal that lands while the save owns
		// its post-publish teardown used to leave the provider mid-edit. The save's pass closes the
		// views and restores the tabs but never resets, the waiting revertChanges() returned without
		// finalizing, and Task.disposeOnce() only awaits the reversion promise - so isEditing and the
		// active editor survived the task that owned them.
		it("saveChanges() finalizes the session when a cancellation lands during its post-publish teardown", async () => {
			let release: () => void = () => {}
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			const { closedTabs } = installDiffTabSpy(mockTargetPath, gate)
			const restorePreviewTabs = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = restorePreviewTabs
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})
			const listener = { dispose: vi.fn() }
			diffViewProvider["activeEditorListener"] = listener
			diffViewProvider["deferredScrollTimer"] = setTimeout(() => {}, 10_000)

			const save = diffViewProvider.saveChanges(false)
			while (closedTabs.length === 0) {
				await new Promise((resolve) => setImmediate(resolve))
			}

			// Task.disposeOnce() reaches revertChanges() while the save's pass owns the session.
			const revert = diffViewProvider.revertChanges()
			await new Promise((resolve) => setImmediate(resolve))
			release()
			// The publish committed before Task.disposeOnce() reached revertChanges(), so the
			// cancellation closes the session and reports the committed-write conflict instead of
			// writing originalContent back over it.
			const settled = await Promise.allSettled([save, revert])

			// The session is closed: no edit flag, no retained editor, listeners and timer gone.
			expect(diffViewProvider.isEditing).toBe(false)
			expect(diffViewProvider["activeDiffEditor"]).toBeUndefined()
			expect(listener.dispose).toHaveBeenCalledTimes(1)
			expect(diffViewProvider["activeEditorListener"]).toBeUndefined()
			expect(diffViewProvider["deferredScrollTimer"]).toBeUndefined()

			// One pass over the tabs and buffers: the waiting cancellation repeated neither the
			// document revert nor the preview-tab restoration.
			expect(applyEdit).not.toHaveBeenCalled()
			// Both the save pass and the cancellation's session finalization close this
			// provider's own tab; what must not happen is either of them touching another
			// task's view.
			expect(new Set(closedTabs).size).toBe(1)
			expect(restorePreviewTabs).toHaveBeenCalledTimes(1)

			// A session a cancellation is closing reports no completed save, so no caller can present
			// diagnostics or user-edit output for provider state that is already gone.
			expect(settled[0].status).toBe("fulfilled")
			expect(
				(settled[0] as PromiseFulfilledResult<Awaited<ReturnType<DiffViewProvider["saveChanges"]>>>).value,
			).toEqual({
				newProblemsMessage: undefined,
				userEdits: undefined,
				finalContent: undefined,
			})
			// The caller that asked for the undo is told which of the two it got.
			expect(settled[1].status).toBe("rejected")
			const rejection = (settled[1] as PromiseRejectedResult).reason as CommittedWriteBufferConflictError
			expect(rejection).toBeInstanceOf(CommittedWriteBufferConflictError)
			// Not merely that something rejected: this is the window the row describes - a
			// cancellation that arrived after the guarded publish had committed.
			expect(rejection.message).toContain(
				"revertChanges: a cancellation arrived after the guarded publish had committed.",
			)
		})

		// Row 4507760734 (measured): the guarded path treats the commit as the point of no return,
		// which is why CommittedWriteBufferConflictError exists at all. The modify branch's
		// updatedDocument.save() is the one writer left that republishes through VS Code's unguarded
		// file service - the call the comment above saveChanges says every other path avoids - so a
		// cancellation that lands after the publish has to leave the published bytes and say so.
		it("revertChanges() after a committed publish leaves the published content and reports the conflict", async () => {
			const saveDoc = vi.fn().mockResolvedValue(undefined)
			const document = makeTextDocument({
				uri: makeUri(mockTargetPath),
				getText: vi.fn().mockReturnValue("content"),
				isDirty: false,
				save: saveDoc,
			})
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({ document })

			await diffViewProvider.saveChanges(false)
			expect(diffViewProvider["committedPublish"]?.content).toBe("content")
			applyEdit.mockClear()
			vi.mocked(fs.unlink).mockClear()

			const outcome = await diffViewProvider.revertChanges().catch((error: unknown) => error)
			expect(outcome).toBeInstanceOf(CommittedWriteBufferConflictError)
			// No originalContent write, and no unguarded document.save() over the commit.
			expect(applyEdit).not.toHaveBeenCalled()
			expect(saveDoc).not.toHaveBeenCalled()
			expect(diffViewProvider.isEditing).toBe(false)
			expect(diffViewProvider["committedPublish"]).toBeUndefined()
		})

		// The other direction, without which the fix above could quietly delete the restore:
		// a cancellation that lands before any publish still puts the file back.
		it("revertChanges() before any publish still restores the original content", async () => {
			const saveDoc = vi.fn().mockResolvedValue(undefined)
			const document = makeTextDocument({
				uri: makeUri(mockTargetPath),
				getText: vi.fn().mockReturnValue("content"),
				isDirty: false,
				save: saveDoc,
			})
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({ document })
			expect(diffViewProvider["committedPublish"]).toBeUndefined()

			await expect(diffViewProvider.revertChanges()).resolves.toBeUndefined()
			expect(applyEdit).toHaveBeenCalledTimes(1)
			expect(saveDoc).toHaveBeenCalledTimes(1)
			expect(diffViewProvider.isEditing).toBe(false)
		})

		it("does not roll the published bytes back when only the durability step failed", async () => {
			// Thread #4507764645: a rename that committed with a parent-directory fsync
			// that failed leaves this save's bytes on disk. The modify branch's whole-buffer
			// restore plus updatedDocument.save() is the one writer left that republishes through
			// VS Code's unguarded file service, so a cancellation that lands here has to take
			// the committed gate instead of writing the pre-save content over them.
			const saveDoc = vi.fn().mockResolvedValue(undefined)
			const document = makeTextDocument({
				uri: makeUri(mockTargetPath),
				getText: vi.fn().mockReturnValue("content"),
				positionAt: vi.fn().mockReturnValue(makePosition()),
				isDirty: true,
				save: saveDoc,
			})
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider["previewAppliedContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({ document })
			const { PostCommitDurabilityError, safeWriteText } =
				await import("../../../services/file-safety/safeWriteText")
			vi.mocked(safeWriteText).mockRejectedValueOnce(
				new PostCommitDurabilityError(mockTargetPath, new Error("directory fsync failed"), null, "v2"),
			)
			await expect(diffViewProvider.saveChanges(false)).rejects.toThrow(PostCommitDurabilityError)
			expect(diffViewProvider["committedPublish"]?.content, "the bytes this save put on disk").toBe("content")
			mockWorkspaceEdit.replace.mockClear()
			applyEdit.mockClear()
			saveDoc.mockClear()
			const outcome = await diffViewProvider.revertChanges().catch((error: unknown) => error)
			expect(outcome).toBeInstanceOf(CommittedWriteBufferConflictError)
			expect(mockWorkspaceEdit.replace, "no whole-buffer restore over the published bytes").not.toHaveBeenCalled()
			expect(applyEdit).not.toHaveBeenCalled()
			expect(saveDoc, "no unguarded document.save() over the published bytes").not.toHaveBeenCalled()
			expect(diffViewProvider.isEditing).toBe(false)
		})

		describe("refusal rollback preserves edits saved during the approval prompt", () => {
			// Finding 4746890728: the refusal branches of a move (and the user-rejection path)
			// all roll the source back through revertChanges(). A whole-buffer restore to
			// originalContent silently discards edits the user typed and saved while the
			// approval prompt was still open. These rows pin the narrowed rollback: the
			// behavior is defined where the rollback lives, at the lowest layer that can
			// show the lost edits - the tool-level rows only ever see a mocked provider.

			const revertUndoSetup = (current: string, rollbackFixture?: { original: string; previewed: string }) => {
				// Position double: offset to line/character over the captured buffer text;
				// cast because the structural double omits the compare methods the real class has.
				const positionAt = vi.fn((offset: number): vscode.Position => {
					const before = current.slice(0, offset).split("\n")
					return { line: before.length - 1, character: before[before.length - 1].length } as vscode.Position
				})
				const saveDoc = vi.fn().mockResolvedValue(undefined)
				const document = makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue(current),
					positionAt,
					isDirty: false,
					save: saveDoc,
				})
				vi.mocked(vscode.workspace.applyEdit).mockResolvedValue(true)
				diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
				diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
				diffViewProvider["relPath"] = "mock-target-file.ts"
				diffViewProvider["editType"] = "modify"
				diffViewProvider["originalContent"] = rollbackFixture
					? rollbackFixture.original
					: "alpha\noriginal\nomega\n"
				diffViewProvider["previewAppliedContent"] = rollbackFixture
					? rollbackFixture.previewed
					: "alpha\npreviewed\nomega\n"
				diffViewProvider.isEditing = true
				diffViewProvider["activeDiffEditor"] = makeTextEditor({ document })
				return { document, saveDoc }
			}

			it("records the exact text the final preview write put in the buffer, and nothing before it", async () => {
				diffViewProvider.originalContent = "alpha\noriginal\nomega\n"

				await diffViewProvider.update("alpha\npreviewed\nomega\n", false)
				// A mid-stream write is no preview to undo piecemeal: the whole-buffer
				// rollback stays defined for a cancellation that lands before the last write.
				expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()

				await diffViewProvider.update("alpha\npreviewed\nomega\n", true)
				expect(diffViewProvider["previewAppliedContent"]).toBe("alpha\npreviewed\nomega\n")
			})

			it("records the preview with the line endings the file on disk carries", async () => {
				diffViewProvider.originalContent = "head\r\nold\r\ntail\r\n"

				await diffViewProvider.update("head\nnew\ntail\n", true)

				// VS Code rewrites LF replacement text into the CRLF lines of a CRLF
				// document, so the bytes the preview really wrote are the CRLF ones. The
				// record is compared against the buffer text later: an LF copy of it is
				// never equal to the buffer, and an untouched save would take the region
				// rollback with needles the buffer cannot answer - discarding behavior the
				// whole-buffer path has always provided.
				expect(diffViewProvider["previewAppliedContent"]).toBe("head\r\nnew\r\ntail\r\n")
			})

			it("restores only the previewed line when the user saved a new line during the approval prompt", async () => {
				const { document, saveDoc } = revertUndoSetup("alpha\npreviewed\nuser saved\nomega\n")

				await diffViewProvider.revertChanges()

				// One replace: the previewed line back to the original line, as a whole-line
				// range. The line the user typed and saved is outside the range and stays.
				expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
				const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
					vscode.Uri,
					{ start: { line: number; character: number }; end: { line: number; character: number } },
					string,
				]
				expect(uri).toBe(document.uri)
				expect(text).toBe("original\n")
				// The mocked Range double folds a two-argument construction into start as
				// { line: from, character: to } and leaves end empty: assert the folded pair.
				expect(range.start.line).toEqual({ line: 1, character: 0 })
				expect(range.start.character).toEqual({ line: 2, character: 0 })
				expect(range.end).toEqual({ line: undefined, character: undefined })
				expect(saveDoc).toHaveBeenCalledTimes(1)
				// The session teardown clears the recorded preview with the rest of the state.
				expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
			})

			it("adds the original line back at the region start when the user rewrote the previewed line", async () => {
				const { saveDoc } = revertUndoSetup("alpha\nmy own line\nomega\n")

				await diffViewProvider.revertChanges()

				// The previewed text is gone from the buffer, so the undo cannot swap it out
				// without erasing the user's rewrite: the original line is re-inserted at the
				// region start as a zero-width range, and nothing that is in the buffer now
				// gets removed - a refused edit may discard the edit, never an unrelated save.
				expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
				const [, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
					vscode.Uri,
					{
						start: {
							line: { line: number; character: number }
							character: { line: number; character: number }
						}
					},
					string,
				]
				expect(text).toBe("original\n")
				expect(range.start.line).toEqual({ line: 1, character: 0 })
				expect(range.start.character).toEqual({ line: 1, character: 0 })
				expect(saveDoc).toHaveBeenCalledTimes(1)
			})

			it("undoes a previewed line in a CRLF file when the record kept LF text", async () => {
				// The buffer was saved with CRLF; the record holds the LF text the stream
				// was built with (the endings a missing record-side fix would have left).
				// Matching happens in the buffer's endings, so the previewed line is still
				// found where it sits, replaced whole, and the user's line outside the
				// region survives with its CRLF intact.
				const { document, saveDoc } = revertUndoSetup("head\r\nnew\r\ntail\r\nuser\r\n", {
					original: "head\r\nold\r\ntail\r\n",
					previewed: "head\nnew\ntail\n",
				})

				await diffViewProvider.revertChanges()

				expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
				const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
					vscode.Uri,
					{ start: { line: number; character: number }; end: { line: number; character: number } },
					string,
				]
				expect(uri).toBe(document.uri)
				// The replacement carries the buffer's line ending, not the record's.
				expect(text).toBe("old\r\n")
				expect(range.start.line).toEqual({ line: 1, character: 0 })
				expect(range.start.character).toEqual({ line: 2, character: 0 })
				expect(saveDoc).toHaveBeenCalledTimes(1)
			})

			it("keeps the historical whole-buffer rollback while the buffer still equals the recorded preview", async () => {
				const { saveDoc } = revertUndoSetup("alpha\npreviewed\nomega\n")

				await diffViewProvider.revertChanges()

				// Nobody touched the buffer after the preview landed: one full-range replace,
				// byte-for-byte the rollback this method performed before the narrowing - the
				// pair of the region-precise row above, so the two shapes cannot swap silently.
				expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
				const [, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
					vscode.Uri,
					{
						start: {
							line: { line: number; character: number }
							character: { line: number; character: number }
						}
					},
					string,
				]
				expect(text).toBe("alpha\noriginal\nomega\n")
				expect(range.start.line).toEqual({ line: 0, character: 0 })
				expect(range.start.character).toEqual({ line: 3, character: 0 })
				expect(saveDoc).toHaveBeenCalledTimes(1)
				expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
			})
			it("rewrites the line the preview landed on when the same text sits untouched further down", async () => {
				// The reviewer fixture: the preview changed line 2, the user then replaced that line
				// with their own and saved, and line 4 carries the very text the preview wrote without
				// ever having been previewed. The bare search for the previewed text used to answer
				// with line 4 and put the original text there, discarding a line no preview reached.
				// The undo lands where the surviving neighbours say the preview landed - line 2, as a
				// zero-width insertion - and line 4 keeps its bytes. The fixture is written with LF
				// because the matcher aligns needles to the buffer endings first; what the row is about
				// is which line gets rewritten.
				// The warn spy is restored in finally so a failed assertion here cannot leak it.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("head\nmine\ntail\nnew\n", {
					original: "head\nold\ntail\nnew\n",
					previewed: "head\nnew\ntail\nnew\n",
				})

				try {
					await diffViewProvider.revertChanges()

					expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
					const [, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
						vscode.Uri,
						{
							start: {
								line: { line: number; character: number }
								character: { line: number; character: number }
							}
						},
						string,
					]
					// Line 2 - the place the preview wrote - and not line 4, the copy the file already
					// had before this edit existed.
					expect(text).toBe("old\n")
					expect(range.start.line).toEqual({ line: 1, character: 0 })
					expect(range.start.character).toEqual({ line: 1, character: 0 })
					// Located, so nothing was skipped and nothing was reported.
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain(
						"rollback conflict",
					)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("leaves the buffer alone and reports an absent anchor when no line frames the region", async () => {
				// The whole preview is one changed run and the user replaced both of its lines with one
				// line of their own: nothing the preview wrote survives, no unchanged line sits beside
				// the region, and the region has no width left in the buffer. There is no neighbour to
				// anchor the original text to at all. The blind answer used to drop it at the next line
				// edge anyway; here the rollback keeps the saved bytes exactly as they are and reports
				// the state it ended in. The warn spy is restored in finally so a failed assertion
				// cannot leak it into the rows that follow.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine\n", {
					original: "b\nc\n",
					previewed: "B\nC\n",
				})

				try {
					await diffViewProvider.revertChanges()

					// No replace at all: the buffer keeps the bytes the user saved, and no copy of the
					// original block is put anywhere.
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (absent) - the original text "b\\nc\\n"',
							),
						),
					).toBe(true)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("refuses both candidate places and reports an ambiguous anchor when a line names the region twice", async () => {
				// The neighbour a rollback would anchor on - line 1 - survives twice in this buffer,
				// once before the rewritten preview line and once after it. One copy names a place;
				// two name a choice the buffer cannot make, so the region is left alone and the conflict
				// is reported with the reason instead of the old next-line-edge guess.
				// The warn spy is restored in finally so a failed assertion here cannot leak it.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("dup\nmine\ndup\nomega\n", {
					original: "dup\nold\ndup\nomega\n",
					previewed: "dup\nnew\ndup\nomega\n",
				})

				try {
					await diffViewProvider.revertChanges()

					// No replace at all: the buffer keeps the bytes the user saved.
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (ambiguous) - the original text "old\\n"',
							),
						),
					).toBe(true)
					// Preserving the buffer is still a save of what the user saved; the teardown is
					// unchanged.
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("accepts a previewed EOF line located by the newline the user typed", async () => {
				// The reviewer fixture: the file ended without a trailing newline, the preview rewrote that
				// last line, and the user then typed a line of their own and saved. The recorded run ends
				// the recorded text, so it carries no separator of its own, and the separator the buffer
				// shows after the previewed line is the one the user typed. The region still ends at a
				// line edge - the edge that separator begins on - and the rollback leaves the user newline
				// in front of the user line. matchLineEndings normalizes the record to the buffer endings
				// first, so what this row is about is which line is swapped and which separator survives.
				// The warn spy is restored in finally so a failed assertion here cannot leak it.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { document, saveDoc } = revertUndoSetup("head\nnew\nuser\n", {
					original: "head\nold",
					previewed: "head\nnew",
				})

				try {
					await diffViewProvider.revertChanges()

					expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
					const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
						vscode.Uri,
						{ start: { line: number; character: number }; end: { line: number; character: number } },
						string,
					]
					expect(uri).toBe(document.uri)
					// The previewed line goes back to the original text, and the replacement brings no newline
					// with it: the newline that keeps the buffer whole is the one the user typed at offset 8.
					expect(text).toBe("old")
					// The mocked Range double folds a two-argument construction into start as
					// { line: from, character: to }: the pair is offset 5 - just after head - to offset 8, that is
					// line 1 column 0 to line 1 column 3 - inside the previewed line and in front of the newline
					// the user typed.
					expect(range.start.line).toEqual({ line: 1, character: 0 })
					expect(range.start.character).toEqual({ line: 1, character: 3 })
					expect(range.end).toEqual({ line: undefined, character: undefined })
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain(
						"rollback conflict",
					)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("keeps the user appended copy of the previewed line out of the rollback", async () => {
				// The same EOF shape, and the line the user typed happens to carry the very text the preview
				// wrote. The scan takes the first match on line edges - the line the preview landed on -
				// and the copy inside the appended text is left alone byte for byte: a match inside the
				// text the user added is not the place the preview mapped to, and one replace is the whole
				// rollback. The warn spy is restored in finally so a failed assertion here cannot leak it.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("head\nnew\nnew\n", {
					original: "head\nold",
					previewed: "head\nnew",
				})

				try {
					await diffViewProvider.revertChanges()

					expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
					const [, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
						vscode.Uri,
						{ start: { line: number; character: number }; end: { line: number; character: number } },
						string,
					]
					expect(text).toBe("old")
					// Folded offsets 5 to 8 - the previewed line the preview wrote - and not 9 to 12, the copy
					// the user appended after it: line 1 column 0 to line 1 column 3.
					expect(range.start.line).toEqual({ line: 1, character: 0 })
					expect(range.start.character).toEqual({ line: 1, character: 3 })
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain(
						"rollback conflict",
					)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			// Rows 4748718844 and 4748718834: two ways the scan used to name a place the buffer
			// does not actually name. The fixtures are the reviewer fixtures; what each row pins is
			// which copy gets swapped, which ones keep their bytes, and which state the rollback
			// reports when it declines to choose. The two control rows beside them say what the fixes
			// may not do: keep placing a match the far side cannot contradict, and keep placing the
			// only framed copy over a weaker one-sided hit elsewhere in the buffer.

			it("leaves the buffer alone when the two one-sided anchors name different copies", async () => {
				// The reviewer fixture: the preview changed the middle line of head/old/tail, and the user
				// saved a buffer carrying the previewed text twice - once beside the line the right
				// neighbour still frames, once beside the line the left neighbour frames. The full
				// neighbourhood is gone, so each one-sided search answers for a different copy, and the
				// right-side search runs first: the rollback used to swap the first copy while the left
				// neighbour named the second. Which copy the preview wrote is not a fact this buffer
				// holds, so nothing is replaced and the report names the two facts that disagreed.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("new\ntail\nhead\nnew\ny\n", {
					original: "head\nold\ntail\n",
					previewed: "head\nnew\ntail\n",
				})

				// The no-throw rule of this method: a refusal to choose is a report plus an
				// untouched buffer, never a rejection the caller has to survive.
				const outcome = await diffViewProvider.revertChanges().then(
					() => ({ status: "fulfilled" as const }),
					(reason: unknown) => ({ status: "rejected" as const, reason }),
				)

				try {
					expect(outcome.status).toBe("fulfilled")
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (conflicting) - the original text "old\\n"',
							),
						),
					).toBe(true)
					// Keeping the buffer is still the ordinary teardown: one save of the bytes the user
					// saved, the session closed in the same turn, the recorded preview cleared with it.
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
					expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("places the rollback where only one side of the region survived", async () => {
				// The pair of the row above, without which that fix could quietly become never place
				// anything: the line before the region is gone from the buffer, the line after it
				// survives and frames exactly one copy, and no other copy sits beside the left
				// neighbour. The rollback still swaps that copy, and the user line above it keeps
				// its bytes.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { document, saveDoc } = revertUndoSetup("mine\nnew\ntail\n", {
					original: "head\nold\ntail\n",
					previewed: "head\nnew\ntail\n",
				})

				try {
					await diffViewProvider.revertChanges()

					expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
					const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
						vscode.Uri,
						{ start: { line: number; character: number }; end: { line: number; character: number } },
						string,
					]
					expect(uri).toBe(document.uri)
					expect(text).toBe("old\n")
					// Folded offsets 5 to 9 - the whole previewed line, line 1 column 0 to line 2 column
					// 0 - and the user line at offset 0 stays outside the range.
					expect(range.start.line).toEqual({ line: 1, character: 0 })
					expect(range.start.character).toEqual({ line: 2, character: 0 })
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain(
						"rollback conflict",
					)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("refuses both copies and reports the framed text as doubled", async () => {
				// The reviewer fixture: the user saved the whole previewed neighbourhood twice. Both
				// copies pass the strongest context check - each sits between the same two neighbour
				// lines - so the strongest check cannot pick one, and the scan used to swap the first
				// without ever looking at the second. Neither copy is the answer, so both keep their
				// bytes and the report says that surviving lines frame the region twice.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("head\nnew\ntail\nhead\nnew\ntail\n", {
					original: "head\nold\ntail\n",
					previewed: "head\nnew\ntail\n",
				})

				const outcome = await diffViewProvider.revertChanges().then(
					() => ({ status: "fulfilled" as const }),
					(reason: unknown) => ({ status: "rejected" as const, reason }),
				)

				try {
					expect(outcome.status).toBe("fulfilled")
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (ambiguous) - the original text "old\\n"',
							),
						),
					).toBe(true)
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
					expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("swaps the only framed copy when the added text also sits unframed further down", async () => {
				// The pair of the doubled-framed row above: a second copy of the previewed text is not
				// a second framed copy. Here the neighbourhood appears once and a bare line carrying
				// the same text sits after it, where the preview never reached it. The framed match is
				// unique, so the rollback still swaps it - a second-copy test that counted any copy of
				// the previewed line would refuse here and lose a rollback the buffer does name.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { document, saveDoc } = revertUndoSetup("head\nnew\ntail\nnew\n", {
					original: "head\nold\ntail\n",
					previewed: "head\nnew\ntail\n",
				})

				try {
					await diffViewProvider.revertChanges()

					expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
					const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
						vscode.Uri,
						{ start: { line: number; character: number }; end: { line: number; character: number } },
						string,
					]
					expect(uri).toBe(document.uri)
					expect(text).toBe("old\n")
					// Folded offsets 5 to 9: the framed copy at line 1, not the stray copy at line 3.
					expect(range.start.line).toEqual({ line: 1, character: 0 })
					expect(range.start.character).toEqual({ line: 2, character: 0 })
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain(
						"rollback conflict",
					)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("keeps the fully framed match when only its right anchor appears earlier too", async () => {
				// The framed neighbourhood occurs once - at the second copy of the previewed text. Its right
				// half, the previewed line beside the line after it, also appears at the head of the buffer,
				// where no left neighbour survives. Weaker evidence must not veto a match that both
				// neighbours already frame: the far-side agreement belongs to one-sided accepts only, and
				// a framed needle already contains both sides.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { document, saveDoc } = revertUndoSetup("new\ntail\nhead\nnew\ntail\n", {
					original: "head\nold\ntail\n",
					previewed: "head\nnew\ntail\n",
				})

				try {
					await diffViewProvider.revertChanges()

					expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
					const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
						vscode.Uri,
						{ start: { line: number; character: number }; end: { line: number; character: number } },
						string,
					]
					expect(uri).toBe(document.uri)
					expect(text).toBe("old\n")
					// Folded offsets 14 to 18 - the framed copy, line 3 column 0 to line 4 column 0 - and not
					// 0 to 4, the head copy that only the right neighbour frames.
					expect(range.start.line).toEqual({ line: 3, character: 0 })
					expect(range.start.character).toEqual({ line: 4, character: 0 })
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain(
						"rollback conflict",
					)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("accepts a previewed EOF line whose next line is separated by CRLF", async () => {
				// The record says the previewed line carried no separator of its own, and this buffer is
				// CRLF, so the separator after the previewed line is the one the file uses. The region ends
				// where that pair begins, without consuming either byte: the original text goes between the
				// previewed bytes and the pair, the pair survives after it, and the user line is untouched.
				const { document, saveDoc } = revertUndoSetup("head\r\nnew\r\nuser\r\n", {
					original: "head\r\nold",
					previewed: "head\r\nnew",
				})

				await diffViewProvider.revertChanges()

				expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
				const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
					vscode.Uri,
					{ start: { line: number; character: number }; end: { line: number; character: number } },
					string,
				]
				expect(uri).toBe(document.uri)
				expect(text).toBe("old")
				// Folded offsets 6 to 9: the previewed bytes themselves, not a zero-width insertion in front
				// of them - a zero-width insertion is what glues the original text onto the previewed one.
				expect(range.start.line).toEqual({ line: 1, character: 0 })
				expect(range.start.character).toEqual({ line: 1, character: 3 })
				expect(saveDoc).toHaveBeenCalledTimes(1)
			})

			it("keeps a lone carriage return out of the line edges that locate a rollback", async () => {
				// A carriage return that begins no pair sits inside a line, so a match that ends on it is
				// not on a line edge and is skipped. The region then goes to the one place the surviving
				// left neighbour names - just after that neighbour line - and the text the user put after
				// the stray carriage return is left alone.
				const { document, saveDoc } = revertUndoSetup("head\r\nnew\ruser\r\n", {
					original: "head\r\nold",
					previewed: "head\r\nnew",
				})

				await diffViewProvider.revertChanges()

				expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
				const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
					vscode.Uri,
					{ start: { line: number; character: number }; end: { line: number; character: number } },
					string,
				]
				expect(uri).toBe(document.uri)
				expect(text).toBe("old")
				// Folded offsets 6 to 6: the boundary the left neighbour names, not 6 to 9, which would eat
				// the previewed bytes to keep a carriage return that begins no pair.
				expect(range.start.line).toEqual({ line: 1, character: 0 })
				expect(range.start.character).toEqual({ line: 1, character: 0 })
				expect(saveDoc).toHaveBeenCalledTimes(1)
			})

			it("refuses to put back a deletion whose preview left neither text nor anchor", async () => {
				// The model deleted the whole file and the user typed a line of their own and saved it.
				// Nothing the preview wrote survives as text and no neighbour line exists at all, so the
				// only needle this region has is the empty one - and every offset answers it, the very
				// last line edge included. Accepting that match writes the original text at the end of
				// the buffer on a place a search ran out to, not one the buffer names: the saved line
				// stays and the log says which region the rollback refused to place.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine\n", { original: "old", previewed: "" })

				// The no-throw rule of this method: a refusal is a report plus an untouched buffer,
				// never a rejection the caller has to survive.
				const outcome = await diffViewProvider.revertChanges().then(
					() => ({ status: "fulfilled" as const }),
					(reason: unknown) => ({ status: "rejected" as const, reason }),
				)

				try {
					expect(outcome.status).toBe("fulfilled")
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (absent) - the original text "old" (no surviving line frames it)',
							),
						),
					).toBe(true)
					// Keeping the buffer is still the ordinary teardown: one save of the bytes the user
					// saved, the session closed in the same turn, the recorded preview cleared with it.
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
					expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("restores the whole buffer when it still equals the empty preview", async () => {
				// The pair of the row above: nobody typed anything after the preview emptied the file, so
				// the historical full rollback still applies. The refusal above is specific to a buffer the
				// user changed under the preview, not a blanket answer for an empty preview.
				const { document, saveDoc } = revertUndoSetup("", { original: "old", previewed: "" })

				await diffViewProvider.revertChanges()

				expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
				// Cast because the structural WorkspaceEdit double omits the real class's types.
				const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
					vscode.Uri,
					{ start: { line: number; character: number }; end: { line: number; character: number } },
					string,
				]
				expect(uri).toBe(document.uri)
				expect(text).toBe("old")
				// The whole buffer is the range and the buffer is empty: both ends fold to line 0.
				expect(range.start.line).toEqual({ line: 0, character: 0 })
				expect(range.start.character).toEqual({ line: 0, character: 0 })
				expect(saveDoc).toHaveBeenCalledTimes(1)
			})

			it("refuses a match whose one anchor is empty rather than anchoring nothing", async () => {
				// The model replaced the first line of the file and there is no line before it: the left
				// anchor is empty by construction. A search built from that anchor is the previewed text
				// on its own, and the buffer answers it wherever the user left it - here the end of the
				// buffer, where the tail neighbour the preview kept is gone. Matching on an empty anchor
				// puts the original text somewhere the preview never mapped, so the rollback refuses,
				// reports the state and the saved bytes stand.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine\nnew\n", {
					original: "old\ntail\n",
					previewed: "new\ntail\n",
				})

				const outcome = await diffViewProvider.revertChanges().then(
					() => ({ status: "fulfilled" as const }),
					(reason: unknown) => ({ status: "rejected" as const, reason }),
				)

				try {
					expect(outcome.status).toBe("fulfilled")
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (absent) - the original text "old\\n" (no surviving line frames it)',
							),
						),
					).toBe(true)
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
					expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("still places the match the surviving anchor does frame", async () => {
				// The pair of the row above, same record and same empty left anchor: the tail neighbour is
				// still there, the previewed line sits on it, and nothing else competes. An empty anchor
				// costs the search that leans on it; it does not blind the rollback to the copy the other
				// neighbour really frames.
				const { document, saveDoc } = revertUndoSetup("mine\nnew\ntail\n", {
					original: "old\ntail\n",
					previewed: "new\ntail\n",
				})

				await diffViewProvider.revertChanges()

				expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
				// Cast because the structural WorkspaceEdit double omits the real class's types.
				const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
					vscode.Uri,
					{ start: { line: number; character: number }; end: { line: number; character: number } },
					string,
				]
				expect(uri).toBe(document.uri)
				expect(text).toBe("old\n")
				// The zero-width? no: a replacement of offsets 5..9 - line 1 column 0 to line 2 column 0 -
				// the copy the tail line frames.
				expect(range.start.line).toEqual({ line: 1, character: 0 })
				expect(range.start.character).toEqual({ line: 2, character: 0 })
				expect(saveDoc).toHaveBeenCalledTimes(1)
			})

			it("refuses a rollback the one side that frames it names twice", async () => {
				// The previewed text is still in the buffer and it still sits on the neighbour line the
				// preview kept after it - twice, because the user saved the same line twice. The line
				// before the region is gone, so nothing on the other side competes, and the scan took the
				// copy it reached first: the rollback swapped that copy for the original text, saved the
				// file and said nothing, while which copy the preview wrote is not a fact this buffer
				// holds. A side that frames the region twice is the same refusal the framed text gets when
				// it appears twice.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine\nnew\ntail\nnew\ntail\n", {
					original: "head\nold\ntail\n",
					previewed: "head\nnew\ntail\n",
				})

				// The no-throw rule of this method: a refusal is a report plus an untouched buffer,
				// never a rejection the caller has to survive.
				const outcome = await diffViewProvider.revertChanges().then(
					() => ({ status: "fulfilled" as const }),
					(reason: unknown) => ({ status: "rejected" as const, reason }),
				)

				try {
					expect(outcome.status).toBe("fulfilled")
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (ambiguous) - the original text "old\\n" (surviving lines frame it twice)',
							),
						),
					).toBe(true)
					// Keeping the buffer is still the ordinary teardown: one save of the bytes the user
					// saved, the session closed in the same turn, the recorded preview cleared with it.
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
					expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("places the rollback on the only copy the framed side can name", async () => {
				// The pair of the row above, without which that refusal could quietly become never place
				// anything: here the earlier occurrence of the previewed text starts inside a longer line,
				// so it is not a copy on a line edge at all, and the second one sits on the edge the tail
				// neighbour frames. One eligible copy is one answer, and the rollback takes it - a
				// second-copy check that counted textual occurrences instead of eligible ones would refuse
				// here and lose a rollback the buffer does name.
				const { document, saveDoc } = revertUndoSetup("mine\nxnew\ntail\nnew\ntail\n", {
					original: "head\nold\ntail\n",
					previewed: "head\nnew\ntail\n",
				})

				await diffViewProvider.revertChanges()

				expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
				// Cast because the structural WorkspaceEdit double omits the real class's types.
				const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
					vscode.Uri,
					{ start: { line: number; character: number }; end: { line: number; character: number } },
					string,
				]
				expect(uri).toBe(document.uri)
				expect(text).toBe("old\n")
				// A replacement of offsets 15 to 19 - line 3 column 0 to line 4 column 0 - the copy on the
				// edge, not the occurrence inside the longer line.
				expect(range.start.line).toEqual({ line: 3, character: 0 })
				expect(range.start.character).toEqual({ line: 4, character: 0 })
				expect(saveDoc).toHaveBeenCalledTimes(1)
			})

			it("refuses the mirror image: the side before the region names it twice", async () => {
				// The finding is symmetric and this half of it needs its own fixture: here the line
				// after the region is gone and the line before it survives, twice, each copy on a line
				// edge. Nothing in this buffer says which copy the preview wrote, so the rollback puts
				// back no text anywhere and reports the doubled copy - the same refusal the side after
				// the region gets in the row above.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine\nhead\nnew\nhead\nnew\n", {
					original: "head\nold\n",
					previewed: "head\nnew\n",
				})

				// The no-throw rule of this method: a refusal is a report plus an untouched buffer,
				// never a rejection the caller has to survive.
				const outcome = await diffViewProvider.revertChanges().then(
					() => ({ status: "fulfilled" as const }),
					(reason: unknown) => ({ status: "rejected" as const, reason }),
				)

				try {
					expect(outcome.status).toBe("fulfilled")
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (ambiguous) - the original text "old\\n" (surviving lines frame it twice)',
							),
						),
					).toBe(true)
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
					expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("counts only copies on line edges, not every copy of the text", async () => {
				// The control the refusal above needs so it cannot quietly become never place anything:
				// the accepted copy sits on the edge the tail neighbour frames, and a second copy of the
				// same text appears later - starting inside a longer line, so it is not a place the
				// rollback could use at all. A second-copy check that counted occurrences of the text
				// instead of eligible copies would refuse here and lose a rollback the buffer does name.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				try {
					const { document, saveDoc } = revertUndoSetup("mine\nnew\ntail\nqnew\ntail\n", {
						original: "head\nold\ntail\n",
						previewed: "head\nnew\ntail\n",
					})

					await diffViewProvider.revertChanges()

					expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
					// Cast because the structural WorkspaceEdit double omits the real class's types.
					const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
						vscode.Uri,
						{ start: { line: number; character: number }; end: { line: number; character: number } },
						string,
					]
					expect(uri).toBe(document.uri)
					expect(text).toBe("old\n")
					// A replacement of offsets 5 to 9 - line 1 column 0 to line 2 column 0 - the copy on
					// the edge. The later textual copy starts inside a longer line, so it never competes.
					expect(range.start.line).toEqual({ line: 1, character: 0 })
					expect(range.start.character).toEqual({ line: 2, character: 0 })
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain(
						"rollback conflict",
					)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			// 4750384738 as measured rather than assumed. The runner restores spies between tests on its own -
			// with the finally above deleted the row that follows still saw a clean console.warn - so a
			// row that only looked at the next test would prove nothing about the failure path. This row
			// keeps the whole measurement inside itself: an assertion that fails is caught, and the three
			// facts are read from the spy while the failure is in flight and after the block closed.
			it("puts the warning spy back when an assertion inside the guarded block fails", () => {
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				let reachedFailurePath = false
				let spyWasLiveInCatch = false
				let warningChannelRestored = false
				try {
					// The failure this row is about: a mocked spy is not undefined.
					expect(warnSpy).toBeUndefined()
				} catch {
					reachedFailurePath = true
					spyWasLiveInCatch = vi.isMockFunction(warnSpy)
				} finally {
					warnSpy.mockRestore()
					warningChannelRestored = !vi.isMockFunction(console.warn)
				}
				// The caught assertion is the point of the row, so the row stays green while still saying
				// that the failure ran while the spy was installed and that the block put the channel back.
				expect(reachedFailurePath).toBe(true)
				expect(spyWasLiveInCatch).toBe(true)
				expect(warningChannelRestored).toBe(true)
			})

			it("reports the doubled copy instead of relocating the rollback to the surviving line", async () => {
				// The line before the region survives here and it survives exactly once, so there is a
				// point the rollback could have slipped into: just after that surviving line. It does
				// not take it. The refusal it reached first - the side after the region frames the
				// previewed text twice - is the honest state of this buffer, and the rollback keeps
				// the bytes the user saved rather than moving the region next door.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("head\nmine\nnew\ntail\nnew\ntail\n", {
					original: "head\nold\ntail\n",
					previewed: "head\nnew\ntail\n",
				})

				// The no-throw rule of this method: a refusal is a report plus an untouched buffer,
				// never a rejection the caller has to survive.
				const outcome = await diffViewProvider.revertChanges().then(
					() => ({ status: "fulfilled" as const }),
					(reason: unknown) => ({ status: "rejected" as const, reason }),
				)

				try {
					expect(outcome.status).toBe("fulfilled")
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (ambiguous) - the original text "old\\n" (surviving lines frame it twice)',
							),
						),
					).toBe(true)
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
					expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
				} finally {
					warnSpy.mockRestore()
				}
			})

			// Guard rail for the scan itself. A named mutant (searchFrom = found, with no advance)
			// spun forever on a hit it had just rejected; the committed scan moves one offset past
			// every hit it declines, so it looks at each position at most once and answers inside a
			// bound this row can state. The bound is asserted here rather than left to a test
			// timeout: the spin is synchronous, it blocks the event loop, and no timer can fire
			// against it - the 2000 ms below is belt-and-braces, the budget is the mechanism.
			it("looks at each position at most once when searching for a second copy", () => {
				const buffer = "mine\nxnewy\n"
				const needle = "new"
				let inspections = 0
				const inspectionBudget = buffer.length
				// A precise double for the buffer. The scan reads it through indexOf, and the line-edge
				// test the scan calls reads it through charAt and length; those three are the only reads
				// the two helpers perform, so the double carries exactly those and delegates each one to
				// the buffer. The double assertion is needed because the scan's parameter is declared as
				// a primitive string - a structural object cannot be passed to it without one - and the
				// double answers every read the way the buffer answers it.
				const counted = {
					indexOf: (search: string, from?: number) => {
						inspections++
						if (inspections > inspectionBudget) {
							throw new Error(`secondEligibleCopy re-read the same position ${inspections} times`)
						}
						return buffer.indexOf(search, from)
					},
					charAt: (at: number) => buffer.charAt(at),
					get length(): number {
						return buffer.length
					},
				} as unknown as string
				const answer = diffViewProvider["secondEligibleCopy"](counted, needle, 0, needle.length, 0)
				// The only copy of the previewed text starts after an x and ends before a y, so it is
				// not a place the preview could have landed, and there is no second copy to report.
				expect(answer).toBe(false)
				// Two looks: the rejected copy, then the answer that nothing follows it.
				expect(inspections).toBe(2)
			}, 2000)

			it("keeps the block the user added when a refused region stands before a later one", async () => {
				// The reviewer fixture for 4750384746, byte for byte: the preview rewrote two
				// separate regions and the user's save moved the buffer, so the preview's first
				// region now has two right-side copies - a refusal, and no edit for it. The only
				// copy of the previewed text the second region has is the one inside the block the
				// user added at the top. A refusal that leaves the search boundary where it was
				// lets the later region land in that block, and the rollback writes old2 over the
				// new2 the user typed there. A refusal has to push the boundary past every place
				// the refused region could have landed, so this buffer keeps its bytes and both
				// regions report their refusal.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("shared\nnew2\nlast\nnew1\nshared\nnew1\nshared\nmine\n", {
					original: "first\nold1\nshared\nold2\nlast\n",
					previewed: "first\nnew1\nshared\nnew2\nlast\n",
				})

				// The no-throw rule of this method: a refusal is a report plus an untouched buffer,
				// never a rejection the caller has to survive.
				const outcome = await diffViewProvider.revertChanges().then(
					() => ({ status: "fulfilled" as const }),
					(reason: unknown) => ({ status: "rejected" as const, reason }),
				)

				try {
					expect(outcome.status).toBe("fulfilled")
					// Nothing is written anywhere: the block the user added keeps its own new2, and the
					// refused region spends none of the user's bytes on a place it cannot name.
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (ambiguous) - the original text "old1\\n" (surviving lines frame it twice)',
							),
						),
					).toBe(true)
					// The later region is refused rather than relocated: once the search starts after
					// both of the refused region's copies, this buffer holds no copy of its previewed
					// text anywhere at or after the boundary.
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (ambiguous) - the original text "old2\\n" (surviving lines frame it twice)',
							),
						),
					).toBe(true)
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("rolls back a uniquely framed region that sits after both candidates of the refused one", async () => {
				// The other half, without which the refusal above could quietly become "never place
				// anything": the same preview and the same user block, plus the second region framed
				// by both of its neighbours once more - after both copies the first region was
				// refused for. The boundary stops between those candidates and that framed copy, so
				// the copy is unique from where the search runs and the rollback takes it. With the
				// boundary left at zero - the state 4750384746 is about - the copy inside the user
				// block competes with it, the region is refused for being framed twice, and the
				// rollback the buffer does name is lost.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				try {
					// The awaited call sits inside the try so the finally below restores the spy even
					// when the rollback itself rejects.
					const { document, saveDoc } = revertUndoSetup(
						"shared\nnew2\nlast\nnew1\nshared\nnew1\nshared\nmine\nshared\nnew2\nlast\n",
						{
							original: "first\nold1\nshared\nold2\nlast\n",
							previewed: "first\nnew1\nshared\nnew2\nlast\n",
						},
					)

					await diffViewProvider.revertChanges()
					expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
					// Cast because the structural WorkspaceEdit double omits the real class's types.
					const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
						vscode.Uri,
						{ start: { line: number; character: number }; end: { line: number; character: number } },
						string,
					]
					expect(uri).toBe(document.uri)
					expect(text).toBe("old2\n")
					// Offsets 53 to 58 - line 9 column 0 to line 10 column 0 - the framed copy that sits
					// after both candidates, not the copy at offsets 7 to 12 inside the block the user
					// added.
					expect(range.start.line).toEqual({ line: 9, character: 0 })
					expect(range.start.character).toEqual({ line: 10, character: 0 })
					// The refused region is still refused while the later one rolls back: this row is
					// not the refusal disappearing, it is the boundary moving past it.
					const warnings = warnSpy.mock.calls.map((call) => String(call[0])).join(" ")
					expect(warnings).toContain('the original text "old1\\n" (surviving lines frame it twice)')
					expect(warnings).not.toContain('the original text "old2\\n"')
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("restores the warning channel when the guarded rollback call rejects", async () => {
				// The reviewer's complaint written as a test of its own. revertChanges() and the
				// setup that feeds it ran outside the try that owns warnSpy.mockRestore(), so a
				// rejection there skips the restore: nothing in this file puts the channel back -
				// vitest.config.ts, vitest.misc.config.ts and vitest.setup.ts set no restoreMocks
				// or clearMocks, and this spec declares no afterEach that restores - so a leaked
				// spy mutes console.warn for every row that follows it. Here the guarded block is
				// the shape under review, and the rejection is written so that both shapes of it
				// still reach the assertions: inside the block the spy is meant to be live (the
				// restore is the finally's job), and after the block the channel has to be real
				// again, which is the guarantee the rows behind this one depend on.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				// Cast because revertChanges is private and the spy needs the object that holds it.
				const rollbackHolder = Object.getPrototypeOf(diffViewProvider) as { revertChanges: () => Promise<void> }
				const rollbackSpy = vi
					.spyOn(rollbackHolder, "revertChanges")
					.mockRejectedValue(new Error("rollback write rejected"))
				const facts = { reachedRejection: false, spyLiveInsideCatch: false }
				try {
					try {
						revertUndoSetup("shared\nnew2\nlast\nnew1\nshared\nnew1\nshared\nmine\nshared\nnew2\nlast\n", {
							original: "first\nold1\nshared\nold2\nlast\n",
							previewed: "first\nnew1\nshared\nnew2\nlast\n",
						})
						await diffViewProvider.revertChanges()
					} catch {
						facts.reachedRejection = true
						facts.spyLiveInsideCatch = vi.isMockFunction(console.warn)
					} finally {
						warnSpy.mockRestore()
						rollbackSpy.mockRestore()
					}
				} catch {
					// The shape the reviewer objects to lifts the awaited call out of the guarded
					// block, and the rejection then escapes here without the finally ever running.
				}
				expect(facts.reachedRejection).toBe(true)
				expect(facts.spyLiveInsideCatch).toBe(true)
				expect(vi.isMockFunction(console.warn)).toBe(false)
			})

			it("pushes the boundary past both framed copies of the region it refused", async () => {
				// The same coupling through the other refusal. Here the fully framed copy of the first
				// region - neighbour line, previewed line, neighbour line - sits in the buffer twice, so
				// the region is refused as framed twice, and the second region has its only copy between
				// those two copies. Pushing past the last eligible place means the boundary lands
				// after the second copy and the second region is refused as well; a refusal that
				// advanced nothing leaves the boundary at zero and the rollback writes oldB into
				// the middle of the block the user duplicated.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("head\nnewA\nmid\nnewB\ntail\nhead\nnewA\nmid\nx\n", {
					original: "head\noldA\nmid\noldB\ntail\n",
					previewed: "head\nnewA\nmid\nnewB\ntail\n",
				})

				try {
					expect(await diffViewProvider.revertChanges()).toBeUndefined()
					// The framed copy at offsets 14 to 19 sits between the two doubled copies, so it
					// is behind the boundary the refusal had to set and nothing is written.
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (ambiguous) - the original text "oldA\\n" (surviving lines frame it twice)',
							),
						),
					).toBe(true)
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (ambiguous) - the original text "oldB\\n" (surviving lines frame it twice)',
							),
						),
					).toBe(true)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("refuses a rollback whose only anchor survives inside another line", async () => {
				// The line the preview left in front of the region is gone, and the very same text is
				// still in the buffer - as the tail of a longer line. A neighbour that survives only
				// inside another line is not a line the rollback can anchor to: the point just after
				// that substring is in the middle of the user's line, and putting the original text
				// there rewrites a line no preview touched. The search already refused to place the
				// region; the report has to say the same thing the search found, that no surviving
				// line frames it, rather than naming a neighbour that is only a substring.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("ahead\nmine\nnew\n", {
					original: "head\nold\n",
					previewed: "head\nnew\n",
				})

				// The no-throw rule of this method: a refusal is a report plus an untouched buffer,
				// never a rejection the caller has to survive.
				const outcome = await diffViewProvider.revertChanges().then(
					() => ({ status: "fulfilled" as const }),
					(reason: unknown) => ({ status: "rejected" as const, reason }),
				)

				try {
					expect(outcome.status).toBe("fulfilled")
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (absent) - the original text "old\\n" (no surviving line frames it)',
							),
						),
					).toBe(true)
					// Keeping the buffer is still the ordinary teardown: one save of the bytes the user
					// saved, the session closed in the same turn, the recorded preview cleared with it.
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
					expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("places the rollback after a left neighbour that survives as its own line", async () => {
				// The pair of the row above, same record, and the neighbour line whole instead of
				// buried in a longer line: the point after it is a line edge, the rollback still
				// inserts the original text there, and nothing is reported.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { document, saveDoc } = revertUndoSetup("head\nmine\nnew\n", {
					original: "head\nold\n",
					previewed: "head\nnew\n",
				})

				// Restored in finally: this method reports its refusals on console.warn, and a spy
				// left installed mutes every later row that does not install its own.
				try {
					await diffViewProvider.revertChanges()

					expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
					// Cast because the structural WorkspaceEdit double omits the real class's types.
					const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
						vscode.Uri,
						{ start: { line: number; character: number }; end: { line: number; character: number } },
						string,
					]
					expect(uri).toBe(document.uri)
					expect(text).toBe("old\n")
					// A zero-width range at offset 5 - line 1 column 0 - just after the whole neighbour line.
					expect(range.start.line).toEqual({ line: 1, character: 0 })
					expect(range.start.character).toEqual({ line: 1, character: 0 })
					// Located, so nothing was skipped and nothing was reported.
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain(
						"rollback conflict",
					)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("places the rollback after a left neighbour wider than the search limit", async () => {
				// The reviewer fixture for the neighbour tail: the line the record names is 45
				// characters wide, so the 40-character tail the needles and the edge tests were
				// built from starts 5 characters inside it. The point after that tail is not a line
				// edge, so the region used to be refused with "no surviving line frames it"
				// although the whole neighbour line survived and the user only replaced the
				// previewed line. Same record and the same user edit as the row above, with a
				// neighbour wider than the limit.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const longNeighbour = "abcdefghijabcdefghijabcdefghijabcdefghijabcde\n"
				const { document, saveDoc } = revertUndoSetup(`${longNeighbour}mine\n`, {
					original: `${longNeighbour}old\n`,
					previewed: `${longNeighbour}new\n`,
				})
				// Restored in finally: this method reports its refusals on console.warn, and a spy
				// left installed mutes every later row that does not install its own.
				try {
					await diffViewProvider.revertChanges()
					expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
					// Cast because the structural WorkspaceEdit double omits the real class's types.
					const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
						vscode.Uri,
						{ start: { line: number; character: number }; end: { line: number; character: number } },
						string,
					]
					expect(uri).toBe(document.uri)
					expect(text).toBe("old\n")
					// A zero-width range at offset 46 - line 1 column 0 - the edge the whole
					// 45-character neighbour line ends on, which the truncated tail could not name.
					expect(range.start.line).toEqual({ line: 1, character: 0 })
					expect(range.start.character).toEqual({ line: 1, character: 0 })
					// Located, so nothing was skipped and nothing was reported.
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain(
						"rollback conflict",
					)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("reports a refusal as unframed when the only neighbour line is the prefix of a longer one", async () => {
				// The reviewer fixture for the second edge. The record names `tail` as the line
				// after the region, and it names it without a line ending because the file ended
				// there. The save holds `tailspin`: the text starts on a line edge, which is the
				// edge this method used to check, and then runs on inside a longer line, which
				// is the edge it did not look at. The neighbour the record named is gone, so the
				// refusal has to say no line frames the region rather than borrow a line the
				// user typed for a different word.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine\ntailspin\ntailspin\n", {
					original: "head\nold\ntail",
					previewed: "head\nnew\ntail",
				})
				// Restored in finally: this method reports its refusals on console.warn, and a spy
				// left installed mutes every later row that does not install its own.
				try {
					await diffViewProvider.revertChanges()
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).toContain(
						'previewUndoRegions: rollback conflict (absent) - the original text "old\\n" (no surviving line frames it)',
					)
					// The neighbour that does not exist cannot frame the region twice either.
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain("(ambiguous)")
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("still frames a refusal with a neighbour that ends on a line separator", async () => {
				// The accept half of the same rule, so the new edge test cannot be satisfied by
				// rejecting everything: `tail` here stops at a newline the user saved, which is
				// a whole neighbour line, so the refusal is framed and has to say so. It occurs
				// twice, so the region still gets no edit.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine\ntail\ntail", {
					original: "head\nold\ntail",
					previewed: "head\nnew\ntail",
				})
				// Restored in finally: this method reports its refusals on console.warn, and a spy
				// left installed mutes every later row that does not install its own.
				try {
					await diffViewProvider.revertChanges()
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).toContain(
						'previewUndoRegions: rollback conflict (ambiguous) - the original text "old\\n" (surviving lines frame it twice)',
					)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("frames the refusal with a neighbour line that ends on a carriage return pair", async () => {
				// The CRLF control beside the LF accept above, for the finding that the anchor-end test read
				// one byte where the scan next door read two. The record names `tail` as the line after the
				// region, and the save is that LF buffer with pairs between its lines, so both `tail` lines
				// survive whole. Every match stops at the carriage return that begins its pair, so the
				// single-byte test refused both of them and the rollback said that no line frames the region
				// - a verdict that costs the user the whole rollback over how the editor ended its lines.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine\r\ntail\r\ntail\r\n", {
					original: "head\r\nold\r\ntail",
					previewed: "head\r\nnew\r\ntail",
				})
				// Restored in finally: this method reports its refusals on console.warn, and a spy
				// left installed mutes every later row that does not install its own.
				try {
					await diffViewProvider.revertChanges()
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).toContain(
						'previewUndoRegions: rollback conflict (ambiguous) - the original text "old\\r\\n" (surviving lines frame it twice)',
					)
					// The verdict that has to stay wrong is the other one: on a buffer that holds the neighbour
					// line twice, saying no line frames the region is the answer that gives the rollback away.
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain("(absent)")
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("keeps a CRLF neighbour that ends inside a longer line out of the framing", async () => {
				// The accept above is not paid for by accepting everything a CRLF save holds. On the same
				// shape with longer lines, `tail` at the start of `tailspin` ends on neither a newline nor a
				// pair, so no neighbour survived as a line of its own and the refusal still says so.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine\r\ntailspin\r\ntailspin\r\n", {
					original: "head\r\nold\r\ntail",
					previewed: "head\r\nnew\r\ntail",
				})
				// Restored in finally: this method reports its refusals on console.warn, and a spy
				// left installed mutes every later row that does not install its own.
				try {
					await diffViewProvider.revertChanges()
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).toContain(
						'previewUndoRegions: rollback conflict (absent) - the original text "old\\r\\n" (no surviving line frames it)',
					)
					// A pair is an end edge and the inside of a longer line is not, which is the whole of the rule
					// this row and the row above share.
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain("(ambiguous)")
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("keeps a carriage return that begins no pair out of the framing", async () => {
				// What makes the end edge is the pair, not the carriage return. Here the text the record named
				// is followed by a carriage return that begins nothing and the line goes on after it, so that
				// neighbour sits inside a longer line and the region stays unframed - the answer the same
				// shape gets from an LF buffer.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine\r\ntail\ronward text", {
					original: "head\r\nold\r\ntail",
					previewed: "head\r\nnew\r\ntail",
				})
				// Restored in finally: this method reports its refusals on console.warn, and a spy
				// left installed mutes every later row that does not install its own.
				try {
					await diffViewProvider.revertChanges()
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).toContain(
						'previewUndoRegions: rollback conflict (absent) - the original text "old\\r\\n" (no surviving line frames it)',
					)
					// A lone carriage return stays inside a line here exactly as previewRegionOnLineEdges leaves
					// it inside a line in the scan.
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain("(ambiguous)")
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("accepts a neighbour at the end of the buffer after passing a longer line", async () => {
				// The other accept edge, and the reason the scan has to keep going: the first
				// `tail` is the prefix of `tailspin` and is refused, the second runs to the end
				// of the buffer with no separator after it, which is a line that survived. A
				// rule that stopped at the first occurrence would report this as unframed.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine\ntailspin\ntail", {
					original: "head\nold\ntail",
					previewed: "head\nnew\ntail",
				})
				// Restored in finally: this method reports its refusals on console.warn, and a spy
				// left installed mutes every later row that does not install its own.
				try {
					await diffViewProvider.revertChanges()
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).toContain(
						'previewUndoRegions: rollback conflict (ambiguous) - the original text "old\\n" (surviving lines frame it twice)',
					)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("reports an absent anchor when the survivor is only a substring of a line", async () => {
				// The reviewer fixture: the tail neighbour the record names is present in the buffer
				// only as the tail of the user's own line. The placement rules already refuse it - the
				// substring does not start a line - so the refusal has to be reported as a region no
				// surviving line frames, not as one two surviving lines frame twice.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine-tail\n", {
					original: "old\ntail\n",
					previewed: "new\ntail\n",
				})

				// The no-throw rule of this method: a refusal is a report plus an untouched buffer,
				// never a rejection the caller has to survive.
				const outcome = await diffViewProvider.revertChanges().then(
					() => ({ status: "fulfilled" as const }),
					(reason: unknown) => ({ status: "rejected" as const, reason }),
				)

				try {
					expect(outcome.status).toBe("fulfilled")
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (absent) - the original text "old\\n" (no surviving line frames it)',
							),
						),
					).toBe(true)
					// Keeping the buffer is still the ordinary teardown: one save of the bytes the user
					// saved, the session closed in the same turn, the recorded preview cleared with it.
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
					expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("still counts a neighbour line that survives as its own line", async () => {
				// The pair of the row above, same record, and the tail neighbour on an edge of its
				// own: the region has a place again, the rollback inserts the original text at it,
				// and nothing is reported.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { document, saveDoc } = revertUndoSetup("mine\ntail\n", {
					original: "old\ntail\n",
					previewed: "new\ntail\n",
				})

				// Restored in finally: this method reports its refusals on console.warn, and a spy
				// left installed mutes every later row that does not install its own.
				try {
					await diffViewProvider.revertChanges()

					expect(mockWorkspaceEdit.replace).toHaveBeenCalledTimes(1)
					// Cast because the structural WorkspaceEdit double omits the real class's types.
					const [uri, range, text] = mockWorkspaceEdit.replace.mock.calls[0] as unknown as [
						vscode.Uri,
						{ start: { line: number; character: number }; end: { line: number; character: number } },
						string,
					]
					expect(uri).toBe(document.uri)
					expect(text).toBe("old\n")
					// A zero-width range at offset 5 - line 1 column 0 - the edge the whole neighbour line starts on.
					expect(range.start.line).toEqual({ line: 1, character: 0 })
					expect(range.start.character).toEqual({ line: 1, character: 0 })
					// Located, so nothing was skipped and nothing was reported.
					expect(warnSpy.mock.calls.map((call) => String(call[0])).join(" ")).not.toContain(
						"rollback conflict",
					)
					expect(saveDoc).toHaveBeenCalledTimes(1)
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("reports the refusal whose only named neighbour line the buffer holds twice", async () => {
				// The row that decides which reading of the refusal the code states. One neighbour is
				// named, it survives as its own line, and the buffer holds that line twice, so the
				// region has no place - the duplicated line is exactly what the search cannot pick a
				// side of. A surviving line does frame it here, so the refusal has to be reported as
				// framed twice rather than as one nothing frames, and the only way to know that is to
				// read the buffer: the record, which names a single neighbour, cannot tell the two
				// states apart on its own.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("mine\ntail\nmine\ntail\n", {
					original: "old\ntail\n",
					previewed: "new\ntail\n",
				})

				try {
					expect(await diffViewProvider.revertChanges()).toBeUndefined()
					// Both copies of the neighbour line are candidates, so no offset is named and
					// nothing is written.
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (ambiguous) - the original text "old\\n" (surviving lines frame it twice)',
							),
						),
					).toBe(true)
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
					expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("refuses the rollback a scan placed past the copy it never saw", async () => {
				// The reviewer's buffer, spelled the reviewer's way: P below is the block the preview
				// wrote, the saved file is that block twice over with a line the user typed after each
				// copy, and it opens with the first two lines of the block and a third line the user
				// rewrote. The first region is refused on its own grounds - its two sides name different
				// lines - and that refusal pushed the search boundary to where that region's last
				// candidate ended. The second region has a copy that begins before that point and ends
				// past it, so a scan that starts at the point never sees it, and the region lands on the
				// user's own new2 line - the text a refusal is supposed to leave alone. Run from the
				// boundary the region was searched from, the scan sees that copy, the boundary moves
				// past it, and the second region is refused for being framed twice instead.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const P = "new1\nshared\nnew2\nlast\nhead\n"
				const { saveDoc } = revertUndoSetup("new1\nshared\nA\n" + P + "new1\nX\n" + P + "new1\nY\n", {
					original: P + "old1\nshared\nold2\nlast\n",
					previewed: P + "new1\nshared\nnew2\nlast\n",
				})

				await diffViewProvider.revertChanges()

				try {
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (conflicting) - the original text "old1\\n" (its two sides name different lines)',
							),
						),
					).toBe(true)
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (ambiguous) - the original text "old2\\n" (surviving lines frame it twice)',
							),
						),
					).toBe(true)
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
					expect(diffViewProvider["previewAppliedContent"]).toBeUndefined()
				} finally {
					warnSpy.mockRestore()
				}
			})

			it("keeps the boundary at the furthest scan result when a later scan falls short", async () => {
				// The guard for the second half of the reviewer's direction: the boundary is the
				// furthest thing any refusal scan found, not whatever the last of them happened to
				// return. This buffer comes from a differential search over generated buffers, and it
				// is the state that separates the two readings: the two scans for these refusals
				// disagree - one reaches past the duplicated line the other stops at - so rewriting
				// the boundary from the later, shorter result drops it back onto the duplicate the
				// user typed and places the second region there. This row's verdict is the same on the
				// byte version before this commit and on this one: its job is to be the row that
				// reddens when the maximum is dropped, and nothing else.
				const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
				const { saveDoc } = revertUndoSetup("b\nmine\nc\nold\nold\nc\nold\nc\n", {
					original: "b\nmine\nc\na\nc\nshared\n",
					previewed: "b\nmine\nc\nold\nc\nold\nc\n",
				})

				await diffViewProvider.revertChanges()

				try {
					expect(mockWorkspaceEdit.replace).not.toHaveBeenCalled()
					const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (conflicting) - the original text "a\\n" (its two sides name different lines)',
							),
						),
					).toBe(true)
					expect(
						warnings.some((value) =>
							value.includes(
								'previewUndoRegions: rollback conflict (ambiguous) - the original text "shared\\n" (surviving lines frame it twice)',
							),
						),
					).toBe(true)
					expect(saveDoc).toHaveBeenCalledTimes(1)
					expect(diffViewProvider.isEditing).toBe(false)
				} finally {
					warnSpy.mockRestore()
				}
			})
		})

		// Row 4507851696 (measured): the create branch's fs.unlink is the delete that can take a
		// newly published file with it - including whatever another writer built on that path in
		// the meantime, since the unlink is not version-checked.
		it("revertChanges() after a committed create does not unlink the published file", async () => {
			const document = makeTextDocument({
				uri: makeUri(mockTargetPath),
				getText: vi.fn().mockReturnValue("content"),
				isDirty: false,
				save: vi.fn().mockResolvedValue(undefined),
			})
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "create"
			diffViewProvider["originalContent"] = ""
			diffViewProvider["newContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({ document })

			await diffViewProvider.saveChanges(false)
			expect(diffViewProvider["committedPublish"]?.content).toBe("content")
			vi.mocked(fs.unlink).mockClear()

			const outcome = await diffViewProvider.revertChanges().catch((error: unknown) => error)
			expect(outcome).toBeInstanceOf(CommittedWriteBufferConflictError)
			expect(fs.unlink).not.toHaveBeenCalledWith(mockTargetPath)
			expect(diffViewProvider.isEditing).toBe(false)
		})

		// Row 4507851696 (measured): the tail of saveChanges() reads provider state - preDiagnostics,
		// newContent, relPath - and then stores newProblemsMessage/userEdits back onto the provider.
		// open() overwrites that state in place, so a retry that opens another session while this
		// save is inside the diagnostics delay would have the old save report - and store - the
		// newer session's content and path.
		it("saveChanges() does not report or store results for a session a later open() replaced", async () => {
			const document = makeTextDocument({
				uri: makeUri(mockTargetPath),
				getText: vi.fn().mockReturnValue("content"),
				isDirty: false,
				save: vi.fn().mockResolvedValue(undefined),
			})
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({ document })
			vi.mocked(vscode.languages.getDiagnostics).mockReturnValue([])

			// Hold the save inside the post-publish diagnostics delay: that is the window a retry's
			// new session opens into.
			let releaseDelay!: () => void
			const delayGate = new Promise<void>((resolve) => {
				releaseDelay = resolve
			})
			const mockDelay = vi.mocked(delay)
			mockDelay.mockImplementationOnce(() => delayGate)

			const firstSave = diffViewProvider.saveChanges(true, 0)
			for (let i = 0; i < 100 && mockDelay.mock.calls.length === 0; i++) {
				await new Promise((resolve) => setImmediate(resolve))
			}
			expect(mockDelay).toHaveBeenCalledTimes(1)

			// The retry: a second session on the same provider. open() installs its own preview and
			// resets the session state in place.
			const secondEditor = makeTextEditor({ document: makeTextDocument({ uri: makeUri(mockTargetPath) }) })
			vi.mocked(vscode.window).visibleTextEditors = [secondEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(secondEditor)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(makeTextDocument({ uri: makeUri(mockTargetPath) })), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window.onDidChangeVisibleTextEditors).mockReturnValue({ dispose: vi.fn() })
			await diffViewProvider.open("mock-target-file.ts")
			// What the new session's stream writes into the field the old save's tail still reads
			// (DiffViewProvider.ts assigns accumulatedContent to exactly this field in update()).
			diffViewProvider["newContent"] = "second session content"

			releaseDelay()
			const outcome = await firstSave

			// The old save reports no completed save of its own, rather than the newer session's
			// content under the newer session's path.
			expect(outcome).toEqual({ newProblemsMessage: undefined, userEdits: undefined, finalContent: undefined })
			// It also leaves the stored results alone: formatFileWriteResponse reads them off the
			// provider, so storing them here would hand the newer session the older save's numbers.
			expect(diffViewProvider["newProblemsMessage"]).toBeUndefined()
			expect(diffViewProvider["userEdits"]).toBeUndefined()
			// The newer session's own state survived the older save.
			expect(diffViewProvider["relPath"]).toBe("mock-target-file.ts")
			expect(diffViewProvider["newContent"]).toBe("second session content")
		})

		// Row 4507764622 (measured): the post-publish cleanup discarded revertDocument's verdict.
		// A buffer that stays dirty after the reopen still holds the bytes the guard published, so
		// the save reports the committed-write conflict instead of proceeding into the save-over
		// and returning ordinary success - the same name the no-diff path uses for the same state.
		it("keeps the shared guidance wording accurate when the revert fails", async () => {
			// Thread #4507764622: the diff-view save only attempts the revert while the buffer
			// still equals what the guard published, so when the reopen leaves the buffer dirty
			// its text is exactly the published text. The shared guidance must not claim the
			// buffer holds edits that differ from it here - that is a different window - while the
			// committed-write and no-retry fragments have to survive any rewording.
			const document = makeTextDocument({
				uri: makeUri(mockTargetPath),
				getText: vi.fn().mockReturnValue("content"),
				isDirty: true,
				save: vi.fn().mockResolvedValue(undefined),
			})
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.length = 0
			documents.push(document)
			// Row 4753503196 (measured): the mocked workspace textDocuments array is shared across
			// rows in this file, so the entries that were here before are put back in the finally.
			const documentsBefore = documents.slice()
			diffViewProvider["revertDocument"] = vi.fn().mockResolvedValue(false)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({ document })
			try {
				const failure = await diffViewProvider.saveChanges(false).catch((error: unknown) => error)
				expect(failure).toBeInstanceOf(CommittedWriteBufferConflictError)
				const message = String((failure as Error).message)
				// The window the caller is told about, and the guidance every site shares.
				expect(message).toContain("saveChanges: the diff-view save committed its content")
				expect(message).toContain("write is already committed")
				expect(message).toContain("do not retry")
				expect(message).not.toContain("then retry")
				expect(document.getText(), "this window only reverts a buffer equal to the publish").toBe(
					diffViewProvider["committedPublish"]?.content,
				)
				expect(message, "no differing-edits claim where the buffer equals the published bytes").not.toContain(
					"differ",
				)
			} finally {
				documents.length = 0
				documents.push(...documentsBefore)
			}
		})

		it("saveChanges() reports the committed-write conflict when it cannot clear the buffer it published", async () => {
			const document = makeTextDocument({
				uri: makeUri(mockTargetPath),
				getText: vi.fn().mockReturnValue("content"),
				isDirty: true,
				save: vi.fn().mockResolvedValue(undefined),
			})
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.length = 0
			documents.push(document)
			// Row 4753503196 (measured): this is the mocked workspace's own textDocuments array,
			// shared with every later row in the file. The entries that were here before this row
			// are put back in the finally below, so an assertion that fails mid-row cannot hand
			// the next row a buffer it never installed.
			const documentsBefore = documents.slice()
			diffViewProvider["revertDocument"] = vi.fn().mockResolvedValue(false)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({ document })

			try {
				const failure = await diffViewProvider.saveChanges(false).catch((error: unknown) => error)
				expect(failure).toBeInstanceOf(CommittedWriteBufferConflictError)
				// The detail names this window; the guidance is the shared one, not a new vocabulary.
				expect((failure as Error).message).toContain("saveChanges: the diff-view save committed its content")
				expect((failure as Error).message).toContain("do not retry")
				expect(diffViewProvider["committedPublish"]?.content).toBe("content")
				expect(diffViewProvider["closeFileTab"]).toHaveBeenCalledTimes(1)
			} finally {
				documents.length = 0
				documents.push(...documentsBefore)
			}
		})

		// The same verdict on the other teardown owner. This branch called revertDocument and threw the
		// answer away: a buffer that stays dirty after the revert still holds the bytes the guard
		// published, and the row below is the save teardown's version of the same state. The teardown
		// now gives the buffer the same second chance the save teardown gives - close, reopen from the
		// bytes) and reports which of the two outcomes it ended in, because the caller's next step
		// differs: settled content with a live buffer still needs the buffer saved or discarded.
		it("revertChanges() after a committed create reports the buffer it could not clear", async () => {
			// A structural double: the buffer holds exactly the bytes the guard published, and the rows
			// below make it dirty the way the state they describe does. The factory's object carries a
			// mutable isDirty; the interface declares it read-only, so the double is held under the one
			// property the rows write and cast to the interface once, at the boundary.
			const buffer: { isDirty: boolean } = makeTextDocument({
				uri: makeUri(mockTargetPath),
				getText: vi.fn().mockReturnValue("content"),
				isDirty: false,
				save: vi.fn().mockResolvedValue(undefined),
			})
			const document = buffer as unknown as vscode.TextDocument // Structural double: the teardown reads getText, isDirty and save only.
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.length = 0
			documents.push(document)
			// Row 4753503196 (measured): this is the mocked workspace's own textDocuments array,
			// shared with every later row in the file. The entries that were here before this row
			// are put back in the finally below, so an assertion that fails mid-row cannot hand
			// the next row a buffer it never installed.
			const documentsBefore = documents.slice()
			// The revert command ran and the buffer came back dirty: the double answers with the verdict
			// revertDocument reads off isDirty, and the fixture keeps isDirty true so the two agree.
			diffViewProvider["revertDocument"] = vi.fn().mockResolvedValue(false)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			const reopen = vi.mocked(vscode.workspace.openTextDocument)
			reopen.mockClear()
			reopen.mockResolvedValue(document)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "create"
			diffViewProvider["originalContent"] = ""
			diffViewProvider["newContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({ document })

			try {
				await diffViewProvider.saveChanges(false)
				expect(diffViewProvider["committedPublish"]?.content).toBe("content")
				// The save met a clean buffer; the cancellation meets the published bytes in a dirty one, which
				// is the state this branch is entered with.
				buffer.isDirty = true
				vi.mocked(fs.unlink).mockClear()

				const failure = await diffViewProvider.revertChanges().catch((error: unknown) => error)
				expect(failure).toBeInstanceOf(CommittedWriteBufferConflictError)
				// The detail names the state this teardown ended in; the guidance stays the shared one.
				expect((failure as Error).message).toContain("could not be cleared")
				expect((failure as Error).message).toContain("do not retry")
				// The reconciliation ran: the buffer was closed and reopened from the published bytes
				// before the teardown decided what to report.
				expect(reopen).toHaveBeenCalledTimes(1)
				expect(diffViewProvider["closeFileTab"]).toHaveBeenCalled()
				// The published file survives the cancellation, and the session still finalizes.
				expect(fs.unlink).not.toHaveBeenCalledWith(mockTargetPath)
				expect(diffViewProvider.isEditing).toBe(false)
			} finally {
				documents.length = 0
				documents.push(...documentsBefore)
			}
		})

		// The other answer the verdict can produce. The reopen came back clean, so the buffer is no
		// longer live over the published bytes and the only thing left to say is what the cancellation
		// always means after a commit: the content is on disk and the edit must not be reapplied.
		it("revertChanges() after a committed create reports the late cancellation when the reopen came back clean", async () => {
			// A structural double: the buffer holds exactly the bytes the guard published, and the rows
			// below make it dirty the way the state they describe does. The factory's object carries a
			// mutable isDirty; the interface declares it read-only, so the double is held under the one
			// property the rows write and cast to the interface once, at the boundary.
			const buffer: { isDirty: boolean } = makeTextDocument({
				uri: makeUri(mockTargetPath),
				getText: vi.fn().mockReturnValue("content"),
				isDirty: false,
				save: vi.fn().mockResolvedValue(undefined),
			})
			const document = buffer as unknown as vscode.TextDocument // Structural double: the teardown reads getText, isDirty and save only.
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.length = 0
			documents.push(document)
			// Row 4753503196 (measured): this is the mocked workspace's own textDocuments array,
			// shared with every later row in the file. The entries that were here before this row
			// are put back in the finally below, so an assertion that fails mid-row cannot hand
			// the next row a buffer it never installed.
			const documentsBefore = documents.slice()
			diffViewProvider["revertDocument"] = vi.fn().mockResolvedValue(false)
			// Closing the tab discards the buffer, so the reopened document is the file's own clean
			// buffer. This is the case the reconciliation exists to produce.
			const closeFileTab = vi.fn().mockImplementation(async () => {
				buffer.isDirty = false
			})
			diffViewProvider["closeFileTab"] = closeFileTab
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			const reopen = vi.mocked(vscode.workspace.openTextDocument)
			reopen.mockClear()
			reopen.mockResolvedValue(document)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "create"
			diffViewProvider["originalContent"] = ""
			diffViewProvider["newContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({ document })

			try {
				await diffViewProvider.saveChanges(false)
				expect(diffViewProvider["committedPublish"]?.content).toBe("content")
				// The save met a clean buffer; the cancellation meets the published bytes in a dirty one.
				buffer.isDirty = true

				const failure = await diffViewProvider.revertChanges().catch((error: unknown) => error)
				expect(failure).toBeInstanceOf(CommittedWriteBufferConflictError)
				expect((failure as Error).message).toContain(
					"a cancellation arrived after the guarded publish had committed",
				)
				expect((failure as Error).message).not.toContain("could not be cleared")
				expect(reopen).toHaveBeenCalledTimes(1)
			} finally {
				documents.length = 0
				documents.push(...documentsBefore)
			}
		})

		// And the case where the verdict says the buffer is already clear. The second chance is a
		// response to a refusal, not a step every cancellation takes: nothing was closed and reopened
		// here, and the report is the ordinary one.
		it("revertChanges() does not reopen the buffer the revert already cleared", async () => {
			// A structural double: the buffer holds exactly the bytes the guard published, and the rows
			// below make it dirty the way the state they describe does. The factory's object carries a
			// mutable isDirty; the interface declares it read-only, so the double is held under the one
			// property the rows write and cast to the interface once, at the boundary.
			const buffer: { isDirty: boolean } = makeTextDocument({
				uri: makeUri(mockTargetPath),
				getText: vi.fn().mockReturnValue("content"),
				isDirty: false,
				save: vi.fn().mockResolvedValue(undefined),
			})
			const document = buffer as unknown as vscode.TextDocument // Structural double: the teardown reads getText, isDirty and save only.
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.length = 0
			documents.push(document)
			// Row 4753503196 (measured): this is the mocked workspace's own textDocuments array,
			// shared with every later row in the file. The entries that were here before this row
			// are put back in the finally below, so an assertion that fails mid-row cannot hand
			// the next row a buffer it never installed.
			const documentsBefore = documents.slice()
			// The revert succeeded, which in revertDocument's terms means the buffer is no longer dirty.
			diffViewProvider["revertDocument"] = vi.fn().mockImplementation(async () => {
				buffer.isDirty = false
				return true
			})
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			const reopen = vi.mocked(vscode.workspace.openTextDocument)
			reopen.mockClear()
			reopen.mockResolvedValue(document)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "create"
			diffViewProvider["originalContent"] = ""
			diffViewProvider["newContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({ document })

			try {
				await diffViewProvider.saveChanges(false)
				expect(diffViewProvider["committedPublish"]?.content).toBe("content")
				// The save met a clean buffer; the cancellation meets the published bytes in a dirty one.
				buffer.isDirty = true

				const failure = await diffViewProvider.revertChanges().catch((error: unknown) => error)
				expect(failure).toBeInstanceOf(CommittedWriteBufferConflictError)
				expect(reopen).not.toHaveBeenCalled()
				expect((failure as Error).message).toContain(
					"a cancellation arrived after the guarded publish had committed",
				)
				expect((failure as Error).message).not.toContain("could not be cleared")
			} finally {
				documents.length = 0
				documents.push(...documentsBefore)
			}
		})

		// The second chance failing on its own. This is a VS Code call inside a teardown whose whole
		// job is to leave the session finalized, so a refusal here must not abort the pass. The flag is
		// set before the attempt rather than only after it: a second chance that could not run left the
		// buffer uncleared just as surely as one that ran and came back dirty.
		it("revertChanges() reports the buffer it could not clear when the reopen itself is refused", async () => {
			const buffer: { isDirty: boolean } = makeTextDocument({
				uri: makeUri(mockTargetPath),
				getText: vi.fn().mockReturnValue("content"),
				isDirty: false,
				save: vi.fn().mockResolvedValue(undefined),
			})
			const document = buffer as unknown as vscode.TextDocument // Structural double: the teardown reads getText, isDirty and save only.
			const documents = vscode.workspace.textDocuments as vscode.TextDocument[]
			documents.length = 0
			documents.push(document)
			// Row 4753503196 (measured): this is the mocked workspace's own textDocuments array,
			// shared with every later row in the file. The entries that were here before this row
			// are put back in the finally below, so an assertion that fails mid-row cannot hand
			// the next row a buffer it never installed.
			const documentsBefore = documents.slice()
			diffViewProvider["revertDocument"] = vi.fn().mockResolvedValue(false)
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = closeFileTab
			const restorePreviewTabs = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = restorePreviewTabs
			const reopen = vi.mocked(vscode.workspace.openTextDocument)
			reopen.mockClear()
			// Once, so the module double's own default is what the rest of the file keeps getting.
			reopen.mockRejectedValueOnce(
				Object.assign(new Error("EACCES: permission denied, open 'mock-target-file.ts'"), { code: "EACCES" }),
			)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "create"
			diffViewProvider["originalContent"] = ""
			diffViewProvider["newContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({ document })

			try {
				await diffViewProvider.saveChanges(false)
				expect(diffViewProvider["committedPublish"]?.content).toBe("content")
				// The save met a clean buffer; the cancellation meets the published bytes in a dirty one.
				buffer.isDirty = true
				// saveChanges ran its own teardown on the way in, so the counts below are taken from the
				// point the cancellation pass starts at.
				closeFileTab.mockClear()
				restorePreviewTabs.mockClear()
				reopen.mockClear()

				const failure = await diffViewProvider.revertChanges().catch((error: unknown) => error)
				// The report is the committed-write conflict, not the reopen's refusal: the pass survived its
				// own reconciliation and still told the caller what it knows.
				expect(failure).toBeInstanceOf(CommittedWriteBufferConflictError)
				expect((failure as Error).message).toContain("could not be cleared")
				expect((failure as Error).message).not.toContain("EACCES")
				expect(reopen).toHaveBeenCalledTimes(1)
				expect(closeFileTab).toHaveBeenCalled()
				// The tab work and the finalization still ran rather than being abandoned mid-pass.
				expect(restorePreviewTabs).toHaveBeenCalledTimes(1)
				expect(diffViewProvider.isEditing).toBe(false)
			} finally {
				documents.length = 0
				documents.push(...documentsBefore)
			}
		})

		// The same gap on the other teardown owner: a rejected publish's discard cleanup never resets
		// (the tool caller's error handling owns that), so a cancellation that only waited for it left
		// the session mid-edit with nobody finalizing it.
		it("a cancellation that waits for a rejected save's discard cleanup still finalizes the session", async () => {
			let release: () => void = () => {}
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			let cleanupEntered = false
			const closeOwnDiffView = vi.fn().mockImplementation(async () => {
				cleanupEntered = true
				await gate
			})
			diffViewProvider["closeOwnDiffView"] = closeOwnDiffView
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider.isEditing = true
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})

			// Restore the publish mock afterwards: a queued rejection would fail every later save.
			vi.mocked(safeWriteText).mockRejectedValue(new Error("guard rejected for test"))
			type SaveResult = Awaited<ReturnType<DiffViewProvider["saveChanges"]>>
			let settled: PromiseSettledResult<unknown>[] | undefined
			try {
				const save: Promise<SaveResult> = diffViewProvider.saveChanges(false)
				while (!cleanupEntered) {
					await new Promise((resolve) => setImmediate(resolve))
				}
				const revert = diffViewProvider.revertChanges()
				await new Promise((resolve) => setImmediate(resolve))
				release()
				settled = await Promise.allSettled([save, revert])
			} finally {
				vi.mocked(safeWriteText).mockReset()
				vi.mocked(safeWriteText).mockResolvedValue(undefined)
			}

			// The guard verdict still surfaces...
			expect(settled?.[0].status).toBe("rejected")
			// ...and the session that cancellation was waiting on is finalized.
			expect(diffViewProvider.isEditing).toBe(false)
			expect(diffViewProvider["activeDiffEditor"]).toBeUndefined()
			// The waiting cancellation did not repeat the document revert.
			expect(applyEdit).not.toHaveBeenCalled()
		})

		// A rejected publish closes its own diff view and rethrows, so the preview tabs the diff
		// evicted are restored by that pass - and only by that pass.
		it("saveChanges() restores preview tabs when a rejected publish tears the session down", async () => {
			const restorePreviewTabs = vi.fn().mockResolvedValue(undefined)
			const closeOwnDiffView = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = restorePreviewTabs
			diffViewProvider["closeOwnDiffView"] = closeOwnDiffView
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})

			// The publish is rejected, so the discard-only cleanup runs and the guard verdict is
			// rethrown. Restore the publish mock afterwards: a queued rejection would fail every
			// later save in this file.
			vi.mocked(safeWriteText).mockRejectedValue(new Error("guard rejected for test"))
			try {
				await expect(diffViewProvider.saveChanges(false)).rejects.toThrow("guard rejected for test")
			} finally {
				vi.mocked(safeWriteText).mockReset()
				vi.mocked(safeWriteText).mockResolvedValue(undefined)
			}

			expect(closeOwnDiffView).toHaveBeenCalledTimes(1)
			expect(restorePreviewTabs).toHaveBeenCalledTimes(1)
		})

		// The rejected save's discard cleanup restores the tabs once, and it never resets - the
		// tool caller's error handling owns that reset. A cancellation that only waited for that
		// pass still has to leave the session closed, so it performs the finalization.
		it("saveChanges() restores preview tabs once and the waiting revert finalizes the session it left open", async () => {
			let release: () => void = () => {}
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			let cleanupEntered = false
			const closeOwnDiffView = vi.fn().mockImplementation(async () => {
				cleanupEntered = true
				await gate
			})
			const restorePreviewTabs = vi.fn().mockResolvedValue(undefined)
			const reset = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeOwnDiffView"] = closeOwnDiffView
			diffViewProvider["restorePreviewTabs"] = restorePreviewTabs
			diffViewProvider["reset"] = reset
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})

			vi.mocked(safeWriteText).mockRejectedValue(new Error("guard rejected for test"))
			let save: Promise<unknown> = Promise.resolve()
			try {
				save = diffViewProvider.saveChanges(false)
				while (!cleanupEntered) {
					await new Promise((resolve) => setImmediate(resolve))
				}
				// The revert joins the rejected save's pass instead of starting its own.
				const revert = diffViewProvider.revertChanges()
				await new Promise((resolve) => setImmediate(resolve))
				release()
				await expect(save).rejects.toThrow("guard rejected for test")
				await revert
			} finally {
				vi.mocked(safeWriteText).mockReset()
				vi.mocked(safeWriteText).mockResolvedValue(undefined)
			}

			expect(restorePreviewTabs).toHaveBeenCalledTimes(1)
			expect(reset).toHaveBeenCalledTimes(1)
		})

		it("revertChanges() finalizes the session once when two cancellations wait on the same pass", async () => {
			let release: () => void = () => {}
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			let cleanupEntered = false
			const closeOwnDiffView = vi.fn().mockImplementation(async () => {
				cleanupEntered = true
				await gate
			})
			const restorePreviewTabs = vi.fn().mockResolvedValue(undefined)
			const reset = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeOwnDiffView"] = closeOwnDiffView
			diffViewProvider["restorePreviewTabs"] = restorePreviewTabs
			diffViewProvider["reset"] = reset
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.applyEdit).mockResolvedValue(true)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})

			vi.mocked(safeWriteText).mockRejectedValue(new Error("guard rejected for test"))
			let save: Promise<unknown> = Promise.resolve()
			try {
				save = diffViewProvider.saveChanges(false)
				while (!cleanupEntered) {
					await new Promise((resolve) => setImmediate(resolve))
				}
				// Two cancellations - a tool caller and a disposal, say - both join the pass that is
				// already running. Neither owns it, and the owning pass never finalizes the session,
				// so exactly one of them may close it.
				const first = diffViewProvider.revertChanges()
				const second = diffViewProvider.revertChanges()
				await new Promise((resolve) => setImmediate(resolve))
				release()
				await expect(save).rejects.toThrow("guard rejected for test")
				await Promise.all([first, second])
			} finally {
				vi.mocked(safeWriteText).mockReset()
				vi.mocked(safeWriteText).mockResolvedValue(undefined)
			}

			expect(restorePreviewTabs).toHaveBeenCalledTimes(1)
			expect(reset).toHaveBeenCalledTimes(1)
		})

		it("revertChanges() does not finalize a session a second time after the first cancellation closed it", async () => {
			const restorePreviewTabs = vi.fn().mockResolvedValue(undefined)
			const reset = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeOwnDiffView"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = restorePreviewTabs
			diffViewProvider["reset"] = reset
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.applyEdit).mockResolvedValue(true)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})

			// Two cancellations one after the other: the first owns its pass and closes the session,
			// the second starts a pass of its own and must still not close the session a second time.
			await diffViewProvider.revertChanges()
			await diffViewProvider.revertChanges()

			expect(restorePreviewTabs).toHaveBeenCalledTimes(2)
			expect(reset).toHaveBeenCalledTimes(1)
		})

		it("revertChanges() does not finalize a session that a direct reset already closed", async () => {
			const realReset = diffViewProvider["reset"].bind(diffViewProvider)
			let resetCalls = 0
			diffViewProvider["reset"] = async () => {
				resetCalls++
				await realReset()
			}
			diffViewProvider["closeOwnDiffView"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.applyEdit).mockResolvedValue(true)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})

			// A reset outside the teardown paths closes the session for everyone, so the claim has to
			// come from the reset itself and not only from the caller that went through the helper.
			await diffViewProvider["reset"]()
			await diffViewProvider.revertChanges()

			expect(resetCalls).toBe(1)
		})

		// The other direction: the rejected save is the one that joins an existing pass. It then
		// runs no cleanup of its own, and the pass that started the teardown restores the tabs once.
		it("saveChanges() restores no preview tabs when a revert already owns the teardown", async () => {
			let release: () => void = () => {}
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			const { closedTabs } = installDiffTabSpy(mockTargetPath, gate)
			const restorePreviewTabs = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = restorePreviewTabs
			// reset() also closes this provider's diff tab; stub it so the close spy counts
			// only the pass under test.
			diffViewProvider["reset"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})

			// The revert starts its pass first and is held inside it.
			const revert = diffViewProvider.revertChanges()
			while (closedTabs.length === 0) {
				await new Promise((resolve) => setImmediate(resolve))
			}

			vi.mocked(safeWriteText).mockRejectedValue(new Error("guard rejected for test"))
			let save: Promise<unknown> = Promise.resolve()
			try {
				save = diffViewProvider.saveChanges(false)
				await new Promise((resolve) => setImmediate(resolve))
				release()
				await expect(save).rejects.toThrow("guard rejected for test")
				await revert
			} finally {
				vi.mocked(safeWriteText).mockReset()
				vi.mocked(safeWriteText).mockResolvedValue(undefined)
			}

			// The save's cleanup never ran, so it restored nothing; the owning revert pass did the
			// restoring exactly once.
			// The rejected save ran no cleanup of its own: the only tab close in the whole
			// exchange is the owning revert pass's own view going away.
			expect(closedTabs).toHaveLength(1)
			expect(restorePreviewTabs).toHaveBeenCalledTimes(1)
		})

		it("saveChanges() keeps the file open when the user touched it", async () => {
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = closeFileTab
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["documentWasOpen"] = false
			diffViewProvider["userTouchedDocument"] = true
			diffViewProvider["preEditScrollLine"] = undefined
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = buildActiveDiffEditor()

			await diffViewProvider.saveChanges(false)

			expect(closeFileTab).not.toHaveBeenCalled()
			expect(vscode.window.showTextDocument).toHaveBeenCalled()
		})

		it("revertChanges() closes the file tab when the file was not open and untouched", async () => {
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.applyEdit).mockResolvedValue(true)
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = closeFileTab
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["documentWasOpen"] = false
			diffViewProvider["userTouchedDocument"] = false
			diffViewProvider["preEditScrollLine"] = undefined
			diffViewProvider.editType = "modify"
			diffViewProvider.originalContent = "original"
			diffViewProvider["activeDiffEditor"] = buildActiveDiffEditor()

			await diffViewProvider.revertChanges()

			expect(closeFileTab).toHaveBeenCalledWith(mockTargetPath)
			expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
		})

		it("revertChanges() keeps the file open when the user touched it", async () => {
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.applyEdit).mockResolvedValue(true)
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = closeFileTab
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["documentWasOpen"] = false
			diffViewProvider["userTouchedDocument"] = true
			diffViewProvider["preEditScrollLine"] = undefined
			diffViewProvider.editType = "modify"
			diffViewProvider.originalContent = "original"
			diffViewProvider["activeDiffEditor"] = buildActiveDiffEditor()

			await diffViewProvider.revertChanges()

			expect(closeFileTab).not.toHaveBeenCalled()
			expect(vscode.window.showTextDocument).toHaveBeenCalled()
		})

		it("marks userTouchedDocument when the file editor is activated during the diff", async () => {
			let activeCallback: ((editor: vscode.TextEditor) => void) | undefined
			vi.mocked(vscode.window.onDidChangeActiveTextEditor).mockImplementation((cb) => {
				activeCallback = cb
				return { dispose: vi.fn() }
			})

			const mockEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri(mockTargetPath) }),
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(makeTextDocument({ uri: makeUri(mockTargetPath) })), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window.onDidChangeVisibleTextEditors).mockReturnValue({ dispose: vi.fn() })
			diffViewProvider.editType = "modify"
			diffViewProvider["documentWasOpen"] = false

			await diffViewProvider.open("mock-target-file.ts")

			// Simulate the user activating the plain file editor (no diff tab active).
			// TabGroup double provides the activeTab.input the touch-guard inspects.
			const activeGroup: vscode.TabGroup = {
				isActive: true,
				viewColumn: vscode.ViewColumn.One,
				activeTab: makeTab(makeTextTab(mockTargetPath), "mock-target-file.ts"),
				tabs: [],
			}
			Object.defineProperty(vscode.window.tabGroups, "activeTabGroup", {
				value: activeGroup,
				configurable: true,
			})
			activeCallback?.(makeTextEditor({ document: makeTextDocument({ uri: makeUri(mockTargetPath) }) }))

			expect(diffViewProvider["userTouchedDocument"]).toBe(true)
		})
		// A cancellation that joins a teardown waits behind a pass it does not own. When that
		// pass's cleanup throws, the buffer can still be dirty and this provider's tab still
		// open, so the waiter has to hear about the failure instead of resuming as though the
		// session had been tidied - and it must not close a session it never tidied.
		it("revertChanges() carries a failed cleanup to the caller that joined the pass", async () => {
			const applyEdit = vi.mocked(vscode.workspace.applyEdit)
			applyEdit.mockResolvedValue(true)
			diffViewProvider["closeFileTab"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["restorePreviewTabs"] = vi.fn().mockResolvedValue(undefined)
			const cleanupFailure = new Error("tab close rejected mid-teardown")
			// The owning pass fails partway through its cleanup: the tab is still open and the
			// document still holds the edit when the pass ends.
			diffViewProvider["closeOwnDiffView"] = vi.fn().mockRejectedValue(cleanupFailure)
			const reset = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["reset"] = reset
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["editType"] = "modify"
			diffViewProvider["originalContent"] = "original"
			diffViewProvider["activeDiffEditor"] = makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					isDirty: false,
					save: vi.fn().mockResolvedValue(undefined),
				}),
			})

			const owner = diffViewProvider.revertChanges()
			const joiner = diffViewProvider.revertChanges()

			await expect(owner).rejects.toThrow("tab close rejected mid-teardown")
			// The gate carries the pass's outcome, so the waiter receives the same failure the
			// owner received instead of a clean resume.
			await expect(joiner).rejects.toThrow(cleanupFailure)
			// Resetting here would clear the state of a session that is still mid-edit: the pass
			// that owns the session has to answer for it, which it does through its own caller.
			expect(reset).not.toHaveBeenCalled()
			expect(diffViewProvider["sessionFinalizationClaimed"]).toBe(false)
		})

		// A cancellation that arrives while the teardown is still running has to join that run, not
		// read the claim the teardown itself made and walk away: reset() sets
		// sessionFinalizationClaimed in its synchronous prefix, and finalizeSession calls the
		// callback before it stores the promise, so there is a window where the claim is set and the
		// run is not yet awaited. The joiner below is released inside that window.
		it("finalizeSession makes a caller that joins a running teardown wait for it", async () => {
			const events: string[] = []
			let releaseTeardown: () => void = () => {}
			const teardownHeld = new Promise<void>((resolve) => {
				releaseTeardown = resolve
			})
			const owner = diffViewProvider["finalizeSession"](async () => {
				// reset() claims the session before its first await; this callback does the same so
				// the test exercises the window the finding names rather than a hypothetical one.
				diffViewProvider["sessionFinalizationClaimed"] = true
				events.push("teardown-start")
				await teardownHeld
				events.push("teardown-end")
			})
			const joiner = diffViewProvider["finalizeSession"](async () => {
				events.push("joiner-ran-its-own-teardown")
			}).then(() => {
				events.push("joiner-resolved")
			})
			releaseTeardown()
			await Promise.all([owner, joiner])
			expect(events).toEqual(["teardown-start", "teardown-end", "joiner-resolved"])
			expect(diffViewProvider["sessionFinalizationClaimed"]).toBe(true)
		})

		// The finding's own interleaving, run through the real reset() rather than a stand-in callback:
		// reset() sets sessionFinalizationClaimed in its synchronous prefix and then awaits the tab
		// closure (closeOwnDiffView below). A second caller that arrives inside that window has to wait
		// for the closure the first caller started, and it must not run a second tab close of its own.
		it("keeps a caller that joined the claim window waiting for reset's own tab closure", async () => {
			const events: string[] = []
			let releaseTabClose: () => void = () => {}
			const tabCloseHeld = new Promise<void>((resolve) => {
				releaseTabClose = resolve
			})

			diffViewProvider["relPath"] = "mock-target-file.ts"
			// The finding's interval, in its earlier half. reset() sets
			// sessionFinalizationClaimed in its synchronous prefix (DiffViewProvider.ts:2438-2441)
			// while finalizeSession calls the callback before it stores the promise
			// (:1410-1411), so a caller that arrives synchronously from inside the tab close
			// below is between the claim and the stored promise - a different moment from the
			// joiner further down, which starts only after finalizeSession returned with the
			// promise stored, and is kept as the later-caller control.
			let syncJoiner: Promise<void> = Promise.resolve()
			let syncRanOwnTeardown = false
			diffViewProvider["closeOwnDiffView"] = vi.fn(async () => {
				events.push("tab-close-start")
				syncJoiner = diffViewProvider["finalizeSession"](() => {
					syncRanOwnTeardown = true
					return diffViewProvider.reset()
				}).then(() => {
					events.push("sync-joiner-resolved")
				})
				await tabCloseHeld
				events.push("tab-close-end")
			})

			const owner = diffViewProvider["finalizeSession"](() => diffViewProvider.reset())
			const joiner = diffViewProvider["finalizeSession"](() => {
				events.push("joiner-ran-reset")
				return diffViewProvider.reset()
			}).then(() => {
				events.push("joiner-resolved")
			})

			releaseTabClose()
			await Promise.all([owner, joiner, syncJoiner])

			// Measured, not assumed. The caller that arrives in the earlier half of the window
			// neither runs a teardown of its own - the claim branch (:1407-1409) returns before
			// the callback is ever called - nor waits for the pass that owns the claim: it is
			// already resolved while this row still holds the tab close open. The later-caller
			// control below still shows the in-flight branch (:1403-1406) doing the waiting.
			expect(syncRanOwnTeardown).toBe(false)
			expect(events).toEqual(["tab-close-start", "sync-joiner-resolved", "tab-close-end", "joiner-resolved"])
			expect(diffViewProvider["closeOwnDiffView"]).toHaveBeenCalledTimes(1)
			expect(diffViewProvider["sessionFinalizationClaimed"]).toBe(true)
		})
	})

	describe("userTouchedDiffEditor keep/close behavior", () => {
		beforeEach(() => {
			// The guarded publish these rows run through looks the target up in the task's
			// observation registry before writing it, so the fixture has to record the read and
			// the version token the guard recomputes. These rows are about the decisions around
			// the publish - tabs, focus, scroll, finalization - not about the guard refusing it.
			mockTask.observationRegistry.observe(`${mockCwd}/mock-target-file.ts`, "v1")
			mockTask.observationRegistry.observe(`${mockCwd}/test.txt`, "v1")
			vi.mocked(computeVersionToken).mockResolvedValue("v1")
		})

		const mockTargetPath = `${mockCwd}/mock-target-file.ts`

		const buildActiveDiffEditor = () =>
			makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					positionAt: vi.fn().mockReturnValue(makePosition()),
				}),
			})

		it("saveChanges() keeps the file open when the user clicked inside the diff editor", async () => {
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = closeFileTab
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["documentWasOpen"] = false
			diffViewProvider["userTouchedDocument"] = false
			// The user clicked in the diff editor -- the flag is true.
			diffViewProvider["userTouchedDiffEditor"] = true
			diffViewProvider["preEditScrollLine"] = undefined
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = buildActiveDiffEditor()

			await diffViewProvider.saveChanges(false)

			expect(closeFileTab).not.toHaveBeenCalled()
			expect(vscode.window.showTextDocument).toHaveBeenCalled()
		})

		it("saveChanges() closes the file tab when the user only scrolled (not clicked) in the diff", async () => {
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = closeFileTab
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["documentWasOpen"] = false
			diffViewProvider["userTouchedDocument"] = false
			// The user only scrolled -- the flag stays false.
			diffViewProvider["userTouchedDiffEditor"] = false
			diffViewProvider["preEditScrollLine"] = undefined
			diffViewProvider["newContent"] = "content"
			diffViewProvider["activeDiffEditor"] = buildActiveDiffEditor()

			await diffViewProvider.saveChanges(false)

			expect(closeFileTab).toHaveBeenCalledWith(mockTargetPath)
			expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
		})

		it("open() registers onDidChangeTextEditorSelection and sets userTouchedDiffEditor on event", async () => {
			let selectionCallback: ((event: vscode.TextEditorSelectionChangeEvent) => void) | undefined
			vi.mocked(vscode.window.onDidChangeTextEditorSelection).mockImplementation((cb) => {
				selectionCallback = cb
				return { dispose: vi.fn() }
			})

			const mockEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri(`${mockCwd}/sel.ts`) }),
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(makeTextDocument({ uri: makeUri(`${mockCwd}/sel.ts`) })), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window.onDidChangeVisibleTextEditors).mockReturnValue({ dispose: vi.fn() })
			diffViewProvider.editType = "modify"

			await diffViewProvider.open("sel.ts")

			expect(diffViewProvider["userTouchedDiffEditor"]).toBe(false)

			// Simulate a Mouse selection-change event on the captured diff editor.
			const activeDiffEditor = diffViewProvider["activeDiffEditor"]
			if (!activeDiffEditor) {
				throw new Error("activeDiffEditor was not set")
			}
			selectionCallback?.({
				textEditor: activeDiffEditor,
				selections: [],
				kind: vscode.TextEditorSelectionChangeKind.Mouse,
			})

			expect(diffViewProvider["userTouchedDiffEditor"]).toBe(true)
		})

		it("open() does NOT set userTouchedDiffEditor for programmatic selection changes (kind=Command or undefined)", async () => {
			let selectionCallback: ((event: vscode.TextEditorSelectionChangeEvent) => void) | undefined
			vi.mocked(vscode.window.onDidChangeTextEditorSelection).mockImplementation((cb) => {
				selectionCallback = cb
				return { dispose: vi.fn() }
			})

			const mockEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri(`${mockCwd}/prog.ts`) }),
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(makeTextDocument({ uri: makeUri(`${mockCwd}/prog.ts`) })), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window.onDidChangeVisibleTextEditors).mockReturnValue({ dispose: vi.fn() })
			diffViewProvider.editType = "modify"

			await diffViewProvider.open("prog.ts")

			const activeDiffEditor = diffViewProvider["activeDiffEditor"]
			if (!activeDiffEditor) {
				throw new Error("activeDiffEditor was not set")
			}

			// Programmatic change via editor.selection= (kind undefined) -- e.g. revealDiffLine
			selectionCallback?.({ textEditor: activeDiffEditor, selections: [], kind: undefined })
			expect(diffViewProvider["userTouchedDiffEditor"]).toBe(false)

			// Programmatic change via command (kind=Command)
			selectionCallback?.({
				textEditor: activeDiffEditor,
				selections: [],
				kind: vscode.TextEditorSelectionChangeKind.Command,
			})
			expect(diffViewProvider["userTouchedDiffEditor"]).toBe(false)
		})

		it("open() sets userTouchedDiffEditor when event comes from a fresh editor instance wrapping the same document (stale ref fix)", async () => {
			let selectionCallback: ((event: vscode.TextEditorSelectionChangeEvent) => void) | undefined
			vi.mocked(vscode.window.onDidChangeTextEditorSelection).mockImplementation((cb) => {
				selectionCallback = cb
				return { dispose: vi.fn() }
			})

			const sharedDocument = makeTextDocument({ uri: makeUri(`${mockCwd}/stale.ts`) })
			const originalEditor = makeTextEditor({ document: sharedDocument })
			vi.mocked(vscode.window).visibleTextEditors = [originalEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(originalEditor)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(makeTextDocument({ uri: makeUri(`${mockCwd}/stale.ts`) })), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window.onDidChangeVisibleTextEditors).mockReturnValue({ dispose: vi.fn() })
			diffViewProvider.editType = "modify"

			await diffViewProvider.open("stale.ts")

			// Simulate VS Code giving us a NEW editor object that wraps the same
			// document -- this is the real-world stale reference scenario.
			const freshEditorSameDoc = makeTextEditor({ document: sharedDocument })
			selectionCallback?.({
				textEditor: freshEditorSameDoc,
				selections: [],
				kind: vscode.TextEditorSelectionChangeKind.Mouse,
			})

			expect(diffViewProvider["userTouchedDiffEditor"]).toBe(true)
		})

		it("open() ignores selection events on editors other than the diff editor", async () => {
			let selectionCallback: ((event: vscode.TextEditorSelectionChangeEvent) => void) | undefined
			vi.mocked(vscode.window.onDidChangeTextEditorSelection).mockImplementation((cb) => {
				selectionCallback = cb
				return { dispose: vi.fn() }
			})

			const mockEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri(`${mockCwd}/other.ts`) }),
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(makeTextDocument({ uri: makeUri(`${mockCwd}/other.ts`) })), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window.onDidChangeVisibleTextEditors).mockReturnValue({ dispose: vi.fn() })
			diffViewProvider.editType = "modify"

			await diffViewProvider.open("other.ts")

			// Fire the event with a completely different editor object.
			const unrelatedEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri("/some/other/file.ts") }),
			})
			selectionCallback?.({ textEditor: unrelatedEditor, selections: [], kind: undefined })

			expect(diffViewProvider["userTouchedDiffEditor"]).toBe(false)
		})

		it("revertChanges() closes the file tab even when userTouchedDiffEditor is true (deny ignores diff-touch)", async () => {
			// Asymmetry guard: only saveChanges() passes userTouchedDiffEditor through to
			// keepOrCloseEditedFile(). revertChanges() (deny) must NOT honor a diff-pane
			// touch -- a denied edit on a not-previously-open, document-untouched file
			// should still close the transient tab. This protects the documented intent
			// from accidental regression.
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			vi.mocked(vscode.workspace.applyEdit).mockResolvedValue(true)
			diffViewProvider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			diffViewProvider["closeFileTab"] = closeFileTab
			diffViewProvider["relPath"] = "mock-target-file.ts"
			diffViewProvider["documentWasOpen"] = false
			diffViewProvider["userTouchedDocument"] = false
			// The user clicked inside the diff pane -- but this is a deny, so it must be ignored.
			diffViewProvider["userTouchedDiffEditor"] = true
			diffViewProvider["preEditScrollLine"] = undefined
			diffViewProvider.editType = "modify"
			diffViewProvider.originalContent = "original"
			diffViewProvider["activeDiffEditor"] = buildActiveDiffEditor()

			await diffViewProvider.revertChanges()

			expect(closeFileTab).toHaveBeenCalledWith(mockTargetPath)
			expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
		})
	})

	describe("scroll position precedence in showEditedFileWithoutDisruptingFocus", () => {
		const setupForScroll = (
			lastScrolledSource: "diff" | "targetFile" | undefined,
			diffScrollLine: number | undefined,
			targetFileScrollLine: number | undefined,
			preEditScrollLine: number | undefined,
		) => {
			const mockRevealRange = vi.fn()
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(
				makeTextEditor({ revealRange: mockRevealRange }),
			)
			const userActiveEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri(`${mockCwd}/target.ts`) }),
			})
			vscode.window.activeTextEditor = userActiveEditor
			diffViewProvider["lastScrolledSource"] = lastScrolledSource
			diffViewProvider["diffScrollLine"] = diffScrollLine
			diffViewProvider["targetFileScrollLine"] = targetFileScrollLine
			diffViewProvider["preEditScrollLine"] = preEditScrollLine
			diffViewProvider["documentWasPinned"] = false
			return mockRevealRange
		}

		it("uses diffScrollLine when lastScrolledSource is 'diff'", async () => {
			const mockRevealRange = setupForScroll("diff", 20, 5, 0)

			await diffViewProvider["showEditedFileWithoutDisruptingFocus"](`${mockCwd}/target.ts`)

			expect(mockRevealRange).toHaveBeenCalledWith(
				expect.objectContaining({ start: { line: 20, character: 0 } }),
				vscode.TextEditorRevealType.AtTop,
			)
		})

		it("uses targetFileScrollLine when lastScrolledSource is 'targetFile'", async () => {
			const mockRevealRange = setupForScroll("targetFile", 20, 8, 0)

			await diffViewProvider["showEditedFileWithoutDisruptingFocus"](`${mockCwd}/target.ts`)

			expect(mockRevealRange).toHaveBeenCalledWith(
				expect.objectContaining({ start: { line: 8, character: 0 } }),
				vscode.TextEditorRevealType.AtTop,
			)
		})

		it("falls back to preEditScrollLine when lastScrolledSource is undefined", async () => {
			const mockRevealRange = setupForScroll(undefined, 20, 8, 3)

			await diffViewProvider["showEditedFileWithoutDisruptingFocus"](`${mockCwd}/target.ts`)

			expect(mockRevealRange).toHaveBeenCalledWith(
				expect.objectContaining({ start: { line: 3, character: 0 } }),
				vscode.TextEditorRevealType.AtTop,
			)
		})

		it("does not call revealRange when all scroll sources are undefined", async () => {
			const mockRevealRange = setupForScroll(undefined, undefined, undefined, undefined)

			await diffViewProvider["showEditedFileWithoutDisruptingFocus"](`${mockCwd}/target.ts`)

			expect(mockRevealRange).not.toHaveBeenCalled()
		})

		it("targetFile scroll overrides diff scroll regardless of their values", async () => {
			// lastScrolledSource=targetFile means the user scrolled there AFTER the diff,
			// so targetFileScrollLine must win even when diffScrollLine is higher.
			const mockRevealRange = setupForScroll("targetFile", 100, 2, 0)

			await diffViewProvider["showEditedFileWithoutDisruptingFocus"](`${mockCwd}/target.ts`)

			expect(mockRevealRange).toHaveBeenCalledWith(
				expect.objectContaining({ start: { line: 2, character: 0 } }),
				vscode.TextEditorRevealType.AtTop,
			)
		})
	})

	describe("diffScrollListener wiring in open()", () => {
		const openWithScrollListener = async (relPath: string) => {
			let scrollCallback: ((event: vscode.TextEditorVisibleRangesChangeEvent) => void) | undefined
			vi.mocked(vscode.window.onDidChangeTextEditorVisibleRanges).mockImplementation((cb) => {
				scrollCallback = cb
				return { dispose: vi.fn() }
			})

			const fsPath = `${mockCwd}/${relPath}`
			const mockEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri(fsPath) }),
			})
			vi.mocked(vscode.window).visibleTextEditors = [mockEditor]
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(mockEditor)
			vi.mocked(vscode.workspace.onDidOpenTextDocument).mockImplementation((callback) => {
				setTimeout(() => callback(makeTextDocument({ uri: makeUri(fsPath) })), 0)
				return { dispose: vi.fn() }
			})
			vi.mocked(vscode.window.onDidChangeVisibleTextEditors).mockReturnValue({ dispose: vi.fn() })
			diffViewProvider.editType = "modify"

			await diffViewProvider.open(relPath)
			if (!scrollCallback) {
				throw new Error(
					"onDidChangeTextEditorVisibleRanges mock was not invoked during open() - scroll listener setup changed",
				)
			}
			const activeDiffEditor = diffViewProvider["activeDiffEditor"]
			if (!activeDiffEditor) {
				throw new Error("activeDiffEditor was not set")
			}
			return {
				scrollCallback,
				activeDiffEditor,
				fsPath,
			}
		}

		it("records diffScrollLine and sets lastScrolledSource to 'diff' on diff editor scroll", async () => {
			const { scrollCallback, activeDiffEditor } = await openWithScrollListener("scroll-diff.ts")

			scrollCallback({ textEditor: activeDiffEditor, visibleRanges: [makeRange(42)] })

			expect(diffViewProvider["diffScrollLine"]).toBe(42)
			expect(diffViewProvider["lastScrolledSource"]).toBe("diff")
		})

		it("records targetFileScrollLine and sets lastScrolledSource to 'targetFile' on target file scroll", async () => {
			const { scrollCallback, fsPath } = await openWithScrollListener("scroll-target.ts")

			const targetFileEditor = makeTextEditor({ document: makeTextDocument({ uri: makeUri(fsPath) }) })
			scrollCallback({ textEditor: targetFileEditor, visibleRanges: [makeRange(17)] })

			expect(diffViewProvider["targetFileScrollLine"]).toBe(17)
			expect(diffViewProvider["lastScrolledSource"]).toBe("targetFile")
		})

		it("ignores scroll events from unrelated editors", async () => {
			const { scrollCallback } = await openWithScrollListener("scroll-unrelated.ts")

			const unrelatedEditor = makeTextEditor({
				document: makeTextDocument({ uri: makeUri("/some/other/file.ts") }),
			})
			scrollCallback({ textEditor: unrelatedEditor, visibleRanges: [makeRange(99)] })

			expect(diffViewProvider["diffScrollLine"]).toBeUndefined()
			expect(diffViewProvider["targetFileScrollLine"]).toBeUndefined()
			expect(diffViewProvider["lastScrolledSource"]).toBeUndefined()
		})

		it("lastScrolledSource reflects the most recent scroll between diff and target file", async () => {
			const { scrollCallback, activeDiffEditor, fsPath } = await openWithScrollListener("scroll-recency.ts")

			// First scroll in diff.
			scrollCallback({ textEditor: activeDiffEditor, visibleRanges: [makeRange(10)] })
			expect(diffViewProvider["lastScrolledSource"]).toBe("diff")

			// Then scroll in the target file -- this must win.
			const targetFileEditor = makeTextEditor({ document: makeTextDocument({ uri: makeUri(fsPath) }) })
			scrollCallback({ textEditor: targetFileEditor, visibleRanges: [makeRange(5)] })
			expect(diffViewProvider["lastScrolledSource"]).toBe("targetFile")

			// Back to diff again.
			scrollCallback({ textEditor: activeDiffEditor, visibleRanges: [makeRange(20)] })
			expect(diffViewProvider["lastScrolledSource"]).toBe("diff")
		})
	})

	describe("auto-close settings decision table", () => {
		const mockTargetPath = `${mockCwd}/auto-close-test.ts`

		const buildActiveDiffEditor = () =>
			makeTextEditor({
				document: makeTextDocument({
					uri: makeUri(mockTargetPath),
					getText: vi.fn().mockReturnValue("content"),
					positionAt: vi.fn().mockReturnValue(makePosition()),
				}),
			})

		const setupProvider = (stateOverrides: Record<string, unknown> = {}) => {
			const task = {
				...makeTaskDouble(stateOverrides),
				cwd: mockCwd,
				// S4b follow-up (#44): saveChanges publishes through the guarded write,
				// which resolves the path against task.cwd and consults the task's
				// observation registry - both must be present on this suite's mock task.
				observationRegistry: new ObservationRegistry(),
			} as unknown as Task // the double is partial; cast matches makeTaskDouble's own
			const provider = new DiffViewProvider(mockCwd, task)
			// The preview observation + matching version token let the guarded save
			// proceed so these tests stay focused on the auto-close decision table.
			task.observationRegistry.observe(`${mockTargetPath}`, "v1")
			vi.mocked(computeVersionToken).mockResolvedValue("v1")
			provider["relPath"] = "auto-close-test.ts"
			provider["newContent"] = "content"
			provider["activeDiffEditor"] = buildActiveDiffEditor()
			provider["closeAllDiffViews"] = vi.fn().mockResolvedValue(undefined)
			provider["preEditScrollLine"] = undefined
			return provider
		}

		it("already-open file is never auto-closed regardless of settings", async () => {
			const provider = setupProvider({ autoCloseZooOpenedFiles: true })
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			provider["closeFileTab"] = closeFileTab
			provider["documentWasOpen"] = true
			provider["userTouchedDocument"] = false
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())

			await provider.saveChanges(false)

			expect(closeFileTab).not.toHaveBeenCalled()
		})

		it("transient tab is kept when autoCloseZooOpenedFiles is false", async () => {
			const provider = setupProvider({ autoCloseZooOpenedFiles: false })
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			provider["closeFileTab"] = closeFileTab
			provider["documentWasOpen"] = false
			provider["userTouchedDocument"] = false
			provider["userTouchedDiffEditor"] = false
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())

			await provider.saveChanges(false)

			expect(closeFileTab).not.toHaveBeenCalled()
			expect(vscode.window.showTextDocument).toHaveBeenCalled()
		})

		it("transient tab is kept by default when autoCloseZooOpenedFiles is unset (opt-in)", async () => {
			// Empty state -> autoCloseZooOpenedFiles is undefined and falls back to the
			// centralized default (false), so an untouched transient tab is kept.
			const provider = setupProvider({})
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			provider["closeFileTab"] = closeFileTab
			provider["documentWasOpen"] = false
			provider["userTouchedDocument"] = false
			provider["userTouchedDiffEditor"] = false
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())

			await provider.saveChanges(false)

			expect(closeFileTab).not.toHaveBeenCalled()
			expect(vscode.window.showTextDocument).toHaveBeenCalled()
		})

		it("transient tab is closed when autoCloseZooOpenedFiles is true", async () => {
			const provider = setupProvider({ autoCloseZooOpenedFiles: true })
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			provider["closeFileTab"] = closeFileTab
			provider["documentWasOpen"] = false
			provider["userTouchedDocument"] = false
			provider["userTouchedDiffEditor"] = false

			await provider.saveChanges(false)

			expect(closeFileTab).toHaveBeenCalledWith(mockTargetPath)
		})

		it("touched tab is kept by default (autoCloseZooOpenedFilesAfterUserEdited unset)", async () => {
			const provider = setupProvider({})
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			provider["closeFileTab"] = closeFileTab
			provider["documentWasOpen"] = false
			provider["userTouchedDocument"] = true
			provider["userTouchedDiffEditor"] = false
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())

			await provider.saveChanges(false)

			expect(closeFileTab).not.toHaveBeenCalled()
		})

		it("touched tab is closed when autoCloseZooOpenedFilesAfterUserEdited is true", async () => {
			// The after-edit override only closes when the base auto-close is also
			// enabled, so set both (the base default is now opt-in/false).
			const provider = setupProvider({
				autoCloseZooOpenedFiles: true,
				autoCloseZooOpenedFilesAfterUserEdited: true,
			})
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			provider["closeFileTab"] = closeFileTab
			provider["documentWasOpen"] = false
			provider["userTouchedDocument"] = true
			provider["userTouchedDiffEditor"] = false

			await provider.saveChanges(false)

			expect(closeFileTab).toHaveBeenCalledWith(mockTargetPath)
		})

		it("touched tab is kept when autoCloseZooOpenedFilesAfterUserEdited is true but autoCloseZooOpenedFiles is false", async () => {
			// The after-edit override is a refinement of the base auto-close, so it
			// has no effect when autoCloseZooOpenedFiles is disabled.
			const provider = setupProvider({
				autoCloseZooOpenedFiles: false,
				autoCloseZooOpenedFilesAfterUserEdited: true,
			})
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			provider["closeFileTab"] = closeFileTab
			provider["documentWasOpen"] = false
			provider["userTouchedDocument"] = true
			provider["userTouchedDiffEditor"] = false
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())

			await provider.saveChanges(false)

			expect(closeFileTab).not.toHaveBeenCalled()
			expect(vscode.window.showTextDocument).toHaveBeenCalled()
		})

		it("new file tab is closed when autoCloseZooOpenedNewFiles is true (accept path)", async () => {
			const provider = setupProvider({ autoCloseZooOpenedNewFiles: true })
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			provider["closeFileTab"] = closeFileTab
			provider["documentWasOpen"] = false
			provider["userTouchedDocument"] = false
			provider["userTouchedDiffEditor"] = false
			provider.editType = "create"

			await provider.saveChanges(false)

			expect(closeFileTab).toHaveBeenCalledWith(mockTargetPath)
		})

		it("new file tab follows transient-tab rule when autoCloseZooOpenedNewFiles is false and autoCloseZooOpenedFiles is also false", async () => {
			// autoCloseZooOpenedNewFiles=false means the new-file fast-path is skipped;
			// the file then falls through to the normal transient-tab rule.
			// With autoCloseZooOpenedFiles=false the tab should be kept.
			const provider = setupProvider({
				autoCloseZooOpenedNewFiles: false,
				autoCloseZooOpenedFiles: false,
			})
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			provider["closeFileTab"] = closeFileTab
			provider["documentWasOpen"] = false
			provider["userTouchedDocument"] = false
			provider["userTouchedDiffEditor"] = false
			provider.editType = "create"
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())

			await provider.saveChanges(false)

			expect(closeFileTab).not.toHaveBeenCalled()
			expect(vscode.window.showTextDocument).toHaveBeenCalled()
		})

		it("defaults keep the transient tab open when all settings are unset", async () => {
			// No auto-close settings in state: auto-closing is opt-in, so an
			// untouched transient tab is kept and re-shown (long-standing behavior).
			const provider = setupProvider({})
			const closeFileTab = vi.fn().mockResolvedValue(undefined)
			provider["closeFileTab"] = closeFileTab
			provider["documentWasOpen"] = false
			provider["userTouchedDocument"] = false
			provider["userTouchedDiffEditor"] = false
			vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor())

			await provider.saveChanges(false)

			expect(closeFileTab).not.toHaveBeenCalled()
			expect(vscode.window.showTextDocument).toHaveBeenCalled()
		})
	})
})
