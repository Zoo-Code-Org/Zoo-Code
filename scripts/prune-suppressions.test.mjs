import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

import { ledgerRelativePath, mergeScoped, runPrune, serializeCanonical } from "./prune-suppressions.mjs"

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const eslintBin = path.join(repositoryRoot, "node_modules", "eslint", "bin", "eslint.js")

function writeLedger(root, suppressions) {
	const ledgerPath = path.join(root, ledgerRelativePath)
	fs.mkdirSync(path.dirname(ledgerPath), { recursive: true })
	fs.writeFileSync(ledgerPath, serializeCanonical(suppressions))
	return ledgerPath
}

function captureOutput() {
	const chunks = []
	return {
		chunks,
		write(chunk) {
			chunks.push(chunk)
		},
		text() {
			return chunks.join("")
		},
	}
}

describe("suppression ledger canonical form", () => {
	it("reproduces the checked-in ledger bytes", () => {
		const ledgerPath = path.join(repositoryRoot, ledgerRelativePath)
		const bytes = fs.readFileSync(ledgerPath)
		const canonical = Buffer.from(serializeCanonical(JSON.parse(bytes.toString("utf8"))), "utf8")
		assert.ok(canonical.equals(bytes), "canonical serialization must match the checked-in ledger")
	})

	it("sorts keys and ends with one newline", () => {
		const text = serializeCanonical({ "b.spec.ts": { z: { count: 1 } }, "a.spec.ts": { m: { count: 2 } } })
		assert.equal(
			text,
			'{\n\t"a.spec.ts": {\n\t\t"m": {\n\t\t\t"count": 2\n\t\t}\n\t},\n\t"b.spec.ts": {\n\t\t"z": {\n\t\t\t"count": 1\n\t\t}\n\t}\n}\n',
		)
	})
})

describe("scoped ledger merge", () => {
	const kept = { "kept.spec.ts": { "no-explicit-any": { count: 5 } } }

	it("keeps entries the run did not change and takes changed ones", () => {
		const before = { ...kept, "linted.spec.ts": { "no-explicit-any": { count: 3 } } }
		const after = { ...kept, "linted.spec.ts": { "no-explicit-any": { count: 1 } } }
		assert.deepEqual(mergeScoped(before, after), {
			"kept.spec.ts": { "no-explicit-any": { count: 5 } },
			"linted.spec.ts": { "no-explicit-any": { count: 1 } },
		})
	})

	it("honors entries the prune removed and keeps an untouched entry", () => {
		const before = { ...kept, "clean.spec.ts": { "no-explicit-any": { count: 2 } } }
		assert.deepEqual(mergeScoped(before, { ...kept }), kept)
	})

	it("takes entries the prune added", () => {
		const added = { "new.spec.ts": { "no-explicit-any": { count: 1 } } }
		assert.deepEqual(mergeScoped({ ...kept }, { ...kept, ...added }), { ...kept, ...added })
	})
})

describe("ledger update contract", () => {
	// Seeded PRNG keeps the property run deterministic.
	function mulberry32(seed) {
		let state = seed | 0
		return () => {
			state = (state + 0x6d2b79f5) | 0
			let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
			mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
			return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
		}
	}

	const fileNames = ["f0", "f1", "f2", "f3", "f4"]

	it("never raises a count and keeps unlinted entries over seeded prune runs", () => {
		const random = mulberry32(2713)
		for (let iteration = 0; iteration < 300; iteration++) {
			const before = {}
			for (const name of fileNames) {
				if (random() < 0.8) {
					before[name] = { "no-explicit-any": { count: Math.floor(random() * 5) } }
				}
			}
			const linted = fileNames.filter((name) => name in before && random() < 0.5)
			const after = {}
			for (const name of fileNames) {
				const recorded = before[name]?.["no-explicit-any"]?.count
				if (!(name in before)) {
					// ESLint adds entries only for linted files with violations.
					if (linted.includes(name) && random() < 0.1) {
						after[name] = { "no-explicit-any": { count: Math.floor(random() * 3) } }
					}
					continue
				}
				const pruned = linted.includes(name)
				if (!pruned) {
					// An unlinted entry survives unless ESLint swept a stale path.
					if (random() < 0.9) {
						after[name] = before[name]
					}
					continue
				}
				// ESLint prune contract: zero removes, lower drops to the count,
				// equal or higher keeps the record. A stale path sweep may remove.
				const observed = Math.floor(random() * 6)
				if (random() < 0.1) {
					continue
				}
				if (observed === 0) {
					continue
				}
				after[name] = { "no-explicit-any": { count: Math.min(recorded, observed) } }
			}
			const merged = mergeScoped(before, after)
			for (const name of Object.keys(before)) {
				const lintedHere = linted.includes(name)
				if (!lintedHere && name in after) {
					assert.deepEqual(
						merged[name],
						before[name],
						`iteration ${iteration}: unlinted entry ${name} must keep its record`,
					)
				}
				if (name in merged && lintedHere) {
					assert.ok(
						merged[name]["no-explicit-any"].count <= before[name]["no-explicit-any"].count,
						`iteration ${iteration}: linted entry ${name} must not raise its count`,
					)
				}
				if (!(name in after)) {
					assert.ok(!(name in merged), `iteration ${iteration}: removed entry ${name} must stay removed`)
				}
			}
			for (const name of Object.keys(after)) {
				assert.ok(name in merged, `iteration ${iteration}: ESLint result ${name} must survive the merge`)
			}
			// The canonical form is lossless.
			assert.deepEqual(JSON.parse(serializeCanonical(merged)), merged)
		}
	})
})

describe("prune command on a real ESLint run", () => {
	const ruleConfig = 'export default [{ files: ["src/**/*.js"], rules: { "no-unused-vars": "error" } }]\n'

	function makeFixture() {
		const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "prune-suppressions-fixture-"))
		fs.writeFileSync(path.join(fixtureRoot, "eslint.config.mjs"), ruleConfig)
		fs.mkdirSync(path.join(fixtureRoot, "src"), { recursive: true })
		fs.writeFileSync(path.join(fixtureRoot, "src", "bad.js"), "const unused = 1\n")
		fs.writeFileSync(path.join(fixtureRoot, "src", "other.js"), "const alsoUnused = 2\n")
		return fixtureRoot
	}

	it("lowers an over-counted entry and keeps unlinted bytes canonical", () => {
		const fixtureRoot = makeFixture()
		try {
			// Ledger keys are relative to the ESLint cwd, which runPrune sets to
			// the fixture's src/ directory, like the checked-in repo layout.
			const seeded = {
				"bad.js": { "no-unused-vars": { count: 2 } },
				"other.js": { "no-unused-vars": { count: 7 } },
			}
			const ledgerPath = writeLedger(fixtureRoot, seeded)
			const output = captureOutput()
			const status = runPrune({
				repoRoot: fixtureRoot,
				eslintPath: eslintBin,
				fileArgs: ["bad.js"],
				stdout: output,
				stderr: output,
			})
			assert.equal(status, 0, `expected exit 0, got ${status}: ${output.text()}`)
			const after = JSON.parse(fs.readFileSync(ledgerPath, "utf8"))
			assert.deepEqual(after, {
				"bad.js": { "no-unused-vars": { count: 1 } },
				"other.js": { "no-unused-vars": { count: 7 } },
			})
			// The whole file must stay in the checked-in format.
			const canonical = Buffer.from(serializeCanonical(after), "utf8")
			assert.ok(canonical.equals(fs.readFileSync(ledgerPath)), "ledger must stay in canonical form")
			assert.match(output.text(), /prune-suppressions: updated/)
		} finally {
			fs.rmSync(fixtureRoot, { recursive: true, force: true })
		}
	})

	it("does not rewrite the ledger when no value changed", () => {
		const fixtureRoot = makeFixture()
		try {
			const seeded = {
				"bad.js": { "no-unused-vars": { count: 1 } },
				"other.js": { "no-unused-vars": { count: 7 } },
			}
			const ledgerPath = writeLedger(fixtureRoot, seeded)
			const beforeBytes = fs.readFileSync(ledgerPath)
			const output = captureOutput()
			const status = runPrune({
				repoRoot: fixtureRoot,
				eslintPath: eslintBin,
				fileArgs: ["bad.js"],
				stdout: output,
				stderr: output,
			})
			assert.equal(status, 0, `expected exit 0, got ${status}: ${output.text()}`)
			assert.ok(
				fs.readFileSync(ledgerPath).equals(beforeBytes),
				"a run without value changes must not rewrite the ledger",
			)
			assert.match(output.text(), /prune-suppressions: no ledger change/)
		} finally {
			fs.rmSync(fixtureRoot, { recursive: true, force: true })
		}
	})

	it("propagates a nonzero ESLint status when violations exceed a count", () => {
		const fixtureRoot = makeFixture()
		try {
			// Two violations against a count of one: ESLint reports the extra
			// error and exits 1. The prune keeps the record, so the ledger
			// must be unchanged and no count may rise.
			fs.writeFileSync(path.join(fixtureRoot, "src", "bad.js"), "const unused = 1\nconst unused2 = 2\n")
			const seeded = {
				"bad.js": { "no-unused-vars": { count: 1 } },
				"other.js": { "no-unused-vars": { count: 7 } },
			}
			const ledgerPath = writeLedger(fixtureRoot, seeded)
			const output = captureOutput()
			const status = runPrune({
				repoRoot: fixtureRoot,
				eslintPath: eslintBin,
				fileArgs: ["bad.js"],
				stdout: output,
				stderr: output,
			})
			assert.equal(status, 1, `expected ESLint exit 1, got ${status}: ${output.text()}`)
			assert.deepEqual(JSON.parse(fs.readFileSync(ledgerPath, "utf8")), seeded)
		} finally {
			fs.rmSync(fixtureRoot, { recursive: true, force: true })
		}
	})

	it("fails with an untouched ledger when ESLint cannot run", () => {
		const fixtureRoot = makeFixture()
		try {
			const seeded = {
				"bad.js": { "no-unused-vars": { count: 1 } },
				"other.js": { "no-unused-vars": { count: 7 } },
			}
			const ledgerPath = writeLedger(fixtureRoot, seeded)
			const seededBytes = fs.readFileSync(ledgerPath)
			const output = captureOutput()
			const status = runPrune({
				repoRoot: fixtureRoot,
				eslintPath: path.join(fixtureRoot, "no-such-eslint.js"),
				fileArgs: ["bad.js"],
				stdout: output,
				stderr: output,
			})
			// Node starts but cannot resolve the module: its loader error is
			// forwarded on stderr and the nonzero status is propagated.
			assert.equal(status, 1, `expected exit 1, got ${status}`)
			assert.match(output.text(), /Cannot find module/)
			assert.ok(fs.readFileSync(ledgerPath).equals(seededBytes), "a failed ESLint run must not touch the ledger")
		} finally {
			fs.rmSync(fixtureRoot, { recursive: true, force: true })
		}
	})

	it("does not write when the ledger changed while ESLint ran", () => {
		const fixtureRoot = makeFixture()
		const realReadFileSync = fs.readFileSync
		let ledgerReads = 0
		try {
			const seeded = {
				"bad.js": { "no-unused-vars": { count: 2 } },
				"other.js": { "no-unused-vars": { count: 7 } },
			}
			const ledgerPath = writeLedger(fixtureRoot, seeded)
			const seededBytes = realReadFileSync(ledgerPath)
			fs.readFileSync = (filePath, ...args) => {
				if (String(filePath) === ledgerPath) {
					ledgerReads += 1
					if (ledgerReads > 1) {
						// A concurrent writer landed between the snapshot and
						// the guard's re-read.
						return Buffer.from('{"concurrent.js":{"no-unused-vars":{"count":9}}}')
					}
				}
				return realReadFileSync(filePath, ...args)
			}
			const output = captureOutput()
			const status = runPrune({
				repoRoot: fixtureRoot,
				eslintPath: eslintBin,
				fileArgs: ["bad.js"],
				stdout: output,
				stderr: output,
			})
			assert.equal(status, 1, `expected the changed-ledger guard to fail the run, got ${status}`)
			assert.match(output.text(), /ledger changed while ESLint ran/)
			assert.ok(realReadFileSync(ledgerPath).equals(seededBytes), "the racing run must not write the ledger")
		} finally {
			fs.readFileSync = realReadFileSync
			fs.rmSync(fixtureRoot, { recursive: true, force: true })
		}
	})

	it("refuses to report no-change when the ledger changed mid-run", () => {
		const fixtureRoot = makeFixture()
		const realReadFileSync = fs.readFileSync
		let ledgerReads = 0
		try {
			// The values are current, so the merge is a no-op; the run must
			// still refuse when the file changed under it.
			const seeded = {
				"bad.js": { "no-unused-vars": { count: 1 } },
				"other.js": { "no-unused-vars": { count: 7 } },
			}
			const ledgerPath = writeLedger(fixtureRoot, seeded)
			const seededBytes = realReadFileSync(ledgerPath)
			fs.readFileSync = (filePath, ...args) => {
				if (String(filePath) === ledgerPath) {
					ledgerReads += 1
					if (ledgerReads > 1) {
						return Buffer.from('{"concurrent.js":{"no-unused-vars":{"count":9}}}')
					}
				}
				return realReadFileSync(filePath, ...args)
			}
			const output = captureOutput()
			const status = runPrune({
				repoRoot: fixtureRoot,
				eslintPath: eslintBin,
				fileArgs: ["bad.js"],
				stdout: output,
				stderr: output,
			})
			assert.equal(status, 1, `expected the changed-ledger guard to fail the run, got ${status}`)
			assert.match(output.text(), /ledger changed while ESLint ran/)
			assert.ok(!/no ledger change/.test(output.text()), "a raced run must not report no ledger change")
			assert.ok(realReadFileSync(ledgerPath).equals(seededBytes), "the raced run must not write the ledger")
		} finally {
			fs.readFileSync = realReadFileSync
			fs.rmSync(fixtureRoot, { recursive: true, force: true })
		}
	})

	it("reports unreadable prune output and leaves the ledger untouched", () => {
		const fixtureRoot = makeFixture()
		try {
			const seeded = {
				"bad.js": { "no-unused-vars": { count: 1 } },
				"other.js": { "no-unused-vars": { count: 7 } },
			}
			const ledgerPath = writeLedger(fixtureRoot, seeded)
			const seededBytes = fs.readFileSync(ledgerPath)
			// A fake ESLint that exits 0 but corrupts the temp ledger it was
			// pointed at via --suppressions-location.
			const fakeEslint = path.join(fixtureRoot, "fake-eslint-unreadable.cjs")
			fs.writeFileSync(
				fakeEslint,
				'const fs = require("node:fs")\n' +
					'const flag = process.argv.find((a) => a.startsWith("--suppressions-location="))\n' +
					'fs.writeFileSync(flag.slice("--suppressions-location=".length), "not json", "utf8")\n',
				"utf8",
			)
			const output = captureOutput()
			const status = runPrune({
				repoRoot: fixtureRoot,
				eslintPath: fakeEslint,
				fileArgs: ["bad.js"],
				stdout: output,
				stderr: output,
			})
			assert.equal(status, 1, `expected exit 1, got ${status}: ${output.text()}`)
			assert.match(output.text(), /prune output unreadable/)
			assert.ok(
				fs.readFileSync(ledgerPath).equals(seededBytes),
				"unreadable prune output must not touch the ledger",
			)
		} finally {
			fs.rmSync(fixtureRoot, { recursive: true, force: true })
		}
	})

	it("reports a failed ESLint spawn and leaves the ledger untouched", () => {
		const fixtureRoot = makeFixture()
		const realExecPath = process.execPath
		try {
			const seeded = {
				"bad.js": { "no-unused-vars": { count: 1 } },
				"other.js": { "no-unused-vars": { count: 7 } },
			}
			const ledgerPath = writeLedger(fixtureRoot, seeded)
			const seededBytes = fs.readFileSync(ledgerPath)
			Object.defineProperty(process, "execPath", {
				value: path.join(fixtureRoot, "no-such-node"),
				configurable: true,
			})
			const output = captureOutput()
			const status = runPrune({
				repoRoot: fixtureRoot,
				eslintPath: eslintBin,
				fileArgs: ["bad.js"],
				stdout: output,
				stderr: output,
			})
			assert.equal(status, 1, `expected exit 1, got ${status}`)
			assert.match(output.text(), /ESLint run failed/)
			assert.ok(fs.readFileSync(ledgerPath).equals(seededBytes), "a failed spawn must not touch the ledger")
		} finally {
			Object.defineProperty(process, "execPath", { value: realExecPath, configurable: true })
			fs.rmSync(fixtureRoot, { recursive: true, force: true })
		}
	})

	it("passes caller flags after the defaults so the caller value wins", () => {
		const fixtureRoot = makeFixture()
		try {
			const seeded = {
				"bad.js": { "no-unused-vars": { count: 1 } },
				"other.js": { "no-unused-vars": { count: 7 } },
			}
			const ledgerPath = writeLedger(fixtureRoot, seeded)
			const seededBytes = fs.readFileSync(ledgerPath)
			const argvRecordPath = path.join(fixtureRoot, "argv-record.json")
			// A fake ESLint that records its arguments and leaves the temp
			// ledger untouched, so the merge is a no-op.
			const fakeEslint = path.join(fixtureRoot, "fake-eslint-argv.cjs")
			fs.writeFileSync(
				fakeEslint,
				'const fs = require("node:fs")\n' +
					`fs.writeFileSync(${JSON.stringify(argvRecordPath)}, JSON.stringify(process.argv.slice(2)))\n`,
				"utf8",
			)
			const output = captureOutput()
			const status = runPrune({
				repoRoot: fixtureRoot,
				eslintPath: fakeEslint,
				fileArgs: ["--max-warnings=1", "bad.js"],
				stdout: output,
				stderr: output,
			})
			assert.equal(status, 0, `expected exit 0, got ${status}: ${output.text()}`)
			const recorded = JSON.parse(fs.readFileSync(argvRecordPath, "utf8"))
			const defaultWarning = recorded.indexOf("--max-warnings=0")
			const callerWarning = recorded.indexOf("--max-warnings=1")
			assert.ok(defaultWarning !== -1, `the default flag must be set: ${JSON.stringify(recorded)}`)
			assert.ok(callerWarning !== -1, `the caller flag must be forwarded: ${JSON.stringify(recorded)}`)
			assert.ok(defaultWarning < callerWarning, "the caller flag must come after the default so the caller wins")
			assert.ok(fs.readFileSync(ledgerPath).equals(seededBytes), "the argv probe must not affect the ledger")
		} finally {
			fs.rmSync(fixtureRoot, { recursive: true, force: true })
		}
	})
})
