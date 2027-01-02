import { createRemoteHostTask } from "@roo-code/core"
import { providerIdentifiers } from "@roo-code/types"

import { assertProfileAllowed } from "../../core/config/assertProfileAllowed"
import type { Task } from "../../core/task/Task"

/**
 * The chat box is disabled on a profile the organization blocks, so nothing remote may make the task go on either. The
 * extension API can also select another provider without changing the one the open task runs on.
 */
function assertMayContinue({ apiConfiguration }: Task) {
	if (apiConfiguration.apiProvider !== providerIdentifiers.zooGateway) throw new Error("Not a Zoo Gateway task")
	assertProfileAllowed(apiConfiguration)
}

export function toRemoteHostTask(task: Task | undefined) {
	return task && createRemoteHostTask(task, () => assertMayContinue(task))
}
