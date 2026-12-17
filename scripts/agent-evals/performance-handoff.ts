import fs from "node:fs/promises"
import { safeWriteJson } from "../../src/utils/safeWriteJson.ts"

// Publish the status after the atomic data write. Readers wait for this handoff.
export async function publishHostPerformance(file: string, value: unknown): Promise<void> {
	try {
		await safeWriteJson(file, value)
		await safeWriteJson(`${file}.done`, { ok: true })
	} catch (error) {
		await safeWriteJson(`${file}.done`, { ok: false })
		throw error
	}
}

export class HostPerformanceWriteError extends Error {
	constructor() {
		super("Host performance write failed")
	}
}

export async function readHostPerformanceFile(
	file: string,
	timeoutMs = 5_000,
	read: (file: string) => Promise<string> = (file) => fs.readFile(file, "utf8"),
): Promise<unknown> {
	const deadline = Date.now() + timeoutMs
	while (true) {
		try {
			const status: unknown = JSON.parse(await read(`${file}.done`))
			if (typeof status !== "object" || status === null || !("ok" in status) || status.ok !== true)
				throw new HostPerformanceWriteError()
			return JSON.parse(await read(file)) as unknown
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error
			if (Date.now() >= deadline) throw new Error("Host performance handoff timed out")
			await new Promise<void>((resolve) => setTimeout(resolve, 20))
		}
	}
}

// This optional wait runs only after correctness IPC activation has succeeded.
export async function waitForCollector(
	ready: () => boolean,
	now = Date.now,
	pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
	graceMs = 2_000,
): Promise<void> {
	const deadline = now() + graceMs
	while (!ready() && now() < deadline) await pause(20)
}
