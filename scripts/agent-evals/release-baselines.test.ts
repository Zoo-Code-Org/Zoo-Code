import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { describe, it } from "node:test"
import { evidence } from "./baseline-test-fixture.ts"
import { digestValue } from "./coding-digest.ts"
import {
	compactEvidence,
	loadBaseline,
	prepareBaselinePromotion,
	renderReleaseComparison,
	validateEvidence,
	validateIndex,
	validatePromotionSource,
	validatePublishedRelease,
	writeBaselineProposal,
	type PromotionAuthority,
} from "./release-baselines.ts"

const authority = (): PromotionAuthority => ({
	approved: true,
	provenance: true,
	releaseCommit: "a".repeat(40),
	releaseTag: "v3.82.0",
	releaseUrl: "https://github.com/Zoo-Code-Org/Zoo-Code/releases/tag/v3.82.0",
	actor: "maintainer",
	promotionRunId: "456",
})

// EvalBaselines.ReportsVerified: corruption cannot reach comparisons or promotion.
describe("baseline integrity and evidence", () => {
	it("accepts complete evidence and removes transient traces", () => {
		const input = evidence()
		Object.assign(input.result.runs[0]!, { trace: { transient: true } })
		assert.equal(validateEvidence(input).result.runs.length, 15)
		assert.ok(compactEvidence(input).result.runs.every((run) => !("trace" in run)))
		assert.ok("trace" in input.result.runs[0]!)
	})
	it("keeps a prepared baseline unchanged when the candidate changes later", () => {
		const input = evidence()
		const baseline = prepareBaselinePromotion(input, authority())
		input.result.pins.modelIdentifier = "changed"
		input.result.runs[0]!.outcome.reason = "changed"
		input.result.runs[0]!.metrics.durationMs = 1
		assert.equal(digestValue(baseline.record), baseline.id)
	})
	for (const field of ["tokensIn", "tokensOut", "cacheReads", "cacheWrites"] as const) {
		for (const invalid of [-1, NaN, Infinity])
			it(`rejects ${field} value ${invalid}`, () => {
				const input = evidence()
				input.result.runs[0]!.metrics.usage[field] = invalid
				assert.throws(() => validateEvidence(input))
			})
	}
	it("rejects missing repetitions and metric structures", () => {
		const input = evidence()
		input.result.runs.pop()
		assert.throws(() => validateEvidence(input))
		const missing = JSON.parse(JSON.stringify(evidence()))
		delete missing.result.runs[0].metrics.usage
		assert.throws(() => validateEvidence(missing))
	})
	it("rejects an entirely missing fixture", () => {
		const input = evidence()
		input.result.runs = input.result.runs.filter((run) => run.fixtureName !== "deep-get")
		assert.throws(() => validateEvidence(input), /missing expected repetitions/)
	})

	it("rejects path traversal in index and record identities", async () => {
		assert.throws(() => validateIndex({ version: 1, product: "../secret" }))
		await assert.rejects(loadBaseline("/unused", "../secret"))
		assert.deepEqual(validateIndex({ version: 1 }), { version: 1, product: undefined, measurement: undefined })
	})
	it("loads the content address and rejects a changed record", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-test-"))
		try {
			const baseline = prepareBaselinePromotion(evidence(), authority())
			await writeBaselineProposal(root, baseline, { version: 1 }, ["product", "measurement"])
			assert.equal(digestValue((await loadBaseline(root, baseline.id)).record), baseline.id)
			const file = path.join(root, `${baseline.id}.json`)
			const record = JSON.parse(await fs.readFile(file, "utf8"))
			record.evidence.result.pins.settingsDigest = "changed-but-valid"
			await fs.writeFile(file, JSON.stringify(record))
			await assert.rejects(loadBaseline(root, baseline.id), /integrity/)
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})
	// EvalBaselines.GoodRecordsReadable: report formatting is not an integrity oracle.
	it("reads an approved historical report without using the current renderer", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-history-"))
		try {
			const baseline = prepareBaselinePromotion(evidence(), authority())
			baseline.record.report = "Historical approved Markdown from an earlier renderer."
			baseline.id = digestValue(baseline.record)
			await writeBaselineProposal(root, baseline, { version: 1 }, ["product"])
			assert.equal((await loadBaseline(root, baseline.id)).record.report, baseline.record.report)
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})
})

// EvalBaselines.ComparisonsCompatible: every pinned difference is incompatible.
describe("stored result comparison", () => {
	for (const field of [
		"suiteId",
		"suiteDigest",
		"settingsDigest",
		"modelIdentifier",
		"graderVersion",
		"graderImageDigest",
	] as const) {
		it(`flags a different ${field}`, () => {
			const baseline = prepareBaselinePromotion(evidence(), authority())
			const candidate = evidence()
			candidate.result.pins[field] = "changed"
			const report = renderReleaseComparison(candidate, baseline)
			assert.match(report, /Incompatible comparison/)
			assert.ok(report.includes(field))
			assert.ok(!report.includes("| Baseline |"))
		})
	}
	for (const field of ["os", "nodeVersion", "vscodeTarget"] as const)
		it(`flags a different runner ${field}`, () => {
			const baseline = prepareBaselinePromotion(evidence(), authority())
			const candidate = evidence()
			candidate.result.pins.runnerEnvironment[field] = "changed"
			assert.match(renderReleaseComparison(candidate, baseline), /Incompatible comparison/)
		})
	// EvalBaselineReport.ComparisonsCompatible: a different repetition count is not comparable.
	it("flags a different repetition count", () => {
		const baseline = prepareBaselinePromotion(evidence(), authority())
		const candidate = evidence()
		candidate.repetitions = 2
		candidate.result.runs = candidate.result.runs.filter(({ repIndex }) => repIndex < 2)
		const report = renderReleaseComparison(candidate, baseline)
		assert.match(report, /Incompatible comparison/)
		assert.ok(report.includes("repetitions"))
	})
	// EvalBaselineReport.ComparisonsCompatible: costs priced with different tables are not comparable.
	const priced = (priceTableId: string) => {
		const input = evidence()
		for (const { metrics } of input.result.runs)
			metrics.cost.estimated = {
				available: true,
				usd: 0.01,
				priceTableId,
				priceTableDate: "2026-12-02",
				cachePricing: "separate",
			}
		return input
	}
	for (const [candidate, compatible] of [
		["p1", true],
		["p2", false],
		["unpriced", true],
	] as const)
		it(`compares price tables: candidate=${candidate}`, () => {
			const baseline = prepareBaselinePromotion(priced("p1"), authority())
			const report = renderReleaseComparison(candidate === "unpriced" ? evidence() : priced(candidate), baseline)
			assert.equal(/Incompatible comparison/.test(report), !compatible)
			assert.equal(report.includes("priceTables"), !compatible)
		})
	it("retains an approved older fixture plan and flags changed suites", async () => {
		const older = evidence()
		older.result.pins.suiteDigest = "older-suite"
		older.fixtureNames = older.fixtureNames.map((name) => (name === "deep-get" ? "older-fixture" : name))
		for (const run of older.result.runs)
			if (run.fixtureName === "deep-get") {
				run.fixtureName = "older-fixture"
				run.metrics.fixtureName = "older-fixture"
			}
		const baseline = prepareBaselinePromotion(older, authority())
		assert.match(renderReleaseComparison(evidence(), baseline), /Incompatible comparison/)
		assert.equal(baseline.record.evidence.result.runs.length, 15)
	})
	it("reports unavailable accounting and the first baseline explicitly", () => {
		assert.match(renderReleaseComparison(evidence()), /No approved baseline/)
		const report = renderReleaseComparison(evidence(), prepareBaselinePromotion(evidence(), authority()))
		assert.match(report, /\| Baseline \| 15\/15 \| unavailable/)
		assert.match(report, /\| Candidate \| 15\/15 \| unavailable/)
	})
	it("reports measured totals without converting missing data to zero", () => {
		const input = evidence()
		for (const { metrics } of input.result.runs) {
			metrics.accounting.status = "complete"
			metrics.usage = {
				tokensIn: 10,
				tokensOut: 2,
				cacheReads: 0,
				cacheWrites: 0,
				labels: { context: "extensionContextEstimate" },
			}
			metrics.toolCalls.totalAttempts = { available: true, value: 2 }
			metrics.cost = {
				accountingComplete: true,
				providerReported: { available: false, reason: "test" },
				estimated: {
					available: true,
					usd: 0.01,
					priceTableId: "p1",
					priceTableDate: "2026-12-02",
					cachePricing: "separate",
				},
			}
		}
		const baseline = prepareBaselinePromotion(input, authority())
		assert.deepEqual(baseline.record.priceTables, [{ id: "p1", date: "2026-12-02" }])
		assert.match(
			renderReleaseComparison(input, baseline),
			/15\/15 \| 150 \| 30 \| 0 \| 0 \| 30 \| \$0.150000 \| \$0.010000 \| 0/,
		)
		delete input.result.runs[0]!.metrics.usage.tokensIn
		assert.match(renderReleaseComparison(input, baseline), /\| Candidate \| 15\/15 \| unavailable/)
		input.result.runs[1]!.metrics.accounting.status = "partial"
		assert.match(
			renderReleaseComparison(input, baseline),
			/\| Candidate \| 15\/15 \| unavailable \| unavailable \| unavailable \| unavailable \| unavailable \|/,
		)
	})
})

// EvalBaselines.PromotionsAuthorized: each authority input has accept and reject coverage.
describe("baseline promotion", () => {
	for (const change of ["approval", "provenance", "commit", "release", "url", "health"] as const)
		it(`rejects invalid ${change}`, () => {
			const input = evidence()
			const auth = authority()
			if (change === "approval") auth.approved = false
			if (change === "provenance") auth.provenance = false
			if (change === "commit") auth.releaseCommit = "b".repeat(40)
			if (change === "release") auth.releaseTag = "v3.84.0"
			if (change === "url") auth.releaseUrl = "https://example.com/"
			if (change === "health") {
				input.result.runs[0]!.outcome.outcome = "grading-failure"
				input.result.runs[0]!.metrics.outcome.outcome = "grading-failure"
			}
			assert.throws(() => prepareBaselinePromotion(input, auth))
		})
	it("binds approval, price identity, version, and individual results", () => {
		const baseline = prepareBaselinePromotion(evidence(), authority())
		assert.equal(baseline.id, digestValue(baseline.record))
		assert.equal(baseline.record.evidence.extensionVersion, "3.82.0")
		assert.equal(baseline.record.evidence.result.runs.length, 15)
		assert.equal(baseline.record.approved.promotionRunId, "456")
		assert.deepEqual(baseline.record.priceTables, [])
	})
	// EvalBaselines.FailedApplyClean: a failed index write removes its new record, so a retry can succeed.
	it("removes the new record when the index write fails", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-test-"))
		try {
			const baseline = prepareBaselinePromotion(evidence(), authority())
			await fs.mkdir(path.join(root, "index.json"))
			await assert.rejects(writeBaselineProposal(root, baseline, { version: 1 }, ["measurement"]))
			assert.ok(!(await fs.readdir(root)).includes(`${baseline.id}.json`))
			await fs.rm(path.join(root, "index.json"), { recursive: true })
			await writeBaselineProposal(root, baseline, { version: 1 }, ["measurement"])
			assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, "index.json"), "utf8")), {
				version: 1,
				measurement: baseline.id,
			})
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})
	// EvalBaselines.RecordsImmutable: an existing record refuses another write and keeps pointers.
	it("refuses an existing identity before changing pointers", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-test-"))
		try {
			const baseline = prepareBaselinePromotion(evidence(), authority())
			await writeBaselineProposal(root, baseline, { version: 1 }, ["measurement"])
			const before = await fs.readFile(path.join(root, "index.json"), "utf8")
			await assert.rejects(writeBaselineProposal(root, baseline, { version: 1 }, ["product"]), /EEXIST/)
			assert.equal(await fs.readFile(path.join(root, "index.json"), "utf8"), before)
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})
	for (const field of ["event", "head_branch", "path", "conclusion", "repository", "head_sha"] as const)
		it(`checks source ${field}`, () => {
			const source = {
				event: "workflow_dispatch",
				head_branch: "main",
				path: ".github/workflows/agent-evals.yml",
				conclusion: "success",
				repository: { full_name: "Zoo-Code-Org/Zoo-Code" },
				head_sha: "a".repeat(40),
			}
			assert.equal(validatePromotionSource(source, "Zoo-Code-Org/Zoo-Code"), source.head_sha)
			assert.throws(() => validatePromotionSource({ ...source, [field]: "other" }, "Zoo-Code-Org/Zoo-Code"))
		})
	for (const field of ["draft", "prerelease", "tag_name", "sha"] as const)
		it(`checks release ${field}`, () => {
			const release = { draft: false, prerelease: false, tag_name: "v3.82.0" }
			const commit = { sha: "a".repeat(40) }
			validatePublishedRelease(release, "v3.82.0", commit, commit.sha)
			assert.throws(() =>
				validatePublishedRelease(
					field === "sha" ? release : { ...release, [field]: "other" },
					"v3.82.0",
					field === "sha" ? { sha: "b".repeat(40) } : commit,
					commit.sha,
				),
			)
		})
})

describe("baseline registry snapshot", () => {
	it("pins every registry file read to one main commit", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-fetch-"))
		try {
			const { fetchBaselineSnapshot } = await import("./release-baselines.ts")
			const baseline = prepareBaselinePromotion(evidence(), authority())
			const requests: string[] = []
			const commit = await fetchBaselineSnapshot(async (endpoint) => {
				requests.push(endpoint)
				if (endpoint === "git/ref/heads/main") return { object: { sha: "b".repeat(40) } }
				const content = endpoint.includes("index.json") ? { version: 1, product: baseline.id } : baseline.record
				return { encoding: "base64", content: Buffer.from(JSON.stringify(content)).toString("base64") }
			}, root)
			assert.equal(commit, "b".repeat(40))
			assert.ok(requests.slice(1).every((endpoint) => endpoint.endsWith(`?ref=${commit}`)))
			assert.equal((await loadBaseline(root, baseline.id)).id, baseline.id)
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})
	it("rejects a corrupt selected record before publishing its index", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-fetch-"))
		try {
			const { fetchBaselineSnapshot } = await import("./release-baselines.ts")
			await assert.rejects(
				fetchBaselineSnapshot(async (endpoint) => {
					if (endpoint === "git/ref/heads/main") return { object: { sha: "b".repeat(40) } }
					const content = endpoint.includes("index.json") ? { version: 1, product: "a".repeat(64) } : {}
					return { encoding: "base64", content: Buffer.from(JSON.stringify(content)).toString("base64") }
				}, root),
				/integrity/,
			)
			await assert.rejects(fs.access(path.join(root, "index.json")))
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})
	it("accepts successful protected-tag workflow provenance", () => {
		const source = {
			event: "push",
			head_branch: "v3.82.0",
			path: ".github/workflows/agent-evals.yml",
			conclusion: "success",
			repository: { full_name: "Zoo-Code-Org/Zoo-Code" },
			head_sha: "a".repeat(40),
		}
		assert.equal(validatePromotionSource(source, "Zoo-Code-Org/Zoo-Code"), source.head_sha)
		assert.throws(() =>
			validatePromotionSource({ ...source, head_branch: "release/v3.82.0" }, "Zoo-Code-Org/Zoo-Code"),
		)
	})
})
