// Traceability manifest check (LIFE-GAP-016, LIFE-GAP-034, issue #1696).
// Reads docs/architecture/traceability-manifest.json, the gap register in
// docs/architecture/task-lifecycle-gap-report.md, and every cited file.
// Prints the report. Exit 1 when any validation error exists. Exit 0 when clean.
// Run: node scripts/check-traceability-manifest.mjs
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { validateManifest } from "./check-traceability-manifest-lib.mjs"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const manifestPath = join(repoRoot, "docs/architecture/traceability-manifest.json")
const registerPath = join(repoRoot, "docs/architecture/task-lifecycle-gap-report.md")

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
const registerText = readFileSync(registerPath, "utf8")
const gapIds = [...new Set([...registerText.matchAll(/\| (LIFE-GAP-\d{3}) \|/g)].map((m) => m[1]))].sort()

const report = validateManifest({ manifest, rootDir: repoRoot, gapIds })

if (report.errors.length > 0) {
	console.error(`Traceability manifest check failed with ${report.errors.length} error(s):`)
	for (const error of report.errors) {
		console.error(`  - ${error}`)
	}
	process.exit(1)
}

console.log(
	`Traceability manifest check passed: ${report.entries}/${gapIds.length} register rows covered, ${report.checkers} checkers, every cited file and symbol found, bounds in sync.`,
)
