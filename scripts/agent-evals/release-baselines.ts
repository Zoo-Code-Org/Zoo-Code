import { renderPerformance } from "./performance.ts"
import fs from "node:fs/promises"
import path from "node:path"
import { safeWriteJson } from "../../src/utils/safeWriteJson.ts"
import { digestValue } from "./coding-digest.ts"
import { validateSideResultFile, type SideResultFile } from "./coding-compare.ts"
import { comparePins } from "./coding-pins.ts"
import { costPerSuccessfulTask } from "./coding-metrics.ts"

export const BASELINE_ROOT = "scripts/agent-evals/baselines"
export type BaselineKind = "product" | "measurement"
export interface BaselineIndex {
	version: 1
	product?: string
	measurement?: string
}
export interface EvaluationEvidence {
	version: 1
	ref: string
	repetitions: number
	fixtureNames: string[]
	extensionVersion: string
	repository: string
	runId: string
	runAttempt: string
	result: SideResultFile
}
export interface BaselineRecord {
	version: 1
	evidence: EvaluationEvidence
	approved: { requestedBy: string; promotionRunId: string; releaseTag: string; releaseUrl: string }
	priceTables: { id: string; date: string }[]
	unpricedRuns: number
	report: string
}
export interface LoadedBaseline {
	id: string
	record: BaselineRecord
}
const SHA = /^[0-9a-f]{40}$/
const ID = /^[0-9a-f]{64}$/
const VERSION = /^\d+\.\d+\.\d+$/
const DIGITS = /^[1-9]\d*$/
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const object = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0
function requireString(value: unknown, pattern: RegExp): asserts value is string {
	if (typeof value !== "string" || !pattern.test(value)) throw new Error("Invalid baseline identity")
}

// EvalBaselines.ReportsVerified: validate data before metrics or hashes reach a report.
export function validateEvidence(value: unknown): EvaluationEvidence {
	if (!object(value) || value.version !== 1) throw new Error("Invalid evidence version")
	if (
		typeof value.repetitions !== "number" ||
		!Number.isSafeInteger(value.repetitions) ||
		value.repetitions < 1 ||
		value.repetitions > 20
	)
		throw new Error("Invalid repetition count")
	requireString(value.extensionVersion, VERSION)
	requireString(value.ref, /^refs\/heads\/main$|^refs\/tags\/v\d+\.\d+\.\d+$/)
	requireString(value.repository, REPOSITORY)
	requireString(value.runId, DIGITS)
	requireString(value.runAttempt, DIGITS)
	if (!object(value.result) || !object(value.result.pins)) throw new Error("Missing candidate pins")
	requireString(value.result.pins.commit, SHA)
	// Stored suites can have different fixture names. Their approved snapshot owns the plan.
	if (!Array.isArray(value.result.runs) || value.result.runs.length === 0) throw new Error("Missing run plan")
	if (!Array.isArray(value.fixtureNames) || value.fixtureNames.length === 0) throw new Error("Missing fixture plan")
	const names = new Set<string>()
	for (const name of value.fixtureNames) {
		requireString(name, /^[a-z0-9][a-z0-9-]{0,127}$/)
		if (names.has(name)) throw new Error("Duplicate fixture plan")
		names.add(name)
	}
	const repetitions = value.repetitions
	const plan = [...names].flatMap((fixtureName) =>
		Array.from({ length: repetitions }, (_, repIndex) => ({ fixtureName, repIndex })),
	)
	const result = validateSideResultFile(value.result, "candidate", value.result.pins.commit, value.repetitions, plan)
	for (const { metrics } of result.runs) {
		if (!object(metrics.usage) || !object(metrics.accounting) || !object(metrics.toolCalls))
			throw new Error("Missing release metrics")
		for (const field of ["tokensIn", "tokensOut", "cacheReads", "cacheWrites"] as const)
			if (metrics.usage[field] !== undefined && !amount(metrics.usage[field]))
				throw new Error("Invalid token count")
		if (!["complete", "partial"].includes(metrics.accounting.status)) throw new Error("Invalid accounting status")
		const attempts = metrics.toolCalls.totalAttempts
		if (
			!object(attempts) ||
			typeof attempts.available !== "boolean" ||
			(attempts.available && !amount(attempts.value))
		)
			throw new Error("Invalid tool count")
		const cost = metrics.cost.estimated
		if (cost.available) {
			requireString(cost.priceTableId, /^[A-Za-z0-9_.-]+$/)
			requireString(cost.priceTableDate, /^\d{4}-\d{2}-\d{2}$/)
		}
	}
	return {
		version: 1,
		ref: value.ref,
		repetitions: value.repetitions,
		fixtureNames: [...names],
		extensionVersion: value.extensionVersion,
		repository: value.repository,
		runId: value.runId,
		runAttempt: value.runAttempt,
		result,
	}
}

// Durable results omit traces. Transient traces and videos remain workflow artifacts.
export function compactEvidence(evidence: EvaluationEvidence): EvaluationEvidence {
	validateEvidence(evidence)
	// A copy keeps later changes to the caller's evidence out of a content-addressed baseline.
	return structuredClone({
		version: 1,
		ref: evidence.ref,
		repetitions: evidence.repetitions,
		fixtureNames: [...evidence.fixtureNames],
		extensionVersion: evidence.extensionVersion,
		repository: evidence.repository,
		runId: evidence.runId,
		runAttempt: evidence.runAttempt,
		result: {
			pins: evidence.result.pins,
			runs: evidence.result.runs.map(
				({ fixtureName, fixtureVersion, repIndex, outcome, metrics, graderImageDigest }) => ({
					fixtureName,
					fixtureVersion,
					repIndex,
					outcome,
					metrics,
					graderImageDigest,
				}),
			),
		},
	})
}

export function validateIndex(value: unknown): BaselineIndex {
	if (!object(value) || value.version !== 1) throw new Error("Invalid baseline index")
	for (const kind of ["product", "measurement"] as const)
		if (value[kind] !== undefined) requireString(value[kind], ID)
	return {
		version: 1,
		product: typeof value.product === "string" ? value.product : undefined,
		measurement: typeof value.measurement === "string" ? value.measurement : undefined,
	}
}

export async function loadBaseline(root: string, id: string): Promise<LoadedBaseline> {
	requireString(id, ID)
	return validateBaselineRecord(JSON.parse(await fs.readFile(path.join(root, `${id}.json`), "utf8")), id)
}

export function validateBaselineRecord(parsed: unknown, id: string): LoadedBaseline {
	requireString(id, ID)
	if (!object(parsed) || parsed.version !== 1 || digestValue(parsed) !== id)
		throw new Error("Baseline integrity check failed")
	const evidence = validateEvidence(parsed.evidence)
	if (!object(parsed.approved)) throw new Error("Missing baseline approval")
	for (const field of ["requestedBy", "promotionRunId", "releaseTag", "releaseUrl"] as const)
		if (typeof parsed.approved[field] !== "string") throw new Error("Invalid baseline approval")
	const { requestedBy, promotionRunId, releaseTag, releaseUrl } = parsed.approved
	requireString(requestedBy, /^[A-Za-z0-9_-]+(?:\[bot\])?$/)
	requireString(promotionRunId, DIGITS)
	if (
		releaseTag !== `v${evidence.extensionVersion}` ||
		releaseUrl !== `https://github.com/${evidence.repository}/releases/tag/${releaseTag}`
	)
		throw new Error("Invalid baseline release")
	if (
		typeof parsed.report !== "string" ||
		!Array.isArray(parsed.priceTables) ||
		typeof parsed.unpricedRuns !== "number" ||
		!Number.isSafeInteger(parsed.unpricedRuns) ||
		parsed.unpricedRuns < 0
	)
		throw new Error("Invalid baseline manifest")
	const priceTables = parsed.priceTables.map((entry: unknown) => {
		if (!object(entry)) throw new Error("Invalid price table")
		requireString(entry.id, /^[A-Za-z0-9_.-]+$/)
		requireString(entry.date, /^\d{4}-\d{2}-\d{2}$/)
		return { id: entry.id, date: entry.date }
	})
	return {
		id,
		record: {
			version: 1,
			evidence,
			approved: { requestedBy, promotionRunId, releaseTag: String(releaseTag), releaseUrl: String(releaseUrl) },
			priceTables,
			unpricedRuns: parsed.unpricedRuns,
			report: parsed.report,
		},
	}
}

function priceTables(result: SideResultFile): { id: string; date: string }[] {
	const tables = new Map<string, { id: string; date: string }>()
	for (const { metrics } of result.runs) {
		const estimate = metrics.cost.estimated
		if (estimate.available)
			tables.set(`${estimate.priceTableId}:${estimate.priceTableDate}`, {
				id: estimate.priceTableId,
				date: estimate.priceTableDate,
			})
	}
	return [...tables.values()]
}
// A side with no priced runs reports cost as unavailable, so only two priced sides can disagree.
function priceTablesDiffer(baseline: SideResultFile, candidate: SideResultFile): boolean {
	const [baselineKeys, candidateKeys] = [baseline, candidate].map((result) =>
		priceTables(result)
			.map(({ id, date }) => `${id}:${date}`)
			.sort()
			.join("\n"),
	)
	return baselineKeys !== "" && candidateKeys !== "" && baselineKeys !== candidateKeys
}

const cell = (value: string): string => value.replace(/[&<>|`\r\n]/g, (char) => `&#${char.charCodeAt(0)};`)
function totals(result: SideResultFile): string[] {
	const metrics = result.runs.map((run) => run.metrics)
	const total = (read: (metric: (typeof metrics)[number]) => number | undefined): string => {
		const values = metrics.map(read)
		return values.some((value) => value === undefined)
			? "unavailable"
			: String(values.reduce<number>((sum, value) => sum + (value ?? 0), 0))
	}
	const complete = (read: (metric: (typeof metrics)[number]) => number | undefined) =>
		total((metric) => (metric.accounting.status === "complete" ? read(metric) : undefined))
	const tokens = (field: "tokensIn" | "tokensOut" | "cacheReads" | "cacheWrites") =>
		complete((metric) => metric.usage[field])
	const cost = costPerSuccessfulTask(metrics)
	const costComplete = metrics.every((metric) => metric.cost.accountingComplete && metric.cost.estimated.available)
	return [
		`${metrics.filter((metric) => metric.outcome.outcome === "correct").length}/${metrics.length}`,
		tokens("tokensIn"),
		tokens("tokensOut"),
		tokens("cacheReads"),
		tokens("cacheWrites"),
		complete((metric) =>
			metric.toolCalls.totalAttempts.available ? metric.toolCalls.totalAttempts.value : undefined,
		),
		costComplete
			? `$${metrics.reduce((sum, metric) => sum + (metric.cost.estimated.available ? metric.cost.estimated.usd : 0), 0).toFixed(6)}`
			: "unavailable",
		cost.available ? `$${cost.usd?.toFixed(6)}` : "unavailable",
		String(metrics.filter((metric) => metric.accounting.status !== "complete").length),
	]
}

// Reporting and product promotion use the same measurement compatibility rule.
export function compareEvidence(baseline: EvaluationEvidence, candidate: EvaluationEvidence) {
	const compatibility = comparePins(baseline.result.pins, candidate.result.pins)
	if (baseline.repetitions !== candidate.repetitions) {
		compatibility.compatible = false
		compatibility.differences.push("repetitions")
	}
	if (priceTablesDiffer(baseline.result, candidate.result)) {
		compatibility.compatible = false
		compatibility.differences.push("priceTables")
	}
	return compatibility
}

// EvalBaselines.ComparisonsCompatible: incompatible inputs never produce a normal comparison table.
export function renderReleaseComparison(candidate: EvaluationEvidence, baseline?: LoadedBaseline): string {
	validateEvidence(candidate)
	const lines = [
		"## Stored baseline comparison",
		"",
		"Results are advisory. This report never blocks publishing.",
		"",
	]
	if (!baseline)
		lines.push("No approved baseline is available. Review this run before establishing the first baseline.", "")
	else {
		lines.push(
			`Baseline identity: \`${baseline.id}\``,
			`Baseline release: ${cell(baseline.record.approved.releaseTag)}`,
			"",
		)
		const compatibility = compareEvidence(baseline.record.evidence, candidate)
		if (!compatibility.compatible)
			return [
				...lines,
				`**Incompatible comparison.** Changed inputs: ${compatibility.differences.join(", ")}.`,
				"",
				"Set a new measurement baseline after review. Do not treat these values as a normal comparison.",
				"",
			].join("\n")
	}
	lines.push(
		"| Side | Correct | Input tokens | Output tokens | Cache reads | Cache writes | Tool calls | Estimated cost | Cost per correct task | Partial runs |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
	)
	if (baseline) lines.push(`| Baseline | ${totals(baseline.record.evidence.result).join(" | ")} |`)
	lines.push(
		`| Candidate | ${totals(candidate.result).join(" | ")} |`,
		"",
		"Missing or partial accounting is unavailable. Cost includes all attempts and requires complete pricing.",
		`${candidate.repetitions} attempts per fixture cannot establish statistical significance.`,
		"",
	)
	lines.push(
		renderPerformance(
			baseline?.record.evidence.result.runs.map((run) => run.metrics) ?? [],
			candidate.result.runs.map((run) => run.metrics),
			baseline !== undefined,
		),
	)
	return lines.join("\n")
}

export interface PromotionAuthority {
	approved: boolean
	provenance: boolean
	releaseCommit: string
	releaseTag: string
	releaseUrl: string
	actor: string
	promotionRunId: string
}

// EvalBaselines.PromotionsAuthorized: the workflow checks provenance and release state before this boundary.
export function prepareBaselinePromotion(evidence: EvaluationEvidence, authority: PromotionAuthority): LoadedBaseline {
	const compact = compactEvidence(evidence)
	if (
		!authority.approved ||
		!authority.provenance ||
		authority.releaseCommit !== compact.result.pins.commit ||
		authority.releaseTag !== `v${compact.extensionVersion}`
	)
		throw new Error("Baseline promotion is not authorized")
	requireString(authority.actor, /^[A-Za-z0-9_-]+(?:\[bot\])?$/)
	requireString(authority.promotionRunId, DIGITS)
	if (authority.releaseUrl !== `https://github.com/${compact.repository}/releases/tag/${authority.releaseTag}`)
		throw new Error("Invalid release URL")
	for (const { metrics } of compact.result.runs)
		if (["infrastructure-failure", "grading-failure"].includes(metrics.outcome.outcome))
			throw new Error("Cannot promote an unhealthy evaluation")
	const record: BaselineRecord = {
		version: 1,
		evidence: compact,
		approved: {
			requestedBy: authority.actor,
			promotionRunId: authority.promotionRunId,
			releaseTag: authority.releaseTag,
			releaseUrl: authority.releaseUrl,
		},
		priceTables: priceTables(compact.result),
		unpricedRuns: compact.result.runs.filter(({ metrics }) => !metrics.cost.estimated.available).length,
		report: renderReleaseComparison(compact),
	}
	return { id: digestValue(record), record }
}

// EvalBaselines.RecordsImmutable: only a new path can be written; Git publishes it with the pointer update.
export async function writeBaselineProposal(
	root: string,
	baseline: LoadedBaseline,
	index: BaselineIndex,
	kinds: readonly BaselineKind[],
): Promise<void> {
	if (digestValue(baseline.record) !== baseline.id) throw new Error("Baseline identity differs")
	await fs.mkdir(root, { recursive: true })
	const recordPath = path.join(root, `${baseline.id}.json`)
	// "wx" keeps records immutable. safeWriteJson would replace an existing record.
	await fs.writeFile(recordPath, `${JSON.stringify(baseline.record, null, 2)}\n`, { flag: "wx" })
	const next = { ...validateIndex(index) }
	for (const kind of kinds) next[kind] = baseline.id
	try {
		await safeWriteJson(path.join(root, "index.json"), next, { prettyPrint: true })
	} catch (error) {
		await fs.rm(recordPath, { force: true })
		throw error
	}
}

// GitHub API values are oracles in EvalBaselines. These checks bind their identities.
export function validatePromotionSource(value: unknown, repository: string): string {
	if (
		!object(value) ||
		value.conclusion !== "success" ||
		!object(value.repository) ||
		value.repository.full_name !== repository
	)
		throw new Error("Evaluation provenance rejected")
	const evaluationWorkflow = value.path === ".github/workflows/agent-evals.yml"
	const tag = typeof value.head_branch === "string" && /^v\d+\.\d+\.\d+$/.test(value.head_branch)
	const manual = value.event === "workflow_dispatch" && (value.head_branch === "main" || tag)
	if (!evaluationWorkflow || !(manual || (value.event === "push" && tag)))
		throw new Error("Evaluation provenance rejected")

	requireString(value.head_sha, SHA)
	return value.head_sha
}

export function validatePublishedRelease(
	value: unknown,
	tag: string,
	resolvedCommit: unknown,
	evaluatedCommit: string,
): void {
	requireString(tag, /^v\d+\.\d+\.\d+$/)
	if (
		!object(value) ||
		value.draft !== false ||
		value.prerelease !== false ||
		value.tag_name !== tag ||
		!object(resolvedCommit) ||
		resolvedCommit.sha !== evaluatedCommit
	)
		throw new Error("A matching published stable release is required")
}

// EvalBaselines.ReportsVerified: fetch data from one exact main commit, then verify every selected identity.
export async function fetchBaselineSnapshot(
	read: (endpoint: string) => Promise<unknown>,
	root: string,
): Promise<string> {
	const main = await read("git/ref/heads/main")
	if (!object(main) || !object(main.object)) throw new Error("Missing baseline registry ref")
	requireString(main.object.sha, SHA)
	const commit = main.object.sha
	const file = async (name: string): Promise<string> => {
		const value = await read(`contents/${BASELINE_ROOT}/${name}?ref=${commit}`)
		if (!object(value) || value.encoding !== "base64" || typeof value.content !== "string")
			throw new Error("Invalid baseline file response")
		return Buffer.from(value.content, "base64").toString("utf8")
	}
	const index = validateIndex(JSON.parse(await file("index.json")))
	await fs.mkdir(root, { recursive: true })
	for (const id of new Set([index.product, index.measurement])) {
		if (!id) continue
		await fs.writeFile(path.join(root, `${id}.json`), await file(`${id}.json`), { flag: "wx" })
		await loadBaseline(root, id)
	}
	await fs.writeFile(path.join(root, "index.json"), JSON.stringify(index), { flag: "wx" })
	return commit
}
