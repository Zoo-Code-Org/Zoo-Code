import fs from "node:fs/promises"
import path from "node:path"
import { validateSideResultFile } from "./coding-compare.ts"
import { CODING_SUITE_ID } from "./coding-suite.ts"
import { DEFAULT_REPETITIONS } from "./coding-stats.ts"
import { resolveCommit } from "./coding-trust.ts"
import { writeFileAtomic } from "./fs-atomic.ts"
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
	if (
		result.pins.suiteId !== CODING_SUITE_ID ||
		result.runs.some((run) => run.outcome?.outcome !== run.metrics.outcome.outcome)
	) {
		throw new Error("Candidate suite or outcome records differ")
	}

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
		"Candidate results only. No approved baseline comparison is available.",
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
