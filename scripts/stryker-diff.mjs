#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

import ts from "typescript"

export const MAX_CHANGED_LINES = 500
export const MAX_MUTANTS = 400

export const PR_COMMENT_MARKER = "<!-- zoo-code-mutation-report -->"
export const PR_COMMENT_FILENAME = "pr-comment.md"

export const PACKAGE_CONFIGS = [
	{
		id: "core",
		root: "packages/core",
		sourceRoot: "packages/core/src/",
		vitestConfig: "vitest.unit.config.ts",
	},
	{
		id: "cloud",
		root: "packages/cloud",
		sourceRoot: "packages/cloud/src/",
		vitestConfig: "vitest.config.ts",
	},
	{
		id: "telemetry",
		root: "packages/telemetry",
		sourceRoot: "packages/telemetry/src/",
		vitestConfig: "vitest.config.ts",
	},
	{
		id: "types",
		root: "packages/types",
		sourceRoot: "packages/types/src/",
		vitestConfig: "vitest.config.ts",
	},
	{
		id: "webview",
		root: "webview-ui",
		runRoot: ".",
		sourceRoot: "webview-ui/src/",
		vitestConfig: "vitest.stryker.config.ts",
		vitestRelated: false,
		discoverRelatedTests: true,
		excludedPaths: ["webview-ui/src/main.tsx"],
	},
	{
		id: "extension",
		root: "src",
		sourceRoot: "src/",
		vitestConfig: "vitest.config.ts",
		// Use plugin-side related-test discovery for the extension package: with an
		// explicit STRYKER_TEST_FILES list, stryker-js 10.0.0 plans static mutants with
		// runtime activation (stryker-mutator/stryker-js#6144, #6209), which the vitest
		// plugin can only apply after top-level code has run, producing false Survived
		// results. Revert to vitestRelated: false / discoverRelatedTests: true once the
		// upstream planner fix lands.
		vitestRelated: true,
		discoverRelatedTests: false,
		// CI build/coverage tooling under src/scripts is excluded like the other build scripts:
		// it is not shipped runtime code and is covered by src/scripts/__tests__/merge-lcov.spec.mjs.
		excludedPaths: [
			"src/esbuild.mjs",
			"src/eslint.config.mjs",
			"src/utils/vitest-verbosity.ts",
			"src/scripts/merge-lcov.mjs",
		],
	},
]

const VALID_MUTANT_STATUSES = new Set(["Killed", "Timeout", "Survived", "NoCoverage"])
const BLOCKING_MUTANT_STATUSES = new Set(["Survived", "NoCoverage"])
const SOURCE_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"])
const EXCLUDED_PATH_SEGMENTS = ["/__mocks__/", "/__tests__/", "/fixtures/", "/test-utils/"]
const DISABLE_DIRECTIVE =
	/^\s*\/\/\s*Stryker disable next-line ([A-Za-z][A-Za-z0-9]*(?:,[A-Za-z][A-Za-z0-9]*)*)\s*:\s*(\S.*)$/

export function parseNameStatus(output) {
	const tokens = output.split("\0")
	const entries = []

	for (let index = 0; index < tokens.length;) {
		const statusToken = tokens[index++]
		if (!statusToken) break

		const status = statusToken[0]
		if (status === "R" || status === "C") {
			const oldPath = tokens[index++]
			const newPath = tokens[index++]
			if (!oldPath || !newPath) throw new Error(`Malformed git name-status entry: ${statusToken}`)
			entries.push({ status, oldPath, path: newPath })
		} else {
			const filePath = tokens[index++]
			if (!filePath) throw new Error(`Malformed git name-status entry: ${statusToken}`)
			entries.push({ status, path: filePath })
		}
	}

	return entries
}

export function parseChangedLines(diff) {
	const lines = new Set()
	const hunkPattern = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/

	for (const line of diff.split("\n")) {
		const match = hunkPattern.exec(line)
		if (!match) continue

		const start = Number(match[1])
		const count = match[2] === undefined ? 1 : Number(match[2])
		for (let offset = 0; offset < count; offset++) lines.add(start + offset)
	}

	return lines
}

function isTypeOnlyNode(node) {
	return (
		ts.isImportDeclaration(node) ||
		ts.isImportEqualsDeclaration(node) ||
		ts.isInterfaceDeclaration(node) ||
		ts.isTypeAliasDeclaration(node) ||
		ts.isTypeNode(node) ||
		ts.isExportDeclaration(node) ||
		(ts.isImportSpecifier(node) && node.isTypeOnly) ||
		(ts.isExportSpecifier(node) && node.isTypeOnly)
	)
}

export function executableChangedLines(source, changedLines, filePath = "source.ts") {
	const scriptKind = filePath.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
	const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind)
	const executable = new Set()

	function mark(node, fullSpan) {
		const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
		const end = fullSpan ? sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1 : start
		for (let line = start; line <= end; line++) {
			if (changedLines.has(line)) executable.add(line)
		}
	}

	function visit(node) {
		if (isTypeOnlyNode(node)) return

		if (ts.isExpression(node)) {
			mark(node, true)
		} else if (ts.isStatement(node) && !ts.isBlock(node) && !ts.isEmptyStatement(node)) {
			mark(node, false)
		}

		ts.forEachChild(node, visit)
	}

	visit(sourceFile)
	return executable
}

export function validateDisableDirectives(source, changedLines, filePath) {
	const lines = source.split(/\r?\n/)
	for (const lineNumber of changedLines) {
		const line = lines[lineNumber - 1] ?? ""
		if (!line.includes("Stryker disable")) continue

		const match = DISABLE_DIRECTIVE.exec(line)
		if (!match || match[1].split(",").some((mutator) => mutator.toLowerCase() === "all")) {
			throw new Error(
				`${filePath}:${lineNumber}: mutation exclusions must use ` +
					'"// Stryker disable next-line MutatorName: concrete reason"; broad or unreasoned exclusions are not allowed.',
			)
		}
	}
}

export function toRanges(lines) {
	const sorted = [...lines].sort((left, right) => left - right)
	const ranges = []

	for (const line of sorted) {
		const previous = ranges.at(-1)
		if (previous && line === previous.end + 1) {
			previous.end = line
		} else {
			ranges.push({ start: line, end: line })
		}
	}

	return ranges
}

export function packageForPath(filePath) {
	if (
		!SOURCE_EXTENSIONS.has(path.posix.extname(filePath)) ||
		EXCLUDED_PATH_SEGMENTS.some((segment) => filePath.includes(segment)) ||
		/(?:^|\/)[^/]+\.(?:test|spec|visual)(?:\.[^.]+)?\.[cm]?[jt]sx?$/.test(filePath) ||
		filePath.endsWith(".d.ts") ||
		path.posix.basename(filePath).startsWith("vitest.config.") ||
		path.posix.basename(filePath).startsWith("vite.config.") ||
		path.posix.basename(filePath).startsWith("vitest.setup.") ||
		path.posix.basename(filePath).startsWith("test-utils.")
	) {
		return undefined
	}

	const packageConfig = PACKAGE_CONFIGS.find((candidate) => filePath.startsWith(candidate.sourceRoot))
	return packageConfig?.excludedPaths?.includes(filePath) ? undefined : packageConfig
}

export function buildManifest(entries, readSource, diffForPath) {
	const packages = new Map()
	const advisories = []

	for (const entry of entries) {
		if (!new Set(["A", "M", "R"]).has(entry.status)) continue
		const packageConfig = packageForPath(entry.path)
		if (!packageConfig) continue

		const source = readSource(entry.path)
		const sourceLineCount = source.split(/\r?\n/).length
		const changedLines =
			entry.status === "A"
				? new Set(Array.from({ length: sourceLineCount }, (_, index) => index + 1))
				: parseChangedLines(diffForPath(entry.path))

		try {
			validateDisableDirectives(source, new Set(source.split(/\r?\n/).map((_, index) => index + 1)), entry.path)
		} catch (error) {
			advisories.push(error.message)
		}
		const executableLines = executableChangedLines(source, changedLines, entry.path)
		if (executableLines.size === 0) continue

		const relativePath = path.posix.relative(packageConfig.runRoot ?? packageConfig.root, entry.path)
		const selectors = toRanges(executableLines).map(({ start, end }) => `${relativePath}:${start}-${end}`)

		const packageEntry = packages.get(packageConfig.id) ?? {
			...packageConfig,
			changedExecutableLines: 0,
			files: [],
			selectors: [],
		}
		packageEntry.changedExecutableLines += executableLines.size
		packageEntry.files.push({
			path: entry.path,
			status: entry.status,
			executableLines: [...executableLines].sort((a, b) => a - b),
		})
		packageEntry.selectors.push(...selectors)
		packages.set(packageConfig.id, packageEntry)
	}

	for (const packageEntry of packages.values()) {
		if (packageEntry.changedExecutableLines > MAX_CHANGED_LINES) {
			throw new Error(
				`${packageEntry.id} has ${packageEntry.changedExecutableLines} changed executable lines (limit ${MAX_CHANGED_LINES}). ` +
					"Split the PR or obtain a maintainer-reviewed narrow exclusion.",
			)
		}
	}

	return { packages: [...packages.values()], advisories }
}

function validateSha(value, name) {
	if (!/^[0-9a-f]{40}$/i.test(value)) throw new Error(`${name} must be a full 40-character commit SHA`)
}

function git(repoRoot, args) {
	return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 })
}

// GitHub checks out the synthetic pull request merge commit, but `pull_request.base.sha` is frozen at
// event-creation time. When main advances afterwards, that stale base attributes unrelated upstream
// lines to the pull request. The merge commit's first parent is the base actually merged into.
export function resolvePullRequestBase(repoRoot, baseSha, headSha) {
	const parents = git(repoRoot, ["rev-list", "--parents", "-n", "1", headSha]).trim().split(/\s+/).slice(1)
	if (parents.length < 2) return baseSha
	return parents[0]
}

// A stacked unit branch is built on the previous unit's head, so the pull request's own base (main)
// attributes every unmerged ancestor to this pull request. When the head commit's first parent is the
// head of another open pull request, that parent is the unit's real base and the diff contains only
// this unit's delta. A pull request whose parent is not another pull request's head keeps the event
// base, so a multi-commit pull request is never charged only its last commit. The parent must also be
// a pull request against the same branch this unit targets, so a parent stacked from a feature branch
// cannot lend its unmeasured feature-branch delta to a unit that lands on main.
export function resolveStackedUnitBase(repoRoot, eventBaseSha, prHeadSha, openPullRequests = [], childBaseRef) {
	validateSha(eventBaseSha, "base SHA")
	validateSha(prHeadSha, "pull request head SHA")
	const parents = git(repoRoot, ["rev-list", "--parents", "-n", "1", prHeadSha]).trim().split(/\s+/).slice(1)
	// A unit is one commit on top of its parent. A head with more than one parent is a merge on the
	// unit branch itself, so its diff is not a single unit delta and the event base is kept even when
	// its first parent is an open pull request head.
	if (parents.length !== 1) return { baseSha: eventBaseSha, stackedOn: null }
	const parentSha = parents[0].toLowerCase()
	// The merge queue runs no gate of its own, so the per-pull-request gate is the only enforcement
	// point for the changed-line cap. A DRAFT pull request is never gated (the workflow skips draft
	// runs), so its head cannot be the base this unit is measured against: the unit would be charged
	// only its own delta while the draft's content rides into the base through the unit that merges
	// it. Such a unit keeps the event base, so that content is charged to the pull request that would
	// actually land it. A parent that reaches this point was gated: the workflow ran the gate on that
	// pull request against its own base. Whether that run passed is enforced on the parent's own pull
	// request, not here - no branch ruleset requires the mutation-diff check upstream, so requiring a
	// green parent would turn an advisory measurement into a hard dependency between two units, and a
	// unit would be charged its parent's unrelated findings on top of its own.
	// The base-ref test belongs inside the find. Two open pull requests can share one head SHA while
	// targeting different branches (the same commit pushed to two branches), and stopping at the first
	// SHA match would fall back to the event base even when a later entry targets the branch this unit
	// lands on - charging the unit every unmerged ancestor of a branch it is not merging into.
	// A parent whose base is a feature branch is measured against that feature branch by its own run, so
	// measuring this unit against its head hides the parent's feature-branch delta from the changed-line
	// cap while merging this unit lands that delta on main. Without either base ref the comparison cannot
	// be made, and the unit keeps the event base.
	// The predicate requires draft === false rather than accepting anything that is not true: an
	// entry whose draft flag is missing or not a boolean (an inline --stacked-map entry, an older
	// map format) has not proven the parent was gated, so it keeps the event base.
	const parent = openPullRequests.find(
		(pr) =>
			pr.draft === false &&
			String(pr.headSha).toLowerCase() === parentSha &&
			Boolean(childBaseRef) &&
			(typeof pr.baseRef === "string" ? pr.baseRef : "") === childBaseRef,
	)
	if (!parent) return { baseSha: eventBaseSha, stackedOn: null }
	return { baseSha: parentSha, stackedOn: parent.number }
}

// The ci command decides two things from the commit graph: which base to charge this pull request
// to, and which commit to diff against. A stacked unit diffs against its own pull request head,
// because the merge commit also carries whatever main advanced since the parent unit. A plain
// pull request keeps the merge commit as the diff head.
export function resolveCiInvocation(
	repoRoot,
	eventBaseSha,
	mergeCommitSha,
	prHeadSha,
	openPullRequests = [],
	childBaseRef,
) {
	const resolved = resolveStackedUnitBase(repoRoot, eventBaseSha, prHeadSha, openPullRequests, childBaseRef)
	return {
		baseSha: resolved.baseSha,
		diffHead: resolved.stackedOn ? prHeadSha : mergeCommitSha,
		stackedOn: resolved.stackedOn,
	}
}

// Selection, source reads, and Stryker must all see the same tree. The workflow checks out
// GitHub's merge commit, which also carries whatever main advanced since the parent unit, so for
// a stacked unit the working tree is moved to the unit head before mutation runs; otherwise the
// selectors come from one tree and the mutated source comes from another.
export function alignExecutionTree(repoRoot, diffHeadSha) {
	validateSha(diffHeadSha, "diff head SHA")
	const current = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase()
	const wanted = String(diffHeadSha).toLowerCase()
	if (current === wanted) return false
	git(repoRoot, ["checkout", "--quiet", wanted])
	return true
}

// The workflow installs dependencies from the merge commit it checks out, and a stacked unit then moves
// the working tree to the pull request head. When the two trees declare different dependencies, the
// installed Vitest and Stryker belong to the merge tree while selection, source reads, and mutation run
// against the unit head, so the toolchain has to be reinstalled from the aligned tree before it runs.
// Every dependency declaration the workspace installs from is listed here: the lockfile, the workspace
// membership, and each package's manifest.
export const DEPENDENCY_MANIFEST_PATHS = [
	":(glob)**/pnpm-lock.yaml",
	":(glob)**/pnpm-workspace.yaml",
	":(glob)**/package.json",
]

export function dependencyManifestDrift(repoRoot, installedSha, alignedSha) {
	const changed = git(repoRoot, [
		"diff",
		"--name-only",
		`${installedSha}..${alignedSha}`,
		"--",
		...DEPENDENCY_MANIFEST_PATHS,
	])
	return changed.trim().split(/\n+/).filter(Boolean)
}

/**
 * The detail of a failed `pnpm install --frozen-lockfile`. pnpm writes its diagnostics to stderr, but a
 * killed or signal-terminated run leaves stderr empty, and "" is a valid ?? operand: with ?? the failure
 * would report a blank detail and lose the exit status that is the only remaining fact. || treats the
 * empty string as absent, so the chain reaches the exit status.
 */
export function reinstallFailureDetail(result) {
	return result.error?.message || result.stderr?.trim() || `exit ${result.status}`
}

function reinstallAlignedDependencies(repoRoot, driftedManifests) {
	console.log(
		`Reinstalling dependencies from the aligned tree: ${driftedManifests.join(", ")} differ from the tree they were installed from.`,
	)
	const result = spawnSync("pnpm", ["install", "--frozen-lockfile"], { cwd: repoRoot, encoding: "utf8" })
	if (result.error || result.status !== 0) {
		throw new Error(
			`The aligned tree changed ${driftedManifests.join(", ")} and the reinstall failed: ${reinstallFailureDetail(result)}`,
		)
	}
}

export function selectFromGit(repoRoot, baseSha, headSha, options = {}) {
	validateSha(baseSha, "base SHA")
	validateSha(headSha, "head SHA")
	// A stacked base was resolved from the pull request head, not from the merge commit, so it must
	// survive: re-deriving it from the merge commit would charge the whole unmerged chain to this unit.
	if (!options.preserveBase) baseSha = resolvePullRequestBase(repoRoot, baseSha, headSha)
	const mergeBase = git(repoRoot, ["merge-base", baseSha, headSha]).trim()
	const nameStatus = git(repoRoot, ["diff", "--name-status", "-z", "--find-renames", `${mergeBase}...${headSha}`])
	const entries = parseNameStatus(nameStatus)
	const manifest = buildManifest(
		entries,
		(filePath) => fs.readFileSync(path.join(repoRoot, filePath), "utf8"),
		(filePath) =>
			git(repoRoot, [
				"diff",
				"--unified=0",
				"--no-color",
				"--no-ext-diff",
				`${mergeBase}...${headSha}`,
				"--",
				filePath,
			]),
	)

	return { baseSha, headSha, mergeBase, ...manifest }
}

function stripAnsi(value) {
	return value.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
}

function selectorFile(selector) {
	return selector.replace(/:\d+(?::\d+)?-\d+(?::\d+)?$/, "")
}

export function parseVitestTestFiles(report, runRoot) {
	return [
		...new Set((report.testResults ?? []).map(({ name }) => path.relative(runRoot, name).replaceAll("\\", "/"))),
	]
}

export function preferDirectTestFiles(testFiles, sourceFiles) {
	const sourceNames = sourceFiles.map((sourceFile) =>
		path.posix.basename(sourceFile, path.posix.extname(sourceFile)).toLowerCase(),
	)
	const isDirectMatch = (testFile, sourceName) => {
		const testName = path.posix.basename(testFile)
		const normalizedTestName = testName.toLowerCase()
		return (
			(normalizedTestName.startsWith(`${sourceName}.`) || normalizedTestName.startsWith(`${sourceName}-`)) &&
			/\.(?:test|spec)(?:\.[^.]+)?\.[cm]?[jt]sx?$/.test(normalizedTestName)
		)
	}
	if (sourceNames.some((sourceName) => !testFiles.some((testFile) => isDirectMatch(testFile, sourceName)))) {
		return testFiles
	}
	return testFiles.filter((testFile) => sourceNames.some((sourceName) => isDirectMatch(testFile, sourceName)))
}

export function shouldUseVitestRelated(packageEntry) {
	return (packageEntry.testFiles?.length ?? 0) === 0 && packageEntry.vitestRelated !== false
}

export function resolveVitestBinary(repoRoot, packageEntry) {
	const packageRoot = path.join(repoRoot, packageEntry.root)
	const runRoot = path.join(repoRoot, packageEntry.runRoot ?? packageEntry.root)
	const candidates = [...new Set([runRoot, packageRoot, repoRoot])].map((root) =>
		path.join(root, "node_modules/.bin/vitest"),
	)
	return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates.at(-1)
}

// A child that never started leaves the gate with no verdicts at all, so
// runManifest rethrows this instead of recording an advisory row.
export class LaunchError extends Error {
	constructor(message) {
		super(message)
		this.name = "LaunchError"
	}
}

// Windows cannot execute the extension-less .bin shims, so resolve the
// package's real bin entry and spawn it with node. The .bin path stays
// the fallback for layouts without the package directory.
function resolvePackageBinLauncher(roots, packageName, binName, fallbackPath) {
	const segments = packageName.split("/")
	for (const root of roots) {
		try {
			const packageDir = path.join(root, "node_modules", ...segments)
			const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"))
			const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[binName]
			if (bin) {
				const entry = path.join(packageDir, bin)
				if (fs.existsSync(entry)) return { command: process.execPath, args: [entry] }
			}
		} catch {
			// No readable manifest at this root; try the next one.
		}
	}
	return { command: fallbackPath, args: [] }
}

export function resolveStrykerLauncher(repoRoot) {
	return resolvePackageBinLauncher(
		[repoRoot],
		"@stryker-mutator/core",
		"stryker",
		path.join(repoRoot, "node_modules/.bin/stryker"),
	)
}

export function resolveVitestLauncher(repoRoot, packageEntry) {
	const packageRoot = path.join(repoRoot, packageEntry.root)
	const runRoot = path.join(repoRoot, packageEntry.runRoot ?? packageEntry.root)
	return resolvePackageBinLauncher(
		[...new Set([runRoot, packageRoot, repoRoot])],
		"vitest",
		"vitest",
		resolveVitestBinary(repoRoot, packageEntry),
	)
}

export function resolveStrykerTempDir(repoRoot, runRoot) {
	return path.relative(runRoot, path.join(repoRoot, ".stryker-tmp")) || ".stryker-tmp"
}

export function discoverRelatedTestFiles(repoRoot, packageEntry, reportDirectory) {
	const packageRoot = path.join(repoRoot, packageEntry.root)
	const runRoot = path.join(repoRoot, packageEntry.runRoot ?? packageEntry.root)
	const outputFile = path.join(reportDirectory, "vitest-related.json")
	const configFile = path.relative(runRoot, path.join(packageRoot, packageEntry.vitestConfig)).replaceAll("\\", "/")
	const sourceFiles = [...new Set(packageEntry.selectors.map(selectorFile))]
	const launcher = resolveVitestLauncher(repoRoot, packageEntry)
	const result = spawnSync(
		launcher.command,
		[
			...launcher.args,
			"related",
			...sourceFiles,
			"--run",
			"--config",
			configFile,
			"--reporter=json",
			`--outputFile=${outputFile}`,
		],
		{
			cwd: runRoot,
			encoding: "utf8",
			timeout: 5 * 60 * 1_000,
			maxBuffer: 50 * 1024 * 1024,
			env: process.env,
		},
	)

	if (result.error?.code === "ETIMEDOUT") {
		throw new Error(`${packageEntry.id} related-test discovery exceeded 5 minutes`)
	}
	// No real pid: the process never spawned, so this is loud
	// (runManifest rethrows LaunchError); started-but-failed runs stay
	// regular errors and become advisory rows.
	if (result.error && !result.pid) {
		throw new LaunchError(`${packageEntry.id} related-test discovery could not start: ${result.error.message}`)
	}
	if (result.error) {
		throw new Error(`${packageEntry.id} related-test discovery failed: ${result.error.message}`)
	}
	if (result.status !== 0) {
		throw new Error(
			`${packageEntry.id} related-test discovery failed:\n${stripAnsi(`${result.stdout ?? ""}${result.stderr ?? ""}`).trim()}`,
		)
	}

	const testFiles = preferDirectTestFiles(
		parseVitestTestFiles(JSON.parse(fs.readFileSync(outputFile, "utf8")), runRoot),
		sourceFiles,
	)
	if (testFiles.length === 0)
		throw new Error(`${packageEntry.id} has no tests related to the changed executable lines`)
	return testFiles
}

function runStryker(repoRoot, packageEntry, reportRoot, dryRunOnly) {
	const packageRoot = path.join(repoRoot, packageEntry.root)
	const runRoot = path.join(repoRoot, packageEntry.runRoot ?? packageEntry.root)
	const reportDirectory = path.join(reportRoot, packageEntry.id)
	fs.mkdirSync(reportDirectory, { recursive: true })

	const args = [
		"run",
		path.join(repoRoot, "stryker.config.mjs"),
		"--force",
		"--mutate",
		packageEntry.selectors.join(","),
	]
	if (dryRunOnly) args.push("--dryRunOnly", "--reporters", "clear-text", "--logLevel", "info")

	const launcher = resolveStrykerLauncher(repoRoot)
	const result = spawnSync(launcher.command, [...launcher.args, ...args], {
		cwd: runRoot,
		encoding: "utf8",
		timeout: 12 * 60 * 1_000,
		maxBuffer: 50 * 1024 * 1024,
		env: {
			...process.env,
			STRYKER_VITEST_CONFIG: path
				.relative(runRoot, path.join(packageRoot, packageEntry.vitestConfig))
				.replaceAll("\\", "/"),
			STRYKER_REPORT_DIR: reportDirectory,
			STRYKER_TEMP_DIR: resolveStrykerTempDir(repoRoot, runRoot),
			STRYKER_IN_PLACE: "false",
			STRYKER_VITEST_RELATED: shouldUseVitestRelated(packageEntry) ? "true" : "false",
			STRYKER_TEST_FILES: JSON.stringify(packageEntry.testFiles ?? []),
		},
	})

	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`
	if (result.error?.code === "ETIMEDOUT") {
		throw new Error(
			`${packageEntry.id} mutation run exceeded 12 minutes. Split the PR or obtain a maintainer-reviewed narrow exclusion.`,
		)
	}
	// Node leaves no real pid when the process never spawned (uv_spawn
	// failure: ENOENT, EACCES keep pid 0/undefined), while any started
	// child carries a real pid, so an error after start (e.g. maxBuffer)
	// is a failed run, which stays advisory. The runtime semantics are
	// pinned by the primitive spawn test in scripts/stryker-diff.test.mjs.
	if (result.error && !result.pid) {
		throw new LaunchError(
			`${packageEntry.id} Stryker ${dryRunOnly ? "preflight" : "run"} could not start: ${result.error.message}`,
		)
	}
	if (result.error) {
		throw new Error(
			`${packageEntry.id} Stryker ${dryRunOnly ? "preflight" : "run"} failed: ${result.error.message}`,
		)
	}
	if (result.status !== 0) {
		throw new Error(
			`${packageEntry.id} Stryker ${dryRunOnly ? "preflight" : "run"} failed:\n${stripAnsi(output).trim()}`,
		)
	}

	return output
}

export function mutantCounts(report) {
	const counts = { valid: 0, killed: 0, timeout: 0, survived: 0, noCoverage: 0, ignored: 0, blocking: [] }

	for (const [filePath, file] of Object.entries(report.files ?? {})) {
		for (const mutant of file.mutants ?? []) {
			if (VALID_MUTANT_STATUSES.has(mutant.status)) counts.valid++
			if (mutant.status === "Killed") counts.killed++
			if (mutant.status === "Timeout") counts.timeout++
			if (mutant.status === "Survived") counts.survived++
			if (mutant.status === "NoCoverage") counts.noCoverage++
			if (mutant.status === "Ignored") counts.ignored++
			if (BLOCKING_MUTANT_STATUSES.has(mutant.status)) counts.blocking.push({ filePath, ...mutant })
		}
	}

	return counts
}

function escapeWorkflowData(value) {
	return String(value).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")
}

function escapeWorkflowProperty(value) {
	return escapeWorkflowData(value).replaceAll(":", "%3A").replaceAll(",", "%2C")
}

export function formatAnnotationCommand(annotation) {
	return `::warning file=${escapeWorkflowProperty(annotation.file)},line=${annotation.line},title=Mutation test advisory::${escapeWorkflowData(annotation.message)}`
}

export function formatAdvisoryCommand(advisory) {
	return `::warning title=Mutation test advisory::${escapeWorkflowData(advisory)}`
}

export function formatAnnotations(blockingMutants, packageRoot, state = { total: 0, perFile: new Map() }) {
	const annotations = []
	const mutantsByLocation = new Map()

	for (const mutant of [...blockingMutants].sort((left, right) => {
		const pathOrder = left.filePath.localeCompare(right.filePath)
		return pathOrder || left.location.start.line - right.location.start.line
	})) {
		const repositoryPath = path.posix.join(packageRoot, mutant.filePath.replaceAll("\\", "/"))
		const key = `${repositoryPath}:${mutant.location.start.line}`
		const group = mutantsByLocation.get(key) ?? { repositoryPath, mutants: [] }
		group.mutants.push(mutant)
		mutantsByLocation.set(key, group)
	}

	for (const [key, { repositoryPath, mutants }] of mutantsByLocation) {
		const fileCount = state.perFile.get(repositoryPath) ?? 0
		if (fileCount >= 7 || state.total >= 20) continue

		const mutant = mutants[0]
		const replacement = String(mutant.replacement ?? "")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 160)
		const location = `${repositoryPath}:${mutant.location.start.line}`
		const detail = `${mutant.status} ${mutant.mutatorName} mutant${replacement ? ` (replacement: ${replacement})` : ""}`
		annotations.push({
			key,
			file: repositoryPath,
			line: mutant.location.start.line,
			message:
				`${location}: ${mutants.length === 1 ? detail : `${mutants.length} mutation test gaps; example: ${detail}`}. ` +
				"See the job summary for the complete list and resolution guidance.",
		})
		state.perFile.set(repositoryPath, fileCount + 1)
		state.total++
	}

	return annotations
}

function markdownCell(value) {
	return String(value ?? "—")
		.replace(/\s+/g, " ")
		.trim()
		.replaceAll("|", "\\|")
		.slice(0, 120)
}

export function testsFromMutationReport(report, fallback = []) {
	const testFiles = Object.keys(report.testFiles ?? {})
	return testFiles.length > 0 ? testFiles : fallback
}

export function formatBlockingMutants(blockingMutants, packageRoot) {
	const grouped = new Map()
	for (const mutant of [...blockingMutants].sort((left, right) => {
		const pathOrder = left.filePath.localeCompare(right.filePath)
		return pathOrder || left.location.start.line - right.location.start.line
	})) {
		const repositoryPath = path.posix.join(packageRoot, mutant.filePath.replaceAll("\\", "/"))
		const group = grouped.get(repositoryPath) ?? []
		group.push(mutant)
		grouped.set(repositoryPath, group)
	}

	const lines = []
	for (const [filePath, mutants] of grouped) {
		lines.push(
			`#### \`${filePath}\``,
			"",
			"| Line | Status | Mutator | Replacement |",
			"| ---: | --- | --- | --- |",
		)
		for (const mutant of mutants) {
			lines.push(
				`| ${mutant.location.start.line} | ${markdownCell(mutant.status)} | ${markdownCell(mutant.mutatorName)} | ${markdownCell(mutant.replacement)} |`,
			)
		}
		lines.push("")
	}
	return lines
}

export function formatSummary(rows, advisories, manifest = {}) {
	const lines = ["## Changed-code mutation testing", ""]
	if (manifest.stackedOn) {
		lines.push(
			`Stacked unit: measured against the head of parent PR #${manifest.stackedOn}, not the event base.`,
			"",
		)
	}
	lines.push(
		"| Package | Changed executable lines | Valid | Killed | Timeout | Survived | No coverage | Result |",
		"| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
	)
	for (const row of rows) {
		lines.push(
			`| ${row.id} | ${row.changedLines} | ${row.valid} | ${row.killed} | ${row.timeout} | ${row.survived} | ${row.noCoverage} | ${row.result} |`,
		)
	}
	if (rows.length === 0) lines.push("| — | 0 | 0 | 0 | 0 | 0 | 0 | Not applicable |")

	if (rows.length > 0) {
		lines.push("", "### Focused tests")
		for (const row of rows) {
			const cwd = row.runRoot ?? row.root
			if (row.testFiles?.length > 0) {
				lines.push(`- **${row.id}** (cwd \`${cwd}\`): ${row.testFiles.map((file) => `\`${file}\``).join(", ")}`)
			} else {
				const detail =
					row.result === "Advisory incomplete"
						? "The mutation run was incomplete; selected test file names were not recorded. See Advisory findings for the failure."
						: row.result === "No mutants generated"
							? "No mutants were generated; selected test file names were not recorded."
							: "Selected test file names were not recorded in the mutation report."
				lines.push(`- **${row.id}** (cwd \`${cwd}\`): ${detail}`)
			}
		}
	}

	const blockingRows = rows.filter((row) => row.blocking?.length > 0)
	if (blockingRows.length > 0) {
		lines.push(
			"",
			"### All surviving and uncovered mutants",
			"",
			"Warning annotations highlight up to 20 unique locations (maximum 7 per file). This summary lists every advisory mutant.",
			"",
		)
		for (const row of blockingRows) {
			lines.push(`### ${row.id}`, "", ...formatBlockingMutants(row.blocking, row.runRoot ?? row.root))
		}
		lines.push(
			"### Resolve a mutation gap",
			"",
			"Add or strengthen a focused test that fails under the mutation. If the mutant is equivalent, request maintainer approval for the narrowest mutator-specific exclusion and explain why it cannot change behavior:",
			"",
			"```ts",
			"// Stryker disable next-line ConditionalExpression: normalized input cannot reach the alternate branch",
			"const result = condition ? value : fallback",
			"```",
			"",
			"Broad `all` exclusions and exclusions without a concrete reason are reported as advisories.",
		)
	}

	if (manifest.baseSha && manifest.headSha) {
		// A stacked unit was measured against its parent head with the working tree aligned to the pull
		// request head. From a merge-commit checkout the same command would select the unit's lines but
		// mutate whatever main advanced, so the checkout belongs in the reproduction.
		lines.push(
			"",
			"### Reproduce locally",
			"",
			manifest.stackedOn
				? "From a full checkout containing both commits, checked out at the pull request head:"
				: "From a full checkout containing both commits:",
			"",
			"```bash",
			...(manifest.stackedOn ? [`git checkout ${manifest.headSha}`] : []),
			"pnpm install --frozen-lockfile",
			`node scripts/stryker-diff.mjs ci --base ${manifest.baseSha} --head ${manifest.headSha}`,
			"```",
		)
	}

	if (rows.length > 0) {
		lines.push("", "### Mutation reports", "")
		for (const row of rows) lines.push(`- **${row.id}:** \`${row.reportPath}\``)
		lines.push(
			"",
			"The workflow uploads generated reports in the `changed-code-mutation-report` artifact. A direct artifact link appears below after upload.",
		)
	}

	if (advisories.length > 0) {
		lines.push(
			"",
			"### Advisory findings",
			"",
			...advisories.map((advisory) => {
				const detail =
					advisory.length > 4_000 ? `${advisory.slice(0, 4_000)}\n[truncated; see the step log]` : advisory
				return `- ${detail.replaceAll("\n", "\n  ")}`
			}),
		)
	}

	return `${lines.join("\n")}\n`
}

export function formatPrComment(rows, advisories, manifest) {
	// Analysis uses the merge commit; comment provenance uses the PR head.
	const headSha = process.env.PR_HEAD_SHA || manifest?.headSha
	if (!headSha || !/^[0-9a-f]{40}$/i.test(headSha)) return undefined
	const blocking = rows.reduce((total, row) => total + (row.blocking?.length ?? 0), 0)
	return [
		PR_COMMENT_MARKER,
		`<!-- zoo-code-mutation-report head:${headSha.toLowerCase()} blocking:${blocking} advisories:${advisories.length} -->`,
		"",
		formatSummary(rows, advisories, manifest),
	].join("\n")
}

export function appendSummary(rows, advisories, manifest, commentFile) {
	for (const advisory of advisories) console.warn(formatAdvisoryCommand(advisory))
	const comment = commentFile ? formatPrComment(rows, advisories, manifest) : undefined
	if (comment) {
		try {
			fs.mkdirSync(path.dirname(commentFile), { recursive: true })
			fs.writeFileSync(commentFile, comment)
		} catch (error) {
			console.warn(
				`::warning title=Mutation test advisory::Could not write the mutation PR comment file: ${escapeWorkflowData(error.message)}`,
			)
		}
	}
	if (!process.env.GITHUB_STEP_SUMMARY) return
	try {
		fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatSummary(rows, advisories, manifest))
	} catch (error) {
		console.warn(
			`::warning title=Mutation test advisory::Could not write the job summary: ${escapeWorkflowData(error.message)}`,
		)
	}
}

/**
 * A failed dependency reinstall aborts the gate before any manifest exists, so without this the only
 * trace of the run is a step log: the author cannot see which base the gate chose, which is the fact
 * that explains a stacked unit's numbers. The caller rethrows - this only makes the failure visible.
 */
export function summarizeReinstallFailure(invocation, driftedManifests, error) {
	appendSummary(
		[],
		[
			`Dependency reinstall failed for the aligned tree (${driftedManifests.join(", ")}): ${error.message} The gate measured nothing; fix the lockfile drift and re-run.`,
		],
		// The base and the diff head belong in this summary too: once the parent PR's head advances, the
		// selected base is the only way to trace which commit the run measured, and formatSummary turns
		// these two into the "Reproduce locally" command.
		{ stackedOn: invocation.stackedOn, baseSha: invocation.baseSha, headSha: invocation.diffHead },
	)
}

export function summarizeSelectionFailure(invocation, error) {
	appendSummary([], [`Diff selection failed before mutation testing ran: ${error.message}`], {
		stackedOn: invocation.stackedOn,
		baseSha: invocation.baseSha,
		headSha: invocation.diffHead,
	})
}

export function runReinstallOrSummarize(
	repoRoot,
	invocation,
	driftedManifests,
	reinstall = reinstallAlignedDependencies,
) {
	try {
		return reinstall(repoRoot, driftedManifests)
	} catch (error) {
		summarizeReinstallFailure(invocation, driftedManifests, error)
		throw error
	}
}

export function runSelectionOrSummarize(repoRoot, invocation, select = selectFromGit) {
	try {
		return select(repoRoot, invocation.baseSha, invocation.diffHead, {
			preserveBase: Boolean(invocation.stackedOn),
		})
	} catch (error) {
		summarizeSelectionFailure(invocation, error)
		throw error
	}
}

export function evaluateReport(report, packageEntry) {
	const counts = mutantCounts(report)
	const advisories = []
	if (counts.valid > MAX_MUTANTS) {
		advisories.push(
			`${packageEntry.id} generated ${counts.valid} valid mutants (limit ${MAX_MUTANTS}). ` +
				"Split the PR or obtain a maintainer-reviewed narrow exclusion.",
		)
	}
	if (counts.timeout > 10 || (counts.valid > 0 && counts.timeout / counts.valid > 0.15)) {
		advisories.push(
			`${packageEntry.id} timed out ${counts.timeout} of ${counts.valid} valid mutants. ` +
				"The result is inconclusive; consider fixing flaky or slow tests, or reducing the changed scope.",
		)
	}
	return { ...counts, advisories }
}

export function runManifest(
	repoRoot,
	manifest,
	reportRoot,
	{
		runMutation = runStryker,
		readMutationReport = (reportPath) => JSON.parse(fs.readFileSync(reportPath, "utf8")),
	} = {},
) {
	const rows = []
	const advisories = [...(manifest.advisories ?? [])]
	const annotationState = { total: 0, perFile: new Map() }

	for (const packageEntry of manifest.packages) {
		let counts
		const reportPath = path
			.relative(repoRoot, path.join(reportRoot, packageEntry.id, "mutation.html"))
			.replaceAll("\\", "/")
		try {
			const reportDirectory = path.join(reportRoot, packageEntry.id)
			fs.mkdirSync(reportDirectory, { recursive: true })
			if (packageEntry.discoverRelatedTests) {
				packageEntry.testFiles = discoverRelatedTestFiles(repoRoot, packageEntry, reportDirectory)
			}
			const preflightOutput = stripAnsi(runMutation(repoRoot, packageEntry, reportRoot, true))
			const mutantMatch = /Instrumented \d+ source file\(s\) with (\d+) mutant\(s\)/.exec(preflightOutput)
			if (!mutantMatch) throw new Error(`${packageEntry.id} preflight did not report a mutant count`)
			const generatedMutants = Number(mutantMatch[1])
			if (generatedMutants > MAX_MUTANTS) {
				throw new Error(
					`${packageEntry.id} generated ${generatedMutants} mutants in preflight (limit ${MAX_MUTANTS}). ` +
						"Split the PR or obtain a maintainer-reviewed narrow exclusion.",
				)
			}

			if (generatedMutants === 0) {
				rows.push({
					id: packageEntry.id,
					root: packageEntry.root,
					runRoot: packageEntry.runRoot,
					selectors: packageEntry.selectors,
					testFiles: packageEntry.testFiles ?? [],
					reportPath,
					changedLines: packageEntry.changedExecutableLines,
					valid: 0,
					killed: 0,
					timeout: 0,
					survived: 0,
					noCoverage: 0,
					result: "No mutants generated",
				})
				continue
			}

			runMutation(repoRoot, packageEntry, reportRoot, false)
			const jsonReportPath = path.join(reportRoot, packageEntry.id, "mutation.json")
			const report = readMutationReport(jsonReportPath)
			packageEntry.testFiles = testsFromMutationReport(report, packageEntry.testFiles)
			counts = evaluateReport(report, packageEntry)
			for (const annotation of formatAnnotations(
				counts.blocking,
				packageEntry.runRoot ?? packageEntry.root,
				annotationState,
			)) {
				console.log(formatAnnotationCommand(annotation))
			}
			advisories.push(...counts.advisories)
			rows.push({
				id: packageEntry.id,
				root: packageEntry.root,
				runRoot: packageEntry.runRoot,
				selectors: packageEntry.selectors,
				testFiles: packageEntry.testFiles ?? [],
				reportPath,
				changedLines: packageEntry.changedExecutableLines,
				...counts,
				result: counts.blocking.length > 0 || counts.advisories.length > 0 ? "Advisory findings" : "Passed",
			})
		} catch (error) {
			if (error instanceof LaunchError) throw error
			advisories.push(error.message)
			rows.push({
				id: packageEntry.id,
				root: packageEntry.root,
				runRoot: packageEntry.runRoot,
				selectors: packageEntry.selectors,
				testFiles: packageEntry.testFiles ?? [],
				reportPath,
				changedLines: packageEntry.changedExecutableLines,
				valid: counts?.valid ?? 0,
				killed: counts?.killed ?? 0,
				timeout: counts?.timeout ?? 0,
				survived: counts?.survived ?? 0,
				noCoverage: counts?.noCoverage ?? 0,
				blocking: counts?.blocking ?? [],
				result: "Advisory incomplete",
			})
		}
	}

	appendSummary(rows, advisories, manifest, path.join(reportRoot, PR_COMMENT_FILENAME))
	return rows
}

function argument(name) {
	const index = process.argv.indexOf(name)
	return index === -1 ? undefined : process.argv[index + 1]
}

// The workflow passes the open pull requests as JSON of { number, headSha }. gh api --paginate
// emits one array per page, so the map can be a stream of arrays rather than one document; accept
// both shapes. An unparsable map must not change the gate's base, so it degrades to the event base
// instead of throwing.
/**
 * The stacked map arrives either as an inline argument (local runs) or as a file written by the
 * stacked_map job. The file is the CI path on purpose: Linux caps one argument or environment string
 * (MAX_ARG_STRLEN, 128 KiB), so a map past that cap would make the gate step unstartable instead of
 * merely large. A map that cannot be read falls back to the event base, which charges this unit every
 * unmerged ancestor - stricter than the intended measurement, never looser - and says so in the log.
 */
export function readStackedMap(repoRoot, stackedMapArg, stackedMapFile) {
	if (!stackedMapFile) return stackedMapArg ?? ""
	const mapPath = path.resolve(repoRoot, stackedMapFile)
	try {
		return fs.readFileSync(mapPath, "utf8")
	} catch (error) {
		const reason =
			error instanceof Error && error.code === "ENOENT" ? "the artifact was not published" : error.message
		console.warn(
			`::warning title=Stacked unit base::Could not read the stacked map from ${stackedMapFile} (${reason}); measuring against the event base.`,
		)
		return ""
	}
}

export function parseStackedMap(value) {
	if (!value) return []
	// gh api --paginate emits one JSON array per page, so the input is a stream of arrays rather
	// than a single array. Consume the whole stream: if any part of it cannot be parsed, the map
	// is not trustworthy as a whole and the caller must fall back to the event base instead of
	// keeping a partial entry that could select a parent base.
	const text = String(value)
	const entries = []
	let index = 0
	while (index < text.length) {
		while (index < text.length && /[\s,]/.test(text[index])) index += 1
		if (index >= text.length) break
		if (text[index] !== "[") return []
		let depth = 0
		let inString = false
		let end = -1
		for (let i = index; i < text.length; i++) {
			const char = text[i]
			if (inString) {
				if (char === "\\") {
					i += 1
					continue
				}
				if (char === '"') inString = false
				continue
			}
			if (char === '"') {
				inString = true
				continue
			}
			if (char === "[") depth += 1
			else if (char === "]") {
				depth -= 1
				if (depth === 0) {
					end = i
					break
				}
			}
		}
		if (depth !== 0 || end < 0) return []
		let parsed
		try {
			parsed = JSON.parse(text.slice(index, end + 1))
		} catch {
			return []
		}
		if (!Array.isArray(parsed)) return []
		entries.push(
			...parsed.filter((entry) => entry && entry.number && /^[0-9a-f]{40}$/i.test(String(entry.headSha))),
		)
		index = end + 1
	}
	return entries
}

function main() {
	const command = process.argv[2]
	if (command !== "ci")
		throw new Error(
			"Usage: node scripts/stryker-diff.mjs ci --base <sha> --head <sha> [--pr-head <sha>] [--reports <path>] [--stacked-map <json> | --stacked-map-file <path>] [--pr-base-ref <ref>]",
		)

	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
	const baseSha = argument("--base")
	const headSha = argument("--head")
	if (!baseSha || !headSha) throw new Error("--base and --head are required")

	const openPullRequests = parseStackedMap(
		readStackedMap(repoRoot, argument("--stacked-map"), argument("--stacked-map-file")),
	)
	// --pr-head is the pull request head itself. The workflow runs on GitHub's merge commit, whose
	// first parent is the base tip, so the merge commit cannot identify the stacked unit; its second
	// parent can. A plain pull request keeps the merge commit as the diff head; a stacked unit
	// uses its own head, and the working tree is aligned to that head below.
	const prHeadSha = argument("--pr-head") ?? headSha
	// The branch this pull request targets. A stacked parent is only accepted when it targets the same
	// branch, so the parent's own gate and this unit's gate measure against the same base.
	const prBaseRef = argument("--pr-base-ref")
	const invocation = resolveCiInvocation(repoRoot, baseSha, headSha, prHeadSha, openPullRequests, prBaseRef)
	if (invocation.stackedOn)
		console.log(
			`Stacked unit: measured against the head of parent PR #${invocation.stackedOn}, not the event base.`,
		)
	if (invocation.stackedOn && alignExecutionTree(repoRoot, invocation.diffHead)) {
		console.log(
			`Aligned the working tree to the diff head ${invocation.diffHead.slice(0, 12)} so selection, source reads, and mutation run on the same tree.`,
		)
		const driftedManifests = dependencyManifestDrift(repoRoot, headSha, invocation.diffHead)
		if (driftedManifests.length > 0) {
			runReinstallOrSummarize(repoRoot, invocation, driftedManifests)
		}
	}

	const reportRoot = path.resolve(repoRoot, argument("--reports") ?? "reports/mutation")
	const selection = runSelectionOrSummarize(repoRoot, invocation)
	const manifest = {
		...selection,
		baseSha: selection.baseSha ?? invocation.baseSha,
		headSha: selection.headSha ?? invocation.diffHead,
		stackedOn: invocation.stackedOn,
	}
	if (manifest.packages.length === 0) {
		appendSummary([], manifest.advisories, manifest, path.join(reportRoot, PR_COMMENT_FILENAME))
		console.log("No changed executable lines in mutation-tested packages; mutation testing is not applicable.")
		return
	}

	console.log(
		`Mutation-testing ${manifest.packages.length} package(s) from merge base ${manifest.mergeBase.slice(0, 12)}: ` +
			manifest.packages.map((entry) => `${entry.id} (${entry.changedExecutableLines} lines)`).join(", "),
	)
	runManifest(repoRoot, manifest, reportRoot)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main()
	} catch (error) {
		console.error(`Mutation gate failed: ${error.message}`)
		process.exitCode = 1
	}
}
