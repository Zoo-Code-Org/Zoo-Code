import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
import { safeWriteJson } from "../../src/utils/safeWriteJson.ts"
import { runBoundedPreparation } from "./coding-compare.ts"
import { createSideProcessGuard } from "./side-process-guard.ts"
import { acquireSideOutputLock } from "./output-lock.ts"

const out = process.env.HEAP_BENCHMARK_DIR
const purpose = process.env.PERF_MEASURE_OVERHEAD === "1" ? "overhead" : "regression"
const repetitions = Number(process.env.HEAP_REPEATS ?? 5)
if (!out || !Number.isSafeInteger(repetitions) || repetitions < 2 || repetitions > 100)
	throw new Error("Set HEAP_BENCHMARK_DIR and HEAP_REPEATS from 2 to 100")
const buildIdentity = JSON.parse(await fs.readFile(path.join(out, "builds.json"), "utf8")) as {
	base?: unknown
	candidate?: unknown
}
if (
	purpose === "overhead" &&
	(typeof buildIdentity.base !== "string" || buildIdentity.base !== buildIdentity.candidate)
)
	throw new Error("Overhead calibration requires the same revision on both sides")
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
	await fs.mkdir(path.join(out, "performance-runs"))
	const generation = randomUUID()
	await safeWriteJson(path.join(out, "performance-plan.json"), {
		version: 1,
		generation,
		repetitions,
		purpose,
		workloads: ["repeated", "unique"],
	})
	for (let index = 0; index < repetitions; index++) {
		for (const variant of index % 2 ? ["candidate", "base"] : ["base", "candidate"]) {
			const environment = [
				`HEAP_BENCHMARK_DIR=${path.resolve(out)}`,
				"HEAP_REPEATS=1",
				`ZOO_PERFORMANCE_SAMPLING=${purpose === "overhead" && variant === "base" ? "0" : "1"}`,
				`HEAP_REPEAT_OFFSET=${index}`,
				`HEAP_PERFORMANCE_GENERATION=${generation}`,
				`HEAP_RUN_GROUP=${index}-${variant}`,
				...(process.env.DISPLAY ? [`DISPLAY=${process.env.DISPLAY}`] : []),
				...(process.env.XAUTHORITY ? [`XAUTHORITY=${process.env.XAUTHORITY}`] : []),
				...(process.env.HEAP_VSCODE_EXECUTABLE
					? [`HEAP_VSCODE_EXECUTABLE=${process.env.HEAP_VSCODE_EXECUTABLE}`]
					: []),
			]
			await runBoundedPreparation(
				guard,
				() => interrupted,
				"env",
				[...environment, "pnpm", "--dir", "apps/vscode-e2e", "test:performance", `--project=${variant}`],
				fileURLToPath(new URL("../../", import.meta.url)),
				900_000,
			)
		}
	}
	if (interrupted) throw new Error("Performance run interrupted")
	await fs.writeFile(path.join(out, "performance-run.complete"), `${generation}\n`)
} finally {
	await killed
	process.removeListener("SIGINT", interrupt)
	process.removeListener("SIGTERM", interrupt)
	lock()
}
