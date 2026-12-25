import assert from "node:assert/strict"
import fs from "node:fs"
import { it } from "node:test"
import { runInNewContext } from "node:vm"
import { parse } from "yaml"

const workflow = parse(
	fs.readFileSync(new URL("../.github/workflows/agent-evals-performance.yml", import.meta.url), "utf8"),
)
it("accepts only main dispatches and keeps replay free of provider secrets", () => {
	for (const event_name of ["workflow_dispatch", "push", "pull_request", "pull_request_target"]) {
		for (const ref of ["refs/heads/main", "refs/heads/feature", "refs/tags/v1.0.0"]) {
			assert.equal(
				runInNewContext(workflow.jobs.replay.if, { github: { event_name, ref } }),
				event_name === "workflow_dispatch" && ref === "refs/heads/main",
			)
		}
	}
	assert.deepEqual(workflow.permissions, { contents: "read" })
	assert.equal(JSON.stringify(workflow).includes("secrets."), false)
	assert.equal(
		workflow.jobs.replay.steps.find((step) => step.uses?.startsWith("actions/checkout@")).with[
			"persist-credentials"
		],
		false,
	)
})

it("uses a reviewed trust file and resolves runner paths in a step", () => {
	assert.equal(workflow.jobs.replay.env.TRUST_FILE, "scripts/agent-evals/performance-approved-commits.json")
	assert.equal(JSON.stringify(workflow.jobs.replay.env).includes("runner."), false)
	const gate = workflow.jobs.replay.steps.find((step) => step.name === "Validate approved inputs").run
	assert.match(gate, /assertCommitsApproved/)
	assert.doesNotMatch(gate, /safeWriteJson|writeFile|approvedCommits:/)
})
