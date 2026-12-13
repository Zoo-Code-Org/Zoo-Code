import { randomUUID } from "node:crypto"
import {
	DEFAULT_SUBAGENT_CONCURRENCY,
	subagentConcurrencySchema,
	type ClineMessage,
	type FinishedSubagent,
	type SubagentSnapshot,
} from "@roo-code/types"
import type { ApiMessage } from "../task-persistence/apiMessages"
import { readFinishedSubagents } from "./history"

type State = SubagentSnapshot["state"]
type Owner = { readonly taskId: string; persistSubagentResult?: (approval: ClineMessage) => Promise<void> }
export type SubagentWorker = (
	signal: AbortSignal,
	report: (change: Partial<Pick<SubagentSnapshot, "activity" | "output" | "tokens" | "phase" | "request">>) => void,
	id: string,
) => Promise<string>
interface Run {
	owner: Owner
	callId: string
	snapshot: SubagentSnapshot
	controller: AbortController
	worker?: SubagentWorker
	approval?: ClineMessage
	saving?: Promise<void>
}

export function nextAgentState(state: State, event: "start" | "stop" | "success" | "failure"): State {
	if (state === "queued") return event === "start" ? "running" : event === "stop" ? "cancelled" : state
	if (state === "running") {
		if (event === "stop") return "stopping"
		if (event === "success") return "succeeded"
		if (event === "failure") return "failed"
	}
	if (state === "stopping" && (event === "success" || event === "failure")) return "cancelled"
	return state
}

export class SubagentManager {
	private pendingWrites = new Map<Promise<void>, Owner>()
	private runs = new Map<string, Run>()
	// History is display-only. It cannot hold a worker slot or keep a closed task alive.
	private history = new WeakMap<Owner, Map<string, FinishedSubagent>>()
	private listeners = new Set<() => void>()
	private limit = DEFAULT_SUBAGENT_CONCURRENCY
	private enabled = false
	private disposed = false
	private active = 0

	configure(enabled: boolean, limit?: number) {
		if (this.disposed) return
		this.limit = subagentConcurrencySchema.catch(DEFAULT_SUBAGENT_CONCURRENCY).parse(limit)
		this.enabled = enabled
		if (!enabled) for (const run of this.runs.values()) this.cancel(run, "disabled")
		this.pump()
	}

	subscribe(listener: () => void) {
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
		}
	}
	private notify() {
		for (const listener of this.listeners) listener()
	}

	restore(owner: Owner, messages: ClineMessage[], apiHistory: ApiMessage[]) {
		const approvals = new Set(messages)
		const byId = new Map(messages.filter((m) => m.messageId).map((m) => [m.messageId, m]))
		for (const [id, run] of this.runs) {
			if (run.owner !== owner || !run.approval || approvals.has(run.approval)) continue
			const retained = run.approval.messageId && byId.get(run.approval.messageId)
			if (retained) {
				run.approval = retained
				continue
			}
			this.cancel(run)
			this.runs.delete(id)
		}
		this.history.set(owner, readFinishedSubagents(owner.taskId, messages, apiHistory))
		this.notify()
	}

	// Keep live runs visible across chats. Finished results belong to the selected task.
	snapshots(owner?: Owner) {
		const agents = new Map<string, SubagentSnapshot>()
		for (const { snapshot, owner: parent } of this.runs.values()) {
			if (parent === owner || snapshot.ended === undefined) agents.set(snapshot.id, { ...snapshot })
		}
		if (owner) {
			for (const [id, result] of this.history.get(owner) ?? []) {
				if (!agents.has(id)) agents.set(id, { ...result })
			}
		}
		return [...agents.values()]
	}

	private recordResult(run: Run) {
		const { snapshot, owner, approval } = run
		const state = snapshot.state === "stopping" ? "cancelled" : snapshot.state
		if (state === "running" || state === "queued") return
		const result = { ...snapshot, state, ended: snapshot.ended ?? Date.now() } satisfies FinishedSubagent
		if (approval) {
			approval.subagentResult = result
			if (owner.persistSubagentResult) {
				const saving = owner
					.persistSubagentResult(approval)
					.catch(() => {
						// Keep the in-memory result for the next normal parent save.
						console.error("Failed to persist a subagent result for task", owner.taskId)
					})
					.finally(() => {
						this.pendingWrites.delete(saving)
						if (run.saving === saving) {
							delete run.saving
							this.notify()
						}
					})
				run.saving = saving
				this.pendingWrites.set(saving, owner)
			}
		}
		const history = this.history.get(owner) ?? new Map<string, FinishedSubagent>()
		history.set(result.id, result)
		this.history.set(owner, history)
	}

	spawn(owner: Owner, callId: string, title: string, worker: SubagentWorker, approval?: ClineMessage) {
		if (this.disposed) throw new Error("Subagents are shutting down.")
		if (!this.enabled) throw new Error("Subagents are disabled.")
		const duplicate = Array.from(this.runs.values()).find((run) => run.owner === owner && run.callId === callId)
		if (duplicate) return duplicate.snapshot.id
		if (this.runs.size >= 64) throw new Error("The subagent limit for this session was reached.")
		const id = randomUUID()
		this.runs.set(id, {
			owner,
			callId,
			controller: new AbortController(),
			worker,
			approval,
			snapshot: {
				id,
				parent: owner.taskId,
				title: title.slice(0, 120),
				state: "queued",
				activity: "",
				output: "",
				tokens: 0,
			},
		})
		this.pump()
		return id
	}

	private pump() {
		for (const run of this.runs.values()) {
			if (!this.enabled || this.active >= this.limit) break
			if (run.snapshot.state !== "queued" || !run.worker) continue
			this.active++
			run.snapshot.state = nextAgentState(run.snapshot.state, "start")
			run.snapshot.started = Date.now()
			const worker = run.worker
			delete run.worker
			void this.execute(run, worker)
		}
		this.notify()
	}

	private async execute(run: Run, worker: SubagentWorker) {
		const { snapshot, controller } = run
		const timer = setTimeout(() => this.cancel(run, "timeout"), 600_000)
		try {
			const result = await worker(
				controller.signal,
				(change) => {
					if (snapshot.state !== "running") return
					Object.assign(snapshot, change)
					this.notify()
				},
				snapshot.id,
			)
			snapshot.state = nextAgentState(snapshot.state, "success")
			if (snapshot.state === "succeeded") snapshot.output = result.slice(0, 12000)
		} catch (error) {
			snapshot.state = nextAgentState(snapshot.state, "failure")
			if (snapshot.state === "failed")
				snapshot.error = error instanceof Error ? error.message.slice(0, 500) : "Subagent failed."
		} finally {
			clearTimeout(timer)
			snapshot.ended = Date.now()
			if (this.runs.has(snapshot.id) && snapshot.state !== "cancelled") this.recordResult(run)
			this.active--
			this.pump()
		}
	}

	private cancel(run: Run, reason: SubagentSnapshot["stopReason"] = "user") {
		const { snapshot } = run
		const next = nextAgentState(snapshot.state, "stop")
		if (next === snapshot.state) return
		snapshot.state = next
		snapshot.stopReason = reason
		if (next === "cancelled") {
			snapshot.ended = Date.now()
			delete run.worker
		}
		// A parent can finish before an aborted worker unwinds.
		this.recordResult(run)
		run.controller.abort()
		this.notify()
	}

	stop(id: string, owner?: Owner) {
		const run = this.runs.get(id)
		if (!run || (owner && run.owner !== owner)) throw new Error("Unknown subagent ID.")
		this.cancel(run)
		return { ...run.snapshot }
	}

	release(owner: Owner) {
		for (const [id, run] of this.runs) {
			if (run.owner !== owner) continue
			this.cancel(run)
			this.runs.delete(id)
		}
		this.notify()
	}

	private select(owner: Owner, ids?: string[]) {
		if (!ids) return Array.from(this.runs.values()).filter((run) => run.owner === owner)
		return ids.map((id) => {
			const run = this.runs.get(id)
			if (!run || run.owner !== owner) throw new Error("Unknown subagent ID.")
			return run
		})
	}

	pendingIds(owner: Owner) {
		return this.select(owner)
			.filter(({ snapshot }) => snapshot.state === "queued" || snapshot.state === "running")
			.map(({ snapshot }) => snapshot.id)
	}

	status(owner: Owner, ids?: string[]) {
		return this.select(owner, ids).map(({ snapshot }) => ({
			...snapshot,
			output: ids ? snapshot.output : snapshot.output.slice(0, 256),
		}))
	}

	async wait(owner: Owner, ids: string[], mode: "any" | "all", timeout: number) {
		const runs = this.select(owner, ids)
		const settled = () =>
			runs[mode === "any" ? "some" : "every"]((run) => run.snapshot.ended !== undefined && !run.saving)
		if (!settled())
			await new Promise<void>((resolve) => {
				const finish = () => {
					clearTimeout(timer)
					unsubscribe()
					resolve()
				}
				const timer = setTimeout(finish, timeout)
				const unsubscribe = this.subscribe(() => {
					if (settled() || runs.some((run) => !this.runs.has(run.snapshot.id))) finish()
				})
			})
		return { timedOut: !settled(), agents: runs.map((run) => ({ ...run.snapshot })) }
	}

	// release() removes runs synchronously. Keep their writes until task or host cleanup can await them.
	async flushResults(owner?: Owner) {
		await Promise.all(
			[...this.pendingWrites].filter(([, task]) => !owner || task === owner).map(([write]) => write),
		)
	}

	// Do not let a stalled disk write block cleanup of other extension resources.
	// The timeout only stops waiting. It does not cancel the underlying writes.
	async shutdown() {
		this.dispose()
		if (!this.pendingWrites.size) return
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			await Promise.race([
				this.flushResults(),
				new Promise<void>((resolve) => {
					timer = setTimeout(() => {
						console.warn("Subagent result writes still pending at shutdown:", this.pendingWrites.size)
						resolve()
					}, 2000)
				}),
			])
		} finally {
			clearTimeout(timer)
		}
	}

	dispose() {
		if (this.disposed) return
		// Reject new work before firing abort handlers or notifying listeners.
		this.disposed = true
		this.enabled = false
		for (const run of this.runs.values()) this.cancel(run, "disabled")
		this.runs.clear()
		this.notify()
		this.listeners.clear()
	}
}

export const subagents = new SubagentManager()
