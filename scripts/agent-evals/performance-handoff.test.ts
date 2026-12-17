import assert from "node:assert/strict"
import { it } from "node:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { waitForCollector, publishHostPerformance, readHostPerformanceFile } from "./performance-handoff.ts"

it("waits for optional instrumentation independently of correctness activation", async () => {
	let now = 0
	await waitForCollector(
		() => false,
		() => now,
		async (ms) => {
			now += ms
		},
	)
	assert.equal(now, 2000)
	await waitForCollector(
		() => true,
		() => now,
		async () => {
			throw new Error("must not wait")
		},
	)
})

it("waits for a completion write even when the controller reads immediately", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "performance-handoff-"))
	try {
		const file = path.join(root, "host.json")
		await fs.writeFile(file, JSON.stringify({ stale: true }))
		let settled = false
		let reached!: () => void
		let release!: () => void
		const pendingRead = new Promise<void>((resolve) => {
			reached = resolve
		})
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		let polls = 0
		const reading = readHostPerformanceFile(file, 5000, async (name) => {
			if (name.endsWith(".done") && ++polls === 2) {
				reached()
				await gate
			}
			return fs.readFile(name, "utf8")
		}).then((value) => {
			settled = true
			return value
		})
		await pendingRead
		assert.equal(settled, false)
		try {
			await publishHostPerformance(file, { taskId: "accepted", cpuUserMs: 0 })
		} finally {
			release()
		}
		assert.deepEqual(await reading, { taskId: "accepted", cpuUserMs: 0 })
		await fs.writeFile(`${file}.done`, JSON.stringify({ ok: false }))
		await assert.rejects(readHostPerformanceFile(file), /write failed/)
		await assert.rejects(readHostPerformanceFile(path.join(root, "absent"), 0), /timed out/)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})
