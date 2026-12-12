import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { clineMessageSchema, type ClineMessage, type FinishedSubagent } from "@roo-code/types"
import type { ApiMessage } from "../../task-persistence/apiMessages"
import { readTaskMessages, saveTaskMessages } from "../../task-persistence/taskMessages"
import { SubagentManager } from "../manager"
import { readFinishedSubagents } from "../history"

function approval(): ClineMessage {
	return { ts: Date.now(), type: "ask", ask: "tool", text: JSON.stringify({ tool: "spawnAgent" }), isAnswered: true }
}

function answer(): FinishedSubagent {
	return {
		id: randomUUID(),
		parent: "parent",
		title: "Review",
		output: "Full answer",
		activity: "read_file x",
		state: "succeeded",
		tokens: 12,
		started: 100,
		ended: 200,
	}
}

function exchange(name: string, content: string, asBlocks = false): ApiMessage[] {
	return [
		{ role: "assistant", content: [{ type: "tool_use", id: "call.1", name, input: {} }] },
		{
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "call_1",
					content: asBlocks ? [{ type: "text", text: content }] : content,
				},
			],
		},
	]
}

describe("finished subagents", () => {
	it("keeps results on completion and restores them read-only from the saved task after restart", async () => {
		const owner = { taskId: "parent" }
		const globalStoragePath = await mkdtemp(join(tmpdir(), "zoo-subagents-"))
		const location = { ...owner, globalStoragePath }
		const manager = new SubagentManager()
		try {
			manager.configure(true, 2)
			const messages = [approval(), approval()]
			await saveTaskMessages({ ...location, messages: structuredClone(messages) })
			const first = manager.spawn(owner, "a", "Review", async () => "final answer", messages[0])
			const second = manager.spawn(
				owner,
				"b",
				"Check",
				async (_, report) => {
					report({ output: "partial" })
					throw new Error("unavailable")
				},
				messages[1],
			)
			const { agents } = await manager.wait(owner, [first, second], "all", 1000)
			expect(manager.snapshots(owner)).toEqual(agents)
			await saveTaskMessages({ ...location, messages: structuredClone(messages), merge: true })
			manager.release(owner)
			expect(manager.snapshots(owner)).toEqual(agents)
			expect(manager.snapshots()).toEqual([])

			const reopened = { ...owner }
			const restored = new SubagentManager()
			const saved = (await readTaskMessages(location)).map((message) => clineMessageSchema.parse(message))
			restored.restore(reopened, saved, [])
			expect(restored.snapshots(reopened)).toEqual(agents)
			expect(restored.status(reopened)).toEqual([])
			expect(() => restored.stop(first, reopened)).toThrow("Unknown subagent ID")
			expect(restored.snapshots({ taskId: "other" })).toEqual([])
			restored.restore(reopened, saved.slice(0, 1), [])
			expect(restored.snapshots(reopened)).toEqual([agents[0]])
		} finally {
			manager.dispose()
			await rm(globalStoragePath, { recursive: true, force: true })
		}
	})

	it("records queued and running cancellations before the parent saves and releases", async () => {
		const owner = { taskId: "parent" }
		const manager = new SubagentManager()
		manager.configure(true, 1)
		const messages = [approval(), approval()]
		manager.spawn(
			owner,
			"a",
			"Review",
			(signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve("late"))),
			messages[0],
		)
		manager.spawn(owner, "b", "Check", async () => "unused", messages[1])
		manager.release(owner)
		const saved = structuredClone(messages)
		for (const message of saved) {
			expect(message.subagentResult).toMatchObject({ state: "cancelled", stopReason: "user", output: "" })
		}
		await Promise.resolve()
		expect(messages).toEqual(saved)
	})

	it("recovers older results once per run and prefers the saved approval over a status preview", () => {
		const run = answer()
		const stopped = { ...answer(), state: "cancelled" }
		const history = [
			...exchange("wait_agent", JSON.stringify({ timedOut: false, agents: [run] }), true),
			...exchange("get_agent_status", JSON.stringify([{ ...run, output: "Full" }])),
			...exchange("stop_agent", "Approved\n\n" + JSON.stringify(stopped)),
		]
		expect([...readFinishedSubagents("parent", [], history).values()]).toEqual([run, stopped])
		const saved = { ...run, output: "Saved" }
		expect(
			readFinishedSubagents("parent", [{ ...approval(), subagentResult: saved }], history).get(run.id),
		).toEqual(saved)
	})

	it("ignores unrelated tools, missing calls, invalid results, active runs and other parents", () => {
		const run = answer()
		const history = [
			...exchange("read_file", JSON.stringify(run)),
			...exchange("wait_agent", JSON.stringify({ agents: [run] })).slice(1),
			...exchange("wait_agent", "incomplete {"),
			...exchange(
				"get_agent_status",
				JSON.stringify([{ ...run, state: "running" }, { ...run, parent: "other" }, {}]),
			),
		]
		expect(
			readFinishedSubagents("parent", [{ ...approval(), subagentResult: { ...run, parent: "other" } }], history)
				.size,
		).toBe(0)
	})
})
