import { spawn, type ChildProcess } from "node:child_process"

export type OwnedProcess = { process: ChildProcess; closed: Promise<void> }

export function trackOwnedProcess(process: ChildProcess): OwnedProcess {
	return { process, closed: new Promise((resolve) => process.once("close", () => resolve())) }
}

async function waitForClose(owned: OwnedProcess, timeout: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			owned.closed.then(() => true),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), timeout)
			}),
		])
	} finally {
		clearTimeout(timer)
	}
}

async function terminate(owned: OwnedProcess, signal: NodeJS.Signals): Promise<void> {
	const pid = owned.process.pid
	if (!pid) return
	if (process.platform === "win32") {
		await new Promise<void>((resolve) => {
			const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
				stdio: "ignore",
				timeout: 3_000,
				killSignal: "SIGKILL",
			})
			killer.once("error", () => resolve())
			killer.once("close", () => resolve())
		})
		return
	}
	try {
		process.kill(-pid, signal)
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error
	}
}

/** Wait for every owned process, then stop any process tree that did not shut down. */
export async function stopOwnedProcesses(children: OwnedProcess[], graceMs = 10_000): Promise<void> {
	const results = await Promise.allSettled(
		children.map(async (owned) => {
			if (await waitForClose(owned, graceMs)) return
			await terminate(owned, "SIGTERM")
			if (await waitForClose(owned, 1_000)) return
			await terminate(owned, "SIGKILL")
			if (!(await waitForClose(owned, 3_000))) throw new Error("An owned test process did not exit")
		}),
	)
	const failed = results.find((result) => result.status === "rejected")
	if (failed?.status === "rejected") throw failed.reason
}
