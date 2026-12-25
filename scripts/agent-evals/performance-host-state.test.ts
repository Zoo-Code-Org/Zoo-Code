import assert from "node:assert/strict"
import { it } from "node:test"
import type { ClineMessage } from "@roo-code/types"
import { nextHostCollection } from "./performance-host-state.ts"
it("selects one task and stops once only for a final terminal", () => {
	const initial = { stopped: false }
	const start = nextHostCollection(initial, { kind: "started", taskId: "first" })
	assert.deepEqual(start, { state: { taskId: "first", stopped: false }, action: "start" })
	assert.deepEqual(nextHostCollection(start.state, { kind: "started", taskId: "second" }), { state: start.state })

	const rejected: ClineMessage[] = [
		{ ts: 1, type: "say", say: "completion_result", text: "done", partial: true },
		{ ts: 1, type: "say", say: "completion_result", text: " " },
		{ ts: 1, type: "say", say: "completion_result" },
		{ ts: 1, type: "say", say: "text", text: "done" },
		{ ts: 1, type: "ask", ask: "completion_result", text: "done" },
	]
	for (const message of rejected)
		assert.deepEqual(nextHostCollection(start.state, { kind: "message", taskId: "first", message }), {
			state: start.state,
		})

	for (const kind of ["completed", "aborted"] as const) {
		assert.deepEqual(nextHostCollection(start.state, { kind, taskId: "second" }), { state: start.state })
		const stop = nextHostCollection(start.state, { kind, taskId: "first" })
		assert.deepEqual(stop, {
			state: { taskId: "first", stopped: true },
			action: kind === "completed" ? "taskCompleted" : "aborted",
		})
		assert.deepEqual(nextHostCollection(stop.state, { kind, taskId: "first" }), { state: stop.state })
	}
	const stop = nextHostCollection(start.state, {
		kind: "message",
		taskId: "first",
		message: { ts: 1, type: "say", say: "completion_result", text: "done" },
	})
	assert.equal(stop.action, "completionMessage")
})
