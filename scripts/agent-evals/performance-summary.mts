import fs from "node:fs/promises"
import { createHash } from "node:crypto"
import path from "node:path"
import { safeWriteJson } from "../../src/utils/safeWriteJson.ts"
import { performancePlanSchema } from "@roo-code/types"
import { compareReplaySamples, renderReplayReport } from "./performance-replay.ts"

const root = process.env.HEAP_BENCHMARK_DIR
if (!root) throw new Error("Set HEAP_BENCHMARK_DIR")
const rows: unknown[] = []
async function visit(directory: string): Promise<void> {
	for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
		const file = path.join(directory, entry.name)
		if (entry.isDirectory()) await visit(file)
		else if (entry.name === "measurement.json") {
			const row = JSON.parse(await fs.readFile(file, "utf8")) as unknown
			rows.push(row)
		}
	}
}
await visit(path.join(root, "performance-runs"))
if (!rows.length) throw new Error("No performance samples")
const buildBytes = await fs.readFile(path.join(root, "builds.json"), "utf8")
const provenance: unknown = JSON.parse(buildBytes)
const buildIdentity = createHash("sha256").update(buildBytes).digest("hex")
const plan = performancePlanSchema.parse(
	JSON.parse(await fs.readFile(path.join(root, "performance-plan.json"), "utf8")),
)
const completion = (await fs.readFile(path.join(root, "performance-run.complete"), "utf8")).trim()
if (completion !== plan.generation) throw new Error("Incomplete performance generation")
if (plan.purpose === "overhead") {
	if (
		typeof provenance !== "object" ||
		provenance === null ||
		!("base" in provenance) ||
		!("candidate" in provenance) ||
		provenance.base !== provenance.candidate
	)
		throw new Error("Overhead calibration requires identical revisions")
}
const report = compareReplaySamples(rows, plan)
if (report.rows.some((row) => row.buildIdentity !== buildIdentity)) throw new Error("Replay build identity changed")
const markdown = renderReplayReport(report)
await safeWriteJson(path.join(root, "performance-summary.json"), { ...report, provenance })
await fs.writeFile(path.join(root, "performance-summary.md"), markdown)
console.log(markdown)
