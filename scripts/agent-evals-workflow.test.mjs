import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { describe, it } from "node:test"
import { runInNewContext } from "node:vm"
import { createRequire } from "node:module"
import { parse } from "yaml"
import { fileURLToPath, pathToFileURL } from "node:url"

const workflow = parse(fs.readFileSync(new URL("../.github/workflows/agent-evals.yml", import.meta.url), "utf8"))
const job = workflow.jobs.evaluate
const candidate = job.steps.find((step) => step.id === "candidate")
const tsxLoader = createRequire(import.meta.url).resolve("tsx")
const summaryScript = new URL("./agent-evals/coding-summary.mts", import.meta.url)
const runSummary = (cwd, env, script = summaryScript) =>
	spawnSync(process.execPath, ["--import", tsxLoader, fileURLToPath(script)], { cwd, env, encoding: "utf8" })
const setOutcome = (run, outcome) => {
	run.outcome = { outcome, reason: "test" }
	run.metrics.outcome = { ...run.outcome }
}

describe("coding evaluation workflow", () => {
	// EvalWorkflow.SecretsAuthorized: only manual main runs receive credentials after approval.
	it("accepts only the approved event and ref pairs in the bounded trigger domain", () => {
		for (const event of ["workflow_dispatch", "pull_request", "pull_request_target", "push"]) {
			for (const ref of ["refs/heads/main", "refs/heads/issue/2085", "refs/heads/feature", "refs/tags/v1.0.0"]) {
				const allowed = runInNewContext(job.if, { github: { event_name: event, ref } }, { timeout: 1000 })
				const expected = event === "workflow_dispatch" && ref === "refs/heads/main"
				assert.equal(allowed, expected, `${event}: ${ref}`)
			}
		}
	})

	it("requires environment approval and read-only permissions for manual main runs", () => {
		assert.deepEqual(workflow.on, { workflow_dispatch: null })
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
		assert.match(candidate.run, /coding-evals:side --trust-file/)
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

	it("uses the shared TypeScript summary command without provider credentials", () => {
		const summary = job.steps.find((step) => step.name === "Write candidate summary")
		assert.equal(summary.run, "node --import tsx scripts/agent-evals/coding-summary.mts")
		assert.doesNotMatch(JSON.stringify(summary), /secrets\./)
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
			pins: {
				side: "candidate",
				commit: sha,
				suiteId: "coding-basic-v1",
				suiteDigest: "suite-digest",
				settingsDigest: "settings-digest",
				modelIdentifier: "test-model",
				graderVersion: "test-grader",
				graderImageDigest: "test-image",
				runnerEnvironment: { os: "linux", nodeVersion: "v22.23.4", vscodeTarget: "1.100.0" },
			},
			runs: ["clamp-range", "slugify-text", "parse-csv-line", "format-bytes", "deep-get"].flatMap((fixtureName) =>
				[0, 1, 2].map((repIndex) => ({
					fixtureName,
					repIndex,
					outcome: { outcome: "correct", reason: "test" },
					metrics: {
						fixtureName,
						repIndex,
						outcome: { outcome: "correct", reason: "test" },
						durationMs: 1000,
						cost: { accountingComplete: false, estimated: { available: false, reason: "notConfigured" } },
					},
				})),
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
	it("keeps untrusted result values out of failure diagnostics", () =>
		scenario(({ dir, out, summary, result, env }) => {
			const privateValue = "private-input-value\n::error::untrusted"
			result.pins.side = privateValue
			fs.writeFileSync(path.join(out, "side-results.json"), JSON.stringify(result))
			const rendered = runSummary(dir, env)
			assert.equal(rendered.status, 1, rendered.stderr)
			assert.ok(!`${rendered.stdout}${rendered.stderr}${fs.readFileSync(summary, "utf8")}`.includes(privateValue))
			assert.equal(fs.existsSync(path.join(out, "candidate-report.md")), false)
		}))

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
		"invalid metrics",
		"mismatched outcome",
		"missing pin",
		"mismatched metrics key",
	]) {
		it(`handles ${state} results`, () =>
			scenario(({ dir, out, summary, result, env }) => {
				if (state === "wrong commit") result.pins.commit = "b".repeat(40)
				if (state === "missing repetition") result.runs.pop()
				if (state === "duplicate repetition") result.runs[0].repIndex = 1
				if (state === "unknown outcome") result.runs[0].outcome.outcome = "unknown"
				if (state === "mismatched outcome") result.runs[0].outcome.outcome = "infrastructure-failure"
				if (state === "invalid metrics") result.runs[0].metrics.durationMs = null
				if (state === "missing pin") delete result.pins.settingsDigest
				if (state === "mismatched metrics key") result.runs[0].metrics.fixtureName = "deep-get"
				if (state === "wrong side") result.pins.side = "baseline"
				if (state === "wrong suite") result.pins.suiteId = "other-suite"
				if (state === "unknown fixture") result.runs[0].fixtureName = "unregistered"
				if (state === "head moved") {
					env.CANDIDATE_SHA = "c".repeat(40)
					result.pins.commit = env.CANDIDATE_SHA
				}
				if (state !== "missing") fs.writeFileSync(path.join(out, "side-results.json"), JSON.stringify(result))
				const rendered = runSummary(dir, env)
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
		it(`reports complete results with ${outcome} outcomes and checks infrastructure health`, () =>
			scenario(({ dir, out, summary, result, env }) => {
				for (const run of result.runs) setOutcome(run, outcome)
				fs.writeFileSync(path.join(out, "side-results.json"), JSON.stringify(result))
				const rendered = runSummary(dir, env)
				const infrastructureFailure = outcome === "infrastructure-failure" || outcome === "grading-failure"
				assert.equal(rendered.status, infrastructureFailure ? 1 : 0, rendered.stderr)
				assert.equal(fs.readFileSync(summary, "utf8").includes("**Evaluation failed:**"), infrastructureFailure)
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

	for (const outcome of ["grading-failure", "infrastructure-failure"]) {
		it(`fails a mixed report with one ${outcome} and preserves the report`, () =>
			scenario(({ dir, out, summary, result, env }) => {
				setOutcome(result.runs[0], outcome)
				fs.writeFileSync(path.join(out, "side-results.json"), JSON.stringify(result))
				const rendered = runSummary(dir, env)
				assert.equal(rendered.status, 1, rendered.stderr)
				assert.match(rendered.stdout, /::error::/)
				const report = fs.readFileSync(path.join(out, "candidate-report.md"), "utf8")
				assert.equal(report, fs.readFileSync(summary, "utf8"))
				assert.match(report, /failed in 1 of 15 attempts/)
			}))
	}
})

// EvalScriptPath.ScriptPathPreserved: Node receives the original script path.
it("launches file URLs from each supported checkout path", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "eval-path-"))
	try {
		for (const name of ["Zoo", "Zoo Code", "Zoo%Code", "Zoo-é"]) {
			const directory = path.join(root, name)
			fs.mkdirSync(directory)
			const script = path.join(directory, "summary.mjs")
			fs.writeFileSync(script, 'console.log("path-ready")')
			const result = runSummary(root, process.env, pathToFileURL(script))
			assert.equal(result.status, 0, result.stderr)
			assert.equal(result.stdout.trim(), "path-ready")
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})
