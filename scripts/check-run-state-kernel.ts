import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { fileURLToPath } from "node:url"

import { nextRunState, initialRunState } from "../src/core/task/run-state/runState"
import type { AbortReason, Ask, RunEvent, RunState, Transition } from "../src/core/task/run-state/runState"

type Source = "init" | "stream" | "ask" | "cancel" | "dispose" | "turn"
type EventTag = RunEvent["tag"]
type StartedAsk = Exclude<Ask, { tag: "none" }>
type Step = (state: RunState, event: RunEvent) => Transition | undefined

interface ModelState {
	run: RunState
	askCount: number
	completionAsks: number[]
	lastEndedStreamFailedAndCleaned: boolean
	currentStreamFailed: boolean
}

interface ModelEvent {
	name: string
	source: Source
	event: RunEvent
}

interface TraceStep {
	event?: RunEvent
	action: string
	source: Source | "initial"
	state: ModelState
}

interface Options {
	step: Step
	useTable: boolean
	maxDepth: number
	maxStates: number
	allTurnStates: boolean
}

interface SearchNode {
	state: ModelState
	trace: TraceStep[]
}

interface Applied {
	next: ModelState
	accepted: boolean
	problems: string[]
}

interface WitnessContext {
	prev: ModelState
	next: ModelState
	event: RunEvent
}

const MAX_DEPTH = 20
const MAX_STATES = 20_000
const MAX_GENERATION = 3
const MAX_ASK_TS = 3
const KERNEL_PATH = fileURLToPath(new URL("../src/core/task/run-state/runState.ts", import.meta.url))

const abortReasons: Record<AbortReason, true> = { user_cancelled: true, streaming_failed: true }
const askBuilders: Record<string, (askTs: number) => StartedAsk> = {
	approval: (askTs) => ({ tag: "approval", askTs, toolCallId: `tool-${askTs}`, approvalId: `approval-${askTs}` }),
	approvalWithoutIds: (askTs) => ({ tag: "approval", askTs }),
	completion: (askTs) => ({ tag: "completion", askTs }),
	other: (askTs) => ({ tag: "other", askTs }),
}
const eventSources = ["stream", "ask", "cancel", "dispose"] as const
const turnTags = [
	"turnStarted",
	"firstChunkAwaitStarted",
	"firstChunkAwaitEnded",
	"toolRejected",
	"toolUsed",
	"toolFailed",
	"streamReadCompleted",
] as const
const turnEvent = (tag: (typeof turnTags)[number]): ModelEvent => ({
	name: `${tag}()`,
	source: "turn",
	event: { tag },
})

// One field per cell of the state described in the target-architecture doc, so rows read like the doc table.
interface Flat {
	phase: RunState["phase"]
	generation: number
	streamLive: boolean
	streamGeneration: number | null
	cleanupFinished: boolean | null
	waitingForFirstChunk: boolean
	toolRejected: boolean
	toolUsed: boolean
	toolFailed: boolean
	streamReadComplete: boolean
	askTag: Ask["tag"]
	askTs: number | null
	toolCallId: string | null
	approvalId: string | null
	abort: boolean
	abandoned: boolean
	disposed: boolean
	reason: AbortReason | null
	lastCompletionAskTs: number | null
}

function flatten(run: RunState): Flat {
	const ask = run.ask
	return {
		phase: run.phase,
		generation: run.generation,
		streamLive: run.stream.tag === "live",
		streamGeneration: run.stream.tag === "live" ? run.stream.generation : null,
		cleanupFinished: run.stream.tag === "live" ? run.stream.cleanupFinished : null,
		...run.turn,
		askTag: ask.tag,
		askTs: ask.tag === "none" ? null : ask.askTs,
		toolCallId: ("toolCallId" in ask && ask.toolCallId) || null,
		approvalId: ("approvalId" in ask && ask.approvalId) || null,
		abort: run.latches.abort,
		abandoned: run.latches.abandoned,
		disposed: run.latches.disposed,
		reason: run.latches.reason ?? null,
		lastCompletionAskTs: run.lastCompletionAskTs ?? null,
	}
}

interface Row<E extends RunEvent> {
	guard?: Record<string, (f: Flat, e: E) => boolean>
	effect: (f: Flat, e: E) => void
}

type Rows = { [T in EventTag]: Row<Extract<RunEvent, { tag: T }>> }

const clearAsk = (f: Flat) => {
	f.askTag = "none"
	f.askTs = f.toolCallId = f.approvalId = null
}

// Transcribes the Guard and Effect columns of task-lifecycle-target-architecture.md (Transitions).
const rows: Rows = {
	initialized: {
		guard: { uninitialized: (f) => f.phase === "uninitialized" },
		effect: (f) => void (f.phase = "running"),
	},
	turnStarted: {
		effect: (f) => {
			f.toolRejected = f.toolUsed = f.toolFailed = f.streamReadComplete = false
			if (f.phase === "completed" && !f.streamLive) {
				f.phase = "running"
				f.lastCompletionAskTs = null
			}
		},
	},
	firstChunkAwaitStarted: { effect: (f) => void (f.waitingForFirstChunk = true) },
	firstChunkAwaitEnded: { effect: (f) => void (f.waitingForFirstChunk = false) },
	toolRejected: { effect: (f) => void (f.toolRejected = true) },
	toolUsed: { effect: (f) => void (f.toolUsed = true) },
	toolFailed: { effect: (f) => void (f.toolFailed = true) },
	streamReadCompleted: { effect: (f) => void (f.streamReadComplete = true) },
	streamStarted: {
		guard: { running: (f) => f.phase === "running", "no live stream": (f) => !f.streamLive },
		effect: (f) => {
			f.generation += 1
			f.streamLive = true
			f.streamGeneration = f.generation
			f.cleanupFinished = false
			f.lastCompletionAskTs = null
		},
	},
	streamCleanupFinished: {
		guard: { "live stream": (f) => f.streamLive },
		effect: (f) => void (f.cleanupFinished = true),
	},
	streamEnded: {
		guard: { "live stream": (f) => f.streamLive },
		effect: (f) => {
			f.streamLive = false
			f.streamGeneration = f.cleanupFinished = null
		},
	},
	askStarted: {
		guard: {
			initialized: (f) => f.phase !== "uninitialized",
			"not aborted": (f) => !f.abort,
		},
		effect: (f, e) => {
			if (f.phase === "completed") f.lastCompletionAskTs = null
			f.phase = "running"
			f.askTag = e.ask.tag
			f.askTs = e.ask.askTs
			f.toolCallId = (e.ask.tag === "approval" && e.ask.toolCallId) || null
			f.approvalId = (e.ask.tag === "approval" && e.ask.approvalId) || null
			if (e.ask.tag === "completion") f.lastCompletionAskTs = e.ask.askTs
			else if (e.ask.tag !== "approval" || e.handoffCompletionAskTs !== f.lastCompletionAskTs) {
				f.lastCompletionAskTs = null
			}
		},
	},
	askSettled: {
		effect: (f, e) => {
			if (f.askTs === e.askTs) clearAsk(f)
		},
	},
	completionAccepted: {
		guard: {
			running: (f) => f.phase === "running",
			"not aborted": (f) => !f.abort,
			"latest completion ask": (f, e) => e.askTs === f.lastCompletionAskTs,
			"no pending approval": (f) => f.askTag !== "approval",
		},
		effect: (f) => {
			f.phase = "completed"
			clearAsk(f)
		},
	},
	reasonSet: {
		effect: (f, e) => void (f.reason ??= e.reason),
	},
	abortRequested: {
		effect: (f, e) => {
			f.abort = true
			if (e.abandoned) f.abandoned = true
		},
	},
	abandonRequested: {
		guard: { aborted: (f) => f.abort },
		effect: (f) => void (f.abandoned = true),
	},
	disposeRequested: {
		effect: (f) => {
			f.abort = true
			f.disposed = true
		},
	},
}

const eventTags = Object.keys(rows) as EventTag[]
const guardClauses = eventTags.flatMap((tag) =>
	Object.keys((rows[tag] as Row<RunEvent>).guard ?? {}).map((clause) => `${tag}: ${clause}`),
)
const expectedActions = [...eventTags, "askSettledStale"]

function referenceResult(run: RunState, event: RunEvent): { accepted: boolean; flat: Flat; failedClauses: string[] } {
	const flat = flatten(run)
	const row = rows[event.tag] as Row<RunEvent>
	const failedClauses = Object.entries(row.guard ?? {})
		.filter(([, holds]) => !holds(flat, event))
		.map(([clause]) => `${event.tag}: ${clause}`)
	const accepted = failedClauses.length === 0
	if (accepted) row.effect(flat, event)
	return { accepted, flat, failedClauses }
}

function kernelEventTags(): string[] {
	const source = readFileSync(KERNEL_PATH, "utf8")
	return [...source.matchAll(/case "(\w+)":/g)].map((match) => match[1]!)
}

const rejectionWitnesses = new Set(["late-completion-accept-rejected-after-new-ask"])
const semanticWitnesses = {
	"handoff-retry-keeps-completion-identity": ({ prev, next, event }: WitnessContext) =>
		event.tag === "askStarted" &&
		event.handoffCompletionAskTs !== undefined &&
		next.run.ask.tag === "approval" &&
		next.run.lastCompletionAskTs === prev.run.lastCompletionAskTs,
	"next-turn-reopens-completed-task": ({ prev, next, event }: WitnessContext) =>
		event.tag === "turnStarted" && prev.run.phase === "completed" && next.run.phase === "running",
	"ask-after-completion-and-stream-end": ({ prev, next, event }: WitnessContext) =>
		event.tag === "askStarted" &&
		prev.run.phase === "completed" &&
		prev.run.stream.tag === "none" &&
		prev.run.generation > 0 &&
		next.run.phase === "running" &&
		next.run.ask.tag === "approval",
	"abort-during-pending-approval-in-live-stream": ({ prev, next, event }: WitnessContext) =>
		event.tag === "abortRequested" &&
		prev.run.stream.tag === "live" &&
		prev.run.ask.tag === "approval" &&
		!prev.run.latches.abort &&
		next.run.latches.abort,
	"ask-after-stream-ended": ({ prev, next, event }: WitnessContext) =>
		event.tag === "askStarted" &&
		prev.run.stream.tag === "none" &&
		prev.run.generation > 0 &&
		next.run.ask.tag !== "none",
	"abandon-after-stream-ended": ({ prev, next, event }: WitnessContext) =>
		(event.tag === "abandonRequested" || (event.tag === "abortRequested" && event.abandoned)) &&
		prev.run.stream.tag === "none" &&
		prev.run.generation > 0 &&
		!prev.run.latches.abandoned &&
		next.run.latches.abandoned,
	"dispose-after-completion": ({ prev, next, event }: WitnessContext) =>
		event.tag === "disposeRequested" && prev.run.phase === "completed" && next.run.latches.disposed,
	"stream-after-failure-cleanup": ({ prev, next, event }: WitnessContext) =>
		event.tag === "streamStarted" &&
		prev.lastEndedStreamFailedAndCleaned &&
		!prev.run.latches.abort &&
		next.run.stream.tag === "live" &&
		!next.run.stream.cleanupFinished &&
		next.run.generation >= 2,
	"first-stream-without-ask": ({ prev, next, event }: WitnessContext) =>
		event.tag === "streamStarted" &&
		prev.run.phase === "running" &&
		prev.run.generation === 0 &&
		prev.askCount === 0 &&
		next.run.stream.tag === "live",
	"approval-before-first-stream": ({ prev, next, event }: WitnessContext) =>
		event.tag === "askStarted" &&
		prev.run.phase === "running" &&
		prev.run.generation === 0 &&
		next.run.ask.tag === "approval",
	"late-completion-accept-rejected-after-new-ask": ({ prev, event }: WitnessContext) =>
		event.tag === "completionAccepted" &&
		prev.completionAsks.includes(event.askTs) &&
		prev.askCount > event.askTs &&
		prev.run.lastCompletionAskTs !== event.askTs &&
		prev.run.phase === "running" &&
		!prev.run.latches.abort,
} satisfies Record<string, (context: WitnessContext) => boolean>

function initialState(): ModelState {
	return {
		run: structuredClone(initialRunState),
		askCount: 0,
		completionAsks: [],
		lastEndedStreamFailedAndCleaned: false,
		currentStreamFailed: false,
	}
}

function stable(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stable)
	if (typeof value !== "object" || value === null) return value
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, child]) => child !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([key, child]) => [key, stable(child)]),
	)
}

function canonical(value: unknown): string {
	return JSON.stringify(stable(value))
}

// PR 2244, discussion_r4498864158: coverage needs a pending replacement, not just an older timestamp.
function replacedAsksIn(trace: TraceStep[]): Set<number> {
	const replaced = new Set<number>()
	for (let index = 1; index < trace.length; index++) {
		const { event } = trace[index]!
		const before = trace[index - 1]!.state.run.ask
		if (event?.tag === "askStarted" && before.tag !== "none") replaced.add(before.askTs)
		if (event?.tag === "askSettled") replaced.delete(event.askTs)
	}
	return replaced
}

function eventsFor({ run, askCount }: ModelState, trace: TraceStep[]): ModelEvent[] {
	const replaced = replacedAsksIn(trace)
	const events: ModelEvent[] = [{ name: "initialized()", source: "init", event: { tag: "initialized" } }]
	// This turn event can change the lifecycle shape, so BFS must follow it.
	if (run.phase === "completed" && run.stream.tag === "none") {
		events.push(turnEvent("turnStarted"))
	}
	const streamStartRejects = run.phase !== "running" || run.stream.tag !== "none"
	if (run.generation < MAX_GENERATION || streamStartRejects) {
		events.push({ name: "streamStarted()", source: "stream", event: { tag: "streamStarted" } })
	}
	events.push(
		{ name: "streamCleanupFinished()", source: "stream", event: { tag: "streamCleanupFinished" } },
		{ name: "streamEnded()", source: "stream", event: { tag: "streamEnded" } },
	)
	const askStartRejects = run.phase === "uninitialized" || run.latches.abort
	if (askCount < MAX_ASK_TS || askStartRejects) {
		for (const [kind, build] of Object.entries(askBuilders)) {
			const ask = build(Math.min(askCount + 1, MAX_ASK_TS))
			events.push({ name: `askStarted(${kind}, ${ask.askTs})`, source: "ask", event: { tag: "askStarted", ask } })
		}
	}
	if (askCount < MAX_ASK_TS && run.ask.tag === "none" && run.lastCompletionAskTs !== undefined) {
		events.push({
			name: "askStarted(handoff retry)",
			source: "ask",
			event: {
				tag: "askStarted",
				ask: { tag: "approval", askTs: askCount + 1 },
				handoffCompletionAskTs: run.lastCompletionAskTs,
			},
		})
	}
	for (let askTs = 1; askTs <= MAX_ASK_TS; askTs++) {
		const supersededByNewerAsk = run.ask.tag !== "none" && run.ask.askTs > askTs && replaced.has(askTs)
		events.push(
			{
				name: `${supersededByNewerAsk ? "askSettledStale" : "askSettled"}(${askTs})`,
				source: "ask",
				event: { tag: "askSettled", askTs },
			},
			{ name: `completionAccepted(${askTs})`, source: "ask", event: { tag: "completionAccepted", askTs } },
		)
	}
	for (const reason of Object.keys(abortReasons) as AbortReason[]) {
		events.push({ name: `reasonSet(${reason})`, source: "cancel", event: { tag: "reasonSet", reason } })
	}
	for (const abandoned of [false, true]) {
		events.push({
			name: `abortRequested(${abandoned})`,
			source: "cancel",
			event: { tag: "abortRequested", abandoned },
		})
	}
	events.push(
		{ name: "abandonRequested()", source: "cancel", event: { tag: "abandonRequested" } },
		{ name: "disposeRequested()", source: "dispose", event: { tag: "disposeRequested" } },
	)
	return events
}

const phaseOrder = { uninitialized: 0, running: 1, completed: 2 } as const

function stateViolations({ run, askCount }: ModelState): string[] {
	const violations: string[] = []
	if (run.latches.abandoned && !run.latches.abort) violations.push("abandoned without abort")
	if (run.latches.disposed && !run.latches.abort) violations.push("disposed without abort")
	if (run.phase === "completed" && run.ask.tag !== "none") violations.push("completed task has a pending ask")
	if (run.ask.tag !== "none" && run.ask.askTs !== askCount) violations.push("pending ask is not the newest ask")
	if (run.stream.tag === "live" && run.stream.generation !== run.generation) {
		violations.push("live stream generation differs from run generation")
	}
	return violations
}

function transitionViolations(before: RunState, after: RunState, event: RunEvent): string[] {
	const violations: string[] = []
	for (const latch of ["abort", "abandoned", "disposed"] as const) {
		if (before.latches[latch] && !after.latches[latch]) violations.push(`latch ${latch} returned to false`)
	}
	if (before.latches.reason !== undefined && after.latches.reason !== before.latches.reason) {
		violations.push("abort reason changed after the first write")
	}
	if (after.generation < before.generation) violations.push("generation decreased")
	const reopened =
		before.phase === "completed" &&
		after.phase === "running" &&
		((event.tag === "turnStarted" && before.stream.tag === "none") || event.tag === "askStarted")
	if (phaseOrder[after.phase] < phaseOrder[before.phase] && !reopened) violations.push("phase moved backwards")
	const askChanged = canonical(after.ask) !== canonical(before.ask)
	if (after.latches.abort && after.ask.tag !== "none" && askChanged) violations.push("an ask started after abort")
	if (before.phase === "completed" && before.stream.tag === "none" && after.stream.tag === "live") {
		violations.push("a stream started after completion")
	}
	if (
		after.phase === "completed" &&
		before.phase !== "completed" &&
		before.stream.tag === "none" &&
		after.stream.tag === "live"
	) {
		violations.push("a task completed and started a stream at once")
	}
	if (
		before.stream.tag === "live" &&
		after.stream.tag === "live" &&
		after.stream.generation !== before.stream.generation
	) {
		violations.push("a live stream was replaced")
	}
	if (before.stream.tag === "none" && after.stream.tag === "live" && after.stream.cleanupFinished) {
		violations.push("a new stream started with cleanupFinished true")
	}
	return violations
}

function apply(options: Options, state: ModelState, { event }: ModelEvent): Applied {
	const input = structuredClone(state.run)
	const eventInput = structuredClone(event)
	let result: Transition | undefined
	try {
		result = options.step(input, eventInput)
	} catch (error) {
		return { next: state, accepted: false, problems: [`${event.tag} threw: ${String(error)}`] }
	}
	if (result === undefined || !("ok" in result || "rejected" in result)) {
		return { next: state, accepted: false, problems: [`${event.tag} returned neither ok nor rejected`] }
	}
	if ("ok" in result && "rejected" in result) {
		return { next: state, accepted: false, problems: [`${event.tag} returned both ok and rejected`] }
	}

	const problems: string[] = []
	if (!isDeepStrictEqual(input, state.run)) problems.push(`${event.tag} mutated its state`)
	if (!isDeepStrictEqual(eventInput, event)) problems.push(`${event.tag} mutated its event`)
	const accepted = "ok" in result
	const actual = "ok" in result ? result.ok : result.rejected
	if (options.useTable) {
		const wanted = referenceResult(state.run, event)
		if (accepted !== wanted.accepted)
			problems.push(`${event.tag} ${accepted ? "accepted" : "rejected"} against the table`)
		if (canonical(flatten(actual)) !== canonical(wanted.flat))
			problems.push(`${event.tag} result differs from the table`)
	}
	if (!accepted && canonical(actual) !== canonical(state.run)) problems.push(`${event.tag} rejection changed state`)
	if (!accepted) return { next: state, accepted, problems }

	problems.push(...transitionViolations(state.run, actual, event))
	const next: ModelState = { ...state, run: actual }
	if (event.tag === "askStarted") {
		next.askCount = event.ask.askTs
		if (event.ask.tag === "completion") next.completionAsks = [...state.completionAsks, event.ask.askTs]
	}
	if (event.tag === "reasonSet" && event.reason === "streaming_failed" && state.run.stream.tag === "live") {
		const firstReason = state.run.latches.reason === undefined
		next.currentStreamFailed = state.currentStreamFailed || firstReason
	}
	if (event.tag === "streamEnded" && state.run.stream.tag === "live") {
		next.lastEndedStreamFailedAndCleaned = state.run.stream.cleanupFinished && state.currentStreamFailed
		next.currentStreamFailed = false
	}
	return { next, accepted, problems }
}

function formatCounterexample(message: string, trace: TraceStep[], options: Options): string {
	const steps = trace.map(
		(step, index) =>
			`${index}. ${step.action}\n${JSON.stringify(step.state, null, 2)
				.split("\n")
				.map((line) => `   ${line}`)
				.join("\n")}`,
	)
	return [
		`Run-state kernel invariant failed: ${message}`,
		`Bounds: depth=${options.maxDepth}, states=${options.maxStates}, generations=${MAX_GENERATION}, asks=${MAX_ASK_TS}`,
		...steps,
	].join("\n")
}

const shapeOf = ({ run, askCount }: ModelState) =>
	canonical({
		phase: run.phase,
		generation: run.generation > 0,
		belowGenerationCap: run.generation < MAX_GENERATION,
		belowAskCap: askCount < MAX_ASK_TS,
		stream: run.stream.tag === "live" ? run.stream.cleanupFinished : "none",
		ask: run.ask.tag,
		askTs: run.ask.tag === "none" ? undefined : run.ask.askTs,
		latches: run.latches,
		lastCompletionAskTs: run.lastCompletionAskTs ?? null,
	})

const everyTurn = Array.from({ length: 32 }, (_, bits) => ({
	waitingForFirstChunk: Boolean(bits & 1),
	toolRejected: Boolean(bits & 2),
	toolUsed: Boolean(bits & 4),
	toolFailed: Boolean(bits & 8),
	streamReadComplete: Boolean(bits & 16),
}))
const allFalseTurn = everyTurn[0]!
const allTrueTurn = everyTurn[31]!

function checkTurnRegion(options: Options, searched: SearchNode[], reachedActions: Set<string>): void {
	const shapes = new Map(searched.map((node) => [shapeOf(node.state), node]))
	const turns = options.allTurnStates ? everyTurn : [allFalseTurn, allTrueTurn]
	const cases = [...shapes.values()].flatMap((node) =>
		turns.map((turn) => ({
			trace: node.trace,
			state: { ...node.state, run: { ...node.state.run, turn } },
			events: [...eventsFor(node.state, node.trace), ...turnTags.map(turnEvent)],
		})),
	)

	for (const { trace: reached, state, events } of cases) {
		for (const modelEvent of events) {
			const applied = apply(options, state, modelEvent)
			const turnEventRejected = modelEvent.source === "turn" && !applied.accepted
			const problems = [
				...applied.problems,
				...(applied.accepted ? stateViolations(applied.next) : []),
				...(turnEventRejected ? [`${modelEvent.event.tag} was rejected`] : []),
			]
			if (problems.length) {
				const trace = [
					...reached,
					{ action: `fixture: turn = ${JSON.stringify(state.run.turn)}`, source: "turn" as const, state },
					{
						action: modelEvent.name,
						source: modelEvent.source,
						state: applied.next,
						event: modelEvent.event,
					},
				]
				throw new Error(formatCounterexample(problems.join("; "), trace, options))
			}
			if (modelEvent.source === "turn") reachedActions.add(modelEvent.event.tag)
		}
	}
}

interface CheckResult {
	states: number
	deepest: number
}

class SourceEdges {
	private incoming = new Map<string, Set<Source>>()
	private outgoing = new Map<string, Set<Source>>()

	record(from: string, to: string, source: Source): void {
		if (from === to) return
		for (const [map, key] of [
			[this.incoming, to],
			[this.outgoing, from],
		] as const) {
			const sources = map.get(key) ?? new Set<Source>()
			sources.add(source)
			map.set(key, sources)
		}
	}

	pairs(): Set<string> {
		const pairs = new Set<string>()
		for (const [key, incoming] of this.incoming) {
			for (const from of incoming) {
				for (const to of this.outgoing.get(key) ?? []) {
					if (from !== to) pairs.add(`${from}->${to}`)
				}
			}
		}
		return pairs
	}
}

function runModelCheck(options: Options): CheckResult {
	const start = initialState()
	const startTrace: TraceStep[] = [{ action: "initial", source: "initial", state: start }]
	const startProblems = stateViolations(start)
	if (startProblems.length) throw new Error(formatCounterexample(startProblems.join("; "), startTrace, options))

	const queue: SearchNode[] = [{ state: start, trace: startTrace }]
	const visited = new Set([canonical(start)])
	const reachedActions = new Set<string>()
	const reachedRejections = new Set<string>()
	const reachedWitnesses = new Set<string>()
	const sourceEdges = new SourceEdges()
	let deepest = 0

	for (let index = 0; index < queue.length; index++) {
		const node = queue[index]!
		const depth = node.trace.length - 1
		deepest = Math.max(deepest, depth)

		for (const modelEvent of eventsFor(node.state, node.trace)) {
			const applied = apply(options, node.state, modelEvent)
			const trace = [
				...node.trace,
				{ action: modelEvent.name, source: modelEvent.source, state: applied.next, event: modelEvent.event },
			]
			const problems = [...applied.problems, ...(applied.accepted ? stateViolations(applied.next) : [])]
			if (problems.length) throw new Error(formatCounterexample(problems.join("; "), trace, options))

			for (const [name, matches] of Object.entries(semanticWitnesses)) {
				if (applied.accepted === rejectionWitnesses.has(name)) continue
				if (matches({ prev: node.state, next: applied.next, event: modelEvent.event }))
					reachedWitnesses.add(name)
			}
			if (!applied.accepted) {
				const { failedClauses } = referenceResult(node.state.run, modelEvent.event)
				if (failedClauses.length === 1) reachedRejections.add(failedClauses[0]!)
				continue
			}
			reachedActions.add(modelEvent.name.slice(0, modelEvent.name.indexOf("(")))
			// Record every edge, including edges to states that BFS has already visited.
			if (!isDeepStrictEqual(node.state.run, applied.next.run)) {
				sourceEdges.record(canonical(node.state), canonical(applied.next), modelEvent.source)
			}

			const key = canonical(applied.next)
			if (visited.has(key)) continue
			if (depth === options.maxDepth) {
				throw new Error(
					`Run-state kernel exploration reached depth ${options.maxDepth} with an unseen successor (${modelEvent.name}); increase the depth bound`,
				)
			}
			visited.add(key)
			queue.push({ state: applied.next, trace })
			if (visited.size > options.maxStates) {
				throw new Error(
					`Run-state kernel exploration exceeded its ${options.maxStates}-state budget; increase or reduce bounds`,
				)
			}
		}
	}

	checkTurnRegion(options, queue, reachedActions)

	const assertNoneMissing = (label: string, names: string[]) => {
		if (names.length) throw new Error(`Run-state kernel model has ${label}: ${names.join(", ")}`)
	}
	assertNoneMissing(
		"unreachable actions",
		expectedActions.filter((action) => !reachedActions.has(action)),
	)
	assertNoneMissing(
		"guard clauses that are never the only reason for a rejection",
		guardClauses.filter((clause) => !reachedRejections.has(clause)),
	)
	assertNoneMissing(
		"unreachable semantic witnesses",
		Object.keys(semanticWitnesses).filter((name) => !reachedWitnesses.has(name)),
	)
	const reachedInterleavings = sourceEdges.pairs()
	assertNoneMissing(
		"missing event-source interleavings between state changes",
		eventSources
			.flatMap((from) => eventSources.filter((to) => to !== from).map((to) => `${from}->${to}`))
			.filter((pair) => !reachedInterleavings.has(pair)),
	)
	return { states: visited.size, deepest }
}

function assertKernelHandlesTableEvents(): void {
	const handled = new Set(kernelEventTags())
	const missingFromKernel = eventTags.filter((tag) => !handled.has(tag))
	const missingFromTable = [...handled].filter((tag) => !(tag in rows))
	assert.deepEqual(
		{ missingFromKernel, missingFromTable },
		{ missingFromKernel: [], missingFromTable: [] },
		`the event tags in ${KERNEL_PATH} and in the checker table differ`,
	)
}

const freshLive = (generation: number): RunState["stream"] => ({ tag: "live", generation, cleanupFinished: false })

interface UnsafeKernel {
	step: Step
	caughtBy: RegExp
	useTable: boolean
	allTurnStates?: boolean
}

const differsFor = (tag: EventTag) =>
	new RegExp(`${tag} (result differs from the table|(accepted|rejected) against the table)`)
const unsafeKernels: Record<string, UnsafeKernel> = {
	"handoff-approval-drops-completion-identity": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "askStarted" && event.handoffCompletionAskTs !== undefined && "ok" in result
				? { ok: { ...result.ok, lastCompletionAskTs: undefined } }
				: result
		},
		caughtBy: differsFor("askStarted"),
		useTable: true,
	},
	"ask-does-not-reopen-completion": {
		step: (state, event) =>
			event.tag === "askStarted" && state.phase === "completed"
				? { rejected: state }
				: nextRunState(state, event),
		caughtBy: differsFor("askStarted"),
		useTable: true,
	},
	"turn-does-not-reopen-completion": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "turnStarted" && state.phase === "completed" && "ok" in result
				? { ok: { ...result.ok, phase: "completed", lastCompletionAskTs: state.lastCompletionAskTs } }
				: result
		},
		caughtBy: differsFor("turnStarted"),
		useTable: true,
	},
	"accept-during-pending-handoff-approval": {
		step: (state, event) =>
			event.tag === "completionAccepted" &&
			state.phase === "running" &&
			!state.latches.abort &&
			state.ask.tag === "approval" &&
			state.lastCompletionAskTs === event.askTs
				? { ok: { ...state, phase: "completed", ask: { tag: "none" } } }
				: nextRunState(state, event),
		caughtBy: differsFor("completionAccepted"),
		useTable: true,
	},
	"second-stream-replaces-live-stream": {
		step: (state, event) =>
			event.tag === "streamStarted" && state.phase === "running" && state.stream.tag === "live"
				? { ok: { ...state, generation: state.generation + 1, stream: freshLive(state.generation + 1) } }
				: nextRunState(state, event),
		caughtBy: /live stream was replaced/,
		useTable: false,
	},
	"stream-end-clears-ask": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "streamEnded" && "ok" in result
				? { ok: { ...result.ok, ask: { tag: "none" } } }
				: result
		},
		caughtBy: differsFor("streamEnded"),
		useTable: true,
	},
	"ask-starts-after-abort": {
		step: (state, event) =>
			event.tag === "askStarted" && state.phase === "running" && state.latches.abort
				? { ok: { ...state, ask: event.ask } }
				: nextRunState(state, event),
		caughtBy: /ask started after abort/,
		useTable: false,
	},
	"stale-settle-clears-newer-ask": {
		step: (state, event) =>
			event.tag === "askSettled" ? { ok: { ...state, ask: { tag: "none" } } } : nextRunState(state, event),
		caughtBy: differsFor("askSettled"),
		useTable: true,
	},
	"abandon-without-abort": {
		step: (state, event) =>
			event.tag === "abandonRequested"
				? { ok: { ...state, latches: { ...state.latches, abandoned: true } } }
				: nextRunState(state, event),
		caughtBy: /abandoned without abort/,
		useTable: false,
	},
	"later-reason-overwrites-first": {
		step: (state, event) =>
			event.tag === "reasonSet"
				? { ok: { ...state, latches: { ...state.latches, reason: event.reason } } }
				: nextRunState(state, event),
		caughtBy: /abort reason changed/,
		useTable: false,
	},
	"dispose-without-abort": {
		step: (state, event) =>
			event.tag === "disposeRequested"
				? { ok: { ...state, latches: { ...state.latches, disposed: true } } }
				: nextRunState(state, event),
		caughtBy: /disposed without abort/,
		useTable: false,
	},
	"stream-starts-after-completion": {
		step: (state, event) =>
			event.tag === "streamStarted" && state.phase === "completed"
				? { ok: { ...state, stream: freshLive(state.generation) } }
				: nextRunState(state, event),
		caughtBy: /stream started after completion/,
		useTable: false,
	},
	"completion-starts-a-stream": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "completionAccepted" && "ok" in result && result.ok.stream.tag === "none"
				? { ok: { ...result.ok, stream: freshLive(result.ok.generation) } }
				: result
		},
		caughtBy: /completed and started a stream/,
		useTable: false,
	},
	"abort-drops-abandon": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "abortRequested" && "ok" in result
				? { ok: { ...result.ok, latches: { ...result.ok.latches, abandoned: state.latches.abandoned } } }
				: result
		},
		caughtBy: differsFor("abortRequested"),
		useTable: true,
	},
	"cleanup-flag-survives-new-stream": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "streamStarted" && "ok" in result && result.ok.stream.tag === "live"
				? { ok: { ...result.ok, stream: { ...result.ok.stream, cleanupFinished: true } } }
				: result
		},
		caughtBy: /cleanupFinished true/,
		useTable: false,
	},
	"approval-drops-opaque-ids": {
		step: (state, event) =>
			event.tag === "askStarted" && event.ask.tag === "approval"
				? nextRunState(state, { ...event, ask: { tag: "approval", askTs: event.ask.askTs } })
				: nextRunState(state, event),
		caughtBy: differsFor("askStarted"),
		useTable: true,
	},
	"ask-merges-previous-ask": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "askStarted" && "ok" in result
				? { ok: { ...result.ok, ask: { ...state.ask, ...event.ask } } }
				: result
		},
		caughtBy: differsFor("askStarted"),
		useTable: true,
	},
	"late-completion-accepted": {
		step: (state, event) =>
			event.tag === "completionAccepted" && state.phase === "running" && !state.latches.abort
				? { ok: { ...state, phase: "completed", ask: { tag: "none" } } }
				: nextRunState(state, event),
		caughtBy: differsFor("completionAccepted"),
		useTable: true,
	},
	"reason-set-clears-abort": {
		step: (state, event) =>
			event.tag === "reasonSet" && state.latches.abort
				? { ok: { ...state, latches: { ...state.latches, abort: false } } }
				: nextRunState(state, event),
		caughtBy: /latch abort returned to false/,
		useTable: false,
	},
	"reason-set-clears-abandoned": {
		step: (state, event) =>
			event.tag === "reasonSet" && state.latches.abandoned
				? { ok: { ...state, latches: { ...state.latches, abandoned: false } } }
				: nextRunState(state, event),
		caughtBy: /latch abandoned returned to false/,
		useTable: false,
	},
	"reason-set-clears-disposed": {
		step: (state, event) =>
			event.tag === "reasonSet" && state.latches.disposed
				? { ok: { ...state, latches: { ...state.latches, disposed: false } } }
				: nextRunState(state, event),
		caughtBy: /latch disposed returned to false/,
		useTable: false,
	},
	"repeated-reason-rejected": {
		step: (state, event) =>
			event.tag === "reasonSet" && state.latches.reason !== undefined
				? { rejected: state }
				: nextRunState(state, event),
		caughtBy: /reasonSet rejected against the table/,
		useTable: true,
	},
	"stream-start-guard-dropped": {
		step: (state, event) =>
			event.tag === "streamStarted" && state.phase !== "running" && state.stream.tag === "none"
				? { ok: state }
				: nextRunState(state, event),
		caughtBy: /never the only reason for a rejection: streamStarted: running$/,
		useTable: false,
	},
	"abandon-guard-dropped": {
		step: (state, event) =>
			event.tag === "abandonRequested" && !state.latches.abort ? { ok: state } : nextRunState(state, event),
		caughtBy: /never the only reason for a rejection: abandonRequested: aborted$/,
		useTable: false,
	},
	"dispose-always-rejected": {
		step: (state, event) => (event.tag === "disposeRequested" ? { rejected: state } : nextRunState(state, event)),
		caughtBy: /unreachable actions: disposeRequested$/,
		useTable: false,
	},
	"turn-start-clears-first-chunk-wait": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "turnStarted" && "ok" in result
				? { ok: { ...result.ok, turn: { ...result.ok.turn, waitingForFirstChunk: false } } }
				: result
		},
		caughtBy: differsFor("turnStarted"),
		useTable: true,
	},
	"turn-event-rejected": {
		step: (state, event) => (event.tag === "toolUsed" ? { rejected: state } : nextRunState(state, event)),
		caughtBy: /toolUsed was rejected/,
		useTable: false,
	},
	"stream-start-resets-turn": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "streamStarted" && "ok" in result
				? { ok: { ...result.ok, turn: { ...result.ok.turn, toolUsed: false } } }
				: result
		},
		caughtBy: differsFor("streamStarted"),
		useTable: true,
	},
	"ask-start-resets-turn": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "askStarted" && "ok" in result
				? { ok: { ...result.ok, turn: { ...result.ok.turn, toolUsed: false } } }
				: result
		},
		caughtBy: differsFor("askStarted"),
		useTable: true,
	},
	"ask-start-resets-mixed-turn": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "askStarted" && "ok" in result && state.turn.toolUsed && !state.turn.toolFailed
				? { ok: { ...result.ok, turn: { ...result.ok.turn, toolUsed: false } } }
				: result
		},
		caughtBy: differsFor("askStarted"),
		useTable: true,
		allTurnStates: true,
	},
	...Object.fromEntries(
		[1, 2].map((askTs): [string, UnsafeKernel] => [
			`ask-start-resets-turn-after-approval-${askTs}`,
			{
				step: (state, event) => {
					const result = nextRunState(state, event)
					return event.tag === "askStarted" &&
						"ok" in result &&
						state.ask.tag === "approval" &&
						state.ask.askTs === askTs &&
						state.generation === 0 &&
						!state.latches.abort &&
						state.latches.reason === undefined
						? { ok: { ...result.ok, turn: { ...result.ok.turn, toolUsed: false } } }
						: result
				},
				caughtBy: differsFor("askStarted"),
				useTable: true,
			},
		]),
	),
	"later-stream-start-resets-turn": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "streamStarted" && "ok" in result && state.generation > 0
				? { ok: { ...result.ok, turn: { ...result.ok.turn, toolUsed: false } } }
				: result
		},
		caughtBy: differsFor("streamStarted"),
		useTable: true,
	},
	"capped-stream-start-resets-turn": {
		step: (state, event) =>
			event.tag === "streamStarted" && state.stream.tag === "live" && state.generation === MAX_GENERATION
				? { rejected: { ...state, turn: allFalseTurn } }
				: nextRunState(state, event),
		caughtBy: /streamStarted rejection changed state/,
		useTable: false,
	},
	"stream-start-rejected-after-failure": {
		step: (state, event) =>
			event.tag === "streamStarted" && state.latches.reason === "streaming_failed"
				? { rejected: state }
				: nextRunState(state, event),
		caughtBy: /unreachable semantic witnesses: stream-after-failure-cleanup/,
		useTable: false,
	},
	"completion-keeps-ask": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "completionAccepted" && "ok" in result
				? { ok: { ...result.ok, ask: state.ask } }
				: result
		},
		caughtBy: /completed task has a pending ask/,
		useTable: false,
	},
	"stream-start-lowers-generation": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "streamStarted" && "ok" in result
				? { ok: { ...result.ok, generation: state.generation - 1 } }
				: result
		},
		caughtBy: /generation decreased/,
		useTable: false,
	},
	"ask-timestamp-skips-ahead": {
		step: (state, event) =>
			event.tag === "askStarted" && state.phase === "running" && !state.latches.abort
				? { ok: { ...state, ask: { ...event.ask, askTs: event.ask.askTs + 1 } } }
				: nextRunState(state, event),
		caughtBy: /pending ask is not the newest ask/,
		useTable: false,
	},
	"abort-reopens-completed-task": {
		step: (state, event) =>
			event.tag === "abortRequested" && state.phase === "completed"
				? { ok: { ...state, phase: "running", latches: { ...state.latches, abort: true } } }
				: nextRunState(state, event),
		caughtBy: /phase moved backwards/,
		useTable: false,
	},
	"stream-start-skews-live-generation": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "streamStarted" && "ok" in result
				? { ok: { ...result.ok, stream: freshLive(result.ok.generation + 1) } }
				: result
		},
		caughtBy: /live stream generation differs/,
		useTable: false,
	},
	"rejection-bumps-generation": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return "rejected" in result
				? { rejected: { ...result.rejected, generation: state.generation + 1 } }
				: result
		},
		caughtBy: /rejection changed state/,
		useTable: false,
	},
	"settle-ignored-after-dispose": {
		step: (state, event) =>
			event.tag === "askSettled" && state.latches.disposed ? { ok: state } : nextRunState(state, event),
		caughtBy: /missing event-source interleavings between state changes: dispose->ask$/,
		useTable: false,
	},
	"mutates-its-state": {
		step: (state, event) => {
			if (event.tag === "abortRequested") state.latches.abort = true
			return nextRunState(state, event)
		},
		caughtBy: /abortRequested mutated its state/,
		useTable: false,
	},
	"adds-undefined-approval-id": {
		step: (state, event) => {
			if (event.tag === "askStarted" && event.ask.tag === "approval" && !("approvalId" in event.ask)) {
				event.ask.approvalId = undefined
			}
			return nextRunState(state, event)
		},
		caughtBy: /askStarted mutated its event/,
		useTable: false,
	},
	"ask-after-abort-at-ask-cap": {
		step: (state, event) =>
			event.tag === "askStarted" &&
			state.latches.abort &&
			state.ask.tag !== "none" &&
			state.ask.askTs === MAX_ASK_TS
				? { ok: { ...state, ask: event.ask } }
				: nextRunState(state, event),
		caughtBy: differsFor("askStarted"),
		useTable: true,
	},
	"settled-accept-rejected-with-tool-used-at-marker-1": {
		step: (state, event) =>
			event.tag === "completionAccepted" &&
			event.askTs === 1 &&
			state.lastCompletionAskTs === 1 &&
			state.turn.toolUsed &&
			state.ask.tag === "none"
				? { rejected: state }
				: nextRunState(state, event),
		caughtBy: differsFor("completionAccepted"),
		useTable: true,
	},
	"mutates-its-event": {
		step: (state, event) => {
			if (event.tag === "askSettled" && state.ask.tag !== "none") event.askTs = state.ask.askTs
			return nextRunState(state, event)
		},
		caughtBy: /askSettled mutated its event/,
		useTable: false,
	},
	"returns-both": {
		step: (state, event) => {
			const result = nextRunState(state, event)
			return event.tag === "streamEnded" && "ok" in result ? { ok: result.ok, rejected: state } : result
		},
		caughtBy: /returned both ok and rejected/,
		useTable: false,
	},
	"returns-nothing": {
		step: (state, event) => (event.tag === "streamEnded" ? undefined : nextRunState(state, event)),
		caughtBy: /returned neither/,
		useTable: false,
	},
	"throws-on-stale-settle": {
		step: (state, event) => {
			if (event.tag === "askSettled" && state.ask.tag !== "none" && state.ask.askTs !== event.askTs) {
				throw new Error("stale settle")
			}
			return nextRunState(state, event)
		},
		caughtBy: /threw/,
		useTable: false,
	},
}

function runUnsafeKernels(): void {
	for (const [name, { step, caughtBy, useTable, allTurnStates = false }] of Object.entries(unsafeKernels)) {
		const options = { step, useTable, maxDepth: MAX_DEPTH, maxStates: MAX_STATES, allTurnStates }
		assert.throws(() => runModelCheck(options), caughtBy, `unsafe kernel not caught as expected: ${name}`)
	}
}

function runBoundSelfTests(): void {
	const base = { step: nextRunState, useTable: true, maxDepth: MAX_DEPTH, maxStates: MAX_STATES, allTurnStates: true }
	assert.throws(() => runModelCheck({ ...base, maxDepth: 3 }), /unseen successor/)
	assert.throws(() => runModelCheck({ ...base, maxStates: 50 }), /state budget/)
}

function runRepresentativeScenarios(): void {
	const running = nextRunState(structuredClone(initialRunState), { tag: "initialized" })
	assert.ok("ok" in running)
	const asked = nextRunState(running.ok, { tag: "askStarted", ask: { tag: "approval", askTs: 1 } })
	assert.ok("ok" in asked)
	const aborted = nextRunState(asked.ok, { tag: "abortRequested", abandoned: false })
	assert.ok("ok" in aborted)
	assert.ok("rejected" in nextRunState(aborted.ok, { tag: "askStarted", ask: { tag: "other", askTs: 2 } }))
	assert.deepEqual(nextRunState(asked.ok, { tag: "askSettled", askTs: 2 }), { ok: asked.ok })
}

function checkReplacementCoverage(): void {
	const options = {
		step: nextRunState,
		useTable: true,
		maxDepth: MAX_DEPTH,
		maxStates: MAX_STATES,
		allTurnStates: true,
	}
	for (const first of Object.values(askBuilders)) {
		for (const second of Object.values(askBuilders)) {
			for (const settleFirst of [false, true]) {
				let state = initialState()
				const trace: TraceStep[] = [{ action: "initial", source: "initial", state }]
				const send = (event: RunEvent) => {
					const modelEvent = { name: event.tag, source: "ask" as const, event }
					const applied = apply(options, state, modelEvent)
					assert.deepEqual(applied.problems, [])
					assert.ok(applied.accepted)
					state = applied.next
					trace.push({ action: event.tag, source: "ask", state, event })
				}
				send({ tag: "initialized" })
				send({ tag: "askStarted", ask: first(1) })
				if (settleFirst) send({ tag: "askSettled", askTs: 1 })
				send({ tag: "askStarted", ask: second(2) })
				const isStale = () => eventsFor(state, trace).some((event) => event.name === "askSettledStale(1)")
				assert.equal(isStale(), !settleFirst, "only a replaced pending ask counts as stale coverage")
				const newest = structuredClone(state.run.ask)
				send({ tag: "askSettled", askTs: 1 })
				assert.deepEqual(state.run.ask, newest, "settling an older ask must preserve the newest ask")
				assert.equal(isStale(), false, "a replaced ask exits only once")
			}
		}
	}
}

function checkSourceEdgeCoverage(): void {
	for (const incomingFirst of [false, true]) {
		const edges = new SourceEdges()
		const initialized = nextRunState(structuredClone(initialRunState), { tag: "initialized" })
		assert.ok("ok" in initialized)
		const ask: RunEvent = { tag: "askStarted", ask: { tag: "approval", askTs: 1 } }
		const cancel: RunEvent = { tag: "reasonSet", reason: "user_cancelled" }
		const paths = [
			[ask, cancel],
			[cancel, ask],
		]
		let join: RunState | undefined
		const recordIncoming = () => {
			for (const path of paths) {
				let state: RunState = initialized.ok
				for (const event of path) {
					const result = nextRunState(state, event)
					assert.ok("ok" in result)
					edges.record(canonical(state), canonical(result.ok), event.tag === "askStarted" ? "ask" : "cancel")
					state = result.ok
				}
				if (join) assert.deepEqual(state, join)
				join = state
			}
		}
		// Build the join before recording its edges, so both insertion orders use real states.
		const first = nextRunState(initialized.ok, ask)
		assert.ok("ok" in first)
		const second = nextRunState(first.ok, cancel)
		assert.ok("ok" in second)
		const stream = nextRunState(second.ok, { tag: "streamStarted" })
		assert.ok("ok" in stream)
		if (incomingFirst) recordIncoming()
		edges.record(canonical(second.ok), canonical(stream.ok), "stream")
		if (!incomingFirst) recordIncoming()
		assert.ok(edges.pairs().has("ask->stream"))
		assert.ok(edges.pairs().has("cancel->stream"))
		edges.record(canonical(second.ok), canonical(second.ok), "dispose")
		assert.ok(!edges.pairs().has("dispose->stream"), "a no-op must not contribute an incoming source")
	}
}

assertKernelHandlesTableEvents()
runRepresentativeScenarios()
checkReplacementCoverage()
checkSourceEdgeCoverage()
const { states, deepest } = runModelCheck({
	step: nextRunState,
	useTable: true,
	maxDepth: MAX_DEPTH,
	maxStates: MAX_STATES,
	allTurnStates: true,
})
runUnsafeKernels()
runBoundSelfTests()
console.log(
	`Run-state kernel model check passed: ${states} reachable states, ${expectedActions.length}/${expectedActions.length} actions reachable, ${guardClauses.length}/${guardClauses.length} guard clauses isolated, ${Object.keys(semanticWitnesses).length}/${Object.keys(semanticWitnesses).length} witnesses reached, ${eventSources.length * (eventSources.length - 1)} source interleavings, ${Object.keys(unsafeKernels).length} unsafe kernels caught, fixed point at depth ${deepest} (bound ${MAX_DEPTH}), generations <= ${MAX_GENERATION}, asks <= ${MAX_ASK_TS}`,
)
