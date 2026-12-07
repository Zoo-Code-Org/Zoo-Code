/**
 * Scoped prune for src/eslint-suppressions.json (issue 2713).
 *
 * The raw recipe `eslint --prune-suppressions <files>` re-serializes the
 * whole ledger in ESLint's own format. Every entry's bytes change even when
 * no count changes, so committing that output rewrites the checked-in
 * ledger with churn (+2339 bytes, all 260 entries, zero count changes on a
 * measured single-file run).
 *
 * This script runs the same ESLint prune against a temp copy of the ledger.
 * It merges back only entries whose values changed and writes the canonical
 * format (sorted keys, tab indent, trailing newline) only when a value
 * changed. Entries of files the run did not lint keep their exact bytes.
 *
 * Usage:
 *   node scripts/prune-suppressions.mjs [eslint arguments...]
 *
 * File paths are resolved by ESLint relative to src/, like the documented
 * recipe. `--prune-suppressions`, `--suppressions-location` and a default
 * `--max-warnings=0` are set here; a later duplicate flag from the caller
 * wins. The child ESLint exit code is propagated. A ledger that changed
 * while ESLint ran is left untouched with a nonzero status.
 */
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const ledgerRelativePath = path.join("src", "eslint-suppressions.json")

/** Sort object keys at every level; arrays keep their order. */
function sortDeep(value) {
	if (Array.isArray(value)) {
		return value.map(sortDeep)
	}
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => [key, sortDeep(value[key])]),
		)
	}
	return value
}

/** The checked-in ledger format: sorted keys, tab indent, trailing newline. */
function serializeCanonical(suppressions) {
	return `${JSON.stringify(sortDeep(suppressions), null, "\t")}\n`
}

function isSameValue(left, right) {
	return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * Merge an ESLint prune result into the previous ledger.
 * Entries whose values ESLint did not change keep the previous record.
 * Entries ESLint changed, added or removed keep the ESLint result, so the
 * prune contract (lower count, remove at zero, drop stale paths) stands.
 */
function mergeScoped(before, after) {
	const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
	const merged = {}
	for (const key of keys) {
		const previous = before[key]
		const pruned = after[key]
		if (pruned === undefined) {
			continue
		}
		if (previous === undefined || !isSameValue(previous, pruned)) {
			merged[key] = pruned
		} else {
			merged[key] = previous
		}
	}
	return merged
}

/**
 * Run ESLint prune against a temp copy of the ledger and update the real
 * ledger only when merged canonical bytes differ from the current bytes.
 * Returns the child ESLint exit status.
 */
function runPrune({
	repoRoot = repositoryRoot,
	eslintPath = path.join(repositoryRoot, "node_modules", "eslint", "bin", "eslint.js"),
	fileArgs = process.argv.slice(2),
	stdout = process.stdout,
	stderr = process.stderr,
} = {}) {
	const srcDir = path.join(repoRoot, "src")
	const ledgerPath = path.join(repoRoot, ledgerRelativePath)
	const beforeBytes = fs.readFileSync(ledgerPath)
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "prune-suppressions-"))
	const tempLedgerPath = path.join(tempDir, "eslint-suppressions.json")
	try {
		fs.writeFileSync(tempLedgerPath, beforeBytes)
		const child = spawnSync(
			process.execPath,
			[
				eslintPath,
				"--prune-suppressions",
				`--suppressions-location=${tempLedgerPath}`,
				"--max-warnings=0",
				...fileArgs,
			],
			{ cwd: srcDir, encoding: "utf8" },
		)
		if (child.stdout) {
			stdout.write(child.stdout)
		}
		if (child.stderr) {
			stderr.write(child.stderr)
		}
		if (child.error) {
			stderr.write(`${ledgerRelativePath}: ESLint run failed: ${child.error.message}\n`)
			return child.status ?? 1
		}
		const exitStatus = child.status ?? 1
		let afterParsed
		try {
			afterParsed = JSON.parse(fs.readFileSync(tempLedgerPath, "utf8"))
		} catch (error) {
			stderr.write(`${ledgerRelativePath}: prune output unreadable, ledger untouched (${error.message})\n`)
			return exitStatus === 0 ? 1 : exitStatus
		}
		const beforeParsed = JSON.parse(beforeBytes.toString("utf8"))
		const mergedBytes = Buffer.from(serializeCanonical(mergeScoped(beforeParsed, afterParsed)), "utf8")
		// Compare against the current bytes in BOTH branches: a ledger that
		// changed while ESLint ran must be neither written nor reported as
		// unchanged.
		const currentBytes = fs.readFileSync(ledgerPath)
		if (!currentBytes.equals(beforeBytes)) {
			stderr.write(`${ledgerRelativePath}: ledger changed while ESLint ran; not writing (re-run the command)\n`)
			return exitStatus === 0 ? 1 : exitStatus
		}
		if (mergedBytes.equals(beforeBytes)) {
			stdout.write(`prune-suppressions: no ledger change\n`)
		} else {
			// Replace atomically: a temp file next to the ledger (same
			// filesystem) renamed over it, so a crash never truncates the
			// ledger and a concurrent reader never sees a partial write.
			const stagedPath = path.join(path.dirname(ledgerPath), `.${path.basename(ledgerPath)}.${process.pid}.tmp`)
			try {
				fs.writeFileSync(stagedPath, mergedBytes)
				fs.renameSync(stagedPath, ledgerPath)
			} catch (error) {
				fs.rmSync(stagedPath, { force: true })
				throw error
			}
			stdout.write(`prune-suppressions: updated ${ledgerRelativePath}\n`)
		}
		return exitStatus
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true })
	}
}

const isMainEntry =
	process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isMainEntry) {
	process.exitCode = runPrune()
}

export { ledgerRelativePath, mergeScoped, runPrune, serializeCanonical, sortDeep }
