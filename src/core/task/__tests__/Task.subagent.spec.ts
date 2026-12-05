// npx vitest run core/task/__tests__/Task.subagent.spec.ts

import { TelemetryService } from "@roo-code/telemetry"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"
import type { SubagentDefinition, SubagentRunSnapshot } from "@roo-code/types"

import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import type { ClineProvider } from "../../webview/ClineProvider"
import { Task } from "../Task"

vi.mock("../../../i18n", () => ({ t: (key: string) => key }))
vi.mock("../../ignore/RooIgnoreController")

const definition: SubagentDefinition = {
	name: "explore",
	description: "Explores",
	systemPrompt: "Explore.",
	source: "builtin",
	readonly: true,
}

function makeProvider(stateOverride: Record<string, unknown> = {}) {
	const sealGroup = vi.fn(async () => undefined)
	const cancelAllForParent = vi.fn(async () => undefined)
	const clearStateForParent = vi.fn()

	const provider = {
		log: vi.fn(),
		context: makeExtensionContext({ globalStorageUri: makeUri("/mock/global-storage") }),
		getState: vi.fn(async () => ({ mode: "code", currentApiConfigName: "default", ...stateOverride })),
		getSubagentManager: () => ({ sealGroup, cancelAllForParent, clearStateForParent }),
		postMessageToWebview: vi.fn(async () => undefined),
		postStateToWebviewThrottled: vi.fn(async () => undefined),
		updateTaskHistory: vi.fn(async () => undefined),
		taskHistoryStore: { get: vi.fn(() => undefined) },
	}

	return { provider, sealGroup, cancelAllForParent, clearStateForParent }
}

function makeTask({ headless = false, state = {} }: { headless?: boolean; state?: Record<string, unknown> } = {}) {
	const { provider, sealGroup, cancelAllForParent, clearStateForParent } = makeProvider(state)

	const task = new Task({
		provider: provider as unknown as ClineProvider,
		apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiKey: "test-api-key" },
		task: "parent task",
		startTask: false,
		parentTaskId: "parent-1",
		...(headless ? { subagent: { runId: "child-1", groupId: "group-1", definition }, maxTurns: 5 } : {}),
	})

	return { task, provider, sealGroup, cancelAllForParent, clearStateForParent }
}

describe("Task subagent group", () => {
	beforeEach(() => {
		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}
	})

	it("seals the group without waiting for the children", () => {
		const { task, sealGroup } = makeTask()
		const groupId = task.getSubagentGroupId("tool-1")

		task.sealSubagentGroup()

		expect(sealGroup).toHaveBeenCalledWith(groupId)
		expect(task["currentSubagentGroupId"]).toBeUndefined()
	})

	it("seals a group once and ignores a later seal", () => {
		const { task, sealGroup } = makeTask()

		task.getSubagentGroupId("tool-1")
		task.sealSubagentGroup()
		task.sealSubagentGroup()

		expect(sealGroup).toHaveBeenCalledTimes(1)
	})

	it("stops every child before completion or delegation", async () => {
		const { task, cancelAllForParent, clearStateForParent } = makeTask()

		await task.stopBackgroundSubagents()

		expect(cancelAllForParent).toHaveBeenCalledWith(task.taskId)
		expect(clearStateForParent).toHaveBeenCalledWith(task.taskId)
	})

	it("forgets the pending group when background subagents stop", async () => {
		const { task, sealGroup } = makeTask()
		task.getSubagentGroupId("tool-1")

		await task.stopBackgroundSubagents()
		task.sealSubagentGroup()

		expect(sealGroup).not.toHaveBeenCalled()
		expect(task["currentSubagentGroupId"]).toBeUndefined()
	})
})

describe("Task headless mode", () => {
	it("answers a completion_result ask without the webview and flags the stop", async () => {
		const { task, provider } = makeTask({ headless: true })

		const answer = await task.ask("completion_result", "final report")

		expect(answer).toEqual({ response: "yesButtonClicked" })
		expect(task.subagentStopRequested).toBe(true)
		expect(provider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("denies a gated tool ask the policy does not approve (no user to answer)", async () => {
		const { task, provider } = makeTask({ headless: true })

		// Auto-approval is off, so a tool ask resolves to "ask"; a headless run
		// has no approver and must deny instead of auto-approving.
		await expect(task.ask("tool", "{}")).resolves.toMatchObject({ response: "noButtonClicked" })
		expect(task.subagentStopRequested).toBe(false)
		expect(provider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("approves a gated tool ask when the policy allows it", async () => {
		const { task } = makeTask({ headless: true, state: { autoApprovalEnabled: true, alwaysAllowReadOnly: true } })
		const text = JSON.stringify({ tool: "readFile", path: "src/a.ts" })

		await expect(task.ask("tool", text)).resolves.toMatchObject({ response: "yesButtonClicked" })
	})

	it("denies a denylisted command ask for a headless run and reports the detail", async () => {
		const { task } = makeTask({
			headless: true,
			state: {
				autoApprovalEnabled: true,
				alwaysAllowExecute: true,
				allowedCommands: [],
				deniedCommands: ["rm -rf"],
			},
		})

		const answer = await task.ask("command", "rm -rf /tmp/x")

		expect(answer).toMatchObject({ response: "noButtonClicked" })
		expect(answer.autoDenyDetail).toMatchObject({ kind: "denylist" })
	})

	it("denies a protected-file write unless protected writes are auto-approved", async () => {
		const { task } = makeTask({
			headless: true,
			state: { autoApprovalEnabled: true, alwaysAllowWrite: true, alwaysAllowWriteProtected: false },
		})
		const text = JSON.stringify({ tool: "writeToFile", path: "AGENTS.md" })

		await expect(task.ask("tool", text, undefined, undefined, true)).resolves.toMatchObject({
			response: "noButtonClicked",
		})
	})

	it("records the final summary when the run says completion_result", async () => {
		const { task } = makeTask({ headless: true })

		await task.say("completion_result", "the report")

		expect(task.subagentSummary).toBe("the report")
	})
})

describe("Task#updateSubagentGroupMessage", () => {
	it("writes the final runs onto the leader spawn row only", async () => {
		const { task } = makeTask()

		const leader = {
			type: "say" as const,
			say: "tool" as const,
			ts: 1,
			text: JSON.stringify({ tool: "spawnSubagent", runId: "group-1", groupId: "group-1" }),
		}
		const follower = {
			type: "say" as const,
			say: "tool" as const,
			ts: 2,
			text: JSON.stringify({ tool: "spawnSubagent", runId: "run-2", groupId: "group-1" }),
		}
		task.clineMessages.push(leader, follower)

		const runs: SubagentRunSnapshot[] = [
			{
				runId: "run-1",
				parentTaskId: "parent-1",
				toolUseId: "run-1",
				groupId: "group-1",
				agentName: "explore",
				description: "Explore",
				modelId: "inherit",
				status: "completed",
				startedAt: 1,
				toolCallCount: 0,
				tokenUsage: { input: 0, output: 0 },
				filesRead: [],
				filesModified: [],
			},
		]

		await task.updateSubagentGroupMessage("group-1", runs)

		const leaderText = JSON.parse(leader.text) as { runs?: SubagentRunSnapshot[] }
		const followerText = JSON.parse(follower.text) as { runs?: SubagentRunSnapshot[] }

		expect(leaderText.runs).toEqual(runs)
		expect(followerText.runs).toBeUndefined()
	})
})
