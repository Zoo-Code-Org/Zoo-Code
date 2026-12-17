import { performance } from "node:perf_hooks"
import type { HostPerformance } from "./performance.ts"

export function createHostSampler(
	read = () => ({ cpu: process.cpuUsage(), rss: process.memoryUsage.rss(), now: performance.now() }),
) {
	const start = read()
	let peak = start.rss
	let samples = 1
	let stopped = false
	return {
		sample() {
			if (!stopped) {
				peak = Math.max(peak, read().rss)
				samples++
			}
		},
		stop(taskId: string, terminal: HostPerformance["terminal"], sampleIntervalMs: number): HostPerformance {
			if (stopped) throw new Error("Host sampler already stopped")
			stopped = true
			const end = read()
			return {
				version: 1,
				taskId,
				scope: "extension-host-process",
				pid: process.pid,
				sampleIntervalMs,
				samples: samples + 1,
				cpuUserMs: (end.cpu.user - start.cpu.user) / 1000,
				cpuSystemMs: (end.cpu.system - start.cpu.system) / 1000,
				peakRssBytes: Math.max(peak, end.rss),
				durationMs: end.now - start.now,
				terminal,
			}
		},
	}
}
