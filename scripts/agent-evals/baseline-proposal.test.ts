import assert from "node:assert/strict"
import { createRequire } from "node:module"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { evidence } from "./baseline-test-fixture.ts"
import { digestValue, sha256Hex } from "./coding-digest.ts"
import { prepareBaselinePromotion, writeBaselineProposal, type BaselineIndex } from "./release-baselines.ts"
import {
	applyBaselineProposal,
	parseBaselineProposal,
	validateHandoffSource,
	requireCompatibleMeasurement,
	type BaselineProposal,
} from "./baseline-proposal.ts"
import { baselineHandoffPayload, postBaselineHandoff } from "./baseline-handoff.ts"

const proposal = (): BaselineProposal => ({
	version: 1,
	repository: "Zoo-Code-Org/Zoo-Code",
	baseCommit: "b".repeat(40),
	runId: "456",
	runAttempt: "1",
	kind: "both",
	beforeIndex: { version: 1 },
	baseline: prepareBaselinePromotion(evidence(), {
		approved: true,
		provenance: true,
		releaseCommit: "a".repeat(40),
		releaseTag: "v3.82.0",
		releaseUrl: "https://github.com/Zoo-Code-Org/Zoo-Code/releases/tag/v3.82.0",
		actor: "maintainer",
		promotionRunId: "456",
	}),
})
const source = () => ({
	event: "workflow_dispatch",
	head_branch: "main",
	head_sha: "b".repeat(40),
	path: ".github/workflows/agent-evals-promote.yml",
	conclusion: "success",
	repository: { full_name: "Zoo-Code-Org/Zoo-Code" },
})

describe("verified baseline handoff", () => {
	// EvalBaselines.ProposalBound: the exact approved artifact bytes bind the PR data.
	it("accepts the approved bytes and rejects a different digest", () => {
		const value = proposal()
		const content = JSON.stringify(value)
		assert.equal(parseBaselineProposal(content, sha256Hex(content)).baseline.id, value.baseline.id)
		assert.throws(() => parseBaselineProposal(content + " ", sha256Hex(content)), /digest/)
	})
	for (const field of ["repository", "runId", "kind", "record"] as const)
		it(`rejects changed ${field}`, () => {
			const value = proposal()
			if (field === "repository") value.repository = "other/repo"
			if (field === "runId") value.runId = "999"
			if (field === "kind") Object.assign(value, { kind: "unapproved" })
			if (field === "record") value.baseline.record.evidence.result.pins.commit = "c".repeat(40)
			const content = JSON.stringify(value)
			assert.throws(() => parseBaselineProposal(content, sha256Hex(content)))
		})
	for (const field of ["event", "head_branch", "head_sha", "path", "conclusion", "repository"])
		it(`checks promotion source ${field}`, () => {
			assert.equal(validateHandoffSource(source(), proposal().repository), proposal().baseCommit)
			assert.throws(() => validateHandoffSource({ ...source(), [field]: "other" }, proposal().repository))
		})
	for (const stale of [false, true])
		it(`applies only unchanged baseline pointers: stale=${stale}`, async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-apply-"))
			try {
				const before = JSON.stringify({ version: 1, ...(stale ? { product: "c".repeat(64) } : {}) })
				await fs.writeFile(path.join(root, "index.json"), before)
				const value = proposal()
				if (stale) {
					await assert.rejects(applyBaselineProposal(root, value), /index changed/)
					assert.deepEqual((await fs.readdir(root)).sort(), ["index.json"])
					assert.equal(await fs.readFile(path.join(root, "index.json"), "utf8"), before)
				} else {
					await applyBaselineProposal(root, value)
					assert.deepEqual(
						(await fs.readdir(root)).sort(),
						[`${value.baseline.id}.json`, "index.json"].sort(),
					)
					assert.equal(
						digestValue(
							JSON.parse(await fs.readFile(path.join(root, `${value.baseline.id}.json`), "utf8")),
						),
						value.baseline.id,
					)
					assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, "index.json"), "utf8")), {
						version: 1,
						product: value.baseline.id,
						measurement: value.baseline.id,
					})
					await assert.rejects(applyBaselineProposal(root, value), /index changed/)
				}
			} finally {
				await fs.rm(root, { recursive: true, force: true })
			}
		})
})

// EvalBaselines.ProductMeasured: a product pointer needs a compatible measurement baseline.
describe("baseline kind pointers", () => {
	const seedMeasurement = async (root: string, modelIdentifier: string): Promise<BaselineIndex> => {
		const measured = evidence()
		measured.runId = "122"
		measured.result.pins.modelIdentifier = modelIdentifier
		const baseline = prepareBaselinePromotion(measured, {
			approved: true,
			provenance: true,
			releaseCommit: "a".repeat(40),
			releaseTag: "v3.82.0",
			releaseUrl: "https://github.com/Zoo-Code-Org/Zoo-Code/releases/tag/v3.82.0",
			actor: "maintainer",
			promotionRunId: "455",
		})
		await writeBaselineProposal(root, baseline, { version: 1 }, ["measurement"])
		return { version: 1, measurement: baseline.id }
	}
	for (const [state, expected] of [
		["no measurement", /Establish a measurement baseline first/],
		["incompatible measurement", /needs explicit approval/],
		["compatible measurement", undefined],
	] as const)
		it(`applies a product pointer with ${state}`, async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-kind-"))
			try {
				const index =
					state === "no measurement"
						? { version: 1 as const }
						: await seedMeasurement(root, state === "compatible measurement" ? "model" : "older-model")
				if (state === "no measurement") await fs.writeFile(path.join(root, "index.json"), JSON.stringify(index))
				const before = await fs.readFile(path.join(root, "index.json"), "utf8")
				const value = { ...proposal(), kind: "product" as const, beforeIndex: index }
				if (expected) {
					await assert.rejects(applyBaselineProposal(root, value), expected)
					assert.equal(await fs.readFile(path.join(root, "index.json"), "utf8"), before)
					assert.ok(!(await fs.readdir(root)).includes(`${value.baseline.id}.json`))
				} else {
					await applyBaselineProposal(root, value)
					assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, "index.json"), "utf8")), {
						...index,
						product: value.baseline.id,
					})
				}
			} finally {
				await fs.rm(root, { recursive: true, force: true })
			}
		})
	// EvalBaselines.ProductMeasured: both entry points use the full comparison input domain.
	for (const change of ["none", "repetitions", "priceTableId", "priceTableDate"] as const)
		for (const entry of ["prepare", "apply"] as const)
			it(`checks ${change} compatibility before ${entry}`, async () => {
				const root = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-compatible-"))
				try {
					const measured = evidence()
					for (const { metrics } of measured.result.runs)
						metrics.cost.estimated = {
							available: true,
							usd: 0.01,
							priceTableId: "p1",
							priceTableDate: "2026-12-02",
							cachePricing: "separate",
						}
					const candidate = structuredClone(measured)
					if (change === "repetitions") {
						candidate.repetitions = 2
						candidate.result.runs = candidate.result.runs.filter(({ repIndex }) => repIndex < 2)
					}
					for (const { metrics } of candidate.result.runs) {
						if (!metrics.cost.estimated.available) throw new Error("Expected priced metrics")
						if (change === "priceTableId") metrics.cost.estimated.priceTableId = "p2"
						if (change === "priceTableDate") metrics.cost.estimated.priceTableDate = "2026-12-03"
					}
					const approved = proposal().baseline.record.approved
					const baseline = prepareBaselinePromotion(measured, {
						...approved,
						actor: approved.requestedBy,
						approved: true,
						provenance: true,
						releaseCommit: measured.result.pins.commit,
					})
					await writeBaselineProposal(root, baseline, { version: 1 }, ["measurement"])
					candidate.runId = "124"
					const value = proposal()
					value.kind = "product"
					value.beforeIndex = { version: 1, measurement: baseline.id }
					value.baseline = prepareBaselinePromotion(candidate, {
						...approved,
						actor: approved.requestedBy,
						approved: true,
						provenance: true,
						releaseCommit: candidate.result.pins.commit,
					})
					const before = await fs.readFile(path.join(root, "index.json"), "utf8")
					const run = () =>
						entry === "prepare"
							? requireCompatibleMeasurement(root, value.beforeIndex, candidate)
							: applyBaselineProposal(root, value)
					if (change === "none") {
						await run()
						if (entry === "apply")
							assert.equal(
								JSON.parse(await fs.readFile(path.join(root, "index.json"), "utf8")).product,
								value.baseline.id,
							)
					} else {
						await assert.rejects(run(), /needs explicit approval/)
						assert.equal(await fs.readFile(path.join(root, "index.json"), "utf8"), before)
						assert.ok(!(await fs.readdir(root)).includes(`${value.baseline.id}.json`))
					}
				} finally {
					await fs.rm(root, { recursive: true, force: true })
				}
			})

	it("moves only the measurement pointer for a measurement proposal", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-kind-"))
		try {
			const index = { ...(await seedMeasurement(root, "older-model")), product: "c".repeat(64) }
			await fs.writeFile(path.join(root, "index.json"), JSON.stringify(index))
			const value = { ...proposal(), kind: "measurement" as const, beforeIndex: index }
			await applyBaselineProposal(root, value)
			assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, "index.json"), "utf8")), {
				...index,
				measurement: value.baseline.id,
			})
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})
})

describe("Discord baseline notification", () => {
	const metadata = () => ({
		repository: "Zoo-Code-Org/Zoo-Code",
		runId: "456",
		runAttempt: "1",
		digest: "d".repeat(64),
		recordId: "e".repeat(64),
	})
	it("sends only fixed instructions and verified metadata with one allowed bot mention", () => {
		const payload = baselineHandoffPayload(metadata())
		assert.match(payload.content, /promote-evaluation-baseline.md/)
		assert.match(payload.content, /agent-evals-baseline-456-1/)
		assert.match(payload.content, /Do not merge/)
		assert.deepEqual(payload.allowed_mentions, { parse: [], users: ["1527781613927399614"] })
		assert.ok(payload.content.length < 2000)
	})
	for (const [field, value] of [
		["repository", "invalid/repo/extra"],
		["runId", "456\n@everyone"],
		["runAttempt", "0"],
		["runAttempt", "invalid"],
		["digest", "d".repeat(63)],
		["digest", "g".repeat(64)],
		["recordId", "e".repeat(63)],
		["recordId", "g".repeat(64)],
	] as const)
		it(`rejects invalid handoff ${field}: ${value}`, async () => {
			const input = { ...metadata(), [field]: value }
			assert.throws(() => baselineHandoffPayload(input), /Invalid baseline handoff metadata/)
			let calls = 0
			await assert.rejects(
				postBaselineHandoff("https://discord.com/api/webhooks/123/fake-token", input, async () => {
					calls++
					return { ok: true }
				}),
				/Baseline handoff failed/,
			)
			assert.equal(calls, 0)
		})
	// postBaselineHandoff catches sender errors, so assertions run after the call returns.
	for (const accepted of [false, true])
		it(`checks webhook acknowledgement: accepted=${accepted}`, async () => {
			const calls: { url: URL; init: { method: string; redirect: string; body: string } }[] = []
			const post = () =>
				postBaselineHandoff(
					"https://discord.com/api/webhooks/123/fake-token",
					metadata(),
					async (url, init) => {
						calls.push({ url, init })
						return { ok: accepted }
					},
				)
			if (accepted) await post()
			else await assert.rejects(post(), /Baseline handoff failed/)
			assert.equal(calls.length, 1)
			const { url, init } = calls[0]!
			assert.equal(url.hostname, "discord.com")
			assert.equal(url.searchParams.get("wait"), "true")
			assert.equal(init.redirect, "error")
			assert.equal(init.method, "POST")
			assert.deepEqual(JSON.parse(init.body), baselineHandoffPayload(metadata()))
		})
	it("keeps the webhook token out of transport failure diagnostics", async () => {
		await assert.rejects(
			postBaselineHandoff("https://discord.com/api/webhooks/123/private-token", metadata(), async () => {
				throw new Error("private-token")
			}),
			(error: Error) => !error.message.includes("private-token"),
		)
	})
	for (const [name, webhook] of [
		["host", "https://example.com/api/webhooks/123/private-token"],
		["scheme", "http://discord.com/api/webhooks/123/private-token"],
		["path", "https://discord.com/other/123/private-token"],
		["username", "https://user@discord.com/api/webhooks/123/private-token"],
		["password", "https://:password@discord.com/api/webhooks/123/private-token"],
	] as const)
		it(`refuses invalid webhook ${name} without sending`, async () => {
			let calls = 0
			await assert.rejects(
				postBaselineHandoff(webhook, metadata(), async () => {
					calls++
					return { ok: true }
				}),
				/Baseline handoff failed/,
			)
			assert.equal(calls, 0)
		})
})

describe("Zoomote proposal consumer", () => {
	for (const state of [
		"verified",
		"untrusted source",
		"foreign artifact",
		"wrong attempt",
		"wrong commit",
		"invalid run ID",
	])
		it(`verifies the actual GitHub artifact: ${state}`, async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "baseline-consumer-"))
			try {
				const { spawnSync } = await import("node:child_process")
				const { fileURLToPath } = await import("node:url")
				const bin = path.join(root, "bin")
				await fs.mkdir(bin)
				const value = proposal()
				if (state === "wrong attempt") value.runAttempt = "2"
				if (state === "wrong commit") value.baseCommit = "c".repeat(40)
				const content = JSON.stringify(value)
				const actual = path.join(root, "approved.json")
				await fs.writeFile(actual, state === "foreign artifact" ? content + " " : content)
				const registry = path.join(root, "scripts/agent-evals/baselines")
				await fs.mkdir(registry, { recursive: true })
				await fs.writeFile(path.join(registry, "index.json"), '{"version":1}')
				await fs.writeFile(
					path.join(bin, "gh"),
					`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "repo") console.log("Zoo-Code-Org/Zoo-Code");
else if (args[0] === "api") console.log(JSON.stringify({event:"workflow_dispatch",head_branch:"main",head_sha:"b".repeat(40),path:".github/workflows/agent-evals-promote.yml",conclusion:process.env.CASE === "untrusted source" ? "failure" : "success",repository:{full_name:"Zoo-Code-Org/Zoo-Code"}}));
else if (args[0] === "run") {fs.appendFileSync(process.env.DOWNLOAD_LOG,"download\\n"); fs.copyFileSync(process.env.APPROVED_FILE,path.join(args[args.indexOf("--dir")+1],"proposal.json"));}
else process.exit(1);
`,
					{ mode: 0o755 },
				)
				const result = spawnSync(
					process.execPath,
					[
						"--import",
						createRequire(import.meta.url).resolve("tsx"),
						fileURLToPath(new URL("./apply-baseline-proposal.mts", import.meta.url)),
						"--run-id",
						state === "invalid run ID" ? "invalid" : "456",
						"--attempt",
						"1",
						"--sha256",
						sha256Hex(content),
					],
					{
						cwd: root,
						encoding: "utf8",
						env: {
							...process.env,
							PATH: `${bin}:${process.env.PATH}`,
							CASE: state,
							APPROVED_FILE: actual,
							DOWNLOAD_LOG: path.join(root, "downloads.log"),
						},
					},
				)
				assert.equal(result.status, state === "verified" ? 0 : 1, result.stderr)
				if (state === "untrusted source") assert.match(result.stderr, /Baseline handoff source rejected/)
				if (state === "foreign artifact") assert.match(result.stderr, /Baseline proposal digest differs/)
				if (state === "wrong attempt" || state === "wrong commit")
					assert.match(result.stderr, /Baseline proposal provenance differs/)
				if (state === "invalid run ID") assert.match(result.stderr, /Use --run-id/)
				const downloads = await fs.readFile(path.join(root, "downloads.log"), "utf8").catch(() => "")
				assert.equal(downloads, state === "untrusted source" || state === "invalid run ID" ? "" : "download\n")
				assert.equal((await fs.readdir(registry)).length, state === "verified" ? 2 : 1)
			} finally {
				await fs.rm(root, { recursive: true, force: true })
			}
		})
})
