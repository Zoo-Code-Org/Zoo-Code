import type { ZooRemoteCommandHostTask } from "@roo-code/core"
import { CloudService } from "@roo-code/cloud"
import { isButtonOnlyAsk } from "@roo-code/types"

import type { Task } from "../../core/task/Task"
import { findLast } from "../../shared/array"
import { userSegments } from "../../shared/mentionSegments"
import { ProfileValidator } from "../../shared/ProfileValidator"
import { t } from "../../i18n"
import { OrganizationAllowListViolationError } from "../../utils/errors"

/** The chat box is disabled on a profile the organization blocks, so nothing remote may make the task go on either. */
function assertProfileAllowed({ apiConfiguration }: Task) {
	if (!CloudService.hasInstance()) return
	if (!ProfileValidator.isProfileAllowed(apiConfiguration, CloudService.instance.getAllowList())) {
		throw new OrganizationAllowListViolationError(t("common:errors.violated_organization_allowlist"))
	}
}

/** How remote commands see a live task: the same answers and messages the chat box gives it. */
export function toRemoteHostTask(task: Task): ZooRemoteCommandHostTask {
	return {
		taskId: task.taskId,
		instanceId: task.instanceId,
		hasPendingAsk: () => task.hasPendingAsk(),
		pendingAskTs: () =>
			task.hasPendingAsk() && typeof task.lastMessageTs === "number" ? task.lastMessageTs : undefined,
		// A task runs one command at a time, so the running one is the last that was asked for.
		runningCommandTs: () =>
			task.terminalProcesses.size > 0
				? findLast(task.clineMessages, ({ ask }) => ask === "command")?.ts
				: undefined,
		assertMayContinue: () => assertProfileAllowed(task),
		approveAsk: (payload) => task.approveAsk(payload),
		denyAsk: (payload) => task.denyAsk(payload),
		handleTerminalOperation: (operation) => task.handleTerminalOperation(operation),
		submitMessage: async (text) => {
			// Stop keeps the task open until its restored copy replaces it, and the queue goes with it.
			if (task.abort || task.abandoned) throw new Error("The task is stopping")
			// Marked as typed by the user, so file mentions and slash commands work as in the chat box.
			const segments = userSegments(text)
			const ask = task.hasPendingAsk()
				? task.clineMessages.find(({ ts, type }) => ts === task.lastMessageTs && type === "ask")?.ask
				: undefined
			// An earlier message that is about to answer the ask would overwrite this one.
			if (ask && !isButtonOnlyAsk(ask) && !task.messageQueueService.isAnsweringAsk()) {
				await task.submitUserMessage(text, undefined, undefined, undefined, segments)
				return
			}
			// Nothing is waiting for a text answer, so the text would be lost. Queue it
			// the way the chat box does while the agent is busy. Marked as remote, so
			// that it does not approve a prompt the sender has not seen.
			task.messageQueueService.addMessage(text, undefined, segments, { remote: true })
		},
	}
}
