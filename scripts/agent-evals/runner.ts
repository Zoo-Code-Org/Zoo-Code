import { HostPerformanceWriteError } from "./performance-handoff.ts"
import { hostPerformanceSchema } from "./performance.ts"
import { randomUUID } from "node:crypto"
import { RooCodeEventName, TaskCommandName, taskEventSchema, type TaskCommand, type TaskEvent } from "@roo-code/types"
import { configurationMatchesToolPolicy, type AgentFixtureWorkspaceFile } from "./contract.ts"
import { getFixture } from "./registry.ts"
import { createTaskStartWaiter, type TaskStartWaiter } from "./task-start.ts"
import {
	TRACE_KIND,
	TRACE_NOTES,
	TRACE_SCHEMA_VERSION,
	createAccountant,
	digestProjection,
	eventTaskId,
	identityUnavailable,
	type Accountant,
	type AgentEventFlow,
	type AgentExecutionCode,
	type AgentStopReason,
	type AgentTeardown,
	type AgentTrace,
	type TraceRunIdentity,
} from "./trace.ts"

export interface AgentHost {
	readonly exited: boolean
	onExit(listener: () => void): void
	signal(signal: NodeJS.Signals): void
}

export interface AgentClient {
	readonly isReady: boolean
	onTaskEvent(listener: (event: unknown) => void): void
	onDisconnect(listener: () => void): void
	sendCommand(command: TaskCommand): void
	disconnect(): void
}

// The adapter owns processes, sockets, files and credentials. The controller
// only sees these operations, so tests can drive it with synthetic IPC and a
// deterministic clock.
export interface FinalWorkspaceSnapshot {
	files: readonly AgentFixtureWorkspaceFile[]
	truncated: boolean
}

export interface AgentRuntime {
	prepareHostPerformance?(): Promise<void>
	readHostPerformance?(): Promise<unknown>
	launch(workspaceFiles: readonly AgentFixtureWorkspaceFile[]): Promise<AgentHost>
	connect(): AgentClient
	cleanup(): Promise<void>
	writeArtifact(fileName: string, value: unknown): Promise<void>
	onInterrupt(listener: () => void): () => void
	monotonicNow?(): number
	now(): number
	pause(ms: number): Promise<void>
	readIdentity?(): Promise<TraceRunIdentity>
	// Reads the final workspace as bounded file data. Graders consume it from a
	// fresh copy; the launcher's scratch paths never leak. Capture must happen
	// before cleanup removes the directory.
	readFinalWorkspace?(): Promise<FinalWorkspaceSnapshot>
}

export interface AgentRunObservers {
	onAcceptedEvent?(event: TaskEvent, taskId: string): void
	shouldStop?(): boolean
}

export interface AgentRunOptions {
	fixtureName: string
	credential: string
	observers?: AgentRunObservers
	// Optional hold before teardown after the completion message, so a
	// recording can capture the finished task. Off by default; skipped when
	// no completion message was seen or the host is already gone.
	holdBeforeTeardownMs?: number
}

export interface AgentRunResult {
	execution: {
		code: AgentExecutionCode
		stopReason: AgentStopReason
		activated: boolean
		taskAccepted: boolean
		sessionLost: boolean
		completionMessageSeen: boolean
	}
	teardown: AgentTeardown
	trace: AgentTrace
}

const EVENT_BUFFER_LIMIT = 256

type BufferedEvent = { kind: "parsed"; event: TaskEvent }

// True when the event carries the model's final, non-partial completion_result
// say message for the accepted task. This is model output, not the
// accepted-completion event. The headless stop policy in coding-run.ts uses
// the same predicate as the trace's completionMessageSeen refinement.
export const isFinalCompletionMessage = (event: TaskEvent): boolean => {
	if (event.eventName !== RooCodeEventName.Message) return false
	const message = event.payload[0]?.message
	if (typeof message !== "object" || message === null) return false
	const record = message as { type?: unknown; say?: unknown; partial?: unknown; text?: unknown }
	return (
		record.type === "say" &&
		record.say === "completion_result" &&
		record.partial !== true &&
		typeof record.text === "string" &&
		record.text.trim().length > 0
	)
}

const traceSettings = (fixtureProjection: Record<string, unknown>, credential: string): AgentTrace["settings"] => {
	try {
		const projectionJson = JSON.stringify(fixtureProjection)
		if (projectionJson === undefined) return { available: false, reason: "projectionNotSerializable" }
		if (credential.length > 0 && projectionJson.includes(credential))
			return { available: false, reason: "credentialInProjection" }
		return {
			available: true,
			projection: JSON.parse(projectionJson) as Record<string, unknown>,
			digest: digestProjection(fixtureProjection),
		}
	} catch {
		return { available: false, reason: "projectionNotSerializable" }
	}
}

export async function runAgentFixture(runtime: AgentRuntime, options: AgentRunOptions): Promise<AgentRunResult> {
	const fixture = getFixture(options.fixtureName)
	const started = runtime.now()
	const executionNow = runtime.monotonicNow?.bind(runtime) ?? runtime.now.bind(runtime)
	let code: AgentExecutionCode = "SETUP_FAILED"
	let stopReason: AgentStopReason = "setupError"
	let activated = false
	let accepted = false
	let sessionLost = false
	// Frozen at the end of the task run phase, before teardown can terminate
	// the host. Teardown exits are reported in the teardown section only.
	let runSessionLost = false
	// Set when the session dies inside the post-completion usage drain.
	let lostDuringDrain = false
	let acceptedTaskId: string | undefined
	let taskSentAt: number | undefined
	let terminalAt: number | undefined
	let completedSeen = false
	// True once the final completion_result say message for the accepted task
	// arrived. This is model output, not the accepted-completion event. It
	// never produces COMPLETED; it only refines how a stop is reported.
	let completionMessageSeen = false
	// The reason must name what actually stopped evaluation. "notEvaluated"
	// means the projection was never inspected; it is replaced below.
	let settings: AgentTrace["settings"] = { available: false, reason: "notEvaluated" }
	let host: AgentHost | undefined
	let client: AgentClient | undefined
	let waiter: TaskStartWaiter | undefined
	let hostPerformanceWriteFailed = false
	let hostPerformance: unknown
	let teardown: AgentTeardown = {
		status: "ok",
		hostExited: true,
		closeTaskSent: false,
		escalatedSignals: [],
		cleanup: "notNeeded",
		failures: [],
	}
	const timings: AgentTrace["execution"]["timings"] = { totalMs: 0 }
	const flow: AgentEventFlow = {
		observed: 0,
		malformed: 0,
		foreignTaskEvents: 0,
		bufferedBeforeAck: 0,
		replayedAfterAck: 0,
		eventBufferLimit: EVENT_BUFFER_LIMIT,
		bufferOverflow: false,
		droppedByOverflow: 0,
	}
	const buffer: BufferedEvent[] = []
	let buffering = false
	const accountant: Accountant = createAccountant(() => runtime.now() - started)

	async function until(check: () => boolean, timeoutMs: number, stopOnLoss = true): Promise<void> {
		const deadline = runtime.now() + timeoutMs
		while (!check() && (!stopOnLoss || !sessionLost) && runtime.now() < deadline) await runtime.pause(100)
	}

	const markLost = () => {
		sessionLost = true
		waiter?.onExit()
	}

	const unsubscribe = runtime.onInterrupt(() => {
		markLost()
		try {
			host?.signal("SIGTERM")
		} catch {
			/* Teardown retries independently. */
		}
	})

	const dispatch = (event: TaskEvent): void => {
		const taskId = eventTaskId(event)
		if (acceptedTaskId === undefined || taskId !== acceptedTaskId) {
			flow.foreignTaskEvents++
			return
		}
		accountant.observe(event)
		if (isFinalCompletionMessage(event)) {
			completionMessageSeen = true
			terminalAt ??= executionNow()
		}
		if (event.eventName === RooCodeEventName.TaskCompleted) {
			completedSeen = true
			terminalAt ??= executionNow()
		}
		options.observers?.onAcceptedEvent?.(event, acceptedTaskId)
	}

	const pushBuffer = (item: BufferedEvent): void => {
		if (buffer.length >= EVENT_BUFFER_LIMIT) {
			flow.bufferOverflow = true
			flow.droppedByOverflow++
			return
		}
		buffer.push(item)
		flow.bufferedBeforeAck++
	}

	const handleEvent = (raw: unknown): void => {
		flow.observed++
		if (
			typeof raw === "object" &&
			raw !== null &&
			(raw as { eventName?: unknown }).eventName === RooCodeEventName.TaskStartResponse
		) {
			waiter?.onTaskEvent(raw)
			return
		}
		const parsed = taskEventSchema.safeParse(raw)
		if (!parsed.success) {
			flow.malformed++
			return
		}
		if (buffering) {
			pushBuffer({ kind: "parsed", event: parsed.data })
			return
		}
		dispatch(parsed.data)
	}

	const replay = (): void => {
		buffering = false
		for (const item of buffer.splice(0)) {
			flow.replayedAfterAck++
			dispatch(item.event)
		}
	}

	try {
		const credential = options.credential
		if (!credential) {
			stopReason = "credentialMissing"
			settings = { available: false, reason: "credentialMissing" }
		} else {
			settings = traceSettings(fixture.settingsProjection, credential)
			const configuration = fixture.buildConfiguration(credential)
			if (settings.available && !configurationMatchesToolPolicy(configuration, fixture.toolPolicy))
				settings = { available: false, reason: "configurationViolatesToolPolicy" }
			if (!settings.available) {
				stopReason = "fixtureRejected"
			} else {
				host = await runtime.launch(fixture.workspace.files)
				host.onExit(markLost)
				// An interrupt during launch must not connect or send a task.
				if (sessionLost) throw new Error("startup interrupted")
				client = runtime.connect()
				client.onDisconnect(() => {
					sessionLost = true
					waiter?.onDisconnect()
				})
				client.onTaskEvent(handleEvent)
				buffering = true
				const activationStart = runtime.now()
				await until(() => client?.isReady === true, fixture.limits.activationTimeoutMs)
				activated = client.isReady
				timings.activationMs = runtime.now() - activationStart
				if (!activated) {
					code = "ACTIVATION_FAILED"
					stopReason = "activationFailed"
				} else {
					try {
						await runtime.prepareHostPerformance?.()
					} catch {
						/* Optional telemetry cannot reject activation. */
					}
					if (sessionLost) throw new Error("startup interrupted")
					const requestId = randomUUID()
					waiter = createTaskStartWaiter({ requestId, timeoutMs: fixture.limits.taskStartTimeoutMs })
					// A synchronous send failure must not leave a rejected timer promise.
					void waiter.result.catch(() => {})
					const sentAt = runtime.now()
					taskSentAt = executionNow()
					timings.setupMs = sentAt - started
					client.sendCommand({
						commandName: TaskCommandName.StartNewTask,
						data: {
							requestId,
							text: fixture.prompt,
							newTab: false,
							configuration,
						},
					})
					try {
						acceptedTaskId = await waiter.result
						accepted = true
					} catch {
						code = "TASK_START_FAILED"
						stopReason = "startNotAccepted"
					}
					if (accepted) {
						timings.taskStartMs = runtime.now() - sentAt
						replay()
						const runStart = runtime.now()
						await until(
							() => sessionLost || completedSeen || options.observers?.shouldStop?.() === true,
							fixture.limits.taskRunTimeoutMs,
						)
						runSessionLost = sessionLost
						timings.taskRunMs = runtime.now() - runStart
						const stopped = !runSessionLost && !completedSeen && options.observers?.shouldStop?.() === true
						const endedAt = executionNow()
						timings.taskExecutionMs =
							(completedSeen || (stopped && completionMessageSeen) ? (terminalAt ?? endedAt) : endedAt) -
							taskSentAt
						// The model's final completion message already produced
						// reportable usage, so a stop issued after it gets the
						// same bounded drain a confirmed completion gets. A
						// plain stop, a timeout, and a session loss get none.
						if ((completedSeen || (stopped && completionMessageSeen)) && !runSessionLost) {
							// Fixed bound; ends early only on session loss.
							const drainStart = runtime.now()
							await until(() => false, fixture.limits.usageDrainMs)
							timings.usageDrainMs = runtime.now() - drainStart
							// A loss inside the drain window can truncate late
							// usage events. The run code stays COMPLETED, but the
							// accounting must carry the caveat.
							lostDuringDrain = sessionLost
						}
						if (completedSeen) {
							// A confirmed accepted completion outranks a stop
							// request or a loss observed in the same window.
							code = "COMPLETED"
							stopReason = "taskCompleted"
						} else if (runSessionLost) {
							code = "SESSION_LOST"
							stopReason = "sessionLost"
						} else if (stopped && completionMessageSeen) {
							// The observer stopped after the model's final
							// completion message. The accepted-completion event
							// never fired, so this is not COMPLETED.
							code = "STOPPED"
							stopReason = "adapterStopAfterCompletionMessage"
						} else if (stopped) {
							code = "STOPPED"
							stopReason = "adapterStop"
						} else {
							code = "TASK_RUN_TIMEOUT"
							stopReason = "runTimeout"
						}
					}
				}
			}
		}
	} catch {
		// Never expose thrown provider, filesystem or host messages.
	} finally {
		waiter?.onExit()
		// A recording needs the finished task on screen before teardown
		// clears it. The hold is opt-in and only applies after the
		// completion message, while a live host can still show it.
		if (completionMessageSeen && options.holdBeforeTeardownMs && host && !host.exited)
			await runtime.pause(options.holdBeforeTeardownMs)
		if (
			taskSentAt !== undefined &&
			accepted &&
			(code === "COMPLETED" || stopReason === "adapterStopAfterCompletionMessage")
		) {
			try {
				const parsed = hostPerformanceSchema.safeParse(await runtime.readHostPerformance?.())
				if (parsed.success && parsed.data.taskId === acceptedTaskId) hostPerformance = parsed.data
			} catch (error) {
				hostPerformanceWriteFailed = error instanceof HostPerformanceWriteError
				/* Missing collector stays unavailable. */
			}
		}
		const teardownStart = runtime.now()
		const attempt = async (step: string, operation: () => unknown) => {
			try {
				await operation()
			} catch {
				teardown.failures.push(step)
			}
		}
		if (client?.isReady) {
			teardown.closeTaskSent = true
			await attempt("closeTask", () => client?.sendCommand({ commandName: TaskCommandName.CloseTask }))
		}
		if (host && !host.exited) {
			await attempt("hostTermination", () =>
				until(() => host?.exited === true, fixture.limits.teardownStepMs, false),
			)
			for (const signal of ["SIGTERM", "SIGKILL"] as const) {
				if (host.exited) break
				await attempt("hostTermination", () => host?.signal(signal))
				teardown.escalatedSignals.push(signal)
				await attempt("hostTermination", () =>
					until(() => host?.exited === true, fixture.limits.teardownStepMs, false),
				)
			}
		}
		teardown.hostExited = host ? host.exited : true
		await attempt("disconnect", () => client?.disconnect())
		if (!host || host.exited) {
			teardown.cleanup = "done"
			await attempt("cleanup", () => runtime.cleanup())
		} else {
			teardown.cleanup = "skippedLiveHost"
		}
		await attempt("unsubscribe", () => unsubscribe())
		if (teardown.failures.length > 0 || (host !== undefined && !host.exited)) teardown.status = "failed"
		timings.teardownMs = runtime.now() - teardownStart
	}

	const finishedAt = runtime.now()
	timings.totalMs = finishedAt - started
	let identity: TraceRunIdentity
	try {
		identity = (await runtime.readIdentity?.()) ?? identityUnavailable()
	} catch {
		identity = identityUnavailable()
	}
	const accounting = accountant.snapshot({
		accepted,
		sessionLost: runSessionLost,
		sessionLostDuringDrain: lostDuringDrain,
		bufferOverflow: flow.bufferOverflow,
		malformedEvents: flow.malformed,
		foreignTaskEvents: flow.foreignTaskEvents,
	})
	const trace: AgentTrace = {
		hostPerformance,
		traceSchemaVersion: TRACE_SCHEMA_VERSION,
		kind: TRACE_KIND,
		run: {
			runId: randomUUID(),
			fixture: { name: fixture.identity.name, version: fixture.identity.version },
			startedAt: new Date(started).toISOString(),
			finishedAt: new Date(finishedAt).toISOString(),
			durationMs: timings.totalMs,
			identity,
		},
		settings,
		execution: {
			code,
			stopReason,
			activated,
			taskAccepted: accepted,
			sessionLost: runSessionLost,
			completionMessageSeen,
			timings,
		},
		eventFlow: flow,
		accounting,
		teardown,
		notes: hostPerformanceWriteFailed ? [...TRACE_NOTES, "hostPerformanceWriteFailed"] : TRACE_NOTES,
	}
	await runtime.writeArtifact("trace.json", trace)
	return {
		execution: {
			code,
			stopReason,
			activated,
			taskAccepted: accepted,
			sessionLost: runSessionLost,
			completionMessageSeen,
		},
		teardown,
		trace,
	}
}
