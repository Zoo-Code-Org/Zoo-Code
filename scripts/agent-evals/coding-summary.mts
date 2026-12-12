import fs from "node:fs/promises"
import path from "node:path"
import { validateSideResultFile } from "./coding-compare.ts"
import { CODING_SUITE_ID, codingRepetitionPlan } from "./coding-suite.ts"
import { DEFAULT_REPETITIONS } from "./coding-stats.ts"
import { resolveCommit } from "./coding-trust.ts"
import { writeFileAtomic } from "./fs-atomic.ts"
import { safeWriteJson } from "../../src/utils/safeWriteJson.ts"
import {
	BASELINE_ROOT,
	compactEvidence,
	loadBaseline,
	renderReleaseComparison,
	validateIndex,
} from "./release-baselines.ts"
import type { CodingRunOutcome } from "./coding-outcomes.ts"

const columns: readonly CodingRunOutcome[] = [
	"correct",
	"incorrect",
	"timed-out",
	"grading-failure",
	"infrastructure-failure",
]

async function main(): Promise<number> {
	const sha = process.env.CANDIDATE_SHA
	const out = process.env.EVAL_OUT
	const workflowSummary = process.env.GITHUB_STEP_SUMMARY
	if (!sha || !out || !workflowSummary) throw new Error("Missing summary configuration")
	if ((await resolveCommit("HEAD", process.cwd())) !== sha) throw new Error("Candidate checkout changed")

	// EvalWorkflow.SummaryBound: the shared validator owns pins, repetition
	// keys, and metric validation. This consumer also requires the current suite.
	const parsed: unknown = JSON.parse(await fs.readFile(path.join(out, "side-results.json"), "utf8"))
	const result = validateSideResultFile(parsed, "candidate", sha)
	if (result.pins.suiteId !== CODING_SUITE_ID) throw new Error("Candidate suite differs")

	const names = [...new Set(result.runs.map((run) => run.fixtureName))].sort()
	const rows = names.map((name) => {
		const runs = result.runs.filter((run) => run.fixtureName === name)
		const counts = columns.map((outcome) => runs.filter((run) => run.metrics.outcome.outcome === outcome).length)
		return `| ${name} | ${counts.join(" | ")} |`
	})
	const faults = result.runs.filter((run) =>
		["infrastructure-failure", "grading-failure"].includes(run.metrics.outcome.outcome),
	).length
	// Only validated fixture names, the exact commit, and numeric counts
	// enter Markdown. Provider output and failure messages stay out.
	const lines = [
		"# Coding task evaluation",
		"",
		`Candidate commit: \`${sha}\``,
		"",
		process.env.GITHUB_REPOSITORY
			? "Candidate results and approved stored baselines follow."
			: "Candidate results only. No approved baseline comparison is available.",
		"",
		"Results are advisory. This workflow does not publish a release or promote a baseline.",
		"",
		"| Fixture | Correct | Incorrect | Timed out | Grading failure | Infrastructure failure |",
		"| --- | --- | --- | --- | --- | --- |",
		...rows,
		"",
		`Each fixture has ${DEFAULT_REPETITIONS} attempts. Small samples do not establish statistical significance.`,
		"",
		"Token use, tool calls, duration, accounting status, and cost availability are in side-results.json.",
		"",
		"Cost estimates remain unavailable until the price table contains maintained rates.",
		"",
	]
	if (faults > 0)
		lines.push(
			`**Evaluation failed:** infrastructure or grading failed in ${faults} of ${result.runs.length} attempts.`,
			"",
		)
	// Git binds baseline selection to the exact evaluated checkout. No baseline executes.
	if (process.env.GITHUB_REPOSITORY) {
		const pkg: unknown = JSON.parse(await fs.readFile("src/package.json", "utf8"))
		if (typeof pkg !== "object" || pkg === null || !("version" in pkg) || typeof pkg.version !== "string")
			throw new Error("Missing extension version")
		const evidence = compactEvidence({
			version: 1,
			ref: process.env.GITHUB_REF ?? "",
			repetitions: DEFAULT_REPETITIONS,
			fixtureNames: codingRepetitionPlan(1).map(({ fixtureName }) => fixtureName),
			extensionVersion: pkg.version,
			repository: process.env.GITHUB_REPOSITORY,
			runId: process.env.GITHUB_RUN_ID ?? "",
			runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? "",
			result,
		})
		const registryCommit = process.env.BASELINE_REGISTRY_COMMIT ?? ""
		if (!/^[0-9a-f]{40}$/.test(registryCommit)) throw new Error("Missing baseline registry commit")
		const root = path.resolve(process.env.BASELINE_DIRECTORY ?? BASELINE_ROOT)
		const index = validateIndex(JSON.parse(await fs.readFile(path.join(root, "index.json"), "utf8")))
		const baselines: Record<string, unknown> = {}
		for (const kind of ["product", "measurement"] as const) {
			const id = index[kind]
			const baseline = id ? await loadBaseline(root, id) : undefined
			if (baseline) baselines[kind] = baseline
			lines.push(
				`### ${kind === "product" ? "Product" : "Measurement"} baseline`,
				"",
				renderReleaseComparison(evidence, baseline),
			)
		}
		await safeWriteJson(path.join(out, "release-evidence.json"), evidence, { prettyPrint: true })
		await safeWriteJson(
			path.join(out, "release-report.json"),
			{ version: 1, registryCommit, candidate: evidence, baselines },
			{ prettyPrint: true },
		)
	}
	const markdown = lines.join("\n")
	await writeFileAtomic(path.join(out, "candidate-report.md"), markdown)
	await fs.appendFile(workflowSummary, markdown)
	// EvalWorkflow.WorkflowHealthy: retain the report before failing the job.
	if (faults > 0)
		console.log(
			`::error::Evaluation infrastructure or grading failed in ${faults} of ${result.runs.length} attempts.`,
		)
	return faults > 0 ? 1 : 0
}

try {
	process.exitCode = await main()
} catch {
	// Result files and thrown errors can contain arbitrary text. Publish a
	// fixed message, with no host paths, settings, or provider diagnostics.
	const message =
		"Evaluation results are missing or invalid, or summary publication failed. Check the logs and available traces.\n"
	if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, message).catch(() => {})
	console.error("::error::Evaluation summary failed. Check the result artifact and candidate SHA.")
	process.exitCode = 1
}
