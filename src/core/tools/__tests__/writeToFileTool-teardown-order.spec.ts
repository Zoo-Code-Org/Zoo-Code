// node src/node_modules/vitest/vitest.mjs run core/tools/__tests__/writeToFileTool-teardown-order.spec.ts

import { RooCodeEventName } from "@roo-code/types"
import { afterEach, describe, expect, it, vi, type MockedFunction } from "vitest"

import { type Task } from "../../task/Task"
import { writeToFileTool } from "../WriteToFileTool"

// teardownAfterInvalidToolCall only touches these members, so a structural double is
// enough; the single double assertion below names what it provides.
interface TeardownTask {
	taskId: string
	instanceId: string
	once: MockedFunction<(...args: unknown[]) => unknown>
	off: MockedFunction<(...args: unknown[]) => unknown>
	diffViewProvider: {
		reset: MockedFunction<() => Promise<void>>
		revertChanges: MockedFunction<() => Promise<void>>
	}
	say: MockedFunction<(...args: unknown[]) => Promise<void>>
}

function buildTask(taskId: string, instanceId: string): TeardownTask {
	return {
		taskId,
		instanceId,
		once: vi.fn(),
		off: vi.fn(),
		diffViewProvider: {
			reset: vi.fn().mockResolvedValue(undefined),
			revertChanges: vi.fn().mockResolvedValue(undefined),
		},
		say: vi.fn().mockResolvedValue(undefined),
	}
}

describe("WriteToFileTool.teardownAfterInvalidToolCall", () => {
	afterEach(() => {
		writeToFileTool["taskPartialStreamState"].clear()
		vi.restoreAllMocks()
	})

	it("reverts the streamed diff before it releases the state or resets the view", async () => {
		const task = buildTask("teardown-order", "inst-1")
		const state = writeToFileTool["getTaskPartialStreamState"](task as unknown as Task)
		const order: string[] = []
		task.diffViewProvider.revertChanges.mockImplementation(async () => {
			// The recovery state must exist while the rollback is decided, so the revert
			// cannot run after the release.
			order.push(`revert:${writeToFileTool["taskPartialStreamState"].size}`)
		})
		task.diffViewProvider.reset.mockImplementation(async () => {
			order.push(`reset:${writeToFileTool["taskPartialStreamState"].size}`)
		})

		await writeToFileTool.teardownAfterInvalidToolCall(task as unknown as Task)

		expect(order).toEqual(["revert:1", "reset:0"])
		expect(task.off).toHaveBeenCalledWith(RooCodeEventName.TaskAborted, state.abortCleanup)
		expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		// A completed rollback needs no warning.
		expect(task.say).not.toHaveBeenCalled()
	})

	it("releases the state and still reports when the revert fails", async () => {
		const task = buildTask("teardown-revert-fails", "inst-2")
		task.diffViewProvider.revertChanges.mockRejectedValue(new Error("revert failed"))
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		writeToFileTool["getTaskPartialStreamState"](task as unknown as Task)

		await writeToFileTool.teardownAfterInvalidToolCall(task as unknown as Task)

		expect(task.say).toHaveBeenCalledWith("error", expect.stringContaining("unapproved"))
		expect(task.diffViewProvider.reset).toHaveBeenCalledTimes(1)
		expect(writeToFileTool["taskPartialStreamState"].size).toBe(0)
		expect(errorSpy).toHaveBeenCalledWith("Error reverting write_to_file diff view changes:", expect.any(Error))
	})

	it("leaves another task's state entry alone and releases no listener", async () => {
		const owner = buildTask("teardown-owner", "inst-3")
		writeToFileTool["getTaskPartialStreamState"](owner as unknown as Task)
		// Same taskId and instanceId, different object: the map entry belongs to the owner.
		const other = buildTask("teardown-owner", "inst-3")

		await writeToFileTool.teardownAfterInvalidToolCall(other as unknown as Task)

		expect(writeToFileTool["taskPartialStreamState"].size).toBe(1)
		expect(other.off).not.toHaveBeenCalled()
		expect(other.diffViewProvider.revertChanges).not.toHaveBeenCalled()
		expect(owner.diffViewProvider.revertChanges).not.toHaveBeenCalled()
	})

	it("still restores the diff view for a task that never streamed", async () => {
		const task = buildTask("teardown-never-streamed", "inst-4")

		await writeToFileTool.teardownAfterInvalidToolCall(task as unknown as Task)

		expect(task.diffViewProvider.revertChanges).toHaveBeenCalledTimes(1)
		expect(task.diffViewProvider.reset).toHaveBeenCalledTimes(1)
		expect(task.off).not.toHaveBeenCalled()
		expect(task.say).not.toHaveBeenCalled()
	})
})
