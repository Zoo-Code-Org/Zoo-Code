import { beforeEach, describe, expect, it, vi } from "vitest"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

import { ClineProvider } from "../core/webview/ClineProvider"
import { TaskRegistry } from "../core/task/TaskRegistry"
import type { Task } from "../core/task/Task"
import * as ProfileValidatorMod from "../shared/ProfileValidator"

type CapturedTaskOptions = {
	rootTask?: Task
	parentTask?: Task
	taskNumber?: number
	startTask?: boolean
	onCreated?: (task: unknown) => void
}

const capturedOptionsKey = "__taskLineageCapturedOptions"

// The Task stub records constructor options so the test asserts what createTask derives.
vi.mock("../core/task/Task", () => {
	class TaskStub {
		public taskId: string
		public instanceId = "inst"
		public parentTask?: unknown
		public abort = false
		public abandoned = false
		public abortTask = vi.fn().mockResolvedValue(undefined)

		constructor(opts: CapturedTaskOptions & { taskId?: string }) {
			const slot = (globalThis as Record<string, unknown>)[capturedOptionsKey] as
				CapturedTaskOptions[] | undefined
			slot?.push(opts)
			this.taskId = opts.taskId ?? `task-${Math.random().toString(36).slice(2, 8)}`
			this.parentTask = opts.parentTask
			opts.onCreated?.(this)
		}

		on() {}
		off() {}
		emit() {}
	}

	return { PendingActionSettlementError: class extends Error {}, Task: TaskStub }
})

function capturedOptions(): CapturedTaskOptions[] {
	return (globalThis as Record<string, unknown>)[capturedOptionsKey] as CapturedTaskOptions[]
}

/** Task double that provides taskId, taskNumber, rootTask, and rootTaskId. */
function makeTaskDouble(taskId: string, taskNumber: number, rootTask?: Task): Task {
	return {
		taskId,
		taskNumber,
		rootTask,
		rootTaskId: rootTask?.taskId,
		// Structural stand-in: the test path reads only taskId, taskNumber, rootTask, and rootTaskId.
		abort: false,
		abandoned: false,
	} as unknown as Task
}

function makeProvider(registry: TaskRegistry): ClineProvider {
	// Structural stand-in: createTask reads only the members below.
	return {
		taskRegistry: registry,
		taskScheduler: { schedule: vi.fn() },
		setValues: vi.fn().mockResolvedValue(undefined),
		getState: vi.fn().mockResolvedValue({
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic, consecutiveMistakeLimit: 0 },
			organizationAllowList: "*",
			enableCheckpoints: true,
			checkpointTimeout: 60,
		}),
		addClineToStack: vi.fn().mockResolvedValue(undefined),
		evictCurrentTask: vi.fn().mockResolvedValue(undefined),
		log: vi.fn(),
		taskCreationCallback: vi.fn(),
	} as unknown as ClineProvider
}

describe("ClineProvider task lineage", () => {
	beforeEach(() => {
		;(globalThis as Record<string, unknown>)[capturedOptionsKey] = [] as CapturedTaskOptions[]
		vi.restoreAllMocks()
		vi.spyOn(ProfileValidatorMod.ProfileValidator, "isProfileAllowed").mockReturnValue(true)
	})

	it("passes the parent root and a new task number to a delegated child after the parent closes", async () => {
		const registry = new TaskRegistry()
		const parent = makeTaskDouble("root-1", 1)
		registry.push(parent)
		// Delegation removes the parent from the registry before child creation.
		registry.remove(parent.taskId)
		const provider = makeProvider(registry)

		await ClineProvider.prototype.createTask.call(provider, "child task", undefined, parent, { startTask: false })

		const [options] = capturedOptions()
		expect(options.rootTask).toBe(parent)
		expect(options.parentTask).toBe(parent)
		expect(options.taskNumber).toBe(2)
	})

	it("passes the chain root and a unique task number to a grandchild", async () => {
		const registry = new TaskRegistry()
		const root = makeTaskDouble("root-1", 1)
		const child = makeTaskDouble("child-1", 2, root)
		registry.push(child)
		// Delegation removes the child from the registry before grandchild creation.
		registry.remove(child.taskId)
		const provider = makeProvider(registry)

		await ClineProvider.prototype.createTask.call(provider, "grandchild task", undefined, child, {
			startTask: false,
		})

		const [options] = capturedOptions()
		expect(options.rootTask).toBe(root)
		expect(options.taskNumber).toBe(3)
	})

	it("keeps derived lineage fields when options carry extra untyped fields", async () => {
		const registry = new TaskRegistry()
		const parent = makeTaskDouble("root-1", 1)
		const impostor = makeTaskDouble("impostor", 99)
		registry.push(parent)
		registry.remove(parent.taskId)
		const provider = makeProvider(registry)
		const options = { startTask: false, rootTask: impostor, taskNumber: 99 }

		await ClineProvider.prototype.createTask.call(provider, "child task", undefined, parent, options)

		const [captured] = capturedOptions()
		expect(captured.rootTask).toBe(parent)
		expect(captured.taskNumber).toBe(2)
	})
})
