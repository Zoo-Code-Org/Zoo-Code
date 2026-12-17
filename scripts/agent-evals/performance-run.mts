import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
import { safeWriteJson } from "../../src/utils/safeWriteJson.ts"
import { runBoundedPreparation } from "./coding-compare.ts"
import { assertOverheadRevisions } from "./performance-validation.ts"
import { createPerformanceDriver } from "./performance-driver.ts"
import { performanceRunOptions, performanceRunEnvironment } from "./performance-run-plan.ts"

const { out, purpose, repetitions } = performanceRunOptions(process.env)
const driver = await createPerformanceDriver(out)
const { guard } = driver

try {
	const out = driver.out
	const buildIdentity = JSON.parse(await fs.readFile(path.join(out, "builds.json"), "utf8")) as {
		base?: unknown
		candidate?: unknown
	}
	assertOverheadRevisions(purpose, buildIdentity)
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
		for (const { variant, environment } of performanceRunEnvironment(
			out,
			purpose,
			index,
			generation,
			process.env,
		)) {
			await runBoundedPreparation(
				guard,
				driver.isInterrupted,
				"env",
				[...environment, "pnpm", "--dir", "apps/vscode-e2e", "test:performance", `--project=${variant}`],
				fileURLToPath(new URL("../../", import.meta.url)),
				900_000,
			)
		}
	}
	if (driver.isInterrupted()) throw new Error("Performance run interrupted")
	await fs.writeFile(path.join(out, "performance-run.complete"), `${generation}\n`)
} finally {
	await driver.close()
}
