// npx vitest run core/tools/__tests__/writeToFileTool-partial-state-cleanup.spec.ts

import { RooCodeEventName } from "@roo-code/types"
import { vi, type MockedFunction } from "vitest"

import { Task } from "../../task/Task"
import { writeToFileTool } from "../WriteToFileTool"

// The cleanup primitives only read these members, so a structural double is enough;
// the double assertion is the repo's existing pattern for private-method tests
// (see src/__tests__/removeClineFromStack-delegation.spec.ts).
interface CleanupTask {
	taskId: string
	instanceId: string
	once: MockedFunction<(...args: unknown[]) => unknown>
	off: MockedFunction<(...args: unknown[]) => unknown>
	diffViewProvider: {
		reset: MockedFunction<() => Promise<void>>
		revertChanges: MockedFunction<() => Promise<void>>
		discardUnapprovedStream: MockedFunction<() => Promise<void>>
		editType?: string
		// Read by the real claim method to scope a release to one view; unset means the double has
		// published no view identity, which the method treats as a single view session.
		currentViewSession?: number
	}
	// The fields the real claim method reads and writes (private on Task, bracket-visible here).
	diffReversionPromise?: Promise<void>
	diffReversionFailed: boolean
	diffReversionViewSession?: number
	claimDiscardOnlyDiffViewRelease: MockedFunction<(failureLogContext?: string) => Promise<boolean>>
	finalizePartialToolAsk: MockedFunction<() => Promise<void>>
	say: MockedFunction<(...args: unknown[]) => Promise<void>>
}

function buildTask(taskId: string, instanceId: string): Task {
	// The task owns the diff-view release, so the double runs the real claim method instead of a copy of
	// it: the copy had to be kept in step by hand and missed the per-view scoping, which is exactly the
	// kind of drift a fixture review catches when it asks what the double is actually executing.
	const claimRelease = Task.prototype.claimDiscardOnlyDiffViewRelease
	const task: CleanupTask = {
		taskId,
		instanceId,
		once: vi.fn(),
		off: vi.fn(),
		diffReversionPromise: undefined,
		diffReversionFailed: false,
		diffReversionViewSession: undefined,
		diffViewProvider: {
			reset: vi.fn().mockResolvedValue(undefined),
			revertChanges: vi.fn().mockResolvedValue(undefined),
			discardUnapprovedStream: vi.fn().mockResolvedValue(undefined),
		},
		claimDiscardOnlyDiffViewRelease: vi.fn((failureLogContext?: string) =>
			// Structural double: the real method only touches the release fields above. The double assertion
			// is this file's existing pattern for private-member tests (see the interface comment above).
			claimRelease.call(task as unknown as Task, failureLogContext),
		),
		finalizePartialToolAsk: vi.fn().mockResolvedValue(undefined),
		say: vi.fn().mockResolvedValue(undefined),
	}
	return task as unknown as Task
}

describe("WriteToFileTool per-task partial-state cleanup", () => {
	afterEach(() => {
		writeToFileTool["taskPartialStreamState"].clear()
		vi.restoreAllMocks()
	})

	it("releases the task state and deregisters the abort listener", async () => {
		const task = buildTask("cleanup-task", "inst-1")
		const state = writeToFileTool["getTaskPartialStreamState"](task)
		expect(writeToFileTool["taskPartialStreamState"].size).toBe(1)

		writeToFileTool.clearTaskState(task)

		expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		expect((task as unknown as CleanupTask).off).toHaveBeenCalledWith(
			RooCodeEventName.TaskAborted,
			state.abortCleanup,
		)
	})

	it("is a no-op for a task that never streamed", async () => {
		const task = buildTask("never-streamed", "inst-2")

		writeToFileTool.clearTaskState(task)

		expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		expect((task as unknown as CleanupTask).off).not.toHaveBeenCalled()
	})

	it("logs and continues when resetting the diff view fails", async () => {
		const task = buildTask("reset-fails", "inst-3")
		const t = task as unknown as CleanupTask
		t.diffViewProvider.reset = vi.fn().mockRejectedValue(new Error("reset failed"))
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		await writeToFileTool["resetDiffViewAfterWrite"](task)

		expect(errorSpy).toHaveBeenCalledWith("Error resetting write_to_file diff view:", expect.any(Error))
	})

	it("logs and continues when reverting the diff document fails", async () => {
		const task = buildTask("revert-fails", "inst-4")
		const t = task as unknown as CleanupTask
		t.diffViewProvider.discardUnapprovedStream = vi.fn().mockRejectedValue(new Error("revert failed"))
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		await writeToFileTool["revertDiffChangesBeforeReset"](task)

		expect(errorSpy).toHaveBeenCalledWith(
			"Error releasing the abandoned write_to_file diff view:",
			expect.any(Error),
		)
	})

	it("reverts while the recovery state exists and reports the hazard when the revert fails", async () => {
		const task = buildTask("revert-fails-teardown", "inst-6")
		const t = task as unknown as CleanupTask
		let stateSizeDuringRevert = -1
		t.diffViewProvider.discardUnapprovedStream = vi.fn(async () => {
			// The recovery state must still be present while the rollback runs.
			stateSizeDuringRevert = writeToFileTool["taskPartialStreamState"].size
			throw new Error("revert failed")
		})
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		// Seed the per-task stream state so this teardown boundary is taken at all.
		writeToFileTool["getTaskPartialStreamState"](task)
		expect(writeToFileTool["taskPartialStreamState"].size).toBe(1)

		const handled = await writeToFileTool["onParameterParseFailure"](
			task,
			// Only handleError is reached when no streaming error was recorded; the
			// structural double is the existing pattern in this file.
			{ handleError: vi.fn().mockResolvedValue(undefined) } as unknown as Parameters<
				(typeof writeToFileTool)["onParameterParseFailure"]
			>[1],
			new Error("parameter parse failed"),
		)

		// A failed rollback is not a completed teardown: the user is told the editor may
		// still hold content the task never approved.
		expect(t.say).toHaveBeenCalledWith("error", expect.stringContaining("unapproved"))
		expect(stateSizeDuringRevert).toBe(1)
		// The teardown still finished.
		expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		expect(t.diffViewProvider.reset).toHaveBeenCalled()
		expect(handled).toBe(false)
		errorSpy.mockRestore()
	})

	it("reports the rollback hazard AND the retained streaming error, and returns true", async () => {
		const task = buildTask("revert-fails-with-stream-error", "inst-7")
		const t = task as unknown as CleanupTask
		t.diffViewProvider.discardUnapprovedStream = vi.fn().mockRejectedValue(new Error("revert failed"))
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		const state = writeToFileTool["getTaskPartialStreamState"](task)
		const streamError = new Error("filesystem failure while streaming")
		state.streamFailed = true
		state.streamError = streamError
		const handleError = vi.fn().mockResolvedValue(undefined)

		const handled = await writeToFileTool["onParameterParseFailure"](
			task,
			{ handleError } as unknown as Parameters<(typeof writeToFileTool)["onParameterParseFailure"]>[1],
			new Error("parameter parse failed"),
		)

		// Both reports happen: the rollback hazard and the error the user can act on.
		expect(t.say).toHaveBeenCalledWith("error", expect.stringContaining("unapproved"))
		expect(handleError).toHaveBeenCalledWith("writing file", streamError)
		expect(handled).toBe(true)
		errorSpy.mockRestore()
	})

	it("still reports the streaming error when the rollback warning itself fails", async () => {
		const task = buildTask("rollback-warning-fails", "inst-8")
		const t = task as unknown as CleanupTask
		t.diffViewProvider.discardUnapprovedStream = vi.fn().mockRejectedValue(new Error("revert failed"))
		t.say = vi.fn().mockRejectedValue(new Error("say failed"))
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		const state = writeToFileTool["getTaskPartialStreamState"](task)
		const streamError = new Error("filesystem failure while streaming")
		state.streamFailed = true
		state.streamError = streamError
		const handleError = vi.fn().mockResolvedValue(undefined)

		const handled = await writeToFileTool["onParameterParseFailure"](
			task,
			{ handleError } as unknown as Parameters<(typeof writeToFileTool)["onParameterParseFailure"]>[1],
			new Error("parameter parse failed"),
		)

		// A failing report must not abort the teardown: the streaming error still lands.
		expect(errorSpy).toHaveBeenCalledWith("Error reporting write_to_file rollback failure:", expect.any(Error))
		expect(handleError).toHaveBeenCalledWith("writing file", streamError)
		expect(handled).toBe(true)
		errorSpy.mockRestore()
	})

	it("surfaces the rollback hazard from the failed-stream cleanup as well", async () => {
		const task = buildTask("failed-stream-cleanup", "inst-9")
		const t = task as unknown as CleanupTask
		t.diffViewProvider.discardUnapprovedStream = vi.fn().mockRejectedValue(new Error("revert failed"))
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		await writeToFileTool["cleanupFailedPartialStream"](task)

		// Same contract as the parse-failure teardown: a failed restore is reported.
		expect(t.say).toHaveBeenCalledWith("error", expect.stringContaining("unapproved"))
		expect(t.diffViewProvider.reset).toHaveBeenCalled()
		errorSpy.mockRestore()
	})

	it("stays silent when the failed-stream cleanup restores the buffer", async () => {
		// The hazard report is conditional on the rollback failing. A cleanup that always
		// reported "could not be restored" would pass the test above and still spam a false
		// warning on every failed stream, so the success path needs its own negative case.
		const task = buildTask("failed-stream-cleanup-ok", "inst-12")
		const t = task as unknown as CleanupTask

		await writeToFileTool["cleanupFailedPartialStream"](task)

		expect(t.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
		expect(t.diffViewProvider.reset).toHaveBeenCalledTimes(1)
		expect(t.say).not.toHaveBeenCalled()
	})

	it("logs and continues when finalizing the open partial ask fails", async () => {
		const task = buildTask("finalize-fails", "inst-5")
		const t = task as unknown as CleanupTask
		t.finalizePartialToolAsk = vi.fn().mockRejectedValue(new Error("finalize failed"))
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		await writeToFileTool["finalizePartialToolAskAfterFailure"](task, "partial text")

		expect(errorSpy).toHaveBeenCalledWith("Error finalizing write_to_file partial tool ask:", expect.any(Error))
	})

	it("routes a new-file rollback through the discard path, never through revertChanges", async () => {
		// Pre-approval cleanup restores content the user never approved. revertChanges()'s
		// new-file branch SAVES that buffer before deleting the file, so a failed delete
		// leaves unapproved model output on disk (for a .rooignore-denied path that is a
		// write the policy forbids). The discard path never persists it.
		const task = buildTask("new-file-rollback", "inst-10")
		const t = task as unknown as CleanupTask
		t.diffViewProvider.editType = "create"

		const rolledBack = await writeToFileTool["revertDiffChangesBeforeReset"](task)

		expect(t.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
		expect(t.diffViewProvider.revertChanges).not.toHaveBeenCalled()
		expect(rolledBack).toBe(true)
	})

	it("routes a modify rollback through the discard path as well, because revertChanges() saves", async () => {
		// A modify edit does have prior content on disk, but revertChanges() restores it by
		// WRITING: applyEdit plus document.save(). Every caller of this helper restores content
		// the user never approved, and for a .rooignore-denied path that write is one the policy
		// forbids outright - so both edit types take the in-memory discard.
		const task = buildTask("modify-rollback", "inst-11")
		const t = task as unknown as CleanupTask
		t.diffViewProvider.editType = "modify"

		const rolledBack = await writeToFileTool["revertDiffChangesBeforeReset"](task)

		expect(t.diffViewProvider.discardUnapprovedStream).toHaveBeenCalledTimes(1)
		expect(t.diffViewProvider.revertChanges).not.toHaveBeenCalled()
		expect(rolledBack).toBe(true)
	})
})
