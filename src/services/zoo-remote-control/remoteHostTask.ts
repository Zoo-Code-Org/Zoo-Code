import { createRemoteHostTask } from "@roo-code/core"
import { CloudService } from "@roo-code/cloud"
import { providerIdentifiers } from "@roo-code/types"

import { assertProfileAllowed } from "../../core/config/assertProfileAllowed"
import type { Task } from "../../core/task/Task"

/** The chat box is disabled on a profile the organization blocks, so nothing remote may make the task go on either. */
function assertMayContinue({ apiConfiguration }: Task) {
	// The extension API can select another profile without changing the one the open task runs on.
	if (apiConfiguration.apiProvider !== providerIdentifiers.zooGateway) throw new Error("Not a Zoo Gateway task")
	if (CloudService.hasInstance()) assertProfileAllowed(apiConfiguration, CloudService.instance.getAllowList())
}

export function toRemoteHostTask(task: Task | undefined) {
	return task && createRemoteHostTask(task, () => assertMayContinue(task))
}
