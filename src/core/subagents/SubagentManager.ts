import {
	DEFAULT_MAX_CONCURRENT_SUBAGENTS,
	DEFAULT_SUBAGENT_MAX_TURNS,
	MAX_CONCURRENT_SUBAGENTS,
	type SubagentDefinition,
	type SubagentRunSnapshot,
	type SubagentUpdatePayload,
} from "@roo-code/types"

import type { Task } from "../task/Task"
import type { ClineProvider } from "../webview/ClineProvider"

import { SubagentRunner, type RunSubagentOptions } from "./SubagentRunner"
import type { SubagentSpawnRequest, SubagentToolOutcome } from "./types"

const UPDATE_THROTTLE_MS = 200

/** Minimal counting semaphore with FIFO release order. */
class Semaphore {
	private active = 0
	private readonly waiters: Array<() => void> = []

	constructor(private limit: number) {}

	setLimit(limit: number): void {
		this.limit = Math.max(1, limit)
		this.drain()
	}

	async acquire(): Promise<() => void> {
		if (this.active < this.limit) {
			this.active++
			return () => this.release()
		}

		await new Promise<void>((resolve) => this.waiters.push(resolve))
		return () => this.release()
	}

	private release(): void {
		this.active = Math.max(0, this.active - 1)
		this.drain()
	}

	private drain(): void {
		while (this.active < this.limit && this.waiters.length > 0) {
			const next = this.waiters.shift()
			if (!next) {
				break
			}
			// Count the slot before waking the waiter, so this loop cannot
			// release more waiters than the limit allows.
			this.active++
			next()
		}
	}
}

interface RunRecord {
	snapshot: SubagentRunSnapshot
	runnerRef: { current?: SubagentRunner }
	promise: Promise<SubagentToolOutcome>
	/** Settles the promise the cancel paths await. */
	resolve: (outcome: SubagentToolOutcome) => void
	/** Kept after settlement so the parent can poll the final result. */
	outcome?: SubagentToolOutcome
	/**
	 * Set when the run promise settles. A cancelled running child is marked
	 * terminal in its snapshot immediately, but its last save still runs; the
	 * group must not finalize until the promise itself settles.
	 */
	settled?: boolean
	parentTask: Task
}

interface GroupRecord {
	groupId: string
	parentTaskId: string
	startedAt: number
	completedAt?: number
	/**
	 * Set when the parent turn registered every spawn of its batch. The group
	 * must not finalize before then, or a later spawn would join a completed
	 * group and its result would never be persisted.
	 */
	sealed?: boolean
	order: string[]
	runs: Map<string, RunRecord>
	emitTimer?: ReturnType<typeof setTimeout>
	/**
	 * The in-flight finalization of this group. A second caller (a cancel, a
	 * delete) must wait for it instead of returning at the `completedAt` guard,
	 * or it could remove task storage while the leader write still runs.
	 */
	finalizing?: Promise<void>
	/**
	 * Set when the group is dropped from the manager. The record can stay
	 * reachable through an in-flight `execute` closure, and a late progress
	 * patch or transcript must not emit or buffer for a deleted parent.
	 */
	removed?: boolean
}

export interface SpawnSubagentParams {
	parentTask: Task
	definition: SubagentDefinition
	request: SubagentSpawnRequest
	runId: string
	groupId: string
	toolUseId: string
}

export interface SubagentManagerOptions {
	provider: ClineProvider
	log?: (message: string) => void
	/** Overrides runner creation. Tests use it to drive a run without an API. */
	createRunner?: (options: RunSubagentOptions) => SubagentRunner
}

/**
 * Owns every in-flight subagent run for one provider.
 *
 * Responsibilities: concurrency (a global semaphore plus a single writer
 * lock), live group snapshots (throttled `subagentUpdate` posts), cancellation,
 * and the final history metadata that links a transcript back to its parent
 * turn. It never posts the child as the active task.
 */
export class SubagentManager {
	private readonly groups = new Map<string, GroupRecord>()
	private readonly runToGroup = new Map<string, string>()
	private readonly concurrency = new Semaphore(DEFAULT_MAX_CONCURRENT_SUBAGENTS)
	private readonly writeLock = new Semaphore(1)
	private disposed = false

	constructor(private readonly options: SubagentManagerOptions) {}

	/**
	 * Drops every group, run record and timer of a parent task. Called after
	 * the parent's runs are cancelled (or when the task is deleted), so a
	 * deleted parent keeps no Task, runner or group reference in this manager.
	 */
	clearStateForParent(parentTaskId: string): void {
		for (const [groupId, group] of [...this.groups]) {
			if (group.parentTaskId === parentTaskId) {
				this.removeGroup(groupId, group)
			}
		}
	}

	private removeGroup(groupId: string, group: GroupRecord): void {
		group.removed = true

		if (group.emitTimer) {
			clearTimeout(group.emitTimer)
			group.emitTimer = undefined
		}

		for (const runId of group.runs.keys()) {
			this.runToGroup.delete(runId)
		}

		this.groups.delete(groupId)
	}

	/**
	 * Starts a run and returns its settlement promise. The call is synchronous
	 * on purpose: the presenter keeps dispatching sibling spawns, and the run
	 * continues in the background after the spawn tool result is returned.
	 */
	spawn(params: SpawnSubagentParams): Promise<SubagentToolOutcome> {
		const { parentTask, definition, request, runId, groupId, toolUseId } = params

		// A run id owns a task directory, a history row and a worktree path. Two
		// runs that share one would overwrite each other, so reject the reuse
		// instead of merging the records.
		if (this.runToGroup.has(runId)) {
			throw new Error(`Duplicate subagent run id: ${runId}`)
		}

		const group = this.getOrCreateGroup(groupId, parentTask.taskId)
		const now = Date.now()

		const snapshot: SubagentRunSnapshot = {
			runId,
			parentTaskId: parentTask.taskId,
			toolUseId,
			groupId,
			agentName: definition.name,
			description: request.description,
			prompt: request.prompt,
			modelId: request.model ?? definition.model ?? "inherit",
			status: "queued",
			startedAt: now,
			toolCallCount: 0,
			tokenUsage: { input: 0, output: 0 },
			readonly: definition.readonly,
			isolation: request.isolation ?? definition.isolation ?? "none",
			filesRead: [],
			filesModified: [],
		}

		const runnerRef: { current?: SubagentRunner } = {}
		let resolveRun!: (outcome: SubagentToolOutcome) => void
		const promise = new Promise<SubagentToolOutcome>((resolve) => {
			resolveRun = resolve
		})

		const record: RunRecord = {
			snapshot,
			runnerRef,
			promise,
			resolve: resolveRun,
			parentTask,
		}

		group.order.push(runId)
		group.runs.set(runId, record)
		this.runToGroup.set(runId, groupId)
		this.scheduleEmit(group)

		// The record must exist before execution starts so a queued cancellation
		// can settle the promise without waiting for a concurrency slot.
		void this.execute({ params, group, snapshot, runnerRef }).then((outcome) => {
			record.outcome = outcome
			record.settled = true
			record.resolve(outcome)
			this.settleGroup(group)
		})

		return promise
	}

	/**
	 * Returns the current snapshot and, once the run has settled, its final
	 * outcome. Scoped to the owning parent so one task cannot read another
	 * task's runs. The record stays reachable until the parent clears its state.
	 */
	getRunResult(
		runId: string,
		parentTaskId: string,
	): { snapshot: SubagentRunSnapshot; outcome?: SubagentToolOutcome } | undefined {
		const groupId = this.runToGroup.get(runId)
		const group = groupId ? this.groups.get(groupId) : undefined

		if (!group || group.parentTaskId !== parentTaskId) {
			return undefined
		}

		const run = group.runs.get(runId)

		if (!run) {
			return undefined
		}

		return { snapshot: run.snapshot, outcome: run.outcome }
	}

	/**
	 * Finalizes a group after the parent turn registered every spawn it made.
	 * Children keep running; the group finalizes when its last run settles.
	 */
	async sealGroup(groupId: string): Promise<void> {
		const group = this.groups.get(groupId)

		if (!group) {
			return
		}

		group.sealed = true
		await this.completeGroupIfDone(group)
	}

	/** Cancels one run. A queued run resolves without starting. */
	cancel(runId: string): boolean {
		const groupId = this.runToGroup.get(runId)
		const group = groupId ? this.groups.get(groupId) : undefined
		const run = group?.runs.get(runId)

		if (!run || isTerminal(run.snapshot.status)) {
			return false
		}

		run.snapshot.status = "cancelled"
		run.snapshot.completedAt = Date.now()

		if (run.runnerRef.current) {
			run.runnerRef.current.requestCancel()
		} else {
			// Still queued behind a slot or the write lock: settle now instead of
			// leaving the record active until an unrelated run releases it.
			const outcome = this.buildCancelledOutcome(run.snapshot, run.snapshot.runId, run.snapshot.agentName)
			run.outcome = outcome
			run.settled = true
			run.resolve(outcome)
			if (group) {
				this.settleGroup(group)
			}
		}

		if (group) {
			this.scheduleEmit(group)
		}
		return true
	}

	/**
	 * Cancels every non-terminal run of a parent task, e.g. on task cancel or
	 * "new task". It waits for each cancelled child to settle before it finalizes
	 * the group, so the terminal snapshot, transcript and history row are written
	 * before a caller deletes the task storage. After settling the runs it
	 * finalizes each affected group so the terminal (cancelled) snapshots are
	 * persisted into the leader message. Without this the webview re-renders
	 * cancelled runs as still "running" when it rebuilds the chat from saved
	 * state after an abort.
	 */
	async cancelAllForParent(parentTaskId: string): Promise<void> {
		const affected: GroupRecord[] = []
		const settlements: Promise<unknown>[] = []

		for (const group of this.groups.values()) {
			if (group.parentTaskId !== parentTaskId) {
				continue
			}

			// The parent is leaving; every spawn it will make is already known.
			group.sealed = true

			for (const run of [...group.runs.values()]) {
				// The promise is awaited for every run in the scope, not only for the
				// ones this call cancelled: a run cancelled earlier (from the live
				// card) has a terminal status but its child may still be winding
				// down, and its last save must land before the caller deletes.
				this.cancel(run.snapshot.runId)
				settlements.push(run.promise)
			}
			affected.push(group)
		}

		// A running child stops asynchronously. Wait for its own settlement, not
		// only the cancel request, so it cannot write a history row or transcript
		// after the caller removed them.
		await Promise.allSettled(settlements)

		for (const group of affected) {
			await this.completeGroupIfDone(group)
		}
	}

	dispose(): void {
		this.disposed = true
		for (const [groupId, group] of [...this.groups]) {
			for (const run of group.runs.values()) {
				if (!isTerminal(run.snapshot.status)) {
					run.runnerRef.current?.requestCancel()
				}
			}
			this.removeGroup(groupId, group)
		}
	}

	private getOrCreateGroup(groupId: string, parentTaskId: string): GroupRecord {
		const existing = this.groups.get(groupId)

		if (existing) {
			return existing
		}

		const group: GroupRecord = {
			groupId,
			parentTaskId,
			startedAt: Date.now(),
			order: [],
			runs: new Map(),
		}
		this.groups.set(groupId, group)
		return group
	}

	private async execute(context: {
		params: SpawnSubagentParams
		group: GroupRecord
		snapshot: SubagentRunSnapshot
		runnerRef: { current?: SubagentRunner }
	}): Promise<SubagentToolOutcome> {
		const { params, group, snapshot, runnerRef } = context
		const { parentTask, definition, request, runId } = params
		const log = this.options.log

		try {
			const state = await this.options.provider.getState({ includeTaskHistory: false })
			const limit = clampConcurrency(state.maxConcurrentSubagents)
			this.concurrency.setLimit(limit)

			const maxTurns = definition.maxTurns ?? state.defaultSubagentMaxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS

			const releaseSlot = await this.concurrency.acquire()
			let releaseWrite: (() => void) | undefined
			const cancelled = () => this.disposed || snapshot.status === "cancelled"

			try {
				if (cancelled()) {
					return this.finishCancelled(params)
				}

				const needsWriteLock = definition.readonly !== true && snapshot.isolation !== "worktree"
				if (needsWriteLock) {
					releaseWrite = await this.writeLock.acquire()
				}

				if (cancelled()) {
					return this.finishCancelled(params)
				}

				snapshot.status = "running"
				snapshot.startedAt = Date.now()
				this.scheduleEmit(group)

				const runnerOptions: RunSubagentOptions = {
					provider: this.options.provider,
					parentTask,
					definition,
					request,
					runId,
					groupId: group.groupId,
					toolUseId: snapshot.toolUseId,
					maxTurns,
					log,
					onProgress: (patch) => {
						Object.assign(snapshot, patch)
						this.scheduleEmit(group)
					},
				}
				const runner = this.options.createRunner
					? this.options.createRunner(runnerOptions)
					: new SubagentRunner(runnerOptions)

				const record = group.runs.get(runId)
				if (record) {
					record.runnerRef.current = runner
				}
				runnerRef.current = runner

				const outcome = await runner.run()
				this.applyOutcome(snapshot, outcome)
				return outcome
			} finally {
				releaseWrite?.()
				releaseSlot()
			}
		} catch (error) {
			const outcome: SubagentToolOutcome = {
				runId,
				agentName: definition.name,
				status: "failed",
				summary: "",
				error: error instanceof Error ? error.message : String(error),
				filesRead: [],
				filesModified: [],
				toolCallCount: 0,
				tokenUsage: { input: 0, output: 0 },
			}
			this.applyOutcome(snapshot, outcome)
			return outcome
		}
	}

	private finishCancelled(params: SpawnSubagentParams): SubagentToolOutcome {
		const snapshot = this.groups.get(params.groupId)?.runs.get(params.runId)?.snapshot
		const outcome = this.buildCancelledOutcome(snapshot, params.runId, params.definition.name)
		this.applyOutcome(snapshot, outcome)
		return outcome
	}

	private buildCancelledOutcome(
		snapshot: SubagentRunSnapshot | undefined,
		runId: string,
		agentName: string,
	): SubagentToolOutcome {
		return {
			runId: snapshot?.runId ?? runId,
			agentName: snapshot?.agentName ?? agentName,
			status: "cancelled",
			summary: "",
			error: "Cancelled before the run started",
			filesRead: snapshot?.filesRead ?? [],
			filesModified: snapshot?.filesModified ?? [],
			toolCallCount: snapshot?.toolCallCount ?? 0,
			tokenUsage: snapshot?.tokenUsage ?? { input: 0, output: 0 },
		}
	}

	private applyOutcome(snapshot: SubagentRunSnapshot | undefined, outcome: SubagentToolOutcome): void {
		if (!snapshot) {
			return
		}

		snapshot.status = outcome.status
		snapshot.completedAt = Date.now()
		snapshot.durationMs = outcome.durationMs
		snapshot.summary = outcome.summary || undefined
		snapshot.error = outcome.error
		snapshot.partial = outcome.partial
		snapshot.filesRead = outcome.filesRead
		snapshot.filesModified = outcome.filesModified
		snapshot.toolCallCount = outcome.toolCallCount
		snapshot.tokenUsage = outcome.tokenUsage
		snapshot.worktree = outcome.worktree

		const groupId = this.runToGroup.get(outcome.runId)
		const group = groupId ? this.groups.get(groupId) : undefined
		if (group) {
			this.scheduleEmit(group)
		}
	}

	/**
	 * Finalizes a sealed group as soon as its last run settles. A run that ends
	 * before the turn is sealed leaves the writes to the later seal.
	 */
	private settleGroup(group: GroupRecord): void {
		if (!group.sealed) {
			return
		}

		void this.completeGroupIfDone(group).catch((error) => {
			this.options.log?.(
				`[subagent] failed to finalize group ${group.groupId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
		})
	}

	private async completeGroupIfDone(group: GroupRecord): Promise<void> {
		// A finalizer already in flight owns the writes for this group; a second
		// caller waits for it rather than returning early on `completedAt`.
		if (group.finalizing) {
			await group.finalizing
			return
		}

		if (this.disposed || group.removed || group.completedAt || !group.sealed) {
			return
		}

		const records = group.order
			.map((runId) => group.runs.get(runId))
			.filter((record): record is RunRecord => !!record)

		// A cancelled running child shows a terminal snapshot at once, but its
		// promise settles only after the last save. Finalize on settlement.
		if (records.length === 0 || records.some((record) => !record.settled)) {
			return
		}

		const runs = records.map((record) => record.snapshot)

		group.completedAt = Date.now()
		this.scheduleEmit(group)

		const parentTask = group.runs.get(group.order[0])?.parentTask
		group.finalizing = (async () => {
			if (parentTask) {
				// Persist the final group on the leader row so a reloaded chat can
				// render the card without the live stream. A failed save leaves the
				// group terminal, so it is never retried: it must be logged, not
				// dropped silently.
				try {
					await parentTask.updateSubagentGroupMessage(group.groupId, runs)
				} catch (error) {
					this.options.log?.(
						`[subagent] failed to persist the final group ${group.groupId}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					)
				}
			}

			await this.persistHistoryMeta(group, runs)
		})()

		await group.finalizing
	}

	/**
	 * Writes the terminal run metadata onto each transcript's history row.
	 *
	 * Awaited by `completeGroupIfDone`: the caller may delete the rows right
	 * after, and an unawaited upsert could recreate one. Called only for terminal
	 * snapshots, so the stored status is the terminal one.
	 */
	private async persistHistoryMeta(group: GroupRecord, runs: SubagentRunSnapshot[]): Promise<void> {
		// Never inside a group/slot lock: the history store has its own lock and
		// `atomicReadAndUpdate` is not reentrant.
		for (const snapshot of runs) {
			// A run that never got a history row has nothing to annotate. The
			// store rejects the update for an uncached id, so skip it explicitly.
			if (!this.options.provider.taskHistoryStore.get(snapshot.runId)) {
				continue
			}

			try {
				await this.options.provider.taskHistoryStore.atomicReadAndUpdate(snapshot.runId, (item) => ({
					...item,
					subagent: {
						runId: snapshot.runId,
						groupId: group.groupId,
						parentTaskId: group.parentTaskId,
						agentName: snapshot.agentName,
						status: snapshot.status,
						partial: snapshot.partial,
					},
				}))
			} catch (error) {
				// The transcript write already owns durability; a metadata failure
				// must not fail the run, but it is no longer silent.
				this.options.log?.(
					`[subagent] failed to persist history metadata for ${snapshot.runId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				)
			}
		}
	}

	private scheduleEmit(group: GroupRecord): void {
		if (this.disposed || group.removed || group.emitTimer) {
			return
		}

		group.emitTimer = setTimeout(() => {
			group.emitTimer = undefined
			this.emit(group)
		}, UPDATE_THROTTLE_MS)
	}

	private emit(group: GroupRecord): void {
		if (group.removed) {
			return
		}

		const runs = group.order
			.map((runId) => group.runs.get(runId)?.snapshot)
			.filter((snapshot): snapshot is SubagentRunSnapshot => !!snapshot)

		const payload: SubagentUpdatePayload = {
			parentTaskId: group.parentTaskId,
			groupId: group.groupId,
			runs,
		}

		void this.options.provider
			.postMessageToWebview({ type: "subagentUpdate", subagentUpdate: payload })
			.catch(() => {
				// A closed webview is not an error for a headless run.
			})
	}
}

function isTerminal(status: SubagentRunSnapshot["status"]): boolean {
	return status === "completed" || status === "failed" || status === "cancelled"
}

function clampConcurrency(value: number | undefined): number {
	if (value === undefined) {
		return DEFAULT_MAX_CONCURRENT_SUBAGENTS
	}

	return Math.min(MAX_CONCURRENT_SUBAGENTS, Math.max(1, Math.round(value)))
}
