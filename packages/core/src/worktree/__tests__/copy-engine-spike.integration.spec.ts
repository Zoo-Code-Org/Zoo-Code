import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { createRequire } from "node:module"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { performance } from "node:perf_hooks"
import { promisify } from "node:util"

import { execa } from "execa"

import { WorktreeIncludeService } from "../worktree-include.js"

const execute = promisify(execFile)
const windows = process.platform === "win32"
type Engine = "native" | "node"
type Scenario = (typeof scenarios)[number]
const scenarios = [
	"ordinary",
	"fresh-target",
	"existing-directory",
	"collision",
	"source-link",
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
] as const
interface Entry {
	path: string
	kind: string
	bytes?: number
	link?: string
	hash?: string
}
interface Outcome {
	scenario: Scenario
	engine: Engine
	status: "copied" | "error" | "unsafe" | "unsupported"
	elapsedMs: number[]
	manifest: Entry[]
	error?: string
	outsideChanged: boolean
	moduleResolvedInsideTarget?: boolean
	sourceIndependent?: boolean
	serviceReportedSuccess?: boolean
}
const outcomes: Outcome[] = []
let temporary: string

async function manifest(root: string, relative = ""): Promise<Entry[]> {
	const entries: Entry[] = []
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
				hash: createHash("sha256")
					.update(await fs.readFile(full))
					.digest("hex"),
			})
	}
	return entries
}

async function checkDestination(destination: string) {
	const stat = await fs.lstat(destination).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error
		return undefined
	})
	if (stat?.isSymbolicLink()) throw new Error("Destination link")
}

// Raw engine options match the proposal at 54bbb6619d9a. Timing omits progress polling.
async function copy(engine: Engine, source: string, destination: string) {
	if (engine === "node") {
		await fs.cp(source, destination, {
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
	if (scenario === "fresh-target") await fs.rm(destination, { recursive: true })
	if (scenario === "source-file-link")
		await fs.symlink(path.join(outside, "data"), path.join(source, "linked"), "file")
	if (scenario === "destination-file-link") {
		await fs.mkdir(path.join(destination, "source"))
		await fs.symlink(path.join(outside, "data"), path.join(destination, "data"), "file")
		await fs.symlink(path.join(outside, "data"), path.join(destination, "source", "data"), "file")
	}
	if (scenario === "existing-directory") await fs.mkdir(path.join(destination, "source"))
	if (scenario === "collision") await fs.writeFile(path.join(destination, "data"), "old")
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
	if (scenario === "pnpm") {
		await fs.writeFile(
			path.join(source, "package.json"),
			JSON.stringify({ private: true, dependencies: { "spike-a": "workspace:*" } }),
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
		temporary = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-copy-spike-"))
	})
	afterAll(async () => {
		const output = path.join(process.cwd(), "test-results", "worktree-copy-spike")
		await fs.mkdir(output, { recursive: true })
		await fs.writeFile(
			path.join(output, `${process.platform}.json`),
			JSON.stringify(
				{
					platform: process.platform,
					node: process.version,
					architecture: process.arch,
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
			`Platform: ${process.platform}; Node: ${process.version}. Timings exclude progress polling.`,
			"",
			"| Scenario | Engine | Outcome | Files | Bytes | Timings ms | Source independent |",
			"| --- | --- | --- | --- | --- | --- | --- |",
			...outcomes.map(
				(item) =>
					`| ${item.scenario} | ${item.engine} | ${item.status} | ${item.manifest.filter((entry) => entry.kind === "file").length} | ${item.manifest.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0)} | ${item.elapsedMs.map((value) => value.toFixed(2)).join(", ")} | ${item.sourceIndependent ?? "not measured"} |`,
			),
			"",
			"See JSON for manifests, errors and unsupported capabilities. No engine selection is made by this report.",
		]
		await fs.writeFile(path.join(output, `${process.platform}.md`), table.join("\n") + "\n")
		await fs.rm(temporary, { recursive: true, force: true })
	})

	it.each(scenarios)(
		"records native and Node outcomes for %s",
		async (scenario) => {
			for (const engine of ["native", "node"] as const) {
				const timings: number[] = []
				// Warm-up plus three measurements for performance scenarios; one observation otherwise.
				const repetitions = scenario === "small-files" || scenario === "large-files" ? 4 : 1
				for (let iteration = 0; iteration < repetitions; iteration++) {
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
					const beforeOutside = await manifest(setup.outside)
					const start = performance.now()
					try {
						await copy(engine, setup.source, setup.destination)
						result.status = "copied"
					} catch (error) {
						result.error = error instanceof Error ? error.message : String(error)
					}
					if (repetitions === 1 || iteration > 0) timings.push(performance.now() - start)
					result.outsideChanged =
						JSON.stringify(await manifest(setup.outside)) !== JSON.stringify(beforeOutside)
					if (result.outsideChanged) result.status = "unsafe"
					result.manifest = await manifest(setup.destination)
					if (["source-link", "source-file-link"].includes(scenario) && result.status === "copied") {
						const copied =
							engine === "native" && !windows ? path.join(setup.destination, "source") : setup.destination
						const resolved = await fs.realpath(path.join(copied, "linked"))
						result.sourceIndependent = resolved.startsWith(setup.destination + path.sep)
					}
					if (scenario === "pnpm" && result.status === "copied") {
						const copied =
							engine === "native" && !windows ? path.join(setup.destination, "source") : setup.destination
						const require = createRequire(path.join(copied, "package.json"))
						try {
							const resolved = require.resolve("spike-a")
							result.moduleResolvedInsideTarget = resolved.startsWith(copied + path.sep)
							expect(require("spike-a")).toBe("independent")
							await fs.writeFile(
								path.join(copied, "packages", "spike-b", "index.js"),
								'module.exports = "edited"',
							)
							result.sourceIndependent =
								(await fs.readFile(
									path.join(setup.source, "packages", "spike-b", "index.js"),
									"utf8",
								)) === 'module.exports = "independent"'
						} catch (error) {
							result.status = "error"
							result.error = error instanceof Error ? error.message : String(error)
						}
					}
					if (iteration === repetitions - 1) outcomes.push(result)
					if (engine === "node") expect(result.outsideChanged).toBe(false)
					if (
						[
							"ordinary",
							"fresh-target",
							"existing-directory",
							"collision",
							"small-files",
							"large-files",
							"pnpm",
						].includes(scenario)
					)
						expect(result.status).toBe("copied")
				}
			}
		},
		120_000,
	)

	it("records public service failure without claiming a complete copy", async () => {
		const root = path.join(temporary, "public-service")
		await fs.mkdir(root)
		const { source, destination, outside } = await fixture(root, "nested-destination-link")
		await fs.writeFile(path.join(source, ".worktreeinclude"), "child")
		await fs.writeFile(path.join(source, ".gitignore"), "child")
		const reported = await new WorktreeIncludeService().copyWorktreeIncludeFiles(source, destination)
		const outsideChanged = (await fs.readFile(path.join(outside, "data"), "utf8")) !== "original"
		outcomes.push({
			scenario: "nested-destination-link",
			engine: "node",
			status: outsideChanged ? "unsafe" : "error",
			elapsedMs: [],
			manifest: await manifest(destination),
			outsideChanged,
			serviceReportedSuccess: reported.includes("child"),
		})
		expect(reported).not.toContain("child")
		expect(outsideChanged).toBe(false)
	})
})
