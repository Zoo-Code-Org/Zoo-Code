import { execFile } from "node:child_process"
import { promisify } from "node:util"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import {
	parseBaselineProposal,
	validateHandoffSource,
	applyBaselineProposal,
	type BaselineProposal,
} from "./baseline-proposal.ts"
import { BASELINE_ROOT } from "./release-baselines.ts"

const [runFlag, runId, attemptFlag, attempt, digestFlag, digest, ...extra] = process.argv.slice(2)
if (
	runFlag !== "--run-id" ||
	!runId ||
	!/^[1-9]\d*$/.test(runId) ||
	attemptFlag !== "--attempt" ||
	!attempt ||
	!/^[1-9]\d*$/.test(attempt) ||
	digestFlag !== "--sha256" ||
	!digest ||
	!/^[0-9a-f]{64}$/.test(digest) ||
	extra.length
)
	throw new Error("Use --run-id <id> --attempt <attempt> --sha256 <digest>")
const exec = promisify(execFile)
const repository = (
	await exec("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])
).stdout.trim()
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error("Invalid repository identity")
const source: unknown = JSON.parse(
	(await exec("gh", ["api", `repos/${repository}/actions/runs/${runId}/attempts/${attempt}`])).stdout,
)
const sourceCommit = validateHandoffSource(source, repository)
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-handoff-"))
let proposal: BaselineProposal
try {
	await exec("gh", [
		"run",
		"download",
		runId,
		"--repo",
		repository,
		"--name",
		`agent-evals-baseline-${runId}-${attempt}`,
		"--dir",
		scratch,
	])
	proposal = parseBaselineProposal(await fs.readFile(path.join(scratch, "proposal.json"), "utf8"), digest)
	if (
		proposal.repository !== repository ||
		proposal.runId !== runId ||
		proposal.runAttempt !== attempt ||
		proposal.baseCommit !== sourceCommit
	)
		throw new Error("Baseline proposal provenance differs")
	await applyBaselineProposal(path.resolve(BASELINE_ROOT), proposal)
} finally {
	await fs.rm(scratch, { recursive: true, force: true })
}

console.log(`Baseline proposal applied: ${proposal.baseline.id}. Review the two data files before committing.`)
