import * as fs from "fs"
import * as path from "path"
import { EventEmitter } from "../classes/EventEmitter.js"
import { writePrivateJson } from "./writePrivateJson.js"
import type { SecretStorage, SecretStorageChangeEvent } from "../types.js"

function isSecretRecord(data: unknown): data is Record<string, string> {
	return (
		typeof data === "object" &&
		data !== null &&
		!Array.isArray(data) &&
		Object.values(data).every((value) => typeof value === "string")
	)
}

/**
 * File-based implementation of VSCode's SecretStorage interface
 *
 * Stores secrets in a JSON file on disk. While not encrypted like VSCode's
 * native keychain integration, this provides a simple, cross-platform solution
 * suitable for CLI applications.
 *
 * **Security Notes:**
 * - Secrets are stored as plain JSON (not encrypted)
 * - File permissions should be set restrictive (0600)
 * - For production, consider using environment variables instead
 * - Suitable for development and non-critical secrets
 *
 * @example
 * ```typescript
 * const storage = new FileSecretStorage('/path/to/secrets.json')
 *
 * // Store a secret
 * await storage.store('apiKey', 'sk-...')
 *
 * // Retrieve a secret
 * const key = await storage.get('apiKey')
 *
 * // Listen for changes
 * storage.onDidChange((e) => {
 *   console.log(`Secret ${e.key} changed`)
 * })
 * ```
 */
export class FileSecretStorage implements SecretStorage {
	private secrets: Record<string, string> = {}
	private _onDidChange = new EventEmitter<SecretStorageChangeEvent>()
	private filePath: string
	private loadFailure?: { cause: unknown }

	/**
	 * Create a new FileSecretStorage
	 *
	 * @param storagePath - Directory path where secrets.json will be stored
	 */
	constructor(storagePath: string) {
		this.filePath = path.join(storagePath, "secrets.json")
		this.loadFromFile()
	}

	/**
	 * Load secrets from the JSON file
	 */
	private loadFromFile(): void {
		try {
			const data: unknown = JSON.parse(fs.readFileSync(this.filePath, "utf-8"))
			if (!isSecretRecord(data)) throw new Error("Invalid CLI secret storage format")
			this.secrets = data
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				this.loadFailure = { cause: error }
			}
		}
	}

	private assertLoaded(): void {
		if (this.loadFailure) {
			throw new Error("Could not load CLI secret storage", { cause: this.loadFailure.cause })
		}
	}

	private save(secrets: Record<string, string>): void {
		this.assertLoaded()
		writePrivateJson(this.filePath, secrets)
		this.secrets = secrets
	}

	/**
	 * Retrieve a secret by key
	 *
	 * @param key - The secret key
	 * @returns The secret value or undefined if not found
	 */
	async get(key: string): Promise<string | undefined> {
		this.assertLoaded()
		return this.secrets[key]
	}

	/**
	 * Store a secret
	 *
	 * @param key - The secret key
	 * @param value - The secret value
	 */
	async store(key: string, value: string): Promise<void> {
		this.save({ ...this.secrets, [key]: value })
		this._onDidChange.fire({ key })
	}

	/**
	 * Delete a secret
	 *
	 * @param key - The secret key to delete
	 */
	async delete(key: string): Promise<void> {
		const secrets = { ...this.secrets }
		delete secrets[key]
		this.save(secrets)
		this._onDidChange.fire({ key })
	}

	/**
	 * Event fired when a secret changes
	 */
	get onDidChange() {
		return this._onDidChange.event
	}

	/**
	 * Clear all secrets (useful for testing)
	 */
	clearAll(): void {
		this.save({})
	}
}
