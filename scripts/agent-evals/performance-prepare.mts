import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { safeWriteJson } from "../../src/utils/safeWriteJson.ts"
import { prepareIsolatedWorktree, runBoundedPreparation } from "./coding-compare.ts"
import { assertCommitsApproved, loadTrustPolicy, resolveCommit } from "./coding-trust.ts"
import { createPerformanceDriver } from "./performance-driver.ts"

const root = fileURLToPath(new URL("../../", import.meta.url))
const out = process.env.HEAP_BENCHMARK_DIR
const trust = process.env.TRUST_FILE
const profiling = process.env.VITE_EVAL_PROFILE === "1"
if (!out || !trust) throw new Error("Set HEAP_BENCHMARK_DIR and TRUST_FILE")
const baseline = await resolveCommit(process.env.PERF_BASE_REF ?? "HEAD", root)
const candidate = await resolveCommit(process.env.PERF_CANDIDATE_REF ?? "HEAD", root)
assertCommitsApproved(await loadTrustPolicy(trust), [baseline, candidate])
const driver = await createPerformanceDriver(out)
const { guard } = driver
let ownsBuilds = false

try {
	// Refuse reuse. A partial or stale build must never inherit provenance.
	const builds = path.join(driver.out, "builds")
	await fs.mkdir(builds)
	ownsBuilds = true
	for (const [variant, commit] of [
		["base", baseline],
		["candidate", candidate],
	] as const) {
		const worktree = path.join(builds, variant)
		await prepareIsolatedWorktree(guard, driver.isInterrupted, root, commit, worktree, 120_000)
		await runBoundedPreparation(
			guard,
			driver.isInterrupted,
			"pnpm",
			["install", "--frozen-lockfile"],
			worktree,
			1_200_000,
		)
		await runBoundedPreparation(
			guard,
			driver.isInterrupted,
			"env",
			[`VITE_EVAL_PROFILE=${profiling ? "1" : "0"}`, "pnpm", "bundle"],
			worktree,
			1_200_000,
		)
	}
	if (driver.isInterrupted()) throw new Error("Performance preparation interrupted")
	await safeWriteJson(path.join(driver.out, "builds.json"), {
		version: 1,
		base: baseline,
		candidate,
		buildMode: profiling ? "profiling" : "production",
		instrumentation: "performance-replay-v1",
		preparedAt: new Date().toISOString(),
	})
} catch (error) {
	if (ownsBuilds) await fs.rm(path.join(driver.out, "builds.json"), { force: true })
	throw error
} finally {
	await driver.close()
}
