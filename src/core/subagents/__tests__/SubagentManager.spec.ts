// npx vitest run core/subagents/__tests__/SubagentManager.spec.ts

import type { SubagentDefinition } from "@roo-code/types"

import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import type { Task } from "../../task/Task"
import type { ClineProvider } from "../../webview/ClineProvider"
import { SubagentManager } from "../SubagentManager"
import type { RunSubagentOptions, SubagentRunner } from "../SubagentRunner"
import type { SubagentSpawnRequest, SubagentToolOutcome } from "../types"

interface FakeRun {
	options: RunSubagentOptions
	cancelCount: number
	promise: Promise<SubagentToolOutcome>
	resolve: (outcome: SubagentToolOutcome) => void
	reject: (error: Error) => void
}

function makeRunnerFactory() {
	const runs: FakeRun[] = []

	const createRunner = (options: RunSubagentOptions): SubagentRunner => {
		let resolveRun!: (outcome: SubagentToolOutcome) => void
		let rejectRun!: (error: Error) => void
		const promise = new Promise<SubagentToolOutcome>((resolve, reject) => {
			resolveRun = resolve
			rejectRun = reject
		})

		const run: FakeRun = { options, cancelCount: 0, promise, resolve: resolveRun, reject: rejectRun }
		runs.push(run)

		// The manager only calls these two members on a runner.
		return {
			requestCancel: () => {
				run.cancelCount++
			},
			run: () => promise,
		} as unknown as SubagentRunner
	}

	return { runs, createRunner }
}

function makeProvider(state: Record<string, unknown> = {}) {
	return {
		context: makeExtensionContext({ globalStorageUri: makeUri("/mock/global-storage") }),
		log: vi.fn(),
		getState: vi.fn(async () => ({ maxConcurrentSubagents: 2, defaultSubagentMaxTurns: 5, ...state })),
		postMessageToWebview: vi.fn(async (_message: unknown) => undefined),
		taskHistoryStore: {
			get: vi.fn((taskId: string): { id: string } | undefined => ({ id: taskId })),
			atomicReadAndUpdate: vi.fn(async () => undefined),
		},
	}
}

function makeParentTask() {
	return {
		taskId: "parent-1",
		cwd: "/workspace",
		updateSubagentGroupMessage: vi.fn(async () => undefined),
	}
}

const definition = (overrides: Partial<SubagentDefinition> = {}): SubagentDefinition => ({
	name: "explore",
	description: "Explores",
	systemPrompt: "Explore.",
	source: "builtin",
	readonly: true,
	...overrides,
})

const outcome = (runId: string, overrides: Partial<SubagentToolOutcome> = {}): SubagentToolOutcome => ({
	runId,
	agentName: "explore",
	status: "completed",
	summary: `${runId} summary`,
	filesRead: [],
	filesModified: [],
	toolCallCount: 0,
	tokenUsage: { input: 0, output: 0 },
	...overrides,
})

async function flush(times = 4): Promise<void> {
	for (let index = 0; index < times; index++) {
		await new Promise((resolve) => setTimeout(resolve, 0))
	}
}

describe("SubagentManager", () => {
	let provider: ReturnType<typeof makeProvider>
	let parentTask: ReturnType<typeof makeParentTask>
	let factory: ReturnType<typeof makeRunnerFactory>
	let manager: SubagentManager
	let runCounter: number

	const spawn = (
		overrides: {
			definition?: SubagentDefinition
			runId?: string
			groupId?: string
			request?: Partial<SubagentSpawnRequest>
		} = {},
	) => {
		const runId = overrides.runId ?? `run-${++runCounter}`

		return manager.spawn({
			parentTask: parentTask as unknown as Task,
			definition: overrides.definition ?? definition(),
			request: { agent: "explore", description: runId, prompt: "Investigate", ...overrides.request },
			runId,
			groupId: overrides.groupId ?? "group-1",
			toolUseId: runId,
		})
	}

	const createManager = (state: Record<string, unknown> = {}) => {
		provider = makeProvider(state)
		factory = makeRunnerFactory()
		manager = new SubagentManager({
			provider: provider as unknown as ClineProvider,
			createRunner: factory.createRunner,
			log: provider.log,
		})
	}

	beforeEach(() => {
		runCounter = 0
		parentTask = makeParentTask()
		createManager()
	})

	afterEach(() => {
		manager.dispose()
	})

	it("starts readonly runs in parallel up to the concurrency limit", async () => {
		const first = spawn()
		const second = spawn()

		await flush()

		expect(factory.runs).toHaveLength(2)
		factory.runs[0].resolve(outcome("run-1"))
		factory.runs[1].resolve(outcome("run-2"))

		await expect(Promise.all([first, second])).resolves.toEqual([
			expect.objectContaining({ runId: "run-1", status: "completed" }),
			expect.objectContaining({ runId: "run-2", status: "completed" }),
		])
	})

	it("keeps the settled outcome available to the owning parent", async () => {
		const run = spawn()
		await flush()

		expect(manager.getRunResult("run-1", "parent-1")).toMatchObject({
			snapshot: expect.objectContaining({ runId: "run-1", status: "running" }),
		})
		expect(manager.getRunResult("run-1", "parent-1")?.outcome).toBeUndefined()

		factory.runs[0].resolve(outcome("run-1"))
		await run

		const result = manager.getRunResult("run-1", "parent-1")

		expect(result?.snapshot).toMatchObject({ runId: "run-1", status: "completed" })
		expect(result?.outcome).toMatchObject({ runId: "run-1", summary: "run-1 summary" })
	})

	it("hides a run from a different parent task", async () => {
		const run = spawn()
		await flush()
		factory.runs[0].resolve(outcome("run-1"))
		await run

		expect(manager.getRunResult("run-1", "parent-2")).toBeUndefined()
		expect(manager.getRunResult("missing-run", "parent-1")).toBeUndefined()
	})

	it("does not finalize a group before its turn is sealed", async () => {
		const run = spawn()
		await flush()
		factory.runs[0].resolve(outcome("run-1"))
		await run
		await flush()

		expect(parentTask.updateSubagentGroupMessage).not.toHaveBeenCalled()

		await manager.sealGroup("group-1")

		expect(parentTask.updateSubagentGroupMessage).toHaveBeenCalledTimes(1)
	})

	it("rejects a second run that reuses a run id", async () => {
		const first = spawn({ runId: "run-dup" })
		await flush()

		expect(() => spawn({ runId: "run-dup" })).toThrow("Duplicate subagent run id: run-dup")
		expect(factory.runs).toHaveLength(1)

		factory.runs[0].resolve(outcome("run-dup"))
		await expect(first).resolves.toEqual(expect.objectContaining({ runId: "run-dup", status: "completed" }))
	})

	it("queues runs beyond the configured limit", async () => {
		createManager({ maxConcurrentSubagents: 2 })

		const first = spawn()
		spawn()
		const third = spawn()

		await flush()
		expect(factory.runs).toHaveLength(2)

		factory.runs[0].resolve(outcome("run-1"))
		await first
		await flush()

		expect(factory.runs).toHaveLength(3)
		factory.runs[1].resolve(outcome("run-2"))
		factory.runs[2].resolve(outcome("run-3"))
		await third
	})

	it("releases only one queued run per freed slot", async () => {
		createManager({ maxConcurrentSubagents: 1 })

		const runs = [spawn(), spawn(), spawn(), spawn()]
		await flush()
		expect(factory.runs).toHaveLength(1)

		factory.runs[0].resolve(outcome("run-1"))
		await runs[0]
		await flush()
		expect(factory.runs).toHaveLength(2)

		factory.runs[1].resolve(outcome("run-2"))
		await runs[1]
		await flush()
		expect(factory.runs).toHaveLength(3)

		factory.runs[2].resolve(outcome("run-3"))
		await runs[2]
		factory.runs[3].resolve(outcome("run-4"))
		await runs[3]
	})

	it("serializes writers behind a single write lock", async () => {
		const writer = definition({ name: "general", readonly: false })

		const first = spawn({ definition: writer })
		spawn({ definition: writer })

		await flush()
		expect(factory.runs).toHaveLength(1)

		factory.runs[0].resolve(outcome("run-1"))
		await first
		await flush()

		expect(factory.runs).toHaveLength(2)
		factory.runs[1].resolve(outcome("run-2"))
	})

	it("settles a cancelled queued run without waiting for a slot", async () => {
		createManager({ maxConcurrentSubagents: 1 })

		const first = spawn()
		const queued = spawn()

		await flush()
		expect(factory.runs).toHaveLength(1)

		expect(manager.cancel("run-2")).toBe(true)
		await expect(queued).resolves.toMatchObject({ runId: "run-2", status: "cancelled" })
		expect(factory.runs).toHaveLength(1)

		manager.cancel("run-1")
		factory.runs[0].resolve(outcome("run-1", { status: "cancelled" }))
		await first
	})

	it("cancels a running run through its runner", async () => {
		const running = spawn()
		await flush()

		expect(manager.cancel("run-1")).toBe(true)
		expect(factory.runs[0].cancelCount).toBe(1)

		factory.runs[0].resolve(outcome("run-1", { status: "cancelled" }))
		await expect(running).resolves.toMatchObject({ status: "cancelled" })
	})

	it("cancels every run of the parent task and persists them as cancelled", async () => {
		createManager({ maxConcurrentSubagents: 1 })

		const running = spawn()
		const queued = spawn()
		await flush()

		const cancelling = manager.cancelAllForParent("parent-1")
		await flush()

		expect(factory.runs[0].cancelCount).toBe(1)
		await expect(queued).resolves.toMatchObject({ status: "cancelled" })

		// The group is not finalized while the cancelled child still winds down:
		// its last save must land before the parent turns the snapshot terminal.
		expect(parentTask.updateSubagentGroupMessage).not.toHaveBeenCalled()

		factory.runs[0].resolve(outcome("run-1", { status: "cancelled" }))
		await cancelling

		// The group is finalized so a re-rendered chat shows cancelled runs
		// instead of a stale "running" snapshot.
		expect(parentTask.updateSubagentGroupMessage).toHaveBeenCalledWith("group-1", [
			expect.objectContaining({ runId: "run-1", status: "cancelled" }),
			expect.objectContaining({ runId: "run-2", status: "cancelled" }),
		])

		await running
	})

	it("waits for a run cancelled earlier before it finalizes the parent", async () => {
		const running = spawn()
		await flush()

		// The live card's cancel arrives before the parent is deleted, so the
		// run is already terminal when cancelAllForParent looks at it.
		expect(manager.cancel("run-1")).toBe(true)
		expect(factory.runs[0].cancelCount).toBe(1)

		let settled = false
		const cancelling = manager.cancelAllForParent("parent-1").then(() => {
			settled = true
		})
		await flush()

		// The child is still winding down: the barrier must wait for its
		// settlement even though cancel() now reports it as already terminal.
		expect(settled).toBe(false)
		expect(parentTask.updateSubagentGroupMessage).not.toHaveBeenCalled()

		factory.runs[0].resolve(outcome("run-1", { status: "cancelled" }))
		await cancelling

		expect(parentTask.updateSubagentGroupMessage).toHaveBeenCalledTimes(1)
		await running
	})

	it("makes a concurrent finalizer wait for the in-flight finalization", async () => {
		let releaseWrite!: () => void
		parentTask.updateSubagentGroupMessage.mockImplementationOnce(
			() =>
				new Promise<undefined>((resolve) => {
					releaseWrite = () => resolve(undefined)
				}),
		)

		const run = spawn()
		await flush()
		factory.runs[0].resolve(outcome("run-1"))
		await run

		const first = manager.sealGroup("group-1")
		await flush()
		expect(parentTask.updateSubagentGroupMessage).toHaveBeenCalledTimes(1)

		// A second caller (a delete reaching the same group) must not return
		// while the leader write is still in flight.
		let secondSettled = false
		const second = manager.sealGroup("group-1").then(() => {
			secondSettled = true
		})
		await flush()
		expect(secondSettled).toBe(false)
		expect(provider.taskHistoryStore.atomicReadAndUpdate).not.toHaveBeenCalled()

		releaseWrite()
		await Promise.all([first, second])

		expect(parentTask.updateSubagentGroupMessage).toHaveBeenCalledTimes(1)
		expect(provider.taskHistoryStore.atomicReadAndUpdate).toHaveBeenCalledTimes(1)
	})

	it("logs a failed group snapshot write and still lands the history metadata", async () => {
		parentTask.updateSubagentGroupMessage.mockRejectedValueOnce(new Error("disk full"))

		const run = spawn()
		await flush()
		factory.runs[0].resolve(outcome("run-1"))
		await run

		await expect(manager.sealGroup("group-1")).resolves.toBeUndefined()

		expect(provider.log).toHaveBeenCalledWith(expect.stringContaining("disk full"))
		expect(provider.taskHistoryStore.atomicReadAndUpdate).toHaveBeenCalledTimes(1)
	})

	it("finalizes the group once, writes the leader row and links history metadata", async () => {
		const first = spawn()
		const second = spawn()
		await flush()

		factory.runs[0].resolve(outcome("run-1"))
		factory.runs[1].resolve(outcome("run-2", { status: "failed", error: "boom" }))
		await Promise.all([first, second])

		await manager.sealGroup("group-1")
		await flush()

		expect(parentTask.updateSubagentGroupMessage).toHaveBeenCalledTimes(1)
		expect(parentTask.updateSubagentGroupMessage).toHaveBeenCalledWith("group-1", [
			expect.objectContaining({ runId: "run-1", status: "completed" }),
			expect.objectContaining({ runId: "run-2", status: "failed" }),
		])

		expect(provider.taskHistoryStore.atomicReadAndUpdate).toHaveBeenCalledTimes(2)
		expect(provider.taskHistoryStore.atomicReadAndUpdate).toHaveBeenCalledWith("run-1", expect.any(Function))

		await manager.sealGroup("group-1")
		expect(parentTask.updateSubagentGroupMessage).toHaveBeenCalledTimes(1)
	})

	it("skips history metadata for a run that has no history row", async () => {
		provider.taskHistoryStore.get.mockReturnValue(undefined)

		const run = spawn()
		await flush()
		factory.runs[0].resolve(outcome("run-1"))
		await run

		await manager.sealGroup("group-1")

		expect(provider.taskHistoryStore.atomicReadAndUpdate).not.toHaveBeenCalled()
	})

	it("logs a failed history metadata write without failing the group", async () => {
		provider.taskHistoryStore.atomicReadAndUpdate.mockRejectedValueOnce(new Error("store locked"))

		const run = spawn()
		await flush()
		factory.runs[0].resolve(outcome("run-1"))
		await run

		await expect(manager.sealGroup("group-1")).resolves.toBeUndefined()
		expect(provider.log).toHaveBeenCalledWith(expect.stringContaining("store locked"))
	})

	it("does not finalize a group while a run is still active", async () => {
		const first = spawn()
		await flush()

		await manager.sealGroup("group-1")
		expect(parentTask.updateSubagentGroupMessage).not.toHaveBeenCalled()

		factory.runs[0].resolve(outcome("run-1"))
		await first
	})

	it("uses the definition maxTurns over the setting and falls back to the setting", async () => {
		createManager({ defaultSubagentMaxTurns: 9 })

		spawn({ definition: definition({ maxTurns: 3 }) })
		spawn()
		await flush()

		expect(factory.runs[0].options.maxTurns).toBe(3)
		expect(factory.runs[1].options.maxTurns).toBe(9)
	})

	it("passes an unlimited (0) default maxTurns through to the runner", async () => {
		createManager({ defaultSubagentMaxTurns: 0 })

		spawn()
		await flush()

		expect(factory.runs[0].options.maxTurns).toBe(0)
	})

	it("emits only subagentUpdate messages and never posts task state", async () => {
		const run = spawn()
		await flush()
		factory.runs[0].resolve(outcome("run-1"))
		await run

		await vi.waitFor(() => expect(provider.postMessageToWebview).toHaveBeenCalled())

		for (const call of provider.postMessageToWebview.mock.calls) {
			expect(call[0]).toMatchObject({ type: "subagentUpdate" })
		}
	})

	it("cancels active runs on dispose", async () => {
		const run = spawn()
		await flush()

		manager.dispose()

		expect(factory.runs[0].cancelCount).toBe(1)
		factory.runs[0].resolve(outcome("run-1", { status: "cancelled" }))
		await run
	})

	it("drops the group and run records for a deleted parent", async () => {
		const run = spawn({ runId: "run-gone" })
		await flush()

		manager.clearStateForParent("parent-1")

		// The group is gone, so cancelling the run can no longer reach it and the
		// runner is not asked to stop.
		expect(manager.cancel("run-gone")).toBe(false)
		expect(factory.runs[0].cancelCount).toBe(0)

		// Finalizing the removed group writes no history metadata and no leader
		// message, so a deleted parent leaves nothing behind.
		await manager.sealGroup("group-1")
		expect(parentTask.updateSubagentGroupMessage).not.toHaveBeenCalled()
		expect(provider.taskHistoryStore.atomicReadAndUpdate).not.toHaveBeenCalled()

		// The parent batch still settles: removal drops the record, not the
		// promise it already handed to the caller.
		factory.runs[0].resolve(outcome("run-gone"))
		await expect(run).resolves.toMatchObject({ runId: "run-gone", status: "completed" })
	})
})
