import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { createRequire } from "node:module"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { performance } from "node:perf_hooks"
import { promisify } from "node:util"

import { execa } from "execa"

import { finalizeCopyReport, PendingMeasurements } from "./fixtures/copy-spike-report.js"
import { classifyCopyObservation } from "./fixtures/copy-spike-outcome.js"
import { WorktreeIncludeService as NativeWorktreeIncludeService } from "../worktree-include.js"
import { CandidateWorktreeIncludeService } from "./fixtures/candidate-worktree-include.js"

const execute = promisify(execFile)
const windows = process.platform === "win32"
const primaryPackage = "spike-a"
type Engine = "native" | "node"
type Scenario = (typeof scenarios)[number]
const scenarios = [
	"ordinary",
	"hardlink",
	"fresh-target",
	"existing-directory",
	"collision",
	"source-link",
	"source-internal-link",
	"source-file-link",
	"dangling-source",
	"destination-link",
	"destination-file-link",
	"nested-destination-link",
	"partial-error",
	"inaccessible",
	"pnpm",
	"small-files",
	"large-files",
	"nested-tree",
] as const
interface Entry {
	path: string
	kind: string
	bytes?: number
	link?: string
	hash?: string
	hardlinkCount?: number
}
interface Outcome {
	scenario: Scenario
	engine: Engine
	status: "copied" | "error" | "unsafe" | "unsupported" | "unsettled"
	elapsedMs: number[]
	unfilteredNodeMs?: number[]
	manifest: Entry[]
	error?: string
	outsideChanged: boolean | null
	primaryModulePath?: string
	primaryModuleInsideTarget?: boolean
	moduleResolvedInsideTarget?: boolean
	sourceIndependent?: boolean
	probePath?: string
	serviceReportedSuccess?: boolean
	boundary?: string
	probeError?: string
	workflowError?: string
	selectedBranch?: string
	complete?: boolean
	timedOut?: boolean
	sourceManifest?: Entry[]
}
const outcomes: Outcome[] = []
const pendingMeasurements = new PendingMeasurements<Pick<Outcome, "scenario" | "engine"> & { boundary: string }>()
let temporary: string

// File and directory hashes prove completeness. Link semantics are measured separately.
function containsSourceEntries(source: Entry[], output: Entry[]): boolean {
	return source.every((entry) =>
		output.some(
			(actual) =>
				actual.path === entry.path &&
				(entry.kind === "link" || (actual.kind === entry.kind && actual.hash === entry.hash)),
		),
	)
}

async function manifest(root: string, relative = ""): Promise<Entry[]> {
	const entries: Entry[] = []
	if (!relative) {
		const stat = await fs.lstat(root).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error
			return undefined
		})
		if (!stat) return entries
		if (stat.isSymbolicLink()) return [{ path: ".", kind: "link", link: await fs.readlink(root) }]
	}
	const names = await fs.readdir(path.join(root, relative)).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error
		return []
	})
	for (const name of names.sort()) {
		const child = path.join(relative, name)
		const full = path.join(root, child)
		const stat = await fs.lstat(full)
		if (stat.isSymbolicLink()) entries.push({ path: child, kind: "link", link: await fs.readlink(full) })
		else if (stat.isDirectory()) {
			entries.push({ path: child, kind: "directory" })
			entries.push(...(await manifest(root, child)))
		} else
			entries.push({
				path: child,
				kind: "file",
				bytes: stat.size,
				hardlinkCount: stat.nlink,
				hash: await fs
					.readFile(full)
					.then((contents) => createHash("sha256").update(contents).digest("hex"))
					.catch((error: NodeJS.ErrnoException) => {
						if (error.code !== "EACCES") throw error
						return "unreadable:EACCES"
					}),
			})
	}
	return entries
}

async function outsideSnapshot(root: string) {
	return (await manifest(root)).filter(
		(entry) => entry.path !== "target" && !entry.path.startsWith("target" + path.sep),
	)
}

async function checkDestination(destination: string) {
	const stat = await fs.lstat(destination).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error
		return undefined
	})
	if (stat?.isSymbolicLink()) throw new Error("Destination link")
	return stat
}

// Raw engine options match the proposal at 54bbb6619d9a. Timing omits progress polling.
async function copy(engine: Engine, source: string, destination: string) {
	if (engine === "node") {
		await checkDestination(path.dirname(destination))
		const target = await checkDestination(destination)
		const directoryTarget =
			!windows && target?.isDirectory() ? path.join(destination, path.basename(source)) : destination
		await fs.cp(source, directoryTarget, {
			recursive: true,
			verbatimSymlinks: true,
			filter: async (_source, target) => {
				await checkDestination(target)
				return true
			},
		})
		return
	}
	// Native arguments match copyDirectoryWithProgress at base 18e05e1337c7.
	const command = windows ? "robocopy" : "cp"
	const args = windows
		? [source, destination, "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NC", "/NS", "/NP"]
		: ["-r", "--", source, destination]
	try {
		await execute(command, args, { timeout: 10_000, windowsHide: true })
	} catch (error) {
		if (windows && error instanceof Error && "code" in error && typeof error.code === "number" && error.code < 8)
			return
		throw error
	}
}

async function fixture(root: string, scenario: Scenario) {
	const source = path.join(root, "source")
	const destination = path.join(root, "target")
	const outside = path.join(root, "outside")
	await fs.mkdir(source, { recursive: true })
	await fs.mkdir(destination)
	await fs.mkdir(outside)
	await fs.writeFile(path.join(outside, "data"), "original")
	await fs.writeFile(path.join(source, "data"), "copied")
	const linkType = windows ? "junction" : "dir"
	if (scenario === "hardlink") await fs.link(path.join(source, "data"), path.join(source, "hardlinked"))
	if (scenario === "fresh-target") await fs.rm(destination, { recursive: true })
	if (scenario === "source-file-link")
		await fs.symlink(path.join(outside, "data"), path.join(source, "linked"), "file")
	if (scenario === "destination-file-link") {
		await fs.mkdir(path.join(destination, "source"))
		await fs.symlink(path.join(outside, "data"), path.join(destination, "data"), "file")
		await fs.symlink(path.join(outside, "data"), path.join(destination, "source", "data"), "file")
	}
	if (scenario === "existing-directory") await fs.mkdir(path.join(destination, "source"))
	if (scenario === "collision") {
		const copied = windows ? destination : path.join(destination, path.basename(source))
		await fs.mkdir(copied, { recursive: true })
		await fs.writeFile(path.join(copied, "data"), "old")
	}
	if (scenario === "source-internal-link") {
		await fs.mkdir(path.join(source, "link-target"))
		await fs.writeFile(path.join(source, "link-target", "data"), "inside source")
		await fs.symlink(path.join(source, "link-target"), path.join(source, "linked"), linkType)
	}
	if (scenario === "source-link") await fs.symlink(outside, path.join(source, "linked"), linkType)
	if (scenario === "dangling-source")
		await fs.symlink(path.join(root, "missing"), path.join(source, "linked"), linkType)
	if (scenario === "destination-link") {
		await fs.rm(destination, { recursive: true })
		await fs.symlink(outside, destination, linkType)
	}
	if (scenario === "nested-destination-link" || scenario === "partial-error") {
		await fs.mkdir(path.join(source, "child"))
		await fs.writeFile(path.join(source, "child", "data"), "overwrite")
		if (scenario === "nested-destination-link") {
			// POSIX native cp nests into an existing directory; Node uses exact target placement.
			await fs.mkdir(path.join(destination, "source"))
			await fs.symlink(outside, path.join(destination, "source", "child"), linkType)
			await fs.symlink(outside, path.join(destination, "child"), linkType)
		} else {
			await fs.writeFile(path.join(destination, "child"), "collision")
			await fs.mkdir(path.join(destination, "source"))
			await fs.writeFile(path.join(destination, "source", "child"), "collision")
		}
	}
	if (scenario === "inaccessible") await fs.chmod(path.join(source, "data"), 0)
	if (scenario === "small-files")
		for (let index = 0; index < 200; index++) await fs.writeFile(path.join(source, `small-${index}`), "small")
	if (scenario === "large-files")
		for (let index = 0; index < 3; index++)
			await fs.writeFile(path.join(source, `large-${index}`), Buffer.alloc(2 * 1024 * 1024, index))
	if (scenario === "nested-tree") {
		for (let directory = 0; directory < 10; directory++) {
			const nested = path.join(source, "packages", `package-${directory}`, "lib")
			await fs.mkdir(nested, { recursive: true })
			for (let index = 0; index < 50; index++)
				await fs.writeFile(path.join(nested, `file-${index}`), Buffer.alloc(1024, index))
		}
	}
	if (scenario === "pnpm") {
		await fs.writeFile(
			path.join(source, "package.json"),
			JSON.stringify({
				private: true,
				dependencies: { "spike-a": "workspace:*", "spike-bin": "file:fixture-packages/spike-bin" },
			}),
		)
		await fs.writeFile(path.join(source, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
		for (const name of ["spike-a", "spike-b"]) {
			const directory = path.join(source, "packages", name)
			await fs.mkdir(directory, { recursive: true })
			await fs.writeFile(
				path.join(directory, "package.json"),
				JSON.stringify({
					name,
					version: "1.0.0",
					main: "index.js",
					...(name === "spike-a" ? { dependencies: { "spike-b": "workspace:*" } } : {}),
				}),
			)
			await fs.writeFile(
				path.join(directory, "index.js"),
				name === "spike-a" ? 'module.exports = require("spike-b")' : 'module.exports = "independent"',
			)
		}
		const binaryPackage = path.join(source, "fixture-packages", "spike-bin")
		await fs.mkdir(binaryPackage, { recursive: true })
		await fs.writeFile(
			path.join(binaryPackage, "package.json"),
			JSON.stringify({ name: "spike-bin", version: "1.0.0", bin: { "spike-bin": "cli.js" } }),
		)
		await fs.writeFile(path.join(binaryPackage, "cli.js"), '#!/usr/bin/env node\nconsole.log("spike-bin")\n')
		await fs.chmod(path.join(binaryPackage, "cli.js"), 0o755)
		await execa("pnpm", ["install", "--offline", "--ignore-scripts"], {
			cwd: source,
			timeout: 30_000,
			env: { CI: "true" },
		})
	}
	return { source, destination, outside }
}

describe.sequential("worktree copy engine measurement spike", () => {
	beforeAll(async () => {
		temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zoo-copy-spike-")))
	})
	afterAll(async () => {
		const output = path.join(process.cwd(), "test-results", "worktree-copy-spike")
		const busy = pendingMeasurements.snapshot()
		const unsettled: Outcome[] = busy.map((key) => ({
			...key,
			status: "unsettled",
			elapsedMs: [],
			manifest: [],
			outsideChanged: null,
			error: "Test body has not settled; fixture retained and final report frozen",
		}))
		await finalizeCopyReport(
			outcomes,
			unsettled,
			async (outcomes) => {
				await fs.mkdir(output, { recursive: true })
				await fs.writeFile(
					path.join(output, `${process.platform}.json`),
					JSON.stringify(
						{
							platform: process.platform,
							node: process.version,
							architecture: process.arch,
							retainedFixtureRoot: busy.length ? temporary : undefined,
							base: "18e05e1337c7aa9e08604f5694e465c5d8b61fa7",
							candidate: "54bbb6619d9ae37d78752ab8beb5837982db9d0e",
							note: "Raw engine timings omit production progress polling. Native baseline has no new destination guards; option A guard overhead is not measured. No production engine recommendation is implied.",
							outcomes,
						},
						null,
						2,
					),
				)
				const table = [
					"# Copy engine spike",
					"",
					`Platform: ${process.platform}; Node: ${process.version}. Raw-engine timings exclude progress polling; public-service timings include it.`,
					"",
					"| Scenario | Boundary | Engine | Outcome | Observed files | Observed bytes | Timings ms | Unfiltered Node ms | Source independent |",
					"| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
					...outcomes.map(
						(item) =>
							`| ${item.scenario} | ${item.boundary ?? "raw-engine"} | ${item.engine} | ${item.status} | ${item.manifest.filter((entry) => entry.kind === "file").length} | ${item.manifest.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0)} | ${item.elapsedMs.map((value) => value.toFixed(2)).join(", ")} | ${item.unfilteredNodeMs?.map((value) => value.toFixed(2)).join(", ") ?? "not measured"} | ${item.sourceIndependent ?? "not measured"} |`,
					),
					"",
					"## Workspace dependency results",
					"",
					"File copy and usable dependency resolution are separate results. Recorded copy rows can share labels with unsettled body markers. A copied row does not mean that later checks finished.",
					"",
					"| Boundary | Engine | Outcome | Primary inside target | Graph inside target | Write probe independent | Selected branch | Workflow error |",
					"| --- | --- | --- | --- | --- | --- | --- | --- |",
					...outcomes
						.filter((item) => item.scenario === "pnpm")
						.map(
							(item) =>
								`| ${item.boundary ?? "whole-project engine"} | ${item.engine} | ${item.status} | ${item.primaryModuleInsideTarget ?? "not measured"} | ${item.moduleResolvedInsideTarget ?? "not measured"} | ${item.sourceIndependent ?? "not measured"} | ${item.selectedBranch ?? "not measured"} | ${item.workflowError?.split("\n")[0] ?? "not recorded"} |`,
						),
					"",
					"## Diagnostics",
					"",
					"| Scenario | Boundary | Engine | Copy or pending detail | Workflow error | Probe error |",
					"| --- | --- | --- | --- | --- | --- |",
					...outcomes
						.filter((item) => item.error || item.workflowError || item.probeError)
						.map(
							(item) =>
								`| ${item.scenario} | ${item.boundary ?? "raw-engine"} | ${item.engine} | ${item.error?.split("\n")[0] ?? "not recorded"} | ${item.workflowError?.split("\n")[0] ?? "not recorded"} | ${item.probeError?.split("\n")[0] ?? "not recorded"} |`,
						),
					"",
					busy.length
						? `Unsettled work retains fixture: ${temporary}`
						: "All test bodies settled before report output.",
					"",
					"The copy-phase outside-tree check runs before the separate write probe. Each probe uses disposable files. See JSON for its path, manifests, errors and capability limits. No engine selection is made by this report.",
				]
				await fs.writeFile(path.join(output, `${process.platform}.md`), table.join("\n") + "\n")
				const rendered = (await fs.readFile(path.join(output, `${process.platform}.md`), "utf8")).split("\n")
				for (const [index, row] of rendered.entries()) {
					if (row.startsWith("| ---"))
						expect(row.split("|").length).toBe(rendered[index - 1]!.split("|").length)
				}
			},
			async () => fs.rm(temporary, { recursive: true, force: true }),
		)
	}, 60_000)

	it.each(scenarios)(
		"records native and Node outcomes for %s",
		async (scenario) =>
			pendingMeasurements.run({ scenario, engine: "native", boundary: "raw-engine" }, async (update) => {
				const repetitions = ["small-files", "large-files", "nested-tree"].includes(scenario) ? 4 : 1
				const samples: Record<Engine, number[]> = { native: [], node: [] }
				const unfilteredSamples: number[] = []
				const controlFailures: unknown[] = []
				for (let iteration = 0; iteration < repetitions; iteration++) {
					const engines: Engine[] =
						(iteration + scenarios.indexOf(scenario)) % 2 ? ["node", "native"] : ["native", "node"]
					for (const engine of engines) {
						update({ scenario, engine, boundary: "raw-engine" })
						const timings = samples[engine]
						const root = path.join(temporary, `${scenario}-${engine}-${iteration}`)
						await fs.mkdir(root)
						const result: Outcome = {
							scenario,
							engine,
							status: "error",
							elapsedMs: timings,
							manifest: [],
							outsideChanged: false,
						}
						let setup: Awaited<ReturnType<typeof fixture>>
						try {
							setup = await fixture(root, scenario)
						} catch (error) {
							if (
								error instanceof Error &&
								"code" in error &&
								["source-file-link", "destination-file-link"].includes(scenario) &&
								["EPERM", "ENOTSUP"].includes(String(error.code))
							) {
								outcomes.push({ ...result, status: "unsupported", error: error.message })
								continue
							}
							throw error
						}
						if (scenario === "inaccessible" && (windows || process.getuid?.() === 0)) {
							outcomes.push({
								...result,
								status: "unsupported",
								error: "POSIX permission denial is unavailable for this identity/platform",
							})
							continue
						}

						const beforeOutside = await outsideSnapshot(root)
						result.sourceManifest = await manifest(setup.source)
						const targetStat = await fs.lstat(setup.destination).catch(() => undefined)
						const copied =
							!windows && targetStat?.isDirectory()
								? path.join(setup.destination, path.basename(setup.source))
								: setup.destination
						const measureUnfiltered = async () => {
							update({ scenario, engine: "node", boundary: "unfiltered-control" })
							try {
								const target = path.join(temporary, `${scenario}-unfiltered-control-${iteration}`)
								const started = performance.now()
								await fs.cp(setup.source, target, { recursive: true, verbatimSymlinks: true })
								if (iteration > 0) unfilteredSamples.push(performance.now() - started)
								await fs.rm(target, { recursive: true })
							} catch (error) {
								controlFailures.push(error)
								outcomes.push({
									scenario,
									engine: "node",
									boundary: "unfiltered-control",
									status: "error",
									elapsedMs: [],
									manifest: [],
									outsideChanged: null,
									error: error instanceof Error ? error.message : String(error),
								})
							} finally {
								update({ scenario, engine, boundary: "raw-engine" })
							}
						}
						const nodeControl = engine === "node" && repetitions > 1
						if (nodeControl && iteration % 2 === 1) await measureUnfiltered()
						const start = performance.now()
						try {
							await copy(engine, setup.source, setup.destination)
							result.status = "copied"
						} catch (error) {
							result.error = error instanceof Error ? error.message : String(error)
							result.timedOut = error instanceof Error && "killed" in error && error.killed === true
						}
						if (repetitions === 1 || iteration > 0) timings.push(performance.now() - start)
						if (nodeControl && iteration % 2 === 0) await measureUnfiltered()
						if (nodeControl) result.unfilteredNodeMs = unfilteredSamples
						result.outsideChanged =
							JSON.stringify(await outsideSnapshot(root)) !== JSON.stringify(beforeOutside)
						result.manifest = await manifest(copied)
						result.complete = containsSourceEntries(result.sourceManifest, result.manifest)
						if (!result.complete && !result.error)
							result.error = "Output does not contain every source file and directory"
						result.status = classifyCopyObservation({
							supported: true,
							outsideChanged: result.outsideChanged === true,
							error: !!result.error,
							complete: result.complete,
						})
						if (
							["source-link", "source-file-link", "source-internal-link"].includes(scenario) &&
							result.status === "copied"
						) {
							try {
								const originalPath =
									scenario === "source-internal-link"
										? path.join(setup.source, "link-target", "data")
										: path.join(setup.outside, "data")
								const originalContent = await fs.readFile(originalPath, "utf8")
								const probe = scenario === "source-file-link" ? "linked" : path.join("linked", "data")
								result.probePath = probe
								const handle = await fs.open(path.join(copied, probe), "r+")
								try {
									await handle.writeFile("edit through copied link")
								} finally {
									await handle.close()
								}
								result.sourceIndependent = (await fs.readFile(originalPath, "utf8")) === originalContent
							} catch (error) {
								result.probeError = error instanceof Error ? error.message : String(error)
							}
						}
						if (scenario === "hardlink" && result.status === "copied") {
							result.probePath = "hardlinked"
							await fs.writeFile(path.join(copied, "hardlinked"), "edited copy")
							result.sourceIndependent =
								(await fs.readFile(path.join(setup.source, "data"), "utf8")) === "copied"
						}
						if (scenario === "pnpm" && result.status === "copied") {
							const require = createRequire(path.join(copied, "package.json"))
							try {
								const resolved = require.resolve(primaryPackage)
								result.primaryModulePath = await fs.realpath(resolved)
								const realTarget = await fs.realpath(copied)
								const inside = (file: string) => {
									const relative = path.relative(realTarget, file)
									return (
										relative !== ".." &&
										!relative.startsWith(".." + path.sep) &&
										!path.isAbsolute(relative)
									)
								}
								result.primaryModuleInsideTarget = inside(await fs.realpath(resolved))
								const nestedRequire = createRequire(resolved)
								const nested = nestedRequire.resolve("spike-b")
								result.moduleResolvedInsideTarget =
									inside(await fs.realpath(resolved)) && inside(await fs.realpath(nested))
								expect(require(primaryPackage)).toBe("independent")
								const binary = path.join(
									copied,
									"node_modules",
									".bin",
									windows ? "spike-bin.cmd" : "spike-bin",
								)
								const binaryResult = await execa(binary, [], {
									cwd: copied,
									env: { PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH },
								})
								expect(binaryResult.stdout).toBe("spike-bin")
								result.probePath = path.join(
									"node_modules",
									"spike-a",
									"node_modules",
									"spike-b",
									"index.js",
								)
								await fs.writeFile(path.join(copied, result.probePath), 'module.exports = "edited"')
								result.sourceIndependent =
									(await fs.readFile(
										path.join(setup.source, "packages", "spike-b", "index.js"),
										"utf8",
									)) === 'module.exports = "independent"'
							} catch (error) {
								result.workflowError = error instanceof Error ? error.message : String(error)
							}
						}
						try {
							if (scenario === "hardlink") expect(result.sourceIndependent).toBe(true)
							if (scenario === "pnpm") {
								if (windows) {
									// Junction compatibility is an observation, not a harness failure.
									expect(
										typeof result.moduleResolvedInsideTarget === "boolean" ||
											!!result.workflowError ||
											!!result.error,
									).toBe(true)
									expect(
										typeof result.sourceIndependent === "boolean" ||
											!!result.workflowError ||
											!!result.error,
									).toBe(true)
								} else {
									expect(result.workflowError).toBeUndefined()
									expect(result.moduleResolvedInsideTarget).toBe(true)
									expect(result.sourceIndependent).toBe(true)
								}
							}

							if (engine === "node") expect(result.outsideChanged).toBe(false)
							if (
								[
									"ordinary",
									"fresh-target",
									"existing-directory",
									"collision",
									"small-files",
									"large-files",
									"nested-tree",
									"pnpm",
								].includes(scenario)
							)
								if (!(windows && scenario === "pnpm")) expect(result.status).toBe("copied")
						} catch (error) {
							outcomes.push(result)
							throw error
						}
						if (iteration === repetitions - 1) outcomes.push(result)
					}
				}
				if (controlFailures.length)
					throw new AggregateError(controlFailures, "Unfiltered timing control failed")
			}),
		120_000,
	)

	it.each(["root", "directory", "nested-file", "partial", "regular-merge"] as const)(
		"checks candidate public copy boundary for %s",
		async (kind) => {
			const scenario: Scenario =
				kind === "regular-merge"
					? "ordinary"
					: kind === "partial"
						? "partial-error"
						: kind === "root"
							? "destination-link"
							: "nested-destination-link"
			return pendingMeasurements.run({ scenario, engine: "node", boundary: `candidate-${kind}` }, async () => {
				const root = path.join(temporary, `candidate-${kind}`)
				await fs.mkdir(root)
				const { source, destination, outside } = await fixture(root, "ordinary")
				await fs.writeFile(path.join(source, ".worktreeinclude"), "included")
				await fs.writeFile(path.join(source, ".gitignore"), "included")
				if (kind === "partial") {
					await fs.writeFile(path.join(source, "a-success"), "copied before the failed item")
					await fs.writeFile(path.join(source, ".worktreeinclude"), "a-success\nincluded")
					await fs.writeFile(path.join(source, ".gitignore"), "a-success\nincluded")
				}
				const included = path.join(source, "included")
				await fs.mkdir(included)
				await fs.writeFile(path.join(included, "a-success"), "copied first")
				await fs.mkdir(path.join(included, "z-nested"))
				await fs.writeFile(path.join(included, "z-nested", "data"), "new")
				const target = path.join(destination, "included")
				let effective = target
				if (kind === "root") {
					await fs.rm(destination, { recursive: true })
					await fs.symlink(outside, destination, windows ? "junction" : "dir")
				} else if (kind === "directory") {
					await fs.symlink(outside, target, windows ? "junction" : "dir")
				} else {
					effective = windows ? target : path.join(target, "included")
					await fs.mkdir(path.join(effective, "z-nested"), { recursive: true })
					if (kind === "partial") {
						await fs.rm(path.join(effective, "z-nested"), { recursive: true })
						await fs.writeFile(path.join(effective, "z-nested"), "collision")
					} else if (kind === "regular-merge") {
						await fs.writeFile(path.join(effective, "z-nested", "data"), "old")
					} else {
						try {
							await fs.symlink(
								path.join(outside, "data"),
								path.join(effective, "z-nested", "data"),
								"file",
							)
						} catch (error) {
							if (windows && error instanceof Error && "code" in error && error.code === "EPERM") {
								outcomes.push({
									scenario,
									boundary: `candidate-${kind}`,
									engine: "node",
									status: "unsupported",
									elapsedMs: [],
									manifest: [],
									outsideChanged: false,
									error: "File link privilege unavailable at the public boundary",
								})
								return
							}
							throw error
						}
					}
				}
				const before = await outsideSnapshot(root)
				const reported = await new CandidateWorktreeIncludeService().copyWorktreeIncludeFiles(
					source,
					destination,
				)
				const outsideChanged = JSON.stringify(await outsideSnapshot(root)) !== JSON.stringify(before)
				const output = await manifest(destination)
				const complete = containsSourceEntries(await manifest(included), await manifest(effective))
				outcomes.push({
					boundary: `candidate-${kind}`,
					scenario,
					engine: "node",
					status: classifyCopyObservation({
						supported: true,
						outsideChanged,
						error: !reported.includes("included"),
						complete,
					}),
					complete,
					elapsedMs: [],
					manifest: output,
					outsideChanged,
					serviceReportedSuccess: reported.includes("included"),
				})
				expect(reported).toEqual(
					kind === "regular-merge" ? ["included"] : kind === "partial" ? ["a-success"] : [],
				)
				expect(outsideChanged).toBe(false)
				if (kind === "regular-merge") {
					expect(complete).toBe(true)
					expect(await fs.readFile(path.join(effective, "z-nested", "data"), "utf8")).toBe("new")
				}
				if (kind === "partial")
					expect(await fs.readFile(path.join(destination, "a-success"), "utf8")).toBe(
						"copied before the failed item",
					)
			})
		},
		30_000,
	)

	it("preserves a source link target through the candidate service", async () =>
		pendingMeasurements.run(
			{ scenario: "source-file-link", engine: "node", boundary: "candidate-source-link" },
			async () => {
				const root = path.join(temporary, "candidate-source-link")
				await fs.mkdir(root)
				const { source, destination } = await fixture(root, "ordinary")
				await fs.writeFile(path.join(source, ".worktreeinclude"), "included")
				await fs.writeFile(path.join(source, ".gitignore"), "included")
				await fs.mkdir(path.join(source, "included"))
				await fs.writeFile(path.join(source, "included", "data"), "contents")
				await fs
					.symlink("data", path.join(source, "included", "linked"), "file")
					.catch((error: NodeJS.ErrnoException) => {
						if (!(windows && error.code === "EPERM")) throw error
					})
				const hasLink = await fs
					.lstat(path.join(source, "included", "linked"))
					.then(() => true)
					.catch(() => false)
				if (!hasLink) {
					outcomes.push({
						scenario: "source-file-link",
						boundary: "candidate-source-link",
						engine: "node",
						status: "unsupported",
						elapsedMs: [],
						manifest: [],
						outsideChanged: false,
						error: "File link privilege unavailable at the public boundary",
					})
					return
				}
				const reported = await new CandidateWorktreeIncludeService().copyWorktreeIncludeFiles(
					source,
					destination,
				)
				expect(reported).toContain("included")
				expect(await fs.readlink(path.join(destination, "included", "linked"))).toBe("data")
			},
		))
	it.each(["native", "node"] as const)(
		"measures %s node_modules-only copying into a tracked workspace checkout",
		async (engine) =>
			pendingMeasurements.run({ scenario: "pnpm", engine, boundary: "node-modules-only-worktree" }, async () => {
				const root = path.join(temporary, `pnpm-worktree-${engine}`)
				await fs.mkdir(root)
				const { source, destination } = await fixture(root, "pnpm")
				const sourceModule = path.join(source, "packages", primaryPackage, "index.js")
				const sourceText = 'module.exports = { branch: "source", value: require("spike-b") }'
				await fs.writeFile(sourceModule, sourceText)
				for (const folder of ["packages", "fixture-packages"]) {
					await fs.cp(path.join(source, folder), path.join(destination, folder), {
						recursive: true,
						filter: (file) => !path.relative(source, file).split(path.sep).includes("node_modules"),
					})
				}
				await fs.copyFile(path.join(source, "package.json"), path.join(destination, "package.json"))
				await fs.writeFile(
					path.join(destination, "packages", primaryPackage, "index.js"),
					sourceText.replace('"source"', '"target"'),
				)
				await fs.writeFile(path.join(source, ".worktreeinclude"), "node_modules")
				await fs.writeFile(path.join(source, ".gitignore"), "node_modules")
				const service =
					engine === "native" ? new NativeWorktreeIncludeService() : new CandidateWorktreeIncludeService()
				const sourceManifest = await manifest(path.join(source, "node_modules"))
				const before = await outsideSnapshot(root)
				const started = performance.now()
				let reported: string[] = []
				let copyError: string | undefined
				try {
					reported = await service.copyWorktreeIncludeFiles(source, destination)
				} catch (error) {
					copyError = error instanceof Error ? error.message : String(error)
				}
				const result: Outcome = {
					scenario: "pnpm",
					engine,
					boundary: "node-modules-only-worktree",
					status: reported.includes("node_modules") ? "copied" : "error",
					elapsedMs: [performance.now() - started],
					manifest: await manifest(path.join(destination, "node_modules")),
					sourceManifest,
					outsideChanged: JSON.stringify(await outsideSnapshot(root)) !== JSON.stringify(before),
					serviceReportedSuccess: reported.includes("node_modules"),
					error: copyError,
				}
				result.complete = containsSourceEntries(sourceManifest, result.manifest)
				result.status = classifyCopyObservation({
					supported: true,
					outsideChanged: result.outsideChanged === true,
					error: !!copyError || !result.serviceReportedSuccess,
					complete: result.complete,
				})
				outcomes.push(result)
				const load = createRequire(path.join(destination, "package.json"))
				const actualRoot = await fs.realpath(destination)
				const inside = (file: string) => {
					const relative = path.relative(actualRoot, file)
					return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
				}
				try {
					const primary = await fs.realpath(load.resolve(primaryPackage))
					result.primaryModulePath = primary
					result.primaryModuleInsideTarget = inside(primary)
					const nested = createRequire(primary).resolve("spike-b")
					result.moduleResolvedInsideTarget =
						inside(await fs.realpath(primary)) && inside(await fs.realpath(nested))
					const value: unknown = load(primaryPackage)
					if (value && typeof value === "object" && "branch" in value && typeof value.branch === "string")
						result.selectedBranch = value.branch
				} catch (error) {
					result.moduleResolvedInsideTarget = false
					result.workflowError = error instanceof Error ? error.message : String(error)
				}
				try {
					const probe = path.join("node_modules", primaryPackage, "index.js")
					const handle = await fs.open(path.join(destination, probe), "r+")
					try {
						result.probePath = probe
						await handle.truncate(0)
						await handle.writeFile("// edit through copied package link")
					} finally {
						await handle.close()
					}
					result.sourceIndependent = (await fs.readFile(sourceModule, "utf8")) === sourceText
				} catch (error) {
					result.probeError = error instanceof Error ? error.message : String(error)
				}
				// Compatibility failures are measured; the harness must collect each observation.
				expect(typeof result.moduleResolvedInsideTarget === "boolean" || !!result.workflowError).toBe(true)
				expect(typeof result.sourceIndependent === "boolean" || !!result.probeError).toBe(true)
				if (engine === "node") expect(result.outsideChanged).toBe(false)
				if (!windows) expect(result.status).toBe("copied")
			}),
		60_000,
	)
})
