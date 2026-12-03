import { execFile } from "node:child_process"
import { promisify } from "node:util"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import {
	BASELINE_ROOT,
	loadBaseline,
	prepareBaselinePromotion,
	validateEvidence,
	validateIndex,
	validatePromotionSource,
	validatePublishedRelease,
} from "./release-baselines.ts"
import { sha256Hex } from "./coding-digest.ts"
import { parseBaselineProposal, type BaselineProposal } from "./baseline-proposal.ts"
import { safeWriteJson } from "../../src/utils/safeWriteJson.ts"
import { comparePins } from "./coding-pins.ts"

const exec = promisify(execFile)
const run = async (...args: string[]): Promise<string> =>
	(await exec("gh", args, { maxBuffer: 16 * 1024 * 1024 })).stdout
const env = (name: string, pattern: RegExp): string => {
	const value = process.env[name]
	if (!value || !pattern.test(value)) throw new Error("Invalid promotion configuration")
	return value
}
const repo = env("GITHUB_REPOSITORY", /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
const runId = env("EVALUATION_RUN_ID", /^[1-9]\d*$/)
const attempt = env("EVALUATION_RUN_ATTEMPT", /^[1-9]\d*$/)
const tag = env("RELEASE_TAG", /^v\d+\.\d+\.\d+$/)
const kind = env("BASELINE_KIND", /^(product|measurement|both)$/)
const baseCommit = env("GITHUB_SHA", /^[0-9a-f]{40}$/)
const promotionRunId = env("GITHUB_RUN_ID", /^[1-9]\d*$/)
const actor = env("GITHUB_ACTOR", /^[A-Za-z0-9_-]+(?:\[bot\])?$/)
if (process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" || process.env.GITHUB_REF !== "refs/heads/main")
	throw new Error("Promotion requires a manual main run")

const api = async (endpoint: string): Promise<unknown> => JSON.parse(await run("api", `repos/${repo}/${endpoint}`))
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-promotion-"))
try {
	// EvalBaselines.PromotionsAuthorized: require successful evaluation provenance and a matching published release.
	const source = await api(`actions/runs/${runId}/attempts/${attempt}`)
	const sourceSha = validatePromotionSource(source, repo)
	if (!isObject(source) || typeof source.head_branch !== "string") throw new Error("Missing source ref")
	const sourceRef = source.head_branch === "main" ? "refs/heads/main" : `refs/tags/${source.head_branch}`
	const release = await api(`releases/tags/${tag}`)
	const commit = await api(`commits/${tag}`)
	validatePublishedRelease(release, tag, commit, sourceSha)
	await run(
		"run",
		"download",
		runId,
		"--repo",
		repo,
		"--name",
		`agent-evals-${sourceSha}-${runId}-${attempt}`,
		"--dir",
		scratch,
	)
	const evidence = validateEvidence(
		JSON.parse(await fs.readFile(path.join(scratch, "release-evidence.json"), "utf8")),
	)
	if (
		evidence.ref !== sourceRef ||
		evidence.repository !== repo ||
		evidence.runId !== runId ||
		evidence.runAttempt !== attempt ||
		evidence.result.pins.commit !== sourceSha
	)
		throw new Error("Artifact provenance differs")
	const packageFile = await api(`contents/src/package.json?ref=${sourceSha}`)
	if (!isObject(packageFile) || typeof packageFile.content !== "string") throw new Error("Missing release version")
	const pkg: unknown = JSON.parse(Buffer.from(packageFile.content, "base64").toString("utf8"))
	if (!isObject(pkg) || pkg.version !== evidence.extensionVersion) throw new Error("Extension version differs")
	const root = path.resolve(BASELINE_ROOT)
	const index = validateIndex(JSON.parse(await fs.readFile(path.join(root, "index.json"), "utf8")))
	if (kind === "product" && index.measurement) {
		const measurement = await loadBaseline(root, index.measurement)
		if (!comparePins(measurement.record.evidence.result.pins, evidence.result.pins).compatible)
			throw new Error("Promote a new measurement baseline explicitly with both or measurement")
	}
	if (kind === "product" && !index.measurement) throw new Error("Establish a measurement baseline first")
	const baseline = prepareBaselinePromotion(evidence, {
		approved: true,
		provenance: true,
		releaseCommit: sourceSha,
		releaseTag: tag,
		releaseUrl: `https://github.com/${repo}/releases/tag/${tag}`,
		actor,
		promotionRunId,
	})
	if ((await exec("git", ["rev-parse", "HEAD"])).stdout.trim() !== baseCommit)
		throw new Error("Promotion checkout differs from its dispatch commit")

	const proposal: BaselineProposal = {
		version: 1,
		repository: repo,
		baseCommit,
		runId: promotionRunId,
		runAttempt: env("GITHUB_RUN_ATTEMPT", /^[1-9]\d*$/),
		kind: kind === "product" ? "product" : kind === "measurement" ? "measurement" : "both",
		beforeIndex: index,
		baseline,
	}
	const out = process.env.PROMOTION_OUT
	if (!out) throw new Error("Missing proposal output directory")
	const proposalFile = path.join(out, "proposal.json")
	await safeWriteJson(proposalFile, proposal, { prettyPrint: true })
	const content = await fs.readFile(proposalFile, "utf8")
	const digest = sha256Hex(content)
	parseBaselineProposal(content, digest)

	if (process.env.GITHUB_OUTPUT)
		await fs.appendFile(process.env.GITHUB_OUTPUT, `proposal_digest=${digest}\nrecord_id=${baseline.id}\n`)
	if (process.env.GITHUB_STEP_SUMMARY)
		await fs.appendFile(
			process.env.GITHUB_STEP_SUMMARY,
			`Baseline proposal prepared for Zoomote. Record: \`${baseline.id}\`. SHA-256: \`${digest}\`.\n`,
		)
} finally {
	await fs.rm(scratch, { recursive: true, force: true })
}
