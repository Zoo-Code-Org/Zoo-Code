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
import { TaskSupersededError } from "@roo-code/core"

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

/** An open task as far as the registry goes, which reads only its IDs. A real Task starts work when it is built. */
const asOpenTask = (taskId: string) => ({ taskId, instanceId: `${taskId}-1` }) as unknown as Task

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
			// Only what the settings and the policy check read. A real CloudService needs an account.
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
					// Has the members that createTask reaches. The constructor would need a whole extension host.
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
		const newer = asOpenTask("newer")
		const schedule = vi.fn().mockResolvedValue(undefined)
		const addClineToStack = vi.fn(async (task: Task) => void registry.push(task))
		// Has the members that opening a task from history reaches. The constructor would need a whole extension host.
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
			registry.push(asOpenTask("open"))
			const newer = asOpenTask("newer")
			const updateGlobalState = vi.fn().mockResolvedValue(undefined)
			const schedule = vi.fn().mockResolvedValue(undefined)
			// Real methods on the members that they reach. The constructor would need a whole extension host.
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
				const changeProfile = vi.fn()
				Object.assign(provider, {
					// The real one also asks before it changes anything.
					activateProviderProfile: async (_args: unknown, options?: { beforeApply?: () => void }) => {
						options?.beforeApply?.()
						changeProfile()
					},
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
				expect(changeProfile).not.toHaveBeenCalled()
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
			const resumed = privateClineProvider.createTaskWithHistoryItem.call(
				provider,
				{ ...historyItem, apiConfigName: "saved" },
				{ beforeReplace, onlyProvider: providerIdentifiers.zooGateway },
			)
			const refusal = "can only be resumed in the IDE"
			if (changedAtOnce) await expect(resumed).rejects.toThrow(refusal)
			else await resumed
			// With the open task already closed, the resumed one continues on the profile in use.
			if (!changedAtOnce) expect(provider.log).toHaveBeenCalledWith(expect.stringContaining(refusal))
			expect(setProviderSettings).not.toHaveBeenCalled()
			expect(registry.getAll()).toEqual(changedAtOnce ? [open] : [await resumed])
		})

		it.each([
			{ name: "its own profile", item: { apiConfigName: "saved" }, saved: "blocked", activates: false },
			{ name: "the profile of its mode", item: { mode: "code" }, saved: "blocked", activates: false },
			{ name: "its own profile, still allowed", item: { apiConfigName: "saved" }, saved: "ok", activates: true },
			{ name: "the profile of its mode, still allowed", item: { mode: "code" }, saved: "ok", activates: true },
		])(
			"checks the policy again right before a remote resume activates $name",
			async ({ item, saved, activates }) => {
				const { provider, registry } = makeProvider()
				const policy: OrganizationAllowList = {
					allowAll: false,
					providers: { [providerIdentifiers.zooGateway]: { allowAll: false, models: ["ok"] } },
				}
				vi.spyOn(CloudService, "hasInstance").mockReturnValue(true)
				// Only the policy is read here. A real CloudService needs an account.
				vi.spyOn(CloudService, "instance", "get").mockReturnValue({
					getAllowList: () => policy,
				} as unknown as CloudService)
				let zooGatewayModelId = "ok"
				const setProviderSettings = vi.fn()
				const profile = () => ({
					id: "p",
					name: "saved",
					apiProvider: providerIdentifiers.zooGateway,
					zooGatewayModelId,
				})
				Object.assign(provider, {
					contextProxy: { getValue: vi.fn(), setValue: vi.fn(), setProviderSettings },
					providerProfileMutationQueue: Promise.resolve(),
					evictCurrentTask: vi.fn(async () => {
						registry.remove("open")
						zooGatewayModelId = saved
					}),
					assertConfigurationAllowed: vi.fn(),
					getHistoryTaskProfile: async () => profile(),
					getModeConfigId: async () => "p",
					useProfile: vi.fn(),
					providerSettingsManager: {
						activateProfile: async () => profile(),
						getProfile: async () => profile(),
						listConfig: async () => [profile()],
					},
				})
				const resumed = await privateClineProvider.createTaskWithHistoryItem.call(
					provider,
					{ ...historyItem, mode: undefined, ...item },
					{ beforeReplace, onlyProvider: providerIdentifiers.zooGateway },
				)
				expect(setProviderSettings).toHaveBeenCalledTimes(activates ? 1 : 0)
				expect(registry.getAll()).toEqual([resumed])
			},
		)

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

		it.each([
			{ outcome: "stops with nothing changed", step: "getCustomModes" },
			{ outcome: "finishes, so that no changed settings are left behind", step: "listConfig" },
			{ outcome: "finishes, so that no changed settings are left behind", step: "getState" },
		] as const)("a restore in place $outcome when the remote session ends during $step", async ({ step }) => {
			const { provider, registry, updateGlobalState, schedule } = makeProvider()
			const open = registry.current!
			const abortTask = vi.fn()
			Object.assign(open, { abortTask })
			const ended = new Error("session ended")
			let sessionOn = true
			const owners = {
				getCustomModes: provider.customModesManager,
				listConfig: provider.providerSettingsManager,
				getState: provider,
			}
			const owner = owners[step]
			// The three owners share no type that can be indexed by the step.
			const original = (owner as unknown as Record<string, () => Promise<unknown>>)[step]
			Object.assign(owner, { [step]: async () => ((sessionOn = false), original()) })
			const restore = privateClineProvider.createTaskWithHistoryItem.call(
				provider,
				{ ...historyItem, id: "open", apiConfigName: "gone" },
				{
					beforeReplace: () => {
						if (!sessionOn) throw ended
					},
				},
			)
			if (step === "getCustomModes") {
				await expect(restore).rejects.toBe(ended)
				expect(updateGlobalState).not.toHaveBeenCalled()
				expect(abortTask).not.toHaveBeenCalled()
				expect(registry.getAll()).toEqual([open])
				expect(schedule).not.toHaveBeenCalled()
			} else {
				const restored = await restore
				expect(sessionOn).toBe(false)
				expect(updateGlobalState).toHaveBeenCalledWith("mode", "code")
				expect(registry.getAll()).toEqual([restored])
				expect(schedule).toHaveBeenCalledTimes(1)
			}
		})

		it.each([
			{ profile: "a deleted profile", apiProvider: undefined, listed: false },
			{ profile: "a profile without a provider", apiProvider: undefined, listed: true },
			{ profile: "a profile that is refused", apiProvider: providerIdentifiers.openrouter, listed: true },
		])("a restore in place that changed nothing, with $profile, stops when the session ends", async (saved) => {
			const { provider, registry, updateGlobalState, schedule } = makeProvider()
			const open = registry.current!
			const abortTask = vi.fn()
			Object.assign(open, { abortTask })
			const ended = new Error("session ended")
			let sessionOn = true
			const { apiProvider, listed } = saved
			// The list names a provider that the profile can have lost, or changed, by the time it is loaded.
			const entry = { id: "p", name: "saved", apiProvider: providerIdentifiers.anthropic }
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue(listed ? [entry] : [])
			Object.assign(provider, {
				activateProviderProfile: vi.fn(
					async (_args: unknown, options?: { beforeApply?: (profile?: object) => void }) => {
						options?.beforeApply?.()
						options?.beforeApply?.({ apiProvider })
					},
				),
				assertConfigurationAllowed: vi.fn(),
				getHistoryTaskProfile: vi.fn().mockResolvedValue(entry),
			})
			const state = await provider.getState()
			Object.assign(provider, { getState: async () => ((sessionOn = false), state) })

			await expect(
				privateClineProvider.createTaskWithHistoryItem.call(
					provider,
					{ ...historyItem, id: "open", mode: undefined, apiConfigName: "saved" },
					{
						beforeReplace: () => {
							if (!sessionOn) throw ended
						},
						onlyProvider: providerIdentifiers.anthropic,
					},
				),
			).rejects.toBe(ended)

			expect(updateGlobalState).not.toHaveBeenCalledWith("mode", expect.anything())
			expect(abortTask).not.toHaveBeenCalled()
			expect(registry.getAll()).toEqual([open])
			expect(schedule).not.toHaveBeenCalled()
		})

		it("lets a restore in place be tried again when it fails before it changes anything", async () => {
			const { provider, registry, updateGlobalState } = makeProvider()
			const open = registry.current
			const unreadable = new Error("the custom modes cannot be read")
			vi.spyOn(provider.customModesManager, "getCustomModes").mockRejectedValueOnce(unreadable)
			const beforeReplace = vi.fn()
			await expect(
				privateClineProvider.createTaskWithHistoryItem.call(
					provider,
					{ ...historyItem, id: "open" },
					{ beforeReplace },
				),
			).rejects.toBe(unreadable)
			expect(beforeReplace).not.toHaveBeenCalled()
			expect(updateGlobalState).not.toHaveBeenCalled()
			expect(registry.getAll()).toEqual([open])
		})

		it.each(["start", "resume while evicting", "resume while restoring"] as const)(
			"leaves a task open when the remote session ends during a %s, once the open one has closed",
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
				const task = await (step === "start"
					? privateClineProvider.createTask.call(provider, "New", undefined, undefined, options)
					: privateClineProvider.createTaskWithHistoryItem.call(
							provider,
							{ ...historyItem, mode: undefined },
							options,
						))
				expect(sessionOn).toBe(false)
				expect(registry.getAll()).toEqual([task])
				expect(schedule).toHaveBeenCalledTimes(1)
			},
		)

		it.each(["start", "resume"] as const)(
			"keeps the open task when the remote session ended before a %s closes it",
			async (step) => {
				const { provider, registry, updateGlobalState, schedule } = makeProvider()
				const open = registry.current
				const ended = new Error("session ended")
				const options = {
					beforeReplace: () => {
						throw ended
					},
				}
				await expect(
					step === "start"
						? privateClineProvider.createTask.call(provider, "New", undefined, undefined, options)
						: privateClineProvider.createTaskWithHistoryItem.call(provider, { ...historyItem }, options),
				).rejects.toBe(ended)
				expect(provider.evictCurrentTask).not.toHaveBeenCalled()
				expect(updateGlobalState).not.toHaveBeenCalled()
				expect(registry.getAll()).toEqual([open])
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
