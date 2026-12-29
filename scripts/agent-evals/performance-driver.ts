import { acquireSideOutputLock } from "./output-lock.ts"
import { createSideProcessGuard } from "./side-process-guard.ts"

export async function createPerformanceDriver(out: string, graceMs = 5_000) {
	const lock = await acquireSideOutputLock(out)
	const guard = createSideProcessGuard(graceMs)
	let killed: Promise<unknown> | undefined
	const interrupt = () => {
		killed ??= guard.interrupt()
	}
	process.on("SIGINT", interrupt)
	process.on("SIGTERM", interrupt)
	return {
		out: lock.out,
		guard,
		isInterrupted: () => killed !== undefined,
		async close() {
			try {
				await killed
			} finally {
				process.removeListener("SIGINT", interrupt)
				process.removeListener("SIGTERM", interrupt)
				lock()
			}
		},
	}
}
