// npx vitest run core/tools/__tests__/applyPatchTool.execute.spec.ts

import type { MockedFunction } from "vitest"

import { fileExistsAtPath } from "../../../utils/fs"
import { isPathOutsideWorkspace } from "../../../utils/pathUtils"
import path from "path"
import * as fsPromises from "fs/promises"
import type { Task } from "../../task/Task"
import { ObservationRegistry } from "../../task/observationRegistry"
import { ApplyPatchTool } from "../ApplyPatchTool"

// The vi.mock factory exposes the fs/promises functions under a `default`
// property (matching the SUT's default import), which the static module type
// does not declare; cast once at this boundary rather than at each call site.
const mockedFsPromises = vi.mocked(
	fsPromises as unknown as {
		default: {
			stat: ReturnType<typeof vi.fn>
			unlink: MockedFunction<typeof fsPromises.unlink>
		}
	},
)

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn().mockResolvedValue("original file content\n"),
		// Stable on-disk version for the S2 self-read observation (the hunk
		// read now stats before and after; equal tokens record the observe).
		stat: vi.fn().mockResolvedValue({
			dev: 7n,
			ino: 4242n,
			size: 1234n,
			mtimeNs: 1_700_000_000_123_456_789n,
			ctimeNs: 1_700_000_000_789_999_999n,
		}),
		unlink: vi.fn().mockResolvedValue(undefined),
	},
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockResolvedValue(true),
}))

vi.mock("../../../utils/pathUtils", () => ({
	isPathOutsideWorkspace: vi.fn().mockReturnValue(false),
}))

describe("ApplyPatchTool.execute - delete file success path", () => {
	const mockedFileExistsAtPath = fileExistsAtPath as MockedFunction<typeof fileExistsAtPath>
	const mockedIsPathOutsideWorkspace = isPathOutsideWorkspace as MockedFunction<typeof isPathOutsideWorkspace>

	let tool: ApplyPatchTool
	let mockTask: Pick<
		Task,
		| "cwd"
		| "consecutiveMistakeCount"
		| "recordToolUsage"
		| "recordToolError"
		| "rooIgnoreController"
		| "rooProtectedController"
		| "say"
		| "processQueuedMessages"
		| "didEditFile"
		| "observationRegistry"
	>
	let mockAskApproval: MockedFunction<(...args: unknown[]) => Promise<boolean>>
	let mockHandleError: MockedFunction<(...args: unknown[]) => Promise<void>>
	let mockPushToolResult: MockedFunction<(...args: unknown[]) => void>

	beforeEach(() => {
		vi.clearAllMocks()

		mockedFileExistsAtPath.mockResolvedValue(true)
		mockedIsPathOutsideWorkspace.mockReturnValue(false)

		mockTask = {
			cwd: "/workspace/project",
			consecutiveMistakeCount: 0,
			observationRegistry: new ObservationRegistry(),
			recordToolUsage: vi.fn(),
			recordToolError: vi.fn(),
			rooIgnoreController: {
				validateAccess: vi.fn().mockReturnValue(true),
			} as unknown as Task["rooIgnoreController"],
			rooProtectedController: {
				isWriteProtected: vi.fn().mockReturnValue(false),
			} as unknown as Task["rooProtectedController"],
			say: vi.fn().mockResolvedValue(undefined),
			processQueuedMessages: vi.fn(),
			didEditFile: false,
		}

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockHandleError = vi.fn().mockResolvedValue(undefined)
		mockPushToolResult = vi.fn()

		tool = new ApplyPatchTool()
	})

	it("deletes the file and records no local tool usage on success", async () => {
		const patch = `*** Begin Patch
*** Delete File: src/obsolete.ts
*** End Patch`

		await tool.execute({ patch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})

		expect(mockAskApproval).toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Successfully deleted"))
		expect(mockTask.didEditFile).toBe(true)
		expect(mockHandleError).not.toHaveBeenCalled()

		// Usage is recorded once at the central presentAssistantMessage
		// attribution point, not locally by the handler.
		expect(mockTask.recordToolUsage).not.toHaveBeenCalled()
		expect(mockTask.recordToolError).not.toHaveBeenCalled()
	})
})

describe("ApplyPatchTool.execute - guarded write (S4b, epic #1375)", () => {
	const mockedFileExistsAtPath = fileExistsAtPath as MockedFunction<typeof fileExistsAtPath>

	let tool: ApplyPatchTool
	let mockTask: Pick<
		Task,
		| "cwd"
		| "consecutiveMistakeCount"
		| "recordToolError"
		| "rooIgnoreController"
		| "rooProtectedController"
		| "say"
		| "processQueuedMessages"
		| "didEditFile"
		| "diffViewProvider"
		| "providerRef"
		| "fileContextTracker"
		| "observationRegistry"
	>
	let mockSaveDirectly: MockedFunction<(...args: unknown[]) => Promise<unknown>>
	let mockAskApproval: MockedFunction<(...args: unknown[]) => Promise<boolean>>
	let mockHandleError: MockedFunction<(...args: unknown[]) => Promise<void>>
	let mockPushToolResult: MockedFunction<(...args: unknown[]) => void>

	const updatePatch = `*** Begin Patch
*** Update File: src/thing.ts
@@
-original file content
+modified file content
*** End Patch`

	const addPatch = `*** Begin Patch
*** Add File: src/new.ts
+new line one
+new line two
*** End Patch`

	const movePatch = `*** Begin Patch
*** Update File: src/old.ts
*** Move to: src/new.ts
@@
-original file content
+modified file content
*** End Patch`

	beforeEach(() => {
		vi.clearAllMocks()

		mockedFileExistsAtPath.mockResolvedValue(true)

		mockSaveDirectly = vi.fn().mockResolvedValue({
			newProblemsMessage: "",
			userEdits: undefined,
			finalContent: "new content",
		})

		// Structural stubs for the guarded-write path: the real DiffViewProvider is
		// out of scope here, so vi.fn() doubles stand in for the members the tool
		// touches (the saveDirectly double also records the writeKind plumbing).
		const diffViewProviderStub = {
			editType: undefined as "create" | "modify" | undefined,
			originalContent: undefined as string | undefined,
			saveDirectly: mockSaveDirectly,
			pushToolWriteResult: vi.fn().mockResolvedValue("Saved file"),
			reset: vi.fn().mockResolvedValue(undefined),
		}
		mockTask = {
			cwd: "/workspace/project",
			consecutiveMistakeCount: 0,
			observationRegistry: new ObservationRegistry(),
			recordToolError: vi.fn(),
			rooIgnoreController: {
				validateAccess: vi.fn().mockReturnValue(true),
			} as unknown as Task["rooIgnoreController"],
			rooProtectedController: {
				isWriteProtected: vi.fn().mockReturnValue(false),
			} as unknown as Task["rooProtectedController"],
			say: vi.fn().mockResolvedValue(undefined),
			processQueuedMessages: vi.fn(),
			didEditFile: false,
			diffViewProvider: diffViewProviderStub as unknown as Task["diffViewProvider"],
			providerRef: {
				deref: vi.fn().mockReturnValue({
					getState: vi.fn().mockResolvedValue({
						diagnosticsEnabled: true,
						writeDelayMs: 1000,
						// Exercise the focus-disruption (saveDirectly) save path.
						experiments: { preventFocusDisruption: true },
					}),
				}),
			} as unknown as Task["providerRef"],
			fileContextTracker: {
				trackFileContext: vi.fn().mockResolvedValue(undefined),
			} as unknown as Task["fileContextTracker"],
		}

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockHandleError = vi.fn().mockResolvedValue(undefined)
		mockPushToolResult = vi.fn()

		tool = new ApplyPatchTool()
	})

	it("update: publishes through the guarded saveDirectly with create kind", async () => {
		await tool.execute({ patch: updatePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-call",
		})

		expect(mockSaveDirectly).toHaveBeenCalledWith(
			"src/thing.ts",
			"modified file content\n",
			false,
			true,
			1000,
			"create",
		)
		expect(mockPushToolResult).toHaveBeenCalledWith("Saved file")
		expect(mockTask.didEditFile).toBe(true)
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("update: observes the hunk read before the guarded publish runs", async () => {
		// Path instruction: check the behavior while the call is still pending. The guard reads
		// the registry the moment saveDirectly runs, so the publish is held open on a gate and
		// the registry is sampled from inside the double; sampling only after execute returned
		// would also pass if the observe moved to after the save, where a real guard had
		// already refused the unobserved write.
		const absolutePath = path.resolve("/workspace/project", "src/thing.ts")
		let releaseSave: () => void = () => {}
		const saveHeld = new Promise<void>((resolve) => {
			releaseSave = resolve
		})
		const versionsAtPublish: (string | undefined)[] = []
		mockSaveDirectly.mockImplementation(async () => {
			versionsAtPublish.push(mockTask.observationRegistry.get(absolutePath)?.version)
			await saveHeld
			return { newProblemsMessage: "", userEdits: undefined, finalContent: "new content" }
		})

		const running = tool.execute({ patch: updatePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-call",
		})

		try {
			await vi.waitFor(() => {
				if (versionsAtPublish.length === 0) {
					throw new Error("the guarded publish has not been entered yet")
				}
			})
			// The hunk read doubles as the S2 observation (ReadFileTool contract):
			// stable pre/post stats record the version token, so the in-place modify
			// publish is not rejected as an unobserved write.
			expect(versionsAtPublish).toEqual(["7:4242:1234:1700000000123456789:1700000000789999999"])
		} finally {
			// Release the held publish on every exit path so a failing row cannot hang the suite.
			releaseSave()
			await running
		}

		expect(versionsAtPublish).toHaveLength(1)
		expect(mockTask.observationRegistry.get(absolutePath)?.version).toBe(
			"7:4242:1234:1700000000123456789:1700000000789999999",
		)
	})

	it("update: does not observe when the pre- and post-read tokens disagree", async () => {
		// The file changed mid-read: pre/post stats differ, so no observation is
		// recorded and the guarded publish surfaces the unobserved-existing
		// remediation instead of publishing against a stale version.
		const statMock = mockedFsPromises.default.stat
		statMock.mockResolvedValueOnce({ dev: 7n, ino: 4242n, size: 1234n, mtimeNs: 1n, ctimeNs: 2n })
		statMock.mockResolvedValueOnce({ dev: 7n, ino: 4242n, size: 9999n, mtimeNs: 3n, ctimeNs: 4n })

		const guardError = new Error(
			"File already exists at /workspace/project/src/thing.ts and was not read before this write -- read the file first, then retry.",
		)
		mockSaveDirectly.mockRejectedValue(guardError)

		await tool.execute({ patch: updatePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-call",
		})

		expect(mockTask.observationRegistry.has(path.resolve("/workspace/project", "src/thing.ts"))).toBe(false)
		expect(mockHandleError).toHaveBeenCalledWith("apply patch", guardError)
	})

	it("update: refuses the publish when the read left no token and an earlier observation would authorize it", async () => {
		// The row's scenario, which no row here covered: the hunk read straddled a write so it
		// recorded nothing, while an earlier read still left this path observed. guardedWrite
		// consults the entry it finds and does not know which read produced it, so with the
		// disk back on the earlier token (the stat double reports that version on every other
		// call) replaceIfVersion would have accepted content derived from the transient read.
		// The tool has to refuse it: the guard alone is not the backstop here.
		const absolutePath = path.resolve("/workspace/project", "src/thing.ts")
		const earlierToken = "7:4242:1234:1700000000123456789:1700000000789999999"
		mockTask.observationRegistry.observe(absolutePath, earlierToken)

		const statMock = mockedFsPromises.default.stat
		statMock.mockResolvedValueOnce({ dev: 7n, ino: 4242n, size: 1234n, mtimeNs: 1n, ctimeNs: 2n })
		statMock.mockResolvedValueOnce({ dev: 7n, ino: 4242n, size: 9999n, mtimeNs: 3n, ctimeNs: 4n })

		await tool.execute({ patch: updatePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-call",
		})

		// Nothing reached the publish primitive, so the file is untouched.
		expect(mockSaveDirectly).not.toHaveBeenCalled()
		expect(mockTask.didEditFile).toBe(false)
		expect(mockPushToolResult).not.toHaveBeenCalledWith("Saved file")
		const [reportedWhere, reportedError] = mockHandleError.mock.calls[0] ?? []
		expect(reportedWhere).toBe("apply patch")
		expect(reportedError instanceof Error ? reportedError.message : "").toContain(
			"changed while it was being read for this patch",
		)
		// The earlier read's observation stays: this row is about not publishing on its
		// authority, not about retiring it.
		expect(mockTask.observationRegistry.get(absolutePath)?.version).toBe(earlierToken)
	})

	it.each(["pre-read", "post-read"])(
		"update: continues the hunk read and records no observation when the %s stat fails",
		async (which) => {
			const statMock = mockedFsPromises.default.stat
			const stable = {
				dev: 7n,
				ino: 4242n,
				size: 1234n,
				mtimeNs: 1700000000123456789n,
				ctimeNs: 1700000000789999999n,
			}
			const failure = new Error("EACCES: permission denied")
			if (which === "pre-read") {
				statMock.mockRejectedValueOnce(failure).mockResolvedValueOnce(stable)
			} else {
				statMock.mockResolvedValueOnce(stable).mockRejectedValueOnce(failure)
			}

			const guardError = new Error(
				"File already exists at /workspace/project/src/thing.ts and was not read before this write -- read the file first, then retry.",
			)
			mockSaveDirectly.mockRejectedValue(guardError)

			await tool.execute({ patch: updatePatch }, mockTask as Task, {
				askApproval: mockAskApproval,
				handleError: mockHandleError,
				pushToolResult: mockPushToolResult,
				toolCallId: "test-call",
			})

			// A stat failure is not evidence the file changed and not a reason to abort the
			// read: the hunk was still processed against the content that was read.
			expect(mockSaveDirectly).toHaveBeenCalledTimes(1)
			// But a read whose version is unknown may not be observed...
			expect(mockTask.observationRegistry.has(path.resolve("/workspace/project", "src/thing.ts"))).toBe(false)
			// ...and the publish it leaves unauthorized is reported as an error, not a save.
			expect(mockHandleError).toHaveBeenCalledWith("apply patch", guardError)
			expect(mockPushToolResult).not.toHaveBeenCalledWith("Saved file")
		},
	)

	it("update: leaves the registry empty when the hunk fails to apply", async () => {
		// The hunk read happened; the patch did not land. The token must not stay in the
		// task-wide registry, or a later write_to_file could spend this read's token on a
		// full-file overwrite of content the model never received.
		const failingPatch = `*** Begin Patch
*** Update File: src/thing.ts
@@
-absent context line
+modified file content
*** End Patch`

		await tool.execute({ patch: failingPatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-call",
		})

		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Failed to process patch"))
		expect(mockSaveDirectly).not.toHaveBeenCalled()
		expect(mockTask.observationRegistry.has(path.resolve("/workspace/project", "src/thing.ts"))).toBe(false)
	})

	it("update: leaves the registry empty when the user rejects the change", async () => {
		// A rejection publishes nothing, so the read's token must not authorize a later
		// write either.
		mockAskApproval.mockResolvedValueOnce(false)

		await tool.execute({ patch: updatePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-call",
		})

		expect(mockPushToolResult).toHaveBeenCalledWith("Changes were rejected by the user.")
		expect(mockSaveDirectly).not.toHaveBeenCalled()
		expect(mockTask.observationRegistry.has(path.resolve("/workspace/project", "src/thing.ts"))).toBe(false)
	})

	it("leaves the registry empty after the diff-view save", async () => {
		// The diff-view branch saves through saveChanges(), which never consults the
		// registry, so the read must not leave a token behind for a later write_to_file
		// to spend on an unrelated overwrite.
		const diffViewStub = mockTask.diffViewProvider as unknown as Record<string, unknown>
		diffViewStub.open = vi.fn().mockResolvedValue(undefined)
		diffViewStub.update = vi.fn().mockResolvedValue(undefined)
		diffViewStub.scrollToFirstDiff = vi.fn()
		diffViewStub.saveChanges = vi.fn().mockResolvedValue({
			newProblemsMessage: "",
			userEdits: undefined,
			finalContent: "new content",
		})
		mockTask.providerRef = {
			deref: vi.fn().mockReturnValue({
				getState: vi.fn().mockResolvedValue({
					diagnosticsEnabled: true,
					writeDelayMs: 1000,
					// Diff-view save path: no focus-disruption experiment.
					experiments: {},
				}),
			}),
		} as unknown as Task["providerRef"]

		await tool.execute({ patch: updatePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-call",
		})

		expect(diffViewStub.saveChanges).toHaveBeenCalled()
		expect(mockSaveDirectly).not.toHaveBeenCalled()
		expect(mockTask.observationRegistry.has(path.resolve("/workspace/project", "src/thing.ts"))).toBe(false)
	})

	it("add: publishes the new file through the guarded saveDirectly with create kind", async () => {
		mockedFileExistsAtPath.mockResolvedValueOnce(false)

		await tool.execute({ patch: addPatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-call",
		})

		expect(mockSaveDirectly).toHaveBeenCalledWith(
			"src/new.ts",
			"new line one\nnew line two\n",
			true,
			true,
			1000,
			"create",
		)
		expect(mockPushToolResult).toHaveBeenCalledWith("Saved file")
		expect(mockTask.didEditFile).toBe(true)
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("move: publishes the destination through the guarded saveDirectly with create kind", async () => {
		await tool.execute({ patch: movePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-call",
		})

		expect(mockSaveDirectly).toHaveBeenCalledWith(
			"src/new.ts",
			"modified file content\n",
			false,
			true,
			1000,
			"create",
		)
		expect(mockTask.didEditFile).toBe(true)
		expect(mockHandleError).not.toHaveBeenCalled()
	})

	it("move: surfaces a guarded destination publish failure as a tool error", async () => {
		const publishError = new Error(
			"Stale version at commit time -- the file changed while this write was being staged; re-read the file, then retry.",
		)
		mockSaveDirectly.mockRejectedValue(publishError)

		await tool.execute({ patch: movePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-call",
		})

		// The destination saveDirectly is the guarded publish for a move: a failure there
		// must route through handleError, reset the diff view, and leave no success result
		// (the source file stays where it was).
		expect(mockHandleError).toHaveBeenCalledWith("apply patch", publishError)
		expect(vi.mocked(mockTask.diffViewProvider.reset)).toHaveBeenCalled()
		expect(mockTask.didEditFile).toBe(false)
		expect(mockPushToolResult).not.toHaveBeenCalledWith("Saved file")
	})

	it("update: surfaces the unobserved-existing remediation as a tool error", async () => {
		const guardError = new Error(
			"File already exists at /workspace/project/src/thing.ts and was not read before this write -- read the file first, then retry.",
		)
		mockSaveDirectly.mockRejectedValue(guardError)

		await tool.execute({ patch: updatePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-call",
		})

		expect(mockHandleError).toHaveBeenCalledWith("apply patch", guardError)
		expect(vi.mocked(mockTask.diffViewProvider.reset)).toHaveBeenCalled()
		expect(mockTask.didEditFile).toBe(false)
		expect(mockPushToolResult).not.toHaveBeenCalledWith("Saved file")
	})

	it("update: surfaces the stale-version remediation as a tool error", async () => {
		const guardError = new Error(
			"Stale version -- the file changed since you read it (expected v1, current v2); re-read the file, then retry.",
		)
		mockSaveDirectly.mockRejectedValue(guardError)

		await tool.execute({ patch: updatePatch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-call",
		})

		expect(mockHandleError).toHaveBeenCalledWith("apply patch", guardError)
		expect(vi.mocked(mockTask.diffViewProvider.reset)).toHaveBeenCalled()
		expect(mockTask.didEditFile).toBe(false)
	})
})
