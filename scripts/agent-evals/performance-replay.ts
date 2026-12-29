import { performanceReplaySchema, type PerformanceReplay, type PerformancePlan } from "@roo-code/types"
import { pairedNumericDiffs } from "./coding-stats.ts"

const metrics = [
	"updateLatencyMs",
	"layoutMs",
	"styleMs",
	"scriptMs",
	"heapUsedBytes",
	"cpuUserMs",
	"cpuSystemMs",
	"peakRssBytes",
	"reactRenderMs",
	"rendererPeakHeapBytes",
] as const
export function compareReplaySamples(inputs: readonly unknown[], plan?: PerformancePlan) {
	const rows = inputs.map((input) => performanceReplaySchema.parse(input))
	if (!rows.length) throw new Error("No performance samples")
	if (plan) {
		if (
			rows.length !== plan.workloads.length * plan.repetitions * 2 ||
			new Set(plan.workloads).size !== plan.workloads.length
		)
			throw new Error("Incomplete performance plan")
		if (
			rows.some(
				(row) =>
					row.generation !== plan.generation ||
					row.repeat >= plan.repetitions ||
					!plan.workloads.includes(row.workload),
			)
		)
			throw new Error("Foreign performance sample")
	}
	const comparisons = []
	for (const workload of new Set(rows.map((row) => row.workload))) {
		const select = (variant: string) =>
			rows
				.filter((row) => row.workload === workload && row.variant === variant)
				.sort((a, b) => a.repeat - b.repeat)
		const a = select("base"),
			b = select("candidate")
		if (a.length !== b.length || !a.length || a.some((row, i) => row.repeat !== b[i]?.repeat))
			throw new Error("Incomplete replay pair plan")
		if (
			new Set(a.map((row) => row.repeat)).size !== a.length ||
			new Set(b.map((row) => row.repeat)).size !== b.length
		)
			throw new Error("Duplicate replay pair")
		const identity = (row: PerformanceReplay) =>
			JSON.stringify([
				row.vscode,
				row.hardware,
				row.buildIdentity,
				row.generation,
				row.stages.loaded.react !== null,
				plan?.purpose === "overhead" ? "calibration" : row.samplingEnabled,
			])
		if (
			plan?.purpose === "overhead" &&
			(a.some((row) => row.samplingEnabled) || b.some((row) => !row.samplingEnabled))
		)
			throw new Error("Invalid overhead sampling plan")
		if (new Set([...a, ...b].map(identity)).size !== 1) throw new Error("Incompatible replay runner identities")
		for (const stage of ["empty", "loaded", "condensed", "switched", "streamed"] as const)
			for (const metric of metrics) {
				const read = (row: PerformanceReplay) => {
					if (metric === "peakRssBytes" && !row.samplingEnabled) return undefined
					if (metric === "cpuUserMs" || metric === "cpuSystemMs" || metric === "peakRssBytes")
						return row.stages[`${stage}Host`][metric]
					if (metric === "rendererPeakHeapBytes")
						return row.stages[stage].rendererPeakHeap.peakBytes ?? undefined
					if (metric === "reactRenderMs") return row.stages[stage].react?.durationMs
					return row.stages[stage][metric] ?? undefined
				}
				const diff = pairedNumericDiffs(a.map(read), b.map(read))
				const complete = diff.pairs.length === a.length
				const meanBase = diff.pairs.length
					? diff.pairs.reduce((sum, pair) => sum + pair.baseline, 0) / diff.pairs.length
					: 0
				comparisons.push({
					workload,
					stage,
					metric,
					...diff,
					meanDelta: complete ? diff.meanDelta : undefined,
					standardError: complete ? diff.standardError : undefined,
					percentDelta:
						complete && meanBase > 0 && diff.meanDelta !== undefined
							? (100 * diff.meanDelta) / meanBase
							: null,
				})
			}
	}
	return { version: 1 as const, purpose: plan?.purpose ?? "regression", rows, comparisons }
}

export function renderReplayReport(report: ReturnType<typeof compareReplaySamples>): string {
	const lines = [
		report.purpose === "overhead" ? "# Performance instrumentation overhead" : "# Performance replay comparison",
		"",
		"Results are advisory. Replay does not measure live model correctness or provider caches.",
		"",
		"Update latency includes host messaging and the test handshake through two browser frames. Heap is sampled without forced GC.",
		"",
		"| Workload | Stage | Metric | Pairs | Mean delta | SE | Delta % |",
		"| --- | --- | --- | --- | --- | --- | --- |",
	]
	for (const row of report.comparisons)
		lines.push(
			`| ${row.workload} | ${row.stage} | ${row.metric} | ${row.pairs.length} | ${row.meanDelta ?? "unavailable"} | ${row.standardError ?? "unavailable"} | ${row.percentDelta ?? "unavailable"} |`,
		)
	lines.push(
		"",
		"Durations use milliseconds. Memory uses bytes. SE is descriptive and does not establish significance.",
		"",
	)
	return lines.join("\n")
}
