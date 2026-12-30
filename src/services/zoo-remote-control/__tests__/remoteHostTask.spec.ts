import { describe, expect, it, vi } from "vitest"

import { CloudService } from "@roo-code/cloud"
import { providerIdentifiers, type OrganizationAllowList } from "@roo-code/types"

import type { Task } from "../../../core/task/Task"
import { remoteSegments } from "../../../shared/mentionSegments"
import { OrganizationAllowListViolationError } from "../../../utils/errors"
import { toRemoteHostTask } from "../remoteHostTask"

const cloud = vi.hoisted(() => ({ hasInstance: vi.fn(() => false), instance: { getAllowList: vi.fn() } }))
vi.mock("@roo-code/cloud", () => ({ CloudService: cloud }))

function setup({ pendingAsk = false, running = false, ask = "followup", abort = false, abandoned = false } = {}) {
	const task = {
		abort,
		abandoned,
		taskId: "task-1",
		instanceId: "instance-1",
		lastMessageTs: 42,
		clineMessages: [
			{ ts: 20, type: "ask", ask: "command" },
			{ ts: 30, type: "ask", ask: "command" },
			pendingAsk ? { ts: 42, type: "ask", ask } : { ts: 42, type: "say", say: "command_output" },
		],
		hasPendingAsk: () => pendingAsk,
		terminalProcesses: new Map(running ? [["command", {}]] : []),
		handleWebviewAskResponse: vi.fn(),
		handleTerminalOperation: vi.fn().mockResolvedValue(undefined),
		submitUserMessage: vi.fn().mockResolvedValue(undefined),
		messageQueueService: { addMessage: vi.fn() },
	}
	// Supplies only the members of Task that toRemoteHostTask uses: abort, abandoned, taskId, instanceId, lastMessageTs,
	// clineMessages, hasPendingAsk, terminalProcesses, handleWebviewAskResponse, handleTerminalOperation,
	// submitUserMessage and messageQueueService. Two tests add apiConfiguration. A real one needs a provider and storage.
	return { task, host: toRemoteHostTask(task as unknown as Task)! }
}

describe("toRemoteHostTask", () => {
	it.each([
		{ name: "the organization allows its provider", allowed: providerIdentifiers.zooGateway, passes: true },
		{ name: "the organization blocks its provider", allowed: providerIdentifiers.anthropic, passes: false },
		{ name: "there is no organization policy", allowed: undefined, passes: true },
	])("lets the task continue only when $name", ({ allowed, passes }) => {
		vi.mocked(CloudService.hasInstance).mockReturnValue(allowed !== undefined)
		const policy: OrganizationAllowList = { allowAll: false, providers: { [allowed ?? ""]: { allowAll: true } } }
		vi.mocked(CloudService.instance.getAllowList).mockReturnValue(policy)
		const { task, host } = setup()
		// The profile can change while the task is open, so the check reads it each time.
		Object.assign(task, { apiConfiguration: { apiProvider: providerIdentifiers.zooGateway } })
		if (passes) expect(host.assertMayContinue).not.toThrow()
		else expect(host.assertMayContinue).toThrow(OrganizationAllowListViolationError)
	})

	it("does not let a task that runs on another provider continue, whatever the organization allows", () => {
		vi.mocked(CloudService.hasInstance).mockReturnValue(false)
		const { task, host } = setup()
		Object.assign(task, { apiConfiguration: { apiProvider: providerIdentifiers.anthropic } })
		expect(host.assertMayContinue).toThrow("Not a Zoo Gateway task")
	})

	it("names the newest command only while one is running", () => {
		expect(setup({ running: true }).host.runningCommandTs()).toBe(30)
		expect(setup({ running: false }).host.runningCommandTs()).toBeUndefined()
	})

	it("sees no task when none is open", () => {
		expect(toRemoteHostTask(undefined)).toBeUndefined()
	})

	it("names the copy of the task, which changes when the task is reopened", () => {
		expect(setup().host.instanceId).toBe("instance-1")
	})

	it("names the waiting ask only while one is waiting", () => {
		expect(setup({ pendingAsk: true }).host.pendingAskTs()).toBe(42)
		expect(setup({ pendingAsk: false }).host.pendingAskTs()).toBeUndefined()
	})

	it("passes approvals, denials and terminal operations to the task", async () => {
		const { task, host } = setup({ pendingAsk: true, running: true })
		host.approveAsk({ text: "yes" })
		host.denyAsk({ text: "no" })
		await host.handleTerminalOperation("abort")

		expect(task.handleWebviewAskResponse.mock.calls).toEqual([
			["yesButtonClicked", "yes", [], remoteSegments("yes")],
			["noButtonClicked", "no", [], remoteSegments("no")],
		])
		expect(task.handleTerminalOperation).toHaveBeenCalledExactlyOnceWith("abort")
	})

	it("answers a waiting ask with a message, and queues it while the agent is busy", async () => {
		const text = "look at @/src/index.ts"
		const waiting = setup({ pendingAsk: true })
		await waiting.host.submitMessage(text)
		expect(waiting.task.submitUserMessage).toHaveBeenCalledExactlyOnceWith(
			text,
			undefined,
			undefined,
			undefined,
			remoteSegments(text),
		)
		expect(waiting.task.messageQueueService.addMessage).not.toHaveBeenCalled()

		const busy = setup({ pendingAsk: false })
		await busy.host.submitMessage(text)
		expect(busy.task.messageQueueService.addMessage).toHaveBeenCalledExactlyOnceWith(
			text,
			undefined,
			remoteSegments(text),
			{ remote: true },
		)
		expect(busy.task.submitUserMessage).not.toHaveBeenCalled()
	})

	it.each(["api_req_failed", "auto_approval_max_req_reached"])(
		"queues a message at an %s prompt, which reads only the button",
		async (ask) => {
			const { task, host } = setup({ pendingAsk: true, ask })
			await host.submitMessage("try the other file")
			expect(task.submitUserMessage).not.toHaveBeenCalled()
			expect(task.messageQueueService.addMessage).toHaveBeenCalledExactlyOnceWith(
				"try the other file",
				undefined,
				remoteSegments("try the other file"),
				{ remote: true },
			)
		},
	)

	it.each(["api_req_failed", "auto_approval_max_req_reached"])(
		"presses the button at an %s prompt and queues the text sent with it",
		(ask) => {
			const { task, host } = setup({ pendingAsk: true, ask })
			host.approveAsk({ text: "retry with the other file" })
			expect(task.handleWebviewAskResponse).toHaveBeenCalledExactlyOnceWith("yesButtonClicked", "", [], [])
			expect(task.messageQueueService.addMessage).toHaveBeenCalledExactlyOnceWith(
				"retry with the other file",
				undefined,
				remoteSegments("retry with the other file"),
				{ remote: true },
			)
		},
	)

	it.each(["resume_task", "resume_completed_task", "completion_result", "mistake_limit_reached"])(
		"sends the text of a button at a %s prompt as a typed reply, the only answer whose text it reads",
		(ask) => {
			const { task, host } = setup({ pendingAsk: true, ask })
			host.approveAsk({ text: "and add a test" })
			host.approveAsk()
			expect(task.handleWebviewAskResponse.mock.calls).toEqual([
				["messageResponse", "and add a test", [], remoteSegments("and add a test")],
				["yesButtonClicked", "", [], []],
			])
			expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
		},
	)

	it.each(["resume_task", "resume_completed_task", "completion_result", "mistake_limit_reached"])(
		"keeps a denial with text at a %s prompt a denial, and queues the text",
		(ask) => {
			const { task, host } = setup({ pendingAsk: true, ask })
			host.denyAsk({ text: "do not continue" })
			expect(task.handleWebviewAskResponse.mock.calls).toEqual([["noButtonClicked", "", [], []]])
			expect(task.messageQueueService.addMessage).toHaveBeenCalledExactlyOnceWith(
				"do not continue",
				undefined,
				remoteSegments("do not continue"),
				{ remote: true },
			)
		},
	)

	it("goes by the waiting prompt when an earlier one has the same timestamp", async () => {
		const { task, host } = setup({ pendingAsk: true, ask: "api_req_failed" })
		task.clineMessages.unshift({ ts: 42, type: "ask", ask: "followup" })
		await host.submitMessage("try the other file")
		expect(task.submitUserMessage).not.toHaveBeenCalled()
		expect(task.messageQueueService.addMessage).toHaveBeenCalledExactlyOnceWith(
			"try the other file",
			undefined,
			remoteSegments("try the other file"),
			{ remote: true },
		)
	})

	it.each([{ abort: true }, { abandoned: true }])("refuses a message for a stopping task (%o)", async (stopping) => {
		const { task, host } = setup(stopping)
		await expect(host.submitMessage("hi")).rejects.toThrow("The task is stopping")
		expect(task.submitUserMessage).not.toHaveBeenCalled()
		expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
	})
})
