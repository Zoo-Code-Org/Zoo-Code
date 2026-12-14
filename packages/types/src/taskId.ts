/**
 * Task identity path safety.
 *
 * A task ID becomes one path segment under the tasks root. The importer
 * rejected separators, dots, and hidden or reserved prefixes. This module
 * owns that rule once, for every filesystem task ID.
 *
 * A safe ID is non-empty. It has no path separator, no NUL, and no leading
 * or trailing space. It is not "." or "..". It does not start with "." or
 * "_". Import staging directories start with "_", so a task ID must not.
 */

/** Return true when the ID is safe to use as one path segment. */
export function isSafeTaskId(taskId: string): boolean {
	if (taskId.length === 0) {
		return false
	}
	if (taskId !== taskId.trim()) {
		return false
	}
	if (taskId === "." || taskId === "..") {
		return false
	}
	if (taskId.startsWith(".") || taskId.startsWith("_")) {
		return false
	}
	if (taskId.includes("/") || taskId.includes("\\") || taskId.includes("\0")) {
		return false
	}
	return true
}

/** Throw when the ID is not safe to use as one path segment. */
export function assertSafeTaskId(taskId: string): void {
	if (!isSafeTaskId(taskId)) {
		throw new Error(`Unsafe task ID: ${JSON.stringify(taskId)}`)
	}
}
