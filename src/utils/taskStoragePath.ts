import * as path from "path"

/**
 * Task IDs are opaque directory names, including legacy IDs and caller-supplied IDs.
 * Require one portable path component so an ID cannot select a different directory.
 */
export function isValidTaskStorageId(id: unknown): id is string {
	return (
		typeof id === "string" &&
		id.length > 0 &&
		!/[<>:"/\\|?*]/.test(id) &&
		!Array.from(id).some((character) => character.charCodeAt(0) < 32) &&
		!id.endsWith(".") &&
		!id.endsWith(" ") &&
		!/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(id)
	)
}

export function resolveTaskStoragePath(tasksDir: string, taskId: string): string {
	if (!isValidTaskStorageId(taskId)) {
		throw new Error("Invalid task ID")
	}

	return path.resolve(tasksDir, taskId)
}
