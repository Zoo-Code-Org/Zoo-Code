import { EventEmitter } from "events"
import fs from "fs/promises"
import * as path from "path"
import * as os from "os"

import * as vscode from "vscode"
import pWaitFor from "p-wait-for"

import {
	type RooCodeAPI,
	type RooCodeSettings,
	type RooCodeEvents,
	type ProviderSettings,
	type ProviderSettingsEntry,
	type TaskEvent,
	type TaskStartResponse,
	type CreateTaskOptions,
	type TaskApiConversationHistorySequence,
	type WebviewThemeFixture,
	RooCodeEventName,
	TaskCommandName,
	isSecretStateKey,
	PROVIDER_SETTINGS_KEYS,
	IpcOrigin,
	IpcMessageType,
	TASK_START_FAILURE_ERROR_CODE,
	TASK_START_FAILURE_ERROR_MESSAGE,
	type MentionSegment,
} from "@roo-code/types"

import { IpcServer } from "@roo-code/ipc"
import { userSegments } from "../shared/mentionSegments"

import { Package } from "../shared/package"
import type { Mode } from "../shared/modes"
import type { ClineProvider } from "../core/webview/ClineProvider"
import type { ClineProviderFactory } from "../core/webview/ClineProviderFactory"
import { withoutInvalidDisplaySettings } from "../core/config/displaySettings"
import { readTaskMessages, TaskMessagesReadError } from "../core/task-persistence/taskMessages"
import { getErrorCode } from "../core/task-persistence/readFileWithMissingRetry"
import { tracePersistenceEvent } from "../core/task-persistence/persistenceTrace"
import { Terminal } from "../integrations/terminal/Terminal"
import { TerminalRegistry } from "../integrations/terminal/TerminalRegistry"
import { getCommands } from "../services/command/commands"

/**
 * The sidebar pin clear failed after the shared settings had already been written. The report
 * names the writes that committed and the one that did not, so the caller can retry the clear
 * without guessing what the store already holds.
 */
export class ProfilePinClearError extends Error {
	constructor(
		readonly committed: string[],
		readonly failed: string[],
		override readonly cause: unknown,
	) {
		super(
			`Could not clear this view's profile pair${
				committed.length > 0 ? ` (committed: ${committed.join(", ")})` : ""
			}: ${cause instanceof Error ? cause.message : String(cause)}`,
		)
		this.name = "ProfilePinClearError"
	}
}

export class API extends EventEmitter<RooCodeEvents> implements RooCodeAPI {
	private readonly outputChannel: vscode.OutputChannel
	private readonly sidebarProvider: ClineProvider
	private readonly ipc?: IpcServer
	private readonly log: (...args: unknown[]) => void
	private logfile?: string

	constructor(
		outputChannel: vscode.OutputChannel,
		provider: ClineProvider,
		private readonly providerFactory: ClineProviderFactory,
		socketPath?: string,
		enableLogging = false,
	) {
		super()

		this.outputChannel = outputChannel
		this.sidebarProvider = provider

		if (enableLogging) {
			this.log = (...args: unknown[]) => {
				this.outputChannelLog(...args)
				console.log(args)
			}

			this.logfile = path.join(os.tmpdir(), "roo-code-messages.log")
		} else {
			this.log = () => {}
		}

		this.registerListeners(this.sidebarProvider)

		if (socketPath) {
			const ipc = (this.ipc = new IpcServer(socketPath, this.log))

			ipc.listen()
			this.log(`[API] ipc server started: socketPath=${socketPath}, pid=${process.pid}, ppid=${process.ppid}`)

			ipc.on(IpcMessageType.TaskCommand, async (clientId, command) => {
				const sendResponse = (eventName: RooCodeEventName, payload: unknown[]) => {
					ipc.send(clientId, {
						type: IpcMessageType.TaskEvent,
						origin: IpcOrigin.Server,
						data: { eventName, payload } as TaskEvent,
					})
				}

				switch (command.commandName) {
					case TaskCommandName.StartNewTask: {
						// Neither prompt nor settings values enter the log.
						this.log("[API] StartNewTask", {
							promptLength: command.data.text.length,
							imageCount: command.data.images?.length ?? 0,
							newTab: command.data.newTab === true,
							requestId: command.data.requestId,
						})

						const { requestId } = command.data

						if (requestId === undefined) {
							await this.startNewTask(command.data, { focusSidebar: false })
							break
						}

						// Exactly one sanitized, client-scoped response per
						// correlated start. The reply never echoes the failure.
						// Await actual startup, including configuration writes.
						// The smoke controller owns its timeout and terminates
						// its isolated host; shared-profile writes are not raced.
						let response: TaskStartResponse
						try {
							const taskId = await this.startNewTask(command.data, {
								focusSidebar: false,
							})
							response = { requestId, success: true, taskId }
						} catch {
							this.log("[API] StartNewTask failed", { requestId })
							response = {
								requestId,
								success: false,
								errorCode: TASK_START_FAILURE_ERROR_CODE,
								errorMessage: TASK_START_FAILURE_ERROR_MESSAGE,
							}
						}
						sendResponse(RooCodeEventName.TaskStartResponse, [response])
						break
					}
					case TaskCommandName.CancelTask:
						this.log(`[API] CancelTask`)
						await this.cancelCurrentTask()
						break
					case TaskCommandName.CloseTask:
						this.log(`[API] CloseTask`)
						await vscode.commands.executeCommand("workbench.action.files.saveFiles")
						await vscode.commands.executeCommand("workbench.action.closeWindow")
						break
					case TaskCommandName.ResumeTask:
						this.log(`[API] ResumeTask -> ${command.data}`)
						try {
							await this.resumeTask(command.data)
						} catch (error) {
							const errorMessage = error instanceof Error ? error.message : String(error)
							this.log(`[API] ResumeTask failed for taskId ${command.data}: ${errorMessage}`)
							// Don't rethrow - we want to prevent IPC server crashes.
							// The error is logged for debugging purposes.
						}
						break
					case TaskCommandName.SendMessage:
						this.log(`[API] SendMessage -> ${command.data.text}`)
						await this.sendMessage(command.data.text, command.data.images)
						break
					case TaskCommandName.GetCommands:
						try {
							const commands = await getCommands(this.sidebarProvider.cwd)

							sendResponse(RooCodeEventName.CommandsResponse, [
								commands.map((cmd) => ({
									name: cmd.name,
									source: cmd.source,
									filePath: cmd.filePath,
									description: cmd.description,
									argumentHint: cmd.argumentHint,
								})),
							])
						} catch {
							sendResponse(RooCodeEventName.CommandsResponse, [[]])
						}

						break
					case TaskCommandName.GetModes:
						try {
							const modes = await this.sidebarProvider.getModes()
							sendResponse(RooCodeEventName.ModesResponse, [modes])
						} catch {
							sendResponse(RooCodeEventName.ModesResponse, [[]])
						}

						break
					case TaskCommandName.GetModels:
						try {
							sendResponse(RooCodeEventName.ModelsResponse, [{}])
						} catch {
							sendResponse(RooCodeEventName.ModelsResponse, [{}])
						}

						break
					case TaskCommandName.DeleteQueuedMessage:
						this.log(`[API] DeleteQueuedMessage -> ${command.data}`)
						try {
							this.deleteQueuedMessage(command.data)
						} catch (error) {
							const errorMessage = error instanceof Error ? error.message : String(error)
							this.log(`[API] DeleteQueuedMessage failed for messageId ${command.data}: ${errorMessage}`)
						}
						break
				}
			})
		}
	}

	public override emit<K extends keyof RooCodeEvents>(
		eventName: K,
		...args: K extends keyof RooCodeEvents ? RooCodeEvents[K] : never
	) {
		const data = { eventName: eventName as RooCodeEventName, payload: args } as TaskEvent
		this.ipc?.broadcast({ type: IpcMessageType.TaskEvent, origin: IpcOrigin.Server, data })
		return super.emit(eventName, ...args)
	}

	public async startNewTask(
		{
			configuration,
			text,
			images,
			newTab,
		}: {
			configuration: RooCodeSettings
			text?: string
			images?: string[]
			newTab?: boolean
		},
		startOptions?: { focusSidebar?: boolean },
	) {
		let provider: ClineProvider

		if (newTab) {
			await vscode.commands.executeCommand("workbench.action.files.revert")
			await vscode.commands.executeCommand("workbench.action.closeAllEditors")

			provider = await this.providerFactory.createInNewTab()
			this.registerListeners(provider)
		} else {
			// IPC callers omit focus: executeCommand cannot be cancelled and a
			// stalled webview launch would block the whole start.
			if (startOptions?.focusSidebar ?? true) {
				await vscode.commands.executeCommand(`${Package.name}.SidebarProvider.focus`)
			}

			provider = this.sidebarProvider
		}

		await provider.evictCurrentTask()
		await provider.postStateToWebview()
		await provider.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
		await provider.postMessageToWebview({ type: "invoke", invoke: "newChat", text, images })

		// API-driven tasks never stop to ask the user, so the hard stop is
		// effectively unlimited. The soft repetition tier is disabled too:
		// without a reachable hard stop it would reject every identical call
		// with no escalation.
		const options: CreateTaskOptions & { segments?: MentionSegment[] } = {
			consecutiveMistakeLimit: Number.MAX_SAFE_INTEGER,
			toolRepetitionSoftLimit: 0,
			// The API caller authored the task text.
			segments: userSegments(text ?? ""),
		}

		const task = await provider.createTask(text, images, undefined, options, configuration)

		if (!task) {
			throw new Error("Failed to create task due to policy restrictions")
		}

		return task.taskId
	}

	public async resumeTask(taskId: string): Promise<void> {
		await vscode.commands.executeCommand(`${Package.name}.SidebarProvider.focus`)
		await this.waitForWebviewLaunch(5_000)

		const { historyItem } = await this.sidebarProvider.getTaskWithId(taskId)
		await this.sidebarProvider.createTaskWithHistoryItem(historyItem)

		if (this.sidebarProvider.viewLaunched) {
			await this.sidebarProvider.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
		} else {
			this.log(
				`[API#resumeTask] webview not launched after resume for task ${taskId}; continuing in headless mode`,
			)
		}
	}

	public async isTaskInHistory(taskId: string): Promise<boolean> {
		try {
			await this.sidebarProvider.getTaskWithId(taskId)
			return true
		} catch {
			return false
		}
	}

	public async getTaskHistoryItem(taskId: string) {
		const item = this.sidebarProvider.taskHistoryStore.get(taskId)
		return item ? structuredClone(item) : undefined
	}

	public async getTaskApiConversationHistoryLength(taskId: string): Promise<number> {
		try {
			const { apiConversationHistory } = await this.sidebarProvider.getTaskWithId(taskId)
			return apiConversationHistory.length
		} catch {
			return 0
		}
	}

	/** Checks persisted turn ordering without exposing conversation contents to tests. */
	public async hasTaskApiConversationHistorySequence(
		taskId: string,
		sequence: TaskApiConversationHistorySequence,
	): Promise<boolean> {
		let apiConversationHistory: Awaited<ReturnType<ClineProvider["getTaskWithId"]>>["apiConversationHistory"]
		try {
			const task = await this.sidebarProvider.getTaskWithId(taskId)
			apiConversationHistory = task.apiConversationHistory
		} catch {
			return false
		}

		const userTurnIndex = apiConversationHistory.findIndex(
			(message) =>
				message.role === "user" &&
				Array.isArray(message.content) &&
				message.content.some((block) => block.type === "text" && block.text.includes(sequence.userText)),
		)
		if (userTurnIndex < 0) return false

		// Search all assistant turns that belong to the same generation: between
		// this user turn and the next genuine user text turn (or end of history).
		// tool_result messages also use role:"user", so we must skip them —
		// stopping at a tool_result would cut the search short before a later
		// attempt_completion in the same generation.
		const nextUserIndex = apiConversationHistory.findIndex(
			(m, i) =>
				i > userTurnIndex &&
				m.role === "user" &&
				Array.isArray(m.content) &&
				m.content.some((block) => block.type === "text"),
		)
		const generationSlice = apiConversationHistory.slice(
			userTurnIndex + 1,
			nextUserIndex < 0 ? undefined : nextUserIndex,
		)
		return generationSlice.some(
			(message) =>
				message.role === "assistant" &&
				Array.isArray(message.content) &&
				message.content.some(
					(block) =>
						block.type === "tool_use" &&
						block.name === sequence.assistantToolName &&
						JSON.stringify(block.input).includes(sequence.assistantToolInputText),
				),
		)
	}

	/** Checks persisted ui_messages.json contents without exposing messages to tests. */
	public async hasTaskUiMessageText(taskId: string, text: string): Promise<boolean> {
		let uiMessages: Awaited<ReturnType<typeof readTaskMessages>>
		try {
			// Reject unknown ids first: readTaskMessages creates the task directory.
			await this.sidebarProvider.getTaskWithId(taskId)
			uiMessages = await readTaskMessages({
				taskId,
				globalStoragePath: this.sidebarProvider.contextProxy.globalStorageUri.fsPath,
			})
		} catch (error: unknown) {
			tracePersistenceEvent("ui-messages-marker-check", {
				taskId,
				result: "read-error",
				detail:
					error instanceof TaskMessagesReadError
						? `${error.kind}:${getErrorCode(error.originalError) ?? "unknown"}`
						: (getErrorCode(error) ?? "unknown"),
			})
			return false
		}
		const hasText = uiMessages.some((message) => message.text?.includes(text))
		tracePersistenceEvent("ui-messages-marker-check", { taskId, result: hasText ? "match" : "no-match" })
		return hasText
	}

	public getCurrentTaskStack() {
		return this.sidebarProvider.getCurrentTaskStack()
	}

	public async clearCurrentTask(_lastMessage?: string) {
		// Legacy finishSubTask removed; clear current by closing active task instance.
		await this.sidebarProvider.evictCurrentTask()
		await this.sidebarProvider.postStateToWebview()
	}

	public async cancelCurrentTask() {
		await this.sidebarProvider.cancelTask()
	}

	public async abandonSubtask(childTaskId: string): Promise<boolean> {
		return this.sidebarProvider.abandonSubtask(childTaskId)
	}

	public async sendMessage(text?: string, images?: string[]) {
		const currentTask = this.sidebarProvider.getCurrentTask()

		// In headless/sandbox flows the webview may not be launched, so routing
		// through invoke=sendMessage drops the message. Deliver directly to the
		// task ask-response channel instead.
		if (!this.sidebarProvider.viewLaunched) {
			if (!currentTask) {
				this.log("[API#sendMessage] no current task in headless mode; message dropped")
				return
			}

			await currentTask.submitUserMessage(text ?? "", images, undefined, undefined, userSegments(text ?? ""))
			return
		}

		await this.sidebarProvider.postMessageToWebview({
			type: "invoke",
			invoke: "sendMessage",
			text,
			images,
			segments: userSegments(text ?? ""),
		})
	}

	public deleteQueuedMessage(messageId: string) {
		const currentTask = this.sidebarProvider.getCurrentTask()

		if (!currentTask) {
			this.log(`[API#deleteQueuedMessage] no current task; ignoring delete for messageId ${messageId}`)
			return
		}

		currentTask.messageQueueService.removeMessage(messageId)
	}

	public async pressPrimaryButton() {
		await this.sidebarProvider.postMessageToWebview({ type: "invoke", invoke: "primaryButtonClick" })
	}

	public async pressSecondaryButton() {
		await this.sidebarProvider.postMessageToWebview({ type: "invoke", invoke: "secondaryButtonClick" })
	}

	public async approveCurrentAsk() {
		this.sidebarProvider.getCurrentTask()?.approveAsk()
	}

	public isReady() {
		return this.sidebarProvider.viewLaunched
	}

	public captureWebviewThemeFixture(): Promise<WebviewThemeFixture> {
		return this.sidebarProvider.requestWebviewThemeFixture()
	}

	public getLatestAnnouncementId(): string {
		return this.sidebarProvider.latestAnnouncementId
	}

	private async waitForWebviewLaunch(timeoutMs: number): Promise<boolean> {
		try {
			await pWaitFor(() => this.sidebarProvider.viewLaunched, {
				timeout: timeoutMs,
				interval: 50,
			})

			return true
		} catch {
			this.log(`[API#waitForWebviewLaunch] webview did not launch within ${timeoutMs}ms`)
			return false
		}
	}

	private registerListeners(provider: ClineProvider) {
		provider.on(RooCodeEventName.TaskCompleted, async (taskId, tokenUsage, toolUsage) => {
			const historyItem = provider.taskHistoryStore.get(taskId)
			this.emit(RooCodeEventName.TaskCompleted, taskId, tokenUsage, toolUsage, {
				isSubtask: !!historyItem?.parentTaskId,
			})

			await this.fileLog(
				`[${new Date().toISOString()}] taskCompleted -> ${taskId} | ${JSON.stringify(tokenUsage, null, 2)} | ${JSON.stringify(toolUsage, null, 2)}\n`,
			)
		})

		provider.on(RooCodeEventName.TaskCreated, (task) => {
			// Task Lifecycle

			task.on(RooCodeEventName.TaskStarted, async () => {
				this.emit(RooCodeEventName.TaskStarted, task.taskId)
				await this.fileLog(`[${new Date().toISOString()}] taskStarted -> ${task.taskId}\n`)
			})

			task.on(RooCodeEventName.TaskAborted, () => {
				this.emit(RooCodeEventName.TaskAborted, task.taskId)
			})

			task.on(RooCodeEventName.TaskFocused, () => {
				this.emit(RooCodeEventName.TaskFocused, task.taskId)
			})

			task.on(RooCodeEventName.TaskUnfocused, () => {
				this.emit(RooCodeEventName.TaskUnfocused, task.taskId)
			})

			task.on(RooCodeEventName.TaskActive, () => {
				this.emit(RooCodeEventName.TaskActive, task.taskId)
			})

			task.on(RooCodeEventName.TaskInteractive, () => {
				this.emit(RooCodeEventName.TaskInteractive, task.taskId)
			})

			task.on(RooCodeEventName.TaskResumable, () => {
				this.emit(RooCodeEventName.TaskResumable, task.taskId)
			})

			task.on(RooCodeEventName.TaskIdle, () => {
				this.emit(RooCodeEventName.TaskIdle, task.taskId)
			})

			// Subtask Lifecycle

			task.on(RooCodeEventName.TaskPaused, () => {
				this.emit(RooCodeEventName.TaskPaused, task.taskId)
			})

			task.on(RooCodeEventName.TaskUnpaused, () => {
				this.emit(RooCodeEventName.TaskUnpaused, task.taskId)
			})

			task.on(RooCodeEventName.TaskSpawned, (childTaskId) => {
				this.emit(RooCodeEventName.TaskSpawned, task.taskId, childTaskId)
			})

			task.on(RooCodeEventName.TaskDelegated, (childTaskId: string) => {
				this.emit(RooCodeEventName.TaskDelegated, task.taskId, childTaskId)
			})

			task.on(RooCodeEventName.TaskDelegationCompleted, (childTaskId: string, summary: string) => {
				this.emit(RooCodeEventName.TaskDelegationCompleted, task.taskId, childTaskId, summary)
			})

			task.on(RooCodeEventName.TaskDelegationResumed, (childTaskId: string) => {
				this.emit(RooCodeEventName.TaskDelegationResumed, task.taskId, childTaskId)
			})

			// Task Execution

			task.on(RooCodeEventName.Message, async (message) => {
				this.emit(RooCodeEventName.Message, { taskId: task.taskId, ...message })

				if (message.message.partial !== true) {
					await this.fileLog(`[${new Date().toISOString()}] ${JSON.stringify(message.message, null, 2)}\n`)
				}
			})

			task.on(RooCodeEventName.TaskModeSwitched, (taskId, mode) => {
				this.emit(RooCodeEventName.TaskModeSwitched, taskId, mode)
			})

			task.on(RooCodeEventName.TaskAskResponded, () => {
				this.emit(RooCodeEventName.TaskAskResponded, task.taskId)
			})

			task.on(RooCodeEventName.QueuedMessagesUpdated, (taskId, messages) => {
				this.emit(RooCodeEventName.QueuedMessagesUpdated, taskId, messages)
			})

			// Task Analytics

			task.on(RooCodeEventName.TaskToolFailed, (taskId, tool, error) => {
				this.emit(RooCodeEventName.TaskToolFailed, taskId, tool, error)
			})

			task.on(RooCodeEventName.TaskTokenUsageUpdated, (_, tokenUsage, toolUsage) => {
				this.emit(RooCodeEventName.TaskTokenUsageUpdated, task.taskId, tokenUsage, toolUsage)
			})

			// Let's go!

			this.emit(RooCodeEventName.TaskCreated, task.taskId)
		})

		// Delegation events are emitted by the provider, not by individual task instances.
		provider.on(RooCodeEventName.TaskDelegated, (parentTaskId, childTaskId) => {
			this.emit(RooCodeEventName.TaskDelegated, parentTaskId, childTaskId)
		})
		provider.on(RooCodeEventName.TaskDelegationCompleted, (parentTaskId, childTaskId, summary) => {
			this.emit(RooCodeEventName.TaskDelegationCompleted, parentTaskId, childTaskId, summary)
		})
		provider.on(RooCodeEventName.TaskDelegationResumed, (parentTaskId, childTaskId) => {
			this.emit(RooCodeEventName.TaskDelegationResumed, parentTaskId, childTaskId)
		})
	}

	// Logging

	private outputChannelLog(...args: unknown[]) {
		for (const arg of args) {
			if (arg === null) {
				this.outputChannel.appendLine("null")
			} else if (arg === undefined) {
				this.outputChannel.appendLine("undefined")
			} else if (typeof arg === "string") {
				this.outputChannel.appendLine(arg)
			} else if (arg instanceof Error) {
				this.outputChannel.appendLine(`Error: ${arg.message}\n${arg.stack || ""}`)
			} else {
				try {
					this.outputChannel.appendLine(
						JSON.stringify(
							arg,
							(_key, value) => {
								if (typeof value === "bigint") return `BigInt(${value})`
								if (typeof value === "function") return `Function: ${value.name || "anonymous"}`
								if (typeof value === "symbol") return value.toString()
								return value
							},
							2,
						),
					)
				} catch {
					this.outputChannel.appendLine(`[Non-serializable object: ${Object.prototype.toString.call(arg)}]`)
				}
			}
		}
	}

	private async fileLog(message: string) {
		if (!this.logfile) {
			return
		}

		try {
			await fs.appendFile(this.logfile, message, "utf8")
		} catch (_) {
			this.logfile = undefined
		}
	}

	// Global Settings Management

	public getConfiguration(): RooCodeSettings {
		return Object.fromEntries(
			Object.entries(this.sidebarProvider.getValues()).filter(([key]) => !isSecretStateKey(key)),
		)
	}

	/**
	 * Stores the settings, then the API profile and the mode profiles. The settings are written with
	 * `ContextProxy.setValues`, which is not a transaction (see there): if a setting cannot be stored, this rejects
	 * with a `SettingsWriteError` that lists the keys that were stored and the keys that were not (the cache of the
	 * failed keys has been read back from storage), the stored settings stay, and nothing after the settings is
	 * written. Invalid values of the display settings are dropped and logged first.
	 *
	 * A payload that selects a profile by name and names no provider setting is a profile switch, not a settings
	 * write. It goes through the activation path, which writes the selected profile's provider settings together
	 * with its name; the name is taken out of the shared write so the store never carries the new name over
	 * another profile's settings. A payload that names provider settings keeps the path it
	 * had: the shared write, the view-local invalidation, and the profile record write -
	 * which lands on the profile the payload names, or, when the payload names no profile,
	 * on the one the shared selection names when the call began, so that the record written
	 * and the shared write are resolved against one selection and a sibling activation
	 * landing between the two awaits cannot move the target onto the profile it just
	 * selected. A selected name with no record rejects before anything is written, with the
	 * message `setActiveProfile` uses.
	 *
	 * A per-view profile-pair clear is recovery for one view, not part of the shared save. When it
	 * fails after the shared write landed, the record write, the mode mappings and the refresh still
	 * run, and the call rejects with a `ProfilePinClearError` that lists the writes that committed
	 * and the one that did not; the clear itself stays not-done, so a later call attempts it again.
	 */
	public async setConfiguration(allValues: RooCodeSettings) {
		const values = withoutInvalidDisplaySettings(allValues, (key) =>
			this.sidebarProvider.log(`[setConfiguration] Ignored an invalid value for ${key}`),
		)
		// Whether the payload names provider settings: it decides both halves of the profile
		// question - whether a bare name is a selection or a stale field, and which record a
		// settings payload belongs to.
		const namesProviderSetting = PROVIDER_SETTINGS_KEYS.some((key) => key in values)
		const selectedProfileName =
			typeof values.currentApiConfigName === "string" && !namesProviderSetting
				? values.currentApiConfigName
				: undefined
		if (selectedProfileName !== undefined && !this.getProfileEntry(selectedProfileName)) {
			throw new Error(`Profile with name "${selectedProfileName}" does not exist`)
		}
		const sharedValues = { ...values }
		if (selectedProfileName !== undefined) {
			delete sharedValues.currentApiConfigName
		}
		// Which record this write goes to. The payload names one - use it. A payload that
		// names provider settings and no name must go to the profile the shared selection
		// names: the invalidation below drops the pair that used to mask the store, so
		// that name is what this view and every other reader now follow, and writing under
		// a name the payload never mentioned updates a record nothing is using while the
		// record the selection names keeps the provider settings the payload just replaced
		// in the shared store - a task that records that name reopens on the old provider.
		// ClineProvider resolves the same way for the OpenRouter callback, where the record
		// write takes the name from getState() (ClineProvider.ts). A payload that names
		// neither a provider setting nor a profile is a display-only write: it must not move
		// the target onto the selected profile, because saveConfig hands back only the
		// secrets the payload never named, so a display payload reaching that record would
		// drop the provider fields the record itself carried (ProviderSettingsManager.ts).
		// Review row 4784331748 (Major, Data Integrity & Integration, created
		// 2026-12-03T12:00:25Z) reports the first shape.
		// The selection is read here, before the first await, so that the record target and
		// the shared write below are resolved against one selection: a sibling activation
		// landing during either await would otherwise move the target onto the profile that
		// activation just selected, whose settings the shared store then carries while this
		// payload settings land in that record, and the record and the shared store would
		// disagree. Review row 4795553792 (Minor, Data Integrity & Integration, created
		// 2026-12-04T05:02:12Z) reports it.
		const payloadProfileName =
			typeof values.currentApiConfigName === "string" && values.currentApiConfigName.length > 0
				? values.currentApiConfigName
				: undefined
		// Consulted only when the payload carries no name of its own: a call that names
		// the record it wants keeps the path it had, and never pays for a store read.
		const storeProfileName =
			payloadProfileName === undefined && namesProviderSetting
				? this.sidebarProvider.contextProxy.getValue("currentApiConfigName")
				: undefined
		const profileRecordName =
			payloadProfileName ??
			(typeof storeProfileName === "string" && storeProfileName.length > 0 ? storeProfileName : "default")
		// Which writes this call finished, so that a later failure can report what committed.
		const committed: string[] = []
		let pinClearFailure: unknown
		await this.sidebarProvider.contextProxy.setValues(sharedValues)
		committed.push("shared settings")
		if (selectedProfileName !== undefined) {
			// The activation applies the selected profile's provider settings together with its name, and it
			// carries the activated record into this view's profile pair instead of leaving the pair cleared -
			// measured: activating after an invalidation leaves the view following the shared store, so a
			// sibling activation can move it again (ClineProvider.ts). It runs on the provider-profile
			// mutation queue with `runToCompletion: true` (ClineProvider.ts:4363), so it serializes against a
			// sibling view's profile mutation, and it posts the state to the webview once itself.
			// No `saveConfig` on this path: the payload names no provider setting, and a save would rewrite
			// the selected record from an empty payload - the record-wipe defect, which this commit stops
			// triggering for this payload shape without fixing. Review row 4784335507 (Major, Data Integrity
			// & Integration, created 2026-12-03T12:00:48Z) reports the mismatch this path removes.
			await this.sidebarProvider.activateProviderProfile({ name: selectedProfileName })
		} else {
			// The write above lands in the shared store only, so this view keeps the profile
			// pair it was serving: the pin plus the settings snapshot that getState() prefers
			// over the shared store. An API-driven provider change would then keep starting
			// every task this view launches with an empty configuration on the previous
			// provider. Review row 4774950127 (Major, Data Integrity & Integration, created
			// 2026-12-02T19:39:52Z) reports it. Every payload reaching this branch names a
			// provider setting, so the callee drops the pair.
			try {
				await this.sidebarProvider.invalidateViewLocalProfileForSettingsChange(values)
			} catch (error) {
				// Only this view's pair is left unpinned - the view keeps serving its old pair and a
				// later call clears it again - while the shared settings above are committed. The
				// record write, the mode mappings and the refresh below must still run, and the
				// failure is reported with them at the end of this method. Review row 4784331782
				// (Major, Data Integrity & Integration, created 2026-12-03T12:00:25Z) reports the
				// block this catch removes.
				pinClearFailure = error
			}
			// The record target was resolved before the first await, above, so that the record
			// write and the shared write are one selection: a sibling activation landing between
			// the two awaits cannot move this write onto the profile it just selected.
			// The record write carries the payload provider settings, and such a payload is partial: the
			// caller names what it changes and leaves the rest of the record alone. saveConfig replaces
			// the record it is given except for the stored provider and the secrets the payload never
			// named, so a credential-only update would drop the model id the selected profile stored -
			// the loss the retarget above made reachable (review row 4795553796). The write asks for
			// the record unmentioned fields to be kept. A display-only payload names no provider setting
			// and keeps the replace contract this record has always had.
			await this.sidebarProvider.providerSettingsManager.saveConfig(profileRecordName, values, {
				preserveOmittedFields: namesProviderSetting,
			})
			committed.push("profile record")
		}
		if (values.modeApiConfigs) {
			await Promise.all(
				Object.entries(values.modeApiConfigs).map(([mode, configId]) =>
					this.sidebarProvider.setModeConfig(mode as Mode, configId),
				),
			)
			committed.push("mode mappings")
		}
		await this.sidebarProvider.postStateToWebview()
		committed.push("webview state")
		if (pinClearFailure !== undefined) {
			throw new ProfilePinClearError(committed, ["sidebar profile pair"], pinClearFailure)
		}
	}

	public setTerminalProfile(name: string | undefined): void {
		const previousProfile = Terminal.getTerminalProfile()
		Terminal.setTerminalProfile(name)

		if (Terminal.getTerminalProfile() !== previousProfile) {
			TerminalRegistry.closeIdleTerminals()
		}
	}

	// Provider Profile Management

	public getProfiles(): string[] {
		return this.sidebarProvider.getProviderProfileEntries().map(({ name }) => name)
	}

	public getProfileEntry(name: string): ProviderSettingsEntry | undefined {
		return this.sidebarProvider.getProviderProfileEntry(name)
	}

	public async createProfile(name: string, profile?: ProviderSettings, activate: boolean = true) {
		const entry = this.getProfileEntry(name)

		if (entry) {
			throw new Error(`Profile with name "${name}" already exists`)
		}

		const id = await this.sidebarProvider.upsertProviderProfile(name, profile ?? {}, activate)

		if (!id) {
			throw new Error(`Failed to create profile with name "${name}"`)
		}

		return id
	}

	public async updateProfile(
		name: string,
		profile: ProviderSettings,
		activate: boolean = true,
	): Promise<string | undefined> {
		const entry = this.getProfileEntry(name)

		if (!entry) {
			throw new Error(`Profile with name "${name}" does not exist`)
		}

		const id = await this.sidebarProvider.upsertProviderProfile(name, profile, activate)

		if (!id) {
			throw new Error(`Failed to update profile with name "${name}"`)
		}

		return id
	}

	public async upsertProfile(
		name: string,
		profile: ProviderSettings,
		activate: boolean = true,
	): Promise<string | undefined> {
		const id = await this.sidebarProvider.upsertProviderProfile(name, profile, activate)

		if (!id) {
			throw new Error(`Failed to upsert profile with name "${name}"`)
		}

		return id
	}

	public async deleteProfile(name: string): Promise<void> {
		const entry = this.getProfileEntry(name)

		if (!entry) {
			throw new Error(`Profile with name "${name}" does not exist`)
		}

		await this.sidebarProvider.deleteProviderProfile(entry)
	}

	public getActiveProfile(): string | undefined {
		return this.getConfiguration().currentApiConfigName
	}

	public async setActiveProfile(name: string): Promise<string | undefined> {
		const entry = this.getProfileEntry(name)

		if (!entry) {
			throw new Error(`Profile with name "${name}" does not exist`)
		}

		await this.sidebarProvider.activateProviderProfile({ name })
		return this.getActiveProfile()
	}
}
