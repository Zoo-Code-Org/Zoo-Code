import assert from "node:assert/strict"
import { it } from "node:test"
import path from "node:path"
import { performanceRunOptions, performanceRunEnvironment } from "./performance-run-plan.ts"

it("accepts each supported repetition count and defaults to five", () => {
	assert.deepEqual(performanceRunOptions({ HEAP_BENCHMARK_DIR: "results" }), {
		out: "results",
		purpose: "regression",
		repetitions: 5,
	})
	for (let count = 2; count <= 100; count++)
		assert.equal(
			performanceRunOptions({ HEAP_BENCHMARK_DIR: "results", HEAP_REPEATS: String(count) }).repetitions,
			count,
		)
})

it("rejects missing output and invalid repetition counts", () => {
	assert.throws(() => performanceRunOptions({ HEAP_REPEATS: "2" }))
	for (const count of ["-1", "0", "1", "101", "2.5", "NaN", "Infinity", "", "invalid"])
		assert.throws(() => performanceRunOptions({ HEAP_BENCHMARK_DIR: "results", HEAP_REPEATS: count }), count)
})

it("alternates variants and disables sampling only for the overhead baseline", () => {
	for (const overhead of [undefined, "0", "1", "true"]) {
		const options = performanceRunOptions({ HEAP_BENCHMARK_DIR: "results", PERF_MEASURE_OVERHEAD: overhead })
		for (let index = 0; index < 100; index++) {
			const runs = performanceRunEnvironment(options.out, options.purpose, index, "generation", {})
			assert.deepEqual(
				runs.map((run) => run.variant),
				index % 2 ? ["candidate", "base"] : ["base", "candidate"],
			)
			for (const run of runs) {
				assert.deepEqual(run.environment, [
					`HEAP_BENCHMARK_DIR=${path.resolve("results")}`,
					"HEAP_REPEATS=1",
					`ZOO_PERFORMANCE_SAMPLING=${overhead === "1" && run.variant === "base" ? "0" : "1"}`,
					`HEAP_REPEAT_OFFSET=${index}`,
					"HEAP_PERFORMANCE_GENERATION=generation",
					`HEAP_RUN_GROUP=${index}-${run.variant}`,
				])
			}
		}
	}
})

it("forwards only the optional display and executable settings", () => {
	const runs = performanceRunEnvironment("results", "regression", 0, "g", {
		DISPLAY: ":99",
		XAUTHORITY: "/tmp/auth",
		HEAP_VSCODE_EXECUTABLE: "/tmp/code",
		UNRELATED: "secret",
	})
	for (const run of runs)
		assert.deepEqual(run.environment.slice(6), [
			"DISPLAY=:99",
			"XAUTHORITY=/tmp/auth",
			"HEAP_VSCODE_EXECUTABLE=/tmp/code",
		])
})
