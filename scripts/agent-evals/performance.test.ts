import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
	comparePerformance,
	emptyPerformance,
	normalizeInput,
	observed,
	performanceMetricsSchema,
	renderPerformance,
	unavailable,
} from "./performance.ts"
import { buildRunMetrics } from "./coding-metrics.ts"
import { createHostSampler } from "./performance-sampler.ts"

function run(repIndex: number, correct: boolean, requests: number) {
	const metrics = buildRunMetrics({
		fixtureName: "test",
		repIndex,
		outcome: { outcome: correct ? "correct" : "incorrect", reason: "test" },
		modelIdentifier: { available: false, reason: "test" },
	})
	metrics.performance = {
		...emptyPerformance(),
		logicalRequests: observed(requests),
		taskMs: observed(100 + requests),
	}
	return metrics
}

describe("performance invariants", () => {
	it("normalizes inclusive and exclusive provider counters without double-counting reads", () => {
		for (const [semantics, input] of [
			["inclusive", 100],
			["exclusive", 40],
		] as const) {
			const result = normalizeInput({ version: 1, semantics, input, reads: 50, writes: 10 })
			assert.deepEqual(result.total, observed(100))
			assert.deepEqual(result.uncached, observed(50))
		}
	})
	it("AvailableMeansMeasured: missing, invalid, and reported zero stay distinct across the input domain", () => {
		for (const input of [0, 1, 100])
			for (const reads of [undefined, -1, 0, 1, 101, NaN])
				for (const writes of [undefined, 0, 1]) {
					const value = normalizeInput({ version: 1, semantics: "inclusive", input, reads, writes })
					const valid =
						typeof reads === "number" &&
						Number.isSafeInteger(reads) &&
						reads >= 0 &&
						writes !== undefined &&
						reads + writes <= input
					assert.equal(value.total.available, valid)
					if (value.total.available) assert.equal(value.total.value, input)
				}
	})
	it("FailedWorkIncluded: all failed-attempt requests contribute to requests per success", () => {
		for (const failedRequests of [0, 1, 10]) {
			const runs = [run(0, true, 2), run(1, false, failedRequests)]
			assert.deepEqual(
				comparePerformance(runs, runs, true).baseline.requestsPerSuccess,
				observed(2 + failedRequests),
			)
			const failed = [run(0, false, 1)]
			assert.equal(comparePerformance(failed, failed, true).baseline.requestsPerSuccess.available, false)
		}
	})
	it("ComparableMeansCompatible: missing identities, different plans, and incompatible pins suppress deltas", () => {
		const a = run(0, true, 2)
		for (const compatible of [false, true]) {
			for (const identity of [undefined, "different", "task-performance-v1"]) {
				const b = run(0, true, 3)
				if (identity === undefined) delete b.performance
				else b.performance!.identity = identity
				const result = comparePerformance([a], [b], compatible)
				const expected = compatible && identity === "task-performance-v1"
				assert.equal(result.comparable, expected)
				assert.equal(result.deltas[0]!.meanDelta !== undefined, expected)
			}
		}
		assert.equal(comparePerformance([a], [run(1, true, 2)], true).comparable, false)
	})
	it("pairs by fixture and repetition and exposes a known regression", () => {
		const baseline = [run(0, true, 1), run(1, false, 2)]
		const candidate = [run(1, false, 12), run(0, true, 11)]
		const report = comparePerformance(baseline, candidate, true)
		assert.equal(report.deltas[0]!.meanDelta, 10)
		assert.equal(report.deltas[0]!.bothCorrect.meanDelta, 10)
		assert.match(renderPerformance(baseline, candidate, true), /taskMs.*10/)
	})
	it("does not average ratios or discard an incomplete failed attempt", () => {
		const a = run(0, true, 2),
			b = run(1, false, 3)
		a.performance!.totalInput = observed(100)
		a.performance!.cacheReads = observed(80)
		b.performance!.totalInput = observed(900)
		b.performance!.cacheReads = observed(0)
		assert.deepEqual(comparePerformance([a, b], [a, b], true).baseline.cacheHitRatio, observed(0.08))
		b.performance!.logicalRequests = unavailable("missing")
		assert.equal(comparePerformance([a, b], [a, b], true).baseline.requestsPerSuccess.available, false)
	})
	it("rejects invalid serialized measurements and preserves old absent metrics", () => {
		assert.equal(performanceMetricsSchema.safeParse(emptyPerformance()).success, true)
		for (const value of [-1, NaN, Infinity])
			assert.equal(
				performanceMetricsSchema.safeParse({ ...emptyPerformance(), taskMs: { available: true, value } })
					.success,
				false,
			)
		const old = run(0, true, 1)
		delete old.performance
		assert.match(renderPerformance([old], [old], true), /unavailable/)
	})
	it("FrozenTerminal: later samples cannot change CPU or RSS at the terminal boundary", () => {
		let tick = 0
		const sampler = createHostSampler(() => ({
			now: tick,
			cpu: { user: tick * 1000, system: tick * 500 },
			rss: 1000 + tick,
		}))
		tick = 2
		sampler.sample()
		tick = 4
		const result = sampler.stop("task", "completionMessage", 50)
		tick = 10
		sampler.sample()
		assert.equal(result.cpuUserMs, 4)
		assert.equal(result.cpuSystemMs, 2)
		assert.equal(result.peakRssBytes, 1004)
		assert.equal(result.durationMs, 4)
		assert.throws(() => sampler.stop("task", "completionMessage", 50), /already stopped/)
	})
})

it("does not report an aggregate delta when an attempt lacks the metric", () => {
	const baseline = [run(0, true, 1), run(1, false, 2)]
	const candidate = [run(0, true, 2), run(1, false, 3)]
	candidate[1]!.performance!.taskMs = unavailable("missingFailedAttempt")
	const diff = comparePerformance(baseline, candidate, true).deltas[0]!
	assert.equal(diff.meanDelta, undefined)
	assert.equal(diff.complete, false)
	assert.equal(diff.pairs.length, 1)
	assert.match(renderPerformance(baseline, candidate, true), /missingFailedAttempt/)
})

it("ValidMeasurementsAvailable: keeps negative improvement percentages available", () => {
	const report = comparePerformance([run(0, true, 2)], [run(0, true, 1)], true)
	const percent = report.deltas[0]!.percentDelta
	assert.equal(percent.available, true)
	if (percent.available) assert.ok(percent.value < 0)
})

it("withholds an incomplete both-correct aggregate but ignores missing excluded failures", () => {
	const a = [run(0, true, 1), run(1, true, 1), run(2, false, 1)]
	const b = [run(0, true, 1), run(1, true, 1), run(2, false, 1)]
	for (const row of a) row.performance!.hostCpuMs = observed(10)
	b[0]!.performance!.hostCpuMs = observed(5)
	const delta = () => comparePerformance(a, b, true).deltas.find((row) => row.metric === "hostCpuMs")!
	assert.equal(delta().bothCorrect.meanDelta, undefined)
	b[1]!.performance!.hostCpuMs = observed(5)
	assert.equal(delta().bothCorrect.meanDelta, -5)
	assert.equal(delta().meanDelta, undefined)
})

it("pairs distinct fixtures that share repetition numbers", () => {
	const a = run(0, true, 1),
		b = run(0, true, 2),
		c = run(0, true, 12),
		d = run(0, true, 21)
	b.fixtureName = c.fixtureName = "other"
	assert.deepEqual(comparePerformance([a, b], [c, d], true).deltas[0]!.pairs, [
		{ baseline: 101, candidate: 121, delta: 20 },
		{ baseline: 102, candidate: 112, delta: 10 },
	])
})
