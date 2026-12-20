import * as vscode from "vscode"

import {
	chunkRemoteEvents,
	classifyRemoteControlHttpResult,
	executeRemoteCommand,
	type ZooRemoteHandledCommands,
	generateZooRemoteInstanceId,
	isRemoteRetryableStatus,
	isZooRemoteControlEligible,
	nextZooRemoteEventSeq,
	partialFlushDecision,
	projectClineMessageForRemote,
	projectClineMessagesForSnapshot,
	remoteMessageKey,
	requeueRemoteEventsKeepingNewest,
	resolveRemoteMessageAction,
	setZooRemoteControlAvailable,
	setZooRemoteControlConsentedTasks,
	workspaceNicknameFromFsPath,
	ZooRemoteControlClient,
	type ZooRemoteCommand,
	type ZooRemoteEvent,
} from "@roo-code/core"
import {
	providerIdentifiers,
	RooCodeEventName,
	type ClineMessage,
	type ProviderSettings,
	type RooCodeAPI,
} from "@roo-code/types"

import type { ClineProvider } from "../../core/webview/ClineProvider"
import { getAllModes } from "../../shared/modes"
import { Package } from "../../shared/package"
import { getCachedZooCodeToken, getZooCodeBaseUrl } from "../zoo-code-auth"

const PRESENCE_INTERVAL_MS = 15_000
const COMMAND_POLL_INTERVAL_MS = 2_000
const EVENT_FLUSH_INTERVAL_MS = 100
const PARTIAL_EVENT_MIN_INTERVAL_MS = 75
const UNAVAILABLE_BACKOFF_MS = 60_000
const NOT_ELIGIBLE_BACKOFF_MS = 30_000
const EVENT_BATCH_MAX_CHARS = 1_500_000

export type ZooRemoteControlBridgeDeps = {
	api: Pick<RooCodeAPI, "on" | "off" | "sendMessage" | "cancelCurrentTask" | "resumeTask" | "startNewTask">
	provider: ClineProvider
	context: vscode.ExtensionContext
	log?: (message: string) => void
	client?: ZooRemoteControlClient
	now?: () => number
}

/** Publishes task UI events to Zoo and applies inbound remote commands when eligible. */
export class ZooRemoteControlBridge implements vscode.Disposable {
	private readonly api: ZooRemoteControlBridgeDeps["api"]
	private readonly provider: ClineProvider
	private readonly context: vscode.ExtensionContext
	private readonly log: (message: string) => void
	private readonly client: ZooRemoteControlClient
	private readonly now: () => number
	private readonly instanceId: string

	private disposed = false
	private active = false
	private serverAvailable = true
	private lastPostedAvailability: boolean | undefined
	private unavailableUntil = 0
	private eventSeq = 0
	/**
	 * Tasks the user opted in, plus subtasks they spawn and tasks started from the dashboard.
	 * Held in memory so each window keeps its own session and a reload ends it.
	 */
	private readonly consentedTaskIds = new Set<string>()
	private pendingEvents: ZooRemoteEvent[] = []
	private lastPartialFlushAt = 0
	private pendingPartials = new Map<string, { taskId: string; action?: string; message: ClineMessage }>()
	/** Bumped on deactivate/dispose so in-flight polls/flushes become no-ops. */
	private lifecycleEpoch = 0
	/** Serializes eligibility sync so activate and deactivate cannot overlap. */
	private syncChain: Promise<void> = Promise.resolve()
	/** Set before the identity await so a second activate cannot pass the first check. */
	private activating = false
	private commandPollInFlight = false
	private flushInFlight = false
	/** At-most-once delivery for remote commands (esp. start_task) within an active session. */
	private handledCommands: ZooRemoteHandledCommands = new Map()

	private presenceTimer: ReturnType<typeof setInterval> | undefined
	private commandTimer: ReturnType<typeof setInterval> | undefined
	private flushTimer: ReturnType<typeof setInterval> | undefined
	private readonly disposables: vscode.Disposable[] = []

	private readonly onMessage = (payload: { taskId: string; action?: string; message: ClineMessage }) => {
		void this.handleMessageEvent(payload)
	}

	private taskEventHandler(type: ZooRemoteEvent["type"]) {
		return (taskId: string) => {
			this.enqueueEvent({ type, taskId, timestamp: this.now() })
		}
	}

	private readonly onTaskActive = this.taskEventHandler("task_active")
	private readonly onTaskInteractive = this.taskEventHandler("task_interactive")
	private readonly onTaskIdle = this.taskEventHandler("task_idle")
	private readonly onTaskResumable = this.taskEventHandler("task_resumable")
	private readonly onTaskCompleted = this.taskEventHandler("task_completed")
	private readonly onTaskAborted = this.taskEventHandler("task_aborted")

	private readonly onModeSwitched = (taskId: string, mode: string) => {
		this.enqueueEvent({ type: "mode_switched", taskId, mode, timestamp: this.now() })
		if (this.active) void this.publishPresence(true)
	}

	/** The dashboard learns an ask was answered here, whichever side answered it. */
	private readonly onTaskAskResponded = (taskId: string) => {
		const task = this.provider.getCurrentTask()
		if (task?.taskId !== taskId) return
		const ask = task.clineMessages.find((message) => message.type === "ask" && message.ts === task.lastMessageTs)
		if (!ask) return
		this.enqueueMessageEvent({
			taskId,
			action: "updated",
			message: { ...projectClineMessageForRemote(ask), isAnswered: true },
		})
	}

	private readonly onSubtaskStarted = (parentTaskId: string, childTaskId: string) => {
		if (!this.active || !this.consentedTaskIds.has(parentTaskId)) return
		this.consentTask(childTaskId)
		void this.publishCurrentTask()
	}

	/** Parents reopened after a subtask, whose snapshot goes out once they are the current task again. */
	private readonly parentsAwaitingSnapshot = new Set<string>()

	private readonly onDelegationCompleted = (parentTaskId: string) => {
		if (!this.active || !this.consentedTaskIds.has(parentTaskId)) return
		this.parentsAwaitingSnapshot.add(parentTaskId)
	}

	private readonly onProviderProfileChanged = () => {
		void this.syncActiveState()
		if (this.active) void this.publishPresence(true)
	}

	constructor(deps: ZooRemoteControlBridgeDeps) {
		this.api = deps.api
		this.provider = deps.provider
		this.context = deps.context
		this.log = deps.log ?? (() => {})
		this.now = deps.now ?? (() => Date.now())
		// sessionId is per window. A shared globalState id lets a second window ack the first window's commands.
		this.instanceId = generateZooRemoteInstanceId(this.now(), vscode.env.sessionId)
		this.client =
			deps.client ??
			new ZooRemoteControlClient({
				getBaseUrl: getZooCodeBaseUrl,
				getSessionToken: getCachedZooCodeToken,
				log: this.log,
				// Only a build run from source may talk to a local website over plain HTTP.
				allowLoopbackHttp: this.context.extensionMode === vscode.ExtensionMode.Development,
			})

		if (typeof this.provider.on === "function") {
			this.provider.on(RooCodeEventName.ProviderProfileChanged, this.onProviderProfileChanged)
		}

		if (typeof this.context.secrets?.onDidChange === "function") {
			this.disposables.push(
				this.context.secrets.onDidChange((event) => {
					if (event.key === "zoo-code-session-token") {
						void this.syncActiveState()
					}
				}),
			)
		}

		void this.syncActiveState()
	}

	/** Whether the user has an active remote session in this window. */
	public isSessionActive(): boolean {
		return this.consentedTaskIds.size > 0
	}

	/** Start or end remote session (does not cancel the task). The session covers the current task only. */
	public async setSessionActive(active: boolean, taskId?: string): Promise<void> {
		try {
			if (active) {
				// Another panel can ask while this one shows a different task; share only the task that asked.
				if (!taskId || this.provider.getCurrentTask()?.taskId !== taskId) {
					throw new Error("remote session requires the task that asked for it to be current")
				}
				this.consentedTaskIds.clear()
				this.consentTask(taskId)
			} else {
				this.consentedTaskIds.clear()
				setZooRemoteControlConsentedTasks(this.consentedTaskIds)
			}
			await this.syncActiveState()
		} finally {
			await this.provider.postStateToWebview()
		}
	}

	private consentTask(taskId: string): void {
		this.consentedTaskIds.add(taskId)
		setZooRemoteControlConsentedTasks(this.consentedTaskIds)
	}

	/** Tell the dashboard which task is current and send its messages, after the current task changed. */
	private async publishCurrentTask(): Promise<void> {
		await this.publishPresence(true)
		await this.publishSnapshot()
	}

	/** Awaitable teardown so offline presence can finish before extension deactivate returns. */
	public async shutdown(): Promise<void> {
		if (this.disposed) return
		this.lifecycleEpoch += 1
		await this.deactivate({ notifyOffline: true })
		this.releaseResources()
	}

	public dispose(): void {
		if (this.disposed) return
		this.lifecycleEpoch += 1
		void this.deactivate({ notifyOffline: true })
		this.releaseResources()
	}

	private releaseResources(): void {
		this.disposed = true
		setZooRemoteControlAvailable(false)
		this.consentedTaskIds.clear()
		setZooRemoteControlConsentedTasks(this.consentedTaskIds)
		if (typeof this.provider.off === "function") {
			this.provider.off(RooCodeEventName.ProviderProfileChanged, this.onProviderProfileChanged)
		}
		for (const disposable of this.disposables) {
			disposable.dispose()
		}
		this.disposables.length = 0
	}

	private isLifecycleCurrent(epoch: number): boolean {
		return !this.disposed && this.active && epoch === this.lifecycleEpoch
	}

	/** Test helper */
	public isActive(): boolean {
		return this.active
	}

	/** Test helper */
	public getInstanceId(): string {
		return this.instanceId
	}

	private getApiProvider(): string | undefined {
		try {
			const getSettings = this.provider.contextProxy?.getProviderSettings
			if (typeof getSettings !== "function") return undefined
			const settings: ProviderSettings = getSettings.call(this.provider.contextProxy)
			return settings?.apiProvider
		} catch {
			return undefined
		}
	}

	private evaluateEligible(): boolean {
		return isZooRemoteControlEligible({
			remoteControlEnabled: this.isSessionActive(),
			apiProvider: this.getApiProvider(),
			sessionToken: getCachedZooCodeToken() || undefined,
		})
	}

	private async syncActiveState(): Promise<void> {
		let release!: () => void
		const gate = new Promise<void>((resolve) => (release = resolve))
		const previous = this.syncChain
		this.syncChain = gate
		await previous
		try {
			await this.applyEligibility()
		} finally {
			release()
		}
	}

	private async applyEligibility(): Promise<void> {
		if (this.disposed) return

		try {
			const eligible = this.evaluateEligible()
			if (eligible && !this.active) {
				await this.activate()
			} else if (!eligible && this.active) {
				await this.deactivate({ notifyOffline: true })
			} else if (eligible && this.active) {
				await this.publishPresence(true)
			}
		} catch (error) {
			this.log(`[ZooRemoteControl] sync failed: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	private async activate(): Promise<void> {
		if (this.active || this.activating || this.disposed) return

		this.activating = true
		try {
			if (this.disposed) return

			this.active = true
			// Allow requests now, but report the connection only once one succeeds.
			this.serverAvailable = false
			this.unavailableUntil = 0
			this.bindApiListeners(true)
			this.presenceTimer = setInterval(() => void this.publishPresence(true), PRESENCE_INTERVAL_MS)
			this.commandTimer = setInterval(() => void this.pollCommands(), COMMAND_POLL_INTERVAL_MS)
			this.flushTimer = setInterval(() => void this.flushEvents(), EVENT_FLUSH_INTERVAL_MS)

			this.log("[ZooRemoteControl] enabled")
			await this.publishPresence(true)
			await this.publishSnapshot()
		} finally {
			this.activating = false
		}
	}

	private async deactivate({ notifyOffline }: { notifyOffline: boolean }): Promise<void> {
		if (!this.active) {
			this.clearTimers()
			this.bindApiListeners(false)
			return
		}

		this.lifecycleEpoch += 1
		this.active = false
		this.clearTimers()
		this.bindApiListeners(false)
		this.pendingEvents = []
		this.pendingPartials.clear()
		this.handledCommands.clear()
		this.parentsAwaitingSnapshot.clear()
		this.publishAvailabilityToWebview()

		if (notifyOffline) {
			// Always try offline presence while a session token remains (even if provider changed).
			await this.publishPresence(false, { force: true })
		}

		this.log("[ZooRemoteControl] disabled")
	}

	private clearTimers(): void {
		for (const key of ["presenceTimer", "commandTimer", "flushTimer"] as const) {
			const timer = this[key]
			if (timer) {
				clearInterval(timer)
				this[key] = undefined
			}
		}
	}

	private bindApiListeners(bind: boolean): void {
		const method = bind ? "on" : "off"
		this.api[method](RooCodeEventName.Message, this.onMessage)
		this.api[method](RooCodeEventName.TaskActive, this.onTaskActive)
		this.api[method](RooCodeEventName.TaskAskResponded, this.onTaskAskResponded)
		this.api[method](RooCodeEventName.TaskSpawned, this.onSubtaskStarted)
		this.api[method](RooCodeEventName.TaskDelegated, this.onSubtaskStarted)
		this.api[method](RooCodeEventName.TaskDelegationCompleted, this.onDelegationCompleted)
		this.api[method](RooCodeEventName.TaskInteractive, this.onTaskInteractive)
		this.api[method](RooCodeEventName.TaskIdle, this.onTaskIdle)
		this.api[method](RooCodeEventName.TaskResumable, this.onTaskResumable)
		this.api[method](RooCodeEventName.TaskCompleted, this.onTaskCompleted)
		this.api[method](RooCodeEventName.TaskAborted, this.onTaskAborted)
		this.api[method](RooCodeEventName.TaskModeSwitched, this.onModeSwitched)
	}

	private acceptsTaskContent(taskId: string | undefined): boolean {
		return typeof taskId === "string" && this.consentedTaskIds.has(taskId)
	}

	private async handleMessageEvent(payload: {
		taskId: string
		action?: string
		message: ClineMessage
	}): Promise<void> {
		if (!this.active || !this.acceptsTaskContent(payload.taskId)) return

		const shaped = {
			taskId: payload.taskId,
			action: payload.action,
			message: projectClineMessageForRemote(payload.message),
		}

		const key = remoteMessageKey(shaped.taskId, shaped.message)
		if (shaped.message.partial === true) {
			this.pendingPartials.set(key, shaped)
			// Start the throttle window on the first partial without flushing so rapid
			// updates to the same message coalesce to the latest text.
			const decision = partialFlushDecision(this.lastPartialFlushAt, this.now(), PARTIAL_EVENT_MIN_INTERVAL_MS)
			if (decision === "arm") {
				this.lastPartialFlushAt = this.now()
				return
			}
			if (decision === "wait") return
			this.flushPendingPartials()
			return
		}

		this.pendingPartials.delete(key)
		this.enqueueMessageEvent(shaped)
	}

	private flushPendingPartials(): void {
		if (this.pendingPartials.size === 0) return
		this.lastPartialFlushAt = this.now()
		for (const shaped of this.pendingPartials.values()) {
			this.enqueueMessageEvent(shaped)
		}
		this.pendingPartials.clear()
	}

	private enqueueMessageEvent(shaped: { taskId: string; action?: string; message: ClineMessage }): void {
		this.enqueueEvent({
			type: "message",
			taskId: shaped.taskId,
			action: resolveRemoteMessageAction(shaped.action, shaped.message.partial),
			message: shaped.message,
			timestamp: this.now(),
		})
	}

	private enqueueEvent(event: Omit<ZooRemoteEvent, "seq">): void {
		if (!this.active || !this.acceptsTaskContent(event.taskId)) return

		this.eventSeq = nextZooRemoteEventSeq(this.eventSeq, this.now())
		this.pendingEvents.push({ ...event, seq: this.eventSeq })

		// The reopened parent's first activity shows it is installed with its saved messages.
		if (this.parentsAwaitingSnapshot.has(event.taskId) && this.provider.getCurrentTask()?.taskId === event.taskId) {
			this.parentsAwaitingSnapshot.delete(event.taskId)
			void this.publishCurrentTask()
		}
	}

	private markBackoff(ms: number): void {
		this.serverAvailable = false
		this.unavailableUntil = this.now() + ms
		this.publishAvailabilityToWebview()
	}

	private setServerAvailable(available: boolean): void {
		this.serverAvailable = available
		if (available) {
			this.unavailableUntil = 0
		}
		this.publishAvailabilityToWebview()
	}

	private publishAvailabilityToWebview(): void {
		const available = this.active && this.serverAvailable
		if (this.lastPostedAvailability === available) return
		this.lastPostedAvailability = available
		setZooRemoteControlAvailable(available)
		void this.provider.postStateToWebview()
	}

	private canCallServer(): boolean {
		return this.serverAvailable || this.now() >= this.unavailableUntil
	}

	private async publishPresence(online: boolean, options?: { force?: boolean }): Promise<void> {
		if (!options?.force && !this.canCallServer() && online) return
		if (!getCachedZooCodeToken()) return

		const epoch = this.lifecycleEpoch
		const picker = online ? await this.readPickerState() : {}
		// The session can end while the picker is read; an online post must not outlive it.
		if (online && !this.isLifecycleCurrent(epoch)) return
		// Nickname only — never send an absolute disk path (home dir / username fingerprint).
		const workspacePath = workspaceNicknameFromFsPath(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath)
		const currentTaskId = this.provider.getCurrentTask()?.taskId
		const taskId = this.acceptsTaskContent(currentTaskId) ? currentTaskId : undefined
		const result = await this.client.postPresence({
			instanceId: this.instanceId,
			apiProvider: this.getApiProvider() ?? providerIdentifiers.zooGateway,
			workspacePath,
			taskId,
			online,
			editorName: vscode.env.appName,
			extensionVersion: Package.version,
			...picker,
		})

		// Online publishes must still belong to the active lifecycle. Offline notify is allowed
		// after deactivate (active=false) as long as a newer activation has not started.
		if (online) {
			if (!this.isLifecycleCurrent(epoch)) return
		} else if (this.active && epoch !== this.lifecycleEpoch) return

		const kind = classifyRemoteControlHttpResult(result)
		if (kind === "auth_blocked") {
			this.markBackoff(NOT_ELIGIBLE_BACKOFF_MS)
			if (this.active) {
				await this.deactivate({ notifyOffline: false })
			}
			return
		}
		if (kind === "unavailable") {
			this.markBackoff(UNAVAILABLE_BACKOFF_MS)
			return
		}
		if (kind === "success") {
			this.setServerAvailable(true)
		}
	}

	/** What the chat box's mode and model pickers show, so the dashboard can offer the same choices. */
	private async readPickerState(): Promise<{
		mode?: string
		modes?: { slug: string; name: string; description?: string }[]
		modelId?: string
	}> {
		try {
			const state = await this.provider.getState()
			return {
				mode: state.mode,
				modes: getAllModes(state.customModes).map((mode) => ({
					slug: mode.slug,
					name: mode.name,
					...(mode.description ? { description: mode.description } : {}),
				})),
				modelId: state.apiConfiguration?.zooGatewayModelId,
			}
		} catch {
			return {}
		}
	}

	/** Same change the chat box's model picker makes on the current profile. */
	private async switchModel(modelId: string): Promise<void> {
		const state = await this.provider.getState()
		const profileName = state.currentApiConfigName
		if (!profileName) throw new Error("No provider profile is selected")
		const updated = await this.provider.updateProfileModel(profileName, providerIdentifiers.zooGateway, {
			zooGatewayModelId: modelId,
			reasoningEffort: null,
			modelMaxTokens: null,
			modelMaxThinkingTokens: null,
		})
		if (!updated) throw new Error("The model could not be changed on the current profile")
		await this.publishPresence(true)
	}

	private async publishSnapshot(): Promise<void> {
		// A provider switch can be queued behind activation; upload nothing once the user is no longer eligible.
		if (!this.active || !this.canCallServer() || !this.evaluateEligible()) return

		const task = this.provider.getCurrentTask()
		if (!task?.taskId || !this.acceptsTaskContent(task.taskId) || !Array.isArray(task.clineMessages)) return

		let mode: string | undefined
		try {
			mode = task.taskMode
		} catch {
			mode = undefined
		}

		const epoch = this.lifecycleEpoch
		const result = await this.client.postSnapshot({
			instanceId: this.instanceId,
			taskId: task.taskId,
			messages: projectClineMessagesForSnapshot(task.clineMessages),
			mode,
		})
		if (!this.isLifecycleCurrent(epoch)) return

		const kind = classifyRemoteControlHttpResult(result)
		if (kind === "auth_blocked") {
			this.markBackoff(NOT_ELIGIBLE_BACKOFF_MS)
			return
		}
		if (kind === "unavailable") {
			this.markBackoff(UNAVAILABLE_BACKOFF_MS)
			return
		}
		if (kind === "success") {
			this.setServerAvailable(true)
		}
	}

	private async flushEvents(): Promise<void> {
		if (!this.active || !this.canCallServer() || this.flushInFlight) return

		this.flushInFlight = true
		try {
			await this.flushEventsOnce()
		} finally {
			this.flushInFlight = false
		}
	}

	private async flushEventsOnce(): Promise<void> {
		const epoch = this.lifecycleEpoch
		this.flushPendingPartials()
		if (this.pendingEvents.length === 0) return

		const chunks = chunkRemoteEvents(this.pendingEvents.splice(0, this.pendingEvents.length), EVENT_BATCH_MAX_CHARS)
		for (let index = 0; index < chunks.length; index += 1) {
			const batch = chunks[index]
			if (!this.evaluateEligible()) return
			const result = await this.client.postEvents(this.instanceId, batch)
			if (!this.isLifecycleCurrent(epoch)) return

			const kind = classifyRemoteControlHttpResult(result)
			if (kind === "success") {
				this.setServerAvailable(true)
				continue
			}
			if (kind === "unavailable") {
				this.markBackoff(UNAVAILABLE_BACKOFF_MS)
				// Drop events while the public endpoint is not available yet.
				return
			}
			if (kind === "failed" && !isRemoteRetryableStatus(result.status)) {
				// The server will reject this batch every time. Retrying it would block every later event.
				this.log(`[ZooRemoteControl] dropped ${batch.length} events rejected with ${result.status}`)
				continue
			}
			if (kind === "auth_blocked") {
				this.markBackoff(NOT_ELIGIBLE_BACKOFF_MS)
			}
			// Keep the unsent batches ahead of anything enqueued during the await; cap from the
			// tail so the newest events survive under pressure.
			this.pendingEvents = requeueRemoteEventsKeepingNewest(chunks.slice(index).flat(), this.pendingEvents)
			return
		}
	}

	private async pollCommands(): Promise<void> {
		if (!this.active || this.disposed || this.commandPollInFlight || !this.canCallServer()) return

		if (!this.evaluateEligible()) {
			await this.deactivate({ notifyOffline: true })
			return
		}

		this.commandPollInFlight = true
		const epoch = this.lifecycleEpoch
		try {
			const result = await this.client.getCommands(this.instanceId)
			if (!this.isLifecycleCurrent(epoch)) return

			const kind = classifyRemoteControlHttpResult(result)
			if (kind === "auth_blocked") {
				this.markBackoff(NOT_ELIGIBLE_BACKOFF_MS)
				await this.deactivate({ notifyOffline: false })
				return
			}
			if (kind === "unavailable") {
				this.markBackoff(UNAVAILABLE_BACKOFF_MS)
				return
			}
			if (kind !== "success" || !result.body) return

			this.setServerAvailable(true)

			for (const commandId of result.body.invalidCommandIds ?? []) {
				if (!this.isLifecycleCurrent(epoch)) return
				await this.client.ackCommand({ commandId, status: "failed", errorCode: "invalid_command" })
			}

			for (const command of result.body.commands) {
				if (!this.isLifecycleCurrent(epoch)) return
				await this.executeCommand(command, epoch)
			}
		} finally {
			this.commandPollInFlight = false
		}
	}

	private async executeCommand(command: ZooRemoteCommand, epoch: number): Promise<void> {
		await executeRemoteCommand({
			command,
			epoch,
			client: this.client,
			handledCommands: this.handledCommands,
			host: {
				isLifecycleCurrent: (value) => this.isLifecycleCurrent(value),
				isEligible: () => this.evaluateEligible(),
				isTaskConsented: (taskId) => this.consentedTaskIds.has(taskId),
				handleModeSwitch: (mode) => this.provider.handleModeSwitch(mode),
				switchModel: (modelId) => this.switchModel(modelId),
				getCurrentTask: () => {
					const task = this.provider.getCurrentTask()
					if (!task) return undefined
					return {
						taskId: task.taskId,
						hasPendingAsk: () => task.hasPendingAsk(),
						pendingAskTs: () =>
							task.hasPendingAsk() && typeof task.lastMessageTs === "number"
								? task.lastMessageTs
								: undefined,
						hasRunningCommand: () => task.terminalProcesses.size > 0,
						approveAsk: (payload) => task.approveAsk(payload),
						denyAsk: (payload) => task.denyAsk(payload),
						handleTerminalOperation: (operation) => task.handleTerminalOperation(operation),
						submitMessage: async (text, images) => {
							if (task.hasPendingAsk()) {
								await task.submitUserMessage(text, images)
								return
							}
							// Nothing is waiting for an answer, so the text would be lost. Queue it
							// the way the chat box does while the agent is busy.
							task.messageQueueService.addMessage(text, images)
						},
					}
				},
				cancelCurrentTask: () => this.api.cancelCurrentTask(),
				resumeTask: (taskId) => this.api.resumeTask(taskId),
				startNewTask: async (payload) => {
					const taskId = await this.api.startNewTask(payload)
					// The session may have ended while the task started; a late start must not share it again.
					if (!this.isLifecycleCurrent(epoch) || !this.evaluateEligible()) return
					// The user started this task from the dashboard, so it belongs to the session.
					this.consentTask(taskId)
					await this.publishCurrentTask()
				},
				endRemoteSession: () => this.setSessionActive(false),
			},
		})
	}
}
