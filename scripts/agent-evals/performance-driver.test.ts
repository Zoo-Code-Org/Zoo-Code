import assert from "node:assert/strict"
import { spawn, execFile } from "node:child_process"
import { promisify } from "node:util"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { it } from "node:test"

it("preserves a successful manifest when preparation rejects reuse", async () => {
	const out = await fs.mkdtemp(path.join(os.tmpdir(), "performance-reuse-"))
	try {
		await fs.mkdir(path.join(out, "builds"))
		await fs.writeFile(path.join(out, "builds.json"), "original provenance")
		const { stdout } = await promisify(execFile)("git", ["rev-parse", "HEAD"])
		const policy = path.join(out, "trust.json")
		await fs.writeFile(policy, JSON.stringify({ version: 1, approvedCommits: [stdout.trim()] }))
		await assert.rejects(
			promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/agent-evals/performance-prepare.mts"], {
				env: {
					...process.env,
					HEAP_BENCHMARK_DIR: out,
					TRUST_FILE: policy,
					PERF_BASE_REF: "HEAD",
					PERF_CANDIDATE_REF: "HEAD",
				},
			}),
			/EEXIST/,
		)
		assert.equal(await fs.readFile(path.join(out, "builds.json"), "utf8"), "original provenance")
	} finally {
		await fs.rm(out, { recursive: true, force: true })
	}
})

for (const signal of ["SIGINT", "SIGTERM"] as const)
	it(
		`finishes escalation and releases its lock after repeated ${signal}`,
		{ skip: process.platform === "win32", timeout: 10000 },
		async () => {
			const out = await fs.mkdtemp(path.join(os.tmpdir(), "performance-signals-"))
			const driverURL = new URL("./performance-driver.ts", import.meta.url).href
			const lockURL = new URL("./output-lock.ts", import.meta.url).href
			const child = spawn(
				process.execPath,
				[
					"--import",
					"tsx",
					"--input-type=module",
					"-e",
					`
		import {spawn} from "node:child_process";
		import {createPerformanceDriver} from ${JSON.stringify(driverURL)};
		import {acquireSideOutputLock} from ${JSON.stringify(lockURL)};
		const driver = await createPerformanceDriver(process.argv[1],300);
		const worker = spawn(process.execPath,["-e",'process.on("SIGTERM",()=>{});console.log("ready");setInterval(()=>{},1000)'],{detached:true,stdio:["ignore","pipe","ignore"]});
		driver.guard.track(worker.pid);
		await new Promise(resolve=>worker.stdout.once("data",resolve));
		console.log("ready");
		while(!driver.isInterrupted()) await new Promise(resolve=>setTimeout(resolve,10));
		await driver.close();
		await new Promise(resolve=>worker.once("exit",resolve));
		const lock = await acquireSideOutputLock(process.argv[1]);lock();
		console.log("released");
	`,
					out,
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			)
			try {
				let output = ""
				child.stdout.on("data", (data) => {
					output += String(data)
				})
				await new Promise<void>((resolve, reject) => {
					child.stdout.once("data", () => resolve())
					child.once("error", reject)
				})
				assert.ok(child.pid)
				child.kill(signal)
				await new Promise((resolve) => setTimeout(resolve, 40))
				child.kill(signal)
				const code = await new Promise<number | null>((resolve) => child.once("exit", resolve))
				assert.equal(code, 0)
				assert.match(output, /released/)
			} finally {
				child.kill("SIGKILL")
				await fs.rm(out, { recursive: true, force: true })
			}
		},
	)
