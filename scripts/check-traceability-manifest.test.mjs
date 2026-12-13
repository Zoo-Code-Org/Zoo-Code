// Traceability manifest validator tests (issue #1696, LIFE-GAP-016 / LIFE-GAP-034).
// RED-first: this suite fails on the pre-fix tree because the manifest does not exist.
// The repository runs scripts/*.test.mjs with node --test, so this file follows that form.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

import { validateManifest } from "./check-traceability-manifest-lib.mjs"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const manifestPath = join(repoRoot, "docs/architecture/traceability-manifest.json")

function readManifest() {
	return JSON.parse(readFileSync(manifestPath, "utf8"))
}

// The real register: every LIFE-GAP row in the gap report.
function realGapRegister() {
	const report = readFileSync(join(repoRoot, "docs/architecture/task-lifecycle-gap-report.md"), "utf8")
	const ids = [...report.matchAll(/\| (LIFE-GAP-\d{3}) \|/g)].map((m) => m[1])
	return [...new Set(ids)]
}

// A minimal clean fixture: two register rows, two entries, one checker each.
function cleanFixture() {
	return {
		version: 1,
		checkers: [
			{
				id: "lifecycle",
				command: "lifecycle:model-check",
				script: "scripts/check-task-lifecycle.ts",
				bounds: { maxDepth: 12, maxStates: 10000 },
				workflowStep: true,
			},
			{
				id: "fanout",
				command: "fanout-protocol:model-check",
				script: "scripts/check-task-fanout-protocol.ts",
				bounds: { maxDepth: 10, maxStates: 500 },
				workflowStep: false,
			},
		],
		entries: [
			{
				gap: "LIFE-GAP-001",
				owner: "P1",
				checker: "lifecycle",
				symbols: [
					{ file: "scripts/check-task-lifecycle.ts", symbol: "MAX_DEPTH" },
					{ file: "src/core/task-persistence/taskLifecycle.ts", symbol: "delegateTaskToChild" },
				],
				bounds: { maxDepth: 12, maxStates: 10000 },
			},
			{
				gap: "LIFE-GAP-034",
				owner: "P8",
				checker: "fanout",
				symbols: [{ file: "scripts/check-task-fanout-protocol.ts", symbol: "MAX_DEPTH" }],
				bounds: { maxDepth: 10, maxStates: 500 },
			},
		],
	}
}

const gapRegister = () => ["LIFE-GAP-001", "LIFE-GAP-034"]

function withTempManifest(mutate) {
	const dir = mkdtempSync(join(tmpdir(), "zoo-traceability-"))
	const path = join(dir, "traceability-manifest.json")
	const manifest = cleanFixture()
	mutate(manifest)
	// Seed the symbols the fixture cites so path/symbol checks pass by default.
	mkdirSync(join(dir, "scripts"), { recursive: true })
	writeFileSync(join(dir, "scripts/check-task-lifecycle.ts"), "const MAX_DEPTH = 12\nconst MAX_STATES = 10000\n")
	writeFileSync(join(dir, "scripts/check-task-fanout-protocol.ts"), "const MAX_DEPTH = 10\nconst MAX_STATES = 500\n")
	mkdirSync(join(dir, "src/core/task-persistence"), { recursive: true })
	writeFileSync(
		join(dir, "src/core/task-persistence/taskLifecycle.ts"),
		"export function delegateTaskToChild() {}\n",
	)
	writeFileSync(path, JSON.stringify(manifest))
	return { dir, path }
}

describe("traceability manifest on disk", () => {
	it("exists and parses as JSON", () => {
		assert.equal(existsSync(manifestPath), true)
		assert.doesNotThrow(() => JSON.parse(readFileSync(manifestPath, "utf8")))
	})

	it("validates clean against the real register and tree", () => {
		const manifest = readManifest()
		const report = validateManifest({ manifest, rootDir: repoRoot, gapIds: realGapRegister() })
		assert.deepEqual(report.errors, [])
		assert.equal(report.entries, manifest.entries.length)
	})

	it("covers every register row with an entry", () => {
		const manifest = readManifest()
		const covered = new Set(manifest.entries.map((e) => e.gap))
		for (const gap of realGapRegister()) {
			assert.equal(covered.has(gap), true, `no entry for ${gap}`)
		}
	})
})

describe("traceability manifest validator (fixture)", () => {
	it("accepts a clean fixture", () => {
		const { dir, path } = withTempManifest(() => {})
		try {
			const manifest = JSON.parse(readFileSync(path, "utf8"))
			const report = validateManifest({ manifest, rootDir: dir, gapIds: gapRegister() })
			assert.deepEqual(report.errors, [])
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("rejects a manifest that omits a register row", () => {
		const { dir, path } = withTempManifest((m) => {
			m.entries = m.entries.filter((e) => e.gap !== "LIFE-GAP-034")
		})
		try {
			const manifest = JSON.parse(readFileSync(path, "utf8"))
			const report = validateManifest({ manifest, rootDir: dir, gapIds: gapRegister() })
			assert.match(report.errors.join("\n"), /LIFE-GAP-034/)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("rejects a ghost entry for a gap outside the register", () => {
		const { dir, path } = withTempManifest((m) => {
			m.entries.push({ ...m.entries[0], gap: "LIFE-GAP-999" })
		})
		try {
			const manifest = JSON.parse(readFileSync(path, "utf8"))
			const report = validateManifest({ manifest, rootDir: dir, gapIds: gapRegister() })
			assert.match(report.errors.join("\n"), /LIFE-GAP-999/)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("rejects a duplicate owner for one gap", () => {
		const { dir, path } = withTempManifest((m) => {
			m.entries.push({ ...m.entries[0] })
		})
		try {
			const manifest = JSON.parse(readFileSync(path, "utf8"))
			const report = validateManifest({ manifest, rootDir: dir, gapIds: gapRegister() })
			assert.match(report.errors.join("\n"), /duplicate/)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("rejects a missing file path", () => {
		const { dir, path } = withTempManifest((m) => {
			m.entries[0].symbols[0].file = "scripts/does-not-exist.ts"
		})
		try {
			const manifest = JSON.parse(readFileSync(path, "utf8"))
			const report = validateManifest({ manifest, rootDir: dir, gapIds: gapRegister() })
			assert.match(report.errors.join("\n"), /does-not-exist\.ts/)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("rejects a missing symbol in an existing file", () => {
		const { dir, path } = withTempManifest((m) => {
			m.entries[0].symbols[0].symbol = "NO_SUCH_SYMBOL_XYZ"
		})
		try {
			const manifest = JSON.parse(readFileSync(path, "utf8"))
			const report = validateManifest({ manifest, rootDir: dir, gapIds: gapRegister() })
			assert.match(report.errors.join("\n"), /NO_SUCH_SYMBOL_XYZ/)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("rejects a stale documented bound", () => {
		const { dir, path } = withTempManifest((m) => {
			m.entries[0].bounds.maxDepth = 13
		})
		try {
			const manifest = JSON.parse(readFileSync(path, "utf8"))
			const report = validateManifest({ manifest, rootDir: dir, gapIds: gapRegister() })
			assert.match(report.errors.join("\n"), /maxDepth/)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("rejects a turn entry with no checker (depth gate)", () => {
		const { dir, path } = withTempManifest((m) => {
			m.entries[0].owner = "turn"
			m.entries[0].checker = "none"
		})
		try {
			const manifest = JSON.parse(readFileSync(path, "utf8"))
			const report = validateManifest({ manifest, rootDir: dir, gapIds: gapRegister() })
			assert.match(report.errors.join("\n").toLowerCase(), /turn/)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
