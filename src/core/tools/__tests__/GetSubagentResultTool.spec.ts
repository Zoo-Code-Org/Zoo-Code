// npx vitest run core/tools/__tests__/GetSubagentResultTool.spec.ts

import type { SubagentDefinition, SubagentRunSnapshot } from "@roo-code/types"

import type { ToolUse } from "../../../shared/tools"
import type { Task } from "../../task/Task"
import { getSubagentResultTool } from "../GetSubagentResultTool"
import type { SubagentManager } from "../../subagents/SubagentManager"
import type { SubagentToolOutcome } from "../../subagents/types"

const definition: SubagentDefinition = {
	name: "explore",
	description: "Explores the codebase",
	systemPrompt: "Explore.",
	source: "builtin",
	readonly: true,
}

const snapshot = (overrides: Partial<SubagentRunSnapshot> = {}): SubagentRunSnapshot => ({
	runId: "run-1",
	parentTaskId: "parent-1",
	toolUseId: "tool-1",
	groupId: "group-1",
	agentName: "explore",
	description: "Find auth",
	modelId: "inherit",
	status: "running",
	startedAt: 1,
	toolCallCount: 0,
	tokenUsage: { input: 0, output: 0 },
	filesRead: [],
	filesModified: [],
	...overrides,
})

const outcome = (overrides: Partial<SubagentToolOutcome> = {}): SubagentToolOutcome => ({
	runId: "run-1",
	agentName: "explore",
	status: "completed",
	summary: "The token refresh path is in src/auth.ts.",
	filesRead: ["src/auth.ts"],
	filesModified: [],
	toolCallCount: 2,
	tokenUsage: { input: 10, output: 5 },
	...overrides,
})

function makeHarness({
	nested = false,
	enabled = true,
	result,
}: {
	nested?: boolean
	enabled?: boolean
	result?: { snapshot: SubagentRunSnapshot; outcome?: SubagentToolOutcome }
} = {}) {
	const manager = { getRunResult: vi.fn(() => result) }
	const pushToolResult = vi.fn()
	const handleError = vi.fn()
	const sayAndCreateMissingParamError = vi.fn(async () => "missing parameter")

	const task = {
		subagent: nested ? { runId: "child", groupId: "group", definition } : undefined,
		taskId: "parent-1",
		providerRef: {
			deref: () => ({
				contextProxy: { getValue: vi.fn(() => enabled) },
				getSubagentManager: () => manager as unknown as SubagentManager,
			}),
		},
		consecutiveMistakeCount: 3,
		recordToolError: vi.fn(),
		sayAndCreateMissingParamError,
	} as unknown as Task

	const block = (nativeArgs: Record<string, unknown>): ToolUse<"get_subagent_result"> =>
		({
			type: "tool_use",
			id: "tool-1",
			name: "get_subagent_result",
			params: {},
			partial: false,
			nativeArgs,
		}) as unknown as ToolUse<"get_subagent_result">

	const callbacks = { askApproval: vi.fn(async () => true), handleError, pushToolResult, toolCallId: "tool-1" }

	return { manager, task, block, callbacks, pushToolResult, sayAndCreateMissingParamError }
}

describe("GetSubagentResultTool", () => {
	it("reports a missing run_id and counts a mistake", async () => {
		const harness = makeHarness()

		await getSubagentResultTool.handle(harness.task, harness.block({}), harness.callbacks)

		expect(harness.sayAndCreateMissingParamError).toHaveBeenCalledWith("get_subagent_result", "run_id")
		expect(harness.pushToolResult).toHaveBeenCalledWith("missing parameter")
		expect(harness.manager.getRunResult).not.toHaveBeenCalled()
		expect(harness.task.consecutiveMistakeCount).toBe(4)
	})

	it("refuses to read results when the feature is disabled", async () => {
		const harness = makeHarness({ enabled: false })

		await getSubagentResultTool.handle(harness.task, harness.block({ run_id: "run-1" }), harness.callbacks)

		expect(harness.manager.getRunResult).not.toHaveBeenCalled()
		expect(harness.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Subagents are disabled"))
	})

	it("refuses a child run that polls subagent results", async () => {
		const harness = makeHarness({ nested: true })

		await getSubagentResultTool.handle(harness.task, harness.block({ run_id: "run-1" }), harness.callbacks)

		expect(harness.manager.getRunResult).not.toHaveBeenCalled()
		expect(harness.pushToolResult).toHaveBeenCalledWith(
			expect.stringContaining("A subagent cannot read subagent results"),
		)
	})

	it("reports an unknown run without throwing", async () => {
		const harness = makeHarness()

		await getSubagentResultTool.handle(harness.task, harness.block({ run_id: "gone" }), harness.callbacks)

		expect(harness.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Unknown subagent run"))
	})

	it("returns immediately while the run is still active", async () => {
		const harness = makeHarness({
			result: { snapshot: snapshot({ status: "running", currentAction: "Reading src/auth.ts" }) },
		})

		await getSubagentResultTool.handle(harness.task, harness.block({ run_id: "run-1" }), harness.callbacks)

		expect(harness.pushToolResult).toHaveBeenCalledWith(
			expect.stringContaining('Subagent "explore" is still running'),
		)
		expect(harness.pushToolResult).toHaveBeenCalledWith(
			expect.stringContaining("Continue other work and call get_subagent_result again later"),
		)
	})

	it("returns the final summary once the run settles", async () => {
		const harness = makeHarness({
			result: { snapshot: snapshot({ status: "completed" }), outcome: outcome() },
		})

		await getSubagentResultTool.handle(harness.task, harness.block({ run_id: "run-1" }), harness.callbacks)

		const content = harness.pushToolResult.mock.calls[0]?.[0] as string

		expect(content).toContain('Subagent "explore" completed')
		expect(content).toContain("The token refresh path is in src/auth.ts.")
		expect(content).toContain("Files read: src/auth.ts")
		expect(harness.task.consecutiveMistakeCount).toBe(0)
	})

	it("formats the snapshot when the settled outcome is no longer held", async () => {
		const harness = makeHarness({
			result: {
				snapshot: snapshot({
					status: "failed",
					error: "The subagent stopped before calling attempt_completion",
					summary: "Partial findings",
				}),
			},
		})

		await getSubagentResultTool.handle(harness.task, harness.block({ run_id: "run-1" }), harness.callbacks)

		const content = harness.pushToolResult.mock.calls[0]?.[0] as string

		expect(content).toContain('Subagent "explore" failed')
		expect(content).toContain("Error: The subagent stopped before calling attempt_completion")
		expect(content).toContain("Partial findings")
	})
})
