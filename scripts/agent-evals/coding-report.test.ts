import { emptyPerformance } from "./performance.ts"
import { CODING_FIXTURE_BUNDLES } from "./coding-fixtures.ts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { buildComparisonReport, renderMarkdownReport, type SideResult } from "./coding-report.ts"
import {
	invalidateSideArtifacts,
	type SideResultFile,
	publishComparisonReport,
	publishedComparisonGeneration,
	readPublishedComparisonReport,
	runComparison,
	validateSideResultFile,
	type SideArtifactRemover,
	type SideExecutor,
} from "./coding-compare.ts"
import { writeFileAtomic, writeJsonAtomic } from "./fs-atomic.ts"
import type { CodingRunMetrics } from "./coding-metrics.ts"
import { identityUnavailable, type AgentTrace } from "./trace.ts"
import type { SidePins } from "./coding-pins.ts"

const pins = (side: "baseline" | "candidate", commit: string, overrides: Partial<SidePins> = {}): SidePins => ({
	side,
	commit,
	suiteId: "coding-basic-v1",
	suiteDigest: "d1".repeat(32),
	settingsDigest: "d2".repeat(32),
	modelIdentifier: "qwen3.8-27b",
	graderVersion: "coding-grader-v2",
	graderImageDigest: `node:22-bookworm@sha256:${"e".repeat(64)}`,
	runnerEnvironment: { os: "linux", nodeVersion: "v22.23.1", vscodeTarget: "1.104.0" },
	...overrides,
})

const completeCost = (usd: number): CodingRunMetrics["cost"] => ({
	estimated: { available: true, usd, priceTableId: "t", priceTableDate: "d", cachePricing: "c" },
	providerReported: { available: false, reason: "none" },
	accountingComplete: true,
})

const metrics = (
	fixtureName: string,
	repIndex: number,
	outcome: CodingRunMetrics["outcome"]["outcome"],
	usd: number | undefined,
): CodingRunMetrics => ({
	fixtureName,
	repIndex,
	outcome: { outcome, reason: outcome },
	durationMs: 1_000 + repIndex,
	executionCode: "COMPLETED",
	stopReason: "taskCompleted",
	requests: { count: 0, promptSize: [], requestsMissingUsage: 0 },
	usage: { labels: { context: "extensionContextEstimate" } },
	toolCalls: { byTool: {}, totalAttempts: { available: false, reason: "none" }, totalFailures: 0, failureEvents: 0 },
	cost:
		usd === undefined
			? {
					estimated: { available: false, reason: "tokensInNotReported" },
					providerReported: { available: false, reason: "none" },
					accountingComplete: false,
				}
			: completeCost(usd),
	accounting: { status: "complete", reasons: [] },
	unavailableTelemetry: [],
})

const sideResult = (
	side: "baseline" | "candidate",
	commit: string,
	runs: CodingRunMetrics[],
	overrides?: Partial<SidePins>,
): SideResult => ({
	pins: pins(side, commit, overrides),
	runs: runs.map((metrics) => ({
		fixtureName: metrics.fixtureName,
		fixtureVersion: "1",
		repIndex: metrics.repIndex,
		outcome: metrics.outcome,
		metrics,
	})),
})

describe("comparison report", () => {
	it("builds a self-contained JSON report over all suite fixtures", () => {
		const baseline = sideResult("baseline", "a".repeat(40), [
			metrics("clamp-range", 0, "correct", 0.1),
			metrics("clamp-range", 1, "correct", 0.1),
			metrics("clamp-range", 2, "incorrect", 0.1),
		])
		const candidate = sideResult("candidate", "b".repeat(40), [
			metrics("clamp-range", 0, "correct", 0.05),
			metrics("clamp-range", 1, "timed-out", undefined),
			metrics("clamp-range", 2, "grading-failure", 0.05),
		])
		const report = buildComparisonReport({ baseline, candidate })
		assert.equal(report.reportVersion, 1)
		assert.equal(report.fixtures.length, 5)
		const row = report.fixtures.find((fixture) => fixture.fixtureName === "clamp-range")!
		assert.equal(row.baseline.successRate.successes, 2)
		assert.equal(row.candidate.successRate.successes, 1)
		assert.deepEqual([...row.candidate.outcomes].sort(), ["correct", "grading-failure", "timed-out"].sort())
		assert.equal(row.pairedOutcomes.pairs, 3)
		assert.ok(row.pairedDurations.pairs.length === 3)
		// Missing candidate cost on rep 1 is a missing pair, never zero.
		assert.equal(row.pairedCosts.missingPairs, 1)
		// The report serializes cleanly: a self-contained result.
		const parsed = JSON.parse(JSON.stringify(report)) as typeof report
		assert.equal(parsed.fixtures.length, report.fixtures.length)
		assert.equal(parsed.fixtures[0]?.pairedDurations.standardError, 0)
		assert.equal(parsed.fixtures[0]?.pairedCosts.standardError, 0)
		assert.ok((parsed.fixtures[0]?.pairedOutcomes.standardError ?? 0) > 0)
		const markdown = renderMarkdownReport(report)
		assert.match(markdown, /Outcome delta \(SE\)/)
		assert.match(markdown, /Duration delta ms \(SE\)/)
		assert.match(markdown, /Cost delta USD \(SE\)/)
		assert.ok(markdown.includes("-0.05000 (SE 0.000)"))
		assert.match(markdown, /unavailable/)
		assert.match(markdown, /sample standard error/)
	})

	it("pairs outcomes, duration and cost by repetition despite different input order", () => {
		const baseline = sideResult("baseline", "a".repeat(40), [
			metrics("clamp-range", 1, "correct", 2),
			metrics("clamp-range", 0, "incorrect", 1),
		])
		const candidate = sideResult("candidate", "b".repeat(40), [
			{ ...metrics("clamp-range", 0, "incorrect", 4), durationMs: 2000 },
			{ ...metrics("clamp-range", 1, "correct", 8), durationMs: 3000 },
		])
		const row = buildComparisonReport({ baseline, candidate }).fixtures[0]!
		assert.equal(row.pairedOutcomes.unchanged, 2)
		assert.equal(row.pairedOutcomes.improved, 0)
		assert.equal(row.pairedOutcomes.regressed, 0)
		assert.deepEqual(row.pairedDurations.pairs, [
			{ baseline: 1000, candidate: 2000, delta: 1000 },
			{ baseline: 1001, candidate: 3000, delta: 1999 },
		])
		assert.deepEqual(row.pairedCosts.pairs, [
			{ baseline: 1, candidate: 4, delta: 3 },
			{ baseline: 2, candidate: 8, delta: 6 },
		])
	})

	it("flags incompatible pairs when pinned inputs differ", () => {
		const baseline = sideResult("baseline", "a".repeat(40), [])
		const candidate = sideResult("candidate", "b".repeat(40), [], { modelIdentifier: "other-model" })
		const report = buildComparisonReport({ baseline, candidate })
		assert.equal(report.compatibility.compatible, false)
		assert.deepEqual(report.compatibility.differences, ["modelIdentifier"])
	})

	it("keeps grading failures out of the incorrect count and is unavailable with unknown attempt costs", () => {
		const baseline = sideResult("baseline", "a".repeat(40), [
			metrics("clamp-range", 0, "correct", 0.2),
			metrics("clamp-range", 1, "grading-failure", undefined),
			metrics("clamp-range", 2, "infrastructure-failure", undefined),
		])
		const report = buildComparisonReport({ baseline, candidate: sideResult("candidate", "b".repeat(40), []) })
		const summary = report.costSummary.baseline
		assert.equal(summary.correctRuns, 1)
		assert.equal(summary.excludedRuns, 2)
		// The failed attempts have unknown costs, so the total spend per
		// success is unknowable instead of merely smaller.
		assert.equal(summary.available, false)
		assert.equal(summary.reason, "failedAttemptCostIncomplete")
		assert.equal(report.partialDataPolicy, "excludeIncompleteFromAggregates-v1")
	})

	it("renders the Markdown report with required sections and no significance claim", () => {
		const baseline = sideResult("baseline", "a".repeat(40), [metrics("clamp-range", 0, "correct", 0.2)])
		const candidate = sideResult("candidate", "b".repeat(40), [metrics("clamp-range", 0, "incorrect", 0.3)])
		const report = buildComparisonReport({ baseline, candidate })
		const markdown = renderMarkdownReport(report)
		assert.match(markdown, /# Coding eval comparison: coding-basic-v1/)
		assert.match(markdown, /## Pinned inputs and compatibility/)
		assert.match(markdown, /Baseline commit/)
		assert.match(markdown, /## Method/)
		assert.match(markdown, /cannot show small improvements/)
		assert.match(markdown, /## Results per fixture/)
		assert.match(markdown, /## Cost per successful task/)
		// Each deterministic cost line is asserted on its own. An alternation
		// would pass when only one line matched.
		assert.ok(
			markdown.includes("- Baseline: $0.2000 over 1 correct run(s), 0 excluded"),
			`baseline cost line missing:\n${markdown}`,
		)
		assert.ok(
			markdown.includes("- Candidate: unavailable (noCorrectRuns; 0 excluded)"),
			`candidate cost line missing:\n${markdown}`,
		)
		assert.match(markdown, /## Per-run appendix/)
		assert.match(markdown, /baseline \| clamp-range \| 0 \| correct /)
	})

	it("marks an incompatible pair in the Markdown report", () => {
		const baseline = sideResult("baseline", "a".repeat(40), [])
		const candidate = sideResult("candidate", "b".repeat(40), [], { graderVersion: "coding-grader-v9" })
		const markdown = renderMarkdownReport(buildComparisonReport({ baseline, candidate }))
		assert.match(markdown, /Incompatible pair/)
		assert.match(markdown, /graderVersion/)
	})
})

describe("comparison orchestration", () => {
	it("runs both sides with the same repetition count and merges results", async () => {
		const requests: { side: string; repetitions: number }[] = []
		const executor: SideExecutor = {
			runSide: async (request) => {
				requests.push({ side: request.side, repetitions: request.repetitions })
				return request.side === "baseline"
					? sideResult("baseline", "a".repeat(40), [metrics("clamp-range", 0, "correct", 0.1)])
					: sideResult("candidate", "b".repeat(40), [metrics("clamp-range", 0, "correct", 0.2)])
			},
		}
		const report = await runComparison({
			baselineCommit: "a".repeat(40),
			candidateCommit: "b".repeat(40),
			repetitions: 2,
			executor,
		})
		assert.deepEqual(requests, [
			{ side: "baseline", repetitions: 2 },
			{ side: "candidate", repetitions: 2 },
		])
		assert.equal(report.compatibility.compatible, true)
		assert.equal(report.repetitions, 2)
		assert.equal(report.runs.filter((run) => run.side === "baseline").length, 1)
		assert.equal(report.runs.filter((run) => run.side === "candidate").length, 1)
	})

	it("defaults to three repetitions", async () => {
		const executor: SideExecutor = {
			runSide: async (request) => {
				assert.equal(request.repetitions, 3)
				return sideResult(request.side, "c".repeat(40), [])
			},
		}
		const report = await runComparison({
			baselineCommit: "a".repeat(40),
			candidateCommit: "b".repeat(40),
			executor,
		})
		assert.equal(report.repetitions, 3)
	})
})

describe("side result validation", () => {
	const validatedFile = (side: "baseline" | "candidate", commit: string, overrides: Record<string, unknown> = {}) =>
		JSON.parse(
			JSON.stringify({
				pins: pins(side, commit),
				runs: CODING_FIXTURE_BUNDLES.flatMap(({ fixture }) =>
					Array.from({ length: 3 }, (_, repIndex) => ({
						fixtureName: fixture.identity.name,
						repIndex,
						outcome: { outcome: "correct", reason: "correct" },
						metrics: metrics(fixture.identity.name, repIndex, "correct", 0.1),
					})),
				),
				...overrides,
			}),
		)

	it("validates optional performance metrics without rejecting historical rows", () => {
		const file = validatedFile("baseline", "a".repeat(40))
		assert.doesNotThrow(() => validateSideResultFile(file, "baseline", "a".repeat(40)))
		file.runs[0].metrics.performance = emptyPerformance()
		assert.doesNotThrow(() => validateSideResultFile(file, "baseline", "a".repeat(40)))
		file.runs[0].metrics.performance.taskMs = { available: true, value: -1 }
		assert.throws(() => validateSideResultFile(file, "baseline", "a".repeat(40)))
	})

	it("accepts a result that records exactly the expected side and commit", () => {
		const validated = validateSideResultFile(validatedFile("baseline", "a".repeat(40)), "baseline", "a".repeat(40))
		assert.equal(validated.pins.side, "baseline")
		assert.equal(validated.pins.commit, "a".repeat(40))
	})

	it("accepts a well-formed run with object metrics and keeps it", () => {
		const run = {
			fixtureName: "clamp-range",
			repIndex: 0,
			outcome: { outcome: "correct", reason: "correct" },
			metrics: metrics("clamp-range", 0, "correct", 0.1),
		}
		const validated = validateSideResultFile(validatedFile("baseline", "a".repeat(40)), "baseline", "a".repeat(40))
		assert.equal(validated.runs.length, CODING_FIXTURE_BUNDLES.length * 3)
		assert.deepEqual(validated.runs[0], run)
	})

	it("rejects a result that records the wrong side or a different commit", () => {
		assert.throws(
			() => validateSideResultFile(validatedFile("candidate", "a".repeat(40)), "baseline", "a".repeat(40)),
			/records side candidate instead of baseline/,
		)
		assert.throws(
			() => validateSideResultFile(validatedFile("baseline", "b".repeat(40)), "baseline", "a".repeat(40)),
			/records commit .* instead of/,
		)
	})

	it("rejects incomplete pins with the intended error", () => {
		for (const field of [
			"side",
			"commit",
			"suiteId",
			"suiteDigest",
			"settingsDigest",
			"modelIdentifier",
			"graderVersion",
			"graderImageDigest",
		]) {
			const file = validatedFile("baseline", "a".repeat(40))
			delete (file.pins as Record<string, unknown>)[field]
			assert.throws(
				() => validateSideResultFile(file, "baseline", "a".repeat(40)),
				new RegExp(`pins lack ${field}`),
			)
		}
		assert.throws(
			() =>
				validateSideResultFile(
					validatedFile("baseline", "a".repeat(40), { pins: { side: "baseline" } }),
					"baseline",
					"a".repeat(40),
				),
			/pins lack commit/,
		)
	})

	it("rejects incomplete runnerEnvironment pins", () => {
		const file = validatedFile("baseline", "a".repeat(40))
		delete (file.pins as Record<string, unknown>)["runnerEnvironment"]
		assert.throws(() => validateSideResultFile(file, "baseline", "a".repeat(40)), /pins lack runnerEnvironment/)
		const partial = validatedFile("baseline", "a".repeat(40))
		;(partial.pins as Record<string, unknown>)["runnerEnvironment"] = { os: "linux", nodeVersion: "v22" }
		assert.throws(
			() => validateSideResultFile(partial, "baseline", "a".repeat(40)),
			/runnerEnvironment lacks vscodeTarget/,
		)
	})

	it("rejects runs without object metrics", () => {
		assert.throws(
			() =>
				validateSideResultFile(
					validatedFile("baseline", "a".repeat(40), { runs: [{ fixtureName: "clamp-range", repIndex: 0 }] }),
					"baseline",
					"a".repeat(40),
				),
			/run lacks metrics/,
		)
		assert.throws(
			() =>
				validateSideResultFile(
					validatedFile("baseline", "a".repeat(40), { runs: ["nope"] }),
					"baseline",
					"a".repeat(40),
				),
			/run is not an object/,
		)
	})

	// ValuesSafe in EvalComparisonInputs: a JSON round trip turns NaN into null.
	it("accepts only well-formed values in every metric that the report reads", () => {
		const check = (change: Record<string, unknown>) => {
			const file = validatedFile("baseline", "a".repeat(40))
			Object.assign(file.runs[0].metrics, change)
			const parsed: unknown = JSON.parse(JSON.stringify(file))
			return () => validateSideResultFile(parsed, "baseline", "a".repeat(40))
		}
		const cost = (usd: unknown) => ({ cost: { accountingComplete: true, estimated: { available: true, usd } } })
		for (const valid of [{ durationMs: undefined }, { durationMs: 0 }, cost(0)]) assert.doesNotThrow(check(valid))
		const absent = check({ durationMs: undefined })()
		assert.equal(Object.hasOwn(absent.runs[0]!.metrics, "durationMs"), false)
		// JSON.parse reads 1e999 as Infinity.
		const infinite: unknown = JSON.parse("1e999")
		for (const value of [null, "5", -1, infinite, true, {}, []]) {
			assert.throws(check({ durationMs: value }), /invalid durationMs/, `duration ${String(value)}`)
			assert.throws(check(cost(value)), /invalid cost/, `usd ${String(value)}`)
		}
		for (const value of [
			undefined,
			null,
			{},
			{ accountingComplete: "false", estimated: { available: false } },
			{ accountingComplete: false },
			{ accountingComplete: false, estimated: { available: "true", usd: 1 } },
			{ accountingComplete: true, estimated: { available: false } },
			{ accountingComplete: true, estimated: { available: true } },
		])
			assert.throws(check({ cost: value }), /invalid cost/, JSON.stringify(value))
		for (const value of [
			undefined,
			null,
			"correct",
			{ outcome: "Correct", reason: "x" },
			{ outcome: "correct" },
			{ outcome: null, reason: "x" },
		])
			assert.throws(check({ outcome: value }), /invalid outcome/, JSON.stringify(value))
	})

	it("rejects missing shape with the intended error", () => {
		assert.throws(() => validateSideResultFile({ runs: [] }, "baseline", "a".repeat(40)), /has no pins/)
		assert.throws(() => validateSideResultFile(null, "baseline", "a".repeat(40)), /not a JSON object/)
		assert.throws(
			() => validateSideResultFile({ pins: pins("baseline", "a".repeat(40)) }, "baseline", "a".repeat(40)),
			/has no runs array/,
		)
	})
})

describe("comparison report publication", () => {
	const report = buildComparisonReport({
		baseline: sideResult("baseline", "a".repeat(40), [metrics("clamp-range", 0, "correct", 0.1)]),
		candidate: sideResult("candidate", "b".repeat(40), [metrics("clamp-range", 0, "correct", 0.2)]),
	})

	it("publishes the pair with a matching completion marker", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "report-publish-test-"))
		try {
			await publishComparisonReport(dir, report)
			const generation = await publishedComparisonGeneration(dir)
			assert.equal(generation, report.generatedAt)
			const json = JSON.parse(await fs.readFile(path.join(dir, "comparison-report.json"), "utf8")) as {
				generation?: string
			}
			assert.equal(json.generation, report.generatedAt)
			const markdown = await fs.readFile(path.join(dir, "comparison-report.md"), "utf8")
			assert.ok(markdown.includes(report.generatedAt))
			// The publication leaves no temp residue.
			assert.deepEqual((await fs.readdir(dir)).sort(), [
				"comparison-report.complete",
				"comparison-report.json",
				"comparison-report.md",
			])
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("replaces a prior report set and updates the marker to the new generation", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "report-publish-test-"))
		try {
			// An existing prior report set.
			await writeFileAtomic(path.join(dir, "comparison-report.json"), "old")
			await writeFileAtomic(path.join(dir, "comparison-report.md"), "old md")
			await writeFileAtomic(path.join(dir, "comparison-report.complete"), "2020-01-01T00:00:00.000Z\n")
			assert.equal(await publishedComparisonGeneration(dir), "2020-01-01T00:00:00.000Z")
			await publishComparisonReport(dir, report)
			assert.equal(await publishedComparisonGeneration(dir), report.generatedAt)
			const markdown = await fs.readFile(path.join(dir, "comparison-report.md"), "utf8")
			assert.ok(markdown.includes(report.generatedAt))
			assert.ok(!markdown.includes("old md"))
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("rolls the pair back when the Markdown publication fails", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "report-publish-test-"))
		try {
			// The Markdown target is a non-empty directory, so its atomic write
			// fails after the JSON publication.
			const markdownPath = path.join(dir, "comparison-report.md")
			await fs.mkdir(markdownPath)
			await fs.writeFile(path.join(markdownPath, "occupied"), "x")
			await assert.rejects(publishComparisonReport(dir, report))
			// The JSON and marker are rolled back. No mixed generation and no
			// temp residue remains.
			assert.equal(await publishedComparisonGeneration(dir), undefined)
			assert.equal(
				await fs.access(path.join(dir, "comparison-report.json")).then(
					() => true,
					() => false,
				),
				false,
			)
			assert.deepEqual(await fs.readdir(dir), ["comparison-report.md"])
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("treats a crash between publications as an incomplete generation", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "report-publish-test-"))
		try {
			// Both files exist, but the process died before the marker.
			await writeFileAtomic(path.join(dir, "comparison-report.json"), "partial")
			await writeFileAtomic(path.join(dir, "comparison-report.md"), "partial md")
			assert.equal(await publishedComparisonGeneration(dir), undefined)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
})

describe("comparison report consumption", () => {
	const report = buildComparisonReport({
		baseline: sideResult("baseline", "a".repeat(40), [metrics("clamp-range", 0, "correct", 0.1)]),
		candidate: sideResult("candidate", "b".repeat(40), [metrics("clamp-range", 0, "correct", 0.2)]),
	})

	it("reads back the report only when the marker matches both files", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "report-consume-test-"))
		try {
			await publishComparisonReport(dir, report)
			const read = await readPublishedComparisonReport(dir)
			assert.ok(read !== undefined)
			assert.equal(read.generatedAt, report.generatedAt)
			assert.equal(read.compatibility.compatible, report.compatibility.compatible)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("reports no publication when the marker is absent", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "report-consume-test-"))
		try {
			// Both report files exist, but the process died before the marker.
			await writeFileAtomic(path.join(dir, "comparison-report.json"), "{}")
			await writeFileAtomic(path.join(dir, "comparison-report.md"), "partial md")
			assert.equal(await readPublishedComparisonReport(dir), undefined)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("refuses a report whose generation differs from the marker", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "report-consume-test-"))
		try {
			await publishComparisonReport(dir, report)
			await writeFileAtomic(
				path.join(dir, "comparison-report.json"),
				JSON.stringify({ ...report, generation: "2020-01-01T00:00:00.000Z" }),
			)
			await assert.rejects(readPublishedComparisonReport(dir), /does not match the completion marker/)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("refuses a Markdown render that differs from the marker", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "report-consume-test-"))
		try {
			await publishComparisonReport(dir, report)
			await writeFileAtomic(path.join(dir, "comparison-report.md"), "stale render without the stamp")
			await assert.rejects(readPublishedComparisonReport(dir), /does not match the completion marker/)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("refuses a pair that lost its Markdown file", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "report-consume-test-"))
		try {
			await publishComparisonReport(dir, report)
			await fs.rm(path.join(dir, "comparison-report.md"))
			await assert.rejects(readPublishedComparisonReport(dir))
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
})

describe("side artifact invalidation", () => {
	it("removes stale side results and run records before a rerun", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "side-invalidate-test-"))
		try {
			await writeJsonAtomic(path.join(dir, "side-results.json"), { stale: true })
			const staleRecordDir = path.join(dir, "artifacts", "clamp-range-rep4")
			await fs.mkdir(staleRecordDir, { recursive: true })
			await writeJsonAtomic(path.join(staleRecordDir, "run-record.json"), { stale: true })
			await invalidateSideArtifacts(dir)
			assert.deepEqual(await fs.readdir(dir), [])
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("fails closed when the stale side result cannot be removed", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "side-invalidate-test-"))
		try {
			// The stale result path is a non-empty directory, so the removal
			// fails and the side must abort before any run executes.
			const stalePath = path.join(dir, "side-results.json")
			await fs.mkdir(stalePath)
			await fs.writeFile(path.join(stalePath, "occupied"), "x")
			await assert.rejects(invalidateSideArtifacts(dir))
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("removes the authoritative side result before the artifacts tree", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "side-invalidate-test-"))
		try {
			await writeJsonAtomic(path.join(dir, "side-results.json"), { stale: true })
			await fs.mkdir(path.join(dir, "artifacts", "clamp-range-rep4"), { recursive: true })
			const removed: string[] = []
			const remove: SideArtifactRemover = async (target, options) => {
				removed.push(path.relative(dir, target))
				await fs.rm(target, options)
			}
			await invalidateSideArtifacts(dir, remove)
			assert.deepEqual(removed, ["side-results.json", "artifacts"])
			assert.deepEqual(await fs.readdir(dir), [])
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("fails closed when artifact removal fails after the result is gone", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "side-invalidate-test-"))
		try {
			await writeJsonAtomic(path.join(dir, "side-results.json"), { stale: true })
			const remove: SideArtifactRemover = (target, options) =>
				target === path.join(dir, "artifacts")
					? Promise.reject(new Error("artifact removal blocked"))
					: fs.rm(target, options)
			await assert.rejects(invalidateSideArtifacts(dir, remove), /artifact removal blocked/)
			// The authoritative result is already gone, so the generation is
			// incomplete and every consumer fails closed until the new atomic
			// publication.
			await assert.rejects(fs.access(path.join(dir, "side-results.json")))
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("leaves publication working after invalidation", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "side-invalidate-test-"))
		try {
			await writeJsonAtomic(path.join(dir, "side-results.json"), { stale: true })
			await fs.mkdir(path.join(dir, "artifacts", "old"), { recursive: true })
			await invalidateSideArtifacts(dir)
			assert.deepEqual(await fs.readdir(dir), [])
			// The new generation publishes atomically into the invalidated
			// directory and is complete again.
			await writeJsonAtomic(path.join(dir, "side-results.json"), { pins: { fresh: true } })
			const parsed = JSON.parse(await fs.readFile(path.join(dir, "side-results.json"), "utf8")) as unknown
			assert.deepEqual(parsed, { pins: { fresh: true } })
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
})

for (const incompleteSide of ["baseline", "candidate"] as const) {
	it(`excludes an available estimate with incomplete ${incompleteSide} accounting`, () => {
		const baseline = metrics("clamp-range", 0, "correct", 0.1)
		const candidate = metrics("clamp-range", 0, "correct", 0.05)
		const incomplete = incompleteSide === "baseline" ? baseline : candidate
		incomplete.cost.accountingComplete = false
		const report = buildComparisonReport({
			baseline: sideResult("baseline", "a".repeat(40), [baseline]),
			candidate: sideResult("candidate", "b".repeat(40), [candidate]),
		})
		const row = report.fixtures.find((fixture) => fixture.fixtureName === "clamp-range")!
		assert.equal(row.pairedCosts.missingPairs, 1)
		assert.deepEqual(row.pairedCosts.pairs, [])
		const markdown = renderMarkdownReport(report)
		assert.ok(
			markdown.includes(
				`Grader image digest: \`${report.pins.baseline.graderImageDigest}\` / \`${report.pins.candidate.graderImageDigest}\``,
			),
		)
		assert.match(markdown, /identifier and date are recorded per run in the JSON report/)
	})
}

for (const boundary of ["before", "json", "markdown", "marker"] as const) {
	it(`removes report publication interrupted at ${boundary}`, async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "compare-publication-"))
		try {
			const report = buildComparisonReport({
				baseline: sideResult("baseline", "a".repeat(40), []),
				candidate: sideResult("candidate", "b".repeat(40), []),
			})
			const names = {
				json: "comparison-report.json",
				markdown: "comparison-report.md",
				marker: "comparison-report.complete",
			}
			await assert.rejects(
				publishComparisonReport(
					dir,
					report,
					() => boundary === "before" || existsSync(path.join(dir, names[boundary])),
				),
				/publication interrupted/,
			)
			assert.deepEqual(await fs.readdir(dir), [])
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
}

// Every accepted set contains each planned key exactly once, in any order.
it("checks bounded repetition sets and metrics key agreement", () => {
	for (const repetitions of [1, 2, 3]) {
		const runs = CODING_FIXTURE_BUNDLES.flatMap(({ fixture }) =>
			Array.from({ length: repetitions }, (_, repIndex) => ({
				fixtureName: fixture.identity.name,
				repIndex,
				outcome: { outcome: "correct", reason: "correct" },
				metrics: metrics(fixture.identity.name, repIndex, "correct", 0.1),
			})),
		)
		const validate = (values: unknown[]) =>
			validateSideResultFile(
				{ pins: pins("baseline", "a".repeat(40)), runs: values },
				"baseline",
				"a".repeat(40),
				repetitions,
			)
		assert.equal(validate([...runs].reverse()).runs.length, runs.length)
		for (let i = 0; i < runs.length; i++) {
			const run = runs[i]!
			assert.throws(() => validate(runs.filter((_, j) => j !== i)), /missing expected repetitions/)
			assert.throws(() => validate([...runs, run]), /duplicate repetition/)
			for (const change of [{ repIndex: repetitions }, { fixtureName: "unknown" }, { repIndex: "0" }]) {
				assert.throws(
					() => validate(runs.map((value, j) => (j === i ? { ...value, ...change } : value))),
					/repetition key/,
				)
			}
			for (const change of [{ repIndex: repetitions }, { fixtureName: "unknown" }]) {
				assert.throws(
					() =>
						validate(
							runs.map((value, j) =>
								j === i ? { ...value, metrics: { ...value.metrics, ...change } } : value,
							),
						),
					/metrics keys differ/,
				)
			}
		}
	}
})

it("checks report availability across read boundaries", async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "report-read-race-"))
	const report = buildComparisonReport({
		baseline: sideResult("baseline", "a".repeat(40), []),
		candidate: sideResult("candidate", "b".repeat(40), []),
	})
	const readFile = fs.readFile.bind(fs)
	try {
		for (const boundary of ["comparison-report.complete", "comparison-report.json", "comparison-report.md"]) {
			for (const replacement of [undefined, "next-generation"]) {
				await publishComparisonReport(dir, report)
				let changed = false
				const read = t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
					const value = await readFile(...args)
					if (!changed && args[0] === path.join(dir, boundary)) {
						changed = true
						await fs.rm(path.join(dir, "comparison-report.complete"))
						if (replacement) await fs.writeFile(path.join(dir, "comparison-report.complete"), replacement)
						if (boundary === "comparison-report.complete")
							await fs.rm(path.join(dir, "comparison-report.json"))
					}
					return value
				})
				assert.equal(await readPublishedComparisonReport(dir), undefined)
				read.mock.restore()
			}
		}
		await publishComparisonReport(dir, report)
		assert.ok(await readPublishedComparisonReport(dir))
		await fs.rm(path.join(dir, "comparison-report.json"))
		await assert.rejects(readPublishedComparisonReport(dir), { code: "ENOENT" })
		await fs.writeFile(path.join(dir, "comparison-report.json"), "invalid JSON")
		await assert.rejects(readPublishedComparisonReport(dir), SyntaxError)
	} finally {
		t.mock.restoreAll()
		await fs.rm(dir, { recursive: true, force: true })
	}
})

const retainedTrace: AgentTrace = {
	traceSchemaVersion: 1,
	kind: "agent-evals-trace",
	run: {
		runId: "retained-run",
		fixture: { name: "clamp-range", version: "1" },
		startedAt: "start",
		finishedAt: "finish",
		durationMs: 1,
		identity: identityUnavailable(),
	},
	settings: { available: false, reason: "test" },
	execution: {
		code: "STOPPED",
		stopReason: "adapterStop",
		activated: true,
		taskAccepted: true,
		sessionLost: false,
		completionMessageSeen: false,
		timings: { totalMs: 1 },
	},
	eventFlow: {
		observed: 0,
		malformed: 0,
		foreignTaskEvents: 0,
		bufferedBeforeAck: 0,
		replayedAfterAck: 0,
		eventBufferLimit: 10,
		bufferOverflow: false,
		droppedByOverflow: 0,
	},
	accounting: {
		requests: [],
		requestCount: 0,
		requestsMissingUsage: 0,
		apiReqRetriedMarkers: 0,
		usage: { available: false, snapshotsObserved: 0 },
		toolSnapshot: {},
		toolFailureEvents: 0,
		toolFailuresByTool: {},
		completeness: { status: "complete", reasons: [] },
	},
	teardown: {
		status: "ok",
		hostExited: true,
		closeTaskSent: true,
		escalatedSignals: [],
		cleanup: "done",
		failures: [],
	},
	notes: ["trace retained after scratch cleanup"],
}

// RecordsRetained: publication keeps each complete source record after cleanup.
it("retains complete run records in published JSON after source cleanup", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "retained-runs-"))
	const scratch = path.join(root, "scratch")
	const out = path.join(root, "out")
	await fs.mkdir(scratch)
	await fs.mkdir(out)
	try {
		for (const count of [0, 1, 3]) {
			const sides = (["baseline", "candidate"] as const).map((side): SideResultFile => ({
				pins: pins(side, side === "baseline" ? "a".repeat(40) : "b".repeat(40)),
				runs: Array.from({ length: count }, (_, repIndex) => {
					const runMetrics = metrics("clamp-range", repIndex, "incorrect", 0.1)
					return {
						fixtureName: "clamp-range",
						fixtureVersion: "1",
						repIndex,
						trace: retainedTrace,
						outcome: runMetrics.outcome,
						executionCode: "STOPPED",
						graderImageDigest: "sha256:pinned",
						grading: {
							kind: "failed",
							failures: [{ name: "frozen requirement", file: "test/visible.test.js" }],
						},
						finalWorkspaceTruncated: false,
						metrics: runMetrics,
					}
				}),
			}))
			await writeJsonAtomic(path.join(scratch, "side-results.json"), sides)
			const report = buildComparisonReport({
				baseline: sides[0]!,
				candidate: sides[1]!,
			})
			await publishComparisonReport(out, report)
			await fs.rm(path.join(scratch, "side-results.json"))
			const published = await readPublishedComparisonReport(out)

			assert.deepEqual(
				published?.runs,
				sides.flatMap((side) => side.runs.map((run) => ({ ...run.metrics, side: side.pins.side }))),
			)
			assert.deepEqual(
				published?.runRecords,
				sides.flatMap((side) => side.runs.map((run) => ({ ...run, side: side.pins.side }))),
			)
		}
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})

// EvalComparisonInputs.OutcomesAgree: each consumer accepts only matching outcomes.
for (const side of ["baseline", "candidate"] as const) {
	it(`requires matching record and metric outcomes for ${side}`, () => {
		const outcomes = ["correct", "incorrect", "timed-out", "grading-failure", "infrastructure-failure"] as const
		for (const outcome of outcomes) {
			const file = sideResult(
				side,
				"a".repeat(40),
				CODING_FIXTURE_BUNDLES.map(({ fixture }) => metrics(fixture.identity.name, 0, outcome, 0.1)),
			)
			assert.doesNotThrow(() => validateSideResultFile(file, side, "a".repeat(40), 1))
			for (const value of [
				undefined,
				null,
				"correct",
				{},
				...outcomes.filter((other) => other !== outcome).map((other) => ({ outcome: other, reason: other })),
			]) {
				const changed = {
					...file,
					runs: file.runs.map((run, index) => (index === 0 ? { ...run, outcome: value } : run)),
				}
				assert.throws(() => validateSideResultFile(changed, side, "a".repeat(40), 1), /outcomes differ/)
			}
		}
	})
}
