import { writeToFileTool } from "../../tools/WriteToFileTool"
import path from "node:path"

import { type ProviderSettings, RooCodeEventName } from "@roo-code/types"

import { Task } from "../Task"
import { ObservationRegistry } from "../observationRegistry"
import { ClineProvider } from "../../webview/ClineProvider"
import { OutputInterceptor } from "../../../integrations/terminal/OutputInterceptor"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"
import { getTaskDirectoryPath } from "../../../utils/storage"

// Mock dependencies
vi.mock("../../webview/ClineProvider")
vi.mock("../../../integrations/terminal/TerminalRegistry", () => ({
	TerminalRegistry: {
		releaseTerminalsForTask: vi.fn(),
	},
}))
// Keep disposal tests independent of the real filesystem and output interceptor.
vi.mock("../../../utils/storage", () => ({
	getTaskDirectoryPath: vi.fn().mockResolvedValue("/test/path/tasks/test-task"),
}))
vi.mock("../../../integrations/terminal/OutputInterceptor", () => ({
	OutputInterceptor: {
		cleanup: vi.fn().mockResolvedValue(undefined),
	},
}))
vi.mock("../../ignore/RooIgnoreController")
vi.mock("../../protect/RooProtectedController")
vi.mock("../../context-tracking/FileContextTracker")
vi.mock("../../../integrations/editor/DiffViewProvider")
vi.mock("../../tools/ToolRepetitionDetector")
vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn(() => ({
		getModel: () => ({ info: {}, id: "test-model" }),
	})),
}))

// Mock TelemetryService
vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureTaskCreated: vi.fn(),
			captureTaskRestarted: vi.fn(),
		},
	},
}))

describe("Task dispose method", () => {
	let mockProvider: {
		context: { globalStorageUri: { fsPath: string } }
		getState: ReturnType<typeof vi.fn>
		log: ReturnType<typeof vi.fn>
		flushPostStateToWebviewThrottled: ReturnType<typeof vi.fn>
	}
	let mockApiConfiguration: ProviderSettings
	let task: Task
	let skipCleanup: boolean

	beforeEach(() => {
		// Reset all mocks
		vi.clearAllMocks()
		skipCleanup = false

		// Mock provider
		mockProvider = {
			context: {
				globalStorageUri: { fsPath: "/test/path" },
			},
			getState: vi.fn().mockResolvedValue({ mode: "code" }),
			log: vi.fn(),
			flushPostStateToWebviewThrottled: vi.fn().mockResolvedValue(undefined),
		}

		// Mock API configuration
		mockApiConfiguration = {
			apiProvider: providerIdentifiers.anthropic,
			apiKey: "test-key",
		} as ProviderSettings

		// Create task instance without starting it
		task = new Task({
			provider: mockProvider as unknown as ClineProvider,
			apiConfiguration: mockApiConfiguration,
			startTask: false,
		})
	})

	afterEach(async () => {
		if (task && !skipCleanup) {
			await task.dispose().catch(() => {})
		}
	})

	test("should expose completion of deferred command output cleanup", async () => {
		let resolveTaskDirectory: (taskDirectory: string) => void
		vi.mocked(getTaskDirectoryPath).mockReturnValueOnce(
			new Promise((resolve) => {
				resolveTaskDirectory = resolve
			}),
		)

		const disposal = task.dispose()
		let disposalComplete = false
		void disposal.then(() => {
			disposalComplete = true
		})
		await Promise.resolve()

		expect(disposalComplete).toBe(false)
		expect(OutputInterceptor.cleanup).not.toHaveBeenCalled()

		resolveTaskDirectory!("/test/path/tasks/test-task")
		await disposal

		expect(OutputInterceptor.cleanup).toHaveBeenCalledWith(
			path.join("/test/path/tasks/test-task", "command-output"),
		)
		expect(disposalComplete).toBe(true)
	})

	test("owns a per-Task observation registry", async () => {
		// ReadFileTool and the guarded-write path reach the registry only through the Task,
		// so a Task that never built one - or shared one across Tasks - would silently drop
		// read observations. The registry's own tests only exercise standalone instances, and
		// the tool tests inject their own doubles, so nothing else pins this wiring.
		expect(task.observationRegistry).toBeInstanceOf(ObservationRegistry)

		const other = new Task({
			provider: mockProvider as unknown as ClineProvider,
			apiConfiguration: mockApiConfiguration,
			startTask: false,
		})
		try {
			expect(other.observationRegistry).toBeInstanceOf(ObservationRegistry)
			expect(other.observationRegistry).not.toBe(task.observationRegistry)

			// Observing in one Task must not be visible from another: parent and subtask
			// authority over a file has to stay separate.
			other.observationRegistry.observe("/workspace/a.ts", "v1", true)
			expect(other.observationRegistry.get("/workspace/a.ts")?.version).toBe("v1")
			expect(task.observationRegistry.has("/workspace/a.ts")).toBe(false)
			expect(task.observationRegistry.size).toBe(0)
		} finally {
			await other.dispose()
		}
	})

	test("clears the per-Task observation registry on disposal", async () => {
		// The registry holds on-disk version tokens for files this task read. Disposal does not
		// free the Task object - a parent or subtask reference can outlive it - so a token
		// captured before teardown must not survive as authority for a guarded write.
		task.observationRegistry.observe("/workspace/a.ts", "v1", true)
		task.observationRegistry.observe("/workspace/b.ts", "v2", false)
		expect(task.observationRegistry.size).toBe(2)

		await task.dispose()

		expect(task.observationRegistry.size).toBe(0)
		expect(task.observationRegistry.has("/workspace/a.ts")).toBe(false)
		expect(task.observationRegistry.get("/workspace/b.ts")).toBeUndefined()

		// A read that was still awaiting I/O when disposal began resumes afterwards. Its
		// observation must not land in a retired registry, or the disposed Task would be
		// authoritative for that file again.
		expect(task.observationRegistry.closed).toBe(true)
		task.observationRegistry.observe("/workspace/late.ts", "v3", true)
		expect(task.observationRegistry.size).toBe(0)
	})

	test("should reject the memoized completion promise when disposal cannot start", async () => {
		const disposalError = new Error("disposal failed")
		skipCleanup = true
		vi.spyOn(console, "log").mockImplementationOnce(() => {
			throw disposalError
		})

		const disposal = task.dispose()
		let rejection: unknown
		void disposal.catch((error) => {
			rejection = error
		})
		await Promise.resolve()

		expect(rejection).toBe(disposalError)
		expect(task.dispose()).toBe(disposal)
	})

	test("should report command output cleanup failures before disposal completes", async () => {
		const cleanupError = new Error("cleanup failed")
		let disposalComplete = false
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {
			expect(disposalComplete).toBe(false)
		})
		let rejectTaskDirectory!: (error: Error) => void
		vi.mocked(getTaskDirectoryPath).mockReturnValueOnce(
			new Promise((_, reject) => {
				rejectTaskDirectory = reject
			}),
		)

		const disposal = task.dispose()
		void disposal.then(() => {
			disposalComplete = true
		})
		rejectTaskDirectory(cleanupError)
		await vi.waitFor(() => expect(consoleErrorSpy).toHaveBeenCalled())

		expect(consoleErrorSpy).toHaveBeenCalledWith("Error cleaning up command output artifacts:", cleanupError)
		await disposal
		expect(disposalComplete).toBe(true)
		consoleErrorSpy.mockRestore()
	})

	test("should wait for deferred output cleanup and memoize repeated disposal", async () => {
		let resolveCleanup!: () => void
		vi.mocked(OutputInterceptor.cleanup).mockReturnValueOnce(
			new Promise((resolve) => {
				resolveCleanup = resolve
			}),
		)
		const removeAllListenersSpy = vi.spyOn(task, "removeAllListeners")

		const firstDisposal = task.dispose()
		const secondDisposal = task.dispose()
		let disposalComplete = false
		void firstDisposal.then(() => {
			disposalComplete = true
		})
		await vi.waitFor(() => expect(OutputInterceptor.cleanup).toHaveBeenCalledOnce())

		expect(secondDisposal).toBe(firstDisposal)
		expect(disposalComplete).toBe(false)
		expect(removeAllListenersSpy).toHaveBeenCalledOnce()

		resolveCleanup()
		await firstDisposal
		expect(disposalComplete).toBe(true)
	})

	test("should await diff reversion during abort without waiting for output cleanup", async () => {
		let resolveCleanup!: () => void
		let resolveReversion!: () => void
		vi.mocked(OutputInterceptor.cleanup).mockReturnValueOnce(
			new Promise((resolve) => {
				resolveCleanup = resolve
			}),
		)
		// A modify: disposal reverts it. Disposal discards a create instead (see the
		// create/modify pair in Task.spec.ts), and these tests are about the reversion promise.
		task.isStreaming = true
		task.diffViewProvider.isEditing = true
		task.diffViewProvider.editType = "modify"
		const revertChangesSpy = vi.spyOn(task.diffViewProvider, "revertChanges").mockReturnValue(
			new Promise((resolve) => {
				resolveReversion = resolve
			}),
		)
		const saveMessages = vi.fn().mockResolvedValue(true)
		Object.defineProperty(task, "saveClineMessages", { value: saveMessages })

		const abort = task.abortTask()
		await vi.waitFor(() => expect(revertChangesSpy).toHaveBeenCalledOnce())
		expect(saveMessages).not.toHaveBeenCalled()

		resolveReversion()
		await abort
		expect(saveMessages).toHaveBeenCalledOnce()

		let disposalComplete = false
		void task.dispose().then(() => {
			disposalComplete = true
		})
		await Promise.resolve()
		expect(disposalComplete).toBe(false)

		resolveCleanup()
		await task.dispose()
		expect(disposalComplete).toBe(true)
	})

	test("should expose completion of deferred diff reversion", async () => {
		let resolveReversion: () => void
		const reversion = new Promise<void>((resolve) => {
			resolveReversion = resolve
		})
		// A modify: disposal reverts it. Disposal discards a create instead (see the
		// create/modify pair in Task.spec.ts), and these tests are about the reversion promise.
		task.isStreaming = true
		task.diffViewProvider.isEditing = true
		task.diffViewProvider.editType = "modify"
		const revertChangesSpy = vi.spyOn(task.diffViewProvider, "revertChanges").mockReturnValue(reversion)

		const disposal = task.dispose()
		await vi.waitFor(() => expect(OutputInterceptor.cleanup).toHaveBeenCalled())
		let disposalComplete = false
		void disposal.then(() => {
			disposalComplete = true
		})
		await Promise.resolve()
		expect(disposalComplete).toBe(false)
		expect(revertChangesSpy).toHaveBeenCalledOnce()

		resolveReversion!()
		await disposal
		expect(disposalComplete).toBe(true)
	})

	test("should log rejected diff reversion and continue final abort persistence", async () => {
		const reversionError = new Error("reversion failed")
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		// A modify: disposal reverts it. Disposal discards a create instead (see the
		// create/modify pair in Task.spec.ts), and these tests are about the reversion promise.
		task.isStreaming = true
		task.diffViewProvider.isEditing = true
		task.diffViewProvider.editType = "modify"
		vi.spyOn(task.diffViewProvider, "revertChanges").mockRejectedValue(reversionError)
		const saveMessages = vi.fn().mockResolvedValue(true)
		Object.defineProperty(task, "saveClineMessages", { value: saveMessages })

		await expect(task.abortTask()).resolves.toBeUndefined()
		await expect(task.dispose()).resolves.toBeUndefined()

		expect(consoleErrorSpy).toHaveBeenCalledWith(reversionError)
		// Persistence still runs after a rejected reversion, and it now runs twice on this path: publishing the
		// release-failure warning goes through addToClineMessages, which saves the message list itself, and
		// the abort tail saves it again. Asserting a single save here described the earlier shape, in which
		// the warning never reached the message list because say() rejected on the abort latch.
		expect(saveMessages).toHaveBeenCalled()
		expect(saveMessages.mock.calls.length).toBe(2)
		consoleErrorSpy.mockRestore()
	})

	test("should remove all event listeners when dispose is called", () => {
		// Add some event listeners using type assertion to bypass strict typing for testing
		const listener1 = vi.fn(() => {})
		const listener2 = vi.fn(() => {})
		const listener3 = vi.fn((_taskId: string) => {})

		task.on(RooCodeEventName.TaskStarted, listener1)
		task.on(RooCodeEventName.TaskAborted, listener2)
		task.on(RooCodeEventName.TaskIdle, listener3)

		// Verify listeners are added
		expect(task.listenerCount(RooCodeEventName.TaskStarted)).toBe(1)
		expect(task.listenerCount(RooCodeEventName.TaskAborted)).toBe(1)
		expect(task.listenerCount(RooCodeEventName.TaskIdle)).toBe(1)

		// Spy on removeAllListeners method
		const removeAllListenersSpy = vi.spyOn(task, "removeAllListeners")

		// Call dispose
		void task.dispose()

		// Verify removeAllListeners was called
		expect(removeAllListenersSpy).toHaveBeenCalledOnce()

		// Verify all listeners are removed
		expect(task.listenerCount(RooCodeEventName.TaskStarted)).toBe(0)
		expect(task.listenerCount(RooCodeEventName.TaskAborted)).toBe(0)
		expect(task.listenerCount(RooCodeEventName.TaskIdle)).toBe(0)
	})

	test("should handle errors when removing event listeners", () => {
		// Mock removeAllListeners to throw an error
		const originalRemoveAllListeners = task.removeAllListeners
		task.removeAllListeners = vi.fn(() => {
			throw new Error("Test error")
		})

		// Spy on console.error
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		// Call dispose - should not throw
		expect(() => void task.dispose()).not.toThrow()

		// Verify error was logged
		expect(consoleErrorSpy).toHaveBeenCalledWith("Error removing event listeners:", expect.any(Error))

		// Restore
		task.removeAllListeners = originalRemoveAllListeners
		consoleErrorSpy.mockRestore()
	})

	test("should clean up all resources in correct order", () => {
		const removeAllListenersSpy = vi.spyOn(task, "removeAllListeners")
		const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {})

		// Call dispose
		void task.dispose()

		// Verify dispose was called and logged
		expect(consoleLogSpy).toHaveBeenCalledWith(
			expect.stringContaining(`[Task#dispose] disposing task ${task.taskId}.${task.instanceId}`),
		)

		// Verify removeAllListeners was called first (before other cleanup)
		expect(removeAllListenersSpy).toHaveBeenCalledOnce()

		// Clean up
		consoleLogSpy.mockRestore()
	})

	test("should prevent memory leaks by removing listeners before other cleanup", () => {
		// Add multiple listeners of different types using type assertion for testing
		const listeners = {
			TaskStarted: vi.fn(() => {}),
			TaskAborted: vi.fn(() => {}),
			TaskIdle: vi.fn((_taskId: string) => {}),
			TaskActive: vi.fn((_taskId: string) => {}),
			TaskAskResponded: vi.fn(() => {}),
			Message: vi.fn(() => {}),
			TaskTokenUsageUpdated: vi.fn(() => {}),
			TaskToolFailed: vi.fn(() => {}),
			TaskUnpaused: vi.fn((_taskId: string) => {}),
		}

		task.on(RooCodeEventName.TaskStarted, listeners.TaskStarted)
		task.on(RooCodeEventName.TaskAborted, listeners.TaskAborted)
		task.on(RooCodeEventName.TaskIdle, listeners.TaskIdle)
		task.on(RooCodeEventName.TaskActive, listeners.TaskActive)
		task.on(RooCodeEventName.TaskAskResponded, listeners.TaskAskResponded)
		task.on(RooCodeEventName.Message, listeners.Message)
		task.on(RooCodeEventName.TaskTokenUsageUpdated, listeners.TaskTokenUsageUpdated)
		task.on(RooCodeEventName.TaskToolFailed, listeners.TaskToolFailed)
		task.on(RooCodeEventName.TaskUnpaused, listeners.TaskUnpaused)

		// Verify all listeners are added
		expect(task.listenerCount(RooCodeEventName.TaskStarted)).toBe(1)
		expect(task.listenerCount(RooCodeEventName.TaskAborted)).toBe(1)
		expect(task.listenerCount(RooCodeEventName.TaskIdle)).toBe(1)
		expect(task.listenerCount(RooCodeEventName.TaskActive)).toBe(1)
		expect(task.listenerCount(RooCodeEventName.TaskAskResponded)).toBe(1)
		expect(task.listenerCount(RooCodeEventName.Message)).toBe(1)
		expect(task.listenerCount(RooCodeEventName.TaskTokenUsageUpdated)).toBe(1)
		expect(task.listenerCount(RooCodeEventName.TaskToolFailed)).toBe(1)
		expect(task.listenerCount(RooCodeEventName.TaskUnpaused)).toBe(1)

		// Call dispose
		void task.dispose()

		// Verify all listeners are removed
		expect(task.listenerCount(RooCodeEventName.TaskStarted)).toBe(0)
		expect(task.listenerCount(RooCodeEventName.TaskAborted)).toBe(0)
		expect(task.listenerCount(RooCodeEventName.TaskIdle)).toBe(0)
		expect(task.listenerCount(RooCodeEventName.TaskActive)).toBe(0)
		expect(task.listenerCount(RooCodeEventName.TaskAskResponded)).toBe(0)
		expect(task.listenerCount(RooCodeEventName.Message)).toBe(0)
		expect(task.listenerCount(RooCodeEventName.TaskTokenUsageUpdated)).toBe(0)
		expect(task.listenerCount(RooCodeEventName.TaskToolFailed)).toBe(0)
		expect(task.listenerCount(RooCodeEventName.TaskUnpaused)).toBe(0)

		// Verify total listener count is 0
		expect(task.eventNames().length).toBe(0)
	})
})

describe("Task.run() idempotency", () => {
	// Reuses the mock setup from the outer describe block above.
	let mockProvider: ReturnType<typeof buildMockProvider>
	let mockApiConfiguration: ProviderSettings

	function buildMockProvider() {
		return {
			context: { globalStorageUri: { fsPath: "/test/path" } },
			getState: vi.fn().mockResolvedValue({ mode: "code" }),
			log: vi.fn(),
		}
	}

	beforeEach(() => {
		vi.clearAllMocks()
		mockProvider = buildMockProvider()
		mockApiConfiguration = { apiProvider: providerIdentifiers.anthropic, apiKey: "test-key" } as ProviderSettings
	})

	test("run() does not invoke startTask when task was already started by constructor", async () => {
		// Spy on the prototype before construction so we capture the constructor's call too.
		const startTaskSpy = vi.spyOn(Task.prototype as any, "startTask").mockResolvedValue(undefined)

		const t = new Task({
			provider: mockProvider as unknown as ClineProvider,
			apiConfiguration: mockApiConfiguration,
			task: "hello",
			startTask: true,
		})

		const callsBefore = startTaskSpy.mock.calls.length // constructor fired it once
		void t.run()
		expect(startTaskSpy.mock.calls.length).toBe(callsBefore) // run() must not add a second call
		await t.dispose()
		startTaskSpy.mockRestore()
	})

	test("run() does not invoke startTask when task was already started by start()", async () => {
		const startTaskSpy = vi.spyOn(Task.prototype as any, "startTask").mockResolvedValue(undefined)

		const t = new Task({
			provider: mockProvider as unknown as ClineProvider,
			apiConfiguration: mockApiConfiguration,
			task: "hello",
			startTask: false,
		})
		t.start()
		const callsAfterStart = startTaskSpy.mock.calls.length // start() fired it once

		void t.run()
		expect(startTaskSpy.mock.calls.length).toBe(callsAfterStart) // no additional call
		await t.dispose()
		startTaskSpy.mockRestore()
	})

	test("run() returns the same promise on repeated calls", async () => {
		const startTaskSpy = vi.spyOn(Task.prototype as any, "startTask").mockResolvedValue(undefined)

		const t = new Task({
			provider: mockProvider as unknown as ClineProvider,
			apiConfiguration: mockApiConfiguration,
			task: "hello",
			startTask: false,
		})

		const p1 = t.run()
		const p2 = t.run()
		expect(p1).toBe(p2)
		await p1
		await t.dispose()
		startTaskSpy.mockRestore()
	})

	test("dispose() releases the write_to_file stream state this task registered", async () => {
		// The per-task stream state lives in a tool singleton and is normally released by the
		// TaskAborted listener registered with it. dispose() removes every listener, so a task
		// disposed directly - the path ClineProvider.cleanupFailedHistoryTask() takes - would
		// leave the singleton holding this task, its provider, and a stream that can never
		// advance again.
		// Spied before construction: a constructor that fails can start the disposal itself,
		// and that path has to release the state too. The release is captured in a local
		// rather than read back off the spy, because mockRestore() clears the spy's call
		// history and the assertion below runs after it.
		const released: unknown[] = []
		const clearTaskState = vi.spyOn(writeToFileTool, "clearTaskState").mockImplementation((disposed) => {
			released.push(disposed)
		})
		const t = new Task({
			provider: mockProvider as unknown as ClineProvider,
			apiConfiguration: mockApiConfiguration,
			task: "hello",
			startTask: false,
		})
		try {
			await t.dispose()
		} finally {
			clearTaskState.mockRestore()
		}
		expect(released).toEqual([t])
	})
})
