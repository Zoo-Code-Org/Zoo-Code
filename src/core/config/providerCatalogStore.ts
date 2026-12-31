import { randomUUID } from "node:crypto"
import { lstatSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { SecretStorage } from "vscode"
import { z } from "zod"

import { withFileLock } from "../../utils/fileLock"
import { getErrorCode } from "../../utils/errorCode"
import { recoverMissingJsonFile } from "../../utils/jsonFileRecovery"
import { safeWriteJson } from "../../utils/safeWriteJson"
import { readProviderCatalog, type ProviderCatalog } from "./providerCatalog"

const revisionSchema = z.object({ catalogKey: z.string().min(1), revision: z.string().uuid() }).strict()

export class ProviderCatalogConflict extends Error {
	constructor() {
		super("Provider profiles changed or need recovery. Reload and try again.")
	}
}

/** Use only with a provisioned domain. Every writer to its secret must share
 * this domain directory. Missing metadata requires explicit recovery. */
export class ProviderCatalogStore {
	private readonly reservationPath: string
	private readonly lockPath: string

	constructor(
		domainDirectory: string,
		private readonly secrets: Pick<SecretStorage, "get" | "store">,
		private readonly secretKey: string,
	) {
		this.reservationPath = join(domainDirectory, "revision.json")
		this.lockPath = join(domainDirectory, "mutation")
	}

	private async revision(): Promise<string> {
		const content = await readFile(this.reservationPath, "utf8").catch(async (error: unknown) => {
			if (getErrorCode(error) !== "ENOENT") throw error
			await recoverMissingJsonFile(this.reservationPath, { waitForStaleLock: false })
			return readFile(this.reservationPath, "utf8")
		})
		const raw: unknown = JSON.parse(content)
		const reservation = revisionSchema.parse(raw)
		if (reservation.catalogKey !== this.secretKey) throw new ProviderCatalogConflict()
		return reservation.revision
	}

	private async readAt(revision: string) {
		const result = readProviderCatalog(await this.secrets.get(this.secretKey))
		if (result.kind !== "loaded" || result.catalog.revision !== revision) {
			throw new ProviderCatalogConflict()
		}
		return result
	}

	async read() {
		const revision = await this.revision()
		const result = await this.readAt(revision)
		if ((await this.revision()) !== revision) throw new ProviderCatalogConflict()
		return result
	}

	private async commit(expectedRevision: string | null, next: Omit<ProviderCatalog, "revision">) {
		const revision = randomUUID()
		const raw = JSON.stringify({ ...next, revision })
		const result = readProviderCatalog(raw)
		if (result.kind !== "loaded") throw new Error("Invalid provider catalog update")

		// Compare and reserve under the metadata writer's own lock. A
		// compromised outer lock must not overwrite a newer reservation.
		const reservation = { catalogKey: this.secretKey, revision }
		await safeWriteJson(this.reservationPath, reservation, {
			merge: (existing) => {
				// safeWriteJson presents malformed JSON as null too. Only a
				// missing file can authorize the initial reservation.
				if (existing === null) {
					try {
						lstatSync(this.reservationPath)
						throw new ProviderCatalogConflict()
					} catch (error) {
						if (getErrorCode(error) !== "ENOENT") throw error
					}
				}
				const parsed = revisionSchema.safeParse(existing)
				const previous = existing === null ? null : parsed.data?.revision
				if (parsed.success && parsed.data.catalogKey !== this.secretKey) {
					throw new ProviderCatalogConflict()
				}
				if (previous !== expectedRevision) {
					throw new ProviderCatalogConflict()
				}
				return reservation
			},
		})
		await this.secrets.store(this.secretKey, raw)
		if ((await this.revision()) !== revision) throw new ProviderCatalogConflict()
		return result
	}

	/** Open an existing catalog, or prepare its first record under the writer lock. */
	open(prepare: () => ProviderCatalog | Promise<ProviderCatalog>) {
		return withFileLock(this.lockPath, async () => {
			try {
				return await this.read()
			} catch (error) {
				if (getErrorCode(error) !== "ENOENT") throw error
			}
			return this.provisionNew(prepare)
		})
	}

	/** Provision a new domain only after explicit migration or setup.
	 * A prior reservation or existing secret requires recovery instead. */
	provision(prepare: () => ProviderCatalog | Promise<ProviderCatalog>) {
		return withFileLock(this.lockPath, async () => {
			try {
				await this.revision()
				throw new ProviderCatalogConflict()
			} catch (error) {
				if (getErrorCode(error) !== "ENOENT") throw error
			}
			return this.provisionNew(prepare)
		})
	}

	private async provisionNew(prepare: () => ProviderCatalog | Promise<ProviderCatalog>) {
		if ((await this.secrets.get(this.secretKey)) !== undefined) {
			throw new ProviderCatalogConflict()
		}
		return this.commit(null, await prepare())
	}

	async update(expectedRevision: string, change: (catalog: ProviderCatalog) => ProviderCatalog) {
		return withFileLock(this.lockPath, async () => {
			const revision = await this.revision()
			if (revision !== expectedRevision) throw new ProviderCatalogConflict()
			const { catalog } = await this.readAt(revision)
			return this.commit(revision, change(catalog))
		})
	}

	/** Call only after explicit confirmation to clear this catalog. This also
	 * handles a provisioned catalog whose previous secret write failed. */
	reset() {
		return withFileLock(this.lockPath, async () =>
			this.commit(await this.revision(), { version: 1, selectedId: null, profiles: {} }),
		)
	}
}
