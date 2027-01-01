import * as fs from "node:fs/promises"
import { readFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { RooCodeEventName, historyItemSchema, type HistoryItem } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

import { API } from "../../../extension/api"
import { makeClineProviderFactory } from "../../../test-utils/provider"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { ContextProxy } from "../../config/ContextProxy"
import { ProviderCatalogStore } from "../../config/providerCatalogStore"
import { presentAssistantMessage } from "../../assistant-message/presentAssistantMessage"
import { Task } from "../../task/Task"
import {
	TaskHistoryStore,
	readApiMessages,
	readTaskMessages,
	saveApiMessages,
	saveTaskMessages,
} from "../../task-persistence"
import * as taskMessages from "../../task-persistence/taskMessages"
import { ClineProvider } from "../ClineProvider"
import { webviewMessageHandler } from "../webviewMessageHandler"
import { WebviewFocusTracker } from "../WebviewFocusTracker"
import { GlobalFileNames } from "../../../shared/globalFileNames"

// Editor services, telemetry and IPC are external to the return protocol.
vi.mock("@roo-code/ipc", () => ({ IpcServer: class {} }))
vi.mock("vscode", async (importOriginal) => ({
	...(await importOriginal<typeof import("vscode")>()),
	RelativePattern: class {
		constructor(
			readonly base: string,
			readonly pattern: string,
		) {}
	},
}))
vi.mock("../../../integrations/workspace/WorkspaceTracker", () => ({
	default: class {
		dispose() {}
	},
}))
vi.mock("../../../services/mcp/McpServerManager", () => ({
	McpServerManager: {
		getInstance: vi.fn().mockResolvedValue({ registerClient() {}, unregisterClient() {}, getAllServers: () => [] }),
		unregisterProvider: vi.fn(),
	},
}))
vi.mock("../../../services/skills/SkillsManager", () => ({
	SkillsManager: class {
		async initialize() {}
		async dispose() {}
	},
}))
vi.mock("@roo-code/telemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("@roo-code/telemetry")>()),
	TelemetryService: {
		hasInstance: vi.fn().mockReturnValue(true),
		instance: {
			isTelemetryEnabled: vi.fn().mockReturnValue(false),
			setProvider: vi.fn(),
			captureTaskCreated: vi.fn(),
			captureTaskRestarted: vi.fn(),
			captureTaskCompleted: vi.fn(),
			captureEvent: vi.fn(),
			captureTaskAborted: vi.fn(),
		},
	},
}))

function history(id: string, overrides: Partial<HistoryItem> = {}): HistoryItem {
	return { id, number: 1, ts: 1, task: id, tokensIn: 0, tokensOut: 0, totalCost: 0, status: "active", ...overrides }
}

function savedCompletion(storage: string) {
	const read = (id: string, file: string) => readFileSync(path.join(storage, "tasks", id, file), "utf8")
	return {
		child: historyItemSchema.parse(JSON.parse(read("child", GlobalFileNames.historyItem))),
		parent: historyItemSchema.parse(JSON.parse(read("parent", GlobalFileNames.historyItem))),
		ui: read("parent", GlobalFileNames.uiMessages),
		api: read("parent", GlobalFileNames.apiConversationHistory),
	}
}

async function waitForAsk(task: Task, count: number, ask: "tool" | "completion_result") {
	await vi.waitFor(
		() => {
			const asks = task.clineMessages.filter((message) => message.type === "ask")
			expect(asks).toHaveLength(count)
			expect(asks.at(-1)).toMatchObject({ ask })
			expect(asks.at(-1)?.partial).not.toBe(true)
		},
		{ timeout: 5_000 },
	)
}

async function prepareCompletion(task: Task, callId: string) {
	task.currentStreamingContentIndex = 0
	task.didAlreadyUseTool = false
	task.didRejectTool = false
	task.assistantMessageContent = [
		{
			type: "tool_use",
			id: callId,
			name: "attempt_completion",
			params: { result: "9" },
			nativeArgs: { result: "9" },
			partial: false,
		},
	]
	await task["addToApiConversationHistory"]({
		role: "assistant",
		content: [{ type: "tool_use", id: callId, name: "attempt_completion", input: { result: "9" } }],
	})
}

describe("subtask return production contract (#2677)", () => {
	let storage: string
	let provider: ClineProvider
	let child: Task
	let parent: Task | undefined

	beforeEach(async () => {
		parent = undefined
		storage = await fs.mkdtemp(path.join(os.tmpdir(), "subtask-return-"))
		const context = makeExtensionContext({ globalStorageUri: makeUri(storage) })
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		await proxy.setValue("taskTitleGenerationEnabled", false)
		await proxy.setValue("enableCheckpoints", false)
		await proxy.setValue("apiProvider", providerIdentifiers.anthropic)
		provider = new ClineProvider(
			context,
			vscode.window.createOutputChannel("test"),
			"sidebar",
			proxy,
			new WebviewFocusTracker(),
		)
		await provider["taskHistoryStore"].initialized
		vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
		vi.spyOn(provider, "postStateToWebviewThrottled").mockResolvedValue(undefined)
		const parentHistory = history("parent", {
			workspace: storage,
			status: "delegated",
			awaitingChildId: "child",
			delegatedToId: "child",
			childIds: ["child"],
		})
		const childHistory = history("child", { parentTaskId: "parent", rootTaskId: "parent" })
		await provider["taskHistoryStore"].upsert(parentHistory)
		await provider["taskHistoryStore"].upsert(childHistory)
		await saveTaskMessages({ taskId: "parent", globalStoragePath: storage, messages: [] })
		await saveApiMessages({
			taskId: "parent",
			globalStoragePath: storage,
			messages: [
				{ role: "assistant", content: [{ type: "tool_use", id: "new-child", name: "new_task", input: {} }] },
			],
		})
		child = new Task({
			provider,
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
			historyItem: childHistory,
			startTask: false,
			enableCheckpoints: false,
			workspacePath: storage,
			onCreated: provider["taskCreationCallback"],
		})
		await provider.addClineToStack(child)
		provider.on(RooCodeEventName.TaskCreated, (task) => {
			if (task instanceof Task && task.taskId === "parent") parent = task
		})
		// Stop at the next model request; restore, registry, and scheduling stay real.
		vi.spyOn(Task.prototype, "resumeAfterDelegation").mockResolvedValue(undefined)
		await prepareCompletion(child, "finish-child")
	})

	afterEach(async () => {
		await child?.dispose()
		await parent?.dispose()
		await provider?.dispose()
		vi.restoreAllMocks()
		await fs.rm(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
	})

	it("reads a supplied catalog and starts tasks without falling back to legacy credentials", async () => {
		const context = provider.context
		let saved: string | undefined
		const write = vi.fn(async (_key: string, raw: string) => {
			saved = raw
		})
		const catalog = new ProviderCatalogStore(
			await fs.mkdtemp(path.join(storage, "catalog-")),
			{
				get: async () => saved,
				store: write,
			},
			"catalog",
		)
		await catalog.open(() => ({
			version: 1,
			revision: "00000000-0000-4000-8000-000000000001",
			selectedId: "before",
			profiles: {
				Before: { id: "before", apiProvider: providerIdentifiers.openai, openAiApiKey: "prior-key" },
				Keyless: { id: "keyless", apiProvider: providerIdentifiers.openai },
			},
		}))
		const proxy = new ContextProxy(context, catalog)
		await proxy.initialize()
		await proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai, openAiApiKey: "legacy-key" })
		const view = new ClineProvider(
			context,
			vscode.window.createOutputChannel("catalog test"),
			"sidebar",
			proxy,
			new WebviewFocusTracker(),
		)
		const api = new API(vscode.window.createOutputChannel("catalog API"), view, makeClineProviderFactory())
		const mirror = vi.spyOn(proxy, "setProviderSettings")
		await proxy.setValue("mode", "code")

		try {
			expect((await view.getState()).apiConfiguration.openAiApiKey).toBe("prior-key")
			expect(api.getProfiles()).toEqual(["Before", "Keyless"])
			expect(api.getActiveProfile()).toBe("Before")
			expect(api.getConfiguration().openAiApiKey).toBeUndefined()
			await expect(
				api.createProfile("Before", { apiProvider: providerIdentifiers.openai, openAiApiKey: "duplicate-key" }),
			).rejects.toThrow('Profile with name "Before" already exists')
			write.mockClear()
			await expect(api.setActiveProfile("Keyless")).resolves.toBe("Keyless")
			expect(write).toHaveBeenCalledOnce()
			expect((await catalog.read()).catalog).toMatchObject({
				selectedId: "keyless",
				modeProfileIds: { code: "keyless" },
			})

			write.mockClear()
			const id = await api.updateProfile("Before", {
				apiProvider: providerIdentifiers.openai,
				openAiApiKey: "rotated-key",
			})
			expect(id).toBe("before")
			expect(write).toHaveBeenCalledOnce()
			expect((await catalog.read()).catalog).toMatchObject({
				selectedId: "before",
				modeProfileIds: { code: "before" },
				profiles: { Before: { openAiApiKey: "rotated-key" } },
			})
			expect(mirror).not.toHaveBeenCalled()

			write.mockClear()
			await api.setConfiguration({ timeFormat: "24h" })
			expect(write).not.toHaveBeenCalled()
			expect(proxy.getValue("timeFormat")).toBe("24h")
			await api.setConfiguration({
				openAiApiKey: "updated-through-api",
				openAiHeaders: { Authorization: "configuration-header" },
				openAiModelId: "saved-model",
			})
			await api.setConfiguration({ modelTemperature: 0.2 })
			expect((await catalog.read()).active?.settings).toMatchObject({
				openAiApiKey: "updated-through-api",
				openAiHeaders: { Authorization: "configuration-header" },
				openAiModelId: "saved-model",
				modelTemperature: 0.2,
			})
			expect(api.getConfiguration()).not.toHaveProperty("openAiHeaders")
			await api.setConfiguration({ openAiBaseUrl: "https://different.invalid/v1" })
			expect((await catalog.read()).active?.settings).toEqual({
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://different.invalid/v1",
				openAiModelId: "saved-model",
				modelTemperature: 0.2,
			})
			expect(proxy.getProviderSettings().openAiApiKey).toBe("legacy-key")

			await view.setModeConfig("code", "before")
			await view.setModeConfig("ask", "before")
			const { catalog: beforeOtherWindow } = await catalog.read()
			await catalog.update(beforeOtherWindow.revision, (current) => ({
				...current,
				modeProfileIds: { ...current.modeProfileIds, ask: "keyless" },
			}))
			await api.setConfiguration({ currentApiConfigName: "Keyless" })
			await view.handleModeSwitch("ask", null)
			expect((await view.getState()).currentApiConfigName).toBe("Before")
			await view.handleModeSwitch("code", null)
			expect((await view.getState()).currentApiConfigName).toBe("Keyless")
			await view.setModeConfig("code", "before")

			const state = await view.getState()
			expect(state.currentApiConfigName).toBe("Keyless")
			expect(state.apiConfiguration).toEqual({ apiProvider: providerIdentifiers.openai })
			expect(api.getActiveProfile()).toBe("Keyless")
			const task = await view.createTask("catalog task", undefined, undefined, { startTask: false })
			expect(task.apiConfiguration).toEqual(state.apiConfiguration)

			await view.setModeConfig("ask", "keyless")
			write.mockClear()
			await view.providerSettingsManager.renameCatalogProfile("Keyless", "Renamed", "keyless")
			expect(write).toHaveBeenCalledOnce()
			expect((await catalog.read()).active).toMatchObject({ name: "Renamed", profileId: "keyless" })

			write.mockClear()
			await expect(view.providerSettingsManager.deleteCatalogProfile("Renamed", "stale-id")).rejects.toThrow(
				"The saved provider profile changed",
			)
			expect(write).not.toHaveBeenCalled()
			const formRevision = (await view.getStateToPostToWebview()).providerCatalogRevision
			expect(formRevision).toEqual(expect.any(String))

			await view.providerSettingsManager.deleteCatalogProfile("Renamed", "keyless")
			expect(write).toHaveBeenCalledOnce()
			const { catalog: afterDelete } = await catalog.read()
			expect(afterDelete.selectedId).toBeNull()
			expect(afterDelete.modeProfileIds).toEqual({ code: "before" })
			expect(afterDelete.profiles).not.toHaveProperty("Renamed")

			write.mockClear()
			await webviewMessageHandler(view, {
				type: "upsertApiConfiguration",
				text: "Renamed",
				apiConfiguration: { apiProvider: providerIdentifiers.openai, openAiApiKey: "stale-key" },
				catalogRevision: formRevision ?? undefined,
			})
			expect(write).not.toHaveBeenCalled()
			expect((await catalog.read()).catalog.profiles).not.toHaveProperty("Renamed")

			await view.providerSettingsManager.saveConfig("default", {
				apiProvider: providerIdentifiers.openai,
				openAiApiKey: "existing-key",
			})
			const emptySelection = await view.getStateToPostToWebview()
			expect(emptySelection.currentApiConfigName).toBe("")
			await webviewMessageHandler(view, {
				type: "upsertApiConfiguration",
				text: "",
				apiConfiguration: { apiProvider: providerIdentifiers.openai, openAiApiKey: "new-key" },
				catalogRevision: emptySelection.providerCatalogRevision ?? undefined,
			})
			const afterSetup = await catalog.read()
			expect(afterSetup.active?.name).toBe("default 2")
			expect(afterSetup.catalog.profiles.default).toMatchObject({ openAiApiKey: "existing-key" })

			const beforeReset = await view.getStateToPostToWebview()
			await view.providerSettingsManager.resetAllConfigs()
			write.mockClear()
			await webviewMessageHandler(view, {
				type: "upsertApiConfiguration",
				text: "Before",
				apiConfiguration: { apiProvider: providerIdentifiers.openai, openAiApiKey: "stale-key" },
				catalogRevision: beforeReset.providerCatalogRevision ?? undefined,
			})
			expect(write).not.toHaveBeenCalled()
			expect((await catalog.read()).catalog.profiles).toEqual({})

			await api.setConfiguration({
				currentApiConfigName: "Bedrock",
				apiProvider: providerIdentifiers.bedrock,
				awsAccessKey: "access-key",
				awsSecretKey: "secret-key",
			})
			await api.setConfiguration({ awsUseCrossRegionInference: true, awsRegion: "us-east-2" })
			expect((await catalog.read()).active?.settings).toMatchObject({
				awsAccessKey: "access-key",
				awsSecretKey: "secret-key",
				awsUseCrossRegionInference: true,
				awsRegion: "us-east-2",
			})

			await api.setConfiguration({
				currentApiConfigName: "Azure",
				apiProvider: providerIdentifiers.openaiNative,
				openAiNativeBaseUrl: "https://azure.invalid/openai",
				openAiNativeApiKey: "azure-key",
			})
			await api.setConfiguration({ openAiNativeDeploymentName: "another-deployment" })
			expect((await catalog.read()).active?.settings).toMatchObject({
				openAiNativeApiKey: "azure-key",
				openAiNativeDeploymentName: "another-deployment",
			})

			saved = undefined
			expect((await view.getState()).apiConfiguration).toEqual({})
			expect(api.getActiveProfile()).toBeUndefined()
			expect(api.getProfiles()).toEqual([])
			await expect(
				view.createTask("unavailable catalog", undefined, undefined, { startTask: false }),
			).rejects.toThrow("Select a provider profile")
			expect(view.getCurrentTask()).toBe(task)
		} finally {
			await view.dispose()
		}
	})

	it("resumes an inline parent after the child leaves the task registry", async () => {
		const { parent: storedParent, child: storedChild } = savedCompletion(storage)
		const inlineParent = { ...storedParent, usesInlineProvider: true }
		await provider["taskHistoryStore"].upsert(inlineParent)
		const settings = { apiProvider: providerIdentifiers.anthropic, apiKey: "inline-test-key" }
		const liveParent = new Task({
			provider,
			apiConfiguration: settings,
			historyItem: inlineParent,
			startTask: false,
			enableCheckpoints: false,
			workspacePath: storage,
		})
		try {
			child = await provider.createTaskWithHistoryItem(
				{ ...storedChild, parentTask: liveParent },
				{ startTask: false },
			)
			// A checkpoint delete reopens the child from plain stored history.
			child = await provider.createTaskWithHistoryItem(storedChild, { startTask: false })
			expect(child.parentTask).toBe(liveParent)

			await expect(
				provider.reopenParentFromDelegation({
					parentTaskId: "parent",
					childTaskId: "child",
					completionResultSummary: "inline result",
				}),
			).resolves.toBe(true)
			expect(provider.getCurrentTask()).toMatchObject({
				taskId: "parent",
				apiConfiguration: settings,
				usesInlineProvider: true,
			})
			expect(savedCompletion(storage).parent).toMatchObject({ status: "active", usesInlineProvider: true })
		} finally {
			await liveParent.dispose()
		}
	})

	it.each(["startup failure", "completion"])(
		"preserves the upstream task link after nested delegation %s",
		async (outcome) => {
			const { parent: storedParent, child: storedChild } = savedCompletion(storage)
			const inlineParent = { ...storedParent, usesInlineProvider: true }
			await provider["taskHistoryStore"].upsert(inlineParent)
			const settings = { apiProvider: providerIdentifiers.anthropic, apiKey: "inline-test-key" }
			const liveParent = new Task({
				provider,
				apiConfiguration: settings,
				historyItem: inlineParent,
				startTask: false,
				enableCheckpoints: false,
				workspacePath: storage,
			})
			try {
				child = await provider.createTaskWithHistoryItem(
					{ ...storedChild, usesInlineProvider: true, parentTask: liveParent, rootTask: liveParent },
					{ startTask: false, inlineProvider: { taskId: storedChild.id, settings } },
				)
				await provider["taskHistoryStore"].atomicReadAndUpdate("child", (item) => ({
					...item,
					usesInlineProvider: true,
				}))
				if (outcome === "completion") {
					const grandchild = history("grandchild", {
						parentTaskId: "child",
						rootTaskId: "parent",
						usesInlineProvider: true,
					})
					await provider["taskHistoryStore"].upsert(grandchild)
					await provider.removeClineFromStack()
					await provider.createTaskWithHistoryItem(
						{ ...grandchild, parentTask: child, rootTask: liveParent },
						{ startTask: false, inlineProvider: { taskId: grandchild.id, settings } },
					)
					await provider["taskHistoryStore"].atomicReadAndUpdate("child", (item) => ({
						...item,
						status: "delegated",
						delegatedToId: "grandchild",
						awaitingChildId: "grandchild",
						childIds: ["grandchild"],
					}))
					await saveTaskMessages({ taskId: "child", globalStoragePath: storage, messages: [] })
					await expect(
						provider.reopenParentFromDelegation({
							parentTaskId: "child",
							childTaskId: "grandchild",
							completionResultSummary: "grandchild result",
						}),
					).resolves.toBe(true)
				} else {
					const failure = new Error("Child startup failed")
					vi.spyOn(provider, "createTask").mockRejectedValueOnce(failure)

					await expect(
						provider.delegateParentAndOpenChild({
							parentTaskId: "child",
							message: "new child",
							initialTodos: [],
							mode: "code",
						}),
					).rejects.toBe(failure)
				}
				const restored = provider.getCurrentTask()
				expect(restored).toMatchObject({
					taskId: "child",
					apiConfiguration: settings,
					usesInlineProvider: true,
				})
				expect(restored?.parentTask).toBe(liveParent)
				expect(restored?.rootTaskId).toBe(liveParent.taskId)
				await expect(
					provider.reopenParentFromDelegation({
						parentTaskId: "parent",
						childTaskId: "child",
						completionResultSummary: "nested result",
					}),
				).resolves.toBe(true)
				expect(provider.getCurrentTask()).toMatchObject({ taskId: "parent", apiConfiguration: settings })
			} finally {
				await liveParent.dispose()
			}
		},
	)

	it("does not publish an isolated completed status while the parent still awaits this child", async () => {
		const completed = vi.fn()
		provider.on(RooCodeEventName.TaskCompleted, completed)
		child.emit(RooCodeEventName.TaskCompleted, child.taskId, child.getTokenUsage(), child.toolUsage)
		await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1))
		expect(savedCompletion(storage).child.status).toBe("active")
		expect(savedCompletion(storage).parent).toMatchObject({ status: "delegated", awaitingChildId: "child" })
	})

	it.each([
		{ failure: "parent messages", approved: true },
		{ failure: "parent messages", approved: false },
		{ failure: "child history", approved: true },
		{ failure: "child history", approved: false },
	])("preserves parent ownership after $failure fails, retry approved=$approved", async ({ failure, approved }) => {
		const completed = vi.fn()
		const delegated = vi.fn()
		const atNotification: ReturnType<typeof savedCompletion>[] = []
		provider.on(RooCodeEventName.TaskCompleted, (...args) => {
			completed(...args)
			atNotification.push(savedCompletion(storage))
		})
		provider.on(RooCodeEventName.TaskDelegationCompleted, (...args) => {
			delegated(...args)
			atNotification.push(savedCompletion(storage))
		})
		if (failure === "parent messages") {
			vi.spyOn(taskMessages, "readTaskMessages").mockRejectedValueOnce(new Error("transient parent read failure"))
		} else {
			vi.spyOn(provider, "getTaskWithId").mockRejectedValueOnce(new Error("transient history read failure"))
		}
		const presenting = presentAssistantMessage(child, {}).then(
			() => undefined,
			(error: unknown) => error,
		)
		let askCount = 1
		if (failure === "parent messages") {
			await waitForAsk(child, askCount++, "tool")
			child.approveAsk()
		}
		await waitForAsk(child, askCount++, "completion_result")
		expect(provider["taskHistoryStore"].get("child")?.status).toBe("active")
		child.approveAsk()
		await waitForAsk(child, askCount, "tool")
		if (approved) child.approveAsk()
		else child.denyAsk()
		expect(await presenting).toBeUndefined()

		const fresh = new TaskHistoryStore(storage)
		try {
			await fresh.reconcile({ forceRefresh: true })
			if (approved) {
				expect(fresh.get("child")?.status).toBe("completed")
				expect(fresh.get("parent")).toMatchObject({ status: "active", completedByChildId: "child" })
				expect(fresh.get("parent")?.awaitingChildId).toBeUndefined()
				expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toEqual([
					expect.objectContaining({ say: "subtask_result", text: "9", childTaskId: "child" }),
				])
				expect(await readApiMessages({ taskId: "parent", globalStoragePath: storage })).toContainEqual(
					expect.objectContaining({
						role: "user",
						content: [
							expect.objectContaining({
								type: "tool_result",
								tool_use_id: "new-child",
								content: "Subtask child completed.\n\nResult:\n9",
							}),
						],
					}),
				)
				expect(completed).toHaveBeenCalledTimes(1)
				expect(delegated).toHaveBeenCalledTimes(1)
				expect(atNotification).toHaveLength(2)
				for (const saved of atNotification) {
					expect(saved.child.status).toBe("completed")
					expect(saved.parent).toMatchObject({ status: "active", completedByChildId: "child" })
					expect(saved.parent.awaitingChildId).toBeUndefined()
					expect(saved.ui).toContain('"subtask_result"')
					expect(saved.api).toContain("Subtask child completed.")
				}
				await vi.waitFor(() => expect(parent?.resumeAfterDelegation).toHaveBeenCalledTimes(1))
			} else {
				expect(fresh.get("child")?.status).toBe("active")
				expect(fresh.get("parent")).toMatchObject({ status: "delegated", awaitingChildId: "child" })
				expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toEqual([])
				expect(completed).not.toHaveBeenCalled()
				expect(delegated).not.toHaveBeenCalled()
				expect(parent).toBeUndefined()
			}
		} finally {
			fresh.dispose()
		}
	})
	it.each(["active", "delegated"] as const)(
		"keeps a child retryable when both handoffs fail and its %s parent still awaits it",
		async (parentStatus) => {
			await provider["taskHistoryStore"].atomicReadAndUpdate("parent", (item) => ({
				...item,
				status: parentStatus,
			}))
			const completed = vi.fn()
			provider.on(RooCodeEventName.TaskCompleted, completed)
			vi.spyOn(taskMessages, "readTaskMessages")
				.mockRejectedValueOnce(new Error("first parent read failure"))
				.mockRejectedValueOnce(new Error("second parent read failure"))
			const presenting = presentAssistantMessage(child, {}).then(
				() => undefined,
				(error: unknown) => error,
			)
			const asks = ["tool", "completion_result", "tool"] as const
			for (const [index, ask] of asks.entries()) {
				await waitForAsk(child, index + 1, ask)
				child.approveAsk()
			}
			expect(await presenting).toBeUndefined()
			await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1))
			const saved = savedCompletion(storage)
			expect(saved.child.status).toBe("active")
			expect(saved.parent).toMatchObject({ status: parentStatus, awaitingChildId: "child" })
			expect(saved.ui).toBe("[]")

			await prepareCompletion(child, "finish-child-again")
			const retrying = presentAssistantMessage(child, {}).then(
				() => undefined,
				(error: unknown) => error,
			)
			await waitForAsk(child, 4, "tool")
			child.approveAsk()
			expect(await retrying).toBeUndefined()
			expect(savedCompletion(storage).child.status).toBe("completed")
			expect(savedCompletion(storage).parent.awaitingChildId).toBeUndefined()
			await vi.waitFor(() => expect(parent?.resumeAfterDelegation).toHaveBeenCalledTimes(1))
		},
	)
	it.each(["active", "interrupted", "delegated", "completed"] as const)(
		"validates %s children through the provider before parent writes",
		async (status) => {
			await provider["taskHistoryStore"].atomicReadAndUpdate("child", (item) => ({ ...item, status }))
			const before = savedCompletion(storage)
			const returning = provider.reopenParentFromDelegation({
				parentTaskId: "parent",
				childTaskId: "child",
				completionResultSummary: "result",
			})
			if (status === "active" || status === "interrupted") {
				await expect(returning).resolves.toBe(true)
				expect(savedCompletion(storage).child.status).toBe("completed")
				expect(savedCompletion(storage).parent.awaitingChildId).toBeUndefined()
			} else {
				await expect(returning).rejects.toThrow("Invalid task status transition")
				expect(savedCompletion(storage)).toEqual(before)
			}
		},
	)

	it("rejects a resumed delegated child before changing parent messages", async () => {
		await provider["taskHistoryStore"].upsert(
			history("grandchild", {
				parentTaskId: "child",
				rootTaskId: "parent",
			}),
		)
		await provider["taskHistoryStore"].atomicReadAndUpdate("child", (item) => ({
			...item,
			status: "delegated",
			awaitingChildId: "grandchild",
			delegatedToId: "grandchild",
			childIds: ["grandchild"],
		}))
		const stored = (await provider.getTaskWithId("child")).historyItem
		child = await provider.createTaskWithHistoryItem(stored, { startTask: false })
		await prepareCompletion(child, "delegated-child-finish")
		const reopening = vi.spyOn(provider, "reopenParentFromDelegation")
		const presenting = presentAssistantMessage(child, {}).then(
			() => undefined,
			(error: unknown) => error,
		)
		await waitForAsk(child, 1, "completion_result")
		child.approveAsk()
		await waitForAsk(child, 2, "tool")
		child.approveAsk()
		await presenting
		expect(reopening).toHaveBeenCalledTimes(1)
		await expect(reopening.mock.results[0].value).rejects.toThrow(
			"Invalid task status transition: delegated → completed",
		)
		const saved = savedCompletion(storage)
		expect(saved.child.status).toBe("delegated")
		expect(saved.parent).toMatchObject({ status: "delegated", awaitingChildId: "child" })
		expect(saved.api).not.toContain("Subtask child completed.")
		expect(saved.ui).toBe("[]")
	})
})
