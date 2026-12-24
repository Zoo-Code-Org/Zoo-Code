let remoteControlAvailable = false
let consentedTaskIds: ReadonlySet<string> = new Set()

/** Extension bridge publishes reachability; webview state reads it. */
export function setZooRemoteControlAvailable(available: boolean): void {
	remoteControlAvailable = available
}

export function getZooRemoteControlAvailable(): boolean {
	return remoteControlAvailable
}

/** Tasks the user opted in to remote control in this window. Empty when no session is active. */
export function setZooRemoteControlConsentedTasks(taskIds: Iterable<string>): void {
	consentedTaskIds = new Set(taskIds)
}

/** Whether any task of this window is shared, also one that is not open now. */
export function isZooRemoteControlSessionActive(): boolean {
	return consentedTaskIds.size > 0
}

export function isZooRemoteControlTaskConsented(taskId: string | undefined): boolean {
	return typeof taskId === "string" && taskId.length > 0 && consentedTaskIds.has(taskId)
}
