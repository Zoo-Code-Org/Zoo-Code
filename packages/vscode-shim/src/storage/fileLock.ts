import * as path from "path"
import * as lockfile from "proper-lockfile"

/**
 * Shared staleness window for per-file advisory locks. This module mirrors
 * the single advisory lock protocol owned by src/utils/fileLock.ts (used by
 * safeWriteJson), so CLI writers to the same file serialize with it. Keep
 * the constants and lock options in sync with that file.
 */
export const LOCK_STALE_MS = 31_000

/**
 * Acquire the advisory lock for one file path using the exact protocol
 * src/utils/fileLock.ts uses, so operations that hold this lock serialize
 * with every safeWriteJson write to the same path. Callers must release the
 * returned function exactly once and must not acquire the same lock again
 * while holding it.
 */
export async function acquireFileLock(filePath: string): Promise<() => Promise<void>> {
	const absoluteFilePath = path.resolve(filePath)
	try {
		return await lockfile.lock(absoluteFilePath, {
			stale: LOCK_STALE_MS,
			update: 10000, // Update mtime every 10 seconds to prevent staleness if operation is long
			realpath: false, // the file may not exist yet, which is acceptable
			retries: {
				// Configuration for retrying lock acquisition
				retries: 5, // Number of retries after the initial attempt
				factor: 2, // Exponential backoff factor (e.g., 100ms, 200ms, 400ms, ...)
				minTimeout: 100, // Minimum time to wait before the first retry (in ms)
				maxTimeout: 1000, // Maximum time to wait for any single retry (in ms)
			},
			onCompromised: (err) => {
				console.error(`Lock at ${absoluteFilePath} was compromised:`, err)
				throw err
			},
		})
	} catch (lockError) {
		console.error(`Failed to acquire lock for ${absoluteFilePath}:`, lockError)
		throw lockError
	}
}
