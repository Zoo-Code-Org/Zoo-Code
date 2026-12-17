// A sampled maximum is not a process lifetime maximum or retained heap after GC.
export function sampleHeap(
	read: () => Promise<number>,
	intervalMs = 50,
	schedule: (sample: () => Promise<void> | undefined, intervalMs: number) => () => void = (sample, intervalMs) => {
		const timer = setInterval(() => {
			void sample()
		}, intervalMs)
		return () => clearInterval(timer)
	},
) {
	let peakBytes = 0
	let samples = 0
	let failed = false
	let pending: Promise<void> | undefined
	let stopped = false
	const sample = () => {
		if (stopped) return
		if (pending) return pending
		pending = read()
			.then((value) => {
				if (!Number.isFinite(value) || value < 0) throw new Error("Invalid heap sample")
				peakBytes = Math.max(peakBytes, value)
				samples++
			})
			.catch(() => {
				failed = true
			})
			.finally(() => {
				pending = undefined
			})
		return pending
	}
	void sample()
	const cancelTimer = schedule(sample, intervalMs)
	return {
		async stop() {
			cancelTimer()
			stopped = true
			await pending
			return { peakBytes: failed || !samples ? null : peakBytes, samples, intervalMs }
		},
	}
}
