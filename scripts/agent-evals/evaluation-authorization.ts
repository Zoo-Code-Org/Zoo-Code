const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const TAG_REF = /^refs\/tags\/v\d+\.\d+\.\d+$/

// EvalWorkflow.SecretsAuthorized: protected main dispatches or stable-tag events only.
export function evaluationRefAllowed(event: string, ref: string, protectedRef: boolean): boolean {
	return (
		protectedRef &&
		((event === "workflow_dispatch" && ref === "refs/heads/main") ||
			(["workflow_dispatch", "push"].includes(event) && TAG_REF.test(ref)))
	)
}

// EvalWorkflow.ReleaseReviewed: a tag authorizes only the exact same-repository release PR head.
export function releasePullRequest(value: unknown, repository: string, sha: string, tag: string): number | undefined {
	if (
		!object(value) ||
		value.draft !== false ||
		!object(value.head) ||
		!object(value.base) ||
		!object(value.head.repo) ||
		!object(value.base.repo) ||
		value.head.repo.full_name !== repository ||
		value.base.repo.full_name !== repository ||
		value.head.sha !== sha ||
		value.head.ref !== `release/${tag}` ||
		value.base.ref !== "main" ||
		!(value.state === "open" || (value.state === "closed" && typeof value.merged_at === "string")) ||
		typeof value.number !== "number" ||
		!Number.isSafeInteger(value.number) ||
		value.number < 1
	)
		return undefined
	return value.number
}

// reviewDecision stays APPROVED after a push unless stale reviews are dismissed, so bind an approval to the SHA.
// latestOpinionatedReviews skips comments, which would otherwise hide an approval.
export function releaseReviewApproved(value: unknown, sha: string): boolean {
	return (
		object(value) &&
		value.reviewDecision === "APPROVED" &&
		object(value.latestOpinionatedReviews) &&
		Array.isArray(value.latestOpinionatedReviews.nodes) &&
		value.latestOpinionatedReviews.nodes.some(
			(review) =>
				object(review) && review.state === "APPROVED" && object(review.commit) && review.commit.oid === sha,
		)
	)
}
