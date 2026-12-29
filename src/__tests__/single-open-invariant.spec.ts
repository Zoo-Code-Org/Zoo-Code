// npx vitest run __tests__/single-open-invariant.spec.ts

import { describe, it, expect, vi, beforeEach } from "vitest"
import { type OutputChannel } from "vscode"
import { ClineProvider } from "../core/webview/ClineProvider"
import { TaskRegistry } from "../core/task/TaskRegistry"
import { TaskScheduler } from "../core/task/TaskScheduler"
import { Task } from "../core/task/Task"
import { API } from "../extension/api"
import { OrganizationAllowListViolationError } from "../utils/errors"
import * as ProfileValidatorMod from "../shared/ProfileValidator"
import type { OrganizationAllowList, ProviderSettings, RooCodeSettings } from "@roo-code/types"
import { CloudService } from "@roo-code/cloud"
import { retiredProviderIdentifiers } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"
import { ContextProxy } from "../core/config/ContextProxy"
import { makeClineProviderFactory } from "../test-utils/provider"
import { makeExtensionContext } from "../test-utils/vscode"
import { TaskSupersededError } from "../utils/errors"

type PrivateClineProviderMethods = {
	createTask: (
		this: unknown,
		text?: string,
		images?: string[],
		parentTask?: Task,
		options?: Parameters<ClineProvider["createTask"]>[3],
	) => ReturnType<ClineProvider["createTask"]>
	createTaskWithHistoryItem: (
		this: unknown,
		...args: Parameters<ClineProvider["createTaskWithHistoryItem"]>
	) => ReturnType<ClineProvider["createTaskWithHistoryItem"]>
	evictCurrentTask: (this: unknown) => ReturnType<ClineProvider["evictCurrentTask"]>
}

const privateClineProvider = ClineProvider.prototype as unknown as PrivateClineProviderMethods

const signIn = vi.hoisted(() => ({ signedOut: false }))
vi.mock("../services/zoo-code-auth", async (importOriginal) => ({
	...(await importOriginal<typeof import("../services/zoo-code-auth")>()),
	resolveZooGatewaySessionToken: (profileToken?: string) => (signIn.signedOut ? undefined : profileToken),
}))

// Mock Task class used by ClineProvider to avoid heavy startup
vi.mock("../core/task/Task", () => {
	class TaskStub {
		public taskId: string
		public instanceId = "inst"
		public parentTask?: unknown
		public apiConfiguration: unknown
		public rootTask?: unknown
		public abort = false
		public abandoned = false
		// The real one also marks the task before it first waits.
		public abortTask = vi.fn(async (isAbandoned = false) => {
			this.abort = true
			if (isAbandoned) this.abandoned = true
		})
		constructor(opts: {
			historyItem?: { id: string }
			parentTask?: unknown
			apiConfiguration?: unknown
			onCreated?: (t: TaskStub) => void
		}) {
			this.taskId = opts.historyItem?.id ?? `task-${Math.random().toString(36).slice(2, 8)}`
			this.parentTask = opts.parentTask
			this.apiConfiguration = opts.apiConfiguration ?? { apiProvider: providerIdentifiers.anthropic }
			opts.onCreated?.(this)
		}
		start() {}
		run() {
			return Promise.resolve()
		}
		on() {}
		off() {}
		emit() {}
	}
	return { Task: TaskStub }
})

describe("Single-open-task invariant", () => {
	const refuse = () => {
		throw new Error("keep the open task")
	}

	beforeEach(() => {
		vi.restoreAllMocks()
	})

	it("User-initiated create: closes existing before opening new", async () => {
		// Allow profile
		vi.spyOn(ProfileValidatorMod.ProfileValidator, "isProfileAllowed").mockReturnValue(true)

		const removeClineFromStack = vi.fn().mockResolvedValue(undefined)
		const addClineToStack = vi.fn().mockResolvedValue(undefined)
		const schedulespy = vi.fn().mockResolvedValue(undefined)

		const existingTask = { taskId: "existing-1", abort: false, abandoned: false }
		const registry = new TaskRegistry()
		registry.push(existingTask as unknown as Task)
		const provider = {
			taskRegistry: registry,
			taskScheduler: { schedule: schedulespy },
			getCurrentTask: vi.fn(() => existingTask),
			taskHistoryStore: { get: vi.fn(() => undefined) },
			markDelegatedChildInterrupted: vi.fn().mockResolvedValue(undefined),
			get evictCurrentTask() {
				return privateClineProvider.evictCurrentTask.bind(this)
			},
			setValues: vi.fn(),
			getState: vi.fn().mockResolvedValue({
				apiConfiguration: { apiProvider: providerIdentifiers.anthropic, consecutiveMistakeLimit: 0 },
				organizationAllowList: "*",
				enableCheckpoints: true,
				checkpointTimeout: 60,
				cloudUserInfo: null,
			}),
			removeClineFromStack,
			addClineToStack,
			setProviderProfile: vi.fn(),
			log: vi.fn(),
			getStateToPostToWebview: vi.fn(),
			providerSettingsManager: { getModeConfigId: vi.fn(), listConfig: vi.fn() },
			customModesManager: { getCustomModes: vi.fn().mockResolvedValue([]) },
			taskCreationCallback: vi.fn(),
			contextProxy: {
				extensionUri: {},
				setValue: vi.fn(),
				getValue: vi.fn(),
				setProviderSettings: vi.fn(),
				getProviderSettings: vi.fn(() => ({})),
			},
		} as unknown as ClineProvider

		await expect(
			privateClineProvider.createTask.call(provider, "Refused", undefined, undefined, { beforeReplace: refuse }),
		).rejects.toThrow("keep the open task")
		expect(removeClineFromStack).not.toHaveBeenCalled()
		expect(addClineToStack).not.toHaveBeenCalled()

		let release = () => {}
		const beforeRun = vi.fn(() => new Promise<void>((resolve) => (release = resolve)))
		const created = vi.fn()
		const creating = privateClineProvider.createTask
			.call(provider, "New task", undefined, undefined, { beforeRun })
			.then(created)
		await vi.waitFor(() => expect(beforeRun).toHaveBeenCalled())
		// Lets everything that does not wait for beforeRun finish first.
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(addClineToStack).toHaveBeenCalledTimes(1)
		expect(schedulespy).not.toHaveBeenCalled()
		expect(created).not.toHaveBeenCalled()

		release()
		await creating
		expect(created).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId: expect.any(String) }))
		expect(beforeRun).toHaveBeenCalledTimes(1)
		expect(removeClineFromStack).toHaveBeenCalledTimes(1)
		expect(addClineToStack).toHaveBeenCalledTimes(1)
		expect(schedulespy).toHaveBeenCalledTimes(1)
	})

	describe("a start the organization's policy refuses", () => {
		const allowList: OrganizationAllowList = {
			allowAll: false,
			providers: { [providerIdentifiers.anthropic]: { allowAll: false, models: ["allowed-model"] } },
		}
		const profile = (apiModelId: string): ProviderSettings => ({
			apiProvider: providerIdentifiers.anthropic,
			apiModelId,
		})
		const savedProfiles: Record<string, ProviderSettings> = {
			allowed: profile("allowed-model"),
			denied: profile("denied-model"),
			// The seeded default profile holds only an id.
			withoutProvider: {},
		}
		const anyAnthropicModel: OrganizationAllowList = {
			allowAll: false,
			providers: { [providerIdentifiers.anthropic]: { allowAll: true } },
		}

		/** Settings are saved and read by the real code. Only storage and the task's side effects are doubles. */
		async function makeProvider(current: ProviderSettings, organizationAllowList = allowList) {
			vi.spyOn(CloudService, "instance", "get").mockReturnValue({
				getAllowList: async () => organizationAllowList,
				getUserInfo: () => null,
				isAuthenticated: () => false,
			} as unknown as CloudService)

			const context = makeExtensionContext()
			const contextProxy = new ContextProxy(context)
			await contextProxy.setProviderSettings(current)
			const addClineToStack = vi.fn().mockResolvedValue(undefined)
			const getProfile = async ({ name }: { name: string }) => ({ name, ...savedProfiles[name] })
			const provider = Object.assign(Object.create(ClineProvider.prototype) as object, {
				context,
				contextProxy,
				taskRegistry: new TaskRegistry(),
				taskScheduler: { schedule: vi.fn().mockResolvedValue(undefined) },
				log: vi.fn(),
				addClineToStack,
				evictCurrentTask: vi.fn().mockResolvedValue(undefined),
				setProviderProfile: vi.fn(async (name: string) =>
					contextProxy.setProviderSettings(savedProfiles[name]),
				),
				customModesManager: { getCustomModes: async () => [] },
				taskHistoryStore: { getAll: () => [] },
				providerSettingsManager: { getProfile },
			})
			const start = (configuration?: RooCodeSettings) =>
				ClineProvider.prototype.createTask.call(
					provider as unknown as ClineProvider,
					"New task",
					undefined,
					undefined,
					{},
					configuration,
				)
			return { provider, contextProxy, start, addClineToStack }
		}

		it.each<{ name: string; current: string; configuration?: RooCodeSettings }>([
			{ name: "the current settings", current: "denied" },
			{ name: "a named profile", current: "allowed", configuration: { currentApiConfigName: "denied" } },
			{ name: "settings sent with the request", current: "allowed", configuration: savedProfiles.denied },
			{
				name: "a named profile without a provider",
				current: "allowed",
				configuration: { currentApiConfigName: "withoutProvider" },
			},
			{
				name: "a retired provider",
				current: "allowed",
				configuration: { apiProvider: retiredProviderIdentifiers.groq },
			},
			{
				name: "a provider this version does not know",
				current: "allowed",
				configuration: { apiProvider: "glama" as ProviderSettings["apiProvider"] },
			},
		])("leaves the open task and its settings alone when it refuses $name", async ({ current, configuration }) => {
			const { provider, contextProxy, start } = await makeProvider(savedProfiles[current])
			const before = contextProxy.getValues()

			await expect(start(configuration)).rejects.toBeInstanceOf(OrganizationAllowListViolationError)

			expect(provider.evictCurrentTask).not.toHaveBeenCalled()
			expect(provider.setProviderProfile).not.toHaveBeenCalled()
			expect(contextProxy.getValues()).toEqual(before)
		})

		it.each<{ name: string; configuration: RooCodeSettings; organizationAllowList?: OrganizationAllowList }>([
			{ name: "a named profile", configuration: { currentApiConfigName: "allowed" } },
			{ name: "settings sent with the request", configuration: savedProfiles.allowed },
			{
				name: "a named profile without a provider",
				configuration: { currentApiConfigName: "withoutProvider" },
				organizationAllowList: anyAnthropicModel,
			},
			{
				name: "a request that clears the provider",
				configuration: { apiProvider: undefined },
				organizationAllowList: anyAnthropicModel,
			},
			{
				name: "a request with the legacy Roo provider",
				configuration: { apiProvider: retiredProviderIdentifiers.roo, apiModelId: "roo-model" },
				organizationAllowList: anyAnthropicModel,
			},
		])("replaces the open task when it allows $name, whatever the current settings", async (request) => {
			const current = request.organizationAllowList
				? { apiProvider: providerIdentifiers.openrouter }
				: savedProfiles.denied
			const { provider, start, addClineToStack } = await makeProvider(current, request.organizationAllowList)

			const task = await start(request.configuration)

			expect(provider.evictCurrentTask).toHaveBeenCalledTimes(1)
			expect(addClineToStack).toHaveBeenCalledExactlyOnceWith(task)
			expect(task.apiConfiguration.apiProvider).toBe(providerIdentifiers.anthropic)
		})
	})

	it("Subtask create: keeps existing task open when parentTask is provided", async () => {
		vi.spyOn(ProfileValidatorMod.ProfileValidator, "isProfileAllowed").mockReturnValue(true)

		const removeClineFromStack = vi.fn().mockResolvedValue(undefined)
		const addClineToStack = vi.fn().mockResolvedValue(undefined)
		const parentTask = { taskId: "parent-1", abort: false, abandoned: false }
		const registry2 = new TaskRegistry()
		registry2.push(parentTask as unknown as Task)

		const provider = {
			taskRegistry: registry2,
			taskScheduler: new TaskScheduler(),
			setValues: vi.fn(),
			getState: vi.fn().mockResolvedValue({
				apiConfiguration: { apiProvider: providerIdentifiers.anthropic, consecutiveMistakeLimit: 0 },
				organizationAllowList: "*",
				enableCheckpoints: true,
				checkpointTimeout: 60,
				cloudUserInfo: null,
			}),
			removeClineFromStack,
			addClineToStack,
			setProviderProfile: vi.fn(),
			log: vi.fn(),
			getStateToPostToWebview: vi.fn(),
			providerSettingsManager: { getModeConfigId: vi.fn(), listConfig: vi.fn() },
			customModesManager: { getCustomModes: vi.fn().mockResolvedValue([]) },
			taskCreationCallback: vi.fn(),
			contextProxy: {
				extensionUri: {},
				setValue: vi.fn(),
				getValue: vi.fn(),
				setProviderSettings: vi.fn(),
				getProviderSettings: vi.fn(() => ({})),
			},
		} as unknown as ClineProvider

		await privateClineProvider.createTask.call(provider, "Subtask", undefined, parentTask as unknown as Task)

		expect(removeClineFromStack).not.toHaveBeenCalled()
		expect(addClineToStack).toHaveBeenCalledTimes(1)
	})

	it("History resume path always closes current before rehydration (non-rehydrating case)", async () => {
		const removeClineFromStack = vi.fn().mockResolvedValue(undefined)
		const addClineToStack = vi.fn().mockResolvedValue(undefined)
		const updateGlobalState = vi.fn().mockResolvedValue(undefined)
		const schedulespy = vi.fn().mockResolvedValue(undefined)

		const provider = {
			getCurrentTask: vi.fn(() => undefined), // ensure not rehydrating
			taskHistoryStore: { get: vi.fn(() => undefined) },
			markDelegatedChildInterrupted: vi.fn().mockResolvedValue(undefined),
			get evictCurrentTask() {
				return privateClineProvider.evictCurrentTask.bind(this)
			},
			removeClineFromStack,
			addClineToStack,
			updateGlobalState,
			log: vi.fn(),
			customModesManager: { getCustomModes: vi.fn().mockResolvedValue([]) },
			providerSettingsManager: {
				getModeConfigId: vi.fn().mockResolvedValue(undefined),
				listConfig: vi.fn().mockResolvedValue([]),
			},
			getState: vi.fn().mockResolvedValue({
				apiConfiguration: { apiProvider: providerIdentifiers.anthropic, consecutiveMistakeLimit: 0 },
				enableCheckpoints: true,
				checkpointTimeout: 60,
				experiments: {},
				cloudUserInfo: null,
				taskSyncEnabled: false,
			}),
			// Methods used by createTaskWithHistoryItem for pending edit cleanup
			getPendingEditOperation: vi.fn().mockReturnValue(undefined),
			clearPendingEditOperation: vi.fn(),
			taskScheduler: { schedule: schedulespy },
			context: { extension: { packageJSON: {} }, globalStorageUri: { fsPath: "/tmp" } },
			contextProxy: {
				extensionUri: {},
				getValue: vi.fn(),
				setValue: vi.fn(),
				setProviderSettings: vi.fn(),
				getProviderSettings: vi.fn(() => ({})),
			},
			postStateToWebview: vi.fn(),
		} as unknown as ClineProvider

		const historyItem = {
			id: "hist-1",
			number: 1,
			ts: Date.now(),
			task: "Task",
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
			workspace: "/tmp",
		}

		await expect(
			privateClineProvider.createTaskWithHistoryItem.call(provider, historyItem, { beforeReplace: refuse }),
		).rejects.toThrow("keep the open task")
		expect(removeClineFromStack).not.toHaveBeenCalled()
		expect(updateGlobalState).not.toHaveBeenCalled()

		const task = await privateClineProvider.createTaskWithHistoryItem.call(provider, historyItem)
		expect(task).toBeTruthy()
		expect(removeClineFromStack).toHaveBeenCalledTimes(1)
		expect(addClineToStack).toHaveBeenCalledTimes(1)
		expect(schedulespy).toHaveBeenCalledTimes(1)
	})

	it.each([
		["a resume asked for from outside the chat", true],
		["a resume in the chat", false],
	])("a task opened while %s is being restored (guarded: %s)", async (_name, guarded) => {
		const registry = new TaskRegistry()
		const newer = { taskId: "newer", instanceId: "newer-1" } as unknown as Task
		const schedule = vi.fn().mockResolvedValue(undefined)
		const addClineToStack = vi.fn(async (task: Task) => void registry.push(task))
		const provider = {
			getCurrentTask: vi.fn(() => registry.current),
			taskEventListeners: new WeakMap(),
			evictCurrentTask: vi.fn().mockResolvedValue(undefined),
			addClineToStack,
			updateGlobalState: vi.fn().mockResolvedValue(undefined),
			log: vi.fn(),
			customModesManager: { getCustomModes: vi.fn().mockResolvedValue([]) },
			providerSettingsManager: {
				getModeConfigId: vi.fn().mockResolvedValue(undefined),
				listConfig: vi.fn().mockResolvedValue([]),
			},
			getState: vi.fn(async () => {
				if (!registry.current) registry.push(newer)
				return { apiConfiguration: { apiProvider: providerIdentifiers.anthropic }, experiments: {} }
			}),
			getPendingEditOperation: vi.fn().mockReturnValue(undefined),
			taskScheduler: { schedule },
			context: { extension: { packageJSON: {} }, globalStorageUri: { fsPath: "/tmp" } },
			contextProxy: { getValue: vi.fn(), getProviderSettings: vi.fn(() => ({})) },
		} as unknown as ClineProvider
		const historyItem = { id: "h", number: 1, ts: 1, task: "T", tokensIn: 0, tokensOut: 0, totalCost: 0 }
		const resumed = privateClineProvider.createTaskWithHistoryItem.call(
			provider,
			historyItem,
			guarded ? { beforeReplace: () => {} } : undefined,
		)

		if (guarded) {
			await expect(resumed).rejects.toBeInstanceOf(TaskSupersededError)
			expect(registry.current).toBe(newer)
			expect(schedule).not.toHaveBeenCalled()
		} else {
			await resumed
			expect(schedule).toHaveBeenCalledTimes(1)
		}
	})

	describe("a task the user opens while the open one is still closing", () => {
		const historyItem = {
			id: "h",
			number: 1,
			ts: 1,
			task: "T",
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
			mode: "code",
		}

		function makeProvider() {
			const registry = new TaskRegistry()
			registry.push({ taskId: "open", instanceId: "open-1" } as unknown as Task)
			const newer = { taskId: "newer", instanceId: "newer-1" } as unknown as Task
			const updateGlobalState = vi.fn().mockResolvedValue(undefined)
			const schedule = vi.fn().mockResolvedValue(undefined)
			const provider = Object.assign(Object.create(ClineProvider.prototype) as object, {
				taskRegistry: registry,
				taskEventListeners: new WeakMap(),
				// The real one also takes the task off the stack first, then waits for it to stop.
				evictCurrentTask: vi.fn(async () => {
					registry.remove("open")
					await Promise.resolve()
					registry.push(newer)
				}),
				addClineToStack: vi.fn(async (task: Task) => void registry.push(task)),
				performPreparationTasks: vi.fn().mockResolvedValue(undefined),
				updateGlobalState,
				log: vi.fn(),
				customModesManager: { getCustomModes: vi.fn().mockResolvedValue([]) },
				providerSettingsManager: {
					getModeConfigId: vi.fn().mockResolvedValue(undefined),
					listConfig: vi.fn().mockResolvedValue([]),
				},
				getState: vi.fn().mockResolvedValue({
					apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
					organizationAllowList: { allowAll: true, providers: {} },
					experiments: {},
				}),
				getPendingEditOperation: vi.fn().mockReturnValue(undefined),
				taskScheduler: { schedule },
				context: { workspaceState: { get: vi.fn() } },
				contextProxy: { getValue: vi.fn(), getProviderSettings: vi.fn(() => ({})), setValues: vi.fn() },
				setValues: vi.fn(),
			}) as unknown as ClineProvider
			return { provider, registry, newer, updateGlobalState, schedule }
		}

		const beforeReplace = () => {}

		it("stays open when a resume from outside the chat loses to it, and keeps its mode", async () => {
			const { provider, registry, newer, updateGlobalState, schedule } = makeProvider()
			await expect(
				privateClineProvider.createTaskWithHistoryItem.call(provider, { ...historyItem }, { beforeReplace }),
			).rejects.toBeInstanceOf(TaskSupersededError)
			expect(registry.getAll()).toEqual([newer])
			expect(updateGlobalState).not.toHaveBeenCalled()
			expect(schedule).not.toHaveBeenCalled()
		})

		it.each(["getCustomModes", "listConfig"] as const)(
			"keeps its mode and profile when it opens while the resume waits for %s",
			async (step) => {
				const { provider, registry, newer, updateGlobalState } = makeProvider()
				const activateProviderProfile = vi.fn().mockResolvedValue(undefined)
				Object.assign(provider, {
					activateProviderProfile,
					evictCurrentTask: vi.fn(async () => void registry.remove("open")),
				})
				vi.spyOn(provider.customModesManager, "getCustomModes").mockImplementation(async () => {
					if (step === "getCustomModes") registry.push(newer)
					return []
				})
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockImplementation(async () => {
					if (step === "listConfig") registry.push(newer)
					return [{ id: "p", name: "saved", apiProvider: providerIdentifiers.anthropic }]
				})
				await expect(
					privateClineProvider.createTaskWithHistoryItem.call(
						provider,
						{ ...historyItem, apiConfigName: "saved" },
						{ beforeReplace },
					),
				).rejects.toBeInstanceOf(TaskSupersededError)
				expect(registry.getAll()).toEqual([newer])
				expect(activateProviderProfile).not.toHaveBeenCalled()
				if (step === "getCustomModes") expect(updateGlobalState).not.toHaveBeenCalled()
			},
		)

		it.each([
			{ step: "activateProfile", item: { ...historyItem, apiConfigName: "saved" } },
			{ step: "listConfig", item: { ...historyItem, apiConfigName: "saved" } },
			{ step: "activateProfile", item: { ...historyItem, apiConfigName: undefined } },
			{ step: "listConfig", item: { ...historyItem, apiConfigName: undefined } },
		] as const)(
			"keeps its profile when it opens during $step of the profile $item.apiConfigName being restored",
			async ({ step, item }) => {
				const { provider, registry, newer } = makeProvider()
				const saved = { id: "p", name: "saved", apiProvider: providerIdentifiers.anthropic } as const
				let activating = false
				// The context has no name until a profile is activated; the store calls that one "default".
				const contextName = step === "listConfig" ? "kept" : undefined
				let storedName = contextName ?? "default"
				const contextProxy = {
					getValue: vi.fn((key: string) => (key === "currentApiConfigName" ? contextName : undefined)),
					setValue: vi.fn().mockResolvedValue(undefined),
					setProviderSettings: vi.fn().mockResolvedValue(undefined),
				}
				Object.assign(provider, {
					contextProxy,
					providerProfileMutationQueue: Promise.resolve(),
					localModeConfigIds: new Map([["code", "p"]]),
					evictCurrentTask: vi.fn(async () => void registry.remove("open")),
					providerSettingsManager: {
						getProfile: async () => saved,
						activateProfile: async ({ name }: { name: string }) => {
							storedName = name
							if (!activating && step === "activateProfile") registry.push(newer)
							activating = true
							return saved
						},
						listConfig: async () => {
							if (activating && step === "listConfig") registry.push(newer)
							return [saved]
						},
					},
				})
				await expect(
					privateClineProvider.createTaskWithHistoryItem.call(provider, item, { beforeReplace }),
				).rejects.toBeInstanceOf(TaskSupersededError)
				expect(activating).toBe(true)
				expect(registry.getAll()).toEqual([newer])
				expect(contextProxy.setValue).not.toHaveBeenCalled()
				expect(contextProxy.setProviderSettings).not.toHaveBeenCalled()
				expect(storedName).toBe(contextName ?? "default")
			},
		)

		it.each([
			{ when: "before the open task closes", changedAtOnce: true },
			{ when: "while the open task closes", changedAtOnce: false },
		])("never lets a resume limited to one provider activate another, changed $when", async ({ changedAtOnce }) => {
			const { provider, registry } = makeProvider()
			const open = registry.current
			let apiProvider: string = changedAtOnce ? providerIdentifiers.openrouter : providerIdentifiers.zooGateway
			const setProviderSettings = vi.fn()
			const saved = () => ({ id: "p", name: "saved", apiProvider })
			Object.assign(provider, {
				contextProxy: { getValue: vi.fn(), setValue: vi.fn(), setProviderSettings },
				providerProfileMutationQueue: Promise.resolve(),
				evictCurrentTask: vi.fn(async () => {
					registry.remove("open")
					apiProvider = providerIdentifiers.openrouter
				}),
				assertConfigurationAllowed: vi.fn(),
				providerSettingsManager: { activateProfile: async () => saved(), listConfig: async () => [saved()] },
			})
			await expect(
				privateClineProvider.createTaskWithHistoryItem.call(
					provider,
					{ ...historyItem, apiConfigName: "saved" },
					{ beforeReplace, onlyProvider: providerIdentifiers.zooGateway },
				),
			).rejects.toThrow("can only be resumed in the IDE")
			expect(setProviderSettings).not.toHaveBeenCalled()
			expect(registry.getAll()).toEqual(changedAtOnce ? [open] : [])
		})

		it.each([
			{ profile: "its own profile", apiConfigName: "saved", checked: "saved" },
			{ profile: "the profile in use, when its own is gone", apiConfigName: "gone", checked: undefined },
		])("keeps the open task when the organization blocks $profile", async ({ apiConfigName, checked }) => {
			const { provider, registry } = makeProvider()
			const open = registry.current
			const refused = new Error("blocked")
			const assertConfigurationAllowed = vi.fn().mockRejectedValue(refused)
			const evictCurrentTask = vi.fn()
			Object.assign(provider, { assertConfigurationAllowed, evictCurrentTask })
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ id: "p", name: "saved", apiProvider: providerIdentifiers.zooGateway },
			])
			await expect(
				privateClineProvider.createTaskWithHistoryItem.call(
					provider,
					{ ...historyItem, apiConfigName },
					{ beforeReplace, onlyProvider: providerIdentifiers.zooGateway },
				),
			).rejects.toBe(refused)
			expect(assertConfigurationAllowed).toHaveBeenCalledExactlyOnceWith({ currentApiConfigName: checked })
			expect(evictCurrentTask).not.toHaveBeenCalled()
			expect(registry.getAll()).toEqual([open])
		})

		it.each([{ apiConfigName: "saved" }, { apiConfigName: "gone" }])(
			"resumes a task limited to one provider when its profile is $apiConfigName",
			async ({ apiConfigName }) => {
				const { provider, registry, schedule } = makeProvider()
				const saved = { id: "p", name: "saved", apiProvider: providerIdentifiers.zooGateway }
				const activateProviderProfile = vi.fn(
					async (_args: unknown, options?: { beforeApply?: (profile?: object) => void }) =>
						options?.beforeApply?.(saved),
				)
				Object.assign(provider, {
					activateProviderProfile,
					assertConfigurationAllowed: vi.fn(),
					evictCurrentTask: vi.fn(async () => void registry.remove("open")),
				})
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([saved])
				const task = await privateClineProvider.createTaskWithHistoryItem.call(
					provider,
					{ ...historyItem, apiConfigName },
					{ beforeReplace, onlyProvider: providerIdentifiers.zooGateway },
				)
				expect(activateProviderProfile).toHaveBeenCalledTimes(apiConfigName === "saved" ? 1 : 0)
				expect(registry.getAll()).toEqual([task])
				expect(schedule).toHaveBeenCalledTimes(1)
			},
		)

		it.each([{ replaced: true }, { replaced: false }])(
			"is not disturbed when it opens while the task being restored in place stops (replaced: $replaced)",
			async ({ replaced }) => {
				const { provider, registry, newer, schedule } = makeProvider()
				Object.assign(registry.current!, {
					abortTask: async () => {
						registry.remove("open")
						if (replaced) registry.push(newer)
					},
				})
				await expect(
					privateClineProvider.createTaskWithHistoryItem.call(
						provider,
						{ ...historyItem, id: "open", mode: undefined },
						{ beforeReplace },
					),
				).rejects.toBeInstanceOf(TaskSupersededError)
				expect(registry.getAll()).toEqual(replaced ? [newer] : [])
				expect(schedule).not.toHaveBeenCalled()
			},
		)

		it("still gets a copy that can continue when the remote session ends while the old copy stops", async () => {
			const { provider, registry, schedule } = makeProvider()
			const open = registry.current!
			let sessionOn = true
			Object.assign(open, { abortTask: async () => void (sessionOn = false) })
			const restored = await privateClineProvider.createTaskWithHistoryItem.call(
				provider,
				{ ...historyItem, id: "open", mode: undefined },
				{
					beforeReplace: () => {
						if (!sessionOn) throw new Error("session ended")
					},
				},
			)
			expect(restored).not.toBe(open)
			expect(registry.getAll()).toEqual([restored])
			expect(schedule).toHaveBeenCalledTimes(1)
		})

		it.each(["start", "resume while evicting", "resume while restoring"] as const)(
			"does not open or run a task when the remote session ends during a %s",
			async (step) => {
				const { provider, registry, schedule } = makeProvider()
				let sessionOn = true
				Object.assign(provider, {
					evictCurrentTask: vi.fn(async () => {
						registry.remove("open")
						await Promise.resolve()
						if (step !== "resume while restoring") sessionOn = false
					}),
				})
				if (step === "resume while restoring") {
					vi.mocked(provider.getState).mockImplementationOnce(async () => {
						sessionOn = false
						return { apiConfiguration: {}, experiments: {} } as Awaited<
							ReturnType<ClineProvider["getState"]>
						>
					})
				}
				const options = {
					beforeReplace: () => {
						if (!sessionOn) throw new Error("session ended")
					},
				}
				await expect(
					step === "start"
						? privateClineProvider.createTask.call(provider, "New", undefined, undefined, options)
						: privateClineProvider.createTaskWithHistoryItem.call(
								provider,
								{ ...historyItem, mode: undefined },
								options,
							),
				).rejects.toThrow("session ended")
				expect(registry.getAll()).toEqual([])
				expect(schedule).not.toHaveBeenCalled()
			},
		)

		it("stays open when a start from outside the chat loses to it", async () => {
			const { provider, registry, newer, schedule } = makeProvider()
			await expect(
				privateClineProvider.createTask.call(provider, "New", undefined, undefined, { beforeReplace }),
			).rejects.toBeInstanceOf(TaskSupersededError)
			expect(registry.getAll()).toEqual([newer])
			expect(schedule).not.toHaveBeenCalled()
		})

		it("does not get in the way of a start in the chat", async () => {
			const { provider, schedule } = makeProvider()
			await privateClineProvider.createTask.call(provider, "New")
			expect(schedule).toHaveBeenCalledTimes(1)
		})

		it("comes back stopped and never runs when the user closes it before it starts", async () => {
			const { provider, registry } = makeProvider()
			const run = vi.spyOn(Task.prototype, "run")
			Object.assign(provider, { evictCurrentTask: vi.fn(async () => void registry.remove("open")) })
			Object.assign(provider, { taskScheduler: new TaskScheduler() })
			let openWhileStarting: Task | undefined
			const task = await privateClineProvider.createTask.call(provider, "New", undefined, undefined, {
				beforeReplace,
				beforeRun: async () => {
					openWhileStarting = registry.current
					await provider.clearTask()
				},
			})
			await Promise.resolve()
			expect(openWhileStarting).toBe(task)
			expect(registry.getAll()).toEqual([])
			expect(task).toMatchObject({ abort: true, abandoned: true })
			expect(run).not.toHaveBeenCalled()
		})

		it("is reported as the reason when the task being restored in place was replaced by it", async () => {
			const { provider, registry, newer, schedule } = makeProvider()
			vi.mocked(provider.getState).mockImplementationOnce(async () => {
				registry.remove("open")
				registry.push(newer)
				return { apiConfiguration: {}, experiments: {} } as Awaited<ReturnType<ClineProvider["getState"]>>
			})
			await expect(
				privateClineProvider.createTaskWithHistoryItem.call(
					provider,
					{ ...historyItem, id: "open", mode: undefined },
					{ beforeReplace },
				),
			).rejects.toBeInstanceOf(TaskSupersededError)
			expect(registry.getAll()).toEqual([newer])
			expect(schedule).not.toHaveBeenCalled()
		})

		it("does not replace the open copy of a task when that is no longer allowed once it is restored", async () => {
			const { provider, registry, schedule } = makeProvider()
			const open = registry.current
			let sessionOn = true
			vi.mocked(provider.getState).mockImplementationOnce(async () => {
				sessionOn = false
				return { apiConfiguration: {}, experiments: {} } as Awaited<ReturnType<ClineProvider["getState"]>>
			})
			// Discarding an unused copy would stop the open task's command, which is found by the ID they share.
			const taskCreationCallback = vi.fn()
			Object.assign(provider, { taskCreationCallback })
			await expect(
				privateClineProvider.createTaskWithHistoryItem.call(
					provider,
					{ ...historyItem, id: "open", mode: undefined },
					{
						beforeReplace: () => {
							if (!sessionOn) throw new Error("session ended")
						},
					},
				),
			).rejects.toThrow("session ended")
			expect(registry.getAll()).toEqual([open])
			expect(schedule).not.toHaveBeenCalled()
			expect(taskCreationCallback).not.toHaveBeenCalled()
		})

		it.each([
			{ when: "the session ended", picked: undefined, opened: false, kept: "architect" },
			{ when: "the user picked another mode", picked: ["debug"], opened: false, kept: "debug" },
			{
				when: "the user picked another mode and came back",
				picked: ["debug", "code"],
				opened: false,
				kept: "code",
			},
			// The user's new task started in the restored mode, so the IDE stays in it.
			{ when: "the user opened a task", picked: undefined, opened: true, kept: "code" },
		])("leaves the IDE in $kept mode when $when during a resume that set its own", async (testCase) => {
			const { picked, opened, kept } = testCase
			const { provider, registry } = makeProvider()
			let mode: unknown = "architect"
			let sessionOn = true
			Object.assign(provider, {
				evictCurrentTask: vi.fn().mockResolvedValue(undefined),
				contextProxy: { ...provider.contextProxy, getValue: vi.fn(() => mode) },
				// Keeps the profile out of the mode switches below.
				context: { workspaceState: { get: () => true } },
				providerProfileMutationQueue: Promise.resolve(),
				modeSwitches: 0,
				emit: vi.fn(),
				postStateToWebview: vi.fn(),
				updateGlobalState: vi.fn(async (key: string, value: unknown) => {
					if (key === "mode") mode = value
				}),
			})
			vi.mocked(provider.getState).mockImplementationOnce(async () => {
				expect(mode).toBe("code")
				for (const picks of picked ?? []) await provider.handleModeSwitch(picks, null)
				if (opened) registry.push({ taskId: "newer", instanceId: "newer-1" } as unknown as Task)
				else sessionOn = false
				return { apiConfiguration: {}, experiments: {} } as Awaited<ReturnType<ClineProvider["getState"]>>
			})
			await expect(
				privateClineProvider.createTaskWithHistoryItem.call(
					provider,
					{ ...historyItem, apiConfigName: "gone" },
					{
						beforeReplace: () => {
							if (!sessionOn) throw new Error("session ended")
						},
					},
				),
			).rejects.toThrow(opened ? TaskSupersededError : "session ended")
			expect(mode).toBe(kept)
		})

		it.each([
			{ when: "the session ended", picked: undefined, opened: false, own: "saved", kept: "before" },
			{ when: "the session ended", picked: undefined, opened: false, own: undefined, kept: "before" },
			{ when: "the user signed out", signedOut: true, opened: false, own: "saved", kept: "before" },
			// The task's own profile is used instead of its mode's, so there is only one profile to put back.
			{
				when: "the session ended",
				picked: undefined,
				opened: false,
				own: "saved",
				ofMode: "other",
				kept: "before",
			},
			{ when: "the user picked another profile", picked: "other", opened: false, own: "saved", kept: "other" },
			{ when: "the user picked another model", model: "newer", opened: false, own: "saved", kept: "saved" },
			// The user's new task started with the restored profile, so the IDE stays on it.
			{ when: "the user opened a task", picked: undefined, opened: true, own: "saved", kept: "saved" },
			{
				when: "the user opened a task during the undo",
				opened: false,
				inUndo: true,
				own: "saved",
				kept: "saved",
			},
			{ when: "the undo failed", opened: false, undoFails: "disk full", own: "saved", kept: "saved" },
			{ when: "the undo failed halfway", opened: false, undoFails: "list lost", own: "saved", kept: "saved" },
			{
				when: "a slow profile change held up the undo",
				opened: false,
				heldUp: true,
				own: "saved",
				kept: "before",
			},
		])("leaves the IDE on profile $kept when $when during a resume that set its own ($own)", async (testCase) => {
			const { picked, model, opened, inUndo, undoFails, heldUp, own, ofMode = "saved", kept } = testCase
			signIn.signedOut = Boolean(testCase.signedOut)
			if (heldUp) vi.useFakeTimers()
			let finishSlowChange = () => {}
			const newer = { taskId: "newer", instanceId: "newer-1" } as unknown as Task
			const { provider, registry } = makeProvider()
			const values: Record<string, unknown> = { currentApiConfigName: "before" }
			const profiles = ["before", "saved", "other"].map((name) => ({
				id: name,
				name,
				apiProvider: providerIdentifiers.zooGateway,
				zooGatewayModelId: name,
			}))
			let sessionOn = true
			let storedName = "before"
			// Settings given to an API start are in use without being saved in the profile.
			const inUse = { apiProvider: providerIdentifiers.zooGateway, zooGatewayModelId: "never saved" }
			let settings: ProviderSettings = { ...inUse, zooSessionToken: "profile token" }
			Object.assign(provider, {
				evictCurrentTask: vi.fn(async () => void registry.remove("open")),
				postStateToWebview: vi.fn(),
				providerProfileMutationQueue: Promise.resolve(),
				localModeConfigIds: new Map([["code", ofMode]]),
				contextProxy: {
					getValue: (key: string) => values[key],
					setValue: async (key: string, value: unknown) => void (values[key] = value),
					getProviderSettings: () => settings,
					setProviderSettings: async (value: ProviderSettings) => void (settings = value),
				},
				setModeConfig: vi.fn(),
				providerSettingsManager: {
					saveConfig: async (name: string) => name,
					getProfile: async () => profiles[1],
					listConfig: async () => {
						if (undoFails === "list lost" && storedName === "before" && !sessionOn)
							throw new Error(undoFails)
						return profiles
					},
					activateProfile: async ({ name }: { name: string }) => {
						// Slow like a real store, so an undo that is not waited for would still be running.
						await new Promise((resolve) => setTimeout(resolve, 5))
						if (undoFails === "disk full" && name === "before") throw new Error(undoFails)
						storedName = name
						if (inUndo && name === "before") registry.push(newer)
						return profiles.find((profile) => profile.name === name)
					},
				},
			})
			const state = { apiConfiguration: {}, experiments: {} } as Awaited<ReturnType<ClineProvider["getState"]>>
			// The first read belongs to the activation, the second comes right before the task is created.
			vi.mocked(provider.getState)
				.mockImplementationOnce(async () => state)
				.mockImplementationOnce(async () => {
					expect(values.currentApiConfigName).toBe("saved")
					if (picked) await provider.activateProviderProfile({ name: picked }, { persistModeConfig: false })
					if (model)
						await provider.upsertProviderProfile("saved", { ...profiles[1], zooGatewayModelId: model })
					if (heldUp) {
						const slowChange = new Promise<void>((resolve) => (finishSlowChange = resolve))
						void provider["enqueueProviderProfileMutation"](() => slowChange, {
							runToCompletion: true,
						}).catch(() => {})
					}
					if (opened) registry.push(newer)
					else sessionOn = false
					return state
				})
			const refusal = expect(
				privateClineProvider.createTaskWithHistoryItem.call(
					provider,
					{ ...historyItem, apiConfigName: own },
					{
						beforeReplace: () => {
							if (!sessionOn) throw new Error("session ended")
						},
					},
				),
			).rejects.toThrow(opened ? TaskSupersededError : "session ended")
			if (heldUp) {
				// Past the time limit, so the refusal is reported while the undo still waits.
				await vi.advanceTimersByTimeAsync(60_000)
				await refusal
				expect(storedName).toBe("saved")
				finishSlowChange()
				await vi.advanceTimersByTimeAsync(100)
				vi.useRealTimers()
			}
			await refusal
			// Not waited for: the caller must not hear of the refusal before everything is put back.
			expect(values.currentApiConfigName).toBe(kept)
			expect(storedName).toBe(kept)
			expect(settings).toMatchObject(kept === "before" ? inUse : { zooGatewayModelId: model ?? kept })
			// Settings that come back without it would sign out a user whose profile holds the only token.
			const keepsToken = kept === "before" && !testCase.signedOut
			expect(settings.zooSessionToken).toBe(keepsToken ? "profile token" : undefined)
			if (undoFails) expect(provider.log).toHaveBeenCalledWith(expect.stringContaining(undoFails))
		})

		it("reports a failed profile change only once none of its writes is still running", async () => {
			const { provider } = makeProvider()
			const saved = { id: "p", name: "saved", apiProvider: providerIdentifiers.zooGateway }
			let settingsWritten = false
			Object.assign(provider, {
				providerProfileMutationQueue: Promise.resolve(),
				contextProxy: {
					getValue: () => "before",
					setValue: async (key: string) => {
						if (key === "currentApiConfigName") throw new Error("disk full")
					},
					setProviderSettings: async () => {
						await new Promise((resolve) => setTimeout(resolve, 20))
						settingsWritten = true
					},
				},
				providerSettingsManager: { activateProfile: async () => saved, listConfig: async () => [saved] },
			})

			await expect(provider.activateProviderProfile({ name: "saved" })).rejects.toThrow("disk full")
			expect(settingsWritten).toBe(true)
		})

		it("keeps the profile in use when the task's own loses its provider before it is loaded", async () => {
			const { provider, registry } = makeProvider()
			const saved = { id: "p", name: "saved", apiProvider: providerIdentifiers.zooGateway }
			const setProviderSettings = vi.fn()
			let storedName = "kept"
			Object.assign(provider, {
				evictCurrentTask: vi.fn(async () => void registry.remove("open")),
				contextProxy: { getValue: () => "kept", setValue: vi.fn(), setProviderSettings },
				providerProfileMutationQueue: Promise.resolve(),
				providerSettingsManager: {
					listConfig: async () => [saved],
					activateProfile: async ({ name }: { name: string }) => {
						storedName = name
						return { id: "p", name }
					},
				},
			})
			// The restore goes on without the profile, up to where the task is created.
			vi.mocked(provider.getState).mockRejectedValue(new Error("creating the task"))
			await expect(
				privateClineProvider.createTaskWithHistoryItem.call(
					provider,
					{ ...historyItem, apiConfigName: "saved" },
					{ beforeReplace },
				),
			).rejects.toThrow("creating the task")
			expect(setProviderSettings).not.toHaveBeenCalled()
			expect(storedName).toBe("kept")
		})
	})

	it("History resume path wires scheduler in rehydrating (in-place) case", async () => {
		const schedulespy = vi.fn().mockResolvedValue(undefined)
		const removeClineFromStack = vi.fn().mockResolvedValue(undefined)
		const historyId = "hist-rehydrate-1"

		const existingTask = {
			taskId: historyId,
			instanceId: "old-inst",
			abort: false,
			abandoned: false,
			abortTask: vi.fn().mockResolvedValue(undefined),
			emit: vi.fn(),
		}

		const registry = new TaskRegistry()
		registry.push(existingTask as unknown as Task)

		const provider = {
			getCurrentTask: vi.fn(() => existingTask),
			taskRegistry: registry,
			taskHistoryStore: { get: vi.fn(() => undefined) },
			markDelegatedChildInterrupted: vi.fn().mockResolvedValue(undefined),
			get evictCurrentTask() {
				return privateClineProvider.evictCurrentTask.bind(this)
			},
			removeClineFromStack,
			addClineToStack: vi.fn().mockResolvedValue(undefined),
			log: vi.fn(),
			customModesManager: { getCustomModes: vi.fn().mockResolvedValue([]) },
			providerSettingsManager: {
				getModeConfigId: vi.fn().mockResolvedValue(undefined),
				listConfig: vi.fn().mockResolvedValue([]),
			},
			getState: vi.fn().mockResolvedValue({
				apiConfiguration: { apiProvider: providerIdentifiers.anthropic, consecutiveMistakeLimit: 0 },
				enableCheckpoints: true,
				checkpointTimeout: 60,
				experiments: {},
				cloudUserInfo: null,
				taskSyncEnabled: false,
			}),
			getPendingEditOperation: vi.fn().mockReturnValue(undefined),
			clearPendingEditOperation: vi.fn(),
			taskScheduler: { schedule: schedulespy },
			taskEventListeners: new WeakMap(),
			performPreparationTasks: vi.fn().mockResolvedValue(undefined),
			context: { extension: { packageJSON: {} }, globalStorageUri: { fsPath: "/tmp" } },
			contextProxy: {
				extensionUri: {},
				getValue: vi.fn(),
				setValue: vi.fn(),
				setProviderSettings: vi.fn(),
				getProviderSettings: vi.fn(() => ({})),
			},
			postStateToWebview: vi.fn(),
		} as unknown as ClineProvider

		const historyItem = {
			id: historyId,
			number: 1,
			ts: Date.now(),
			task: "Task",
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
			workspace: "/tmp",
		}

		await expect(
			privateClineProvider.createTaskWithHistoryItem.call(provider, historyItem, {
				beforeReplace: () => {
					throw new Error("keep the open task")
				},
			}),
		).rejects.toThrow("keep the open task")
		expect(existingTask.abortTask).not.toHaveBeenCalled()
		expect(registry.current).toBe(existingTask)
		expect(schedulespy).not.toHaveBeenCalled()

		await privateClineProvider.createTaskWithHistoryItem.call(provider, historyItem)

		expect(schedulespy).toHaveBeenCalledTimes(1)
		// evictCurrentTask must NOT have been called — in-place replace, no stack pop
		expect(removeClineFromStack).not.toHaveBeenCalled()
	})

	it("serializes concurrent history resumes before mutating the task registry", async () => {
		let releaseFirstEviction!: () => void
		const firstEvictionGate = new Promise<void>((resolve) => {
			releaseFirstEviction = resolve
		})
		const registry = new TaskRegistry()
		const evictCurrentTask = vi.fn().mockImplementation(async () => {
			if (evictCurrentTask.mock.calls.length === 1) {
				await firstEvictionGate
			}
			const current = registry.current
			if (current) {
				registry.remove(current.taskId)
			}
		})
		const schedulespy = vi.fn().mockResolvedValue(undefined)

		const provider = {
			historyTaskCreationQueue: Promise.resolve(),
			getCurrentTask: vi.fn(() => registry.current),
			taskRegistry: registry,
			taskHistoryStore: { get: vi.fn(() => undefined) },
			evictCurrentTask,
			addClineToStack: vi.fn().mockImplementation(async (task: Task) => registry.push(task)),
			log: vi.fn(),
			customModesManager: { getCustomModes: vi.fn().mockResolvedValue([]) },
			providerSettingsManager: {
				getModeConfigId: vi.fn().mockResolvedValue(undefined),
				listConfig: vi.fn().mockResolvedValue([]),
			},
			getState: vi.fn().mockResolvedValue({
				apiConfiguration: { apiProvider: providerIdentifiers.anthropic, consecutiveMistakeLimit: 0 },
				enableCheckpoints: true,
				checkpointTimeout: 60,
				experiments: {},
				cloudUserInfo: null,
				taskSyncEnabled: false,
			}),
			getPendingEditOperation: vi.fn().mockReturnValue(undefined),
			clearPendingEditOperation: vi.fn(),
			taskScheduler: { schedule: schedulespy },
			taskEventListeners: new WeakMap(),
			performPreparationTasks: vi.fn().mockResolvedValue(undefined),
			context: { extension: { packageJSON: {} }, globalStorageUri: { fsPath: "/tmp" } },
			contextProxy: {
				extensionUri: {},
				getValue: vi.fn(),
				setValue: vi.fn(),
				setProviderSettings: vi.fn(),
				getProviderSettings: vi.fn(() => ({})),
			},
			postStateToWebview: vi.fn(),
		} as unknown as ClineProvider

		const historyItem = {
			id: "hist-concurrent-1",
			number: 1,
			ts: Date.now(),
			task: "Task",
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
			workspace: "/tmp",
		}

		const firstResume = privateClineProvider.createTaskWithHistoryItem.call(provider, historyItem)
		const secondResume = privateClineProvider.createTaskWithHistoryItem.call(provider, historyItem)

		await vi.waitFor(() => expect(evictCurrentTask).toHaveBeenCalledTimes(1))
		expect(provider.getState).not.toHaveBeenCalled()

		releaseFirstEviction()
		const [firstTask, secondTask] = await Promise.all([firstResume, secondResume])

		expect(firstTask).not.toBe(secondTask)
		expect(firstTask.abortTask).toHaveBeenCalledWith(true)
		expect(evictCurrentTask).toHaveBeenCalledTimes(1)
		expect(registry.taskIds).toEqual([historyItem.id])
		expect(registry.current).toBe(secondTask)
		expect(schedulespy).toHaveBeenCalledTimes(2)
	})

	it("IPC StartNewTask path closes current before new task", async () => {
		const removeClineFromStack = vi.fn().mockResolvedValue(undefined)
		const createTask = vi.fn().mockResolvedValue({ taskId: "ipc-1" })
		const provider = {
			context: {} as unknown,
			getCurrentTask: vi.fn(() => undefined),
			taskHistoryStore: { get: vi.fn(() => undefined) },
			markDelegatedChildInterrupted: vi.fn().mockResolvedValue(undefined),
			get evictCurrentTask() {
				return privateClineProvider.evictCurrentTask.bind(this)
			},
			removeClineFromStack,
			postStateToWebview: vi.fn(),
			postMessageToWebview: vi.fn(),
			assertConfigurationAllowed: vi.fn().mockResolvedValue(undefined),
			createTask,
			getValues: vi.fn(() => ({})),
			providerSettingsManager: { saveConfig: vi.fn() },
			on: vi.fn((ev: unknown, _cb: unknown) => {
				if (ev === "taskCreated") {
					// no-op for this test
				}
				return provider
			}),
		} as unknown as ClineProvider

		const output = { appendLine: vi.fn() } as unknown as OutputChannel
		const api = new API(output, provider, makeClineProviderFactory(), undefined, false)

		const taskId = await api.startNewTask({
			configuration: {},
			text: "hello",
			images: undefined,
			newTab: false,
		})

		expect(taskId).toBe("ipc-1")
		expect(removeClineFromStack).toHaveBeenCalledTimes(1)
		expect(createTask).toHaveBeenCalled()
		// API tasks have no reachable hard stop, so the soft repetition tier
		// must be disabled rather than soft-blocking forever.
		expect(createTask).toHaveBeenCalledWith(
			"hello",
			undefined,
			undefined,
			expect.objectContaining({ consecutiveMistakeLimit: Number.MAX_SAFE_INTEGER, toolRepetitionSoftLimit: 0 }),
			{},
		)
	})
})
