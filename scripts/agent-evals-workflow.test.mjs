import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { describe, it } from "node:test"
import { runInNewContext } from "node:vm"
import { parse } from "yaml"

const workflow = parse(fs.readFileSync(new URL("../.github/workflows/agent-evals.yml", import.meta.url), "utf8"))
const job = workflow.jobs.evaluate
const candidate = job.steps.find((step) => step.id === "candidate")

describe("coding evaluation workflow", () => {
	// EvalWorkflow.SecretsAuthorized: only main dispatch or the temporary branch push can receive secrets.
	it("accepts only the approved event and ref pairs in the bounded trigger domain", () => {
		for (const event of ["workflow_dispatch", "pull_request", "pull_request_target", "push"]) {
			for (const ref of ["refs/heads/main", "refs/heads/issue/2085", "refs/heads/feature", "refs/tags/v1.0.0"]) {
				const allowed = runInNewContext(job.if, { github: { event_name: event, ref } }, { timeout: 1000 })
				const expected =
					(event === "workflow_dispatch" && ref === "refs/heads/main") ||
					(event === "push" && ref === "refs/heads/issue/2085")
				assert.equal(allowed, expected, `${event}: ${ref}`)
			}
		}
	})

	it("requires environment approval and read-only permissions for main and temporary branch runs", () => {
		assert.deepEqual(workflow.on, { workflow_dispatch: null, push: { branches: ["issue/2085"] } })
		assert.deepEqual(Object.keys(workflow.jobs), ["evaluate"])
		assert.equal(job.environment, "final-vscode-review-smoke")
		assert.deepEqual(workflow.permissions, { contents: "read" })
		assert.equal(job.permissions, undefined)
		assert.equal(workflow.env, undefined)
		assert.equal(job.env, undefined)
		assert.equal(workflow.concurrency["cancel-in-progress"], false)
	})

	it("keeps preparation free of provider secrets and checks the checkout once before execution", () => {
		const prepare = job.steps.find((step) => step.name === "Prepare trust policy")
		assert.ok(prepare)
		assert.ok(job.steps.indexOf(prepare) < job.steps.indexOf(candidate))
		assert.doesNotMatch(JSON.stringify(prepare), /secrets\.|SOLHEIM_API_KEY/)
		assert.doesNotMatch(prepare.run, /git rev-parse|git status/)
		assert.equal((candidate.run.match(/git rev-parse HEAD/g) ?? []).length, 1)
		assert.equal((candidate.run.match(/git status/g) ?? []).length, 1)
	})

	it("pins checkout and actions, and restricts the secret to the bounded candidate step", () => {
		const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"))
		assert.deepEqual(checkout.with, { ref: "${{ github.sha }}", "persist-credentials": false })
		for (const step of job.steps.filter((step) => step.uses && !step.uses.startsWith("./"))) {
			assert.match(step.uses.split("@")[1], /^[0-9a-f]{40}$/)
		}
		const secrets = job.steps.filter((step) => JSON.stringify(step).includes("secrets."))
		assert.deepEqual(secrets, [candidate])
		assert.equal(candidate.env.SOLHEIM_API_KEY, "${{ secrets.FINAL_SMOKE_OPENAI_API_KEY }}")
		assert.equal(candidate.env.CODING_EVALS_SIDE, "candidate")
		assert.equal(candidate.env.CANDIDATE_SHA, "${{ github.sha }}")
		assert.ok(candidate["timeout-minutes"] < job["timeout-minutes"])
		assert.match(candidate.run, /coding-evals:side --reps 3/)
		assert.doesNotMatch(candidate.run, /coding-evals:compare/)
	})

	it("keeps reports and traces for 90 days, including after a failed candidate", () => {
		const upload = job.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"))
		assert.equal(upload.with["retention-days"], 90)
		assert.match(upload.with.path, /side-results\.json/)
		assert.match(upload.with.path, /candidate-report\.md/)
		assert.match(upload.with.path, /\/artifacts/)
		assert.equal(
			upload.if,
			"${{ !cancelled() && (steps.candidate.outcome == 'success' || steps.candidate.outcome == 'failure') }}",
		)
	})
})

function scenario(run) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evals-workflow-"))
	try {
		const git = (...args) => {
			const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" })
			assert.equal(result.status, 0, result.stderr)
			return result.stdout.trim()
		}
		git("init", "--quiet")
		git(
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"--allow-empty",
			"-m",
			"initial",
		)
		const sha = git("rev-parse", "HEAD")
		const out = path.join(dir, "results")
		const summary = path.join(dir, "summary.md")
		fs.mkdirSync(out)
		const result = {
			pins: { side: "candidate", commit: sha, suiteId: "coding-basic-v1" },
			runs: ["clamp-range", "slugify-text", "parse-csv-line", "format-bytes", "deep-get"].flatMap((fixtureName) =>
				[0, 1, 2].map((repIndex) => ({ fixtureName, repIndex, outcome: { outcome: "correct" } })),
			),
		}
		const env = { ...process.env, CANDIDATE_SHA: sha, EVAL_OUT: out, GITHUB_STEP_SUMMARY: summary }
		run({ dir, out, summary, result, env })
	} finally {
		fs.rmSync(dir, { recursive: true, force: true })
	}
}

describe("candidate execution guard", () => {
	// EvalWorkflow.ExecutionTrusted: provider execution needs the exact, clean tree.
	for (const state of ["clean", "wrong commit", "modified tree", "wrong commit and modified tree"]) {
		it(`checks ${state} before starting provider execution`, () =>
			scenario(({ dir, env }) => {
				const bin = path.join(dir, ".git", "test-bin")
				const marker = path.join(dir, ".git", "executed")
				fs.mkdirSync(bin)
				fs.writeFileSync(path.join(bin, "xvfb-run"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
				if (state.includes("wrong commit")) env.CANDIDATE_SHA = "a".repeat(40)
				if (state.includes("modified tree")) fs.writeFileSync(path.join(dir, "unapproved"), "changed")
				// Keep output outside the checkout, as runner.temp is in Actions.
				fs.rmSync(env.EVAL_OUT, { recursive: true })
				const executed = spawnSync("bash", ["-c", candidate.run], {
					cwd: dir,
					env: { ...env, TRUST_FILE: "/unused", PATH: `${bin}:${env.PATH}` },
					encoding: "utf8",
				})
				assert.equal(executed.status === 0, state === "clean", executed.stderr)
				assert.equal(fs.existsSync(marker), state === "clean")
			}))
	}
})

describe("candidate summary", () => {
	const script = new URL("./agent-evals-summary.sh", import.meta.url)
	// EvalWorkflow.SummaryBound: accept only a complete candidate for unchanged HEAD.
	for (const state of [
		"complete",
		"missing",
		"wrong commit",
		"missing repetition",
		"duplicate repetition",
		"unknown outcome",
		"wrong side",
		"wrong suite",
		"unknown fixture",
		"head moved",
	]) {
		it(`handles ${state} results`, () =>
			scenario(({ dir, out, summary, result, env }) => {
				if (state === "wrong commit") result.pins.commit = "b".repeat(40)
				if (state === "missing repetition") result.runs.pop()
				if (state === "duplicate repetition") result.runs[0].repIndex = 1
				if (state === "unknown outcome") result.runs[0].outcome.outcome = "unknown"
				if (state === "wrong side") result.pins.side = "baseline"
				if (state === "wrong suite") result.pins.suiteId = "other-suite"
				if (state === "unknown fixture") result.runs[0].fixtureName = "unregistered"
				if (state === "head moved") {
					env.CANDIDATE_SHA = "c".repeat(40)
					result.pins.commit = env.CANDIDATE_SHA
				}
				if (state !== "missing") fs.writeFileSync(path.join(out, "side-results.json"), JSON.stringify(result))
				const rendered = spawnSync("bash", [script.pathname], { cwd: dir, env, encoding: "utf8" })
				assert.equal(rendered.status === 0, state === "complete", rendered.stderr)
				if (state === "complete") {
					const markdown = fs.readFileSync(summary, "utf8")
					assert.match(markdown, /Candidate results only/)
					assert.match(markdown, /\| clamp-range \| 3 \| 0 \| 0 \| 0 \| 0 \|/)
					assert.equal(markdown, fs.readFileSync(path.join(out, "candidate-report.md"), "utf8"))
				} else {
					assert.equal(fs.existsSync(path.join(out, "candidate-report.md")), false)
				}
			}))
	}

	for (const outcome of ["correct", "incorrect", "timed-out", "grading-failure", "infrastructure-failure"]) {
		it(`accepts complete results with ${outcome} outcomes`, () =>
			scenario(({ dir, out, summary, result, env }) => {
				for (const run of result.runs) run.outcome.outcome = outcome
				fs.writeFileSync(path.join(out, "side-results.json"), JSON.stringify(result))
				const rendered = spawnSync("bash", [script.pathname], { cwd: dir, env, encoding: "utf8" })
				assert.equal(rendered.status, 0, rendered.stderr)
				const column = [
					"correct",
					"incorrect",
					"timed-out",
					"grading-failure",
					"infrastructure-failure",
				].indexOf(outcome)
				const cells = [0, 0, 0, 0, 0]
				cells[column] = 3
				assert.ok(fs.readFileSync(summary, "utf8").includes(`| clamp-range | ${cells.join(" | ")} |`))
			}))
	}
})
