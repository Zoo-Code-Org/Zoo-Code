import assert from "node:assert/strict"
import { it } from "node:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { collectorReadiness, publishHostPerformance, readHostPerformanceFile } from "./performance-handoff.ts"

it("keeps missing collector startup advisory after a bounded window", () => {
	let now = 0
	const ready = collectorReadiness(() => now)
	assert.equal(ready(false, false), false)
	assert.equal(ready(true, false), false)
	now = 2000
	assert.equal(ready(true, false), true)
	assert.equal(ready(false, true), false)
	assert.equal(ready(true, true), true)
})
it("waits for a completion write even when the controller reads immediately", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "performance-handoff-"))
	try {
		const file = path.join(root, "host.json")
		await fs.writeFile(file, JSON.stringify({ stale: true }))
		let settled = false
		const reading = readHostPerformanceFile(file).then((value) => {
			settled = true
			return value
		})
		await new Promise((resolve) => setTimeout(resolve, 40))
		assert.equal(settled, false)
		await publishHostPerformance(file, { taskId: "accepted", cpuUserMs: 0 })
		assert.deepEqual(await reading, { taskId: "accepted", cpuUserMs: 0 })
		await fs.writeFile(`${file}.done`, JSON.stringify({ ok: false }))
		await assert.rejects(readHostPerformanceFile(file), /write failed/)
		await assert.rejects(readHostPerformanceFile(path.join(root, "absent"), 0), /timed out/)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})
