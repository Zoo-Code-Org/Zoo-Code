import assert from "node:assert/strict"
import process from "node:process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { describe, it } from "node:test"
import { runInNewContext } from "node:vm"
import { createRequire } from "node:module"
import { parse } from "yaml"
import { URL, fileURLToPath, pathToFileURL } from "node:url"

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
	// EvalWorkflow.SecretsAuthorized: only approved protected refs reach the environment.
	it("accepts only protected main dispatches and stable tag events", () => {
		for (const event of ["workflow_dispatch", "pull_request", "pull_request_target", "push"]) {
			for (const ref of [
				"refs/heads/main",
				"refs/heads/release/v3.82.0",
				"refs/tags/v3.82.0",
				"refs/tags/other",
			]) {
				for (const protectedRef of [false, true]) {
					const allowed = runInNewContext(job.if, {
						github: { event_name: event, ref, ref_protected: protectedRef },
						startsWith: (value, prefix) => value.startsWith(prefix),
					})
					const expected =
						protectedRef &&
						((event === "workflow_dispatch" && ref === "refs/heads/main") ||
							(["push", "workflow_dispatch"].includes(event) && ref === "refs/tags/v3.82.0"))
					assert.equal(allowed, expected, `${event}: ${ref}: ${protectedRef}`)
				}
			}
		}
	})

	it("requires environment approval and read-only permissions", () => {
		assert.deepEqual(workflow.on, { workflow_dispatch: null, push: { tags: ["v*.*.*"] } })
		assert.equal(job["continue-on-error"], undefined)

		assert.deepEqual(Object.keys(workflow.jobs), ["evaluate"])
		assert.equal(job.environment, "final-vscode-review-smoke")
		assert.deepEqual(workflow.permissions, { contents: "read", "pull-requests": "read" })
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
		// Actions sets GITHUB_REPOSITORY, which switches the summary to baseline comparison.
		const { GITHUB_REPOSITORY: _repository, ...hostEnv } = process.env
		const env = { ...hostEnv, CANDIDATE_SHA: sha, EVAL_OUT: out, GITHUB_STEP_SUMMARY: summary }
		run({ dir, out, summary, result, env })
	} finally {
		fs.rmSync(dir, { recursive: true, force: true })
	}
}

describe("candidate execution guard", () => {
	// EvalWorkflow.ExecutionTrusted: provider execution needs the exact, clean tree.
	for (const state of [
		"clean",
		"wrong commit",
		"modified tree",
		"wrong commit and modified tree",
		"empty key",
		"unset key",
	]) {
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
				const providerEnv = {
					...env,
					SOLHEIM_API_KEY: "fake-key",
					TRUST_FILE: "/unused",
					PATH: `${bin}:${env.PATH}`,
				}
				if (state === "empty key") providerEnv.SOLHEIM_API_KEY = ""
				if (state === "unset key") delete providerEnv.SOLHEIM_API_KEY
				const executed = spawnSync("bash", ["-c", candidate.run], {
					cwd: dir,
					env: providerEnv,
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

describe("release evaluation evidence", () => {
	for (const state of ["first baseline", "corrupt baseline", "missing registry commit"]) {
		it(`handles ${state} from the exact candidate checkout`, () =>
			scenario(({ dir, out, result, env }) => {
				fs.mkdirSync(path.join(dir, "src"))
				fs.writeFileSync(path.join(dir, "src/package.json"), JSON.stringify({ version: "3.82.0" }))
				const root = path.join(dir, "scripts/agent-evals/baselines")
				fs.mkdirSync(root, { recursive: true })
				const id = "a".repeat(64)
				fs.writeFileSync(
					path.join(root, "index.json"),
					JSON.stringify({ version: 1, ...(state === "corrupt baseline" ? { product: id } : {}) }),
				)
				if (state === "corrupt baseline") fs.writeFileSync(path.join(root, `${id}.json`), "{}")
				for (const run of result.runs) {
					run.metrics.usage = {}
					run.metrics.accounting = { status: "partial", reasons: [] }
					run.metrics.toolCalls = { totalAttempts: { available: false } }
				}
				fs.writeFileSync(path.join(out, "side-results.json"), JSON.stringify(result))
				const rendered = runSummary(dir, {
					...env,
					GITHUB_REPOSITORY: "Zoo-Code-Org/Zoo-Code",
					GITHUB_RUN_ID: "123",
					GITHUB_RUN_ATTEMPT: "1",
					GITHUB_REF: "refs/heads/main",
					...(state === "missing registry commit" ? {} : { BASELINE_REGISTRY_COMMIT: "d".repeat(40) }),
				})
				assert.equal(rendered.status, state === "first baseline" ? 0 : 1, rendered.stderr)
				if (state === "first baseline") {
					const report = JSON.parse(fs.readFileSync(path.join(out, "release-report.json"), "utf8"))
					assert.equal(report.candidate.result.pins.commit, env.CANDIDATE_SHA)
					assert.equal(report.registryCommit, "d".repeat(40))
					assert.match(fs.readFileSync(path.join(out, "candidate-report.md"), "utf8"), /No approved baseline/)
				} else assert.equal(fs.existsSync(path.join(out, "release-evidence.json")), false)
			}))
	}
})

const promotionWorkflow = parse(
	fs.readFileSync(new URL("../.github/workflows/agent-evals-promote.yml", import.meta.url), "utf8"),
)
describe("baseline promotion workflow", () => {
	it("requires separate approval on manual main runs and never receives the provider key", () => {
		const promotion = promotionWorkflow.jobs.promote
		for (const event of ["workflow_dispatch", "pull_request", "pull_request_target", "push"]) {
			for (const ref of ["refs/heads/main", "refs/heads/feature", "refs/tags/v1.0.0"]) {
				assert.equal(
					runInNewContext(promotion.if, { github: { event_name: event, ref } }),
					event === "workflow_dispatch" && ref === "refs/heads/main",
				)
			}
		}
		assert.equal(promotion.environment, "agent-evals-baseline-promotion")
		assert.deepEqual(promotionWorkflow.permissions, { contents: "read" })
		assert.deepEqual(promotion.permissions, { contents: "read", actions: "read" })
		assert.deepEqual(Object.keys(promotionWorkflow.on), ["workflow_dispatch"])
		assert.doesNotMatch(JSON.stringify(promotionWorkflow), /FINAL_SMOKE_OPENAI_API_KEY|SOLHEIM_API_KEY/)
		const writer = promotion.steps.find((step) => step.env?.GH_TOKEN)
		assert.equal(writer.run, "node --import tsx scripts/agent-evals/promote-baseline.mts")
		assert.deepEqual(
			promotion.steps.filter((step) => JSON.stringify(step).includes("github.token")),
			[writer],
		)
		assert.ok(writer.env.RELEASE_TAG.includes("inputs.release_tag"))
		assert.doesNotMatch(writer.run, /\$\{\{/)
		const upload = promotion.steps.find((step) => step.id === "proposal")
		const notify = promotion.steps.find((step) => step.name === "Ask Zoomote to open the baseline PR")
		assert.ok(promotion.steps.indexOf(writer) < promotion.steps.indexOf(upload))
		assert.ok(promotion.steps.indexOf(upload) < promotion.steps.indexOf(notify))
		assert.equal(upload.with["if-no-files-found"], "error")
		for (const outcome of ["success", "failure", "skipped", "cancelled"]) {
			assert.equal(
				runInNewContext(notify.if.slice(3, -2), { success: () => true, steps: { proposal: { outcome } } }),
				outcome === "success",
			)
		}
		assert.equal(notify.run, "node --import tsx scripts/agent-evals/notify-baseline.mts")
		assert.deepEqual(Object.keys(notify.env).sort(), [
			"BASELINE_RECORD_ID",
			"DISCORD_RELEASE_WEBHOOK_URL",
			"PROPOSAL_DIGEST",
		])
	})
})

for (const state of ["approved", "wrong artifact commit", "wrong artifact attempt", "main moved", "checkout differs"]) {
	it(`runs promotion with controlled GitHub responses: ${state}`, () =>
		scenario(({ dir, result, env }) => {
			for (const run of result.runs) {
				run.fixtureVersion = "1.0.0"
				run.metrics.usage = {}
				run.metrics.accounting = { status: "partial", reasons: [] }
				run.metrics.toolCalls = { totalAttempts: { available: false } }
			}
			const evidence = {
				version: 1,
				ref: "refs/heads/main",
				repetitions: 3,
				fixtureNames: [...new Set(result.runs.map((run) => run.fixtureName))],
				repository: "Zoo-Code-Org/Zoo-Code",
				extensionVersion: "3.82.0",
				runId: "123",
				runAttempt: state === "wrong artifact attempt" ? "2" : "1",
				result,
			}
			if (state === "wrong artifact commit") result.pins.commit = "b".repeat(40)
			const fixture = path.join(dir, ".git/evidence.json")
			fs.writeFileSync(fixture, JSON.stringify(evidence))
			const root = path.join(dir, "scripts/agent-evals/baselines")
			fs.mkdirSync(root, { recursive: true })
			fs.writeFileSync(path.join(root, "index.json"), '{"version":1}')
			const bin = path.join(dir, ".git/bin")
			const log = path.join(dir, ".git/requests.jsonl")
			fs.mkdirSync(bin)
			fs.writeFileSync(
				path.join(bin, "gh"),
				`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.REQUEST_LOG, JSON.stringify(args) + "\\n");
let response = {};
if (args[0] === "run") {
 const dir = args[args.indexOf("--dir") + 1];
 fs.copyFileSync(process.env.EVIDENCE_FILE, path.join(dir, "release-evidence.json"));
} else {
 const endpoint = args[1];
 if (endpoint.includes("actions/runs")) response = {event:"workflow_dispatch",head_branch:"main",path:".github/workflows/agent-evals.yml",conclusion:"success",repository:{full_name:"Zoo-Code-Org/Zoo-Code"},head_sha:process.env.CANDIDATE_SHA};
 else if (endpoint.includes("releases/tags")) response = {draft:false,prerelease:false,tag_name:"v3.82.0"};
 else if (endpoint.includes("contents/src/package.json")) response = {content:Buffer.from('{"version":"3.82.0"}').toString("base64")};
 else if (endpoint.includes("git/ref/heads/main")) response = {object:{sha:process.env.MAIN_SHA}};
 else if (endpoint.includes("git/commits")) response = {tree:{sha:"d".repeat(40)}};
 else if (endpoint.includes("commits/")) response = {sha:process.env.CANDIDATE_SHA};
 else process.exit(1);
}
console.log(JSON.stringify(response));
`,
				{ mode: 0o755 },
			)
			const promoted = runSummary(
				dir,
				{
					...env,
					PATH: `${bin}:${env.PATH}`,
					GITHUB_REPOSITORY: evidence.repository,
					GITHUB_EVENT_NAME: "workflow_dispatch",
					GITHUB_REF: "refs/heads/main",
					GITHUB_RUN_ID: "456",
					GITHUB_SHA: state === "checkout differs" ? "b".repeat(40) : env.CANDIDATE_SHA,
					GITHUB_RUN_ATTEMPT: "1",
					PROMOTION_OUT: path.join(dir, ".git/proposal"),
					GITHUB_ACTOR: "maintainer",
					EVALUATION_RUN_ID: "123",
					EVALUATION_RUN_ATTEMPT: "1",
					RELEASE_TAG: "v3.82.0",
					BASELINE_KIND: "both",
					EVIDENCE_FILE: fixture,
					REQUEST_LOG: log,
					MAIN_SHA: state === "main moved" ? "e".repeat(40) : env.CANDIDATE_SHA,
				},
				new URL("./agent-evals/promote-baseline.mts", import.meta.url),
			)
			const accepted = state === "approved" || state === "main moved"
			assert.equal(promoted.status, accepted ? 0 : 1, promoted.stderr)
			const requests = fs
				.readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
			assert.ok(!requests.some((args) => args.includes("POST") || args[0] === "pr"))
			assert.ok(!requests.some((args) => args.some((arg) => arg.includes("git/ref/heads/main"))))
			if (accepted) {
				const prepared = JSON.parse(fs.readFileSync(path.join(dir, ".git/proposal/proposal.json"), "utf8"))
				assert.equal(prepared.baseCommit, env.CANDIDATE_SHA)
			}
			assert.equal(fs.existsSync(path.join(dir, ".git/proposal/proposal.json")), accepted)
			assert.equal(fs.readFileSync(path.join(root, "index.json"), "utf8"), '{"version":1}')
			assert.deepEqual(fs.readdirSync(root), ["index.json"])

			assert.ok(!requests.some((args) => args.includes("merge") || args.includes("PATCH")))
		}))
}

const publishWorkflow = parse(
	fs.readFileSync(new URL("../.github/workflows/marketplace-publish.yml", import.meta.url), "utf8"),
)
describe("independent tag release evaluation", () => {
	it("does not depend on evaluation before requesting Marketplace approval", () => {
		const publish = publishWorkflow.jobs["publish-stable"]
		assert.deepEqual(publish.needs, ["check-pr-approval"])
		assert.equal(publishWorkflow.jobs["evaluate-release"], undefined)
		assert.equal(publish.if, undefined)
		assert.equal(publish.environment, "marketplace-production")
		assert.doesNotMatch(JSON.stringify(publishWorkflow), /agent-evals|evaluate-release|FINAL_SMOKE_OPENAI_API_KEY/)
		const verify = publish.steps.find((step) => step.name === "Verify release tag before publication")
		assert.ok(
			publish.steps.indexOf(verify) <
				publish.steps.findIndex((step) => step.name === "Publish to VS Code Marketplace"),
		)
		assert.match(verify.run, /test "\$current_sha" = "\$RELEASE_SHA"/)
	})

	it("authorizes the exact tagged release head before the provider step", () => {
		const authorization = job.steps.find((step) => step.id === "authorization")
		assert.equal(authorization.run, "node --import tsx scripts/agent-evals/authorize-evaluation.mts")
		assert.ok(job.steps.indexOf(authorization) < job.steps.indexOf(candidate))
		assert.equal(authorization.env.IS_PROTECTED_REF, "${{ github.ref_protected }}")
		// EvalWorkflow.ReleaseReviewed: no step before the review check can read a secret.
		const reviewed = job.steps.slice(0, job.steps.indexOf(authorization) + 1)
		assert.doesNotMatch(JSON.stringify(reviewed), /secrets\.|FINAL_SMOKE_OPENAI_API_KEY|SOLHEIM_API_KEY/)
		assert.equal(candidate.if, undefined)
	})
})

for (const state of [
	"approved",
	"unprotected",
	"moved tag",
	"stale review",
	"earlier approval",
	"comment after approval",
	"fork",
	"wrong version",
	"main",
]) {
	it(`checks tag authorization with controlled GitHub responses: ${state}`, () =>
		scenario(({ dir, env }) => {
			fs.mkdirSync(path.join(dir, "src"))
			fs.writeFileSync(
				path.join(dir, "src/package.json"),
				JSON.stringify({ version: state === "wrong version" ? "3.84.0" : "3.82.0" }),
			)
			const bin = path.join(dir, ".git/bin")
			fs.mkdirSync(bin)
			fs.writeFileSync(
				path.join(bin, "gh"),
				`#!/usr/bin/env node
const endpoint = process.argv[3];
const sha = process.env.CANDIDATE_SHA;
const state = process.env.CASE;
let response;
if (endpoint.includes("commits/v")) response = {sha: state === "moved tag" ? "b".repeat(40) : sha};
else if (endpoint.includes("/pulls?")) response = [[{number:1,draft:false,state:"open",head:{sha,ref:"release/v3.82.0",repo:{full_name:state === "fork" ? "other/fork" : "Zoo-Code-Org/Zoo-Code"}},base:{ref:"main",repo:{full_name:"Zoo-Code-Org/Zoo-Code"}}}]];
else if (endpoint === "graphql") {
	const pullRequest = {reviewDecision:state === "stale review" ? "REVIEW_REQUIRED" : "APPROVED"};
	// GitHub returns only the requested fields.
	const reviewed = {nodes:[{state:"APPROVED",commit:{oid:state === "earlier approval" ? "b".repeat(40) : sha}}]};
	const query = process.argv.find((arg) => arg.startsWith("query=")) ?? "";
	if (query.includes("latestOpinionatedReviews")) pullRequest.latestOpinionatedReviews = reviewed;
	if (query.includes("latestReviews")) pullRequest.latestReviews = state === "comment after approval" ? {nodes:[{state:"COMMENTED",commit:{oid:sha}}]} : reviewed;
	response = {data:{repository:{pullRequest}}};
}
else if (endpoint.includes("git/ref/heads/main")) response = {object:{sha:"c".repeat(40)}};
else if (endpoint.includes("index.json?ref=")) response = {encoding:"base64",content:Buffer.from('{"version":1}').toString("base64")};
else process.exit(1);
console.log(JSON.stringify(response));
`,
				{ mode: 0o755 },
			)
			const registry = path.join(dir, ".git/baselines")
			const authorized = runSummary(
				dir,
				{
					...env,
					PATH: `${bin}:${env.PATH}`,
					CASE: state,
					GITHUB_REPOSITORY: "Zoo-Code-Org/Zoo-Code",
					GITHUB_REF: state === "main" ? "refs/heads/main" : "refs/tags/v3.82.0",
					GITHUB_EVENT_NAME: state === "main" ? "workflow_dispatch" : "push",
					IS_PROTECTED_REF: state === "unprotected" ? "false" : "true",
					BASELINE_DIRECTORY: registry,
				},
				new URL("./agent-evals/authorize-evaluation.mts", import.meta.url),
			)
			const expected = ["approved", "comment after approval", "main"].includes(state)
			assert.equal(authorized.status, expected ? 0 : 1, authorized.stderr)
			assert.equal(fs.existsSync(path.join(registry, "index.json")), expected)
		}))
}

for (const state of [
	"approved",
	"wrong head",
	"stale review",
	"earlier approval",
	"comment after approval",
	"fork",
	"main merge",
	"draft first",
	"non-main base",
	"page two",
]) {
	it(`checks publish approval on the exact commit: ${state}`, () =>
		scenario(({ dir, env }) => {
			const bin = path.join(dir, ".git/bin")
			fs.mkdirSync(bin)
			fs.writeFileSync(
				path.join(bin, "gh"),
				`#!/usr/bin/env node
const sha = process.env.SHA;
const state = process.env.CASE;
const other = "b".repeat(40);
if (process.argv[3] === "graphql") {
	// Only PR 1 is approved, so selecting another PR fails the check.
	const selected = process.argv.includes("number=1");
	const query = process.argv.find((arg) => arg.startsWith("query=")) ?? "";
	const pullRequest = {headRefOid:state === "main merge" ? other : sha,reviewDecision:selected && state !== "stale review" ? "APPROVED" : "REVIEW_REQUIRED",isDraft:false,merged:state === "main merge",mergeCommit:{oid:sha}};
	if (query.includes("latestOpinionatedReviews")) pullRequest.latestOpinionatedReviews = {nodes:[{state:"APPROVED",commit:{oid:state === "earlier approval" ? other : sha}}]};
	if (query.includes("latestReviews")) pullRequest.latestReviews = {nodes:[{state:state === "comment after approval" ? "COMMENTED" : "APPROVED",commit:{oid:sha}}]};
	console.log(JSON.stringify({data:{repository:{pullRequest}}}));
} else {
	const pull = (number, change = {}) => ({number,draft:false,merge_commit_sha:sha,head:{sha:state === "wrong head" || state === "main merge" ? other : sha,ref:"release/v3.82.0",repo:{full_name:state === "fork" ? "other/fork" : "Zoo-Code-Org/Zoo-Code"}},base:{ref:state === "non-main base" ? "develop" : "main",repo:{full_name:"Zoo-Code-Org/Zoo-Code"}},...change});
	const pages = state === "draft first" ? [[pull(2, {draft:true}), pull(1)]] : state === "page two" ? [[pull(3, {head:{sha:other,ref:"feature",repo:{full_name:"Zoo-Code-Org/Zoo-Code"}}})], [pull(1)]] : [[pull(1)]];
	console.log(JSON.stringify(pages));
}
`,
				{ mode: 0o755 },
			)
			const step = publishWorkflow.jobs["check-pr-approval"].steps[0]
			const checked = spawnSync("bash", ["-c", step.run], {
				cwd: dir,
				encoding: "utf8",
				env: {
					...env,
					PATH: `${bin}:${env.PATH}`,
					SHA: env.CANDIDATE_SHA,
					REPO: "Zoo-Code-Org/Zoo-Code",
					CASE: state,
					GITHUB_REF_TYPE: state === "main merge" ? "branch" : "tag",
					GITHUB_REF_NAME: state === "main merge" ? "main" : "v3.82.0",
				},
			})
			const approved = ["approved", "comment after approval", "main merge", "draft first", "page two"]
			assert.equal(checked.status, approved.includes(state) ? 0 : 1, checked.stderr)
		}))
}

for (const moved of [false, true]) {
	it(`verifies the release tag immediately before publishing: moved=${moved}`, () =>
		scenario(({ dir, env }) => {
			const bin = path.join(dir, ".git/bin")
			fs.mkdirSync(bin)
			fs.writeFileSync(path.join(bin, "gh"), '#!/bin/sh\nprintf "%s\\n" "$TAG_TARGET_SHA"\n', { mode: 0o755 })
			const verify = publishWorkflow.jobs["publish-stable"].steps.find(
				(step) => step.name === "Verify release tag before publication",
			)
			const checked = spawnSync("bash", ["-c", verify.run], {
				cwd: dir,
				encoding: "utf8",
				env: {
					...env,
					PATH: `${bin}:${env.PATH}`,
					REPO: "Zoo-Code-Org/Zoo-Code",
					RELEASE_TAG: "v3.82.0",
					RELEASE_SHA: env.CANDIDATE_SHA,
					TAG_TARGET_SHA: moved ? "b".repeat(40) : env.CANDIDATE_SHA,
				},
			})
			assert.equal(checked.status, moved ? 1 : 0, checked.stderr)
		}))
}
