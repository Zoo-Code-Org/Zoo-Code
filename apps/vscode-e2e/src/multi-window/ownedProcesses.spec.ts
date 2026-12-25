import * as assert from "node:assert/strict"
import { test } from "node:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { trackOwnedProcess, stopOwnedProcesses } from "./ownedProcesses"

void test("stops every owned process even when drivers do not handle shutdown", { timeout: 30_000 }, async () => {
	for (const count of [1, 2, 3, 4]) {
		const children = Array.from({ length: count }, () => {
			const child = spawn(
				process.execPath,
				["-e", `process.on("SIGTERM", () => {}); process.send("ready"); setInterval(() => {}, 1000)`],
				{
					env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
					stdio: ["ignore", "ignore", "ignore", "ipc"],
					detached: process.platform !== "win32",
				},
			)
			return { owned: trackOwnedProcess(child), ready: once(child, "message") }
		})
		try {
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				await Promise.race([
					Promise.all(children.map((child) => child.ready)),
					new Promise((_, reject) => {
						timer = setTimeout(() => reject(new Error("Owned test processes did not start")), 10_000)
					}),
				])
			} finally {
				clearTimeout(timer)
			}
			await stopOwnedProcesses(
				children.map((child) => child.owned),
				0,
			)
			for (const { owned } of children) {
				assert.ok(owned.process.exitCode !== null || owned.process.signalCode !== null)
			}
		} finally {
			await Promise.all(
				children.map(async ({ owned }) => {
					if (owned.process.exitCode === null && owned.process.signalCode === null)
						owned.process.kill("SIGKILL")
					await owned.closed
				}),
			)
		}
	}
})

for (const interruption of ["SIGINT", "SIGTERM", "SIGINT twice", "SIGTERM twice", "exit"] as const) {
	void test(
		`stops owned process groups on runner ${interruption}`,
		{ timeout: 15000, skip: process.platform === "win32" },
		async () => {
			const runner = spawn(
				process.execPath,
				[
					"-e",
					`
   const {spawn}=require("node:child_process");
   const {bindOwnedProcessesToRunner,trackOwnedProcess}=require(process.argv[1]);
   const children=[];
   bindOwnedProcessesToRunner(children);
   const child=spawn(process.execPath,["-e",'process.on("SIGTERM",()=>process.send("stopping"));process.send("ready");setInterval(()=>{},1000)'],{detached:true,stdio:["ignore","ignore","ignore","ipc"]});
   children.push(trackOwnedProcess(child));
   child.on("message",(message)=>process.send(message === "ready" ? {pid:child.pid} : "cleanup"));
   process.on("message",()=>process.exit(0));
  `,
					require.resolve("./ownedProcesses"),
				],
				{ env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "ignore", "ignore", "ipc"] },
			)
			let pid: number | undefined
			const closed = once(runner, "close")
			try {
				const [message]: unknown[] = await once(runner, "message")
				if (
					typeof message !== "object" ||
					message === null ||
					!("pid" in message) ||
					typeof message.pid !== "number"
				)
					throw new Error("Missing owned process PID")
				pid = message.pid
				if (interruption === "exit") runner.send("exit")
				else {
					const signal = interruption.startsWith("SIGINT") ? "SIGINT" : "SIGTERM"
					const cleanupStarted = interruption.endsWith("twice") ? once(runner, "message") : undefined
					runner.kill(signal)
					if (cleanupStarted) {
						await cleanupStarted
						runner.kill(signal)
					}
				}
				await closed
				let stopped = false
				for (let attempt = 0; attempt < 100; attempt++) {
					try {
						process.kill(pid, 0)
						if (process.platform === "linux") {
							const { readFile } = await import("node:fs/promises")
							const stat = await readFile(`/proc/${pid}/stat`, "utf8")
							if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) {
								stopped = true
								break
							}
						}
					} catch (error) {
						if (
							error instanceof Error &&
							"code" in error &&
							(error.code === "ESRCH" || error.code === "ENOENT")
						) {
							stopped = true
							break
						}
						throw error
					}
					await new Promise((resolve) => setTimeout(resolve, 20))
				}
				assert.ok(stopped, "The interrupted runner left an owned process running")
			} finally {
				if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL")
				if (pid) {
					try {
						process.kill(-pid, "SIGKILL")
					} catch (error) {
						if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) console.error(error)
					}
				}
			}
		},
	)
}
