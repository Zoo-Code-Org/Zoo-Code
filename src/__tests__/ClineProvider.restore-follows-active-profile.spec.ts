// npx vitest run __tests__/ClineProvider.restore-follows-active-profile.spec.ts
//
// Issue #970: the task header's context window stays on the old provider after a
// stop -> switch provider -> restore flow, and the usage bar can exceed 100%.
// Root cause on this path: ClineProvider.createTaskWithHistoryItemUnlocked
// re-activates the profile pinned in HistoryItem.apiConfigName even when the user
// has switched to a different profile while the task was stopped, so the restored
// task and the header keep the old provider's context window.
//
// Failure sentences these tests prevent:
// 1. Restoring a task re-activates a stale pinned profile that differs from the
//    user's active profile, so the resumed task keeps the old provider's limits.
// 2. The history item keeps pinning a profile that is not in effect for the
//    restored task, so every later restore flips the configuration back.
// 3. A restore whose pinned profile no longer exists loses the re-pin to the
//    profile that is actually in effect.
// 4. The restored task is built with settings that do not follow the profile in
//    effect after activation (a stale provider/model would keep the old context
//    window even with a correct pin).
// 5. A restore whose currentApiConfigName does not resolve in the profile list
//    loses the legacy reactivation of the still-existing pinned profile.
// 6. A failed pin write aborts the restore after the previous task was already
//    evicted, so the task cannot be resumed at all.
// 7. The re-pinned record mutates the store-owned cached item, so the store's
//    delta compare drops apiConfigName and the stale pin survives on disk.
// 8. A restore whose pinned profile exists but carries no configured provider
//    settings logs the deleted-profile warning, so the log misreports the state.
// 9. A delegated child is restored onto the global active profile and its saved
//    task-local pin is overwritten with it (PR 2649 human review,
//    restore-provider-profile.ts:66; delegation never changes the global profile).
// 10. A restore whose pinned profile failed schema validation on load (so
//     listConfig drops it) overwrites the pin as if the profile were deleted
//     (PR 2649 human review, restore-provider-profile.ts:57).
// 11. A user profile switch interleaves between the restore's profile snapshot,
//     its decision and the settings capture, so the task is pinned to one profile
//     name and built from another profile's settings (PR 2649 human review,
//     ClineProvider.ts:1620; the decision now runs in the provider-profile
//     mutation queue).
// 12. The re-pin write serializes the caller's stale full copy, so newer token
//     counts or timestamps are reverted, or the live rootTask/parentTask
//     references attached by the cancel-rehydrate path fail the write with
//     "Converting circular structure to JSON" (PR 2649 human review,
//     ClineProvider.ts:1657/1659; the re-pin patches only apiConfigName on the
//     current store record).
// 13. During a rehydrate of the current task, the old task's final save runs
//     after the re-pin and restores the old profile name (PR 2649 human review,
//     ClineProvider.ts:1670; the old task's pin is synced before its abort).
// 14. A failed raw settings read reports the pinned profile as confirmed absent,
//     so the restore re-pins the active profile over a pin the user may still
//     recover (PR 2649 CR round on 414e8fc9, ProviderSettingsManager.ts:434; the
//     raw check is tri-state and only confirmed absence overwrites the pin).
// 15. The queue timeout rejects the restore outside the activation error handler,
//     so restoration exits before the Task is constructed, and the runToCompletion
//     callback can still change the profile after the caller received the error
//     (PR 2649 CR round on 414e8fc9, ClineProvider.ts:1627; the caller aborts the
//     callback's signal and waits, with a bound, for the queue entry before
//     continuing).
// 16. The restore's re-pin loses a race with a store invalidation: the first
//     atomicReadAndUpdate rejects with the not-found-in-cache error and the pin is
//     never persisted, or the post-invalidate re-check rethrows the not-found
//     error while the restore still continues (the repin wrapper logs the
//     failure; pre-fix, the pin write error aborted the restore) (PR 2649 CR
//     round on 414e8fc9, Regression Evidence check).
//
// Red-verify: tests 1 and 3 fail on pre-fix code because the restore block
// activates the stale pin unconditionally. Test 6 fails because the rejected
// updateTaskHistory await escapes before the Task is constructed. Test 7 fails
// because the mutated cache makes the store persist the old pin. Test 8's
// exact-settings assertion fails when the caller's profile.apiProvider guard
// is dropped (activation then reports 'model-of-provider-1') or when the
// fall-through skips Task construction; a bare resolves-defined check passed
// both (review round on 6ca11ea04). Test 9 fails on the pre-review code because
// the stale child pin is refreshed to the global profile. Test 10 fails because
// the pin is overwritten through the deleted-profile branch. Test 11 fails
// without the queue because the switch interleaves before the settings capture.
// Test 12 fails because the full-copy write regresses the tokens and rejects on
// the circular lineage. Test 13 fails because the old task's pin is never synced.
// Test 14 fails on the boolean raw check because "unknown" read as false and the
// pin was overwritten. Test 15 fails on pre-fix code because the timeout rejects
// runRestore before Task construction. Test 16's retry path fails without the
// invalidate-retry because the lost-cache error leaves the pin unpersisted.

import { describe, it, expect, vi, beforeEach } from "vitest"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { providerIdentifiers } from "@roo-code/types"
import type { HistoryItem } from "@roo-code/types"

/* vscode mock for Task/Provider imports */
vi.mock("vscode", () => {
	const window = {
		createTextEditorDecorationType: vi.fn(() => ({ dispose: vi.fn() })),
		showErrorMessage: vi.fn(),
		onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
	}
	const workspace = {
		getConfiguration: vi.fn(() => ({
			get: vi.fn((_key: string, defaultValue: unknown) => defaultValue),
			update: vi.fn(),
		})),
		workspaceFolders: [],
	}
	const env = { machineId: "test-machine", uriScheme: "vscode", appName: "VSCode", language: "en", sessionId: "sess" }
	const Uri = { file: (p: string) => ({ fsPath: p, toString: () => p }) }
	const commands = { executeCommand: vi.fn() }
	const ExtensionMode = { Development: 2 }
	const version = "1.0.0-test"
	return { window, workspace, env, Uri, commands, ExtensionMode, version }
})

vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureTaskCompleted: vi.fn(),
		},
	},
}))

vi.mock("../core/task-persistence/taskMessages", () => ({
	readTaskMessages: vi.fn().mockResolvedValue([]),
}))

vi.mock("../core/task-persistence", async (importOriginal) => {
	const real = await importOriginal<typeof import("../core/task-persistence")>()
	return {
		...real,
		readApiMessages: vi.fn().mockResolvedValue([]),
		saveApiMessages: vi.fn(async ({ messages }: { messages: unknown[] }) => messages),
		saveTaskMessages: vi.fn(async ({ messages }: { messages: unknown[] }) => messages),
	}
})

// The tail of createTaskWithHistoryItemUnlocked constructs a real Task. Replace it
// with a recording double so the test can observe the history item and the API
// configuration the restored task is built from without booting the whole task
// runtime.
vi.mock("../core/task/Task", async (importOriginal) => {
	const real = await importOriginal<typeof import("../core/task/Task")>()
	// A regular (non-arrow) function so `new Task(...)` constructs the double.
	const TaskDouble = vi.fn(function TaskDoubleMock(this: Record<string, unknown>, _options: unknown) {
		this.taskId = "restored-task"
		this.instanceId = "instance-1"
		this.parentTask = undefined
		this.abortTask = vi.fn(async () => {})
		this.emit = vi.fn()
		this.clineMessages = []
		this.apiConversationHistory = []
	})
	return { ...real, Task: TaskDouble }
})

import { ClineProvider } from "../core/webview/ClineProvider"
import { Task } from "../core/task/Task"
import { TaskHistoryStore } from "../core/task-persistence/TaskHistoryStore"
import type { ProviderSettingsEntry } from "@roo-code/types"
import type { RawConfigNamePresence } from "../core/config/ProviderSettingsManager"
import { makeProviderStub } from "./helpers/provider-stub"

function makeHistoryItem(apiConfigName: string, extra: Partial<HistoryItem> = {}): HistoryItem {
	return {
		id: "task-1",
		number: 1,
		ts: 1700000000000,
		task: "summarize the repository",
		tokensIn: 100,
		tokensOut: 20,
		totalCost: 0.01,
		apiConfigName,
		...extra,
	} satisfies HistoryItem
}

type ProfileEntry = { name: string; apiProvider?: string }

interface RestoreHarnessOptions {
	profiles: ProfileEntry[]
	/** Value reported for the currentApiConfigName global (may be absent from `profiles`). */
	activeProfileName: string | undefined
	/** Raw settings-file presence reported for the pinned profile when it misses `profiles`. */
	pinnedProfilePresence?: RawConfigNamePresence
	/** Reject every atomic re-pin write with this error. */
	failRepinWith?: Error
	/** Reject the FIRST atomic re-pin write with this error (the lost-cache race). */
	failRepinOnceWith?: Error
	/** Real store to read history through and to persist with the real write path. */
	taskHistoryStore?: TaskHistoryStore
	/** Tasks pre-seeded into the provider's real TaskRegistry (stack order). */
	tasks?: Task[]
	/** Hook fired when the restore reads the profile list, while it is in flight. */
	onListConfig?: () => void
	/**
	 * Replace the activation double's body. `record` is the default bookkeeping
	 * (timeline entry + effective-profile swap) the plain double performs.
	 */
	activateUnlockedImpl?: (
		name: string,
		signal: AbortSignal | undefined,
		record: (name: string) => void,
	) => Promise<void>
	/** Whether the webview is launched (repin broadcasts then reach the webview). */
	isViewLaunched?: boolean
}

function makeRestoreHarness(options: RestoreHarnessOptions) {
	const timeline: string[] = []
	const listConfig = vi.fn(async () => {
		timeline.push("listConfig")
		options.onListConfig?.()
		return options.profiles
	})
	const getRawConfigNamePresence = vi.fn(async () => options.pinnedProfilePresence ?? "absent")
	const getGlobalState = vi.fn((key: string) =>
		key === "currentApiConfigName" ? options.activeProfileName : undefined,
	)
	// Activation switches the settings getState observes, mirroring the real
	// contract: after activateProviderProfile, getState reports the activated
	// profile's provider and model. The restore runs the unlocked variant inside
	// the provider-profile mutation queue, so the double replaces that method.
	let effectiveProfile = options.activeProfileName
	const recordActivation = (name: string) => {
		timeline.push(`activate:${name}`)
		effectiveProfile = name
	}
	const activateProviderProfileUnlocked = vi.fn(
		async (args: { name: string }, _options: unknown, signal?: AbortSignal) => {
			if (options.activateUnlockedImpl) {
				await options.activateUnlockedImpl(args.name, signal, recordActivation)
				return
			}
			recordActivation(args.name)
		},
	)
	const log = vi.fn()
	const updateTaskHistoryMock = vi.fn(async () => [])
	// In-memory record store for the atomic re-pin patch. The updater receives the
	// current record and its result becomes the stored record, mirroring the real
	// store's read-update-write under one lock.
	const records = new Map<string, HistoryItem>()
	let repinCalls = 0
	const invalidate = vi.fn(async () => {})
	const atomicReadAndUpdate = vi.fn(
		async (taskId: string, updater: (current: HistoryItem) => HistoryItem): Promise<HistoryItem[]> => {
			timeline.push("repin")
			if (options.failRepinWith) {
				throw options.failRepinWith
			}
			if (options.failRepinOnceWith && repinCalls++ === 0) {
				throw options.failRepinOnceWith
			}
			const current = records.get(taskId)
			if (!current) {
				throw new Error(`[TaskHistoryStore] atomicReadAndUpdate: task ${taskId} not found in cache`)
			}
			const updated = updater(current)
			records.set(taskId, updated)
			return [updated]
		},
	)
	const getState = vi.fn(async () => {
		timeline.push("getState")
		const settings = options.profiles.find((profile) => profile.name === effectiveProfile)
		return {
			apiConfiguration: {
				apiProvider: settings?.apiProvider ?? providerIdentifiers.openrouter,
				apiModelId: settings ? `model-of-${settings.name}` : "model-of-unresolved",
			},
			enableCheckpoints: false,
			checkpointTimeout: 10,
			experiments: {},
			diffFuzzyThreshold: 0.8,
		}
	})

	const provider = makeProviderStub({
		contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
		tasks: options.tasks,
	})

	Object.assign(provider, {
		getState,
		log,
		updateGlobalState: vi.fn(async () => {}),
		getGlobalState,
		["activateProviderProfileUnlocked"]: activateProviderProfileUnlocked,
		// The real queue machinery, bound to the stub so the restore's serialization
		// semantics (and the concurrent-switch ordering) are exercised for real.
		enqueueProviderProfileMutation: ClineProvider.prototype["enqueueProviderProfileMutation"],
		withProviderProfileMutationTimeout: ClineProvider.prototype["withProviderProfileMutationTimeout"],
		activateProviderProfile: ClineProvider.prototype["activateProviderProfile"],
		repinTaskProfile: ClineProvider.prototype["repinTaskProfile"],
		updateTaskHistory: options.taskHistoryStore ? ClineProvider.prototype.updateTaskHistory : updateTaskHistoryMock,
		taskHistoryStore: options.taskHistoryStore ?? {
			get: (taskId: string) => records.get(taskId),
			invalidate,
			atomicReadAndUpdate,
		},
		providerSettingsManager: { listConfig, getRawConfigNamePresence },
		providerProfileMutationQueue: Promise.resolve(),
		isViewLaunched: options.isViewLaunched ?? false,
		postMessageToWebview: vi.fn(async () => {}),
		addClineToStack: vi.fn(async () => {}),
		getPendingEditOperation: vi.fn(() => undefined),
		taskCreationCallback: vi.fn(),
		getCurrentTask: vi.fn(() => undefined),
		evictCurrentTask: vi.fn(async () => {}),
	})

	// Bracket notation for the private method, as the typed-test rules in
	// AGENTS.md ask; element access keeps the real signature without a cast.
	const createTaskWithHistoryItemUnlocked = ClineProvider.prototype["createTaskWithHistoryItemUnlocked"]

	const runRestore = (historyItem: HistoryItem) =>
		createTaskWithHistoryItemUnlocked.call(provider, historyItem, { startTask: false })

	return {
		runRestore,
		provider,
		activateProviderProfileUnlocked,
		updateTaskHistory: updateTaskHistoryMock,
		repin: atomicReadAndUpdate,
		invalidate,
		records,
		getRawConfigNamePresence,
		listConfig,
		getGlobalState,
		log,
		timeline,
	}
}

function constructedTaskConfig():
	{ historyItem?: HistoryItem; apiConfiguration?: Record<string, unknown> } | undefined {
	const firstCall = vi.mocked(Task).mock.calls[0]?.[0] as
		{ historyItem?: HistoryItem; apiConfiguration?: Record<string, unknown> } | undefined
	return firstCall
}

function constructedHistoryItem(): HistoryItem | undefined {
	return constructedTaskConfig()?.historyItem
}

describe("ClineProvider restore follows the active profile", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("keeps the active profile when it differs from the stale pin and re-pins the task to it", async () => {
		const harness = makeRestoreHarness({
			profiles: [
				{ name: "provider-1", apiProvider: providerIdentifiers.anthropic },
				{ name: "provider-2", apiProvider: providerIdentifiers.openrouter },
			],
			activeProfileName: "provider-2",
		})
		harness.records.set("task-1", makeHistoryItem("provider-1"))

		await harness.runRestore(makeHistoryItem("provider-1"))

		expect(harness.activateProviderProfileUnlocked).not.toHaveBeenCalled()
		// The re-pin patches only apiConfigName on the current store record.
		expect(harness.repin).toHaveBeenCalledWith("task-1", expect.any(Function))
		expect(harness.records.get("task-1")?.apiConfigName).toBe("provider-2")
		expect(constructedHistoryItem()?.apiConfigName).toBe("provider-2")
		// The re-pin decision must be visible in the log with both names: the
		// active profile that stays in effect and the stale pin it replaces.
		expect(harness.log).toHaveBeenCalledWith(
			"Restoring task task-1 with active profile 'provider-2' instead of stale pinned profile 'provider-1'.",
		)
		// The restored task must run on the active profile's settings, not the stale
		// pin's provider/model.
		expect(constructedTaskConfig()?.apiConfiguration).toStrictEqual({
			apiProvider: providerIdentifiers.openrouter,
			apiModelId: "model-of-provider-2",
		})
	})

	it("re-activates the pinned profile when it is still the active one", async () => {
		const harness = makeRestoreHarness({
			profiles: [{ name: "provider-1", apiProvider: providerIdentifiers.anthropic }],
			activeProfileName: "provider-1",
		})

		await harness.runRestore(makeHistoryItem("provider-1"))

		expect(harness.activateProviderProfileUnlocked).toHaveBeenCalledWith(
			{ name: "provider-1" },
			expect.objectContaining({ persistTaskHistory: false }),
			expect.any(AbortSignal),
		)
		expect(harness.repin).not.toHaveBeenCalled()
		expect(constructedHistoryItem()?.apiConfigName).toBe("provider-1")
		// After the re-activation the restored task must run on the activated
		// profile's provider and model.
		expect(constructedTaskConfig()?.apiConfiguration).toStrictEqual({
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "model-of-provider-1",
		})
	})

	it("re-pins to the active profile when the pinned profile no longer exists", async () => {
		const harness = makeRestoreHarness({
			profiles: [{ name: "provider-2", apiProvider: providerIdentifiers.openrouter }],
			activeProfileName: "provider-2",
		})
		harness.records.set("task-1", makeHistoryItem("deleted-profile"))

		await harness.runRestore(makeHistoryItem("deleted-profile"))

		expect(harness.activateProviderProfileUnlocked).not.toHaveBeenCalled()
		expect(harness.repin).toHaveBeenCalledWith("task-1", expect.any(Function))
		expect(harness.records.get("task-1")?.apiConfigName).toBe("provider-2")
		expect(constructedHistoryItem()?.apiConfigName).toBe("provider-2")
		expect(constructedTaskConfig()?.apiConfiguration).toStrictEqual({
			apiProvider: providerIdentifiers.openrouter,
			apiModelId: "model-of-provider-2",
		})
	})

	it("re-activates the pin when no resolvable active profile exists", async () => {
		const harness = makeRestoreHarness({
			profiles: [{ name: "provider-1", apiProvider: providerIdentifiers.anthropic }],
			activeProfileName: undefined,
		})

		await harness.runRestore(makeHistoryItem("provider-1"))

		expect(harness.activateProviderProfileUnlocked).toHaveBeenCalledWith(
			{ name: "provider-1" },
			expect.objectContaining({ persistTaskHistory: false }),
			expect.any(AbortSignal),
		)
		expect(harness.repin).not.toHaveBeenCalled()
		expect(constructedHistoryItem()?.apiConfigName).toBe("provider-1")
		// The activation must be what the observed settings follow: with no active
		// profile at restore time only the re-activated pin can supply provider/model.
		expect(constructedTaskConfig()?.apiConfiguration).toStrictEqual({
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "model-of-provider-1",
		})
	})

	it("re-activates the existing pinned profile when currentApiConfigName is absent from the profile list", async () => {
		// Regression-evidence case: the active name is a dangling pointer, the pin
		// still exists. Legacy fallback re-activates the pin and must not write.
		const harness = makeRestoreHarness({
			profiles: [{ name: "provider-1", apiProvider: providerIdentifiers.anthropic }],
			activeProfileName: "ghost-profile",
		})

		await harness.runRestore(makeHistoryItem("provider-1"))

		expect(harness.activateProviderProfileUnlocked).toHaveBeenCalledWith(
			{ name: "provider-1" },
			expect.objectContaining({ persistTaskHistory: false }),
			expect.any(AbortSignal),
		)
		expect(harness.repin).not.toHaveBeenCalled()
		expect(constructedHistoryItem()?.apiConfigName).toBe("provider-1")
		expect(constructedTaskConfig()?.apiConfiguration).toStrictEqual({
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "model-of-provider-1",
		})
	})

	it("continues the restore when the re-pin write rejects", async () => {
		const harness = makeRestoreHarness({
			profiles: [
				{ name: "provider-1", apiProvider: providerIdentifiers.anthropic },
				{ name: "provider-2", apiProvider: providerIdentifiers.openrouter },
			],
			activeProfileName: "provider-2",
			failRepinWith: new Error("simulated pin-write failure"),
		})

		// The previous task is already evicted at this point; the restore must not
		// fail, and the task must still be constructed with the refreshed pin and
		// the active configuration.
		await expect(harness.runRestore(makeHistoryItem("provider-1"))).resolves.toBeDefined()

		expect(vi.mocked(Task).mock.calls.length).toBe(1)
		expect(constructedHistoryItem()?.apiConfigName).toBe("provider-2")
		expect(constructedTaskConfig()?.apiConfiguration).toStrictEqual({
			apiProvider: providerIdentifiers.openrouter,
			apiModelId: "model-of-provider-2",
		})
		expect(harness.log).toHaveBeenCalledWith(
			expect.stringContaining("Failed to persist re-pinned profile 'provider-2'"),
		)
	})

	it("persists the refreshed pin through the real TaskHistoryStore", async () => {
		// Persistence-integrity case: the restore must re-pin the STORE-OWNED record
		// without mutating the cached item in place (an in-place mutation would make
		// the store's delta compare drop apiConfigName, leaving the stale pin on
		// disk). The disk file is the oracle.
		const storageRoot = await mkdtemp(join(tmpdir(), "zoo-970-store-"))
		try {
			const store = new TaskHistoryStore(storageRoot)
			await store.upsert(makeHistoryItem("provider-1"))
			// Route the store-cached object through the restore, exactly as the
			// history-navigation callers do.
			const cached = store.get("task-1")
			expect(cached?.apiConfigName).toBe("provider-1")

			const harness = makeRestoreHarness({
				profiles: [
					{ name: "provider-1", apiProvider: providerIdentifiers.anthropic },
					{ name: "provider-2", apiProvider: providerIdentifiers.openrouter },
				],
				activeProfileName: "provider-2",
				taskHistoryStore: store,
			})

			await harness.runRestore(cached as HistoryItem)

			const disk = JSON.parse(
				await readFile(join(storageRoot, "tasks", "task-1", "history_item.json"), "utf8"),
			) as HistoryItem
			expect(disk.apiConfigName).toBe("provider-2")
			// The cache is updated by the store's own write path, not by the restore.
			expect(store.get("task-1")?.apiConfigName).toBe("provider-2")
		} finally {
			await rm(storageRoot, { recursive: true, force: true })
		}
	})

	it("does not warn about a deleted profile when the pinned profile exists without a configured provider", async () => {
		// The pinned profile exists but carries no apiProvider settings: the
		// reactivation branch skips activation, and the restore must fall through
		// without the deleted-profile warning. That warning is reserved for a pin
		// whose profile is absent from the list.
		const harness = makeRestoreHarness({
			profiles: [{ name: "provider-1" }],
			activeProfileName: undefined,
		})

		await harness.runRestore(makeHistoryItem("provider-1"))

		// The fall-through must still construct the task from the settings snapshot
		// getState reports after no activation ran: the unresolved-profile fallback.
		// A wrongly re-activated settings-less pin surfaces 'model-of-provider-1'
		// here, and a restore that skips Task construction leaves no call to read.
		expect(vi.mocked(Task).mock.calls.length).toBe(1)
		expect(constructedTaskConfig()?.apiConfiguration).toStrictEqual({
			apiProvider: providerIdentifiers.openrouter,
			apiModelId: "model-of-unresolved",
		})

		expect(harness.activateProviderProfileUnlocked).not.toHaveBeenCalled()
		expect(harness.repin).not.toHaveBeenCalled()
		expect(harness.log).not.toHaveBeenCalledWith(expect.stringContaining("no longer exists"))
	})

	it("keeps a delegated child on its own task-local profile and never re-pins it to the global profile", async () => {
		// Delegation assigns the child its own profile (selectHandoffExecutionContext)
		// and never changes the global profile, so the global active profile is not
		// the user's choice for this child: the child's own pin is reactivated and
		// never overwritten with the global profile.
		const harness = makeRestoreHarness({
			profiles: [
				{ name: "provider-1", apiProvider: providerIdentifiers.anthropic },
				{ name: "provider-2", apiProvider: providerIdentifiers.openrouter },
			],
			activeProfileName: "provider-2",
		})

		await harness.runRestore(makeHistoryItem("provider-1", { parentTaskId: "parent-1", rootTaskId: "root-1" }))

		expect(harness.activateProviderProfileUnlocked).toHaveBeenCalledWith(
			{ name: "provider-1" },
			expect.objectContaining({ persistTaskHistory: false }),
			expect.any(AbortSignal),
		)
		expect(harness.repin).not.toHaveBeenCalled()
		expect(constructedHistoryItem()?.apiConfigName).toBe("provider-1")
		expect(harness.log).not.toHaveBeenCalledWith(expect.stringContaining("stale pinned profile"))
	})

	it("keeps the configuration when a delegated child's pin no longer exists instead of re-pinning to the global profile", async () => {
		const harness = makeRestoreHarness({
			profiles: [{ name: "provider-2", apiProvider: providerIdentifiers.openrouter }],
			activeProfileName: "provider-2",
		})

		await harness.runRestore(makeHistoryItem("deleted-profile", { parentTaskId: "parent-1" }))

		expect(harness.activateProviderProfileUnlocked).not.toHaveBeenCalled()
		expect(harness.repin).not.toHaveBeenCalled()
		expect(constructedHistoryItem()?.apiConfigName).toBe("deleted-profile")
		expect(harness.log).toHaveBeenCalledWith(expect.stringContaining("no longer exists"))
	})

	it("keeps the saved pin when the pinned profile exists on disk but fails validation on load", async () => {
		// listConfig drops a profile that fails schema validation, which makes a
		// recoverable profile look deleted. The restore must keep the saved name and
		// warn instead of overwriting the pin (PR 2649 human review,
		// restore-provider-profile.ts:57).
		const harness = makeRestoreHarness({
			profiles: [{ name: "provider-2", apiProvider: providerIdentifiers.openrouter }],
			activeProfileName: "provider-2",
			pinnedProfilePresence: "present",
		})

		await harness.runRestore(makeHistoryItem("provider-1"))

		expect(harness.repin).not.toHaveBeenCalled()
		expect(harness.activateProviderProfileUnlocked).not.toHaveBeenCalled()
		expect(constructedHistoryItem()?.apiConfigName).toBe("provider-1")
		expect(harness.log).toHaveBeenCalledWith(expect.stringContaining("exists but failed to load"))
	})

	it("re-pins to the active profile when the pinned profile is genuinely absent from disk", async () => {
		// Companion to the validation-failure case: without the on-disk entry the
		// deleted-profile re-pin still applies, so the issue #970 contract holds.
		const harness = makeRestoreHarness({
			profiles: [{ name: "provider-2", apiProvider: providerIdentifiers.openrouter }],
			activeProfileName: "provider-2",
			pinnedProfilePresence: "absent",
		})
		harness.records.set("task-1", makeHistoryItem("deleted-profile"))

		await harness.runRestore(makeHistoryItem("deleted-profile"))

		expect(harness.getRawConfigNamePresence).toHaveBeenCalledWith("deleted-profile")
		expect(harness.repin).toHaveBeenCalledWith("task-1", expect.any(Function))
		expect(harness.records.get("task-1")?.apiConfigName).toBe("provider-2")
	})

	it("keeps the saved pin when the pinned profile's existence cannot be confirmed", async () => {
		// A failed raw settings read must not look like confirmed absence: listConfig
		// drops validation-failed entries, so a read failure would otherwise re-pin
		// the active profile over a pin the user may still recover. Only a confirmed
		// absence may overwrite the saved pin (PR 2649 CR round on 414e8fc9,
		// ProviderSettingsManager.ts:434).
		const harness = makeRestoreHarness({
			profiles: [{ name: "provider-2", apiProvider: providerIdentifiers.openrouter }],
			activeProfileName: "provider-2",
			pinnedProfilePresence: "unknown",
		})

		await harness.runRestore(makeHistoryItem("provider-1"))

		expect(harness.getRawConfigNamePresence).toHaveBeenCalledWith("provider-1")
		expect(harness.repin).not.toHaveBeenCalled()
		expect(harness.activateProviderProfileUnlocked).not.toHaveBeenCalled()
		expect(constructedHistoryItem()?.apiConfigName).toBe("provider-1")
		expect(harness.log).toHaveBeenCalledWith(
			expect.stringContaining("existence could not be confirmed. Keeping the saved profile"),
		)
	})

	it("re-pins through invalidate and retry when the store cache lost the record", async () => {
		// The restore's re-pin can race a store invalidation: the first
		// atomicReadAndUpdate rejects with the not-found-in-cache error, the caller
		// invalidates once and retries, and the refreshed pin is persisted (PR 2649
		// CR round on 414e8fc9, Regression Evidence check).
		const harness = makeRestoreHarness({
			profiles: [
				{ name: "provider-1", apiProvider: providerIdentifiers.anthropic },
				{ name: "provider-2", apiProvider: providerIdentifiers.openrouter },
			],
			activeProfileName: "provider-2",
			failRepinOnceWith: new Error("[TaskHistoryStore] atomicReadAndUpdate: task task-1 not found in cache"),
		})
		harness.records.set("task-1", makeHistoryItem("provider-1"))

		await harness.runRestore(makeHistoryItem("provider-1"))

		expect(harness.repin).toHaveBeenCalledTimes(2)
		// The invalidate ran exactly once, between the failed first write and the
		// successful retry (invocationCallOrder pins the sequencing).
		expect(harness.invalidate).toHaveBeenCalledTimes(1)
		expect(harness.invalidate.mock.invocationCallOrder[0]).toBeGreaterThan(
			vi.mocked(harness.repin).mock.invocationCallOrder[0],
		)
		expect(harness.invalidate.mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(harness.repin).mock.invocationCallOrder[1],
		)
		expect(harness.records.get("task-1")?.apiConfigName).toBe("provider-2")
		expect(constructedHistoryItem()?.apiConfigName).toBe("provider-2")
		expect(harness.log).not.toHaveBeenCalledWith(expect.stringContaining("Failed to persist re-pinned profile"))
	})

	it("continues the restore when the record is still missing after the cache invalidate", async () => {
		// Companion to the invalidate-and-retry path: when the record is gone even
		// after the invalidate, the post-invalidate re-check rethrows the original
		// not-found error and the restore must still reach Task construction (PR
		// 2649 CR round on 414e8fc9, Regression Evidence check).
		const harness = makeRestoreHarness({
			profiles: [
				{ name: "provider-1", apiProvider: providerIdentifiers.anthropic },
				{ name: "provider-2", apiProvider: providerIdentifiers.openrouter },
			],
			activeProfileName: "provider-2",
			failRepinWith: new Error("[TaskHistoryStore] atomicReadAndUpdate: task task-1 not found in cache"),
		})

		await expect(harness.runRestore(makeHistoryItem("provider-1"))).resolves.toBeDefined()

		// The retry never ran: the missing record rethrew after the post-invalidate
		// re-check, so only the first write attempt and the invalidate happened.
		expect(harness.repin).toHaveBeenCalledTimes(1)
		expect(harness.invalidate).toHaveBeenCalledTimes(1)
		expect(vi.mocked(Task).mock.calls.length).toBe(1)
		expect(constructedHistoryItem()?.apiConfigName).toBe("provider-2")
		expect(harness.log).toHaveBeenCalledWith(
			expect.stringContaining("Failed to persist re-pinned profile 'provider-2'"),
		)
	})

	it("posts the re-pinned item to the webview when the view is launched", async () => {
		// The repin broadcast keeps the task header's profile label in sync with the
		// persisted re-pin (PR 2649 CR round on 414e8fc9, Regression Evidence check).
		const harness = makeRestoreHarness({
			profiles: [
				{ name: "provider-1", apiProvider: providerIdentifiers.anthropic },
				{ name: "provider-2", apiProvider: providerIdentifiers.openrouter },
			],
			activeProfileName: "provider-2",
			isViewLaunched: true,
		})
		harness.records.set("task-1", makeHistoryItem("provider-1"))

		await harness.runRestore(makeHistoryItem("provider-1"))

		expect(harness.records.get("task-1")?.apiConfigName).toBe("provider-2")
		expect(harness.provider.postMessageToWebview).toHaveBeenCalledWith({
			type: "taskHistoryItemUpdated",
			taskHistoryItem: expect.objectContaining({ id: "task-1", apiConfigName: "provider-2" }),
		})
	})

	it("continues the restore and stops the callback when the activation times out", async () => {
		// A queue timeout used to reject the restore outside the activation error
		// handler, so restoration exited before the Task was constructed, and the
		// runToCompletion callback could still switch the profile after the caller
		// received the error (PR 2649 CR round on 414e8fc9, ClineProvider.ts:1627).
		vi.useFakeTimers()
		try {
			let releaseActivation!: () => void
			const activationHeld = new Promise<void>((resolve) => {
				releaseActivation = resolve
			})
			const harness = makeRestoreHarness({
				profiles: [{ name: "provider-1", apiProvider: providerIdentifiers.anthropic }],
				activeProfileName: "provider-1",
				activateUnlockedImpl: async (_name, signal, record) => {
					await activationHeld
					// Mirror persistProviderProfile: an aborted callback stops before it
					// mutates the profile.
					if (signal?.aborted) return
					record("provider-1")
				},
			})

			const restore = harness.runRestore(makeHistoryItem("provider-1"))
			// Fire the queue timeout while the activation is still held.
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
			// The restore's catch aborts the callback and waits for the queue entry;
			// releasing now lets the aborted callback settle without mutating.
			releaseActivation()
			await restore

			// The timeout reached the restore error handler and restoration continued
			// to Task construction.
			expect(vi.mocked(Task).mock.calls.length).toBe(1)
			expect(harness.log).toHaveBeenCalledWith(expect.stringContaining("Provider profile mutation timed out"))
			expect(harness.log).toHaveBeenCalledWith(expect.stringContaining("Continuing with current configuration."))
			// The aborted callback can no longer change the profile.
			expect(harness.timeline).not.toContain("activate:provider-1")
			expect(constructedTaskConfig()?.apiConfiguration).toStrictEqual({
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "model-of-provider-1",
			})
		} finally {
			vi.useRealTimers()
		}
	})

	it("bounds the settle wait when a step that ignores the signal hangs", async () => {
		// The abort stops the signal-aware steps, but listConfig and getState do not
		// observe it: when the callback is stuck on one, the settle wait must stay
		// bounded so the restore still reaches Task construction instead of hanging
		// forever behind the timed-out queue entry (PR 2649 CR round on 414e8fc9,
		// ClineProvider.ts:1627).
		vi.useFakeTimers()
		try {
			const harness = makeRestoreHarness({
				profiles: [{ name: "provider-1", apiProvider: providerIdentifiers.anthropic }],
				activeProfileName: "provider-1",
			})
			// listConfig never resolves: the callback hangs before any mutation.
			vi.mocked(harness.listConfig).mockImplementation(() => new Promise(() => {}))

			const restore = harness.runRestore(makeHistoryItem("provider-1"))
			// The queue timeout fires; the catch aborts and starts the settle wait.
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
			// The settle-wait bound expires (the queue tail never settles).
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
			await restore

			expect(vi.mocked(Task).mock.calls.length).toBe(1)
			expect(harness.log).toHaveBeenCalledWith(expect.stringContaining("Continuing with current configuration."))
		} finally {
			vi.useRealTimers()
		}
	})

	it("fails the restore when the queue callback rejects with a non-timeout error", async () => {
		// Only the queue timeout reaches the restore error handler: a callback that
		// fails for a real reason must still fail the restore, so the caller's
		// rethrow branch cannot silently swallow callback errors (PR 2649 CR round
		// on 414e8fc9, ClineProvider.ts:1627).
		const harness = makeRestoreHarness({
			profiles: [{ name: "provider-1", apiProvider: providerIdentifiers.anthropic }],
			activeProfileName: "provider-1",
		})
		vi.mocked(harness.listConfig).mockRejectedValue(new Error("profile list read failed"))

		await expect(harness.runRestore(makeHistoryItem("provider-1"))).rejects.toThrow("profile list read failed")
		expect(vi.mocked(Task).mock.calls.length).toBe(0)
	})

	it("serializes the decision, activation and settings capture against a concurrent profile switch", async () => {
		// The whole read -> decide -> activate -> settings-capture sequence runs
		// inside the provider-profile mutation queue: a user switch enqueued before
		// the restore finishes must run only after the restore captured its settings,
		// so the task cannot be pinned to one profile name and built from another's
		// settings (PR 2649 human review, ClineProvider.ts:1620).
		//
		// The switch must be observable as PENDING while the restore is in flight
		// and must carry different settings, otherwise a restore that built the task
		// from the wrong profile's settings would still pass (PR 2649 CR round on
		// 414e8fc9, ClineProvider.restore-follows-active-profile.spec.ts:601).
		let releaseRestore!: () => void
		const restoreHeld = new Promise<void>((resolve) => {
			releaseRestore = resolve
		})
		let switchApplied = false
		const harness = makeRestoreHarness({
			profiles: [
				{ name: "provider-1", apiProvider: providerIdentifiers.anthropic },
				{ name: "provider-2", apiProvider: providerIdentifiers.openrouter },
			],
			activeProfileName: "provider-1",
			activateUnlockedImpl: async (name, _signal, record) => {
				if (name === "provider-1") {
					// Hold the restore's reactivation while the switch is enqueued.
					await restoreHeld
				}
				record(name)
				if (name === "provider-2") {
					switchApplied = true
				}
			},
			// The user switch arrives while the restore is in flight (right after its
			// profile snapshot): the real public method enqueues on the same
			// provider-profile mutation queue, so it can only run after the restore's
			// queue entry completes, which is after getState captured the settings.
			onListConfig: () => {
				void harness.provider.activateProviderProfile({ name: "provider-2" })
				// Profile B stays pending: the restore still holds the queue entry and
				// no activation ran yet.
				expect(switchApplied).toBe(false)
				expect(harness.timeline).not.toContain("activate:provider-2")
				releaseRestore()
			},
		})

		await harness.runRestore(makeHistoryItem("provider-1"))

		// B eventually ran, but only after the restore captured its settings.
		expect(switchApplied).toBe(true)
		expect(harness.timeline).toStrictEqual(["listConfig", "activate:provider-1", "getState", "activate:provider-2"])
		// The complete Task configuration comes from the restore's own capture (the
		// pinned profile's settings), never from the later switch to B.
		expect(constructedHistoryItem()?.apiConfigName).toBe("provider-1")
		expect(constructedTaskConfig()?.apiConfiguration).toStrictEqual({
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "model-of-provider-1",
		})
	})

	it("patches only apiConfigName so a newer token count survives the re-pin", async () => {
		// The caller's snapshot is stale: a concurrent save advanced the stored token
		// counts after the restore read its copy. The atomic patch must keep the
		// newer counts and change only the pin (PR 2649 human review,
		// ClineProvider.ts:1659).
		const storageRoot = await mkdtemp(join(tmpdir(), "zoo-970-repin-"))
		try {
			const store = new TaskHistoryStore(storageRoot)
			await store.upsert(makeHistoryItem("provider-1"))
			const staleSnapshot = store.get("task-1")
			// The concurrent save: newer token counts land after the snapshot was read.
			await store.upsert(makeHistoryItem("provider-1", { tokensIn: 500, tokensOut: 90 }))

			const harness = makeRestoreHarness({
				profiles: [
					{ name: "provider-1", apiProvider: providerIdentifiers.anthropic },
					{ name: "provider-2", apiProvider: providerIdentifiers.openrouter },
				],
				activeProfileName: "provider-2",
				taskHistoryStore: store,
			})

			await harness.runRestore(staleSnapshot as HistoryItem)

			const disk = JSON.parse(
				await readFile(join(storageRoot, "tasks", "task-1", "history_item.json"), "utf8"),
			) as HistoryItem
			expect(disk.apiConfigName).toBe("provider-2")
			expect(disk.tokensIn).toBe(500)
			expect(disk.tokensOut).toBe(90)
		} finally {
			await rm(storageRoot, { recursive: true, force: true })
		}
	})

	it("persists the re-pin even when the cancel-rehydrate copy carries circular task lineage", async () => {
		// cancelTaskInternal rehydrates with the LIVE rootTask/parentTask attached to
		// the history item ({ ...historyItem, rootTask, parentTask }). A full-copy
		// write of that record rejects with "Converting circular structure to JSON",
		// so the re-pin silently failed for subtasks. The atomic patch writes the
		// store's own record and must not touch the live references (PR 2649 human
		// review, ClineProvider.ts:1657).
		const storageRoot = await mkdtemp(join(tmpdir(), "zoo-970-cycle-"))
		try {
			const store = new TaskHistoryStore(storageRoot)
			await store.upsert(makeHistoryItem("provider-1"))
			const cached = store.get("task-1")

			const rootTask: Record<string, unknown> = { taskId: "root-1" }
			const parentTask: Record<string, unknown> = { taskId: "parent-1" }
			// The live Task objects reference each other and themselves.
			rootTask["parent"] = parentTask
			parentTask["root"] = rootTask
			rootTask["self"] = rootTask
			const enriched = { ...cached, rootTask, parentTask } as HistoryItem & {
				rootTask: unknown
				parentTask: unknown
			}

			const harness = makeRestoreHarness({
				profiles: [
					{ name: "provider-1", apiProvider: providerIdentifiers.anthropic },
					{ name: "provider-2", apiProvider: providerIdentifiers.openrouter },
				],
				activeProfileName: "provider-2",
				taskHistoryStore: store,
			})

			await harness.runRestore(enriched)

			const disk = JSON.parse(
				await readFile(join(storageRoot, "tasks", "task-1", "history_item.json"), "utf8"),
			) as HistoryItem
			expect(disk.apiConfigName).toBe("provider-2")
			// The constructed task still receives the live lineage.
			expect(constructedHistoryItem()?.apiConfigName).toBe("provider-2")
		} finally {
			await rm(storageRoot, { recursive: true, force: true })
		}
	})

	it("syncs the refreshed pin into the old task before its final save during a rehydrate", async () => {
		// During a restore of the current task the old task is stopped after the
		// re-pin write; its final save carries its own pin and would put the old
		// profile name back. The old task's pin must be synced to the refreshed pin
		// before the abort (PR 2649 human review, ClineProvider.ts:1670).
		const oldTask = {
			taskId: "task-1",
			instanceId: "old-instance",
			setTaskApiConfigName: vi.fn(),
			abortTask: vi.fn(async () => {}),
			emit: vi.fn(),
			clineMessages: [],
			apiConversationHistory: [],
		}
		const harness = makeRestoreHarness({
			profiles: [
				{ name: "provider-1", apiProvider: providerIdentifiers.anthropic },
				{ name: "provider-2", apiProvider: providerIdentifiers.openrouter },
			],
			activeProfileName: "provider-2",
			// Seed the real TaskRegistry with the old task so the rehydrate branch's
			// in-place replace runs; the double provides only the members the
			// rehydrate path touches (taskId, instanceId, abortTask, emit,
			// setTaskApiConfigName, message arrays).
			tasks: [oldTask as unknown as Task],
		})
		harness.records.set("task-1", makeHistoryItem("provider-1"))
		Object.assign(harness.provider, {
			getCurrentTask: vi.fn(() => oldTask),
			taskEventListeners: new WeakMap(),
			performPreparationTasks: vi.fn(async () => {}),
		})

		await harness.runRestore(makeHistoryItem("provider-1"))

		expect(oldTask.setTaskApiConfigName).toHaveBeenCalledWith("provider-2")
		// The sync must land before the abort, whose save would otherwise run last.
		expect(oldTask.setTaskApiConfigName.mock.invocationCallOrder[0]).toBeLessThan(
			oldTask.abortTask.mock.invocationCallOrder[0],
		)
	})
})

describe("ClineProvider deleteProviderProfile loads the fallback profile's settings", () => {
	// Failure sentences these tests prevent:
	// 1. Deleting the active profile changes the active name but not the settings,
	//    so a later task restore pins the new name and runs the deleted profile's
	//    settings (PR 2649 human review, ClineProvider.ts:1617).
	// 2. Deleting a profile that is not active re-loads settings for no reason.
	function makeDeleteHarness(currentApiConfigName: string | undefined) {
		const setValues = vi.fn(async () => {})
		const log = vi.fn()
		const activateProviderProfileUnlocked = vi.fn(async () => {})
		const provider = makeProviderStub({
			log,
			contextProxy: {
				globalStorageUri: { fsPath: "/tmp" },
				getValues: vi.fn(() => ({ currentApiConfigName })),
				setValues,
			},
		})
		Object.assign(provider, {
			getProviderProfileEntries: vi.fn(() => [
				{ id: "entry-1", name: "provider-1", apiProvider: providerIdentifiers.anthropic },
				{ id: "entry-2", name: "provider-2", apiProvider: providerIdentifiers.openrouter },
			]),
			updateGlobalState: vi.fn(async () => {}),
			activateProviderProfileUnlocked,
			activateProviderProfile: ClineProvider.prototype["activateProviderProfile"],
			enqueueProviderProfileMutation: ClineProvider.prototype["enqueueProviderProfileMutation"],
			withProviderProfileMutationTimeout: ClineProvider.prototype["withProviderProfileMutationTimeout"],
			providerProfileMutationQueue: Promise.resolve(),
			postStateToWebview: vi.fn(async () => {}),
		})
		const deleteProviderProfile = ClineProvider.prototype["deleteProviderProfile"]
		return {
			setValues,
			activateProviderProfileUnlocked,
			log,
			run: (entry: ProviderSettingsEntry) => deleteProviderProfile.call(provider, entry),
		}
	}

	it("activates the fallback profile when the deleted profile was active", async () => {
		const harness = makeDeleteHarness("provider-1")

		await harness.run({ id: "entry-1", name: "provider-1" })

		// The stored active name and the loaded settings must move together: the
		// fallback activation runs after the store write.
		expect(harness.activateProviderProfileUnlocked).toHaveBeenCalledWith(
			{ name: "provider-2" },
			undefined,
			expect.any(AbortSignal),
		)
		expect(harness.setValues.mock.invocationCallOrder[0]).toBeLessThan(
			harness.activateProviderProfileUnlocked.mock.invocationCallOrder[0],
		)
	})

	it("does not activate anything when the deleted profile was not active", async () => {
		const harness = makeDeleteHarness("provider-2")

		await harness.run({ id: "entry-1", name: "provider-1" })

		expect(harness.activateProviderProfileUnlocked).not.toHaveBeenCalled()
		expect(harness.setValues).toHaveBeenCalledWith(expect.objectContaining({ currentApiConfigName: "provider-2" }))
	})

	it("keeps the deletion when the fallback activation rejects", async () => {
		const harness = makeDeleteHarness("provider-1")
		harness.activateProviderProfileUnlocked.mockRejectedValueOnce(new Error("activation failed"))

		await expect(harness.run({ id: "entry-1", name: "provider-1" })).resolves.toBeUndefined()

		expect(harness.log).toHaveBeenCalledWith(expect.stringContaining("Failed to activate profile 'provider-2'"))
	})
})
