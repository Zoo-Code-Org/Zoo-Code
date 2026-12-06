import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { evaluationRefAllowed, releasePullRequest, releaseReviewApproved } from "./evaluation-authorization.ts"

const repository = "Zoo-Code-Org/Zoo-Code"
const sha = "a".repeat(40)
const tag = "v3.82.0"
const pull = () => ({
	number: 12,
	draft: false,
	state: "open",
	merged_at: null,
	head: { sha, ref: `release/${tag}`, repo: { full_name: repository } },
	base: { ref: "main", repo: { full_name: repository } },
})

describe("evaluation authorization", () => {
	// EvalWorkflow.SecretsAuthorized: exact tag syntax and protected refs are required.
	for (const event of ["workflow_dispatch", "push", "pull_request", "pull_request_target"]) {
		for (const ref of [
			"refs/heads/main",
			"refs/heads/release/v3.82.0",
			"refs/tags/v3.82.0",
			"refs/tags/vbad",
			"refs/tags/v3.82.0-rc.1",
		]) {
			for (const protectedRef of [false, true])
				it(`${event}, ${ref}, protected=${protectedRef}`, () => {
					const expected =
						protectedRef &&
						((event === "workflow_dispatch" && ref === "refs/heads/main") ||
							(["workflow_dispatch", "push"].includes(event) && ref === "refs/tags/v3.82.0"))
					assert.equal(evaluationRefAllowed(event, ref, protectedRef), expected)
				})
		}
	}
	// EvalWorkflow.ReleaseReviewed: membership in a PR is not approval of this exact head.
	for (const field of ["draft", "head SHA", "head repo", "base repo", "base", "branch", "closed", "number"])
		it(`checks release PR ${field}`, () => {
			const candidate = pull()
			assert.equal(releasePullRequest(candidate, repository, sha, tag), 12)
			if (field === "draft") candidate.draft = true
			if (field === "head SHA") candidate.head.sha = "b".repeat(40)
			if (field === "head repo") candidate.head.repo.full_name = "other/fork"
			if (field === "base repo") candidate.base.repo.full_name = "other/fork"
			if (field === "base") candidate.base.ref = "other"
			if (field === "branch") candidate.head.ref = "other"
			if (field === "closed") candidate.state = "closed"
			if (field === "number") candidate.number = -1
			assert.equal(releasePullRequest(candidate, repository, sha, tag), undefined)
		})
	// EvalWorkflow.ReleaseReviewed: a tag runs only with an approving review on the tagged commit.
	const review = (approvals: { state: string; oid: string }[]) => ({
		reviewDecision: "APPROVED",
		latestOpinionatedReviews: { nodes: approvals.map(({ state, oid }) => ({ state, commit: { oid } })) },
	})
	it("accepts an approval of the exact head", () => {
		assert.equal(releaseReviewApproved(review([{ state: "APPROVED", oid: sha }]), sha), true)
	})
	it("accepts an approval of the exact head after the approver comments", () => {
		const value = {
			...review([{ state: "APPROVED", oid: sha }]),
			latestReviews: { nodes: [{ state: "COMMENTED", commit: { oid: sha } }] },
		}
		assert.equal(releaseReviewApproved(value, sha), true)
	})
	const earlier = "b".repeat(40)
	for (const [name, value] of [
		["review required", { ...review([{ state: "APPROVED", oid: sha }]), reviewDecision: "REVIEW_REQUIRED" }],
		["approval of an earlier head", review([{ state: "APPROVED", oid: earlier }])],
		[
			"comment on the head",
			review([
				{ state: "COMMENTED", oid: sha },
				{ state: "APPROVED", oid: earlier },
			]),
		],
		["no reviews", review([])],
		["missing reviews", { reviewDecision: "APPROVED" }],
		["malformed review", { ...review([]), latestOpinionatedReviews: { nodes: [null] } }],
	] as const)
		it(`rejects a release review with ${name}`, () => {
			assert.equal(releaseReviewApproved(value, sha), false)
		})
})
