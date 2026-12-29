import * as vscode from "vscode"

import {
	chunkRemoteEvents,
	currentStatusEventType,
	executeRemoteCommand,
	refuseInvalidCommands,
	RemoteCommandQueue,
	type ZooRemoteHandledCommands,
	isOutdatedCompletion,
	wasDeletedFrom,
	generateZooRemoteInstanceId,
	isZooRemoteControlEligible,
	nextZooRemoteEventSeq,
	partialFlushDecision,
	projectClineMessageForRemote,
	projectClineMessagesForSnapshot,
	readTaskMode,
	remoteMessageKey,
	remotePollsToSkip,
	requeueRemoteEventsKeepingNewest,
	resolveRemoteMessageAction,
	setZooRemoteControlAvailable,
	setZooRemoteControlConsentedTasks,
	withoutEventsInSnapshot,
	workspaceNicknameFromFsPath,
	ZooRemoteControlClient,
	ZooRemoteServerWait,
	type ZooRemoteCommandDelivery,
	type ZooRemoteEvent,
} from "@roo-code/core"
import { providerIdentifiers, RooCodeEventName, type ClineMessage, type RooCodeAPI } from "@roo-code/types"

import type { Task } from "../../core/task/Task"
import type { ClineProvider } from "../../core/webview/ClineProvider"
import type { API } from "../../extension/api"
import { remoteSegments } from "../../shared/mentionSegments"
import { getAllModes } from "../../shared/modes"
import { Package } from "../../shared/package"
import { getCachedZooCodeToken, getZooCodeBaseUrl, onZooCodeTokenChanged } from "../zoo-code-auth"
import { toRemoteHostTask } from "./remoteHostTask"

const { zooGateway } = providerIdentifiers
const PRESENCE_INTERVAL_MS = 15_000
const COMMAND_POLL_INTERVAL_MS = 2_000
const EVENT_FLUSH_INTERVAL_MS = 100
const PARTIAL_EVENT_MIN_INTERVAL_MS = 75
const EVENT_BATCH_MAX_CHARS = 1_500_000
/** Events kept while uploads wait; when older ones are dropped, a new snapshot replaces them. */
const MAX_PENDING_EVENTS = 1_000
/** The server refuses a whole presence update when one field is over its limit. */
const PRESENCE_LIMITS = { modes: 100, slug: 64, name: 120, description: 500 }

export type ZooRemoteControlBridgeDeps = {
	api: Pick<RooCodeAPI, "on" | "off"> & Pick<API, "cancelCurrentTask" | "resumeTask">
	provider: ClineProvider
	context: vscode.ExtensionContext
	log?: (message: string) => void
	client?: ZooRemoteControlClient
	now?: () => number
}

type TaskMessagePayload = { taskId: string; action?: string; message: ClineMessage }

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
	private readonly serverWait: ZooRemoteServerWait
	private lastPostedAvailability: boolean | undefined
	private eventSeq = 0
	/**
	 * Tasks the user opted in, plus subtasks they spawn and tasks started from the dashboard.
	 * Held in memory so each window keeps its own session and a reload ends it.
	 */
	private readonly consentedTaskIds = new Set<string>()
	/** The session token the user opted in under. Consent never carries over to another account. */
	private consentToken: string | undefined
	/** The token the active session was started with; offline presence goes only to that account. */
	private activeToken: string | undefined
	private offlineNotice?: Promise<void>
	/**
	 * The message list the dashboard's copy was built from. A rewind, an edit, a reopened task and a
	 * switch to another task all install a new list, which makes a snapshot due. Undefined when one is
	 * due for the same list, because an upload failed or events were dropped.
	 */
	private mirroredMessages: ClineMessage[] | undefined
	/** The copy of the task that list belonged to; reopening a task makes a new copy. */
	private mirroredInstanceId: string | undefined
	/** The task the last online presence named. */
	private announcedTaskId: string | undefined
	private pendingEvents: ZooRemoteEvent[] = []
	/** Asks answered in this window, shared or not. The IDE does not store the mark on every kind of ask, so snapshots add it. */
	private readonly answeredAsks = new Set<string>()
	private lastPartialFlushAt = 0
	private pendingPartials = new Map<string, { taskId: string; action?: string; message: ClineMessage }>()
	/** Bumped whenever sharing starts, ends or moves, so a late result of the earlier session changes nothing. */
	private lifecycleEpoch = 0
	/** Serializes eligibility sync so activate and deactivate cannot overlap. */
	private syncChain: Promise<void> = Promise.resolve()
	/** The lifecycle whose poll is in flight. A new session does not wait for the poll of the ended one. */
	private commandPollEpoch: number | undefined
	private commandPollsToSkip = 0
	/** Polling goes on while commands wait and run, so a later Stop or Abort still gets through. */
	private readonly commandQueue = new RemoteCommandQueue((message) => this.log(message))
	/** Commands already carried out, kept for the window's lifetime: the server can deliver one again in a later session. */
	private readonly handledCommands: ZooRemoteHandledCommands = new Map()
	/** One upload at a time: a snapshot replaces the task's stored messages, so events must not overtake it. */
	private flushInFlight = false
	/** Counts session toggles, so a start the user has since undone is not reported as failed. */
	private sessionToggles = 0

	private presenceTimer: ReturnType<typeof setInterval> | undefined
	private commandTimer: ReturnType<typeof setInterval> | undefined
	private flushTimer: ReturnType<typeof setInterval> | undefined
	private readonly disposables: vscode.Disposable[] = []

	private readonly onMessage = (payload: TaskMessagePayload) => this.handleMessageEvent(payload)

	private taskEventHandler(type: ZooRemoteEvent["type"]) {
		return (taskId: string) => {
			if (isOutdatedCompletion({ type, taskId }, this.provider.getCurrentTask())) return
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
	}

	/** Fires once the new mode is stored, unlike TaskModeSwitched, so presence reads the new one. */
	private readonly onModeChanged = () => {
		if (this.active) void this.publishPresence(true)
	}

	/**
	 * The dashboard learns an ask was answered here, whichever side answered it. A copy of the task in an
	 * editor tab has the same ID, and an answer given there leaves this one waiting.
	 */
	private readonly onTaskAskResponded = (taskId: string) => {
		const task = this.provider.getCurrentTask()
		if (task?.taskId !== taskId || task.hasPendingAsk()) return
		const ask = task.clineMessages.filter(({ type, ts }) => type === "ask" && ts === task.lastMessageTs).at(-1)
		if (!ask) return
		this.answeredAsks.add(remoteMessageKey(taskId, ask))
		const message = { ...projectClineMessageForRemote(ask), isAnswered: true }
		this.enqueueMessageEvent({ taskId, action: "updated", message })
		// A result counts as idle at once when it is shared, but the task reports active only after it reported idle.
		if (ask.ask === "completion_result") this.onTaskActive(taskId)
	}

	private readonly onSubtaskStarted = (parentTaskId: string, childTaskId: string) => {
		if (!this.consentedTaskIds.has(parentTaskId)) return
		this.consentTask(childTaskId)
		void this.flushEvents()
	}

	// applyEligibility republishes presence when the session stays eligible, and ends it otherwise.
	private readonly onProviderProfileChanged = () => void this.syncActiveState()

	constructor(deps: ZooRemoteControlBridgeDeps) {
		this.api = deps.api
		this.provider = deps.provider
		this.context = deps.context
		this.log = deps.log ?? (() => {})
		this.now = deps.now ?? (() => Date.now())
		this.serverWait = new ZooRemoteServerWait(this.now, this.log)
		// sessionId is per window. A shared globalState id lets a second window ack the first window's commands.
		// The suffix is new after an extension host restart, which keeps the sessionId but forgets which commands already ran.
		this.instanceId = `${generateZooRemoteInstanceId(this.now(), vscode.env.sessionId)}-${Math.random().toString(36).slice(2, 10)}`
		// Only a build run from source may talk to a local website over plain HTTP.
		this.client =
			deps.client ??
			new ZooRemoteControlClient({
				getBaseUrl: getZooCodeBaseUrl,
				getSessionToken: getCachedZooCodeToken,
				log: this.log,
				allowLoopbackHttp: this.context.extensionMode === vscode.ExtensionMode.Development,
			})

		// Also while nothing is shared or a session is only starting, or an answer or a subtask then would be missed.
		this.api.on(RooCodeEventName.TaskAskResponded, this.onTaskAskResponded)
		this.provider.on(RooCodeEventName.TaskDelegated, this.onSubtaskStarted)
		this.provider.on(RooCodeEventName.ProviderProfileChanged, this.onProviderProfileChanged)
		this.provider.on(RooCodeEventName.ModeChanged, this.onModeChanged)

		// The auth cache is updated before this runs; a raw secrets listener would read the old token.
		this.disposables.push(onZooCodeTokenChanged(() => void this.syncActiveState()))

		void this.syncActiveState()
	}

	/** Remote control follows the sidebar's tasks; an editor tab has its own provider and task. */
	public followsProvider(provider: ClineProvider): boolean {
		return provider === this.provider
	}

	/** Whether the user has an active remote session in this window. */
	public isSessionActive(): boolean {
		return this.consentedTaskIds.size > 0
	}

	/**
	 * Start or end remote session (does not cancel the task). The session covers the current task only.
	 * Rejects when the server refuses the start, so the caller does not report a session that is not running.
	 */
	public async setSessionActive(active: boolean, taskId?: string): Promise<void> {
		const toggle = ++this.sessionToggles
		try {
			if (active) {
				// Another panel can ask while this one shows a different task; share only the task that asked.
				if (!taskId || this.provider.getCurrentTask()?.taskId !== taskId) {
					throw new Error("remote session requires the task that asked for it to be current")
				}
				this.endLifecycle()
				this.consentedTaskIds.clear()
				this.consentTask(taskId)
				this.consentToken = getCachedZooCodeToken() || undefined
				this.dropContentOfUnconsentedTasks()
				this.mirroredMessages = undefined
			} else {
				this.clearConsent()
			}
			// The requests can be slow. The chat shows at once that nothing is shared any more, or offers to end the start.
			void this.refreshChat()
			await this.syncActiveState()
			if (active && !this.active && toggle === this.sessionToggles) {
				this.clearConsent()
				throw new Error("the remote session could not start for this account and provider")
			}
		} finally {
			await this.refreshChat()
		}
	}

	/** Shows the current state in the chat. A failed refresh must not change the result of the action before it. */
	private async refreshChat(): Promise<boolean> {
		try {
			await this.provider.postStateToWebview()
			return true
		} catch (error) {
			this.log(`[ZooRemoteControl] chat refresh failed: ${error}`)
			return false
		}
	}

	private consentTask(taskId: string): void {
		this.consentedTaskIds.add(taskId)
		setZooRemoteControlConsentedTasks(this.consentedTaskIds)
	}

	/** Nothing the ended session left unfinished may act on, refuse or hold up one the user starts meanwhile. */
	private endLifecycle(): void {
		this.lifecycleEpoch += 1
		this.commandQueue.reset()
	}

	private clearConsent(): void {
		this.endLifecycle()
		this.consentedTaskIds.clear()
		this.consentToken = undefined
		// Sharing the same task again, maybe under another account, must not send what was queued before.
		this.dropContentOfUnconsentedTasks()
		setZooRemoteControlConsentedTasks(this.consentedTaskIds)
	}

	/** Queued content of a task the user no longer shares must not be uploaded. */
	private dropContentOfUnconsentedTasks(): void {
		this.pendingEvents = this.pendingEvents.filter((event) => this.acceptsTaskContent(event.taskId))
		for (const [key, partial] of this.pendingPartials) {
			if (!this.acceptsTaskContent(partial.taskId)) this.pendingPartials.delete(key)
		}
	}

	/**
	 * Consent belongs to the account and provider it was given under. Signing out, signing in
	 * as someone else or leaving Zoo Gateway ends it; the user opts in again to share.
	 */
	private dropStaleConsent(): void {
		if (this.consentedTaskIds.size === 0) return
		const token = getCachedZooCodeToken() || undefined
		if (token === this.consentToken && this.getApiProvider() === providerIdentifiers.zooGateway) return
		this.log("[ZooRemoteControl] session ended: the account or provider changed")
		this.clearConsent()
		void this.refreshChat()
	}

	/** The server refused this account (401/403): end the session and drop what was queued for it. */
	private async endSessionForAuth(status: number | undefined): Promise<void> {
		this.log(`[ZooRemoteControl] session ended: the server refused the session (${status})`)
		this.clearConsent()
		await this.deactivate({ notifyOffline: false })
		await this.refreshChat()
	}

	/** Awaitable teardown so offline presence can finish before extension deactivate returns. */
	public async shutdown(): Promise<void> {
		if (this.disposed) return
		// Without consent, a profile change during the wait below cannot start the session again.
		this.clearConsent()
		await this.deactivate({ notifyOffline: true })
		this.releaseResources()
	}

	public dispose(): void {
		if (this.disposed) return
		void this.deactivate({ notifyOffline: true })
		this.releaseResources()
	}

	private releaseResources(): void {
		this.disposed = true
		setZooRemoteControlAvailable(false)
		this.clearConsent()
		this.api.off(RooCodeEventName.TaskAskResponded, this.onTaskAskResponded)
		this.provider.off(RooCodeEventName.TaskDelegated, this.onSubtaskStarted)
		this.provider.off(RooCodeEventName.ProviderProfileChanged, this.onProviderProfileChanged)
		this.provider.off(RooCodeEventName.ModeChanged, this.onModeChanged)
		this.disposables.forEach((disposable) => disposable.dispose())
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
			return this.provider.contextProxy.getProviderSettings().apiProvider
		} catch {
			return undefined
		}
	}

	private evaluateEligible(): boolean {
		const sessionToken = getCachedZooCodeToken() || undefined
		// Another account can sign in while an earlier sync is still running; nothing may go out under it.
		if (sessionToken !== this.consentToken) return false
		return isZooRemoteControlEligible({
			remoteControlEnabled: this.isSessionActive(),
			apiProvider: this.getApiProvider(),
			sessionToken,
		})
	}

	private async syncActiveState(): Promise<void> {
		// Before waiting: the user can switch back meanwhile, and that must not revive the ended session.
		this.dropStaleConsent()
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
		// The account or provider can also have changed while this sync waited its turn.
		this.dropStaleConsent()

		try {
			// A session shared under another account since then starts over, on its own token.
			if (this.active && (!this.evaluateEligible() || this.activeToken !== this.consentToken)) {
				await this.deactivate({ notifyOffline: true })
			}
			if (!this.evaluateEligible()) return
			if (!this.active) this.activate()
			await this.publishPresence(true)
			void this.flushEvents()
		} catch (error) {
			this.log(`[ZooRemoteControl] sync failed: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	private activate(): void {
		this.active = true
		this.activeToken = getCachedZooCodeToken() || undefined
		this.serverWait.reset()
		this.commandPollsToSkip = 0
		this.bindTaskListeners(true)
		this.presenceTimer = setInterval(() => void this.publishPresence(true), PRESENCE_INTERVAL_MS)
		this.commandTimer = setInterval(() => void this.pollCommands(), COMMAND_POLL_INTERVAL_MS)
		this.flushTimer = setInterval(() => void this.flushEvents(), EVENT_FLUSH_INTERVAL_MS)

		this.log("[ZooRemoteControl] enabled")
	}

	private async deactivate({ notifyOffline }: { notifyOffline: boolean }): Promise<void> {
		// A shutdown still waits for the notice of a session that just ended.
		if (!this.active) return this.offlineNotice

		this.endLifecycle()
		this.active = false
		this.clearTimers()
		this.bindTaskListeners(false)
		// What a session started meanwhile has already queued is its own, and goes out once it is active.
		this.dropContentOfUnconsentedTasks()
		this.mirroredMessages = undefined
		this.announcedTaskId = undefined
		this.publishAvailabilityToWebview()

		// Always try offline presence while a session token remains (even if provider changed).
		if (notifyOffline) await (this.offlineNotice = this.publishPresence(false, { force: true }))

		this.log("[ZooRemoteControl] disabled")
	}

	private clearTimers(): void {
		clearInterval(this.presenceTimer)
		clearInterval(this.commandTimer)
		clearInterval(this.flushTimer)
	}

	/** From the sidebar, not from the API, which also reports a copy of the same task open in an editor tab. */
	private bindTaskListeners(bind: boolean): void {
		const method = bind ? "on" : "off"
		this.provider[method](RooCodeEventName.Message, this.onMessage)
		this.provider[method](RooCodeEventName.TaskActive, this.onTaskActive)
		this.provider[method](RooCodeEventName.TaskInteractive, this.onTaskInteractive)
		this.provider[method](RooCodeEventName.TaskIdle, this.onTaskIdle)
		this.provider[method](RooCodeEventName.TaskResumable, this.onTaskResumable)
		this.provider[method](RooCodeEventName.TaskCompleted, this.onTaskCompleted)
		this.provider[method](RooCodeEventName.TaskAborted, this.onTaskAborted)
		this.provider[method](RooCodeEventName.TaskModeSwitched, this.onModeSwitched)
	}

	private acceptsTaskContent(taskId: string | undefined): boolean {
		return typeof taskId === "string" && this.consentedTaskIds.has(taskId)
	}

	private handleMessageEvent(payload: TaskMessagePayload): void {
		if (!this.active || !this.acceptsTaskContent(payload.taskId)) return
		if (wasDeletedFrom(this.provider.getCurrentTask(), payload)) return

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
		if (this.pendingEvents.length > MAX_PENDING_EVENTS) {
			this.pendingEvents = requeueRemoteEventsKeepingNewest([], this.pendingEvents, MAX_PENDING_EVENTS)
			this.mirroredMessages = undefined
		}
	}

	private async applyHttpResult(result: {
		ok: boolean
		status?: number
	}): Promise<"success" | "retry" | "drop" | "stop"> {
		const outcome = this.serverWait.record(result)
		this.publishAvailabilityToWebview()
		if (outcome === "refused" && this.active) await this.endSessionForAuth(result.status)
		return outcome === "paused" || outcome === "refused" ? "stop" : outcome
	}

	private publishAvailabilityToWebview(): void {
		const available = this.active && this.serverWait.available
		if (this.lastPostedAvailability === available) return
		this.lastPostedAvailability = available
		setZooRemoteControlAvailable(available)
		// If this fails, the next server result tries again, so the chat does not keep showing the old state.
		void this.refreshChat().then((shown) => {
			if (!shown) this.lastPostedAvailability = undefined
		})
	}

	private canCallServer(): boolean {
		return this.serverWait.canCall()
	}

	private async publishPresence(online: boolean, options?: { force?: boolean }): Promise<void> {
		if (!options?.force && !this.canCallServer() && online) return
		const token = getCachedZooCodeToken()
		if (!token) return
		if (online) this.announcedTaskId = this.provider.getCurrentTask()?.taskId
		// Offline presence belongs to the account the session ran under, not one signed in since.
		if (!online && token !== this.activeToken) return

		const epoch = this.lifecycleEpoch
		const picker = online ? await this.readPickerState() : {}
		// The session can end, the user sign out or leave Zoo Gateway, or a request fail, while the picker is read.
		if (online && (!this.isLifecycleCurrent(epoch) || !this.evaluateEligible() || !this.canCallServer())) return
		// Nickname only — never send an absolute disk path (home dir / username fingerprint).
		const workspacePath = workspaceNicknameFromFsPath(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath)
		const currentTaskId = this.provider.getCurrentTask()?.taskId
		const taskId = this.acceptsTaskContent(currentTaskId) ? currentTaskId : undefined
		const body = {
			instanceId: this.instanceId,
			apiProvider: this.getApiProvider() ?? providerIdentifiers.zooGateway,
			workspacePath,
			taskId,
			online,
			editorName: vscode.env.appName,
			extensionVersion: Package.version,
			...picker,
		}
		const result = await this.serverWait.track(() => this.client.postPresence(body))

		// Online publishes must still belong to the active lifecycle. Offline notify is allowed
		// after deactivate (active=false) as long as a newer activation has not started.
		if (online) {
			if (!this.isLifecycleCurrent(epoch)) return
		} else if (this.active && epoch !== this.lifecycleEpoch) return
		if (!online) return

		await this.applyHttpResult(result)
	}

	/** What the chat box's mode and model pickers show, so the dashboard can offer the same choices. */
	private async readPickerState(): Promise<{
		mode?: string
		modes?: { slug: string; name: string; description?: string }[]
		modelId?: string
	}> {
		try {
			const state = await this.provider.getState()
			// A shared task can run on another profile and mode than the selected ones, and the chat box shows the task's.
			const task = this.provider.getCurrentTask()
			const shared = this.acceptsTaskContent(task?.taskId) ? task : undefined
			const configuration = shared?.apiConfiguration ?? state.apiConfiguration
			const mode = readTaskMode(shared) ?? state.mode
			const fits = (slug: string | undefined) => slug !== undefined && slug.length <= PRESENCE_LIMITS.slug
			return {
				mode: fits(mode) ? mode : undefined,
				modes: getAllModes(state.customModes)
					.filter((mode) => fits(mode.slug))
					.slice(0, PRESENCE_LIMITS.modes)
					.map((mode) => ({
						slug: mode.slug,
						name: mode.name.slice(0, PRESENCE_LIMITS.name),
						...(mode.description
							? { description: mode.description.slice(0, PRESENCE_LIMITS.description) }
							: {}),
					})),
				modelId: configuration?.zooGatewayModelId,
			}
		} catch {
			return {}
		}
	}

	/**
	 * Same change the chat box's model picker makes, on the profile the open task runs on. The user can pick another
	 * profile in the IDE while this change waits, and the later choice wins.
	 */
	private async switchModel(modelId: string, openTaskId: string | undefined, beforeApply: () => void): Promise<void> {
		// Without a task, or before the task has its own profile, the selected one applies.
		const readProfileName = () =>
			this.provider.getCurrentTask()?.taskApiConfigName ??
			this.provider.contextProxy.getValue("currentApiConfigName") ??
			"default"
		const profileName = readProfileName()
		const assertSameProfile = () => {
			if (readProfileName() !== profileName) throw new Error("Another profile is in use now")
			beforeApply()
		}
		const guard = { expectedCurrentTaskId: openTaskId ?? null, beforeApply: assertSameProfile }
		const reset = { reasoningEffort: null, modelMaxTokens: null, modelMaxThinkingTokens: null }
		const patch = { zooGatewayModelId: modelId, ...reset }
		const updated = await this.provider.updateProfileModel(profileName, zooGateway, patch, guard)
		if (!updated) throw new Error("The model could not be changed on the current profile")
		await this.publishPresence(true)
	}

	/** The current shared task, when the dashboard's copy of its messages is out of date. */
	private taskNeedingSnapshot() {
		const task = this.provider.getCurrentTask()
		if (!this.acceptsTaskContent(task?.taskId) || !Array.isArray(task?.clineMessages)) return undefined
		// A reopened copy has no messages until its saved ones load; on a copy already sent, the user deleted them.
		const loaded = task.clineMessages.length > 0 || task.instanceId === this.mirroredInstanceId
		return loaded && task.clineMessages !== this.mirroredMessages ? task : undefined
	}

	/** Sends the current shared task's messages when the dashboard's copy is out of date. False when uploads must wait. */
	private async publishSnapshot(): Promise<boolean> {
		const task = this.taskNeedingSnapshot()
		if (!task) return true
		const messages = task.clineMessages
		if (task.taskId !== this.announcedTaskId) void this.publishPresence(true)

		const epoch = this.lifecycleEpoch
		const { taskId } = task
		this.flushPendingPartials()
		const lastCoveredSeq = this.eventSeq
		const isAnswered = (message: ClineMessage) => this.answeredAsks.has(remoteMessageKey(taskId, message))
		const snapshot = projectClineMessagesForSnapshot(
			messages.map((message) => (isAnswered(message) ? { ...message, isAnswered: true } : message)),
		)
		this.mirroredMessages = messages
		this.mirroredInstanceId = task.instanceId
		const body = { instanceId: this.instanceId, taskId, messages: snapshot, mode: readTaskMode(task) }
		const result = await this.serverWait.track(() => this.client.postSnapshot(body))
		if (!this.isLifecycleCurrent(epoch)) return false

		const outcome = await this.applyHttpResult(result)
		if (outcome === "retry" || outcome === "stop") {
			this.mirroredMessages = undefined
			return false
		}
		if (outcome === "drop") {
			this.log(`[ZooRemoteControl] snapshot rejected with ${result.status}`)
		} else {
			this.pendingEvents = withoutEventsInSnapshot(this.pendingEvents, taskId, lastCoveredSeq, snapshot)
		}
		// A snapshot has no status, and the last one sent can be from before a time the task was not shared.
		// One that is still queued is newer than this task object, which can have been stopped meanwhile.
		if (!this.pendingEvents.some((event) => event.taskId === taskId && event.type.startsWith("task_"))) {
			this.enqueueEvent({ type: currentStatusEventType(task, isAnswered), taskId, timestamp: this.now() })
		}
		// Sharing can have moved to another task meanwhile, whose snapshot must also go before its events.
		return !this.taskNeedingSnapshot()
	}

	private async flushEvents(): Promise<void> {
		if (!this.active) return
		const eligible = this.evaluateEligible()
		// Saving the profile in use with another provider ends the session too, and no event reports it.
		if (!eligible && this.isSessionActive()) void this.syncActiveState()
		if (!eligible || this.flushInFlight || !this.canCallServer()) return

		this.flushInFlight = true
		try {
			if (await this.publishSnapshot()) await this.flushEventsOnce()
		} finally {
			this.flushInFlight = false
		}
	}

	private async flushEventsOnce(): Promise<void> {
		const epoch = this.lifecycleEpoch
		this.flushPendingPartials()
		if (this.pendingEvents.length === 0) return

		const chunks = chunkRemoteEvents(this.pendingEvents.splice(0), EVENT_BATCH_MAX_CHARS)
		for (let index = 0; index < chunks.length; index += 1) {
			// Sharing can move to another task while events wait, also during the upload before this one.
			const batch = chunks[index].filter((event) => this.acceptsTaskContent(event.taskId))
			if (batch.length === 0) continue
			if (!this.evaluateEligible()) return
			// The batch stays queued when an overlapping presence starts a wait, or a rewind makes a snapshot due.
			if (this.canCallServer() && !this.taskNeedingSnapshot()) {
				const result = await this.serverWait.track(() => this.client.postEvents(this.instanceId, batch))
				if (!this.isLifecycleCurrent(epoch)) return

				const outcome = await this.applyHttpResult(result)
				if (outcome === "success") continue
				if (outcome === "drop") {
					// The server will reject this batch every time. Retrying it would block every later event.
					this.log(`[ZooRemoteControl] dropped ${batch.length} events rejected with ${result.status}`)
					// The next snapshot brings back the messages this batch held, but not its other events.
					const others = batch.filter(({ message }) => !message)
					if (others.length === batch.length) continue
					this.mirroredMessages = undefined
					chunks.splice(index + 1, 0, others)
					continue
				}
				if (!this.isLifecycleCurrent(epoch)) return
			}
			// Keep the unsent batches ahead of anything enqueued during the await; cap from the
			// tail so the newest events survive under pressure.
			const waiting = chunks.slice(index).flat()
			if (waiting.length + this.pendingEvents.length > MAX_PENDING_EVENTS) this.mirroredMessages = undefined
			this.pendingEvents = requeueRemoteEventsKeepingNewest(waiting, this.pendingEvents, MAX_PENDING_EVENTS)
			return
		}
	}

	private async pollCommands(): Promise<void> {
		if (!this.active || this.disposed || this.commandPollEpoch === this.lifecycleEpoch) return
		// flushEvents ends a session that is no longer eligible.
		if (!this.canCallServer() || !this.evaluateEligible()) return
		if (this.commandPollsToSkip-- > 0) return

		const epoch = this.lifecycleEpoch
		this.commandPollEpoch = epoch
		try {
			const result = await this.serverWait.track(() => this.client.getCommands(this.instanceId))
			if (!this.isLifecycleCurrent(epoch)) return

			const outcome = await this.applyHttpResult(result)
			if (!this.isLifecycleCurrent(epoch) || outcome !== "success" || !result.body) return
			this.commandPollsToSkip = remotePollsToSkip(result.body.nextPollMs, COMMAND_POLL_INTERVAL_MS)

			refuseInvalidCommands(this.client, result.body.invalidCommandIds)

			const arrival = this.commandQueue.arrive(this.provider.getCurrentTask()?.taskId)
			const isCurrent = () => this.isLifecycleCurrent(epoch)
			for (const command of result.body.commands) {
				this.commandQueue.enqueue(command, isCurrent, () => this.executeCommand({ command, epoch, arrival }))
			}
		} finally {
			if (this.commandPollEpoch === epoch) this.commandPollEpoch = undefined
		}
	}

	/** The previous task may already be closed when opening another one fails, so the chat shows what is open now. */
	private refreshChatOnFailure<T>(opening: Promise<T>): Promise<T> {
		return opening.catch((error) => this.refreshChat().then(() => Promise.reject(error)))
	}

	private async resetChat(task: Task): Promise<void> {
		// The user can open another task meanwhile; a reset would clear its draft and buttons.
		const isOpen = () => this.provider.getCurrentTask() === task
		try {
			if (!isOpen()) return
			await this.provider.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
			if (!isOpen()) return
			await this.provider.postMessageToWebview({ type: "invoke", invoke: "newChat" })
		} catch (error) {
			// The task is open by now, so it must still run.
			this.log(`[ZooRemoteControl] chat reset failed: ${error}`)
		}
	}

	private async resumeTask(taskId: string, beforeReplace: () => void): Promise<void> {
		// Another provider would end the session, with the open task already closed.
		await this.refreshChatOnFailure(this.api.resumeTask(taskId, { beforeReplace, onlyProvider: zooGateway }))
	}

	/** Same start as the chat box, so the task keeps the usual mistake and repetition limits. */
	private async startTask(text: string, beforeReplace: () => void, epoch: number): Promise<string> {
		// Reset before the task runs: it can ask something then, and a reset would disable the buttons of that ask.
		const options = { segments: remoteSegments(text), beforeReplace, beforeRun: (t: Task) => this.resetChat(t) }
		const task = await this.refreshChatOnFailure(this.provider.createTask(text, undefined, undefined, options))
		// The user no longer wants it, so it is not shared, and the dashboard learns that it never ran.
		if (task.abort || task.abandoned) throw new Error("The task was closed in the IDE before it ran")
		// The session may have ended while the task started; a late start must not share it again.
		if (!this.isLifecycleCurrent(epoch) || !this.evaluateEligible()) return task.taskId
		// The user started this task from the dashboard, so it belongs to the session.
		this.consentTask(task.taskId)
		void this.flushEvents()
		return task.taskId
	}

	/** Keeps to one provider: another would end the session, and the user may be away from the IDE. */
	private switchMode(mode: string, openTaskId: string | undefined, beforeApply: () => void): Promise<void> {
		const guard = { expectedCurrentTaskId: openTaskId ?? null, beforeApply, onlyProvider: zooGateway }
		return this.provider.handleModeSwitch(mode, undefined, guard)
	}

	private async executeCommand(delivery: ZooRemoteCommandDelivery): Promise<void> {
		await executeRemoteCommand({
			...delivery,
			client: this.client,
			handledCommands: this.handledCommands,
			host: {
				isLifecycleCurrent: (value) => this.isLifecycleCurrent(value),
				isEligible: () => this.evaluateEligible(),
				isTaskConsented: (taskId) => this.consentedTaskIds.has(taskId),
				handleModeSwitch: (mode, openTaskId, beforeApply) => this.switchMode(mode, openTaskId, beforeApply),
				switchModel: (modelId, openTaskId, beforeApply) => this.switchModel(modelId, openTaskId, beforeApply),
				getCurrentTask: () => {
					const task = this.provider.getCurrentTask()
					return task ? toRemoteHostTask(task) : undefined
				},
				cancelCurrentTask: (beforeStop) => this.api.cancelCurrentTask(beforeStop),
				resumeTask: (taskId, beforeReplace) => this.resumeTask(taskId, beforeReplace),
				startNewTask: (text, beforeReplace) => this.startTask(text, beforeReplace, delivery.epoch),
				endRemoteSession: () => this.setSessionActive(false),
			},
		})
	}
}
