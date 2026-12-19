import assert from "node:assert/strict"
import { it } from "node:test"
import { buildPerformanceCollector } from "./performance-host-build.ts"
it("keeps collector build failure advisory and returns only successful bundles", async (t) => {
	t.mock.method(console, "warn", () => {})
	assert.equal(
		await buildPerformanceCollector("collector.cjs", async (options) => {
			assert.equal(options.outfile, "collector.cjs")
		}),
		"collector.cjs",
	)
	assert.equal(
		await buildPerformanceCollector("collector.cjs", async () => {
			throw new Error("build failure")
		}),
		undefined,
	)
})
