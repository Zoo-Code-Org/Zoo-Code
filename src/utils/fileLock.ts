import * as path from "path"
import * as fs from "fs/promises"
import { getErrorCode } from "./errorCode"
import { tracePersistenceEvent } from "../core/task-persistence/persistenceTrace"
import * as lockfile from "proper-lockfile"

/**
 * Shared staleness window for per-file advisory locks. This module owns the
 * single advisory lock protocol used by `safeWriteJson` and by callers that
 * must serialize with it, such as task-history deletion.
 */
export const LOCK_STALE_MS = 31_000

// Use the canonical path for the in-process queue and the advisory lock.
const localHolders = new Map<string, Promise<void>>()
const RECOVERY_RETRY_MS = 1000
const RECOVERY_GRACE_MS = 4000

export interface FileLockOptions {
	/** Recovery may wait out a crashed writer's staleness window without stealing a live lock. */
	waitForStaleLock?: boolean
	/** Startup scans defer locked files instead of waiting under the store mutex. */
	immediate?: boolean
}

/** Resolves file aliases and missing targets to one lock and operation path. */
export async function resolveFileLockPath(filePath: string): Promise<string> {
	let current = path.resolve(filePath)
	const missing: string[] = []
	let links = 0
	for (;;) {
		try {
			return path.join(await fs.realpath(current), ...[...missing].reverse())
		} catch (error: unknown) {
			if (getErrorCode(error) !== "ENOENT") throw error
			const target = await fs.readlink(current).catch((linkError: unknown) => {
				const code = getErrorCode(linkError)
				if (code !== "ENOENT" && code !== "EINVAL") throw linkError
				return undefined
			})
			if (target !== undefined) {
				if (++links > 40) throw Object.assign(new Error("Too many symbolic links"), { code: "ELOOP" })
				// Relative link targets use the physical parent, including before "..".
				current = path.resolve(await resolveFileLockPath(path.dirname(current)), target)
				continue
			}
			const parent = path.dirname(current)
			if (parent === current) throw error
			missing.push(path.basename(current))
			current = parent
		}
	}
}

/**
 * Acquire the advisory lock for one file path using the exact protocol
 * `safeWriteJson` uses, so operations that hold this lock serialize with
 * every `safeWriteJson` write to the same path. Callers must release the
 * returned function exactly once and must not acquire the same lock again
 * while holding it.
 * Precondition: `absoluteFilePath` comes from `resolveFileLockPath`, or aliases lock different files.
 */
export async function acquireResolvedFileLock(
	absoluteFilePath: string,
	options?: FileLockOptions,
): Promise<() => Promise<void>> {
	if (options?.immediate && localHolders.has(absoluteFilePath)) {
		throw Object.assign(new Error(`Lock file is already being held: ${absoluteFilePath}`), { code: "ELOCKED" })
	}
	const previous = localHolders.get(absoluteFilePath) ?? Promise.resolve()
	let leaveQueue!: () => void
	const held = new Promise<void>((resolve) => {
		leaveQueue = resolve
	})
	const tail = previous.then(() => held)
	localHolders.set(absoluteFilePath, tail)
	await previous
	const clearLocalHolder = () => {
		leaveQueue()
		if (localHolders.get(absoluteFilePath) === tail) localHolders.delete(absoluteFilePath)
	}
	try {
		if (options?.waitForStaleLock) tracePersistenceEvent("json-lock-wait", { filePath: absoluteFilePath })
		const release = await lockfile.lock(absoluteFilePath, {
			stale: LOCK_STALE_MS,
			update: 10000, // Update mtime every 10 seconds to prevent staleness if operation is long
			realpath: false, // the file may not exist yet, which is acceptable
			retries: options?.immediate
				? 0
				: options?.waitForStaleLock
					? {
							retries: Math.ceil((LOCK_STALE_MS + RECOVERY_GRACE_MS) / RECOVERY_RETRY_MS),
							factor: 1,
							minTimeout: RECOVERY_RETRY_MS,
							maxTimeout: RECOVERY_RETRY_MS,
						}
					: {
							// Configuration for retrying lock acquisition
							retries: 30, // Allow large peer message writes to finish
							factor: 2, // Exponential backoff factor (e.g., 100ms, 200ms, 400ms, ...)
							minTimeout: 100, // Minimum time to wait before the first retry (in ms)
							maxTimeout: 1000, // Maximum time to wait for any single retry (in ms)
						},
			onCompromised: (err) => {
				console.error(`Lock at ${absoluteFilePath} was compromised:`, err)
				throw err
			},
		})
		return async () => {
			try {
				await release()
			} finally {
				clearLocalHolder()
			}
		}
	} catch (lockError) {
		clearLocalHolder()
		console.error(`Failed to acquire lock for ${absoluteFilePath}:`, lockError)
		throw lockError
	}
}

/**
 * Run one operation while holding the advisory lock for a file path.
 * Callers must not acquire this lock again from inside `operation`, and
 * they must keep the documented lock order when combining this helper
 * with other locks to prevent deadlock.
 */
export async function withFileLock<T>(
	filePath: string,
	operation: (absoluteFilePath: string) => Promise<T>,
	options?: FileLockOptions,
): Promise<T> {
	const absoluteFilePath = await resolveFileLockPath(filePath)
	const releaseLock = await acquireResolvedFileLock(absoluteFilePath, options)

	try {
		return await operation(absoluteFilePath)
	} finally {
		// A release failure must not replace the operation's result or error.
		try {
			await releaseLock()
		} catch (releaseError) {
			console.error(`Failed to release lock for ${absoluteFilePath}:`, releaseError)
		}
	}
}
