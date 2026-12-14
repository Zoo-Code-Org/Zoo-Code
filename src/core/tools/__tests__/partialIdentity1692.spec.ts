import { BaseTool } from "../BaseTool"
import type { Task } from "../../task/Task"
import type { ToolUse } from "../../../shared/tools"

// LIFE-GAP-037 (issue 1692): singleton tool handlers must not share
// partial presentation state across calls or tasks.
class ProbeTool extends BaseTool<"write_to_file"> {
	readonly name = "write_to_file" as const
	seen: boolean[] = []

	async execute(): Promise<void> {
		// Probe has no execution path. handlePartial is the surface under test.
	}

	override async handlePartial(task: Task, block: ToolUse<"write_to_file">): Promise<void> {
		this.seen.push(this.hasPathStabilized(task, block, block.params.path))
	}

	probe(task: Task, block: ToolUse<"write_to_file">): boolean {
		return this.hasPathStabilized(task, block, block.params.path)
	}
}

function partialBlock(id: string, path: string): ToolUse<"write_to_file"> {
	return {
		type: "tool_use",
		id,
		name: "write_to_file",
		params: { path },
		partial: true,
		nativeArgs: { path, content: "x" } as never,
	}
}

const fakeTask = { taskId: "task_a", instanceId: "inst_a" } as Task
const otherTask = { taskId: "task_a", instanceId: "inst_b" } as Task

describe("partial path state is per call (1692)", () => {
	it("does not stabilize a call from another call's path", async () => {
		const tool = new ProbeTool()
		await tool.handlePartial(fakeTask, partialBlock("call_a", "x.ts"))
		await tool.handlePartial(fakeTask, partialBlock("call_b", "y.ts"))
		await tool.handlePartial(fakeTask, partialBlock("call_a", "x.ts"))
		// A stabilizes from its own two sights of x.ts. B's sight of
		// y.ts between them must not break or steal that stabilization.
		// On the shared slot this read false: a missed stabilization.
		expect(tool.seen).toEqual([false, false, true])
	})

	it("stabilizes a call from its own repeated path", async () => {
		const tool = new ProbeTool()
		await tool.handlePartial(fakeTask, partialBlock("call_a", "x.ts"))
		await tool.handlePartial(fakeTask, partialBlock("call_a", "x.ts"))
		expect(tool.seen).toEqual([false, true])
	})

	it("keeps the same path in two calls apart", async () => {
		const tool = new ProbeTool()
		await tool.handlePartial(fakeTask, partialBlock("call_a", "x.ts"))
		await tool.handlePartial(fakeTask, partialBlock("call_b", "x.ts"))
		await tool.handlePartial(fakeTask, partialBlock("call_b", "x.ts"))
		await tool.handlePartial(fakeTask, partialBlock("call_a", "x.ts"))
		// A stabilizes on its own second sight of x.ts. B stabilizes on
		// its own second sight. Neither borrows the other's sight.
		expect(tool.seen).toEqual([false, false, true, true])
	})

	it("clears only the finished call state", async () => {
		const tool = new ProbeTool()
		await tool.handlePartial(fakeTask, partialBlock("call_a", "x.ts"))
		await tool.handlePartial(fakeTask, partialBlock("call_b", "y.ts"))
		tool.resetPartialStateForCall(fakeTask, "call_a")
		await tool.handlePartial(fakeTask, partialBlock("call_b", "y.ts"))
		await tool.handlePartial(fakeTask, partialBlock("call_a", "x.ts"))
		expect(tool.seen).toEqual([false, false, true, false])
	})

	it("keeps the same call in another task instance apart", async () => {
		const tool = new ProbeTool()
		await tool.handlePartial(fakeTask, partialBlock("call_a", "x.ts"))
		await tool.handlePartial(otherTask, partialBlock("call_a", "x.ts"))
		await tool.handlePartial(otherTask, partialBlock("call_a", "x.ts"))
		expect(tool.seen).toEqual([false, false, true])
	})

	it("clears all state on a bare reset", async () => {
		const tool = new ProbeTool()
		await tool.handlePartial(fakeTask, partialBlock("call_a", "x.ts"))
		tool.resetPartialState()
		await tool.handlePartial(fakeTask, partialBlock("call_a", "x.ts"))
		expect(tool.seen).toEqual([false, false])
	})

	it("never stabilizes an empty path", () => {
		const tool = new ProbeTool()
		const empty = partialBlock("call_a", "")
		empty.params.path = undefined
		expect(tool.probe(fakeTask, empty)).toBe(false)
		expect(tool.probe(fakeTask, empty)).toBe(false)
		expect(tool.probe(fakeTask, partialBlock("call_a", ""))).toBe(false)
		expect(tool.probe(fakeTask, partialBlock("call_a", ""))).toBe(false)
	})
})
