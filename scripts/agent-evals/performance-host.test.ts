import assert from "node:assert/strict"
import { it } from "node:test"
import { run } from "./performance-host.ts"

it("keeps the test host attached after optional collector startup fails", async (t) => {
	const previous = process.env.AGENT_EVALS_PERFORMANCE_PATH
	delete process.env.AGENT_EVALS_PERFORMANCE_PATH
	const log = t.mock.method(console, "error", () => {})
	try {
		assert.equal(
			await Promise.race([
				run().then(() => "returned"),
				new Promise<string>((resolve) => setTimeout(() => resolve("attached"), 20)),
			]),
			"attached",
		)
		assert.deepEqual(
			log.mock.calls.map((call) => call.arguments),
			[["Host performance collector startup failed"]],
		)
	} finally {
		if (previous === undefined) delete process.env.AGENT_EVALS_PERFORMANCE_PATH
		else process.env.AGENT_EVALS_PERFORMANCE_PATH = previous
	}
})
