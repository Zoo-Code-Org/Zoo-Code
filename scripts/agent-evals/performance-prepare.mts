import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { safeWriteJson } from "../../src/utils/safeWriteJson.ts"
import { prepareIsolatedWorktree, runBoundedPreparation } from "./coding-compare.ts"
import { assertCommitsApproved, loadTrustPolicy, resolveCommit } from "./coding-trust.ts"
import { createSideProcessGuard } from "./side-process-guard.ts"
import { acquireSideOutputLock } from "./output-lock.ts"

const root = fileURLToPath(new URL("../../", import.meta.url))
const out = process.env.HEAP_BENCHMARK_DIR
const trust = process.env.TRUST_FILE
const profiling = process.env.VITE_EVAL_PROFILE === "1"
if (!out || !trust) throw new Error("Set HEAP_BENCHMARK_DIR and TRUST_FILE")
const baseline = await resolveCommit(process.env.PERF_BASE_REF ?? "HEAD", root)
const candidate = await resolveCommit(process.env.PERF_CANDIDATE_REF ?? "HEAD", root)
assertCommitsApproved(await loadTrustPolicy(trust), [baseline, candidate])
const lock = await acquireSideOutputLock(out)
const guard = createSideProcessGuard(5_000)
let interrupted = false
let killed: Promise<unknown> | undefined
const interrupt = () => {
	interrupted = true
	killed ??= guard.interrupt()
}
process.once("SIGINT", interrupt)
process.once("SIGTERM", interrupt)
try {
	// Refuse reuse. A partial or stale build must never inherit provenance.
	const builds = path.join(lock.out, "builds")
	await fs.mkdir(builds)
	for (const [variant, commit] of [
		["base", baseline],
		["candidate", candidate],
	] as const) {
		const worktree = path.join(builds, variant)
		await prepareIsolatedWorktree(guard, () => interrupted, root, commit, worktree, 120_000)
		await runBoundedPreparation(
			guard,
			() => interrupted,
			"pnpm",
			["install", "--frozen-lockfile"],
			worktree,
			1_200_000,
		)
		await runBoundedPreparation(
			guard,
			() => interrupted,
			"env",
			[`VITE_EVAL_PROFILE=${profiling ? "1" : "0"}`, "pnpm", "bundle"],
			worktree,
			1_200_000,
		)
	}
	if (interrupted) throw new Error("Performance preparation interrupted")
	await safeWriteJson(path.join(lock.out, "builds.json"), {
		version: 1,
		base: baseline,
		candidate,
		buildMode: profiling ? "profiling" : "production",
		instrumentation: "performance-replay-v1",
		preparedAt: new Date().toISOString(),
	})
} catch (error) {
	await killed
	await fs.rm(path.join(lock.out, "builds.json"), { force: true })
	throw error
} finally {
	process.removeListener("SIGINT", interrupt)
	process.removeListener("SIGTERM", interrupt)
	lock()
}
