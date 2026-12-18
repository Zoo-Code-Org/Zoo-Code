import { execFile } from "child_process"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import { performance } from "perf_hooks"
import { promisify } from "util"

import { WorktreeIncludeService } from "../worktree-include.js"

const execute = promisify(execFile)

it("measures destination validation on 100,000 small files", async () => {
	const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "native-guard-cost-"))
	const service = new WorktreeIncludeService()
	const source = path.join(fixture, "source", "node_modules")
	const target = path.join(fixture, "target")
	const destination = path.join(target, "node_modules")
	await fs.mkdir(source, { recursive: true })
	await fs.mkdir(target)
	try {
		// Bound setup to 100 concurrent writes, with 1,000 package-shaped folders.
		for (let pkg = 0; pkg < 1_000; pkg++) {
			const directory = path.join(source, `package-${pkg}`)
			await fs.mkdir(directory)
			await Promise.all(
				Array.from({ length: 100 }, (_, file) =>
					fs.writeFile(path.join(directory, `${file}.js`), "x".repeat(1_024)),
				),
			)
		}
		const measureGuard = async () => {
			const samples: number[] = []
			for (let run = 0; run < 3; run++) {
				const start = performance.now()
				await service["assertCopyDestination"](target, destination)
				samples.push(performance.now() - start)
			}
			return samples
		}
		const freshGuardMs = await measureGuard()
		const start = performance.now()
		if (process.platform === "win32") {
			try {
				await execute(
					"robocopy",
					[source, destination, "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NC", "/NS", "/NP"],
					{ timeout: 600_000 },
				)
			} catch (error) {
				if (!(error instanceof Error && "code" in error && typeof error.code === "number" && error.code < 8))
					throw error
			}
		} else {
			await execute("cp", ["-r", "--", source, destination], { timeout: 600_000 })
		}
		const nativeCopyMs = performance.now() - start
		const populatedGuardMs = await measureGuard()
		const folders = await fs.readdir(destination)
		let files = 0
		let bytes = 0
		for (const folder of folders) {
			for (const file of await fs.readdir(path.join(destination, folder))) {
				const stat = await fs.stat(path.join(destination, folder, file))
				files++
				bytes += stat.size
			}
		}
		expect(files).toBe(100_000)
		expect(bytes).toBe(102_400_000)
		const reports = path.resolve("test-results/native-guard-cost")
		await fs.mkdir(reports, { recursive: true })
		const runDirectory = await fs.mkdtemp(path.join(reports, "run-"))
		const result = {
			platform: process.platform,
			node: process.version,
			files,
			bytes,
			freshGuardMs,
			populatedGuardMs,
			nativeCopyMs,
			progressPolling: "excluded",
			concurrentWriters: "not supported",
		}
		// Test report only; production JSON writes use safeWriteJson.
		await fs.writeFile(path.join(runDirectory, "result.json"), JSON.stringify(result, null, 2))
		console.log(JSON.stringify(result))
	} finally {
		await fs.rm(fixture, { recursive: true, force: true })
	}
}, 900_000)
