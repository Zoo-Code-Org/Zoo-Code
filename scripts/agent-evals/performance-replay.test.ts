import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { compareReplaySamples, renderReplayReport } from "./performance-replay.ts"

function sample(variant: "base" | "candidate", repeat: number) {
	const stage = () => ({
		updateLatencyMs: 100,
		heapUsedBytes: 1000,
		rendererPeakHeap: { peakBytes: 1000, samples: 2, intervalMs: 50 },
		layoutMs: 1,
		styleMs: 1,
		scriptMs: 2,
		react: null,
	})
	const host = () => ({
		scope: "extension-host-process",
		pid: 42,
		cpuUserMs: variant === "base" ? 1 : 11,
		cpuSystemMs: 1,
		peakRssBytes: 1000,
		samples: 2,
		sampleIntervalMs: 50,
	})
	return {
		mode: "performance-replay-v1",
		generation: "test",
		buildIdentity: "test",
		samplingEnabled: true,
		variant,
		repeat,
		workload: "repeated",
		vscode: "1.100.0",
		hardware: { cpus: "test", cores: 1, memoryBytes: 1000, platform: "linux", arch: "x64" },
		stages: {
			empty: stage(),
			condensed: stage(),
			streamed: stage(),
			condensedHost: host(),
			streamedHost: host(),
			loaded: stage(),
			switched: stage(),
			emptyHost: host(),
			loadedHost: host(),
			switchedHost: host(),
		},
	}
}
const plan = {
	purpose: "regression" as const,
	version: 1 as const,
	generation: "test",
	repetitions: 2,
	workloads: ["repeated" as const],
}
const samples = () => [sample("base", 0), sample("base", 1), sample("candidate", 1), sample("candidate", 0)]

describe("replay comparisons", () => {
	it("accepts a complete plan, pairs by index, and exposes a CPU regression", () => {
		const report = compareReplaySamples(samples(), plan)
		const cpu = report.comparisons.find((row) => row.stage === "loaded" && row.metric === "cpuUserMs")
		assert.equal(cpu?.meanDelta, 10)
		assert.equal(cpu?.standardError, 0)
		assert.match(renderReplayReport(report), /cpuUserMs.*10/)
	})
	it("rejects incomplete, duplicate, and foreign generations", () => {
		assert.throws(() => compareReplaySamples(samples().slice(1), plan), /Incomplete/)
		assert.throws(
			() =>
				compareReplaySamples([
					sample("base", 0),
					sample("base", 0),
					sample("candidate", 0),
					sample("candidate", 0),
				]),
			/Duplicate/,
		)
		assert.throws(() => compareReplaySamples(samples(), { ...plan, generation: "different" }), /Foreign/)
	})
	it("rejects invalid data and different runner identities", () => {
		for (const invalid of [-1, NaN, Infinity]) {
			const rows = samples()
			rows[0]!.stages.loaded.layoutMs = invalid
			assert.throws(() => compareReplaySamples(rows))
		}
		const rows = samples()
		rows[0]!.hardware.cores = 2
		assert.throws(() => compareReplaySamples(rows), /Incompatible/)
		assert.throws(() => compareReplaySamples([{ ...sample("base", 0), mode: "heap-diagnostic" }]))
	})
	it("does not invent React measurements in normal production builds", () => {
		const report = compareReplaySamples(samples())
		assert.equal(report.comparisons.find((row) => row.metric === "reactRenderMs")?.meanDelta, undefined)
	})

	it("keeps sampling calibration separate from normal regression comparisons", () => {
		const rows = samples()
		for (const row of rows) row.samplingEnabled = row.variant === "candidate"
		assert.throws(() => compareReplaySamples(rows, plan), /Incompatible/)
		const report = compareReplaySamples(rows, { ...plan, purpose: "overhead" })
		assert.equal(report.purpose, "overhead")
		assert.equal(report.comparisons.find((row) => row.metric === "peakRssBytes")?.meanDelta, undefined)
		assert.match(renderReplayReport(report), /instrumentation overhead/)
	})
})

it("pairs interleaved workload samples within each workload", () => {
	const rows = samples().flatMap((row) => {
		const unique = structuredClone(row)
		unique.workload = "unique"
		unique.stages.loadedHost.cpuUserMs = row.variant === "base" ? 20 : 40
		return [row, unique]
	})
	const report = compareReplaySamples(rows, { ...plan, workloads: ["repeated", "unique"] })
	assert.deepEqual(
		report.comparisons
			.filter((row) => row.stage === "loaded" && row.metric === "cpuUserMs")
			.map((row) => ({ workload: row.workload, pairs: row.pairs, delta: row.meanDelta })),
		[
			{
				workload: "repeated",
				pairs: [
					{ baseline: 1, candidate: 11, delta: 10 },
					{ baseline: 1, candidate: 11, delta: 10 },
				],
				delta: 10,
			},
			{
				workload: "unique",
				pairs: [
					{ baseline: 20, candidate: 40, delta: 20 },
					{ baseline: 20, candidate: 40, delta: 20 },
				],
				delta: 20,
			},
		],
	)
})
