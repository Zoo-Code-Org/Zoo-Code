import assert from "node:assert/strict"
import { it } from "node:test"
import { sampleHeap } from "../../apps/vscode-e2e/src/heap/sampling.ts"

for (const value of [-1, NaN, Infinity])
	it(`rejects invalid heap sample ${value}`, async () => {
		const sampler = sampleHeap(async () => value)
		assert.deepEqual(await sampler.stop(), { peakBytes: null, samples: 0, intervalMs: 50 })
	})
it("reports rejected heap reads as unavailable", async () => {
	const sampler = sampleHeap(async () => {
		throw new Error("read failed")
	})
	assert.deepEqual(await sampler.stop(), { peakBytes: null, samples: 0, intervalMs: 50 })
})
it("waits for a pending read and prevents reads after stop", async () => {
	let resolve!: (value: number) => void
	let reads = 0
	const sampler = sampleHeap(() => {
		reads++
		return new Promise<number>((done) => {
			resolve = done
		})
	}, 5)
	let settled = false
	const stopping = sampler.stop().then((value) => {
		settled = true
		return value
	})
	await new Promise((done) => setImmediate(done))
	assert.equal(settled, false)
	assert.equal(reads, 1)
	resolve(42)
	assert.deepEqual(await stopping, { peakBytes: 42, samples: 1, intervalMs: 5 })
	await new Promise((done) => setTimeout(done, 15))
	assert.equal(reads, 1)
	assert.deepEqual(await sampler.stop(), { peakBytes: 42, samples: 1, intervalMs: 5 })
})

for (const failure of ["reject", -1, NaN, Infinity] as const)
	it(`invalidates a valid sampled peak after ${failure}`, async () => {
		let tick!: () => Promise<void> | undefined
		let reads = 0
		const sampler = sampleHeap(
			async () => {
				if (reads++ === 0) return 42
				if (failure === "reject") throw new Error("late rejection")
				return failure
			},
			50,
			(callback) => {
				tick = callback
				return () => {}
			},
		)
		await tick()
		await tick()
		assert.deepEqual(await sampler.stop(), { peakBytes: null, samples: 1, intervalMs: 50 })
	})

it("coalesces ticks while the first read is pending", async () => {
	let tick!: () => Promise<void> | undefined
	let release!: (value: number) => void
	let reads = 0
	let cancelled = false
	const sampler = sampleHeap(
		() => {
			reads++
			return new Promise<number>((resolve) => {
				release = resolve
			})
		},
		50,
		(callback) => {
			tick = callback
			return () => {
				cancelled = true
			}
		},
	)
	const pendingTicks = [tick(), tick(), tick()]
	assert.equal(reads, 1)
	release(73)
	await Promise.all(pendingTicks)
	assert.deepEqual(await sampler.stop(), { peakBytes: 73, samples: 1, intervalMs: 50 })
	assert.equal(cancelled, true)
	await tick()
	assert.equal(reads, 1)
})
