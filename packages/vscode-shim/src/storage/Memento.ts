import * as fs from "fs"
import * as path from "path"
import { ensureDirectoryExists } from "../utils/paths.js"
import { acquireFileLock } from "./fileLock.js"
import type { Memento } from "../types.js"

/**
 * File-based implementation of VSCode's Memento interface
 *
 * Provides persistent key-value storage backed by a JSON file.
 * This implementation automatically loads from and saves to disk.
 *
 * @example
 * ```typescript
 * const memento = new FileMemento('/path/to/state.json')
 *
 * // Store a value
 * await memento.update('lastOpenFile', '/path/to/file.txt')
 *
 * // Retrieve a value
 * const file = memento.get<string>('lastOpenFile')
 *
 * // With default value
 * const count = memento.get<number>('count', 0)
 * ```
 */
export class FileMemento implements Memento {
	private data: Record<string, unknown> = {}
	private filePath: string
	/** Unsaved writes from a failed save: key → value, reapplied on the next save. */
	private pendingWrites: Record<string, unknown> = {}
	/** Unsaved deletions from a failed save, reapplied on the next save. */
	private pendingDeletions: Set<string> = new Set()

	/**
	 * Create a new FileMemento
	 *
	 * @param filePath - Path to the JSON file for persistence
	 */
	constructor(filePath: string) {
		this.filePath = filePath
		this.loadFromFile()
	}

	/**
	 * Load data from the JSON file
	 */
	private loadFromFile(): void {
		try {
			if (fs.existsSync(this.filePath)) {
				const content = fs.readFileSync(this.filePath, "utf-8")
				this.data = JSON.parse(content)
			}
		} catch (error) {
			// Keep the data already loaded. A read or parse failure (for
			// example a file mid-write by another process) must not wipe the
			// in-memory copy, or the next save would drop every key.
			console.warn(`Failed to load state from ${this.filePath}:`, error)
		}
	}

	/**
	 * Save data to the JSON file
	 *
	 * A write failure throws, so update() can report it and keep the change
	 * pending for the next save.
	 */
	private saveToFile(): void {
		// Ensure directory exists
		const dir = path.dirname(this.filePath)
		ensureDirectoryExists(dir)
		fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2))
	}

	/**
	 * Get a value from storage
	 *
	 * @param key - The key to retrieve
	 * @param defaultValue - Optional default value if key doesn't exist
	 * @returns The stored value or default value
	 */
	get<T>(key: string): T | undefined
	get<T>(key: string, defaultValue: T): T
	get<T>(key: string, defaultValue?: T): T | undefined {
		const value = this.data[key]
		return value !== undefined && value !== null ? (value as T) : defaultValue
	}

	/**
	 * Update a value in storage
	 *
	 * The re-read, the mutation, and the save run under the same advisory
	 * lock protocol safeWriteJson uses, so a concurrent CLI writer that
	 * takes the same lock cannot lose its save. If the lock cannot be
	 * acquired (a crashed or slow holder past the retry window), the update
	 * falls back to the unlocked merged save below. Failed lock
	 * acquisition alone never rejects this promise; a failed save still
	 * rejects it as before, and the merge keeps every key the save does
	 * not own.
	 *
	 * The lock makes the write settle asynchronously, so fire-and-forget
	 * callers must await for durability before exiting. The audited
	 * remaining un-awaited CLI write paths (the webviewDidLaunch
	 * first-time saveConfig and getCustomModes' customModes write) rewrite
	 * values loaded from the same file, so a lost settle on process exit
	 * is benign.
	 *
	 * @param key - The key to update
	 * @param value - The value to store (undefined to delete)
	 * @returns A promise that resolves when the update is complete. The
	 * lock makes the write settle asynchronously: await the promise for
	 * durability before reading the file back or exiting the process.
	 */
	async update(key: string, value: unknown): Promise<void> {
		// The save directory must exist before the lock: proper-lockfile
		// creates the lock next to the file.
		ensureDirectoryExists(path.dirname(this.filePath))

		let releaseLock: (() => Promise<void>) | null = null
		try {
			releaseLock = await acquireFileLock(this.filePath)
		} catch (lockError) {
			// Degrade instead of failing the write: the merged re-read below
			// still protects keys this update does not own. The fallback
			// fires only when one holder keeps the lock for the whole retry
			// window (about 2.5 seconds); no FileMemento holder does, since
			// its hold is a few synchronous operations, and a crashed
			// holder's lock is stolen at the 31 second staleness mark
			// instead. While the fallback runs, the re-read-to-save window
			// against that holder stays open; that residual race is the
			// accepted cost of keeping every update() caller rejection
			// free.
			console.warn(
				`Proceeding without the advisory lock for ${this.filePath} after failed acquisition:`,
				lockError,
			)
		}

		try {
			// Re-read the file before each save. Another CLI process can save
			// other keys after this memento loaded, and a rewrite of that
			// stale copy would revert them on disk.
			this.loadFromFile()
			// Re-apply changes from a save that failed earlier: they stay
			// pending until a save succeeds, so a transient write failure
			// cannot lose them.
			for (const [pendingKey, pendingValue] of Object.entries(this.pendingWrites)) {
				this.data[pendingKey] = pendingValue
			}
			for (const pendingKey of this.pendingDeletions) {
				delete this.data[pendingKey]
			}

			if (value === undefined) {
				delete this.data[key]
				this.pendingDeletions.add(key)
				delete this.pendingWrites[key]
			} else {
				this.data[key] = value
				this.pendingWrites[key] = value
				this.pendingDeletions.delete(key)
			}
			this.saveToFile()
			// The save succeeded: nothing is pending anymore.
			this.pendingWrites = {}
			this.pendingDeletions.clear()
		} finally {
			if (releaseLock) {
				try {
					await releaseLock()
				} catch (releaseError) {
					console.error(`Failed to release lock for ${this.filePath}:`, releaseError)
				}
			}
		}
	}

	/**
	 * Get all keys in storage
	 *
	 * @returns An array of all keys
	 */
	keys(): readonly string[] {
		return Object.keys(this.data)
	}

	/**
	 * Clear all data from storage
	 */
	clear(): void {
		// Track the wiped keys: if the save fails, the next update deletes
		// them again from the stale disk copy. The wipe is not atomic and
		// the save failure throws to the caller.
		for (const key of Object.keys(this.data)) {
			this.pendingDeletions.add(key)
		}
		this.data = {}
		this.pendingWrites = {}
		this.saveToFile()
		// The save succeeded: the wipe landed, so nothing is pending
		// anymore and a later writer's fresh keys are safe.
		this.pendingDeletions.clear()
	}
}
