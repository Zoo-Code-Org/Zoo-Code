import { describe, expect, it, vi } from "vitest"

import { CloudService } from "@roo-code/cloud"
import { providerIdentifiers, type OrganizationAllowList } from "@roo-code/types"

import type { Task } from "../../../core/task/Task"
import { OrganizationAllowListViolationError } from "../../../utils/errors"
import { toRemoteHostTask } from "../remoteHostTask"

const cloud = vi.hoisted(() => ({ hasInstance: vi.fn(() => false), instance: { getAllowList: vi.fn() } }))
vi.mock("@roo-code/cloud", () => ({ CloudService: cloud }))

function setup() {
	const task = {
		lastMessageTs: 42,
		clineMessages: [{ ts: 42, type: "ask", ask: "followup" }],
		hasPendingAsk: () => true,
		handleWebviewAskResponse: vi.fn(),
	}
	// Supplies only the members of Task that these tests reach. The rest is covered in packages/core.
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

	it("sees no task when none is open", () => {
		expect(toRemoteHostTask(undefined)).toBeUndefined()
	})

	it("gives the task a remote answer", () => {
		const { task, host } = setup()
		host.approveAsk({ text: "yes" })
		expect(task.handleWebviewAskResponse).toHaveBeenCalledExactlyOnceWith(
			"yesButtonClicked",
			"yes",
			[],
			[{ text: "yes", source: "remote" }],
		)
	})
})
