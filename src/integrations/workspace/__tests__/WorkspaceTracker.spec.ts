import type { Mock } from "vitest"
import * as vscode from "vscode"
import WorkspaceTracker from "../WorkspaceTracker"
import { ClineProvider } from "../../../core/webview/ClineProvider"
import { listFiles } from "../../../services/glob/list-files"
import { getTaskCwdPath, getWorkspacePath } from "../../../utils/path"

// Mock functions - must be defined before vitest.mock calls
const mockOnDidCreate = vitest.fn()
const mockOnDidDelete = vitest.fn()
const mockDispose = vitest.fn()

// Store registered tab change callback
let registeredTabChangeCallback: (() => Promise<void>) | null = null
let registeredActiveEditorCallback: (() => void) | null = null

// Mock workspace path
vitest.mock("../../../utils/path", () => ({
	getWorkspacePath: vitest.fn().mockReturnValue("/test/workspace"),
	getTaskCwdPath: vitest.fn().mockReturnValue("/anchor/dir"),
	toRelativePath: vitest.fn(function (path, cwd) {
		// Handle both Windows and POSIX paths by using path.relative
		const relativePath = require("path").relative(cwd, path)
		// Convert to forward slashes for consistency
		const normalizedPath = relativePath.replace(/\\/g, "/")
		// Add trailing slash if original path had one
		return path.endsWith("/") ? normalizedPath + "/" : normalizedPath
	}),
}))

// Mock watcher - must be defined after mockDispose but before vitest.mock("vscode")
const mockWatcher = {
	onDidCreate: mockOnDidCreate.mockReturnValue({ dispose: mockDispose }),
	onDidDelete: mockOnDidDelete.mockReturnValue({ dispose: mockDispose }),
	dispose: mockDispose,
}

// Mock vscode
vitest.mock("vscode", () => ({
	window: {
		tabGroups: {
			onDidChangeTabs: vitest.fn(function (callback) {
				registeredTabChangeCallback = callback
				return { dispose: mockDispose }
			}),
			all: [],
		},
		onDidChangeActiveTextEditor: vitest.fn(function (callback) {
			registeredActiveEditorCallback = callback
			return { dispose: vitest.fn() }
		}),
	},
	workspace: {
		workspaceFolders: [
			{
				uri: { fsPath: "/test/workspace" },
				name: "test",
				index: 0,
			},
		],
		createFileSystemWatcher: vitest.fn(function () {
			return mockWatcher
		}),
		fs: {
			stat: vitest.fn().mockResolvedValue({ type: 1 }), // FileType.File = 1
		},
	},
	FileType: { File: 1, Directory: 2 },
	TabInputText: class MockTabInputText {},
}))

vitest.mock("../../../services/glob/list-files", () => ({
	listFiles: vitest.fn(),
}))

describe("WorkspaceTracker", () => {
	let workspaceTracker: WorkspaceTracker
	let mockProvider: ClineProvider

	beforeEach(() => {
		vitest.clearAllMocks()
		vitest.useFakeTimers()

		// Reset all mock implementations
		registeredTabChangeCallback = null
		registeredActiveEditorCallback = null

		// Reset workspace path mock
		;(getWorkspacePath as Mock).mockReturnValue("/test/workspace")

		// Create provider mock. getCurrentTask returns undefined: no task is
		// open in these tests, so the tracker falls back to the live anchor.
		mockProvider = {
			postMessageToWebview: vitest.fn().mockResolvedValue(undefined),
			getCurrentTask: vitest.fn().mockReturnValue(undefined),
		} as unknown as ClineProvider & { postMessageToWebview: Mock }

		// Create tracker instance
		workspaceTracker = new WorkspaceTracker(mockProvider)

		// Ensure the tab change callback was registered
		expect(registeredTabChangeCallback).not.toBeNull()
	})

	afterEach(() => {
		workspaceTracker.dispose()
		vitest.runOnlyPendingTimers()
		vitest.useRealTimers()
	})

	it("should initialize with workspace files", async () => {
		const mockFiles = [["/test/workspace/file1.ts", "/test/workspace/file2.ts"], false]
		;(listFiles as Mock).mockResolvedValue(mockFiles)

		await workspaceTracker.initializeFilePaths()
		vitest.runAllTimers()

		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "workspaceUpdated",
			filePaths: expect.arrayContaining(["file1.ts", "file2.ts"]),
			openedTabs: [],
		})
		expect((mockProvider.postMessageToWebview as Mock).mock.calls[0][0].filePaths).toHaveLength(2)
	})

	it("should handle file creation events", async () => {
		// Get the creation callback and call it
		const [[callback]] = mockOnDidCreate.mock.calls
		await callback({ fsPath: "/test/workspace/newfile.ts" })
		vitest.runAllTimers()

		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "workspaceUpdated",
			filePaths: ["newfile.ts"],
			openedTabs: [],
		})
	})

	it("should handle file deletion events", async () => {
		// First add a file
		const [[createCallback]] = mockOnDidCreate.mock.calls
		await createCallback({ fsPath: "/test/workspace/file.ts" })
		vitest.runAllTimers()

		// Then delete it
		const [[deleteCallback]] = mockOnDidDelete.mock.calls
		await deleteCallback({ fsPath: "/test/workspace/file.ts" })
		vitest.runAllTimers()

		// The last call should have empty filePaths
		expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "workspaceUpdated",
			filePaths: [],
			openedTabs: [],
		})
	})

	it("should handle directory paths correctly", async () => {
		// Mock stat to return directory type
		;(vscode.workspace.fs.stat as Mock).mockResolvedValueOnce({ type: 2 }) // FileType.Directory = 2

		const [[callback]] = mockOnDidCreate.mock.calls
		await callback({ fsPath: "/test/workspace/newdir" })
		vitest.runAllTimers()

		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "workspaceUpdated",
			filePaths: expect.arrayContaining(["newdir"]),
			openedTabs: [],
		})
		const lastCall = (mockProvider.postMessageToWebview as Mock).mock.calls.slice(-1)[0]
		expect(lastCall[0].filePaths).toHaveLength(1)
	})

	it("should respect file limits", async () => {
		// Create array of unique file paths for initial load
		const files = Array.from({ length: 1001 }, (_, i) => `/test/workspace/file${i}.ts`)
		;(listFiles as Mock).mockResolvedValue([files, false])

		await workspaceTracker.initializeFilePaths()
		vitest.runAllTimers()

		// Should only have 1000 files initially
		const expectedFiles = Array.from({ length: 1000 }, (_, i) => `file${i}.ts`).sort()
		const calls = (mockProvider.postMessageToWebview as Mock).mock.calls

		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "workspaceUpdated",
			filePaths: expect.arrayContaining(expectedFiles),
			openedTabs: [],
		})
		expect(calls[0][0].filePaths).toHaveLength(1000)

		// Should allow adding up to 2000 total files
		const [[callback]] = mockOnDidCreate.mock.calls
		for (let i = 0; i < 1000; i++) {
			await callback({ fsPath: `/test/workspace/extra${i}.ts` })
		}
		vitest.runAllTimers()

		const lastCall = (mockProvider.postMessageToWebview as Mock).mock.calls.slice(-1)[0]
		expect(lastCall[0].filePaths).toHaveLength(2000)

		// Adding one more file beyond 2000 should not increase the count
		await callback({ fsPath: "/test/workspace/toomany.ts" })
		vitest.runAllTimers()

		const finalCall = (mockProvider.postMessageToWebview as Mock).mock.calls.slice(-1)[0]
		expect(finalCall[0].filePaths).toHaveLength(2000)
	})

	it("should clean up watchers and timers on dispose", () => {
		// Set up updateTimer
		const [[callback]] = mockOnDidCreate.mock.calls
		callback({ fsPath: "/test/workspace/file.ts" })

		workspaceTracker.dispose()
		expect(mockDispose).toHaveBeenCalled()
		vitest.runAllTimers() // Ensure any pending timers are cleared

		// No more updates should happen after dispose
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("should handle workspace path changes when tabs change", async () => {
		expect(registeredTabChangeCallback).not.toBeNull()

		// Set initial workspace path and create tracker
		;(getWorkspacePath as Mock).mockReturnValue("/test/workspace")
		workspaceTracker = new WorkspaceTracker(mockProvider)

		// Clear any initialization calls
		vitest.clearAllMocks()

		// Mock listFiles to return some files
		const mockFiles = [["/test/new-workspace/file1.ts"], false]
		;(listFiles as Mock).mockResolvedValue(mockFiles)

		// Change workspace path
		;(getWorkspacePath as Mock).mockReturnValue("/test/new-workspace")

		// Simulate tab change event
		await registeredTabChangeCallback!()

		// Run the debounce timer for workspaceDidReset
		vitest.advanceTimersByTime(300)

		// Should clear file paths and reset workspace
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "workspaceUpdated",
			filePaths: [],
			openedTabs: [],
		})

		// Run all remaining timers to complete initialization
		await Promise.resolve() // Wait for initializeFilePaths to complete
		vitest.runAllTimers()

		// Should initialize file paths for new workspace
		expect(listFiles).toHaveBeenCalledWith("/test/new-workspace", true, 1000)
		vitest.runAllTimers()
	})

	it("should catch workspace reinitialization failures after a path change", async () => {
		const initializationError = new Error("workspace scan failed")
		const consoleErrorSpy = vitest.spyOn(console, "error").mockImplementation(() => undefined)
		;(listFiles as Mock).mockRejectedValue(initializationError)
		;(getWorkspacePath as Mock).mockReturnValue("/test/new-workspace")

		await registeredTabChangeCallback!()
		await vitest.advanceTimersByTimeAsync(300)

		expect(consoleErrorSpy).toHaveBeenCalledWith(
			"[WorkspaceTracker] Failed to reset workspace:",
			initializationError,
		)
		consoleErrorSpy.mockRestore()
	})

	it("should not update file paths if workspace changes during initialization", async () => {
		// Setup initial workspace path
		;(getWorkspacePath as Mock).mockReturnValue("/test/workspace")
		workspaceTracker = new WorkspaceTracker(mockProvider)

		// Clear any initialization calls
		vitest.clearAllMocks()
		;(mockProvider.postMessageToWebview as Mock).mockClear()

		// Create a promise to control listFiles timing
		let resolveListFiles: (value: [string[], boolean]) => void
		const listFilesPromise = new Promise<[string[], boolean]>((resolve) => {
			resolveListFiles = resolve
		})

		// Setup listFiles to use our controlled promise
		;(listFiles as Mock).mockImplementation(function () {
			// Change workspace path before listFiles resolves
			;(getWorkspacePath as Mock).mockReturnValue("/test/changed-workspace")
			return listFilesPromise
		})

		// Start initialization
		const initPromise = workspaceTracker.initializeFilePaths()

		// Resolve listFiles after workspace path change
		resolveListFiles!([["/test/workspace/file1.ts", "/test/workspace/file2.ts"], false])

		// Wait for initialization to complete
		await initPromise
		vitest.runAllTimers()

		// Should not update file paths because workspace changed during initialization
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "workspaceUpdated",
				openedTabs: [],
			}),
		)

		// Extract the actual file paths to verify format
		const actualFilePaths = (mockProvider.postMessageToWebview as Mock).mock.calls[0][0].filePaths

		// Verify file path array length
		expect(actualFilePaths).toHaveLength(2)

		// Verify file paths contain the expected file names regardless of platform specifics
		expect(actualFilePaths.every((path: string) => path.includes("file1.ts") || path.includes("file2.ts"))).toBe(
			true,
		)
	})

	it("should clear resetTimer when calling workspaceDidReset multiple times", async () => {
		expect(registeredTabChangeCallback).not.toBeNull()

		// Set initial workspace path
		;(getWorkspacePath as Mock).mockReturnValue("/test/workspace")

		// Create tracker instance to set initial prevWorkSpacePath
		workspaceTracker = new WorkspaceTracker(mockProvider)

		// Change workspace path to trigger update
		;(getWorkspacePath as Mock).mockReturnValue("/test/new-workspace")

		// Call workspaceDidReset through tab change event
		await registeredTabChangeCallback!()

		// Call again before timer completes
		await registeredTabChangeCallback!()

		// Advance timer
		vitest.advanceTimersByTime(300)

		// Should only have one call to postMessageToWebview
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "workspaceUpdated",
			filePaths: [],
			openedTabs: [],
		})
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledTimes(1)
	})

	it("should handle dispose with active resetTimer", async () => {
		expect(registeredTabChangeCallback).not.toBeNull()

		// Mock workspace path change to trigger resetTimer
		;(getWorkspacePath as Mock).mockReturnValueOnce("/test/workspace").mockReturnValueOnce("/test/new-workspace")

		// Trigger resetTimer
		await registeredTabChangeCallback!()

		// Dispose before timer completes
		workspaceTracker.dispose()

		// Advance timer
		vitest.advanceTimersByTime(300)

		// Should have called dispose on all disposables
		expect(mockDispose).toHaveBeenCalled()

		// No postMessage should be called after dispose
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	// Issue #1271: without a workspace root there is no root to cut tab paths
	// against. Mention values must be relative to the task anchor so
	// parseMentions resolves them back to the open files.
	it("cuts opened-tab mention values against the task anchor without a workspace", async () => {
		const TabInputText = (vscode as unknown as { TabInputText: new () => object }).TabInputText
		const makeTab = (fsPath: string, isActive: boolean) => ({
			label: fsPath.split("/").pop() ?? "",
			isActive,
			input: Object.assign(new TabInputText(), { uri: { fsPath, scheme: "file" } }),
		})

		;(getWorkspacePath as Mock).mockReturnValue("")
		;(getTaskCwdPath as Mock).mockReturnValue("/anchor/dir")
		const tabGroupsMock = vscode.window.tabGroups as unknown as { all: unknown }
		const previousTabs = tabGroupsMock.all
		tabGroupsMock.all = [{ tabs: [makeTab("/anchor/dir/a.ts", true), makeTab("/elsewhere/b.ts", false)] }]

		try {
			await registeredTabChangeCallback!()
			vitest.runAllTimers()

			const calls = (mockProvider.postMessageToWebview as Mock).mock.calls
			const posted = calls.map((call) => call[0]).find((message) => message.openedTabs?.length === 2)
			expect(posted).toBeDefined()
			expect(posted.openedTabs.map((tab: { path: string }) => tab.path)).toEqual(["a.ts", "../../elsewhere/b.ts"])
		} finally {
			tabGroupsMock.all = previousTabs
		}
	})

	// Review round 2: a session that starts without a workspace keeps
	// prevWorkSpacePath equal to cwd, so tab changes take workspaceDidUpdate,
	// not workspaceDidReset. Directory scanning stays off, but every tab
	// update must still publish the opened tabs (cut against the task
	// anchor) with an empty file list, or the webview never sees any tabs.
	it("publishes opened tabs on repeated tab updates without a workspace", async () => {
		const TabInputText = (vscode as unknown as { TabInputText: new () => object }).TabInputText
		const makeTab = (fsPath: string, isActive: boolean) => ({
			label: fsPath.split("/").pop() ?? "",
			isActive,
			input: Object.assign(new TabInputText(), { uri: { fsPath, scheme: "file" } }),
		})

		// Rootless from construction: prevWorkSpacePath and cwd are both empty.
		;(getWorkspacePath as Mock).mockReturnValue("")
		;(getTaskCwdPath as Mock).mockReturnValue("/anchor/dir")
		workspaceTracker = new WorkspaceTracker(mockProvider)
		const tabGroupsMock = vscode.window.tabGroups as unknown as { all: unknown }
		const previousTabs = tabGroupsMock.all
		tabGroupsMock.all = [{ tabs: [makeTab("/anchor/dir/a.ts", true)] }]

		try {
			await registeredTabChangeCallback!()
			vitest.runAllTimers()

			expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
				type: "workspaceUpdated",
				filePaths: [],
				openedTabs: [{ label: "a.ts", isActive: true, path: "a.ts" }],
			})

			// A second tab change publishes again.
			tabGroupsMock.all = [{ tabs: [makeTab("/anchor/dir/b.ts", true)] }]
			await registeredTabChangeCallback!()
			vitest.runAllTimers()

			expect(mockProvider.postMessageToWebview).toHaveBeenLastCalledWith({
				type: "workspaceUpdated",
				filePaths: [],
				openedTabs: [{ label: "b.ts", isActive: true, path: "b.ts" }],
			})
		} finally {
			tabGroupsMock.all = previousTabs
		}
	})

	// Review round: the task keeps the anchor it computed at construction
	// (Task.workspacePath) and parseMentions resolves against it. If the
	// active editor moves after task start, recomputing getTaskCwdPath()
	// per publish would cut tab values against the NEW directory while the
	// resolver still joins them to the stored anchor - the offered mention
	// would resolve to a different file. The tracker must cut against the
	// task's stored anchor.
	it("cuts tab values against the task's stored anchor when the editor moves after task start", async () => {
		const TabInputText = (vscode as unknown as { TabInputText: new () => object }).TabInputText
		const makeTab = (fsPath: string, isActive: boolean) => ({
			label: fsPath.split("/").pop() ?? "",
			isActive,
			input: Object.assign(new TabInputText(), { uri: { fsPath, scheme: "file" } }),
		})

		// Rootless session. The task stored /anchor/dir at construction; the
		// active editor now sits in /new/dir, so a live getTaskCwdPath() call
		// would return the NEW directory.
		;(getWorkspacePath as Mock).mockReturnValue("")
		;(getTaskCwdPath as Mock).mockReturnValue("/new/dir")
		const anchoredProvider = {
			postMessageToWebview: vitest.fn().mockResolvedValue(undefined),
			getCurrentTask: vitest.fn(() => ({ cwd: "/anchor/dir" })),
		} as unknown as ClineProvider & { postMessageToWebview: Mock; getCurrentTask: Mock }
		workspaceTracker = new WorkspaceTracker(anchoredProvider)

		const tabGroupsMock = vscode.window.tabGroups as unknown as { all: unknown }
		const previousTabs = tabGroupsMock.all
		tabGroupsMock.all = [{ tabs: [makeTab("/new/dir/a.ts", true)] }]

		try {
			await registeredTabChangeCallback!()
			vitest.runAllTimers()

			// The value must resolve back under the STORED anchor:
			// path.relative("/anchor/dir", "/new/dir/a.ts") = "../../new/dir/a.ts".
			// Cutting against the live editor dir would offer "a.ts", which the
			// resolver joins to /anchor/dir/a.ts - a different file.
			expect(anchoredProvider.postMessageToWebview).toHaveBeenCalledWith({
				type: "workspaceUpdated",
				filePaths: [],
				openedTabs: [{ label: "a.ts", isActive: true, path: "../../new/dir/a.ts" }],
			})
			// The stored anchor was consulted, not just the live recompute.
			expect(anchoredProvider.getCurrentTask).toHaveBeenCalled()
		} finally {
			tabGroupsMock.all = previousTabs
		}
	})

	// Review round 4: a task activation (start or history resume) must
	// republish the offered tab values. Values published before a task
	// existed were cut against the live anchor; a resumed task stores the
	// workspacePath from its history item, which can differ. The webview
	// keeps the last values until the next workspaceUpdated message, so
	// the provider calls publishOpenedTabs() when a task becomes current.
	it("republishes tab values against the resumed task's stored anchor after activation", async () => {
		const TabInputText = (vscode as unknown as { TabInputText: new () => object }).TabInputText
		const makeTab = (fsPath: string, isActive: boolean) => ({
			label: fsPath.split("/").pop() ?? "",
			isActive,
			input: Object.assign(new TabInputText(), { uri: { fsPath, scheme: "file" } }),
		})

		// Rootless session, no task yet: a tab event publishes values cut
		// against the live anchor (/live/dir).
		;(getWorkspacePath as Mock).mockReturnValue("")
		;(getTaskCwdPath as Mock).mockReturnValue("/live/dir")
		let currentTask: { cwd: string } | undefined = undefined
		const resumingProvider = {
			postMessageToWebview: vitest.fn().mockResolvedValue(undefined),
			getCurrentTask: vitest.fn(() => currentTask),
		} as unknown as ClineProvider & { postMessageToWebview: Mock; getCurrentTask: Mock }
		workspaceTracker = new WorkspaceTracker(resumingProvider)

		const tabGroupsMock = vscode.window.tabGroups as unknown as { all: unknown }
		const previousTabs = tabGroupsMock.all
		tabGroupsMock.all = [{ tabs: [makeTab("/live/dir/a.ts", true)] }]

		try {
			// Pre-task publish: cut against the live anchor.
			await registeredTabChangeCallback!()
			vitest.runAllTimers()
			expect(resumingProvider.postMessageToWebview).toHaveBeenLastCalledWith({
				type: "workspaceUpdated",
				filePaths: [],
				openedTabs: [{ label: "a.ts", isActive: true, path: "a.ts" }],
			})

			// The task resumes from history with a stored anchor /anchor/dir.
			// No tab or file event fires; the provider reports the activation.
			currentTask = { cwd: "/anchor/dir" }
			workspaceTracker.publishOpenedTabs()
			vitest.runAllTimers()

			// The republish cuts against the STORED anchor, not the live one:
			// path.relative("/anchor/dir", "/live/dir/a.ts"). Offered as
			// @/../../live/dir/a.ts the mention resolves back to the open file
			// under the anchor the resolver joins it to.
			expect(resumingProvider.postMessageToWebview).toHaveBeenLastCalledWith({
				type: "workspaceUpdated",
				filePaths: [],
				openedTabs: [{ label: "a.ts", isActive: true, path: "../../live/dir/a.ts" }],
			})
			expect(resumingProvider.getCurrentTask).toHaveBeenCalled()
		} finally {
			tabGroupsMock.all = previousTabs
		}
	})

	// Round 5 (9808): launch with no folder must still publish opened tabs.
	it("publishes opened tabs at launch without a workspace", async () => {
		const TabInputText = (vscode as unknown as { TabInputText: new () => object }).TabInputText
		const makeTab = (fsPath: string, scheme = "file") => ({
			label: fsPath.split("/").pop() ?? "",
			isActive: true,
			input: Object.assign(new TabInputText(), { uri: { fsPath, scheme } }),
		})
		;(getWorkspacePath as Mock).mockReturnValue("")
		;(getTaskCwdPath as Mock).mockReturnValue("/anchor/dir")
		const launchProvider = {
			postMessageToWebview: vitest.fn().mockResolvedValue(undefined),
			getCurrentTask: vitest.fn().mockReturnValue(undefined),
			cwd: "",
		} as unknown as ClineProvider & { postMessageToWebview: Mock }
		workspaceTracker = new WorkspaceTracker(launchProvider)
		const tabGroupsMock = vscode.window.tabGroups as unknown as { all: unknown }
		const previousTabs = tabGroupsMock.all
		tabGroupsMock.all = [{ tabs: [makeTab("/anchor/dir/a.ts")] }]
		try {
			await workspaceTracker.initializeFilePaths()
			vitest.runAllTimers()
			expect(launchProvider.postMessageToWebview).toHaveBeenCalledWith({
				type: "workspaceUpdated",
				filePaths: [],
				openedTabs: [{ label: "a.ts", isActive: true, path: "a.ts" }],
			})
		} finally {
			tabGroupsMock.all = previousTabs
		}
	})

	// Round 5 (9821): active-editor change without a tab event republishes pre-task.
	it("republishes on active-editor change before a task exists", async () => {
		const TabInputText = (vscode as unknown as { TabInputText: new () => object }).TabInputText
		const makeTab = (fsPath: string) => ({
			label: fsPath.split("/").pop() ?? "",
			isActive: true,
			input: Object.assign(new TabInputText(), { uri: { fsPath, scheme: "file" } }),
		})
		;(getWorkspacePath as Mock).mockReturnValue("")
		;(getTaskCwdPath as Mock).mockReturnValue("/anchor/dir")
		const focusProvider = {
			postMessageToWebview: vitest.fn().mockResolvedValue(undefined),
			getCurrentTask: vitest.fn().mockReturnValue(undefined),
			cwd: "",
		} as unknown as ClineProvider & { postMessageToWebview: Mock }
		workspaceTracker = new WorkspaceTracker(focusProvider)
		const tabGroupsMock = vscode.window.tabGroups as unknown as { all: unknown }
		const previousTabs = tabGroupsMock.all
		tabGroupsMock.all = [{ tabs: [makeTab("/anchor/dir/b.ts")] }]
		try {
			expect(registeredActiveEditorCallback).not.toBeNull()
			registeredActiveEditorCallback!()
			vitest.runAllTimers()
			expect(focusProvider.postMessageToWebview).toHaveBeenCalledWith({
				type: "workspaceUpdated",
				filePaths: [],
				openedTabs: [{ label: "b.ts", isActive: true, path: "b.ts" }],
			})
		} finally {
			tabGroupsMock.all = previousTabs
		}
	})

	// Round 5 (9903): workspace-open priority over a differing task cwd.
	it("cuts against the workspace when open even if task cwd differs", async () => {
		const TabInputText = (vscode as unknown as { TabInputText: new () => object }).TabInputText
		const makeTab = (fsPath: string) => ({
			label: fsPath.split("/").pop() ?? "",
			isActive: true,
			input: Object.assign(new TabInputText(), { uri: { fsPath, scheme: "file" as const } }),
		})
		;(getWorkspacePath as Mock).mockReturnValue("/test/workspace")
		const priorityProvider = {
			postMessageToWebview: vitest.fn().mockResolvedValue(undefined),
			getCurrentTask: vitest.fn(() => ({ cwd: "/task/anchor" })),
			cwd: "/test/workspace",
		} as unknown as ClineProvider & { postMessageToWebview: Mock }
		workspaceTracker = new WorkspaceTracker(priorityProvider)
		const tabGroupsMock = vscode.window.tabGroups as unknown as { all: unknown }
		const previousTabs = tabGroupsMock.all
		tabGroupsMock.all = [{ tabs: [makeTab("/test/workspace/a.ts")] }]
		try {
			workspaceTracker.publishOpenedTabs()
			vitest.runAllTimers()
			// this.cwd wins: "a.ts". If `this.cwd ||` were removed, the value
			// would be "../../test/workspace/a.ts" against /task/anchor.
			expect(priorityProvider.postMessageToWebview).toHaveBeenCalledWith({
				type: "workspaceUpdated",
				filePaths: expect.any(Array),
				openedTabs: [{ label: "a.ts", isActive: true, path: "a.ts" }],
			})
		} finally {
			tabGroupsMock.all = previousTabs
		}
	})

	// Round 5 (9959): untitled/non-file tabs are never offered.
	it("excludes untitled tabs from opened-tab values", async () => {
		const TabInputText = (vscode as unknown as { TabInputText: new () => object }).TabInputText
		const makeTab = (fsPath: string, scheme: string, isActive: boolean) => ({
			label: fsPath.split("/").pop() ?? "",
			isActive,
			input: Object.assign(new TabInputText(), { uri: { fsPath, scheme } }),
		})
		;(getWorkspacePath as Mock).mockReturnValue("")
		;(getTaskCwdPath as Mock).mockReturnValue("/anchor/dir")
		const schemeProvider = {
			postMessageToWebview: vitest.fn().mockResolvedValue(undefined),
			getCurrentTask: vitest.fn().mockReturnValue(undefined),
			cwd: "",
		} as unknown as ClineProvider & { postMessageToWebview: Mock }
		workspaceTracker = new WorkspaceTracker(schemeProvider)
		const tabGroupsMock = vscode.window.tabGroups as unknown as { all: unknown }
		const previousTabs = tabGroupsMock.all
		tabGroupsMock.all = [
			{ tabs: [makeTab("/anchor/dir/a.ts", "file", true), makeTab("untitled:Untitled-1", "untitled", false)] },
		]
		try {
			workspaceTracker.publishOpenedTabs()
			vitest.runAllTimers()
			const calls = (schemeProvider.postMessageToWebview as Mock).mock.calls
			const posted = calls.map((call) => call[0]).find((m) => m.openedTabs?.length === 1)
			expect(posted.openedTabs).toStrictEqual([{ label: "a.ts", isActive: true, path: "a.ts" }])
		} finally {
			tabGroupsMock.all = previousTabs
		}
	})
})
