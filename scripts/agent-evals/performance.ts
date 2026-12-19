import { inputAccountingSchema, hostPerformanceSchema, type PerformanceMetrics } from "@roo-code/types"
export { inputAccountingSchema, hostPerformanceSchema, performanceMetricsSchema } from "@roo-code/types"
export type { InputAccounting, HostPerformance, PerformanceMetrics } from "@roo-code/types"
import type { Measured } from "./trace.ts"
import type { CodingRunMetrics } from "./coding-metrics.ts"
import { pairedNumericDiffs, successRate } from "./coding-stats.ts"

export const PERFORMANCE_VERSION = 1
export const unavailable = (reason: string): Measured<number> => ({ available: false, reason })
export const observed = (value: number): Measured<number> =>
	Number.isFinite(value) && value >= 0 ? { available: true, value } : unavailable("invalidMeasurement")

// EvalPerformance.AvailableMeansMeasured: defaults and absent provider fields cannot supply cache measurements.
export function normalizeInput(value: unknown): {
	total: Measured<number>
	uncached: Measured<number>
	reads: Measured<number>
	writes: Measured<number>
} {
	const parsed = inputAccountingSchema.safeParse(value)
	const missing = unavailable("inputAccountingNotReported")
	if (!parsed.success) return { total: missing, uncached: missing, reads: missing, writes: missing }
	const { input, reads, writes, semantics } = parsed.data
	if (semantics === "unknown") {
		const unknown = unavailable("unknownInputSemantics")
		return { total: unknown, uncached: unknown, reads: unknown, writes: observed(writes) }
	}
	const total = semantics === "inclusive" ? input : input + reads + writes
	if (!Number.isSafeInteger(total) || reads + writes > total)
		return { total: missing, uncached: missing, reads: missing, writes: missing }
	return {
		total: observed(total),
		uncached: observed(total - reads),
		reads: observed(reads),
		writes: observed(writes),
	}
}

const observedDelta = (value: number): Measured<number> =>
	Number.isFinite(value) ? { available: true, value } : unavailable("invalidDelta")

export function emptyPerformance(): PerformanceMetrics {
	return {
		version: PERFORMANCE_VERSION,
		identity: "task-performance-v1",
		taskMs: unavailable("taskIntervalNotReported"),
		phases: {
			setupMs: unavailable("phaseNotReported"),
			taskStartMs: unavailable("phaseNotReported"),
			usageDrainMs: unavailable("phaseNotReported"),
			teardownMs: unavailable("phaseNotReported"),
			gradingMs: unavailable("phaseNotReported"),
		},
		logicalRequests: unavailable("traceMissing"),
		totalInput: unavailable("inputAccountingNotReported"),
		uncachedInput: unavailable("inputAccountingNotReported"),
		cacheReads: unavailable("inputAccountingNotReported"),
		cacheWrites: unavailable("inputAccountingNotReported"),
		condensationAttempts: unavailable("condensationStartNotReported"),
		condensationManual: unavailable("condensationStartNotReported"),
		condensationAutomatic: unavailable("condensationStartNotReported"),
		condensations: unavailable("condensationEventsNotReported"),
		condensationFailures: unavailable("condensationEventsNotReported"),
		hostCpuMs: unavailable("hostCollectorNotReported"),
		hostPeakRssBytes: unavailable("hostCollectorNotReported"),
		renderMs: unavailable("requiresReplaySuite"),
		updateLatencyMs: unavailable("requiresReplaySuite"),
		rendererHeapBytes: unavailable("requiresReplaySuite"),
	}
}

export function sumMeasurements(values: readonly Measured<number>[]): Measured<number> {
	if (!values.length) return unavailable("noSamples")
	let total = 0
	for (const value of values) {
		if (!value.available) return unavailable(value.reason)
		if (!Number.isFinite(value.value) || value.value < 0) return unavailable("invalidMeasurement")
		total += value.value
	}
	return observed(total)
}

export const metricNames = [
	"taskMs",
	"logicalRequests",
	"uncachedInput",
	"condensationAttempts",
	"condensationManual",
	"condensationAutomatic",
	"condensations",
	"condensationFailures",
	"hostCpuMs",
	"hostPeakRssBytes",
	"renderMs",
	"updateLatencyMs",
	"rendererHeapBytes",
] as const

function aggregate(runs: readonly CodingRunMetrics[]) {
	const read = (name: keyof Pick<PerformanceMetrics, (typeof metricNames)[number] | "cacheReads" | "totalInput">) =>
		sumMeasurements(runs.map((run) => run.performance?.[name] ?? unavailable("historicalMetricMissing")))
	const successes = runs.filter((run) => run.outcome.outcome === "correct").length
	const requests = read("logicalRequests")
	const reads = read("cacheReads")
	const total = read("totalInput")
	return {
		successRate: successRate(runs.map((run) => run.outcome.outcome)),
		// EvalPerformance.FailedWorkIncluded: every attempt contributes to the numerator.
		requestsPerSuccess:
			successes && requests.available
				? observed(requests.value / successes)
				: unavailable("noCorrectRunsOrIncompleteRequests"),
		cacheHitRatio:
			reads.available && total.available && total.value > 0 && reads.value <= total.value
				? observed(reads.value / total.value)
				: unavailable("noInputOrIncompleteAccounting"),
	}
}

export function comparePerformance(
	baseline: readonly CodingRunMetrics[],
	candidate: readonly CodingRunMetrics[],
	compatible: boolean,
) {
	const identities = new Set([...baseline, ...candidate].map((run) => run.performance?.identity))
	const valid =
		compatible && baseline.length > 0 && candidate.length > 0 && identities.size === 1 && !identities.has(undefined)
	const key = (run: CodingRunMetrics) => JSON.stringify([run.fixtureName, run.repIndex])
	const candidates = new Map(candidate.map((run) => [key(run), run]))
	if (new Set(baseline.map(key)).size !== baseline.length || candidates.size !== candidate.length)
		throw new Error("Duplicate performance repetition")
	const samePlan = baseline.length === candidate.length && baseline.every((run) => candidates.has(key(run)))
	const comparable = valid && samePlan
	const deltas = metricNames.map((metric) => {
		const pairs = baseline.map((run) => ({ baseline: run, candidate: candidates.get(key(run)) }))
		const read = (run: CodingRunMetrics | undefined) => {
			const value = run?.performance?.[metric]
			return comparable && value?.available && Number.isFinite(value.value) && value.value >= 0
				? value.value
				: undefined
		}
		const bothCorrect = pairs.filter(
			({ baseline: a, candidate: b }) => a.outcome.outcome === "correct" && b?.outcome.outcome === "correct",
		)
		const diff = pairedNumericDiffs(
			pairs.map(({ baseline: a }) => read(a)),
			pairs.map(({ candidate: b }) => read(b)),
		)
		const complete = comparable && diff.pairs.length === baseline.length
		const correctDiff = pairedNumericDiffs(
			bothCorrect.map(({ baseline: a }) => read(a)),
			bothCorrect.map(({ candidate: b }) => read(b)),
		)
		const correctComplete = comparable && correctDiff.pairs.length === bothCorrect.length
		const sideMean = (runs: readonly CodingRunMetrics[]) => {
			const total = sumMeasurements(
				runs.map((run) => run.performance?.[metric] ?? unavailable("historicalMetricMissing")),
			)
			return total.available ? observed(total.value / runs.length) : total
		}
		const meanBase = diff.pairs.length
			? diff.pairs.reduce((sum, pair) => sum + pair.baseline, 0) / diff.pairs.length
			: 0
		return {
			metric,
			...diff,
			baseline: sideMean(baseline),
			candidate: sideMean(candidate),
			meanDelta: complete ? diff.meanDelta : undefined,
			standardError: complete ? diff.standardError : undefined,
			complete,
			percentDelta:
				complete && meanBase > 0 && diff.meanDelta !== undefined
					? observedDelta((100 * diff.meanDelta) / meanBase)
					: unavailable("zeroBaselineOrMissingPairs"),
			bothCorrect: {
				...correctDiff,
				meanDelta: correctComplete ? correctDiff.meanDelta : undefined,
				standardError: correctComplete ? correctDiff.standardError : undefined,
			},
		}
	})
	return {
		version: PERFORMANCE_VERSION,
		comparable,
		reason: comparable ? undefined : "incompatibleIdentityOrPlan",
		baseline: aggregate(baseline),
		candidate: aggregate(candidate),
		deltas,
	}
}

const cell = (value: Measured<number>) =>
	value.available ? value.value.toPrecision(5) : `unavailable (${value.reason})`
export function renderPerformance(
	baseline: readonly CodingRunMetrics[],
	candidate: readonly CodingRunMetrics[],
	compatible: boolean,
): string {
	const report = comparePerformance(baseline, candidate, compatible)
	const lines = [
		"## Performance (advisory)",
		"",
		"Task time excludes setup, grading, usage drain, and teardown. Request totals include failed attempts.",
		"",
		`Comparable: ${report.comparable}${report.reason ? ` (${report.reason})` : ""}.`,
		"",
		"| Metric | Baseline | Candidate |",
		"| --- | --- | --- |",
		`| Requests per correct task | ${cell(report.baseline.requestsPerSuccess)} | ${cell(report.candidate.requestsPerSuccess)} |`,
		`| Token-weighted cache hit ratio | ${cell(report.baseline.cacheHitRatio)} | ${cell(report.candidate.cacheHitRatio)} |`,
		`| Correct tasks | ${report.baseline.successRate.successes}/${report.baseline.successRate.total} | ${report.candidate.successRate.successes}/${report.candidate.successRate.total} |`,
		"",
		"| Metric | Baseline mean | Candidate mean | Measured pairs | Delta (candidate minus baseline) | SE | Delta % | Both-correct delta |",
		"| --- | --- | --- | --- | --- | --- | --- | --- |",
	]
	for (const row of report.deltas)
		lines.push(
			`| ${row.metric} | ${cell(row.baseline)} | ${cell(row.candidate)} | ${row.pairs.length} | ${row.meanDelta ?? "unavailable"} | ${row.standardError ?? "unavailable"} | ${cell(row.percentDelta)} | ${row.bothCorrect.meanDelta ?? "unavailable"} |`,
		)
	lines.push(
		"",
		"CPU uses milliseconds. RSS and heap use bytes. Render and update latency use milliseconds. Other metrics use counts.",
		"Incomplete metrics have no aggregate delta. Both-correct deltas describe only that subset. A lower success rate prevents an improvement claim.",
		"Missing values stay unavailable. Replay measurements do not establish live task success or provider cache performance.",
		"",
	)
	return lines.join("\n")
}
