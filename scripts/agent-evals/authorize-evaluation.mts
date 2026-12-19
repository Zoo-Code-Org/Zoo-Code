import { execFile } from "node:child_process"
import { promisify } from "node:util"
import fs from "node:fs/promises"
import { fetchBaselineSnapshot } from "./release-baselines.ts"
import { evaluationRefAllowed, releasePullRequest, releaseReviewApproved } from "./evaluation-authorization.ts"

const exec = promisify(execFile)
const ref = process.env.GITHUB_REF ?? ""
const event = process.env.GITHUB_EVENT_NAME ?? ""
if (!evaluationRefAllowed(event, ref, process.env.IS_PROTECTED_REF === "true"))
	throw new Error("Evaluation requires a protected main dispatch or stable tag")
if (ref.startsWith("refs/tags/")) {
	const repository = process.env.GITHUB_REPOSITORY ?? ""
	const sha = process.env.CANDIDATE_SHA ?? ""
	if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !/^[0-9a-f]{40}$/.test(sha))
		throw new Error("Invalid evaluation identity")
	const tag = ref.slice("refs/tags/".length)
	const api = async (...args: string[]): Promise<unknown> =>
		JSON.parse((await exec("gh", ["api", ...args], { maxBuffer: 8 * 1024 * 1024 })).stdout)
	const current = await api(`repos/${repository}/commits/${tag}`)
	if (typeof current !== "object" || current === null || !("sha" in current) || current.sha !== sha)
		throw new Error("Release tag moved")
	const pkg: unknown = JSON.parse(await fs.readFile("src/package.json", "utf8"))
	if (typeof pkg !== "object" || pkg === null || !("version" in pkg) || `v${pkg.version}` !== tag)
		throw new Error("Release tag and extension version differ")
	const pages = await api(`repos/${repository}/commits/${sha}/pulls?per_page=100`, "--paginate", "--slurp")
	if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error("Invalid release PR response")
	let approved = false
	for (const candidate of pages.flat()) {
		const number = releasePullRequest(candidate, repository, sha, tag)
		if (!number) continue
		const response = await api(
			"graphql",
			"-f",
			`owner=${repository.split("/")[0]}`,
			"-f",
			`name=${repository.split("/")[1]}`,
			"-F",
			`number=${number}`,
			"-f",
			"query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewDecision latestOpinionatedReviews(first:100){nodes{state commit{oid}}}}}}",
		)
		const record = response as { data?: { repository?: { pullRequest?: unknown } } }
		if (releaseReviewApproved(record.data?.repository?.pullRequest, sha)) {
			approved = true
			break
		}
	}
	if (!approved) throw new Error("The exact tagged commit needs fresh release PR approval")
}

const registry = process.env.BASELINE_DIRECTORY
const repository = process.env.GITHUB_REPOSITORY ?? ""
if (!registry || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
	throw new Error("Missing baseline snapshot configuration")
const registryCommit = await fetchBaselineSnapshot(
	async (endpoint) =>
		JSON.parse(
			(await exec("gh", ["api", `repos/${repository}/${endpoint}`], { maxBuffer: 16 * 1024 * 1024 })).stdout,
		),
	registry,
)
if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT, `registry_commit=${registryCommit}\n`)
